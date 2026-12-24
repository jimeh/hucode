/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../../base/test/common/utils.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { InMemoryStorageService, WillSaveStateReason } from
	'../../../../../platform/storage/common/storage.js';
import { BrowserLifecycleService } from '../../browser/lifecycleService.js';
import { ShutdownReason, StartupKind } from '../../common/lifecycle.js';

suite('Hucode BrowserLifecycleService two-phase shutdown', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	interface IShutdownCounts {
		beforeShutdown: number;
		willShutdown: number;
		didShutdown: number;
	}

	function createService(): {
		readonly service: BrowserLifecycleService;
		readonly counts: IShutdownCounts;
		readonly storageService: InMemoryStorageService;
	} {
		const storageService = disposables.add(new InMemoryStorageService());
		const service = disposables.add(new BrowserLifecycleService(
			new NullLogService(),
			storageService
		));
		const counts: IShutdownCounts = {
			beforeShutdown: 0,
			willShutdown: 0,
			didShutdown: 0,
		};
		disposables.add(service.onBeforeShutdown(() => {
			counts.beforeShutdown++;
		}));
		disposables.add(service.onWillShutdown(() => { counts.willShutdown++; }));
		disposables.add(service.onDidShutdown(() => { counts.didShutdown++; }));
		return { service, counts, storageService };
	}

	function startNextService(
		storageService: InMemoryStorageService
	): BrowserLifecycleService {
		return disposables.add(new BrowserLifecycleService(
			new NullLogService(),
			storageService
		));
	}

	test('shutdown() still ignores vetoes and unloads once', async () => {
		const { service, counts } = createService();
		disposables.add(service.onBeforeShutdown(event => {
			event.veto(true, 'test.veto');
		}));

		await service.shutdown();

		assert.deepStrictEqual({
			counts,
			willShutdown: service.willShutdown,
		}, {
			counts: { beforeShutdown: 1, willShutdown: 1, didShutdown: 1 },
			willShutdown: true,
		});
	});

	test('shutdown() unloads only once when called again', async () => {
		const { service, counts } = createService();

		await service.shutdown();
		await service.shutdown();

		assert.deepStrictEqual(counts, {
			beforeShutdown: 2,
			willShutdown: 1,
			didShutdown: 1,
		});
	});

	test('prepareShutdown() reports a veto and unloads nothing', async () => {
		const { service, counts } = createService();
		disposables.add(service.onBeforeShutdown(event => {
			event.veto(true, 'test.veto');
		}));

		const veto = await service.prepareShutdown();

		assert.deepStrictEqual({
			veto,
			counts,
			willShutdown: service.willShutdown,
		}, {
			veto: true,
			counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
			willShutdown: false,
		});
	});

	test('prepareShutdown() treats a promised veto answer as a veto',
		async () => {
			const { service } = createService();
			disposables.add(service.onBeforeShutdown(event => {
				event.veto(Promise.resolve(false), 'test.asyncVeto');
			}));

			assert.strictEqual(await service.prepareShutdown(), true);
		});

	test('prepareShutdown() reports no veto when nothing vetoes', async () => {
		const { service, counts } = createService();

		const veto = await service.prepareShutdown();

		assert.deepStrictEqual({ veto, counts }, {
			veto: false,
			counts: { beforeShutdown: 1, willShutdown: 0, didShutdown: 0 },
		});
	});

	test('commitShutdown() unloads without asking for a veto again',
		async () => {
			const { service, counts } = createService();

			await service.prepareShutdown();
			await service.commitShutdown();

			assert.deepStrictEqual({
				counts,
				willShutdown: service.willShutdown,
			}, {
				counts: { beforeShutdown: 1, willShutdown: 1, didShutdown: 1 },
				willShutdown: true,
			});
		});

	test('commitShutdown() unloads only once', async () => {
		const { service, counts } = createService();

		await service.prepareShutdown();
		await service.commitShutdown();
		await service.commitShutdown();

		assert.deepStrictEqual(counts, {
			beforeShutdown: 1,
			willShutdown: 1,
			didShutdown: 1,
		});
	});

	test('prepareShutdown() treats a refused settle as a veto of its own',
		async () => {
			const { service, counts } = createService();

			const veto = await service.prepareShutdown(async () => false);

			assert.deepStrictEqual({ veto, counts }, {
				veto: true,
				counts: { beforeShutdown: 0, willShutdown: 0, didShutdown: 0 },
			});
		});

	test('commitShutdown() settles again after the flush and can refuse',
		async () => {
			const { service, counts, storageService } = createService();
			const answers = [true, false];
			const settles: number[] = [];

			const refused = await service.commitShutdown(async () => {
				settles.push(answers.length);
				return answers.shift()!;
			}, ShutdownReason.RELOAD);
			const afterRefusal = { ...counts };
			// The next shutdown must not still look like a reload.
			await storageService.flush(WillSaveStateReason.SHUTDOWN);
			const nextStart = startNextService(storageService).startupKind;
			const committed = await service.commitShutdown(async () => true);

			assert.deepStrictEqual({
				refused,
				settles: settles.length,
				afterRefusal,
				nextStart,
				committed,
				afterCommit: counts,
			}, {
				refused: false,
				settles: 2,
				afterRefusal: {
					beforeShutdown: 0,
					willShutdown: 0,
					didShutdown: 0,
				},
				nextStart: StartupKind.NewWindow,
				committed: true,
				afterCommit: {
					beforeShutdown: 0,
					willShutdown: 1,
					didShutdown: 1,
				},
			});
		});

	test('commitShutdown() makes the next start a reload only when told so',
		async () => {
			const kinds = [];
			for (const reason of [ShutdownReason.RELOAD, undefined]) {
				const { service, storageService } = createService();
				await service.prepareShutdown();
				await service.commitShutdown(async () => true, reason);
				kinds.push(startNextService(storageService).startupKind);
			}

			assert.deepStrictEqual(
				kinds,
				[StartupKind.ReloadedWindow, StartupKind.NewWindow]
			);
		});
});
