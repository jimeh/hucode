/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../base/common/async.js';
import { Emitter } from '../../../base/common/event.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { URI } from '../../../base/common/uri.js';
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
		const addCopy = (copy: TestWorkingCopy) => {
			store.add(copy);
			store.add(workingCopyService.registerWorkingCopy(copy));
			return copy;
		};
		return {
			published,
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
