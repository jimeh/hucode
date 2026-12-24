/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../base/common/async.js';
import { bufferToReadable, streamToBuffer, VSBuffer } from
	'../../../base/common/buffer.js';
import { URI } from '../../../base/common/uri.js';
import { runWithFakedTimers } from
	'../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { InMemoryStorageService } from
	'../../../platform/storage/common/storage.js';
import { BrowserLifecycleService } from
	'../../../workbench/services/lifecycle/browser/lifecycleService.js';
import { ILifecycleService } from
	'../../../workbench/services/lifecycle/common/lifecycle.js';
import { TextFileEditorModelState } from
	'../../../workbench/services/textfile/common/textfiles.js';
import { BrowserWorkingCopyBackupTracker } from
	'../../../workbench/services/workingCopy/browser/workingCopyBackupTracker.js';
import { IWorkingCopyBackup } from
	'../../../workbench/services/workingCopy/common/workingCopy.js';
import { IWorkingCopyBackupService } from
	'../../../workbench/services/workingCopy/common/workingCopyBackup.js';
import {
	InMemoryTestWorkingCopyBackupService,
	TestServiceAccessor,
	workbenchInstantiationService,
} from '../../../workbench/test/browser/workbenchTestServices.js';
import { TestWorkingCopy } from
	'../../../workbench/test/common/workbenchTestServices.js';
import {
	IHucodePendingSaveModel,
	settleHucodePendingEdits,
} from '../../browser/hostedOmniWebPendingEdits.js';
import { HucodeHostedOmniWebUnloadCoordinator } from
	'../../browser/hostedOmniWebUnload.js';

suite('Hucode hosted web pending edits', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	/** A working copy whose own backup delay never elapses in a test. */
	class SlowBackupWorkingCopy extends TestWorkingCopy {
		readonly backupDelay = 1_000_000;
		private text = '';

		type(text = 'edit'): void {
			this.text = text;
			this.setDirty(true);
			this.setContent(text);
		}

		override async backup(): Promise<IWorkingCopyBackup> {
			return { content: bufferToReadable(VSBuffer.fromString(this.text)) };
		}
	}

	class TestBackupTracker extends BrowserWorkingCopyBackupTracker {
		override dispose(): void {
			this.cancelBackupOperations();
			super.dispose();
		}
	}

	class SavingModel implements IHucodePendingSaveModel {
		readonly save = new DeferredPromise<void>();

		hasState(state: TextFileEditorModelState): boolean {
			return state === TextFileEditorModelState.PENDING_SAVE &&
				!this.save.isSettled;
		}

		joinState(): Promise<void> {
			return this.save.p;
		}
	}

	function createHarness() {
		const storageService = disposables.add(new InMemoryStorageService());
		const lifecycleService = disposables.add(new BrowserLifecycleService(
			new NullLogService(),
			storageService
		));
		const backupService = disposables.add(
			new InMemoryTestWorkingCopyBackupService()
		);
		const instantiationService = workbenchInstantiationService(
			undefined,
			disposables
		);
		instantiationService.stub(IWorkingCopyBackupService, backupService);
		instantiationService.stub(ILifecycleService, lifecycleService);
		const accessor = instantiationService.createInstance(TestServiceAccessor);
		const tracker = disposables.add(
			instantiationService.createInstance(TestBackupTracker)
		);

		// Counts backup writes and lets a test hold or fail them.
		const writes = {
			count: 0,
			run: async () => { },
		};
		const fileService = backupService.testGetFileService();
		const writeFile = fileService.writeFile.bind(fileService);
		fileService.writeFile = async (...args) => {
			writes.count++;
			await writes.run();
			return writeFile(...args);
		};

		const models: IHucodePendingSaveModel[] = [];
		const settleBefore = (deadline: number) => settleHucodePendingEdits(
			tracker,
			() => models,
			deadline
		);
		const events = { beforeShutdown: 0, willShutdown: 0 };
		disposables.add(lifecycleService.onBeforeShutdown(() => {
			events.beforeShutdown++;
		}));
		disposables.add(lifecycleService.onWillShutdown(() => {
			events.willShutdown++;
		}));

		return {
			accessor,
			backupService,
			events,
			models,
			storageService,
			tracker,
			writes,
			disableHotExit: () => accessor.filesConfigurationService
				.testOnFilesConfigurationChange({ files: { hotExit: 'off' } }),
			readBackup: async (workingCopy: SlowBackupWorkingCopy) => {
				const backup = await backupService.resolve(workingCopy);
				return backup && (await streamToBuffer(backup.value)).toString();
			},
			settle: (budgetMs = 4000) => settleBefore(Date.now() + budgetMs),
			coordinator: new HucodeHostedOmniWebUnloadCoordinator(
				lifecycleService,
				new NullLogService(),
				settleBefore
			),
			openFile: (name = 'file.txt') => {
				const workingCopy = disposables.add(new SlowBackupWorkingCopy(
					URI.file(`/project/${name}`)
				));
				const registration = disposables.add(
					accessor.workingCopyService.registerWorkingCopy(workingCopy)
				);
				return { workingCopy, close: () => registration.dispose() };
			},
		};
	}

	/** Holds the next backup write until the test releases it. */
	function holdNextWrite(writes: { run: () => Promise<void> }) {
		const started = new DeferredPromise<void>();
		const release = new DeferredPromise<void>();
		writes.run = () => {
			writes.run = async () => { };
			void started.complete();
			return release.p;
		};
		return { started: started.p, release: () => release.complete() };
	}

	test('backs up pending edits at once', async () => {
		const { openFile, tracker, settle, writes, readBackup } =
			createHarness();
		const first = openFile('first.txt').workingCopy;
		const second = openFile('second.txt').workingCopy;
		openFile('clean.txt');
		first.type('first edit');
		second.type('second edit');
		const unprotectedBefore = tracker.hasUnprotectedChanges();

		assert.deepStrictEqual({
			unprotectedBefore,
			settled: await settle(),
			unprotectedAfter: tracker.hasUnprotectedChanges(),
			writes: writes.count,
			backups: await Promise.all([first, second].map(readBackup)),
		}, {
			unprotectedBefore: true,
			settled: true,
			unprotectedAfter: false,
			writes: 2,
			backups: ['first edit', 'second edit'],
		});
	});

	test('backs up an edit made during the write as well', async () => {
		const { openFile, tracker, settle, writes, readBackup } =
			createHarness();
		const { workingCopy } = openFile();
		workingCopy.type('before');
		const write = holdNextWrite(writes);

		const settling = settle();
		await write.started;
		workingCopy.type('during');
		await write.release();

		assert.deepStrictEqual({
			settled: await settling,
			unprotected: tracker.hasUnprotectedChanges(),
			writes: writes.count,
			backup: await readBackup(workingCopy),
		}, {
			settled: true,
			unprotected: false,
			writes: 2,
			backup: 'during',
		});
	});

	for (const ending of ['save', 'close'] as const) {
		test(`leaves no stale backup after a ${ending} during the write`,
			async () => {
				const { openFile, settle, writes, backupService } =
					createHarness();
				const { workingCopy, close } = openFile();
				workingCopy.type();
				const write = holdNextWrite(writes);

				const settling = settle();
				await write.started;
				if (ending === 'save') {
					workingCopy.setDirty(false);
				} else {
					close();
				}
				await write.release();
				const settled = await settling;

				assert.deepStrictEqual({
					settled,
					hasBackup: backupService.hasBackupSync(workingCopy),
					writes: writes.count,
				}, { settled: true, hasBackup: false, writes: 1 });
			});
	}

	test('waits for a backup discard that starts while it waits for another',
		() => runWithFakedTimers({ useFakeTimers: true }, async () => {
			const { openFile, settle, backupService } = createHarness();
			const first = openFile('first.txt').workingCopy;
			const second = openFile('second.txt').workingCopy;
			first.type();
			second.type();
			await settle();
			const fileService = backupService.testGetFileService();
			const deleteFile = fileService.del.bind(fileService);
			const releases: DeferredPromise<void>[] = [];
			fileService.del = async (...args) => {
				const release = new DeferredPromise<void>();
				releases.push(release);
				await release.p;
				return deleteFile(...args);
			};

			const order: string[] = [];
			first.setDirty(false);
			const settling = settle().then(settled => {
				order.push(`settled: ${settled}`);
			});
			await timeout(100);
			second.setDirty(false);
			await timeout(100);
			await releases[0].complete();
			await timeout(100);
			order.push('second discard released');
			await releases[1].complete();
			await settling;

			assert.deepStrictEqual(
				order,
				['second discard released', 'settled: true']
			);
		}));

	test('refuses when a backup cannot be written', async () => {
		const { openFile, settle, writes } = createHarness();
		openFile().workingCopy.type();
		writes.run = async () => { throw new Error('disk full'); };

		assert.deepStrictEqual({
			settled: await settle(),
			writes: writes.count,
		}, { settled: false, writes: 1 });
	});

	test('refuses at the deadline and lets a stalled backup finish', () =>
		runWithFakedTimers({ useFakeTimers: true }, async () => {
			const { openFile, settle, writes, tracker, backupService } =
				createHarness();
			openFile().workingCopy.type();
			const write = holdNextWrite(writes);
			const startedAt = Date.now();

			const settled = await settle(4000);
			const elapsed = Date.now() - startedAt;
			await write.release();
			await backupService.joinBackups();

			assert.deepStrictEqual({
				settled,
				elapsed,
				unprotectedAfterRelease: tracker.hasUnprotectedChanges(),
			}, {
				settled: false,
				elapsed: 4000,
				unprotectedAfterRelease: false,
			});
		}));

	test('refuses any unsaved edit while hot exit is disabled', async () => {
		const { openFile, settle, disableHotExit, writes } = createHarness();
		disableHotExit();
		const { workingCopy } = openFile();
		const settledClean = await settle();
		workingCopy.type();

		assert.deepStrictEqual({
			settledClean,
			settledDirty: await settle(),
			writes: writes.count,
		}, { settledClean: true, settledDirty: false, writes: 0 });
	});

	test('waits for a running save, but not past the deadline', () =>
		runWithFakedTimers({ useFakeTimers: true }, async () => {
			const { openFile, models, settle, writes } = createHarness();
			const { workingCopy } = openFile();
			workingCopy.type();
			const model = new SavingModel();
			models.push(model);

			const settledStalled = await settle(4000);
			const settling = settle(4000);
			await timeout(100);
			workingCopy.setDirty(false);
			await model.save.complete();

			assert.deepStrictEqual({
				settledStalled,
				settledSaved: await settling,
				writes: writes.count,
			}, { settledStalled: false, settledSaved: true, writes: 0 });
		}));

	test('agrees to an unload right after typing', async () => {
		const { openFile, coordinator, events, tracker } = createHarness();
		openFile().workingCopy.type();

		assert.deepStrictEqual({
			prepared: await coordinator.prepareUnloadForCommit('reload'),
			unprotected: tracker.hasUnprotectedChanges(),
			events,
		}, {
			prepared: true,
			unprotected: false,
			events: { beforeShutdown: 1, willShutdown: 0 },
		});
	});

	test('backs up an edit made between preparation and commit', async () => {
		const { openFile, coordinator, events, tracker } = createHarness();
		const { workingCopy } = openFile();

		const prepared = await coordinator.prepareUnloadForCommit();
		workingCopy.type();
		const committed = await coordinator.commitUnload();

		assert.deepStrictEqual({
			prepared,
			committed,
			unprotected: tracker.hasUnprotectedChanges(),
			events,
		}, {
			prepared: true,
			committed: true,
			unprotected: false,
			events: { beforeShutdown: 1, willShutdown: 1 },
		});
	});

	test('refuses the commit of an edit that cannot be backed up', async () => {
		const { openFile, coordinator, events, disableHotExit } =
			createHarness();
		disableHotExit();
		const { workingCopy } = openFile();

		const prepared = await coordinator.prepareUnloadForCommit();
		workingCopy.type();
		const committed = await coordinator.commitUnload();
		// The refusal used the preparation up, although nothing is dirty now.
		workingCopy.setDirty(false);
		const recommitted = await coordinator.commitUnload();

		assert.deepStrictEqual({ prepared, committed, recommitted, events }, {
			prepared: true,
			committed: false,
			recommitted: false,
			events: { beforeShutdown: 1, willShutdown: 0 },
		});
	});

	for (const phase of ['prepare', 'commit'] as const) {
		test(`refuses to ${phase} at the deadline while the flush stalls`, () =>
			runWithFakedTimers({ useFakeTimers: true }, async () => {
				const { coordinator, events, openFile, storageService } =
					createHarness();
				const { workingCopy } = openFile();
				if (phase === 'commit') {
					await coordinator.prepareUnloadForCommit();
				}
				const flush = new DeferredPromise<void>();
				storageService.flush = () => flush.p;
				const eventsBefore = { ...events };
				const startedAt = Date.now();

				const answer = phase === 'prepare'
					? coordinator.prepareUnloadForCommit()
					: coordinator.commitUnload();
				await timeout(1000);
				workingCopy.type();
				const agreed = await answer;
				const elapsed = Date.now() - startedAt;
				await flush.complete();
				await timeout(1000);

				assert.deepStrictEqual(
					{ agreed, elapsed, events },
					{ agreed: false, elapsed: 4000, events: eventsBefore }
				);
			}));
	}

	test('counts a late delivery against the deadline of the shell', () =>
		runWithFakedTimers({ useFakeTimers: true }, async () => {
			const { coordinator, events, storageService } = createHarness();
			await coordinator.prepareUnloadForCommit();
			storageService.flush = () => new Promise<void>(() => { });
			const sentAt = Date.now();
			await timeout(2000);

			const committed = await coordinator.commitUnload(sentAt + 4000);

			assert.deepStrictEqual({
				committed,
				elapsed: Date.now() - sentAt,
				willShutdown: events.willShutdown,
			}, { committed: false, elapsed: 4000, willShutdown: 0 });
		}));

	test('backs up an edit made while the storage flush runs', () =>
		runWithFakedTimers({ useFakeTimers: true }, async () => {
			const { coordinator, openFile, storageService, tracker, writes } =
				createHarness();
			const { workingCopy } = openFile();
			await coordinator.prepareUnloadForCommit();
			storageService.flush = () => timeout(2000);

			const committing = coordinator.commitUnload();
			await timeout(1000);
			workingCopy.type();

			assert.deepStrictEqual({
				committed: await committing,
				unprotected: tracker.hasUnprotectedChanges(),
				writes: writes.count,
			}, { committed: true, unprotected: false, writes: 1 });
		}));

	test('refuses the commit when the flush fails and an edit is at risk', async () => {
		const { coordinator, disableHotExit, events, openFile, storageService } =
			createHarness();
		disableHotExit();
		const { workingCopy } = openFile();
		await coordinator.prepareUnloadForCommit();
		storageService.flush = async () => {
			workingCopy.type();
			throw new Error('disk full');
		};

		assert.deepStrictEqual({
			committed: await coordinator.commitUnload(),
			events,
		}, {
			committed: false,
			events: { beforeShutdown: 1, willShutdown: 0 },
		});
	});
});
