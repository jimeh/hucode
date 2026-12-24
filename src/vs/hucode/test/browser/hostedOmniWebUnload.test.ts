/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { InMemoryStorageService } from
	'../../../platform/storage/common/storage.js';
import { ILifecycleService, ShutdownReason } from
	'../../../workbench/services/lifecycle/common/lifecycle.js';
import { BrowserLifecycleService } from
	'../../../workbench/services/lifecycle/browser/lifecycleService.js';
import {
	HucodeHostedOmniWebUnloadCoordinator,
	HucodeSettlePendingEdits,
} from '../../browser/hostedOmniWebUnload.js';

suite('HucodeHostedOmniWebUnloadCoordinator', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	interface IShutdownCounts {
		beforeShutdown: number;
		willShutdown: number;
		didShutdown: number;
	}

	function createLifecycleService(): {
		readonly lifecycleService: BrowserLifecycleService;
		readonly counts: IShutdownCounts;
		readonly storageService: InMemoryStorageService;
	} {
		const storageService = disposables.add(new InMemoryStorageService());
		const lifecycleService = disposables.add(new BrowserLifecycleService(
			new NullLogService(),
			storageService
		));
		const counts: IShutdownCounts = {
			beforeShutdown: 0,
			willShutdown: 0,
			didShutdown: 0,
		};
		disposables.add(lifecycleService.onBeforeShutdown(() => {
			counts.beforeShutdown++;
		}));
		disposables.add(lifecycleService.onWillShutdown(() => {
			counts.willShutdown++;
		}));
		disposables.add(lifecycleService.onDidShutdown(() => {
			counts.didShutdown++;
		}));
		return { lifecycleService, counts, storageService };
	}

	function createCoordinator(
		lifecycleService: ILifecycleService,
		settlePendingEdits: HucodeSettlePendingEdits = async () => true
	): HucodeHostedOmniWebUnloadCoordinator {
		return new HucodeHostedOmniWebUnloadCoordinator(
			lifecycleService,
			new NullLogService(),
			settlePendingEdits
		);
	}

	/** Waits for work that only depends on promises, within a bound. */
	async function waitForMicrotasks(predicate: () => boolean): Promise<void> {
		for (let turn = 0; turn < 100 && !predicate(); turn++) {
			await Promise.resolve();
		}
		assert.ok(predicate());
	}

	test('preserves the legacy single-phase shutdown contract', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);

		const prepared = await coordinator.prepareUnload();

		assert.deepStrictEqual({
			prepared,
			willShutdown: lifecycleService.willShutdown,
			counts,
		}, {
			prepared: true,
			willShutdown: true,
			counts: { beforeShutdown: 1, willShutdown: 1, didShutdown: 1 },
		});
	});

	test('leaves lifecycle uncommitted after version 2 preparation', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);

		const prepared = await coordinator.prepareUnloadForCommit();

		assert.deepStrictEqual({
			prepared,
			willShutdown: lifecycleService.willShutdown,
			counts,
		}, {
			prepared: true,
			willShutdown: false,
			counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
		});
	});

	test('reports a veto without shutting the workbench down', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			event.veto(true, 'test.unsavedWorkingCopy');
		}));
		const coordinator = createCoordinator(lifecycleService);

		const prepared = await coordinator.prepareUnload();

		assert.deepStrictEqual({
			prepared,
			willShutdown: lifecycleService.willShutdown,
			counts,
		}, {
			prepared: false,
			willShutdown: false,
			counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
		});
	});

	test('asks the workbench again on the attempt after a veto', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		let veto = true;
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			event.veto(veto, 'test.unsavedWorkingCopy');
		}));
		const coordinator = createCoordinator(lifecycleService);

		const firstAttempt = await coordinator.prepareUnloadForCommit();
		veto = false;
		const secondAttempt = await coordinator.prepareUnloadForCommit();

		assert.deepStrictEqual({
			firstAttempt,
			secondAttempt,
			beforeShutdown: counts.beforeShutdown,
			willShutdown: counts.willShutdown,
		}, {
			firstAttempt: false,
			secondAttempt: true,
			beforeShutdown: 2,
			willShutdown: 0,
		});
	});

	test('refuses a commit that no preparation asked for', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);

		const committed = await coordinator.commitUnload();

		assert.deepStrictEqual({ committed, counts }, {
			committed: false,
			counts: { beforeShutdown: 0, willShutdown: 0, didShutdown: 0 },
		});
	});

	test('refuses a commit after its preparation was vetoed', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			event.veto(true, 'test.unsavedWorkingCopy');
		}));
		const coordinator = createCoordinator(lifecycleService);

		await coordinator.prepareUnloadForCommit();
		const committed = await coordinator.commitUnload();

		assert.deepStrictEqual({
			committed,
			willShutdown: counts.willShutdown,
			didShutdown: counts.didShutdown,
		}, {
			committed: false,
			willShutdown: 0,
			didShutdown: 0,
		});
	});

	test('shuts down once and stays shut down', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);

		const prepared = await coordinator.prepareUnloadForCommit();
		const committed = await coordinator.commitUnload();
		const recommitted = await coordinator.commitUnload();

		assert.deepStrictEqual({
			prepared,
			committed,
			recommitted,
			counts,
		}, {
			prepared: true,
			committed: true,
			recommitted: true,
			counts: { beforeShutdown: 1, willShutdown: 1, didShutdown: 1 },
		});
	});

	test('propagates commit failure so the shell can fail open', async () => {
		const { lifecycleService, counts, storageService } =
			createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);
		const commitError = new Error('storage flush failed');

		assert.strictEqual(
			await coordinator.prepareUnloadForCommit(),
			true
		);
		storageService.flush = async () => {
			throw commitError;
		};

		await assert.rejects(coordinator.commitUnload(), commitError);
		assert.deepStrictEqual(counts, {
			beforeShutdown: 1,
			willShutdown: 0,
			didShutdown: 0,
		});
	});

	test('legacy unload stays removal-ready after commit failure', async () => {
		const { lifecycleService, counts, storageService } =
			createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);
		disposables.add(lifecycleService.onBeforeShutdown(() => {
			// The optimistic preparation flush has already started. Fail the
			// next flush independently, when commit begins.
			storageService.flush = async () => {
				throw new Error('storage flush failed');
			};
		}));

		const prepared = await coordinator.prepareUnload();

		assert.deepStrictEqual({ prepared, counts }, {
			prepared: true,
			counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
		});
	});

	test('does not re-ask a workbench it has already shut down', async () => {
		const { lifecycleService, counts } = createLifecycleService();
		const coordinator = createCoordinator(lifecycleService);

		await coordinator.prepareUnloadForCommit();
		await coordinator.commitUnload();
		// The shell retries an unload whose commit it never saw confirmed.
		const prepared = await coordinator.prepareUnloadForCommit();
		const committed = await coordinator.commitUnload();

		assert.deepStrictEqual({ prepared, committed, counts }, {
			prepared: true,
			committed: true,
			counts: { beforeShutdown: 1, willShutdown: 1, didShutdown: 1 },
		});
	});

	test('runs shutdown listeners even when preparation is abandoned',
		async () => {
			const { lifecycleService, counts } = createLifecycleService();
			let listenerRan = false;
			disposables.add(lifecycleService.onBeforeShutdown(event => {
				listenerRan = true;
				event.veto(true, 'test.unsavedWorkingCopy');
			}));
			const coordinator = createCoordinator(lifecycleService);

			const prepared = await coordinator.prepareUnloadForCommit();

			// "Still usable" is the claim, not "untouched": listeners that
			// latch state have already latched it by the time a veto comes
			// back.
			assert.deepStrictEqual({
				prepared,
				listenerRan,
				willShutdown: lifecycleService.willShutdown,
				willShutdownFired: counts.willShutdown,
			}, {
				prepared: false,
				listenerRan: true,
				willShutdown: false,
				willShutdownFired: 0,
			});
		});

	test('refuses to unload without two-phase lifecycle support', async () => {
		let shutdowns = 0;
		const lifecycleService = {
			async shutdown() {
				shutdowns++;
			},
		} as unknown as ILifecycleService;
		const coordinator = createCoordinator(lifecycleService);

		assert.deepStrictEqual({
			prepared: await coordinator.prepareUnloadForCommit(),
			committed: await coordinator.commitUnload(),
			shutdowns,
		}, {
			prepared: false,
			committed: false,
			shutdowns: 0,
		});
	});

	test('reports a failed preparation as a refusal', async () => {
		const lifecycleService = {
			async prepareShutdown(): Promise<boolean> {
				throw new Error('preparation failed');
			},
			async commitShutdown(): Promise<void> { },
		} as unknown as ILifecycleService;
		const coordinator = createCoordinator(lifecycleService);

		assert.deepStrictEqual({
			prepared: await coordinator.prepareUnload(),
			committed: await coordinator.commitUnload(),
		}, {
			prepared: false,
			committed: false,
		});
	});

	test('lets only the newest preparation run the shutdown listeners',
		async () => {
			const { lifecycleService, counts } = createLifecycleService();
			const settles: DeferredPromise<boolean>[] = [];
			const coordinator = createCoordinator(lifecycleService, () => {
				const settle = new DeferredPromise<boolean>();
				settles.push(settle);
				return settle.p;
			});

			const older = coordinator.prepareUnloadForCommit('reload');
			const newer = coordinator.prepareUnloadForCommit();
			await waitForMicrotasks(() => settles.length === 2);
			await settles[0].complete(true);
			const olderPrepared = await older;
			const beforeShutdownAfterOlder = counts.beforeShutdown;
			const committedOlder = await coordinator.commitUnload();
			await settles[1].complete(true);

			assert.deepStrictEqual({
				olderPrepared,
				beforeShutdownAfterOlder,
				committedOlder,
				newerPrepared: await newer,
				counts,
			}, {
				olderPrepared: false,
				beforeShutdownAfterOlder: 0,
				committedOlder: false,
				newerPrepared: true,
				counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
			});
		});

	test('passes the reload reason on to the commit only for a reload',
		async () => {
			const reasons: (ShutdownReason | undefined)[] = [];
			const createService = () => ({
				async prepareShutdown() { return false; },
				async commitShutdown(
					_settle: unknown,
					reason?: ShutdownReason
				) {
					reasons.push(reason);
					return true;
				},
			} as unknown as ILifecycleService);

			for (const reason of ['reload', undefined] as const) {
				const coordinator = createCoordinator(createService());
				await coordinator.prepareUnloadForCommit(reason);
				await coordinator.commitUnload();
			}

			assert.deepStrictEqual(
				reasons,
				[ShutdownReason.RELOAD, undefined]
			);
		});

	test('refuses either half when pending edits cannot be checked',
		async () => {
			const { lifecycleService, counts } = createLifecycleService();
			let fails = true;
			const coordinator = createCoordinator(lifecycleService, async () => {
				if (fails) {
					throw new Error('no backup tracker');
				}
				return true;
			});

			const preparedFailing = await coordinator.prepareUnloadForCommit();
			fails = false;
			const prepared = await coordinator.prepareUnloadForCommit();
			fails = true;
			const committed = await coordinator.commitUnload();

			assert.deepStrictEqual({
				preparedFailing,
				prepared,
				committed,
				counts,
			}, {
				preparedFailing: false,
				prepared: true,
				committed: false,
				counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
			});
		});
});
