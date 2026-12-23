/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { IHostService, IToastOptions, IToastResult } from '../browser/host.js';
import { FocusMode, INativeHostService } from '../../../../platform/native/common/native.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { ILabelService, Verbosity } from '../../../../platform/label/common/label.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';
import { IWindowOpenable, IOpenWindowOptions, isFolderToOpen, isWorkspaceToOpen, IOpenEmptyWindowOptions, IPoint, IRectangle, IOpenedAuxiliaryWindow, IOpenedMainWindow } from '../../../../platform/window/common/window.js';
import { Disposable, DisposableSet, IDisposable } from '../../../../base/common/lifecycle.js';
import { INativeWorkbenchEnvironmentService } from '../../environment/electron-browser/environmentService.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { disposableWindowInterval, getActiveDocument, getWindowId, getWindowsCount, hasWindow, onDidRegisterWindow } from '../../../../base/browser/dom.js';
import { memoize } from '../../../../base/common/decorators.js';
import { isAuxiliaryWindow, mainWindow } from '../../../../base/browser/window.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { showBrowserToast } from '../browser/toasts.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IProjectManagerService } from '../../../../platform/projectManager/common/projectManager.js';
import { IHucodeHostedShellService } from '../../../../platform/window/common/hucodeHostedShellService.js';
import { IHucodeShellControllerService } from
	'../../../../platform/window/common/hucodeShellControllerService.js';
import { HucodeHostedWindowActivity } from '../browser/hucodeHostedWindowActivity.js';
import { tryOpenHucodeOmniWindow } from './hucodeOmniOpen.js';
import { createHucodeWorkbenchNativeHostService, focusHucodeHostedOmniWorkbench, getHucodeHostedOmniScreenshot, HucodeHostedOmniFocusTracker } from './hucodeHostedOmniHost.js';

// @ts-expect-error: interface is implemented via proxy
class WorkbenchNativeHostService implements INativeHostService {

	declare readonly _serviceBrand: undefined;

	constructor(
		@INativeWorkbenchEnvironmentService environmentService: INativeWorkbenchEnvironmentService,
		@IMainProcessService mainProcessService: IMainProcessService,
		@IHucodeHostedShellService hucodeHostedShellService: IHucodeHostedShellService
	) {
		return createHucodeWorkbenchNativeHostService(
			environmentService,
			mainProcessService,
			hucodeHostedShellService
		) as unknown as WorkbenchNativeHostService;
	}
}

class WorkbenchHostService extends Disposable implements IHostService {

	declare readonly _serviceBrand: undefined;

	private readonly hucodeHostedOmniFocusTracker: HucodeHostedOmniFocusTracker;
	readonly hucodeHostedWindowActivity: HucodeHostedWindowActivity | undefined;

	constructor(
		@INativeHostService private readonly nativeHostService: INativeHostService,
		@ILabelService private readonly labelService: ILabelService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@IHucodeShellControllerService private readonly hucodeShellService: IHucodeShellControllerService,
		@IHucodeHostedShellService private readonly hucodeHostedShellService: IHucodeHostedShellService,
		@IProjectManagerService private readonly projectManagerService: IProjectManagerService
	) {
		super();

		this.hucodeHostedOmniFocusTracker = this._register(
			new HucodeHostedOmniFocusTracker(
				nativeHostService,
				environmentService,
				hucodeHostedShellService
			)
		);

		this.hucodeHostedWindowActivity = environmentService.isHostedOmniWorkspace
			? this._register(new HucodeHostedWindowActivity(hucodeHostedShellService))
			: undefined;

		this.onDidChangeFocus = Event.latch(
			Event.any(
				Event.map(Event.filter(this.nativeHostService.onDidFocusMainOrAuxiliaryWindow, id => hasWindow(id), this._store), () => this.hasFocus, this._store),
				Event.map(Event.filter(this.nativeHostService.onDidBlurMainOrAuxiliaryWindow, id => hasWindow(id), this._store), () => this.hasFocus, this._store),
				Event.map(this.onDidChangeActiveWindow, () => this.hasFocus, this._store),
				Event.map(this.hucodeHostedOmniFocusTracker.onDidChangeFocus, () => this.hasFocus, this._store)
			), undefined, this._store
		);

		this.onDidChangeFullScreen = Event.filter(this.nativeHostService.onDidChangeWindowFullScreen, e => hasWindow(e.windowId), this._store);

		this.registerListeners();
	}

	private registerListeners(): void {

		// Make sure to hide all OS toasts when the window gains focus
		this._register(this.onDidChangeFocus(focus => {
			if (focus) {
				this.clearToasts();
			}
		}));
	}

	//#region Focus

	readonly onDidChangeFocus: Event<boolean>;

	get hasFocus(): boolean {
		return this.hucodeHostedOmniFocusTracker.hasFocus ??
			getActiveDocument().hasFocus();
	}

	async hadLastFocus(): Promise<boolean> {
		const hucodeHadLastFocus =
			await this.hucodeHostedOmniFocusTracker.hadLastFocus();
		if (hucodeHadLastFocus !== undefined) {
			return hucodeHadLastFocus;
		}

		const activeWindowId = await this.nativeHostService.getActiveWindowId();

		if (typeof activeWindowId === 'undefined') {
			return false;
		}

		return activeWindowId === this.nativeHostService.windowId;
	}

	//#endregion

	//#region Window

	@memoize
	get onDidChangeActiveWindow(): Event<number> {
		const emitter = this._register(new Emitter<number>());

		// Emit via native focus tracking
		this._register(Event.filter(this.nativeHostService.onDidFocusMainOrAuxiliaryWindow, id => hasWindow(id), this._store)(id => emitter.fire(id)));

		this._register(onDidRegisterWindow(({ window, disposables }) => {

			// Emit via interval: immediately when opening an auxiliary window,
			// it is possible that document focus has not yet changed, so we
			// poll for a while to ensure we catch the event.
			disposables.add(disposableWindowInterval(window, () => {
				const hasFocus = window.document.hasFocus();
				if (hasFocus) {
					emitter.fire(window.vscodeWindowId);
				}

				return hasFocus;
			}, 100, 20));
		}));

		return Event.latch(emitter.event, undefined, this._store);
	}

	readonly onDidChangeFullScreen: Event<{ readonly windowId: number; readonly fullscreen: boolean }>;

	openWindow(options?: IOpenEmptyWindowOptions): Promise<void>;
	openWindow(toOpen: IWindowOpenable[], options?: IOpenWindowOptions): Promise<void>;
	openWindow(arg1?: IOpenEmptyWindowOptions | IWindowOpenable[], arg2?: IOpenWindowOptions): Promise<void> {
		if (Array.isArray(arg1)) {
			return this.doOpenWindow(arg1, arg2);
		}

		return this.doOpenEmptyWindow(arg1);
	}

	private async doOpenWindow(toOpen: IWindowOpenable[], options?: IOpenWindowOptions): Promise<void> {
		const remoteAuthority = this.environmentService.remoteAuthority;
		if (remoteAuthority) {
			toOpen.forEach(openable => openable.label = openable.label || this.getRecentLabel(openable));

			if (options?.remoteAuthority === undefined) {
				// set the remoteAuthority of the window the request came from.
				// It will be used when the input is neither file nor vscode-remote.
				options = options ? { ...options, remoteAuthority } : { remoteAuthority };
			}
		}

		if (await tryOpenHucodeOmniWindow(
			toOpen,
			options,
			this.nativeHostService,
			this.environmentService,
			this.hucodeShellService,
			this.hucodeHostedShellService,
			this.projectManagerService
		)) {
			return;
		}

		return this.nativeHostService.openWindow(toOpen, options);
	}

	private getRecentLabel(openable: IWindowOpenable): string {
		if (isFolderToOpen(openable)) {
			return this.labelService.getWorkspaceLabel(openable.folderUri, { verbose: Verbosity.LONG });
		}

		if (isWorkspaceToOpen(openable)) {
			return this.labelService.getWorkspaceLabel({ id: '', configPath: openable.workspaceUri }, { verbose: Verbosity.LONG });
		}

		return this.labelService.getUriLabel(openable.fileUri, { appendWorkspaceSuffix: true });
	}

	private doOpenEmptyWindow(options?: IOpenEmptyWindowOptions): Promise<void> {
		const remoteAuthority = this.environmentService.remoteAuthority;
		if (!!remoteAuthority && options?.remoteAuthority === undefined) {
			// set the remoteAuthority of the window the request came from
			options = options ? { ...options, remoteAuthority } : { remoteAuthority };
		}
		return this.nativeHostService.openWindow(options);
	}

	toggleFullScreen(targetWindow: Window): Promise<void> {
		return this.nativeHostService.toggleFullScreen({ targetWindowId: isAuxiliaryWindow(targetWindow) ? targetWindow.vscodeWindowId : undefined });
	}

	async moveTop(targetWindow: Window): Promise<void> {
		if (getWindowsCount() <= 1) {
			return; // does not apply when only one window is opened
		}

		return this.nativeHostService.moveWindowTop(isAuxiliaryWindow(targetWindow) ? { targetWindowId: targetWindow.vscodeWindowId } : undefined);
	}

	async setWindowDimmed(targetWindow: Window, dimmed: boolean): Promise<void> {
		return this.nativeHostService.updateWindowControls({ dimmed, targetWindowId: getWindowId(targetWindow) });
	}

	getCursorScreenPoint(): Promise<{ readonly point: IPoint; readonly display: IRectangle }> {
		return this.nativeHostService.getCursorScreenPoint();
	}

	getWindows(options: { includeAuxiliaryWindows: true }): Promise<Array<IOpenedMainWindow | IOpenedAuxiliaryWindow>>;
	getWindows(options: { includeAuxiliaryWindows: false }): Promise<Array<IOpenedMainWindow>>;
	getWindows(options: { includeAuxiliaryWindows: boolean }): Promise<Array<IOpenedMainWindow | IOpenedAuxiliaryWindow>> {
		if (options.includeAuxiliaryWindows === false) {
			return this.nativeHostService.getWindows({ includeAuxiliaryWindows: false });
		}

		return this.nativeHostService.getWindows({ includeAuxiliaryWindows: true });
	}

	//#endregion

	//#region Lifecycle

	focus(targetWindow: Window, options?: { mode?: FocusMode }): Promise<void> {
		const hucodeFocus = focusHucodeHostedOmniWorkbench(
			this.environmentService,
			this.hucodeHostedShellService,
			getWindowId(targetWindow) === this.nativeHostService.windowId,
			options?.mode
		);
		if (hucodeFocus) {
			return hucodeFocus;
		}

		return this.nativeHostService.focusWindow({
			mode: options?.mode,
			targetWindowId: getWindowId(targetWindow)
		});
	}

	restart(): Promise<void> {
		return this.nativeHostService.relaunch();
	}

	reload(options?: { disableExtensions?: boolean }): Promise<void> {
		return this.nativeHostService.reload(options);
	}

	close(): Promise<void> {
		return this.nativeHostService.closeWindow();
	}

	shutdown(): Promise<void> {
		return this.nativeHostService.quit();
	}

	async withExpectedShutdown<T>(expectedShutdownTask: () => Promise<T>): Promise<T> {
		return await expectedShutdownTask();
	}

	//#endregion

	//#region Screenshots

	getScreenshot(rect?: IRectangle, targetWindow?: Window): Promise<VSBuffer | undefined> {
		// A hosted workbench's main window is a view inside the Omni window, so
		// only the shell can capture it. Auxiliary windows are native windows.
		if (!targetWindow || targetWindow === mainWindow) {
			const hucodeScreenshot = getHucodeHostedOmniScreenshot(
				this.environmentService,
				this.hucodeHostedShellService,
				rect
			);
			if (hucodeScreenshot) {
				return hucodeScreenshot;
			}
		}

		return this.nativeHostService.getScreenshot(rect, targetWindow ? { targetWindowId: getWindowId(targetWindow) } : undefined);
	}

	//#endregion

	//#region Native Handle

	private _nativeWindowHandleCache = new Map<number, Promise<VSBuffer | undefined>>();
	async getNativeWindowHandle(windowId: number): Promise<VSBuffer | undefined> {
		if (!this._nativeWindowHandleCache.has(windowId)) {
			this._nativeWindowHandleCache.set(windowId, this.nativeHostService.getNativeWindowHandle(windowId));
		}
		return this._nativeWindowHandleCache.get(windowId)!;
	}

	//#endregion

	//#region Toast Notifications

	private readonly activeBrowserToasts = this._register(new DisposableSet());

	async showToast(options: IToastOptions, token: CancellationToken): Promise<IToastResult> {
		const id = generateUuid();
		const listener = token.onCancellationRequested(() => this.nativeHostService.clearToast(id));

		try {
			// Try native OS notifications first
			const nativeToast = await this.nativeHostService.showToast({ ...options, id });
			if (nativeToast.supported) {
				return nativeToast;
			}

			// Then fallback to browser notifications
			return await showBrowserToast({
				onDidCreateToast: (toast: IDisposable) => this.activeBrowserToasts.add(toast),
				onDidDisposeToast: (toast: IDisposable) => this.activeBrowserToasts.deleteAndDispose(toast)
			}, options, token);
		} finally {
			listener.dispose();
		}
	}

	private async clearToasts(): Promise<void> {
		await this.nativeHostService.clearToasts();

		this.activeBrowserToasts.clearAndDisposeAll();
	}

	//#endregion
}

registerSingleton(IHostService, WorkbenchHostService, InstantiationType.Delayed);
registerSingleton(INativeHostService, WorkbenchNativeHostService, InstantiationType.Delayed);
