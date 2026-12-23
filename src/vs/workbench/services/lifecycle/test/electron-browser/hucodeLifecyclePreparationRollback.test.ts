/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ipcRenderer } from
	'../../../../../base/parts/sandbox/electron-browser/globals.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ShutdownReason } from '../../common/lifecycle.js';
import { NativeLifecycleService } from '../../electron-browser/lifecycleService.js';
import { workbenchInstantiationService } from '../../../../test/electron-browser/workbenchTestServices.js';

suite('Hucode lifecycle preparation rollback', () => {
	let lifecycleService: TestLifecycleService;
	let willUnloadListener: IpcRendererListener | undefined;
	let beforeUnloadListener: IpcRendererListener | undefined;
	const disposables = new DisposableStore();

	class TestLifecycleService extends NativeLifecycleService {
		beginPreparation(preparationId: string): void {
			super.beginShutdownPreparation(preparationId);
		}

		abandonPreparation(preparationId: string): boolean {
			return super.handleShutdownPreparationAbandoned(preparationId);
		}
	}

	setup(() => {
		const originalOn = ipcRenderer.on;
		const ipcRendererSpy = ipcRenderer as unknown as {
			on(
				channel: string,
				listener: IpcRendererListener
			): typeof ipcRenderer;
		};
		ipcRendererSpy.on = (channel, listener) => {
			if (channel === 'vscode:onWillUnload') {
				willUnloadListener = listener;
			}
			if (channel === 'vscode:onBeforeUnload') {
				beforeUnloadListener = listener;
			}
			return originalOn.call(ipcRenderer, channel, listener);
		};
		try {
			const instantiationService =
				workbenchInstantiationService(undefined, disposables);
			lifecycleService = disposables.add(
				instantiationService.createInstance(TestLifecycleService)
			);
		} finally {
			ipcRendererSpy.on = originalOn;
		}
	});

	teardown(() => {
		willUnloadListener = undefined;
		beforeUnloadListener = undefined;
		disposables.clear();
	});

	/** Delivers a before-unload request the way the main process sends it. */
	async function requestBeforeUnload(preparationId?: string): Promise<void> {
		assert.ok(beforeUnloadListener);
		await beforeUnloadListener({} as Parameters<IpcRendererListener>[0], {
			okChannel: 'vscode:testOk',
			cancelChannel: 'vscode:testCancel',
			preparationId,
			reason: ShutdownReason.CLOSE,
		});
	}

	test('a preparation abandoned before it started asks nothing', async () => {
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));

		const abandoned = requestBeforeUnload('preparation-1');
		lifecycleService.abandonPreparation('preparation-1');
		await abandoned;
		const askedWhenAbandoned = asked;
		await requestBeforeUnload('preparation-2');

		assert.deepStrictEqual({ askedWhenAbandoned, asked }, {
			askedWhenAbandoned: 0,
			asked: 1,
		});
	});

	test('a repeated request joins the preparation it repeats', async () => {
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));

		await Promise.all([
			requestBeforeUnload('preparation-1'),
			requestBeforeUnload('preparation-1'),
		]);

		assert.strictEqual(asked, 1);
	});

	test('a regular window asks synchronously', () => {
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));
		const pending = requestBeforeUnload();
		assert.strictEqual(asked, 1);
		return pending;
	});

	test('fires the shutdown rollback observable for current preparation', () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');

		const applied =
			lifecycleService.abandonPreparation('preparation-1');

		assert.strictEqual(applied, true);
		assert.strictEqual(vetoEvents, 1);
	});

	test('ignores abandonment from an older preparation', () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');
		lifecycleService.beginPreparation('preparation-2');

		const stale =
			lifecycleService.abandonPreparation('preparation-1');
		assert.strictEqual(stale, false);
		assert.strictEqual(vetoEvents, 0);

		const applied =
			lifecycleService.abandonPreparation('preparation-2');
		assert.strictEqual(applied, true);
		assert.strictEqual(vetoEvents, 1);
	});

	test('legacy will-unload commits the current preparation', async () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');

		assert.ok(willUnloadListener);
		await willUnloadListener(
			{} as Parameters<IpcRendererListener>[0],
			{
				replyChannel: 'test:onWillUnloadReply',
				reason: ShutdownReason.CLOSE,
			}
		);
		const stale =
			lifecycleService.abandonPreparation('preparation-1');

		assert.strictEqual(stale, false);
		assert.strictEqual(vetoEvents, 0);
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});

type IpcRendererListener = (
	event: Parameters<Parameters<typeof ipcRenderer.on>[1]>[0],
	...args: unknown[]
) => void | Promise<void>;
