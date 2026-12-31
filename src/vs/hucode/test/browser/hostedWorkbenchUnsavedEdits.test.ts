/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../base/common/async.js';
import { Emitter } from '../../../base/common/event.js';
import { DisposableStore, IDisposable } from
	'../../../base/common/lifecycle.js';
import { URI } from '../../../base/common/uri.js';
import { runWithFakedTimers } from
	'../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import {
	HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
	IHucodeHostedShellState,
} from '../../../platform/window/common/hucodeHostedShellService.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import { IFilesConfigurationService } from
	'../../../workbench/services/filesConfiguration/common/filesConfigurationService.js';
import { WorkingCopyCapabilities } from
	'../../../workbench/services/workingCopy/common/workingCopy.js';
import { IWorkingCopyBackupService } from
	'../../../workbench/services/workingCopy/common/workingCopyBackup.js';
import { WorkingCopyService } from
	'../../../workbench/services/workingCopy/common/workingCopyService.js';
import { TestWorkingCopy } from
	'../../../workbench/test/common/workbenchTestServices.js';
import { HostedWorkbenchUnsavedEditsContribution } from
	'../../browser/hostedWorkbenchUnsavedEdits.contribution.js';

suite('HostedWorkbenchUnsavedEditsContribution', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const { Accepted, Rejected } = HucodeHostedShellOperationOutcome;
	const connected: IHucodeHostedShellState = {
		...HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
		available: true,
		lifecycleState: 'loaded',
	};

	/** Files below `/auto` are saved after a short delay. */
	function createHarness(options: {
		readonly backups?: () => Promise<readonly unknown[]>;
		readonly hosted?: boolean;
		readonly publish?: () => Promise<HucodeHostedShellOperationOutcome>;
	} = {}) {
		const store = disposables.add(new DisposableStore());
		const stateChanges = store.add(new Emitter<IHucodeHostedShellState>());
		const workingCopyService = store.add(new WorkingCopyService());
		const published: boolean[] = [];
		const registrations = new Map<TestWorkingCopy, IDisposable>();
		const addCopy = (copy: TestWorkingCopy) => {
			store.add(copy);
			registrations.set(
				copy,
				store.add(workingCopyService.registerWorkingCopy(copy))
			);
			return copy;
		};
		return {
			published,
			/** Drops a copy, which goes on to say that it is dirty. */
			unregister: (copy: TestWorkingCopy) =>
				registrations.get(copy)!.dispose(),
			stateChanges,
			file: (path: string, dirty = false) =>
				addCopy(new TestWorkingCopy(URI.file(path), dirty)),
			untitled: (path: string) => {
				const copy = new TestWorkingCopy(URI.file(path));
				Reflect.set(copy, 'capabilities', WorkingCopyCapabilities.Untitled);
				return addCopy(copy);
			},
			start: () => store.add(new HostedWorkbenchUnsavedEditsContribution(
				{
					isHostedOmniWorkspace: options.hosted ?? true,
					hostedInstanceId: 'self',
				} as IWorkbenchEnvironmentService,
				{
					onDidChangeState: stateChanges.event,
					getState: async () => connected,
					publishUnsavedEdits: (unsaved: boolean) => {
						published.push(unsaved);
						return options.publish?.() ?? Promise.resolve(Accepted);
					},
				} as Partial<IHucodeHostedShellService> as
				IHucodeHostedShellService,
				workingCopyService,
				{
					hasShortAutoSaveDelay: resource =>
						URI.isUri(resource) && resource.path.startsWith('/auto'),
				} as Partial<IFilesConfigurationService> as
				IFilesConfigurationService,
				{
					getBackups: options.backups ?? (async () => []),
				} as Partial<IWorkingCopyBackupService> as
				IWorkingCopyBackupService
			)),
		};
	}

	/** Runs the reactions to every promise that has settled. */
	const settled = () => timeout(0);

	test('ignores edits that are saved after a short delay', async () => {
		const harness = createHarness();
		const file = harness.file('/file');
		const auto = harness.file('/auto/file', true);
		const untitled = harness.untitled('/auto/untitled');
		harness.start();
		await settled();
		for (const [copy, dirty] of [
			[file, true],
			[auto, false],
			[auto, true],
			[file, false],
			[auto, false],
			[auto, true],
			[untitled, true],
			[untitled, false],
			[auto, false],
		] as const) {
			copy.setDirty(dirty);
			await settled();
		}

		assert.deepStrictEqual(harness.published, [
			false, // initial
			true, // file edited, and still true when it is saved, as `auto` is dirty
			false, // auto saved
			true, // untitled edited
			false, // everything saved
		]);
	});

	test('reports edits that auto save has not written 3 seconds after the last change',
		() => runWithFakedTimers({}, async () => {
			/** Runs steps at the given times and returns when it reported what. */
			const run = async (
				options: { readonly dirty?: boolean; readonly backups?: boolean },
				steps: Readonly<Record<number, (
					file: TestWorkingCopy,
					otherFile: TestWorkingCopy,
					contribution: HostedWorkbenchUnsavedEditsContribution,
					unregister: (file: TestWorkingCopy) => void
				) => void>>
			) => {
				const start = Date.now();
				const times: number[] = [];
				const harness = createHarness({
					backups: async () => options.backups ? [{}] : [],
					publish: async () => {
						times.push(Date.now() - start);
						return Accepted;
					},
				});
				const file = harness.file('/auto/file', options.dirty);
				const otherFile = harness.file('/auto/other');
				const contribution = harness.start();
				for (const [time, step] of Object.entries(steps)) {
					await timeout(start + Number(time) - Date.now());
					step(file, otherFile, contribution, harness.unregister);
				}
				await timeout(10_000);
				return harness.published.map(
					(unsaved, index) => [times[index], unsaved]
				);
			};
			const edit = (file: TestWorkingCopy) => {
				file.setDirty(true);
				file.setContent('');
			};
			const save = (file: TestWorkingCopy) => file.setDirty(false);

			assert.deepStrictEqual({
				saved: await run({}, { 1000: edit, 2000: save }),
				notSaved: await run({}, { 1000: edit }),
				typing: await run({}, {
					1000: edit, 3000: edit, 5000: edit, 7000: edit,
				}),
				savedAfterTyping: await run({}, {
					1000: edit, 3000: edit, 5000: edit, 6000: save,
				}),
				savedLater: await run({}, { 1000: edit, 6000: save }),
				savedOneByOne: await run({}, {
					1000: (file, otherFile) => { edit(file); edit(otherFile); },
					2000: save,
					2500: (_file, otherFile) => save(otherFile),
				}),
				savedOnlyOne: await run({}, {
					1000: (file, otherFile) => { edit(file); edit(otherFile); },
					2000: save,
				}),
				cleanFileChanges: await run({}, {
					1000: edit, 3000: (_file, otherFile) => otherFile.setContent(''),
				}),
				savedOther: await run({}, {
					1000: edit,
					2000: (_file, otherFile) => edit(otherFile),
					2500: (_file, otherFile) => save(otherFile),
					3000: (_file, otherFile) => edit(otherFile),
					3500: (_file, otherFile) => save(otherFile),
					5000: (_file, otherFile) => edit(otherFile),
					5500: (_file, otherFile) => save(otherFile),
				}),
				typingInOther: await run({}, {
					1000: edit,
					2000: (_file, otherFile) => edit(otherFile),
					3500: (_file, otherFile) => edit(otherFile),
				}),
				unregistered: await run({}, {
					1000: edit,
					2000: (file, _otherFile, _contribution, unregister) =>
						unregister(file),
					4000: (_file, otherFile) => edit(otherFile),
					6000: (_file, otherFile) => save(otherFile),
				}),
				initiallyDirty: await run({ dirty: true }, {}),
				initiallyDirtyEditedOther: await run({ dirty: true }, {
					2000: (_file, otherFile) => edit(otherFile),
				}),
				initiallyDirtySaved: await run({ dirty: true }, { 1000: save }),
				initiallyDirtyWithBackups: await run(
					{ dirty: true, backups: true }, {}),
				restored: await run({ backups: true }, { 1000: edit }),
				disposed: await run({}, {
					1000: edit,
					2000: (_file, _otherFile, contribution) =>
						contribution.dispose(),
				}),
			}, {
				saved: [[0, false]],
				notSaved: [[0, false], [4000, true]],
				typing: [[0, false], [10_000, true]],
				savedAfterTyping: [[0, false]],
				savedLater: [[0, false], [4000, true], [6000, false]],
				savedOneByOne: [[0, false]],
				savedOnlyOne: [[0, false], [4000, true]],
				cleanFileChanges: [[0, false], [4000, true]],
				savedOther: [[0, false], [4000, true]],
				typingInOther: [[0, false], [4000, true]],
				unregistered: [[0, false]],
				initiallyDirty: [[0, false], [3000, true]],
				initiallyDirtyEditedOther: [[0, false], [3000, true]],
				initiallyDirtySaved: [[0, false]],
				initiallyDirtyWithBackups: [[3000, true]],
				restored: [[4000, true]],
				disposed: [[0, false]],
			});
		}));

	test('says nothing about a clean start while backups exist', async () => {
		const published: Record<string, boolean[]> = {};
		for (const [name, backups] of Object.entries({
			none: async () => [],
			some: async () => [{}],
			unknown: async () => { throw new Error('unreadable'); },
		})) {
			const harness = createHarness({ backups });
			const restored = harness.file('/restored');
			harness.start();
			await settled();
			published[name] = [...harness.published];
			restored.setDirty(true);
			await settled();
			published[`${name}, restored`] = harness.published;
		}
		const dirty = createHarness({
			backups: () => new Promise(() => { }),
		});
		dirty.file('/dirty', true);
		dirty.start();
		await settled();

		assert.deepStrictEqual({ ...published, dirty: dirty.published }, {
			none: [false],
			'none, restored': [false, true],
			some: [],
			'some, restored': [true],
			unknown: [],
			'unknown, restored': [true],
			dirty: [true],
		});
	});

	test('sends one report at a time and then only the latest value',
		async () => {
			const pending: DeferredPromise<HucodeHostedShellOperationOutcome>[] = [];
			const harness = createHarness({
				publish: () => {
					const outcome =
						new DeferredPromise<HucodeHostedShellOperationOutcome>();
					pending.push(outcome);
					return outcome.p;
				},
			});
			const file = harness.file('/file');
			harness.start();
			await settled();
			file.setDirty(true);
			file.setDirty(false);
			file.setDirty(true);
			await settled();
			const inFlight = [...harness.published];
			void pending[0].complete(Accepted);
			await settled();
			file.setDirty(false);
			file.setDirty(true);
			void pending[1].complete(Accepted);
			await settled();

			assert.deepStrictEqual({ inFlight, published: harness.published }, {
				inFlight: [false],
				published: [false, true],
			});
		});

	test('repeats a report that was refused or that a new connection lacks',
		async () => {
			const outcomes = [
				() => Promise.resolve(Rejected),
				() => Promise.reject(new Error('lost')),
			];
			const harness = createHarness({
				publish: () => outcomes.shift()?.() ?? Promise.resolve(Accepted),
			});
			harness.start();
			const counts: number[] = [];
			const step = async (state?: IHucodeHostedShellState) => {
				if (state) {
					harness.stateChanges.fire(state);
				}
				await settled();
				counts.push(harness.published.length);
			};
			await step(); // refused
			await step({ ...connected, visible: true }); // lost
			await step(connected); // accepted
			await step({ ...connected, visible: true });
			await step(HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE);
			await step(connected);

			assert.deepStrictEqual(counts, [1, 2, 3, 3, 3, 4]);
		});

	test('repeats a refused report on the next dirty change of any kind',
		async () => {
			const outcomes = [Accepted, Rejected, Rejected, Rejected];
			const harness = createHarness({
				publish: async () => outcomes.shift() ?? Accepted,
			});
			const file = harness.file('/file');
			const otherFile = harness.file('/other');
			const auto = harness.file('/auto/file');
			harness.start();
			await settled();
			const counts: Record<string, number> = {};
			for (const [name, copy, dirty] of [
				['refused', file, true],
				['another file edited', auto, true],
				['another file saved', auto, false],
				['accepted', otherFile, true],
				['nothing to repeat', otherFile, false],
			] as const) {
				copy.setDirty(dirty);
				await settled();
				counts[name] = harness.published.length;
			}

			assert.deepStrictEqual({ counts, published: harness.published }, {
				counts: {
					refused: 2,
					'another file edited': 3,
					'another file saved': 4,
					accepted: 5,
					'nothing to repeat': 5,
				},
				published: [false, true, true, true, true],
			});
		});

	test('stays silent outside a hosted workbench and after disposal',
		async () => {
			const standalone = createHarness({ hosted: false });
			standalone.file('/file', true);
			standalone.start();

			const backups = new DeferredPromise<readonly unknown[]>();
			const disposed = createHarness({ backups: () => backups.p });
			disposed.start().dispose();
			void backups.complete([]);
			await settled();

			assert.deepStrictEqual({
				standalone: standalone.published,
				disposed: disposed.published,
			}, { standalone: [], disposed: [] });
		});
});
