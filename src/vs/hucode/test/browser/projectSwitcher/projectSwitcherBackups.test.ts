/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../platform/log/common/log.js';
import {
	IProjectSwitcherBackupRow,
	ProjectSwitcherBackups,
} from '../../../browser/projectSwitcher/projectSwitcherBackups.js';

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
