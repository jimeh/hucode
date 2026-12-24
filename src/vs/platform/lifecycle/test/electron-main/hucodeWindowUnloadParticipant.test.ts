/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { EventEmitter } from 'events';
import sinon from 'sinon';
import { validatedIpcMain } from
	'../../../../base/parts/ipc/electron-main/ipcMain.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { IEnvironmentMainService } from
	'../../../environment/electron-main/environmentMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import { InMemoryTestStateMainService } from
	'../../../test/electron-main/workbenchTestServices.js';
import { ICodeWindow, UnloadReason } from
	'../../../window/electron-main/window.js';
import { IHucodeWindowUnloadRequest } from
	'../../electron-main/hucodeWindowUnloadParticipant.js';
import { LifecycleMainService } from
	'../../electron-main/lifecycleMainService.js';

/** The flags that `quit()` and Electron's `before-quit` event set. */
interface IQuitState {
	_quitRequested: boolean;
	_willRestart: boolean;
	pendingQuitPromise: Promise<boolean> | undefined;
	pendingQuitPromiseResolve: ((veto: boolean) => void) | undefined;
}

suite('Hucode window unload participant', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let ipcMain: EventEmitter;
	let log: string[];
	let preparationIds: string[];
	let shellVetoes: boolean;
	let service: LifecycleMainService;
	let window: ICodeWindow;

	setup(() => {
		ipcMain = new EventEmitter();
		sinon.stub(validatedIpcMain, 'on').callsFake((channel, listener) => {
			ipcMain.on(channel, listener);
			return validatedIpcMain;
		});
		sinon.stub(validatedIpcMain, 'once').callsFake((channel, listener) => {
			ipcMain.once(channel, listener);
			return validatedIpcMain;
		});
		sinon.stub(validatedIpcMain, 'removeListener').callsFake(
			(channel, listener) => {
				ipcMain.removeListener(channel, listener);
				return validatedIpcMain;
			}
		);

		log = [];
		preparationIds = [];
		shellVetoes = false;
		service = store.add(new LifecycleMainService(
			new NullLogService(),
			new InMemoryTestStateMainService(),
			{ args: {} } as unknown as IEnvironmentMainService
		));
		window = {
			id: 1,
			isReady: true,
			send(channel: string, request: {
				readonly okChannel: string;
				readonly cancelChannel: string;
				readonly replyChannel: string;
				readonly reason: UnloadReason;
			}) {
				log.push(`${channel}:${request.reason}`);
				if (channel === 'vscode:onBeforeUnload') {
					preparationIds.push(request.okChannel);
					ipcMain.emit(shellVetoes
						? request.cancelChannel
						: request.okChannel);
				} else {
					ipcMain.emit(request.replyChannel);
				}
			},
		} as unknown as ICodeWindow;
	});

	teardown(() => sinon.restore());

	function participate(
		unload: (request: IHucodeWindowUnloadRequest) => Promise<boolean>
	): IHucodeWindowUnloadRequest[] {
		const requests: IHucodeWindowUnloadRequest[] = [];
		service.setHucodeWindowUnloadParticipant({
			unloadWindow: request => {
				log.push(`participant:${request.reason}`);
				requests.push(request);
				return unload(request);
			},
		});
		return requests;
	}

	/** Puts the service where it is once Electron starts closing windows. */
	function requestQuit(): { state: IQuitState; vetoed: Promise<boolean> } {
		const state = service as unknown as IQuitState;
		state._quitRequested = true;
		state._willRestart = true;
		const vetoed = new Promise<boolean>(resolve =>
			state.pendingQuitPromiseResolve = resolve);
		state.pendingQuitPromise = vetoed;
		return { state, vetoed };
	}

	test('a window without a participant unloads as before', async () => {
		const vetoed = await service.unload(window, UnloadReason.CLOSE);
		assert.deepStrictEqual({ vetoed, log }, {
			vetoed: false,
			log: [
				`vscode:onBeforeUnload:${UnloadReason.CLOSE}`,
				`vscode:onWillUnload:${UnloadReason.CLOSE}`,
			],
		});
	});

	test('the participant runs between the two phases of the window', async () => {
		const requests = participate(async () => false);
		requestQuit();
		const vetoed = await service.unload(window, UnloadReason.CLOSE);

		assert.deepStrictEqual({
			vetoed,
			log,
			window: requests[0].window === window,
			preparationId: requests[0].preparationId,
		}, {
			vetoed: false,
			// While the application quits, everyone sees that reason.
			log: [
				`vscode:onBeforeUnload:${UnloadReason.QUIT}`,
				`participant:${UnloadReason.QUIT}`,
				`vscode:onWillUnload:${UnloadReason.QUIT}`,
			],
			window: true,
			preparationId: preparationIds[0],
		});
	});

	test('the participant is not asked when the window vetoes', async () => {
		participate(async () => false);
		shellVetoes = true;
		assert.deepStrictEqual({
			vetoed: await service.unload(window, UnloadReason.CLOSE),
			log,
		}, {
			vetoed: true,
			log: [`vscode:onBeforeUnload:${UnloadReason.CLOSE}`],
		});
	});

	test('a veto or an error cancels the quit, and a later one works', async () => {
		for (const unload of [
			async () => true,
			async () => { throw new Error('hosted failure'); },
		]) {
			log.length = 0;
			participate(unload);
			const { state, vetoed: quitVetoed } = requestQuit();
			const vetoed = await service.unload(window, UnloadReason.CLOSE);
			const afterVeto = {
				vetoed,
				quitVetoed: await quitVetoed,
				quitRequested: state._quitRequested,
				willRestart: state._willRestart,
				pendingQuit: state.pendingQuitPromise,
				log: [...log],
			};
			participate(async () => false);
			requestQuit();

			assert.deepStrictEqual({
				afterVeto,
				retry: await service.unload(window, UnloadReason.CLOSE),
			}, {
				afterVeto: {
					vetoed: true,
					quitVetoed: true,
					quitRequested: false,
					willRestart: false,
					pendingQuit: undefined,
					log: [
						`vscode:onBeforeUnload:${UnloadReason.QUIT}`,
						`participant:${UnloadReason.QUIT}`,
					],
				},
				retry: false,
			});
		}
	});
});
