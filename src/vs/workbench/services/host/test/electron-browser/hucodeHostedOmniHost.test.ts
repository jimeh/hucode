/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { errorHandler } from '../../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IChannel } from '../../../../../base/parts/ipc/common/ipc.js';
import { IMainProcessService } from '../../../../../platform/ipc/common/mainProcessService.js';
import { FocusMode, INativeHostService } from '../../../../../platform/native/common/native.js';
import { IRectangle } from '../../../../../platform/window/common/window.js';
import {
	HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
	IHucodeHostedShellState,
} from '../../../../../platform/window/common/hucodeHostedShellService.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { INativeWorkbenchEnvironmentService } from '../../../../services/environment/electron-browser/environmentService.js';
import { createHucodeWorkbenchNativeHostService, focusHucodeHostedOmniWorkbench, getHucodeHostedOmniScreenshot, HucodeHostedOmniFocusTracker } from '../../electron-browser/hucodeHostedOmniHost.js';

suite('HucodeHostedOmniHost', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	const hostedState = (
		active: boolean,
		visible: boolean
	): IHucodeHostedShellState => ({
		...HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
		available: true,
		active,
		visible,
		lifecycleState: 'active',
	});

	const createNativeHostService = (windowId: number) => {
		const focusEmitter = disposables.add(new Emitter<number>());
		const blurEmitter = disposables.add(new Emitter<number>());
		let activeWindowId: number | undefined;
		let getActiveWindowId = async () => activeWindowId;

		const service = {
			windowId,
			onDidFocusMainOrAuxiliaryWindow: focusEmitter.event,
			onDidBlurMainOrAuxiliaryWindow: blurEmitter.event,
			async getActiveWindowId(): Promise<number | undefined> {
				return getActiveWindowId();
			}
		} as Partial<INativeHostService> as INativeHostService;

		return {
			service,
			focusEmitter,
			blurEmitter,
			setActiveWindowId(id: number | undefined): void {
				activeWindowId = id;
			},
			setGetActiveWindowId(
				get: () => Promise<number | undefined>
			): void {
				getActiveWindowId = get;
			}
		};
	};

	const createShellService = (
		state: IHucodeHostedShellState = hostedState(false, false)
	) => {
		const stateEmitter = disposables.add(
			new Emitter<IHucodeHostedShellState>()
		);
		const screenshots: { rect?: IRectangle }[] = [];
		const focusRequests: Parameters<
			IHucodeHostedShellService['focusSelf']
		>[0][] = [];
		const unavailable = async () =>
			HucodeHostedShellOperationOutcome.Unavailable;
		let getState = async () => state;

		const service = {
			_serviceBrand: undefined,
			onDidChangeState: stateEmitter.event,
			async getState(): Promise<IHucodeHostedShellState> {
				return getState();
			},
			notifyReady: async () => ({
				outcome: HucodeHostedShellOperationOutcome.Unavailable,
			}),
			closeSelf: unavailable,
			reopenSelfInNormalWindow: unavailable,
			reloadSelf: unavailable,
			async focusSelf(options) {
				focusRequests.push(options);
				return HucodeHostedShellOperationOutcome.Accepted;
			},
			focusShell: unavailable,
			requestShellAction: unavailable,
			navigateToFolder: unavailable,
			triggerPasteInSelf: unavailable,
			async captureSelfScreenshot(
				rect?: IRectangle
			): Promise<VSBuffer | undefined> {
				screenshots.push({ rect });
				return VSBuffer.fromString('screenshot');
			}
		} satisfies IHucodeHostedShellService;

		return {
			service,
			stateEmitter,
			screenshots,
			focusRequests,
			setState(nextState: IHucodeHostedShellState): void {
				state = nextState;
			},
			setGetState(
				get: () => Promise<IHucodeHostedShellState>
			): void {
				getState = get;
			}
		};
	};

	const environment = (
		options: {
			isHostedOmniWorkspace?: boolean;
			hostedInstanceId?: string;
		}
	): IWorkbenchEnvironmentService =>
		options as Partial<IWorkbenchEnvironmentService> as IWorkbenchEnvironmentService;

	test('does not override normal workbench focus state', async () => {
		const nativeHost = createNativeHostService(1);
		const shell = createShellService();
		const tracker = disposables.add(new HucodeHostedOmniFocusTracker(
			nativeHost.service,
			environment({}),
			shell.service,
			() => false
		));

		assert.strictEqual(tracker.hasFocus, undefined);
		assert.strictEqual(await tracker.hadLastFocus(), undefined);
	});

	test('tracks hosted workspace focus from shell and window state', async () => {
		const nativeHost = createNativeHostService(1);
		const shell = createShellService(hostedState(false, false));
		let focusEvents = 0;
		const tracker = disposables.add(new HucodeHostedOmniFocusTracker(
			nativeHost.service,
			environment({
				isHostedOmniWorkspace: true,
				hostedInstanceId: 'instance'
			}),
			shell.service,
			() => false
		));
		disposables.add(tracker.onDidChangeFocus(() => focusEvents++));

		await timeout(0);
		assert.strictEqual(tracker.hasFocus, false);

		nativeHost.focusEmitter.fire(1);
		assert.strictEqual(tracker.hasFocus, false);
		assert.strictEqual(focusEvents, 0);

		shell.stateEmitter.fire(hostedState(true, true));
		assert.strictEqual(tracker.hasFocus, true);
		assert.strictEqual(focusEvents, 1);

		shell.stateEmitter.fire(hostedState(false, true));
		assert.strictEqual(tracker.hasFocus, false);
		assert.strictEqual(focusEvents, 2);
	});

	test('refreshes hosted state when checking last focus', async () => {
		const nativeHost = createNativeHostService(1);
		const shell = createShellService(hostedState(true, true));
		const tracker = disposables.add(new HucodeHostedOmniFocusTracker(
			nativeHost.service,
			environment({
				isHostedOmniWorkspace: true,
				hostedInstanceId: 'instance'
			}),
			shell.service,
			() => false
		));

		nativeHost.setActiveWindowId(2);
		assert.strictEqual(await tracker.hadLastFocus(), false);

		nativeHost.setActiveWindowId(1);
		assert.strictEqual(await tracker.hadLastFocus(), true);
	});

	test('live focus state supersedes delayed initialization snapshots',
		async () => {
			const activeWindowSnapshot =
				new DeferredPromise<number | undefined>();
			const hostedSnapshot =
				new DeferredPromise<IHucodeHostedShellState>();
			const nativeHost = createNativeHostService(1);
			const shell = createShellService();
			nativeHost.setGetActiveWindowId(() => activeWindowSnapshot.p);
			shell.setGetState(() => hostedSnapshot.p);
			const tracker = disposables.add(new HucodeHostedOmniFocusTracker(
				nativeHost.service,
				environment({ isHostedOmniWorkspace: true }),
				shell.service,
				() => false
			));

			nativeHost.focusEmitter.fire(1);
			shell.stateEmitter.fire(hostedState(true, true));
			activeWindowSnapshot.complete(2);
			hostedSnapshot.complete(hostedState(false, false));
			await timeout(0);

			assert.strictEqual(tracker.hasFocus, true);
		}
	);

	test('live focus state supersedes delayed last-focus refreshes',
		async () => {
			const nativeHost = createNativeHostService(1);
			nativeHost.setActiveWindowId(1);
			const shell = createShellService(hostedState(true, true));
			const tracker = disposables.add(new HucodeHostedOmniFocusTracker(
				nativeHost.service,
				environment({ isHostedOmniWorkspace: true }),
				shell.service,
				() => false
			));
			await timeout(0);

			const activeWindowSnapshot =
				new DeferredPromise<number | undefined>();
			nativeHost.setGetActiveWindowId(() => activeWindowSnapshot.p);
			const blurred = tracker.hadLastFocus();
			nativeHost.blurEmitter.fire(1);
			activeWindowSnapshot.complete(1);
			assert.strictEqual(await blurred, false);

			nativeHost.setActiveWindowId(1);
			nativeHost.setGetActiveWindowId(async () => 1);
			nativeHost.focusEmitter.fire(1);
			const hostedSnapshot =
				new DeferredPromise<IHucodeHostedShellState>();
			const hostedSnapshotStarted = new DeferredPromise<void>();
			shell.setGetState(() => {
				hostedSnapshotStarted.complete();
				return hostedSnapshot.p;
			});
			const hidden = tracker.hadLastFocus();
			await hostedSnapshotStarted.p;
			shell.stateEmitter.fire(hostedState(false, false));
			hostedSnapshot.complete(hostedState(true, true));

			assert.strictEqual(await hidden, false);
		}
	);

	test('routes hosted screenshots through the bound capability', async () => {
		const shell = createShellService();
		const rect = { x: 1, y: 2, width: 3, height: 4 };

		const screenshot = await getHucodeHostedOmniScreenshot(
			environment({ isHostedOmniWorkspace: true }),
			shell.service,
			rect
		);

		assert.strictEqual(screenshot?.toString(), 'screenshot');
		assert.deepStrictEqual(shell.screenshots, [{ rect }]);
		assert.strictEqual(
			getHucodeHostedOmniScreenshot(
				environment({}),
				shell.service,
				rect
			),
			undefined
		);
	});

	test('names the workbench in every window controls report', async () => {
		const report = async (
			options: Parameters<typeof environment>[0]
		) => {
			const sent: unknown[] = [];
			const channel: IChannel = {
				call: async <T>(command: string, args: unknown): Promise<T> => {
					sent.push([command, args]);
					return undefined as T;
				},
				listen: () => Event.None as Event<never>,
			};
			const service = createHucodeWorkbenchNativeHostService(
				{
					...options,
					window: { id: 1 },
				} as INativeWorkbenchEnvironmentService,
				{ getChannel: () => channel } as Partial<IMainProcessService> as
				IMainProcessService
			);
			await service.updateWindowControls({ targetWindowId: 1, height: 35 });
			await service.updateWindowControls({ targetWindowId: 1, dimmed: true });
			return sent;
		};

		assert.deepStrictEqual({
			hosted: await report({
				isHostedOmniWorkspace: true,
				hostedInstanceId: 'instance',
			}),
			regular: await report({}),
		}, {
			hosted: [
				['updateWindowControls', [1, {
					targetWindowId: 1,
					height: 35,
					hostedInstanceId: 'instance',
				}]],
				['updateWindowControls', [1, {
					targetWindowId: 1,
					dimmed: true,
					hostedInstanceId: 'instance',
				}]],
			],
			regular: [
				['updateWindowControls', [1, { targetWindowId: 1, height: 35 }]],
				['updateWindowControls', [1, { targetWindowId: 1, dimmed: true }]],
			],
		});
	});

	test('focuses the hosted workbench in place of its owner window', async () => {
		const shell = createShellService();
		const hosted = environment({ isHostedOmniWorkspace: true });

		await focusHucodeHostedOmniWorkbench(
			hosted,
			shell.service,
			true,
			undefined
		);
		await focusHucodeHostedOmniWorkbench(
			hosted,
			shell.service,
			true,
			FocusMode.Force
		);
		assert.deepStrictEqual(
			shell.focusRequests,
			[{ force: false }, { force: true }]
		);

		// These keep the native window focus: a regular workbench, another
		// window such as an auxiliary one, and a notification-only request.
		assert.deepStrictEqual([
			focusHucodeHostedOmniWorkbench(
				environment({}),
				shell.service,
				true,
				FocusMode.Force
			),
			focusHucodeHostedOmniWorkbench(
				hosted,
				shell.service,
				false,
				FocusMode.Force
			),
			focusHucodeHostedOmniWorkbench(
				hosted,
				shell.service,
				true,
				FocusMode.Notify
			),
		], [undefined, undefined, undefined]);
		assert.strictEqual(shell.focusRequests.length, 2);
	});

	test('a failed hosted focus request does not fail its caller', async () => {
		const shell = createShellService();
		const failure = new Error('connection closed');
		shell.service.focusSelf = async () => {
			throw failure;
		};
		const originalHandler = errorHandler.getUnexpectedErrorHandler();
		const errors: unknown[] = [];
		errorHandler.setUnexpectedErrorHandler(error => errors.push(error));
		try {
			await focusHucodeHostedOmniWorkbench(
				environment({ isHostedOmniWorkspace: true }),
				shell.service,
				true,
				FocusMode.Force
			);
		} finally {
			errorHandler.setUnexpectedErrorHandler(originalHandler);
		}

		assert.deepStrictEqual(errors, [failure]);
	});
});
