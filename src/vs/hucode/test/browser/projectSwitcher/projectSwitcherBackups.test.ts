/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { URI } from '../../../../base/common/uri.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import {
	getBackupRows,
	IProjectSwitcherBackupRow,
	ProjectSwitcherBackups,
} from '../../../browser/projectSwitcher/projectSwitcherBackups.js';
import {
	buildProjectSwitcherTreeModel,
	isWorktreeItem,
} from '../../../common/projectSwitcher/projectSwitcherTreeModel.js';

suite('ProjectSwitcherBackups', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	const row = (
		path: string,
		state: IProjectSwitcherBackupRow['state'],
		hasUnsavedEdits?: boolean
	): IProjectSwitcherBackupRow => ({
		path,
		instanceId: state && `instance:${path}`,
		state,
		hasUnsavedEdits,
	});

	function createHarness() {
		const lookups: {
			readonly paths: readonly string[];
			readonly answer: DeferredPromise<readonly string[]>;
		}[] = [];
		const warnings: string[] = [];
		const renders: string[][] = [];
		const backups = disposables.add(new ProjectSwitcherBackups(
			paths => {
				const answer = new DeferredPromise<readonly string[]>();
				lookups.push({ paths, answer });
				return answer.p;
			},
			() => renders.push(known()),
			new class extends NullLogService {
				override warn(message: string): void {
					warnings.push(message);
				}
			}
		));
		const known = () => [...backups.workbenchesWithBackups];
		return {
			backups,
			known,
			warnings,
			renders,
			paths: () => lookups.map(lookup => lookup.paths),
			/** Settles a lookup and lets the helper take the result in. */
			async answer(index: number, result: readonly string[] | Error) {
				const answer = lookups.at(index)?.answer;
				if (result instanceof Error) {
					void answer?.error(result);
				} else {
					void answer?.complete(result);
				}
				await timeout(0); // runs the reactions to the settled promise
			},
		};
	}

	test('keeps the mark of a workbench that spells its folder differently',
		async () => {
			const { backups, paths, answer } = createHarness();
			const build = (hasUnsavedEdits?: boolean) => {
				const instances = [{
					instanceId: 'instance',
					projectId: 'repo',
					worktreePath: '/repo/Foo',
					state: hasUnsavedEdits ? 'loaded' as const : 'dormant' as const,
					visible: false,
					focused: false,
					hasUnsavedEdits,
				}];
				const { itemsById } = buildProjectSwitcherTreeModel({
					projects: [{
						id: 'repo',
						label: 'repo',
						rootUri: URI.file('/repo'),
						pinned: false,
						order: 0,
						worktreeState: 'current',
						worktrees: [{
							path: '/repo/foo',
							label: 'foo',
							isMain: false,
							isDetached: false,
						}],
					}],
					collapsedProjectIds: new Set(),
					getPathLabel: path => path,
					isOmniWindow: true,
					isPathCaseSensitive: false,
					workbenchesWithBackups: backups.workbenchesWithBackups,
					hostedWorkspaceState: {
						activeInstanceId: undefined,
						projectsSidebarVisible: true,
						projectSwitcherCanGoBack: false,
						projectSwitcherCanGoForward: false,
						instances,
					},
				});
				backups.update(getBackupRows(itemsById.values(), instances));
				return [...itemsById.values()].filter(isWorktreeItem)
					.map(item => [item.worktreePath, item.unsavedEdits]);
			};
			const loaded = build(true);
			build(); // suspended
			// The folder of the backups is named after the workbench's path.
			await answer(-1, paths().at(-1)!.filter(path => path === '/repo/Foo'));

			assert.deepStrictEqual({ loaded, suspended: build() }, {
				loaded: [['/repo/foo', 'live']],
				suspended: [['/repo/foo', 'backup']],
			});
		});

	test('looks up rows without a report, and only when they changed',
		async () => {
			const { backups, paths, answer, renders } = createHarness();
			backups.update([]);
			const rows = [
				row('/reported', 'active', false),
				row('/dormant', 'dormant'),
				row('/closed', undefined),
			];
			backups.update(rows);
			await answer(0, ['/dormant']);
			backups.update([...rows].reverse());
			backups.update([...rows, row('/also-reported', 'loaded', true)]);
			const unchanged = paths().length;
			backups.update([rows[0], row('/dormant', 'loading'), rows[2]]);

			assert.deepStrictEqual({ unchanged, paths: paths(), renders }, {
				unchanged: 1,
				paths: [['/dormant', '/closed'], ['/dormant', '/closed']],
				renders: [['/dormant']],
			});
		});

	test('a change during a lookup voids it and starts one more', async () => {
		const { backups, known, paths, answer, renders } = createHarness();
		backups.update([row('/alpha', 'dormant')]);
		backups.update([row('/alpha', 'dormant'), row('/bravo', 'dormant')]);
		backups.refresh();
		const during = paths().length;
		await answer(0, ['/alpha']);
		const afterVoid = known();
		await answer(1, ['/bravo']);

		assert.deepStrictEqual({ during, afterVoid, paths: paths(), renders }, {
			during: 1,
			afterVoid: [],
			paths: [['/alpha'], ['/alpha', '/bravo']],
			renders: [['/bravo']],
		});
	});

	test('a lost report of unsaved edits counts as a backup until the answer',
		async () => {
			const { backups, known, answer } = createHarness();
			const steps: (readonly [changed: boolean, known: string[]])[] = [];
			const update = (...rows: IProjectSwitcherBackupRow[]) =>
				steps.push([backups.update(rows), known()]);

			update(row('/alpha', 'loaded', true), row('/bravo', 'loaded', false));
			update(row('/alpha', 'loading'), row('/bravo', 'loading'));
			await answer(0, ['/alpha']);
			update(row('/alpha', 'active', false), row('/bravo', 'loading'));
			// A clean report leaves nothing to assume.
			update(row('/alpha', 'dormant'), row('/bravo', 'loading'));

			assert.deepStrictEqual(steps, [
				[false, []],
				[true, ['/alpha']],
				[true, []],
				[false, []],
			]);
		});

	test('a failure clears the marks and waits for the next trigger',
		async () => {
			const { backups, known, paths, warnings, answer } = createHarness();
			backups.update([row('/alpha', 'dormant')]);
			await answer(0, ['/alpha']);
			backups.refresh();
			await answer(1, new Error('offline'));
			const failed = { known: known(), lookups: paths().length };
			backups.refresh();
			await answer(2, ['/alpha']);

			assert.deepStrictEqual({ failed, recovered: known(), warnings }, {
				failed: { known: [], lookups: 2 },
				recovered: ['/alpha'],
				warnings: [
					'[ProjectSwitcher] Failed to look up workbench backups: ' +
					'Error: offline',
				],
			});
		});

	test('disposal drops the pending answer', async () => {
		const { backups, known, paths, answer, renders } = createHarness();
		backups.update([row('/alpha', 'dormant')]);
		backups.refresh();
		backups.dispose();
		await answer(0, ['/alpha']);

		assert.deepStrictEqual({ known: known(), paths: paths(), renders }, {
			known: [],
			paths: [['/alpha']],
			renders: [],
		});
	});
});
