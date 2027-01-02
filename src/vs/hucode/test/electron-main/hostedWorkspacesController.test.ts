/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { EventEmitter } from 'events';
import { mkdirSync, realpathSync, rmSync, Stats, statSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { DeferredPromise, raceTimeout, timeout } from '../../../base/common/async.js';
import { Event } from '../../../base/common/event.js';
import { basename, join } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { IEnvironmentMainService } from '../../../platform/environment/electron-main/environmentMainService.js';
import { IBrowserViewMainService } from '../../../platform/browserView/electron-main/browserViewMainService.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { ProjectCatalogSnapshot } from '../../../platform/projectManager/common/projectManager.js';
import { IIPCObjectUrl, IProtocolMainService } from '../../../platform/protocol/electron-main/protocol.js';
import {
	IUserDataProfile,
	toUserDataProfile,
} from '../../../platform/userDataProfile/common/userDataProfile.js';
import { IUserDataProfilesMainService } from
	'../../../platform/userDataProfile/electron-main/userDataProfile.js';
import { HucodeOmniWindowControls } from '../../../platform/window/electron-main/hucodeOmniWindowControls.js';
import { UnloadReason, ICodeWindow } from '../../../platform/window/electron-main/window.js';
import { INativeWindowConfiguration, IRectangle } from '../../../platform/window/common/window.js';
import {
	ADD_PROJECT_COMMAND_ID,
	COLLAPSE_ALL_PROJECTS_COMMAND_ID,
	GO_BACK_WORKTREE_COMMAND_ID,
	GO_FORWARD_WORKTREE_COMMAND_ID,
	HucodeHostedShellAction,
	REFRESH_PROJECTS_COMMAND_ID,
} from '../../../platform/window/common/hucodeHostedShellActions.js';
import { HucodeHostedShellOperationOutcome } from
	'../../../platform/window/common/hucodeHostedShellService.js';
import {
	FOCUS_PROJECT_PANE_COMMAND_ID,
	TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
} from '../../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	IHostedWorkbenchView,
	IHostedWorkbenchViewFactory,
	IHostedUnresponsiveWorkbenchRequest,
	IHucodeHostedRestoreCandidate,
	IResidentHostedWorkspacesControllerOptions,
	isHostedWorkspaceFolderUnavailableError,
	ResidentHostedWorkspacesController,
} from '../../electron-main/hostedWorkspacesController.js';
import { IHostedWorkspaceIpcMain } from
	'../../electron-main/hostedWorkbenchUnload.js';
import {
	HOSTED_WORKBENCH_PING_CHANNEL,
	IHostedWorkbenchPing,
} from '../../common/hostedWorkbenchLiveness.js';
import {
	createHucodeDesktopRestoreCandidates,
	getHucodeLegacyRetainedRestoreCandidateId,
	type HucodeCanonicalWorkbenchPath,
	HucodeDesktopWorkbenchOwnershipCoordinator,
	type IHucodeDesktopWorkbenchPath,
	selectHucodeDesktopRestoreWinners,
	transferHucodeDesktopWorkbenchToRegularWindow,
} from '../../electron-main/desktopWorkbenchOwnership.js';

/** Resolves an ownership key the way the controller does, synchronously. */
function resolvedPath(path: string): IHucodeDesktopWorkbenchPath {
	let canonicalPath: string;
	try {
		// `realpathSync.native` is not usable in the Electron test renderer and
		// would silently fall back to the unresolved path.
		canonicalPath = realpathSync(path);
	} catch {
		canonicalPath = path;
	}
	return {
		displayPath: path,
		canonicalPath: canonicalPath as HucodeCanonicalWorkbenchPath,
	};
}
import { ensureHucodeHostedFolderInCatalog } from '../../electron-main/omniWorkspaceOpen.js';
import {
	IHostedWorkspaceContractState,
	IHostedWorkspaceLifecycleContractAdapter,
	registerHostedWorkspaceLifecycleContract,
} from '../common/hostedWorkspaceLifecycleContract.js';

class RecordingLogService extends NullLogService {
	readonly warnings: string[] = [];

	override warn(message: string, ..._args: unknown[]): void {
		this.warnings.push(message);
	}
}

interface TestCapturedImage {
	isEmpty(): boolean;
	toJPEG(quality: number): Buffer;
}

function capturedImage(content: string, empty = false): TestCapturedImage {
	return { isEmpty: () => empty, toJPEG: () => Buffer.from(content) };
}

class TestWebContents extends EventEmitter {
	readonly id: number;
	private destroyed = false;
	private focused = false;
	private processId: number;
	zoomFactor = 1;
	/** Everything sent to the renderer except liveness pings. */
	readonly sent: { channel: string; request: unknown }[] = [];
	readonly pings: IHostedWorkbenchPing[] = [];
	private readonly pingWaiters: {
		readonly count: number;
		readonly reached: DeferredPromise<void>;
	}[] = [];
	autoPingReply = true;
	dialogOpen = false;
	readonly loadedUrls: string[] = [];
	readonly closeCalls: Electron.CloseOpts[] = [];
	readonly pasteCalls: number[] = [];
	readonly reloadCalls: number[] = [];
	readonly forcefullyCrashRendererCalls: number[] = [];
	readonly devToolsCalls: number[] = [];
	readonly invalidateCalls: number[] = [];
	readonly captureCalls: number[] = [];
	capturePageResult: Promise<TestCapturedImage> | undefined;
	readonly capturePageQueue: Promise<TestCapturedImage>[] = [];
	capturePageError: Error | undefined;
	loadUrlError: Error | undefined = undefined;
	loadUrlPromise: Promise<void> | undefined;
	autoBeforeUnloadReply = true;
	autoPreparationRollbackReply = true;
	sendHook: ((channel: string, request: unknown) => boolean) | undefined;
	closeHook: (() => void) | undefined;
	reloadHook: (() => void) | undefined;
	deferDestroyedEvent: boolean | Promise<void> = false;

	constructor(
		id: number,
		private readonly ipcMain: TestHostedWorkspaceIpcMain
	) {
		super();
		this.id = id;
		this.processId = id + 1000;
	}

	getProcessId(): number {
		return this.processId;
	}

	setProcessId(processId: number): void {
		this.processId = processId;
	}

	startNavigation(isSameDocument: boolean, isMainFrame: boolean): void {
		this.emit('did-start-navigation', {
			url: 'vscode-file://test/workbench',
			isSameDocument,
			isMainFrame,
			frame: null,
		} as Electron.Event<Electron.WebContentsDidStartNavigationEventParams>);
	}

	/** Replaces the document, as a load or a reload does. */
	commitNavigation(): void {
		this.emit('did-navigate');
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	isFocused(): boolean {
		return this.focused;
	}

	getZoomFactor(): number {
		return this.zoomFactor;
	}

	focus(): void {
		this.focused = true;
		this.emit('focus');
	}

	blur(): void {
		this.focused = false;
		this.emit('blur');
	}

	async loadURL(url: string): Promise<void> {
		this.loadedUrls.push(url);
		await this.loadUrlPromise;
		if (this.loadUrlError) {
			throw this.loadUrlError;
		}
	}

	send(channel: string, request: unknown): void {
		if (channel === HOSTED_WORKBENCH_PING_CHANNEL) {
			this.pings.push(request as IHostedWorkbenchPing);
			if (this.autoPingReply) {
				this.replyToPing();
			}
			for (const { count, reached } of this.pingWaiters) {
				if (this.pings.length >= count) {
					void reached.complete();
				}
			}
			return;
		}
		this.sent.push({ channel, request });
		if (this.sendHook?.(channel, request)) {
			return;
		}
		if (channel === 'vscode:onBeforeUnload' && this.autoBeforeUnloadReply) {
			const { okChannel } = request as { okChannel: string };
			setTimeout(() => this.ipcMain.emitReply(okChannel), 0);
		}
		if (channel === 'vscode:onWillUnload') {
			const { replyChannel } = request as { replyChannel: string };
			setTimeout(() => this.ipcMain.emitReply(replyChannel), 0);
		}
		if (
			channel === 'vscode:onShutdownPreparationAbandoned' &&
			this.autoPreparationRollbackReply
		) {
			const { preparationId, replyChannel } = request as {
				preparationId: string;
				replyChannel?: string;
			};
			if (replyChannel) {
				setTimeout(() => this.ipcMain.emitReply(replyChannel, {
					preparationId,
					disposition: 'applied',
				}), 0);
			}
		}
	}

	/** Resolves once main has sent this many pings altogether. */
	whenPinged(count: number): Promise<void> {
		const reached = new DeferredPromise<void>();
		this.pingWaiters.push({ count, reached });
		return this.pings.length >= count ? Promise.resolve() : reached.p;
	}

	/** Answers the latest ping, the way the hosted contribution does. */
	replyToPing(): void {
		const ping = this.pings.at(-1);
		assert.ok(ping);
		this.ipcMain.emitReply(ping.replyChannel, {
			dialogOpen: this.dialogOpen,
		});
	}

	/** Opens or closes a dialog, which the renderer reports right away. */
	setDialogOpen(dialogOpen: boolean): void {
		this.dialogOpen = dialogOpen;
		this.replyToPing();
	}

	/** Zero, so that no test can signal a real process. */
	getOSProcessId(): number {
		return 0;
	}

	close(options: Electron.CloseOpts): void {
		this.closeCalls.push(options);
		this.closeHook?.();
		this.destroyed = true;
		if (this.deferDestroyedEvent instanceof Promise) {
			void this.deferDestroyedEvent.then(() => this.emit('destroyed'));
		} else if (this.deferDestroyedEvent) {
			setTimeout(() => this.emit('destroyed'), 0);
		} else {
			this.emit('destroyed');
		}
	}

	reload(): void {
		this.reloadHook?.();
		this.reloadCalls.push(Date.now());
	}

	forcefullyCrashRenderer(): void {
		this.forcefullyCrashRendererCalls.push(Date.now());
		this.emit('render-process-gone');
	}

	toggleDevTools(): void {
		this.devToolsCalls.push(Date.now());
	}

	invalidate(): void {
		this.invalidateCalls.push(Date.now());
	}

	paste(): void {
		this.pasteCalls.push(Date.now());
	}

	async capturePage(): Promise<TestCapturedImage> {
		this.captureCalls.push(Date.now());
		if (this.capturePageError) {
			throw this.capturePageError;
		}
		return this.capturePageQueue.shift() ??
			this.capturePageResult ??
			capturedImage('test');
	}

	asElectronWebContents(): Electron.WebContents {
		return this as unknown as Electron.WebContents;
	}
}

class TestHostedWorkspaceIpcMain extends EventEmitter
	implements IHostedWorkspaceIpcMain {
	private registrationFailure: Error | undefined;

	override on(
		channel: string,
		listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void
	): this {
		if (this.registrationFailure) {
			const failure = this.registrationFailure;
			this.registrationFailure = undefined;
			throw failure;
		}
		super.on(channel, listener);
		return this;
	}

	override removeListener(
		channel: string,
		listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void
	): this {
		super.removeListener(channel, listener);
		return this;
	}

	emitReply(channel: string, ...args: unknown[]): void {
		this.emit(
			channel,
			{ senderFrame: undefined } as unknown as Electron.IpcMainEvent,
			...args
		);
	}

	failNextRegistration(error: Error): void {
		this.registrationFailure = error;
	}
}

class TestHostedWorkbenchView {
	readonly webContents: Electron.WebContents;
	readonly rawWebContents: TestWebContents;
	readonly visibleCalls: boolean[] = [];
	readonly boundsCalls: IRectangle[] = [];
	readonly backgroundColors: string[] = [];
	blurWhenHidden = false;

	constructor(webContents: TestWebContents) {
		this.rawWebContents = webContents;
		this.webContents = webContents.asElectronWebContents();
	}

	setBackgroundColor(color: string): void {
		this.backgroundColors.push(color);
	}

	setBounds(bounds: IRectangle): void {
		this.boundsCalls.push(bounds);
	}

	setVisible(visible: boolean): void {
		this.visibleCalls.push(visible);
		if (!visible && this.blurWhenHidden &&
			this.rawWebContents.isFocused()) {
			this.rawWebContents.blur();
		}
	}
}

class TestHostedWorkbenchViewFactory implements IHostedWorkbenchViewFactory {
	readonly views: TestHostedWorkbenchView[] = [];
	createViewHook: (() => void) | undefined;
	private nextWebContentsId = 1;

	constructor(
		private readonly ipcMain: TestHostedWorkspaceIpcMain,
		private readonly loadUrlErrors: Error[] = [],
		private readonly loadUrlPromises: Promise<void>[] = [],
		private readonly deferDestroyedEvents: Array<boolean | Promise<void>> = []
	) { }

	createView(): IHostedWorkbenchView {
		const view = new TestHostedWorkbenchView(
			new TestWebContents(this.nextWebContentsId++, this.ipcMain)
		);
		view.rawWebContents.loadUrlError = this.loadUrlErrors.shift();
		view.rawWebContents.loadUrlPromise = this.loadUrlPromises.shift();
		view.rawWebContents.deferDestroyedEvent =
			this.deferDestroyedEvents.shift() ?? false;
		this.views.push(view);
		this.createViewHook?.();
		return view as unknown as IHostedWorkbenchView;
	}
}

class TestIPCObjectUrl<T> implements IIPCObjectUrl<T> {
	readonly resource = URI.parse('vscode-file://test/window-config');
	value: T | undefined;
	disposed = false;
	disposeCalls = 0;
	private disposeFailure: Error | undefined;

	update(obj: T): void {
		this.value = obj;
	}

	dispose(): void {
		this.disposeCalls++;
		if (this.disposeFailure) {
			const failure = this.disposeFailure;
			this.disposeFailure = undefined;
			throw failure;
		}
		this.disposed = true;
	}

	failNextDispose(error: Error): void {
		this.disposeFailure = error;
	}
}

class TestProtocolMainService implements IProtocolMainService {
	declare readonly _serviceBrand: undefined;

	readonly objectUrls: TestIPCObjectUrl<unknown>[] = [];

	createIPCObjectUrl<T>(): IIPCObjectUrl<T> {
		const objectUrl = new TestIPCObjectUrl<T>();
		this.objectUrls.push(objectUrl as TestIPCObjectUrl<unknown>);
		return objectUrl;
	}

	addValidFileRoot() {
		return { dispose() { } };
	}

	registerManagedRemoteResourceProtocol(): void { }

	requestManagedRemoteResource(): Promise<Response> {
		throw new Error('Not implemented');
	}
}

class TestBrowserWindow extends EventEmitter {
	readonly webContents = new TestWebContents(
		900,
		new TestHostedWorkspaceIpcMain()
	).asElectronWebContents();
	readonly contentView = {
		children: [] as IHostedWorkbenchView[],
		added: [] as IHostedWorkbenchView[],
		removed: [] as IHostedWorkbenchView[],
		addChildView: (view: IHostedWorkbenchView) => {
			this.contentView.children = this.contentView.children
				.filter(child => child !== view);
			this.contentView.children.push(view);
			this.contentView.added.push(view);
		},
		removeChildView: (view: IHostedWorkbenchView) => {
			this.contentView.children = this.contentView.children
				.filter(child => child !== view);
			this.contentView.removed.push(view);
		},
	};

	getContentBounds(): Electron.Rectangle {
		return { x: 0, y: 0, width: 1200, height: 800 };
	}

	getZoomFactor(): number {
		return 1;
	}

	minimized = false;
	focusCalls = 0;
	focused = true;

	isMinimized(): boolean {
		return this.minimized;
	}

	restore(): void {
		this.minimized = false;
	}

	isFocused(): boolean {
		return this.focused;
	}

	blur(): void {
		this.focused = false;
		this.emit('blur');
	}

	focus(): void {
		this.focusCalls++;
	}

	/**
	 * Grants a requested focus the way Windows and Linux deliver it: later
	 * than the request, with the window's own contents focused before the
	 * event.
	 */
	grantFocus(): void {
		if (this.focused) {
			return;
		}
		this.focused = true;
		this.webContents.focus();
		this.emit('focus');
	}
}

class TestBrowserViewMainService {
	readonly visibleCalls: { id: number; visible: boolean }[] = [];
	readonly frontCalls: number[] = [];
	readonly destroyHostedWebContentsAttempts: number[] = [];
	readonly destroyedHostedWebContentsIds: number[] = [];
	private readonly destroyHostedWebContentsFailures =
		new Map<number, Error>();

	setHostedWebContentsVisible(id: number, visible: boolean): void {
		this.visibleCalls.push({ id, visible });
	}

	bringHostedBrowserViewsToFront(id: number): void {
		this.frontCalls.push(id);
	}

	destroyBrowserViewsForHostedWebContents(id: number): void {
		this.destroyHostedWebContentsAttempts.push(id);
		const failure = this.destroyHostedWebContentsFailures.get(id);
		if (failure) {
			this.destroyHostedWebContentsFailures.delete(id);
			throw failure;
		}
		this.destroyedHostedWebContentsIds.push(id);
	}

	failNextDestroyHostedWebContents(id: number, error: Error): void {
		this.destroyHostedWebContentsFailures.set(id, error);
	}
}

interface IHeldStatCall {
	readonly path: string;
	/** Settles with the folder's real stat at release time. */
	release(): void;
	/** Rejects with a file-system error code regardless of the folder. */
	fail(code: string): void;
}

/** Stat double that parks selected calls until a test settles them. */
class HeldStat {
	private readonly holds = new Map<string, number>();
	private readonly pending: IHeldStatCall[] = [];
	readonly calls: string[] = [];

	/** Parks the next `count` stat calls for a path. */
	hold(path: string, count = 1): void {
		this.holds.set(path, (this.holds.get(path) ?? 0) + count);
	}

	readonly stat = (path: string): Promise<Stats> => {
		this.calls.push(path);
		const remaining = this.holds.get(path) ?? 0;
		if (!remaining) {
			return (async () => statSync(path))();
		}
		this.holds.set(path, remaining - 1);
		return new Promise<Stats>((resolve, reject) => {
			this.pending.push({
				path,
				release: () => {
					try {
						resolve(statSync(path));
					} catch (error) {
						reject(error);
					}
				},
				fail: code => reject(Object.assign(new Error(code), { code })),
			});
		});
	};

	/** Waits for the next parked call for a path. */
	async next(path: string): Promise<IHeldStatCall> {
		for (let attempt = 0; attempt < 100; attempt++) {
			const index = this.pending.findIndex(call => call.path === path);
			if (index >= 0) {
				return this.pending.splice(index, 1)[0];
			}
			await timeout(0);
		}
		throw new Error(
			`No held stat for ${path}; calls: ${JSON.stringify(this.calls)}`
		);
	}
}

suite('ResidentHostedWorkspacesController', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	let tempRoot: string;
	let now: number;

	setup(() => {
		tempRoot = join(tmpdir(), `hucode-hosted-workspaces-${Date.now()}`);
		mkdirSync(tempRoot, { recursive: true });
		now = 1000;
	});

	teardown(() => {
		rmSync(tempRoot, { recursive: true, force: true });
	});

	function createWorktree(name: string): string {
		const worktreePath = join(tempRoot, name);
		mkdirSync(worktreePath, { recursive: true });
		return worktreePath;
	}

	function createProfile(
		id: string,
		workspaces: readonly URI[] = [],
		isDefault = false
	): IUserDataProfile {
		const profilesHome = URI.file('/profiles');
		return {
			...toUserDataProfile(
				id,
				id,
				URI.joinPath(profilesHome, id),
				URI.file('/profile-cache'),
				{ workspaces }
			),
			isDefault,
		};
	}

	function createController(options: {
		readonly restoreEntries?: INativeWindowConfiguration['omniResidentWorkspaces'];
		readonly retainedWorkbenches?: INativeWindowConfiguration['omniRetainedWorkbenches'];
		readonly workbenchOverlays?: INativeWindowConfiguration['omniWorkbenchOverlays'];
		readonly pendingWorkbenchAdoptions?: INativeWindowConfiguration['omniPendingWorkbenchAdoptions'];
		readonly activeWorktreePath?: string;
		readonly ids?: string[];
		readonly ipcMain?: TestHostedWorkspaceIpcMain;
		readonly loadUrlErrors?: Error[];
		readonly loadUrlPromises?: Promise<void>[];
		readonly deferDestroyedEvents?: Array<boolean | Promise<void>>;
		readonly beforeUnloadTimeoutMs?: number;
		readonly readyTimeoutMs?: number;
		readonly overlayCaptureSettleTimeoutMs?: number;
		readonly restorePolicy?: 'active' | 'all' | 'none' |
		IResidentHostedWorkspacesControllerOptions['restorePolicy'];
		readonly willUnloadTimeoutMs?: number;
		readonly windowId?: number;
		readonly hostedWindowPaths?: readonly string[];
		readonly hostedWindowFocusOutcome?: HucodeHostedShellOperationOutcome;
		readonly normalWindowPaths?: readonly string[];
		readonly normalWindowLookup?: () => Promise<void>;
		readonly profiles?: readonly IUserDataProfile[];
		readonly shellProfile?: IUserDataProfile;
		readonly ownershipCoordinator?:
		HucodeDesktopWorkbenchOwnershipCoordinator;
		readonly shouldRestoreCandidate?: (
			candidate: IHucodeHostedRestoreCandidate
		) => boolean;
		readonly resolvePath?: IResidentHostedWorkspacesControllerOptions[
		'resolvePath'];
		readonly selectRestoreCandidates?: IResidentHostedWorkspacesControllerOptions[
		'selectRestoreCandidates'];
		readonly beforeRestore?: () => Promise<void>;
		readonly activateApplication?: () => void;
		readonly stat?: IResidentHostedWorkspacesControllerOptions['stat'];
		readonly willRestart?: IResidentHostedWorkspacesControllerOptions['willRestart'];
		readonly confirmUnresponsive?: IResidentHostedWorkspacesControllerOptions['confirmUnresponsive'];
	} = {}) {
		const restorePolicy = options.restorePolicy;
		const protocolMainService = new TestProtocolMainService();
		const ipcMain = options.ipcMain ?? new TestHostedWorkspaceIpcMain();
		const viewFactory = new TestHostedWorkbenchViewFactory(
			ipcMain,
			[...(options.loadUrlErrors ?? [])],
			[...(options.loadUrlPromises ?? [])],
			[...(options.deferDestroyedEvents ?? [])]
		);
		const browserViewMainService = new TestBrowserViewMainService();
		const trustedProcessIds: number[] = [];
		const untrustedProcessIds: number[] = [];
		const trustedWebContentsIds: number[] = [];
		const untrustedWebContentsIds: number[] = [];
		const invalidatedHostedShellWebContentsIds: number[] = [];
		const focusHostedWorkspaceByPathCalls: string[] = [];
		const focusNormalWindowByPathCalls: string[] = [];
		const lastActiveWorktreePathCalls: string[] = [];
		const unresponsiveRequests: IHostedUnresponsiveWorkbenchRequest[] = [];
		const logService = new RecordingLogService();
		const stateChanges: ReturnType<
			ResidentHostedWorkspacesController['getState']
		>[] = [];
		const idQueue = [...(options.ids ?? [
			'instance-1',
			'instance-2',
			'instance-3',
			'instance-4',
		])];
		const shellProfile = options.shellProfile ?? createProfile(
			'default',
			[],
			true
		);
		const profiles = options.profiles ?? [shellProfile];
		const workspaceProfileOverrides = new Map<string, IUserDataProfile>();
		const defaultProfile = profiles.find(profile => profile.isDefault) ??
			shellProfile;
		const userDataProfilesMainService = {
			profilesHome: URI.file('/profiles'),
			profiles,
			defaultProfile,
			getProfileForWorkspace(workspace: {
				readonly uri?: URI;
				readonly configPath?: URI;
			}) {
				const resource = workspace.uri ?? workspace.configPath;
				return resource && (
					workspaceProfileOverrides.get(resource.toString()) ??
					profiles.find(profile =>
						profile.workspaces?.some(candidate =>
							candidate.toString() === resource.toString()
						)
					));
			},
		} as unknown as IUserDataProfilesMainService;
		// Shared by the window controls of the shell and every workbench.
		const appliedWindowControls: unknown[] = [];
		const window = {
			id: options.windowId ?? 1,
			hucodeOmniWindowControls: new HucodeOmniWindowControls(
				({ backgroundColor, dimmed }) => appliedWindowControls.push(
					dimmed ? `${backgroundColor} dimmed` : backgroundColor
				)
			),
			win: new TestBrowserWindow() as unknown as Electron.BrowserWindow,
			config: {
				windowId: options.windowId ?? 1,
				partsSplash: {},
				perfMarks: [],
				workspace: undefined,
				remoteAuthority: undefined,
				zoomLevel: 0,
				accessibilitySupport: 'auto',
				isInitialStartup: false,
				filesToOpenOrCreate: undefined,
				filesToDiff: undefined,
				filesToMerge: undefined,
				backupPath: undefined,
				isOmniWindow: true,
				profiles: {
					home: URI.file('/profiles'),
					all: profiles,
					profile: shellProfile,
				},
				omniActiveWorktreePath: options.activeWorktreePath,
				omniResidentWorkspaces: options.restoreEntries,
				omniRetainedWorkbenches: options.retainedWorkbenches,
				omniWorkbenchOverlays: options.workbenchOverlays,
				omniPendingWorkbenchAdoptions:
					options.pendingWorkbenchAdoptions,
			} as unknown as INativeWindowConfiguration,
		} as ICodeWindow;
		const controller = disposables.add(new ResidentHostedWorkspacesController(
			protocolMainService as unknown as IProtocolMainService,
			{ useCodeCache: false } as unknown as IEnvironmentMainService,
			userDataProfilesMainService,
			logService,
			browserViewMainService as unknown as IBrowserViewMainService,
			window,
			options.ownershipCoordinator ??
			new HucodeDesktopWorkbenchOwnershipCoordinator(),
			id => trustedProcessIds.push(id),
			id => untrustedProcessIds.push(id),
			id => trustedWebContentsIds.push(id),
			id => untrustedWebContentsIds.push(id),
			id => invalidatedHostedShellWebContentsIds.push(id),
			async (path, canApply) => {
				focusHostedWorkspaceByPathCalls.push(path);
				if (!canApply()) {
					return HucodeHostedShellOperationOutcome.Superseded;
				}
				return options.hostedWindowPaths?.includes(path)
					? options.hostedWindowFocusOutcome ??
					HucodeHostedShellOperationOutcome.Accepted
					: HucodeHostedShellOperationOutcome.Unavailable;
			},
			async path => {
				focusNormalWindowByPathCalls.push(path);
				if (options.normalWindowLookup) {
					await options.normalWindowLookup();
				}
				return options.normalWindowPaths?.includes(path) ?? false;
			},
			async path => {
				lastActiveWorktreePathCalls.push(path);
			},
			state => stateChanges.push(state),
			{
				restorePolicy: typeof restorePolicy === 'string'
					? () => restorePolicy
					: restorePolicy,
				beforeUnloadTimeoutMs:
					options.beforeUnloadTimeoutMs ?? 100,
				willUnloadTimeoutMs:
					options.willUnloadTimeoutMs ?? 100,
				readyTimeoutMs: options.readyTimeoutMs ?? 100,
				overlayCaptureSettleTimeoutMs:
					options.overlayCaptureSettleTimeoutMs,
				createInstanceId: () => idQueue.shift() ?? 'extra-instance',
				now: () => now,
				selectRestoreCandidates: options.selectRestoreCandidates ??
					(options.shouldRestoreCandidate &&
						(async candidates =>
							candidates.map(options.shouldRestoreCandidate!))),
				resolvePath: options.resolvePath ??
					(async path => resolvedPath(path)),
				beforeRestore: options.beforeRestore,
				viewFactory,
				ipc: ipcMain,
				activateApplication: options.activateApplication,
				// Resolve stats within microtasks by default so tests that step
				// through attach with `Promise.resolve()` stay deterministic.
				stat: options.stat ?? (async path => statSync(path)),
				willRestart: options.willRestart,
				registerFolderBackup: folderUri =>
					`/backups/${basename(folderUri.fsPath)}`,
				confirmUnresponsive: async request => {
					unresponsiveRequests.push(request);
					return options.confirmUnresponsive?.(request) ?? false;
				},
			}
		));

		return {
			appliedWindowControls,
			browserViewMainService,
			controller,
			focusHostedWorkspaceByPathCalls,
			focusNormalWindowByPathCalls,
			ipcMain,
			invalidatedHostedShellWebContentsIds,
			lastActiveWorktreePathCalls,
			logService,
			protocolMainService,
			stateChanges,
			trustedProcessIds,
			trustedWebContentsIds,
			unresponsiveRequests,
			untrustedProcessIds,
			untrustedWebContentsIds,
			viewFactory,
			workspaceProfileOverrides,
			window,
		};
	}

	test('waits for global catalog hydration before restoring overlays',
		async () => {
			const worktreePath = createWorktree('catalog-gated-overlay');
			const projectPath = createWorktree('catalog-gated-project');
			const catalogReady = new DeferredPromise<void>();
			const { controller, window } = createController({
				activeWorktreePath: projectPath,
				restoreEntries: [{ projectId: 'project', worktreePath: projectPath, state: 'active' }],
				retainedWorkbenches: [],
				workbenchOverlays: [{
					workbenchId: 'global-overlay',
					desiredState: 'loaded',
					lastActiveAt: 42,
				}],
				beforeRestore: () => catalogReady.p,
				restorePolicy: 'all',
			});
			const restoring = controller.ensureRestored();
			await Promise.resolve();
			assert.deepStrictEqual(controller.getState().instances, []);

			controller.synchronizeGlobalWorkbenchCatalog({
				epoch: 'test',
				revision: 1,
				projects: [{
					id: 'project', label: 'Project', rootUri: URI.file(projectPath),
					pinned: false, order: 0, worktreeState: 'current', worktrees: [],
				}],
				workbenches: [{
					id: 'global-overlay',
					folderUri: URI.file(worktreePath),
					order: 0,
				}],
			});
			assert.strictEqual(window.config?.omniActiveWorktreePath, projectPath);
			assert.strictEqual(window.config?.omniResidentWorkspaces?.length, 1);
			catalogReady.complete();
			await restoring;

			assert.deepStrictEqual(
				controller.getState().instances.map(instance => instance.worktreePath).toSorted(),
				[worktreePath, projectPath].toSorted()
			);
			assert.strictEqual(window.config?.omniActiveWorktreePath, projectPath);
		}
	);

	test('catalog hydration preserves legacy migration input after an import failure', async () => {
		const loadedPath = createWorktree('legacy-import-loaded');
		const unloadedPath = createWorktree('legacy-import-unloaded');
		const { controller, window } = createController({
			retainedWorkbenches: [{
				id: 'legacy-loaded', folderUri: URI.file(loadedPath).toJSON(),
				desiredState: 'loaded', order: 0,
			}, {
				id: 'legacy-unloaded', folderUri: URI.file(unloadedPath).toJSON(),
				desiredState: 'unloaded', order: 1,
			}],
			restorePolicy: 'all',
		});
		await controller.ensureRestored();
		const migrationInput = structuredClone(window.config?.omniRetainedWorkbenches);
		assert.strictEqual(migrationInput?.length, 2);
		controller.synchronizeGlobalWorkbenchCatalog({
			epoch: 'retry', revision: 1, projects: [], workbenches: [],
		});
		assert.deepStrictEqual(window.config?.omniRetainedWorkbenches, migrationInput);
		assert.deepStrictEqual(window.config?.omniWorkbenchOverlays, []);
		assert.strictEqual(controller.getState().retainedWorkbenches?.[0].sessionOnly, true);
	});

	test('catalog admission gives an arbitrary folder a persisted global overlay', async () => {
		const worktreePath = createWorktree('generic-global');
		const { controller, window } = createController();
		let catalog: ProjectCatalogSnapshot = {
			epoch: 'test', revision: 0, projects: [], workbenches: [],
		};
		const ensuredPaths: string[] = [];
		const target = await ensureHucodeHostedFolderInCatalog({
			ensureWorkbench: async folder => {
				ensuredPaths.push(folder.fsPath);
				const workbench = { id: 'global', folderUri: folder, order: 0 };
				catalog = { ...catalog, revision: 1, workbenches: [workbench] };
				return { kind: 'workbench', workbench, created: true };
			},
			getCatalogWithoutHydration: () => catalog,
		}, URI.file(worktreePath));
		controller.synchronizeGlobalWorkbenchCatalog(target.catalog);
		await controller.openAdmittedWorkspace(target.worktreePath, target.projectId);
		const state = controller.getState();
		assert.deepStrictEqual({
			ensuredPaths,
			retainedIds: state.retainedWorkbenches?.map(record => record.id),
			overlayIds: window.config?.omniWorkbenchOverlays?.map(record => record.workbenchId),
		}, { ensuredPaths: [worktreePath], retainedIds: ['global'], overlayIds: ['global'] });
	});

	test('onboarding association runs under the owner reservation before profile configuration', async () => {
		const worktreePath = createWorktree('onboarding-profile');
		const coordinator = new HucodeDesktopWorkbenchOwnershipCoordinator();
		const imported = createProfile('imported');
		const fixture = createController({ ownershipCoordinator: coordinator, profiles: [createProfile('default', [], true), imported] });
		const entered = new DeferredPromise<void>();
		const save = new DeferredPromise<void>();
		const opening = fixture.controller.openAdmittedWorkspace(worktreePath, undefined, () => true, () => true, async () => {
			entered.complete();
			await save.p;
			fixture.workspaceProfileOverrides.set(URI.file(worktreePath).toString(), imported);
		});
		await entered.p;
		assert.strictEqual(coordinator.lookup(resolvedPath(worktreePath)).kind, 'current-owner');
		assert.strictEqual(fixture.viewFactory.views.length, 0);
		save.complete();
		await opening;
		assert.strictEqual((fixture.protocolMainService.objectUrls[0].value as INativeWindowConfiguration).profiles.profile.id, imported.id);
	});

	test('onboarding association failure releases its reservation without creating a view', async () => {
		const worktreePath = createWorktree('onboarding-profile-failed');
		const coordinator = new HucodeDesktopWorkbenchOwnershipCoordinator();
		const fixture = createController({ ownershipCoordinator: coordinator });
		await assert.rejects(fixture.controller.openAdmittedWorkspace(worktreePath, undefined, () => true, () => true, async () => { throw new Error('profile save failed'); }), /profile save failed/);
		assert.deepStrictEqual({ owner: coordinator.lookup(resolvedPath(worktreePath)).kind, views: fixture.viewFactory.views.length }, { owner: 'absent', views: 0 });
	});

	test('shutdown or supersession during onboarding persistence prevents late view creation', async () => {
		for (const shutdown of [true, false]) {
			const worktreePath = createWorktree(`onboarding-profile-cancel-${shutdown}`);
			const coordinator = new HucodeDesktopWorkbenchOwnershipCoordinator();
			const fixture = createController({ ownershipCoordinator: coordinator });
			const entered = new DeferredPromise<void>();
			const save = new DeferredPromise<void>();
			let current = true;
			const opening = fixture.controller.openAdmittedWorkspace(worktreePath, undefined, () => true, () => current, async () => { entered.complete(); await save.p; });
			await entered.p;
			if (shutdown) { await fixture.controller.unloadAllWorkspaces(UnloadReason.QUIT); }
			else { current = false; }
			save.complete();
			await opening;
			assert.deepStrictEqual({ owner: coordinator.lookup(resolvedPath(worktreePath)).kind, views: fixture.viewFactory.views.length }, { owner: 'absent', views: 0 });
		}
	});

	test('an existing hosted owner never invokes onboarding association or reloads', async () => {
		const worktreePath = createWorktree('onboarding-already-open');
		const fixture = createController();
		await fixture.controller.openAdmittedWorkspace(worktreePath);
		let associations = 0;
		await fixture.controller.openAdmittedWorkspace(worktreePath, undefined, () => true, () => true, async () => { associations++; });
		assert.deepStrictEqual({ associations, views: fixture.viewFactory.views.length, reloads: fixture.viewFactory.views[0].rawWebContents.reloadCalls.length }, { associations: 0, views: 1, reloads: 0 });
	});

	test('uses workspace profiles without changing the shell profile', async () => {
		const firstPath = createWorktree('first');
		const secondPath = createWorktree('second');
		const unassociatedPath = createWorktree('unassociated');
		const defaultProfile = createProfile('default', [], true);
		const shellProfile = createProfile('shell');
		const firstProfile = createProfile('first-profile', [URI.file(firstPath)]);
		const secondProfile = createProfile(
			'second-profile',
			[URI.file(secondPath)]
		);
		const fixture = createController({
			profiles: [defaultProfile, shellProfile, firstProfile, secondProfile],
			shellProfile,
		});

		await fixture.controller.openAdmittedWorkspace(firstPath);
		await fixture.controller.openAdmittedWorkspace(secondPath);
		await fixture.controller.openAdmittedWorkspace(unassociatedPath);
		await fixture.controller.openAdmittedWorkspace(firstPath);

		const configurations = fixture.protocolMainService.objectUrls.map(
			objectUrl => objectUrl.value as INativeWindowConfiguration
		);
		assert.deepStrictEqual(
			configurations.map(configuration =>
				configuration.profiles.profile.id),
			['first-profile', 'second-profile', 'default']
		);
		assert.strictEqual(
			fixture.window.config?.profiles.profile.id,
			'shell'
		);
		assert.strictEqual(
			fixture.controller.getActiveWorkspaceProfile()?.id,
			'first-profile'
		);
		assert.deepStrictEqual(
			configurations.map(configuration => configuration.partsSplash),
			[undefined, undefined, undefined]
		);
		assert.deepStrictEqual(
			fixture.viewFactory.views.map(view => view.backgroundColors),
			[['#00000000'], ['#00000000'], ['#00000000']]
		);
	});

	test('refreshes the workspace profile before developer reload', async () => {
		const worktreePath = createWorktree('profile-reload');
		const defaultProfile = createProfile('default', [], true);
		const firstProfile = createProfile('first', [URI.file(worktreePath)]);
		const secondProfile = createProfile('second');
		const fixture = createController({
			profiles: [defaultProfile, firstProfile, secondProfile],
		});

		await fixture.controller.openAdmittedWorkspace(worktreePath);
		fixture.workspaceProfileOverrides.set(
			URI.file(worktreePath).toString(),
			secondProfile
		);
		await fixture.controller.reloadWorkspace();

		const configuration = fixture.protocolMainService.objectUrls[0]
			.value as INativeWindowConfiguration;
		assert.deepStrictEqual({
			profile: configuration.profiles.profile.id,
			profiles: configuration.profiles.all.map(profile => profile.id),
			reloads: fixture.viewFactory.views[0].rawWebContents.reloadCalls.length,
		}, {
			profile: 'second',
			profiles: ['default', 'first', 'second'],
			reloads: 1,
		});
	});

	test('admits a hosted path to only one Omni window', async () => {
		const worktreePath = createWorktree('owned-by-first-window');
		const ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator();
		const first = createController({
			ids: ['first-instance'],
			ownershipCoordinator,
			windowId: 1,
		});
		const second = createController({
			ids: ['second-instance'],
			ownershipCoordinator,
			windowId: 2,
		});

		await first.controller.openAdmittedWorkspace(worktreePath, 'project');
		await second.controller.openAdmittedWorkspace(worktreePath, 'project');

		assert.deepStrictEqual({
			firstInstances: first.controller.getState().instances.length,
			firstViews: first.viewFactory.views.length,
			secondInstances: second.controller.getState().instances.length,
			secondViews: second.viewFactory.views.length,
		}, {
			firstInstances: 1,
			firstViews: 1,
			secondInstances: 0,
			secondViews: 0,
		});
		const owner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
		assert.strictEqual(owner.kind, 'current-owner');
		assert.deepStrictEqual(
			owner.kind === 'current-owner' && owner.ownership.owner,
			{
				kind: 'hosted',
				windowId: 1,
				instanceId: 'first-instance',
			}
		);
	});

	test('serializes concurrent hosted creation across Omni windows',
		async () => {
			const worktreePath = createWorktree('concurrent-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const firstLoad = new DeferredPromise<void>();
			const first = createController({
				ids: ['first-instance'],
				loadUrlPromises: [firstLoad.p],
				ownershipCoordinator,
				windowId: 1,
			});
			const second = createController({
				ids: ['second-instance'],
				ownershipCoordinator,
				windowId: 2,
			});

			const firstOpen = first.controller.openAdmittedWorkspace(worktreePath);
			for (let attempt = 0;
				attempt < 20 && first.viewFactory.views.length < 1;
				attempt++
			) {
				await Promise.resolve();
			}
			assert.strictEqual(first.viewFactory.views.length, 1);
			const secondOpen = second.controller.openAdmittedWorkspace(worktreePath);
			for (let attempt = 0; attempt < 5; attempt++) {
				await Promise.resolve();
			}
			assert.strictEqual(second.viewFactory.views.length, 0);

			await firstLoad.complete();
			await Promise.all([firstOpen, secondOpen]);

			assert.deepStrictEqual({
				first: first.controller.getState().instances.length,
				second: second.controller.getState().instances.length,
				secondViews: second.viewFactory.views.length,
			}, { first: 1, second: 0, secondViews: 0 });
		}
	);

	test('retries a concurrent admission after the first creation fails',
		async () => {
			const worktreePath = createWorktree('failed-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const firstLoad = new DeferredPromise<void>();
			const first = createController({
				ids: ['first-instance'],
				loadUrlErrors: [new Error('expected load failure')],
				loadUrlPromises: [firstLoad.p],
				ownershipCoordinator,
				windowId: 1,
			});
			const second = createController({
				ids: ['second-instance'],
				ownershipCoordinator,
				windowId: 2,
			});

			const firstOpen = first.controller.openAdmittedWorkspace(worktreePath);
			for (let attempt = 0;
				attempt < 20 && first.viewFactory.views.length < 1;
				attempt++
			) {
				await Promise.resolve();
			}
			const secondOpen = second.controller.openAdmittedWorkspace(worktreePath);
			await firstLoad.complete();

			const [firstResult, secondResult] = await Promise.allSettled([
				firstOpen,
				secondOpen,
			]);
			assert.strictEqual(firstResult.status, 'rejected');
			assert.strictEqual(secondResult.status, 'fulfilled');
			assert.deepStrictEqual({
				first: first.controller.getState().instances.length,
				second: second.controller.getState().instances.length,
				secondViews: second.viewFactory.views.length,
			}, { first: 0, second: 1, secondViews: 1 });
		}
	);

	test('keeps Add Workbench unloaded when a regular window owns its path',
		async () => {
			const worktreePath = createWorktree('regular-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			ownershipCoordinator.seed({
				path: resolvedPath(worktreePath),
				owner: { kind: 'regular', windowId: 42 },
			});
			const fixture = createController({ ownershipCoordinator });

			await fixture.controller.retainAndOpenAdmittedWorkbench(
				URI.file(worktreePath)
			);

			assert.deepStrictEqual({
				instances: fixture.controller.getState().instances.length,
				views: fixture.viewFactory.views.length,
				retained: fixture.controller.getState().retainedWorkbenches?.map(
					record => record.desiredState
				),
			}, { instances: 0, views: 0, retained: ['unloaded'] });
		}
	);

	test('arbitrates duplicate restore entries across Omni windows', async () => {
		const worktreePath = createWorktree('restored-owner');
		const ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator();
		const restoreEntries = [{
			projectId: 'project',
			worktreePath,
			state: 'active' as const,
		}];
		const first = createController({
			activeWorktreePath: worktreePath,
			ids: ['first-instance'],
			ownershipCoordinator,
			restoreEntries,
			windowId: 1,
		});
		const second = createController({
			activeWorktreePath: worktreePath,
			ids: ['second-instance'],
			ownershipCoordinator,
			restoreEntries,
			windowId: 2,
		});

		await Promise.all([
			first.controller.ensureRestored(),
			second.controller.ensureRestored(),
		]);

		assert.deepStrictEqual({
			first: first.controller.getState().instances.length,
			second: second.controller.getState().instances.length,
			totalViews:
				first.viewFactory.views.length + second.viewFactory.views.length,
		}, { first: 1, second: 0, totalViews: 1 });
	});

	test('keeps a losing retained restore record unloaded', async () => {
		const worktreePath = createWorktree('losing-retained-restore');
		const fixture = createController({
			activeWorktreePath: worktreePath,
			retainedWorkbenches: [{
				id: 'retained-loser',
				folderUri: URI.file(worktreePath).toJSON(),
				desiredState: 'loaded',
				order: 0,
				lastActiveAt: 100,
			}],
			shouldRestoreCandidate: () => false,
		});

		await fixture.controller.ensureRestored();

		assert.deepStrictEqual(fixture.controller.getState().instances, []);
		assert.deepStrictEqual(
			fixture.controller.getState().retainedWorkbenches?.map(record => ({
				id: record.id,
				desiredState: record.desiredState,
			})),
			[{ id: 'retained-loser', desiredState: 'unloaded' }]
		);
	});

	test('holds recovery ownership until the crashed instance closes',
		async () => {
			const worktreePath = createWorktree('recovering-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const first = createController({
				ids: ['first-instance'],
				ownershipCoordinator,
				windowId: 1,
			});
			const second = createController({
				ids: ['second-instance'],
				ownershipCoordinator,
				windowId: 2,
			});
			await first.controller.openAdmittedWorkspace(worktreePath, 'project');
			first.viewFactory.views[0].rawWebContents.emit(
				'render-process-gone'
			);
			const recovering = ownershipCoordinator.lookup(resolvedPath(worktreePath));
			assert.strictEqual(
				recovering.kind === 'current-owner' &&
				recovering.ownership.phase,
				'recovering'
			);

			const secondOpen = second.controller.openAdmittedWorkspace(
				worktreePath,
				'project'
			);
			for (let attempt = 0; attempt < 5; attempt++) {
				await Promise.resolve();
			}
			assert.strictEqual(second.viewFactory.views.length, 0);
			await first.controller.closeWorkspace('first-instance');
			await secondOpen;

			const owner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
			assert.strictEqual(owner.kind, 'current-owner');
			assert.deepStrictEqual(
				owner.kind === 'current-owner' && owner.ownership.owner,
				{
					kind: 'hosted',
					windowId: 2,
					instanceId: 'second-instance',
				}
			);
		}
	);

	test('keeps a hosted waiter through the transition into recovery',
		async () => {
			const worktreePath = createWorktree('transitioning-recovery-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const first = createController({
				ids: ['first-instance'],
				ownershipCoordinator,
				windowId: 1,
			});
			const second = createController({
				ids: ['second-instance'],
				ownershipCoordinator,
				windowId: 2,
			});
			await first.controller.openAdmittedWorkspace(worktreePath, 'project');
			const lookup = ownershipCoordinator.lookup(resolvedPath(worktreePath));
			if (lookup.kind !== 'current-owner') {
				assert.fail('expected first hosted owner');
			}
			const token = {
				canonicalPath: lookup.ownership.canonicalPath,
				owner: lookup.ownership.owner,
				generation: lookup.ownership.generation,
			};
			ownershipCoordinator.markTransferring(token);

			const secondOpen = second.controller.openAdmittedWorkspace(
				worktreePath,
				'project'
			);
			for (let attempt = 0; attempt < 5; attempt++) {
				await Promise.resolve();
			}
			assert.strictEqual(second.viewFactory.views.length, 0);
			ownershipCoordinator.markRecovering(token);
			for (let attempt = 0; attempt < 5; attempt++) {
				await Promise.resolve();
			}
			assert.strictEqual(second.viewFactory.views.length, 0);

			await first.controller.closeWorkspace('first-instance');
			await secondOpen;
			assert.strictEqual(second.viewFactory.views.length, 1);
			const owner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
			assert.deepStrictEqual(
				owner.kind === 'current-owner' && owner.ownership.owner,
				{
					kind: 'hosted',
					windowId: 2,
					instanceId: 'second-instance',
				}
			);
		}
	);

	test('reassigns crash recovery before a fresh instance loads', async () => {
		const worktreePath = createWorktree('fresh-recovery-owner');
		const ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator();
		const recoveryLoad = new DeferredPromise<void>();
		const first = createController({
			ids: ['first-instance', 'fresh-instance'],
			loadUrlPromises: [Promise.resolve(), recoveryLoad.p],
			ownershipCoordinator,
			windowId: 1,
		});
		const second = createController({
			ids: ['second-instance'],
			ownershipCoordinator,
			windowId: 2,
		});
		await first.controller.openAdmittedWorkspace(worktreePath, 'project');
		first.viewFactory.views[0].rawWebContents.emit('render-process-gone');

		const recovering = first.controller.openAdmittedWorkspace(
			worktreePath,
			'project'
		);
		for (let attempt = 0;
			attempt < 20 && first.viewFactory.views.length < 2;
			attempt++
		) {
			await Promise.resolve();
		}
		const recoveryOwner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
		assert.deepStrictEqual(
			recoveryOwner.kind === 'current-owner' &&
			recoveryOwner.ownership.owner,
			{
				kind: 'hosted',
				windowId: 1,
				instanceId: 'fresh-instance',
			}
		);

		const competing = second.controller.openAdmittedWorkspace(worktreePath);
		for (let attempt = 0; attempt < 5; attempt++) {
			await Promise.resolve();
		}
		assert.strictEqual(second.viewFactory.views.length, 0);
		await recoveryLoad.complete();
		await Promise.all([recovering, competing]);

		assert.strictEqual(first.controller.getState().instances[0].instanceId,
			'fresh-instance');
		assert.strictEqual(second.controller.getState().instances.length, 0);
	});

	test('keeps a canceled crash recovery reopenable', async () => {
		const worktreePath = createWorktree('canceled-recovery-owner');
		const recoveryLoad = new DeferredPromise<void>();
		const ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator();
		const fixture = createController({
			ids: ['first-instance', 'fresh-instance'],
			loadUrlPromises: [
				Promise.resolve(),
				recoveryLoad.p,
				Promise.resolve(),
			],
			ownershipCoordinator,
			windowId: 1,
		});
		await fixture.controller.openAdmittedWorkspace(
			worktreePath,
			'project'
		);
		fixture.viewFactory.views[0].rawWebContents.emit('render-process-gone');
		let current = true;
		const recovering = fixture.controller.openAdmittedWorkspace(
			worktreePath,
			'project',
			() => current,
			() => current
		);
		for (let attempt = 0;
			attempt < 20 && fixture.viewFactory.views.length < 2;
			attempt++
		) {
			await Promise.resolve();
		}
		current = false;
		await recoveryLoad.complete();
		await recovering;

		assert.strictEqual(
			fixture.controller.getState().instances[0].state,
			'restore-pending'
		);
		const pendingOwner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
		assert.strictEqual(
			pendingOwner.kind === 'current-owner' &&
			pendingOwner.ownership.phase,
			'recovering'
		);

		current = true;
		await fixture.controller.openAdmittedWorkspace(
			worktreePath,
			'project'
		);
		assert.strictEqual(fixture.viewFactory.views.length, 3);
		assert.strictEqual(
			fixture.controller.getState().instances[0].state,
			'loading'
		);
	});

	test('keeps dormant workbenches owned and releases ownership on disposal',
		async () => {
			const worktreePath = createWorktree('dormant-owner');
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const first = createController({
				ids: ['first-instance', 'dormant-instance'],
				ownershipCoordinator,
				windowId: 1,
			});
			const second = createController({
				ids: ['second-instance'],
				ownershipCoordinator,
				windowId: 2,
			});
			await first.controller.openAdmittedWorkspace(worktreePath, 'project');
			first.controller.notifyHostedWorkspaceReady('first-instance');

			await first.controller.suspendWorkspace('first-instance');
			await second.controller.openAdmittedWorkspace(worktreePath, 'project');

			assert.strictEqual(
				first.controller.getState().instances[0].state,
				'dormant'
			);
			assert.strictEqual(second.viewFactory.views.length, 0);
			assert.strictEqual(
				ownershipCoordinator.lookup(resolvedPath(worktreePath)).kind,
				'current-owner'
			);
			const dormantOwner = ownershipCoordinator.lookup(resolvedPath(worktreePath));
			assert.deepStrictEqual(
				dormantOwner.kind === 'current-owner' &&
				dormantOwner.ownership.owner,
				{
					kind: 'hosted',
					windowId: 1,
					instanceId: 'dormant-instance',
				}
			);

			first.controller.dispose();
			assert.deepStrictEqual(
				ownershipCoordinator.lookup(resolvedPath(worktreePath)),
				{ kind: 'absent' }
			);
		}
	);

	function createLifecycleContractAdapter():
		IHostedWorkspaceLifecycleContractAdapter {
		const normalizeState = (
			state: ReturnType<ResidentHostedWorkspacesController['getState']>
		): IHostedWorkspaceContractState => {
			const active = state.instances.find(instance =>
				instance.instanceId === state.activeInstanceId
			);
			return {
				activePath: active && basename(active.worktreePath),
				instances: state.instances.map(instance => ({
					path: basename(instance.worktreePath),
					state: instance.state,
				})),
				retainedDesiredState:
					state.retainedWorkbenches?.[0]?.desiredState,
			};
		};
		const toContractState = (
			controller: ResidentHostedWorkspacesController
		): IHostedWorkspaceContractState =>
			normalizeState(controller.getState());
		const configureUnload = (
			harness: ReturnType<typeof createController>,
			viewIndex: number,
			phases: string[],
			reply: 'ready' | 'veto',
			prepareStarted?: DeferredPromise<void>,
			prepareGate?: DeferredPromise<void>
		): void => {
			harness.viewFactory.views[viewIndex].rawWebContents.sendHook =
				(channel, request) => {
					if (channel === 'vscode:onBeforeUnload') {
						phases.push('prepare');
						if (prepareStarted && !prepareStarted.isSettled) {
							void prepareStarted.complete();
						}
						const replyToPreparation = () => {
							const { okChannel, cancelChannel } = request as {
								okChannel: string;
								cancelChannel: string;
							};
							harness.ipcMain.emitReply(
								reply === 'ready' ? okChannel : cancelChannel
							);
						};
						if (prepareGate) {
							void prepareGate.p.then(replyToPreparation);
						} else {
							setTimeout(replyToPreparation, 0);
						}
						return true;
					}
					if (channel === 'vscode:onWillUnload') {
						phases.push('commit');
						const { replyChannel } = request as {
							replyChannel: string;
						};
						setTimeout(() =>
							harness.ipcMain.emitReply(replyChannel), 0
						);
						return true;
					}
					return false;
				};
		};

		return {
			async generationGuard() {
				const alpha = createWorktree('alpha');
				const beta = createWorktree('beta');
				const harness = createController();
				await harness.controller.openAdmittedWorkspace(alpha, 'project-alpha');
				harness.controller.notifyHostedWorkspaceReady('instance-1');
				await harness.controller.openAdmittedWorkspace(beta, 'project-beta');
				harness.controller.notifyHostedWorkspaceReady('instance-2');

				const phases: string[] = [];
				const prepareStarted = new DeferredPromise<void>();
				const prepareGate = new DeferredPromise<void>();
				configureUnload(
					harness,
					0,
					phases,
					'ready',
					prepareStarted,
					prepareGate
				);
				const closing = harness.controller.closeWorkspace('instance-1');
				await prepareStarted.p;
				await harness.controller.openAdmittedWorkspace(alpha, 'project-alpha');
				await prepareGate.complete();
				await closing;

				return {
					state: toContractState(harness.controller),
					commitCount: phases.filter(phase => phase === 'commit').length,
				};
			},
			async coherentRetainedClose() {
				const scratch = createWorktree('scratch');
				const harness = createController();
				await harness.controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
				harness.controller.notifyHostedWorkspaceReady('instance-1');
				const beforeClose = harness.stateChanges.length;

				await harness.controller.closeWorkspace();

				return {
					state: toContractState(harness.controller),
					emittedState: harness.stateChanges[beforeClose] &&
						normalizeState(harness.stateChanges[beforeClose]),
					emissionCount: harness.stateChanges.length - beforeClose,
				};
			},
			async restoreActiveOnly() {
				const alpha = createWorktree('alpha');
				const beta = createWorktree('beta');
				const harness = createController({
					activeWorktreePath: alpha,
					restoreEntries: [{
						projectId: 'project-alpha',
						worktreePath: alpha,
						state: 'active',
					}, {
						projectId: 'project-beta',
						worktreePath: beta,
						state: 'loaded',
					}],
				});

				await harness.controller.ensureRestored();
				const beforeReady = toContractState(harness.controller);
				const alphaInstance = harness.controller.getState().instances.find(
					instance => instance.worktreePath === alpha
				);
				assert.ok(alphaInstance);
				harness.controller.notifyHostedWorkspaceReady(
					alphaInstance.instanceId
				);

				return {
					beforeReady,
					afterReady: toContractState(harness.controller),
					createdHosts: harness.viewFactory.views.length,
				};
			},
			async closeActiveAndPromoteNext() {
				const alpha = createWorktree('alpha');
				const beta = createWorktree('beta');
				const gamma = createWorktree('gamma');
				const harness = createController({
					activeWorktreePath: gamma,
					restoreEntries: [{
						projectId: 'project-alpha',
						worktreePath: alpha,
						state: 'loaded',
						lastActiveAt: 100,
					}, {
						projectId: 'project-beta',
						worktreePath: beta,
						state: 'loaded',
						lastActiveAt: 300,
					}, {
						projectId: 'project-gamma',
						worktreePath: gamma,
						state: 'active',
						lastActiveAt: 200,
					}],
					restorePolicy: 'all',
				});
				await harness.controller.ensureRestored();
				for (const instance of harness.controller.getState().instances) {
					harness.controller.notifyHostedWorkspaceReady(
						instance.instanceId
					);
				}
				const gammaInstance = harness.controller.getState().instances.find(
					instance => instance.worktreePath === gamma
				);
				assert.ok(gammaInstance);
				const gammaViewIndex = harness.viewFactory.views.findIndex(view =>
					view.rawWebContents.id === gammaInstance.webContentsId
				);
				assert.notStrictEqual(gammaViewIndex, -1);
				const phases: string[] = [];
				configureUnload(harness, gammaViewIndex, phases, 'ready');

				await harness.controller.closeWorkspace(
					gammaInstance.instanceId
				);

				return {
					state: toContractState(harness.controller),
					unloadPhases: phases,
				};
			},
			async vetoThenShutdown() {
				const alpha = createWorktree('alpha');
				const harness = createController();
				await harness.controller.openAdmittedWorkspace(alpha, 'project-alpha');
				harness.controller.notifyHostedWorkspaceReady('instance-1');
				const closePhases: string[] = [];
				configureUnload(harness, 0, closePhases, 'veto');

				await harness.controller.closeWorkspace('instance-1');
				const closeState = toContractState(harness.controller);
				const restorePathsBeforeShutdown =
					harness.window.config?.omniResidentWorkspaces?.map(
						entry => basename(entry.worktreePath)
					) ?? [];
				const shutdownPhases: string[] = [];
				configureUnload(harness, 0, shutdownPhases, 'ready');

				await harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);

				return {
					closeState,
					closePhases,
					shutdownState: toContractState(harness.controller),
					shutdownPhases,
					restorePathsBeforeShutdown,
					restorePathsAfterShutdown:
						harness.window.config?.omniResidentWorkspaces?.map(
							entry => basename(entry.worktreePath)
						) ?? [],
				};
			},
			async concurrentShutdown() {
				const alpha = createWorktree('alpha');
				const bravo = createWorktree('bravo');
				const charlie = createWorktree('charlie');
				const harness = createController();
				for (const [path, projectId, instanceId] of [
					[alpha, 'project-alpha', 'instance-1'],
					[bravo, 'project-bravo', 'instance-2'],
					[charlie, 'project-charlie', 'instance-3'],
				] as const) {
					await harness.controller.openAdmittedWorkspace(path, projectId);
					harness.controller.notifyHostedWorkspaceReady(instanceId);
				}

				const phasesByPath: Record<string, string[]> = {
					alpha: [],
					bravo: [],
					charlie: [],
				};
				// The active workbench is asked first, the others in the order
				// they opened, each after the previous one answered.
				const alphaPreparation = new DeferredPromise<string>();
				let vetoBravo = true;
				for (const [viewIndex, path] of [
					[0, 'alpha'],
					[1, 'bravo'],
					[2, 'charlie'],
				] as const) {
					harness.viewFactory.views[viewIndex].rawWebContents.sendHook =
						(channel, request) => {
							if (channel === 'vscode:onBeforeUnload') {
								phasesByPath[path].push('prepare');
								const { okChannel, cancelChannel } = request as {
									okChannel: string;
									cancelChannel: string;
								};
								if (path === 'alpha' && !alphaPreparation.isSettled) {
									void alphaPreparation.complete(okChannel);
								} else {
									harness.ipcMain.emitReply(
										path === 'bravo' && vetoBravo
											? cancelChannel
											: okChannel
									);
								}
								return true;
							}
							if (channel === 'vscode:onWillUnload') {
								phasesByPath[path].push('commit');
							}
							return false;
						};
				}

				const firstShutdown = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const alphaOkChannel = await alphaPreparation.p;
				const preparationsStartedBeforeRelease = Object.entries(
					phasesByPath
				).filter(([, phases]) => phases[0] === 'prepare')
					.map(([path]) => path);
				let secondCallResolvedBeforeRelease = false;
				const secondShutdown = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				).then(() => secondCallResolvedBeforeRelease = true);
				await Promise.resolve();
				const resolvedBeforeRelease = secondCallResolvedBeforeRelease;
				harness.ipcMain.emitReply(alphaOkChannel);
				await firstShutdown;
				await secondShutdown;
				const firstPhasesByPath = structuredClone(phasesByPath);
				const shutdownState = toContractState(harness.controller);

				for (const phases of Object.values(phasesByPath)) {
					phases.length = 0;
				}
				vetoBravo = false;
				await harness.controller.unloadAllWorkspaces(UnloadReason.QUIT);
				const pathByWebContentsId = new Map([
					[1, 'alpha'],
					[2, 'bravo'],
					[3, 'charlie'],
				]);

				return {
					failurePolicy: 'veto',
					preparationsStartedBeforeRelease,
					secondCallResolvedAfterRelease: true,
					secondCallResolvedBeforeRelease: resolvedBeforeRelease,
					phasesByPath: firstPhasesByPath,
					shutdownState,
					retryPhasesByPath: phasesByPath,
					retryState: toContractState(harness.controller),
					nativeDestructionOrder: harness.browserViewMainService
						.destroyedHostedWebContentsIds.map(id => {
							const path = pathByWebContentsId.get(id);
							assert.ok(path);
							return path;
						}),
				};
			},
		};
	}

	registerHostedWorkspaceLifecycleContract(
		'veto',
		createLifecycleContractAdapter
	);

	test('unload retains arbitrary workbench until explicit dismissal', async () => {
		const scratch = createWorktree('scratch');
		const { controller, stateChanges } = createController();

		await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
		const workbenchId = controller.getState().retainedWorkbenches?.[0].id;
		assert.ok(workbenchId);

		const beforeUnloadChanges = stateChanges.length;
		await controller.unloadRetainedWorkbench(workbenchId);
		assert.deepStrictEqual({
			instances: controller.getState().instances.length,
			desiredState: controller.getState()
				.retainedWorkbenches?.[0].desiredState,
		}, {
			instances: 0,
			desiredState: 'unloaded',
		});
		assert.strictEqual(stateChanges.length, beforeUnloadChanges + 1);

		const beforeDismissChanges = stateChanges.length;
		await controller.dismissRetainedWorkbench(workbenchId);
		assert.deepStrictEqual(controller.getState().retainedWorkbenches, []);
		assert.strictEqual(stateChanges.length, beforeDismissChanges + 1);
	});

	test('generic close emits one coherent retained unload state', async () => {
		const scratch = createWorktree('scratch-close');
		const { controller, stateChanges } = createController();
		await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
		const beforeCloseChanges = stateChanges.length;

		await controller.closeWorkspace();

		assert.strictEqual(stateChanges.length, beforeCloseChanges + 1);
		assert.strictEqual(
			controller.getState().retainedWorkbenches?.[0].desiredState,
			'unloaded'
		);
	});

	test('active restore policy leaves other desired workbenches dormant',
		async () => {
			const active = createWorktree('active');
			const inactive = createWorktree('inactive');
			const { controller, viewFactory } = createController({
				activeWorktreePath: active,
				retainedWorkbenches: [{
					id: 'active',
					folderUri: URI.file(active).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}, {
					id: 'inactive',
					folderUri: URI.file(inactive).toJSON(),
					desiredState: 'loaded',
					order: 1,
				}],
			});

			await controller.ensureRestored();

			assert.deepStrictEqual(
				controller.getState().instances.map(instance => [
					instance.worktreePath,
					instance.state,
				]),
				[[active, 'loading'], [inactive, 'dormant']]
			);
			assert.strictEqual(viewFactory.views.length, 1);

			await controller.unloadRetainedWorkbench('inactive');
			assert.strictEqual(
				controller.getState().instances.some(instance =>
					instance.worktreePath === inactive
				),
				false
			);
			assert.strictEqual(
				controller.getState().retainedWorkbenches?.find(record =>
					record.id === 'inactive'
				)?.desiredState,
				'unloaded'
			);
		});

	test('controller applies all and none policy before main-side restore',
		async () => {
			const alpha = createWorktree('policy-alpha');
			const beta = createWorktree('policy-beta');
			const restoreEntries = [{
				projectId: 'alpha',
				worktreePath: alpha,
				state: 'active' as const,
			}, {
				projectId: 'beta',
				worktreePath: beta,
				state: 'loaded' as const,
			}];
			const all = createController({
				restoreEntries,
				activeWorktreePath: alpha,
				restorePolicy: 'all',
			});
			const none = createController({
				restoreEntries,
				activeWorktreePath: alpha,
				restorePolicy: 'none',
				windowId: 2,
			});

			await all.controller.ensureRestored();
			await none.controller.ensureRestored();

			assert.deepStrictEqual(
				all.controller.getState().instances.map(instance => instance.state),
				['loading', 'loading']
			);
			assert.strictEqual(all.viewFactory.views.length, 2);
			assert.deepStrictEqual(
				none.controller.getState().instances.map(instance => instance.state),
				['dormant', 'dormant']
			);
			assert.strictEqual(none.viewFactory.views.length, 0);
		});

	test('adopts legacy project-less resident entries into the catalog',
		async () => {
			const scratch = createWorktree('legacy-scratch');
			const { controller } = createController({
				restoreEntries: [{
					worktreePath: scratch,
					state: 'active',
				}],
				activeWorktreePath: scratch,
			});

			await controller.ensureRestored();

			assert.deepStrictEqual(
				controller.getState().retainedWorkbenches?.map(record => ({
					path: URI.revive(record.folderUri).fsPath,
					desiredState: record.desiredState,
				})),
				[{ path: scratch, desiredState: 'loaded' }]
			);
		});

	test('keeps one legacy retained entry restorable under arbitration',
		async () => {
			const scratch = createWorktree('legacy-arbitrated-scratch');
			const { controller, viewFactory } = createController({
				restoreEntries: [{
					worktreePath: scratch,
					state: 'active',
				}],
				activeWorktreePath: scratch,
				shouldRestoreCandidate: candidate =>
					candidate.stableInstanceId ===
					getHucodeLegacyRetainedRestoreCandidateId(
						resolvedPath(scratch)
					),
			});

			await controller.ensureRestored();

			assert.strictEqual(controller.getState().instances.length, 1);
			assert.strictEqual(viewFactory.views.length, 1);
			assert.strictEqual(
				controller.getState().retainedWorkbenches?.[0].desiredState,
				'loaded'
			);
		}
	);

	test('arbitrates duplicate legacy retained entries without dropping loser',
		async () => {
			const scratch = createWorktree('legacy-duplicate-scratch');
			const candidates = [1, 2].flatMap(windowId =>
				createHucodeDesktopRestoreCandidates({
					windowId,
					windowLastFocusTime: 50,
					activeWorktreePath: scratch,
					residentWorkspaces: [{ path: scratch }],
					retainedWorkbenches: [],
				}, resolvedPath)
			);
			const winner = selectHucodeDesktopRestoreWinners(
				candidates,
				resolvedPath
			).values().next().value;
			assert.ok(winner);
			const createRestoreFilter = (windowId: number) =>
				(candidate: { path: string; stableInstanceId: string }) =>
					winner.windowId === windowId &&
					winner.path === candidate.path &&
					winner.stableInstanceId === candidate.stableInstanceId;
			const restoreEntries = [{
				worktreePath: scratch,
				state: 'active' as const,
			}];
			const first = createController({
				restoreEntries,
				activeWorktreePath: scratch,
				shouldRestoreCandidate: createRestoreFilter(1),
				windowId: 1,
			});
			const second = createController({
				restoreEntries,
				activeWorktreePath: scratch,
				shouldRestoreCandidate: createRestoreFilter(2),
				windowId: 2,
			});

			await Promise.all([
				first.controller.ensureRestored(),
				second.controller.ensureRestored(),
			]);

			assert.strictEqual(first.controller.getState().instances.length, 1);
			assert.strictEqual(second.controller.getState().instances.length, 0);
			assert.deepStrictEqual(
				second.controller.getState().retainedWorkbenches?.map(record => ({
					path: URI.revive(record.folderUri).fsPath,
					desiredState: record.desiredState,
				})),
				[{ path: scratch, desiredState: 'unloaded' }]
			);
		}
	);

	test('persists retained workbench reorder in window state', async () => {
		const first = createWorktree('reorder-first');
		const second = createWorktree('reorder-second');
		const { controller, window } = createController();
		await controller.retainAndOpenAdmittedWorkbench(URI.file(first));
		await controller.retainAndOpenAdmittedWorkbench(URI.file(second));
		const ids = controller.getState().retainedWorkbenches?.map(record =>
			record.id
		) ?? [];

		controller.reorderRetainedWorkbenches([...ids].reverse());

		assert.deepStrictEqual(
			window.config?.omniRetainedWorkbenches?.map(record => [
				record.id,
				record.order,
			]),
			[[ids[1], 0], [ids[0], 1]]
		);
	});

	test('persists and emits retained workbench label changes', async () => {
		const scratch = createWorktree('renamed-scratch');
		const { controller, stateChanges, window } = createController();
		await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
		const workbenchId = controller.getState().retainedWorkbenches?.[0].id;
		assert.ok(workbenchId);
		const beforeRenameChanges = stateChanges.length;

		controller.setRetainedWorkbenchLabel(workbenchId, '  Notes  ');
		const renamed = window.config?.omniRetainedWorkbenches?.[0].label;
		controller.setRetainedWorkbenchLabel(workbenchId, undefined);

		assert.deepStrictEqual({
			renamed,
			reset: window.config?.omniRetainedWorkbenches?.[0].label,
			changes: stateChanges.length - beforeRenameChanges,
		}, {
			renamed: 'Notes',
			reset: undefined,
			changes: 2,
		});
	});

	test('reconciles project promotion after restoring resident state', async () => {
		const alpha = createWorktree('alpha');
		const folderUri = URI.file(alpha);
		const { controller, window } = createController({
			restoreEntries: [{
				worktreePath: alpha,
				state: 'active',
				lastActiveAt: 100,
			}],
			activeWorktreePath: alpha,
			retainedWorkbenches: [{
				id: 'retained-alpha',
				folderUri: folderUri.toJSON(),
				desiredState: 'loaded',
				order: 0,
			}],
		});

		await controller.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([{
			projectId: 'project-alpha',
			folderUris: [folderUri],
		}]);

		assert.deepStrictEqual(controller.getState().retainedWorkbenches, []);
		assert.strictEqual(controller.getState().instances.length, 1);
		assert.strictEqual(controller.getState().instances[0].projectId,
			'project-alpha');
		assert.strictEqual(window.config?.omniResidentWorkspaces?.length, 1);
	});

	test('keeps adopted ownership when reopened with a stale project ID',
		async () => {
			const adoptedPath = createWorktree('stale-reopen');
			const { controller, window } = createController();
			await controller.openAdmittedWorkspace(adoptedPath, 'removed-project');
			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

			await controller.openAdmittedWorkspace(adoptedPath, 'removed-project');

			const state = controller.getState();
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.deepStrictEqual(
				state.retainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				[adoptedPath]
			);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, []);
			assert.deepStrictEqual(
				window.config?.omniRetainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				[adoptedPath]
			);
		}
	);

	test('reconciles stale ownership while reopening a crashed workbench',
		async () => {
			const adoptedPath = createWorktree('crashed-stale-reopen');
			const teardownStarted = new DeferredPromise<void>();
			const { controller, viewFactory, window } = createController();
			await controller.openAdmittedWorkspace(adoptedPath, 'removed-project');
			controller.notifyHostedWorkspaceReady('instance-1');
			viewFactory.views[0].rawWebContents.emit('render-process-gone');

			let catalogUpdate: Promise<void> | undefined;
			viewFactory.views[0].rawWebContents.closeHook = () => {
				teardownStarted.complete();
				catalogUpdate = controller
					.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);
			};
			const reopening = controller.openAdmittedWorkspace(
				adoptedPath,
				'removed-project'
			);
			await teardownStarted.p;
			assert.ok(catalogUpdate);
			await catalogUpdate;
			await reopening;

			const state = controller.getState();
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.deepStrictEqual(
				state.retainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				[adoptedPath]
			);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, []);
			assert.deepStrictEqual(
				window.config?.omniRetainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				[adoptedPath]
			);
		}
	);

	test('keeps newer ownership when crashed reopen installs a replacement',
		async () => {
			const replacedPath = createWorktree('crashed-replacement');
			const teardownStarted = new DeferredPromise<void>();
			const { controller, viewFactory, window } = createController();
			await controller.openAdmittedWorkspace(replacedPath, 'project-old');
			controller.notifyHostedWorkspaceReady('instance-1');
			viewFactory.views[0].rawWebContents.emit('render-process-gone');

			let replacementOpen: Promise<boolean> | undefined;
			viewFactory.views[0].rawWebContents.closeHook = () => {
				teardownStarted.complete();
				replacementOpen = controller.openAdmittedWorkspace(
					replacedPath,
					'project-new'
				);
			};
			const staleReopen = controller.openAdmittedWorkspace(
				replacedPath,
				'project-old'
			);
			await teardownStarted.p;
			assert.ok(replacementOpen);
			await Promise.all([replacementOpen, staleReopen]);

			const state = controller.getState();
			assert.strictEqual(state.instances.length, 1);
			assert.strictEqual(state.instances[0].instanceId, 'instance-2');
			assert.strictEqual(state.instances[0].projectId, 'project-new');
			assert.strictEqual(state.activeInstanceId, 'instance-2');
			assert.strictEqual(state.instances[0].state, 'loading');
			assert.deepStrictEqual(state.retainedWorkbenches, []);
			assert.deepStrictEqual(window.config?.omniRetainedWorkbenches, []);
			assert.deepStrictEqual(
				window.config?.omniResidentWorkspaces?.map(entry => ({
					projectId: entry.projectId,
					worktreePath: entry.worktreePath,
				})),
				[{ projectId: 'project-new', worktreePath: replacedPath }]
			);
		}
	);

	test('promotes a live retained workbench and persists project ownership',
		async () => {
			const promotedPath = createWorktree('promoted-live');
			const { controller, window } = createController();
			await controller.retainAndOpenAdmittedWorkbench(URI.file(promotedPath));
			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

			await controller.promoteRetainedWorkbenchProjectFolders([{
				projectId: 'project',
				folderUri: URI.file(promotedPath),
			}]);
			await controller.openAdmittedWorkspace(promotedPath, 'project');

			const state = controller.getState();
			assert.strictEqual(state.instances[0].projectId, 'project');
			assert.deepStrictEqual(state.retainedWorkbenches, []);
			assert.deepStrictEqual(window.config?.omniRetainedWorkbenches, []);
			assert.deepStrictEqual(
				window.config?.omniResidentWorkspaces?.map(entry => ({
					projectId: entry.projectId,
					worktreePath: entry.worktreePath,
				})),
				[{ projectId: 'project', worktreePath: promotedPath }]
			);
		}
	);

	test('applies promotion while reopening a crashed retained workbench',
		async () => {
			const promotedPath = createWorktree('crashed-promotion');
			const teardownStarted = new DeferredPromise<void>();
			const { controller, viewFactory, window } = createController();
			await controller.retainAndOpenAdmittedWorkbench(URI.file(promotedPath));
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);
			viewFactory.views[0].rawWebContents.emit('render-process-gone');

			let catalogUpdate: Promise<void> | undefined;
			viewFactory.views[0].rawWebContents.closeHook = () => {
				teardownStarted.complete();
				catalogUpdate = controller
					.promoteRetainedWorkbenchProjectFolders([{
						projectId: 'project',
						folderUri: URI.file(promotedPath),
					}]);
			};
			const reopening = controller.openAdmittedWorkspace(promotedPath);
			await teardownStarted.p;
			assert.ok(catalogUpdate);
			await catalogUpdate;
			await reopening;

			const state = controller.getState();
			assert.strictEqual(state.instances[0].projectId, 'project');
			assert.deepStrictEqual(state.retainedWorkbenches, []);
			assert.deepStrictEqual(window.config?.omniRetainedWorkbenches, []);
			assert.deepStrictEqual(
				window.config?.omniResidentWorkspaces?.map(entry => ({
					projectId: entry.projectId,
					worktreePath: entry.worktreePath,
				})),
				[{ projectId: 'project', worktreePath: promotedPath }]
			);
		}
	);

	test('adopts active, loaded, and dormant orphaned project workbenches',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const dormant = createWorktree('dormant');
			const { controller, window } = createController({
				restoreEntries: [{
					projectId: 'removed-dormant',
					worktreePath: dormant,
					state: 'loaded',
					lastActiveAt: 10,
				}],
				restorePolicy: 'none',
			});
			await controller.ensureRestored();
			await controller.openAdmittedWorkspace(alpha, 'removed-alpha');
			controller.notifyHostedWorkspaceReady('instance-2');
			await controller.openAdmittedWorkspace(bravo, 'removed-bravo');
			controller.notifyHostedWorkspaceReady('instance-3');

			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

			const state = controller.getState();
			assert.deepStrictEqual(
				state.instances.map(instance => ({
					path: instance.worktreePath,
					state: instance.state,
					projectId: instance.projectId,
				})).toSorted((a, b) => a.path.localeCompare(b.path)),
				[
					{ path: alpha, state: 'loaded', projectId: undefined },
					{ path: bravo, state: 'active', projectId: undefined },
					{ path: dormant, state: 'dormant', projectId: undefined },
				]
			);
			assert.deepStrictEqual(
				state.retainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				).toSorted(),
				[alpha, bravo, dormant].toSorted()
			);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, []);
			assert.deepStrictEqual(
				window.config?.omniRetainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				).toSorted(),
				[alpha, bravo, dormant].toSorted()
			);
			assert.deepStrictEqual(
				window.config?.omniPendingWorkbenchAdoptions?.map(entry =>
					entry.worktreePath
				).toSorted(),
				[alpha, bravo, dormant].toSorted()
			);
		}
	);

	test('unloading a pending adoption removes its URI-normalized path', async () => {
		const originalPath = 'C:/scratch/pending';
		const { controller } = createController({
			pendingWorkbenchAdoptions: [{ worktreePath: originalPath, desiredState: 'unloaded' }],
		});
		controller.synchronizeGlobalWorkbenchCatalog({
			epoch: 'test', revision: 0, projects: [], workbenches: [],
		});
		const record = controller.getState().retainedWorkbenches?.[0];
		assert.ok(record);
		assert.ok(controller.hasPendingWorkbenchAdoption(URI.revive(record.folderUri).fsPath));
		await controller.unloadRetainedWorkbench(record.id);
		assert.deepStrictEqual(controller.getPendingWorkbenchAdoptions(), []);
		assert.deepStrictEqual(controller.getState().retainedWorkbenches, []);
	});

	test('preserves pending adoption lifecycle through initial catalog sync', () => {
		const worktreePath = createWorktree('pending-adoption-reload');
		const { controller } = createController({
			pendingWorkbenchAdoptions: [{
				worktreePath,
				desiredState: 'loaded',
				lastActiveAt: 42,
			}],
		});

		controller.synchronizeGlobalWorkbenchCatalog({
			epoch: 'test',
			revision: 0,
			projects: [],
			workbenches: [],
		});
		const pending = controller.getState().retainedWorkbenches?.[0];
		assert.ok(pending);
		assert.deepStrictEqual({
			desiredState: pending.desiredState,
			lastActiveAt: pending.lastActiveAt,
			sessionOnly: pending.sessionOnly,
		}, {
			desiredState: 'loaded',
			lastActiveAt: 42,
			sessionOnly: true,
		});

		controller.completePendingWorkbenchAdoption(worktreePath);
		controller.synchronizeGlobalWorkbenchCatalog({
			epoch: 'test',
			revision: 1,
			projects: [],
			workbenches: [{
				id: 'global-pending',
				folderUri: URI.file(worktreePath),
				order: 0,
			}],
		});
		const adopted = controller.getState().retainedWorkbenches?.[0];
		assert.ok(adopted);
		assert.deepStrictEqual({
			id: adopted.id,
			desiredState: adopted.desiredState,
			lastActiveAt: adopted.lastActiveAt,
			sessionOnly: !!adopted.sessionOnly,
			pending: controller.getPendingWorkbenchAdoptions(),
		}, {
			id: 'global-pending',
			desiredState: 'loaded',
			lastActiveAt: 42,
			sessionOnly: false,
			pending: [],
		});
	});

	test('adopts project orphans from authoritative catalog synchronization',
		async () => {
			const worktreePath = createWorktree('catalog-orphan');
			const { controller } = createController({
				restoreEntries: [{
					projectId: 'removed-project',
					worktreePath,
					state: 'loaded',
				}],
				restorePolicy: 'none',
			});
			controller.synchronizeGlobalWorkbenchCatalog({
				epoch: 'test',
				revision: 0,
				projects: [{
					id: 'removed-project',
					label: 'removed',
					rootUri: URI.file(worktreePath),
					pinned: false,
					order: 0,
					worktreeState: 'current',
					worktrees: [],
				}],
				workbenches: [],
			});
			await controller.ensureRestored();

			controller.synchronizeGlobalWorkbenchCatalog({
				epoch: 'test',
				revision: 1,
				projects: [],
				workbenches: [],
			});

			assert.strictEqual(controller.getState().instances[0].projectId, undefined);
			assert.deepStrictEqual(
				controller.getPendingWorkbenchAdoptions(),
				[worktreePath]
			);
		}
	);

	test('adopts a pre-fix project snapshot during initial reconciliation',
		async () => {
			const orphan = createWorktree('restored-orphan');
			const { controller, window } = createController({
				restoreEntries: [{
					projectId: 'removed-project',
					worktreePath: orphan,
					state: 'loaded',
				}],
				restorePolicy: 'none',
			});

			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

			const state = controller.getState();
			assert.strictEqual(state.instances.length, 1);
			assert.strictEqual(state.instances[0].state, 'dormant');
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, []);
			const persistedRetained =
				window.config?.omniRetainedWorkbenches?.[0];
			assert.ok(persistedRetained);
			assert.strictEqual(
				URI.revive(persistedRetained.folderUri).fsPath,
				orphan
			);
		}
	);

	test('uses complete project identity and keeps partial promotion safe',
		async () => {
			const readded = createWorktree('readded');
			const liveWithoutWorktrees = createWorktree(
				'live-without-worktrees'
			);
			const orphan = createWorktree('orphan');
			const { controller } = createController({
				restoreEntries: [{
					projectId: 'old-owner',
					worktreePath: readded,
					state: 'loaded',
				}, {
					projectId: 'still-live',
					worktreePath: liveWithoutWorktrees,
					state: 'loaded',
				}, {
					projectId: 'removed-owner',
					worktreePath: orphan,
					state: 'loaded',
				}],
				restorePolicy: 'none',
			});

			await controller.promoteRetainedWorkbenchProjectFolders([{
				projectId: 'unrelated',
				folderUri: URI.file(createWorktree('unrelated')),
			}]);
			assert.deepStrictEqual(
				controller.getState().instances.map(instance =>
					instance.projectId
				),
				['old-owner', 'still-live', 'removed-owner']
			);

			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([{
					projectId: 'replacement-owner',
					folderUris: [URI.file(readded)],
				}, {
					projectId: 'still-live',
					folderUris: [],
				}]);

			const state = controller.getState();
			assert.deepStrictEqual(
				state.instances.map(instance => ({
					path: instance.worktreePath,
					projectId: instance.projectId,
				})).toSorted((a, b) => a.path.localeCompare(b.path)),
				[
					{ path: liveWithoutWorktrees, projectId: 'still-live' },
					{ path: orphan, projectId: undefined },
					{ path: readded, projectId: 'replacement-owner' },
				].toSorted((a, b) => a.path.localeCompare(b.path))
			);
			assert.deepStrictEqual(
				state.retainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				[orphan]
			);
		}
	);

	test('adopts a loading orphan before it becomes ready', async () => {
		const loading = createWorktree('loading-orphan');
		const { controller } = createController();
		await controller.openAdmittedWorkspace(loading, 'removed-owner');
		assert.strictEqual(controller.getState().instances[0].state, 'loading');

		await controller
			.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

		const state = controller.getState();
		assert.strictEqual(state.instances[0].projectId, undefined);
		const retained = state.retainedWorkbenches?.[0];
		assert.ok(retained);
		assert.strictEqual(
			URI.revive(retained.folderUri).fsPath,
			loading
		);
	});

	test('leaves existing retained workbenches out of orphan adoption',
		async () => {
			const retained = createWorktree('already-retained');
			const { controller, stateChanges } = createController();
			await controller.openAdmittedWorkspace(retained);
			const changesBeforeReconcile = stateChanges.length;

			await controller
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

			const state = controller.getState();
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.strictEqual(state.retainedWorkbenches?.length, 1);
			assert.strictEqual(stateChanges.length, changesBeforeReconcile);
		}
	);

	test('leaves crashed project workbenches out of orphan adoption', async () => {
		const crashed = createWorktree('crashed-orphan');
		const { controller, stateChanges, viewFactory } = createController();
		await controller.openAdmittedWorkspace(crashed, 'removed-project');
		controller.notifyHostedWorkspaceReady('instance-1');
		viewFactory.views[0].rawWebContents.emit('render-process-gone');
		const changesBeforeReconcile = stateChanges.length;

		await controller
			.reconcileRetainedWorkbenchesWithCompleteProjectCatalog([]);

		const state = controller.getState();
		assert.strictEqual(state.instances[0].state, 'crashed');
		assert.strictEqual(state.instances[0].projectId, 'removed-project');
		assert.deepStrictEqual(state.retainedWorkbenches, []);
		assert.strictEqual(stateChanges.length, changesBeforeReconcile);
	});

	test('missing retained restore is kept unloaded without a retry loop',
		async () => {
			const missing = join(tempRoot, 'missing');
			const { controller } = createController({
				activeWorktreePath: missing,
				retainedWorkbenches: [{
					id: 'missing',
					folderUri: URI.file(missing).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
			});

			await controller.ensureRestored();

			assert.strictEqual(controller.getState().instances.length, 0);
			assert.strictEqual(
				controller.getState().retainedWorkbenches?.[0].desiredState,
				'unloaded'
			);
			assert.strictEqual(
				controller.getState().retainedWorkbenches?.[0].folderStatus,
				'missing'
			);
		});

	test('restore without resident workspaces emits an empty shell state', async () => {
		const { controller, stateChanges } = createController();

		await controller.ensureRestored();

		assert.deepStrictEqual(controller.getState(), {
			activeInstanceId: undefined,
			projectsSidebarVisible: true,
			projectSwitcherCanGoBack: false,
			projectSwitcherCanGoForward: false,
			projectSwitcherSectionOrder: ['workbenches', 'projects'],
			instances: [],
			retainedWorkbenches: [],
		});
		assert.strictEqual(stateChanges.length, 1);
	});

	test('projects sidebar cannot be hidden without loaded workspaces', () => {
		const { controller } = createController();

		controller.setProjectsSidebarVisible(false);

		assert.strictEqual(controller.getState().projectsSidebarVisible, true);
	});

	test('restore chooses configured active workspace and waits for ready', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const { controller, viewFactory, stateChanges } = createController({
			activeWorktreePath: bravo,
			restoreEntries: [
				{
					projectId: 'project-alpha',
					worktreePath: alpha,
					state: 'loaded',
					lastActiveAt: 100,
				},
				{
					projectId: 'project-bravo',
					worktreePath: bravo,
					state: 'loaded',
					lastActiveAt: 50,
				},
			],
		});

		await controller.ensureRestored();

		assert.strictEqual(viewFactory.views.length, 1);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			projectId: instance.projectId,
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
		})), [
			{
				projectId: 'project-bravo',
				worktreePath: bravo,
				state: 'loading',
				visible: true,
			},
			{
				projectId: 'project-alpha',
				worktreePath: alpha,
				state: 'dormant',
				visible: false,
			},
		]);

		controller.notifyHostedWorkspaceReady('instance-2');

		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			worktreePath: instance.worktreePath,
			state: instance.state,
		})), [
			{ worktreePath: bravo, state: 'active' },
			{ worktreePath: alpha, state: 'dormant' },
		]);
		assert.ok(stateChanges.length >= 4);
	});

	test('project restore metadata wins retained path overlap', async () => {
		const alpha = createWorktree('project-retained-overlap');
		const { controller } = createController({
			activeWorktreePath: alpha,
			restoreEntries: [{
				projectId: 'project-alpha',
				worktreePath: alpha,
				state: 'active',
			}],
			retainedWorkbenches: [{
				id: 'retained-alpha',
				folderUri: URI.file(alpha).toJSON(),
				desiredState: 'loaded',
				order: 0,
			}],
		});

		await controller.ensureRestored();

		assert.strictEqual(
			controller.getState().instances[0].projectId,
			'project-alpha'
		);
	});

	test('restore skips missing active workspace and promotes MRU', async () => {
		const alpha = createWorktree('alpha');
		const stale = join(tempRoot, 'stale');
		const { browserViewMainService, controller, viewFactory, window } =
			createController({
				activeWorktreePath: stale,
				restoreEntries: [
					{
						projectId: 'project-alpha',
						worktreePath: alpha,
						state: 'loaded',
						lastActiveAt: 100,
					},
					{
						projectId: 'project-stale',
						worktreePath: stale,
						state: 'active',
						lastActiveAt: 200,
					},
				],
			});

		await controller.ensureRestored();
		controller.notifyHostedWorkspaceReady('instance-1');

		assert.strictEqual(viewFactory.views.length, 1);
		assert.deepStrictEqual(
			browserViewMainService.destroyedHostedWebContentsIds,
			[]
		);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			webContentsId: instance.webContentsId,
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
		})), [
			{
				webContentsId: 1,
				worktreePath: alpha,
				state: 'active',
				visible: true,
			},
		]);
		assert.deepStrictEqual(browserViewMainService.visibleCalls.slice(-3), [
			{ id: 1, visible: false },
			{ id: 1, visible: true },
			{ id: 1, visible: true },
		]);
		assert.strictEqual(window.config?.omniActiveWorktreePath, alpha);
		assert.deepStrictEqual(window.config?.omniResidentWorkspaces, [{
			projectId: 'project-alpha',
			worktreePath: alpha,
			lastActiveAt: 1000,
			state: 'active',
		}]);
	});

	test('latest overlapping workspace open keeps activation', async () => {
		const alpha = createWorktree('slow-alpha');
		const bravo = createWorktree('fast-bravo');
		const slowLoad = new DeferredPromise<void>();
		const fastLoad = new DeferredPromise<void>();
		const { controller, viewFactory } = createController({
			loadUrlPromises: [slowLoad.p, fastLoad.p],
		});

		const openAlpha = controller.openAdmittedWorkspace(alpha);
		for (let attempt = 0;
			attempt < 20 && viewFactory.views.length < 1;
			attempt++
		) {
			await Promise.resolve();
		}
		assert.strictEqual(viewFactory.views.length, 1);
		const openBravo = controller.openAdmittedWorkspace(bravo);
		for (let attempt = 0;
			attempt < 20 && viewFactory.views.length < 2;
			attempt++
		) {
			await Promise.resolve();
		}
		assert.strictEqual(viewFactory.views.length, 2);

		fastLoad.complete();
		await openBravo;
		slowLoad.complete();
		await openAlpha;

		assert.deepStrictEqual({
			activeInstanceId: controller.getState().activeInstanceId,
			alphaLastActiveAt: controller.getState().retainedWorkbenches
				?.find(record => URI.revive(record.folderUri).fsPath === alpha)
				?.lastActiveAt,
			instances: controller.getState().instances
				.map(instance => ({
					instanceId: instance.instanceId,
					visible: instance.visible,
				}))
				.toSorted((a, b) => a.instanceId.localeCompare(b.instanceId)),
		}, {
			activeInstanceId: 'instance-4',
			alphaLastActiveAt: undefined,
			instances: [
				{ instanceId: 'instance-2', visible: false },
				{ instanceId: 'instance-4', visible: true },
			],
		});
	});

	test('coalesces overlapping opens for the same workspace', async () => {
		const alpha = createWorktree('same-alpha');
		const load = new DeferredPromise<void>();
		const { controller, viewFactory } = createController({
			loadUrlPromises: [load.p],
		});

		const first = controller.openAdmittedWorkspace(alpha, 'project-alpha');
		for (let attempt = 0;
			attempt < 20 && viewFactory.views.length < 1;
			attempt++
		) {
			await Promise.resolve();
		}
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');

		assert.strictEqual(viewFactory.views.length, 1);
		load.complete();
		await first;
		assert.deepStrictEqual(
			controller.getState().instances.map(instance => instance.instanceId),
			['instance-1']
		);
	});

	test('retains missing folders without creating hosted views', async () => {
		const missing = join(tempRoot, 'missing');
		const { controller, protocolMainService, viewFactory } =
			createController();

		await controller.retainAndOpenAdmittedWorkbench(URI.file(missing));

		assert.deepStrictEqual({
			instances: controller.getState().instances,
			retained: controller.getState().retainedWorkbenches?.map(record => ({
				desiredState: record.desiredState,
				folderStatus: record.folderStatus,
			})),
			views: viewFactory.views.length,
			objectUrls: protocolMainService.objectUrls.length,
		}, {
			instances: [],
			retained: [{
				desiredState: 'loaded',
				folderStatus: 'missing',
			}],
			views: 0,
			objectUrls: 0,
		});
	});

	test('reports whether the folder to open exists', async () => {
		const existing = createWorktree('existing');
		const { controller } = createController();

		assert.deepStrictEqual({
			missing: await controller.openAdmittedWorkspace(
				join(tempRoot, 'missing'),
				'project'
			),
			existing: await controller.openAdmittedWorkspace(existing, 'project'),
			reopened: await controller.openAdmittedWorkspace(existing, 'project'),
		}, { missing: false, existing: true, reopened: true });
	});

	test('classifies inaccessible hosted folders as unavailable', () => {
		for (const code of ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM']) {
			assert.strictEqual(
				isHostedWorkspaceFolderUnavailableError(
					Object.assign(new Error(code), { code })
				),
				true
			);
		}
		assert.strictEqual(
			isHostedWorkspaceFolderUnavailableError(
				Object.assign(new Error('EIO'), { code: 'EIO' })
			),
			false
		);
	});

	test('opening an existing workspace reuses the resident view', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const { controller, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		now = 2000;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		now = 3000;
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');

		assert.strictEqual(viewFactory.views.length, 2);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
			lastActiveAt: instance.lastActiveAt,
		})), [
			{
				worktreePath: alpha,
				state: 'active',
				visible: true,
				lastActiveAt: 3000,
			},
			{
				worktreePath: bravo,
				state: 'loaded',
				visible: false,
				lastActiveAt: 2000,
			},
		]);
	});

	test('failed workspace attach rolls back lookup state', async () => {
		const alpha = createWorktree('alpha');
		const loadError = new Error('load failed');
		const { controller, protocolMainService, viewFactory } = createController({
			ids: ['failed-instance', 'recovered-instance'],
			loadUrlErrors: [loadError],
		});

		await assert.rejects(
			() => controller.openAdmittedWorkspace(alpha, 'project-alpha'),
			/load failed/
		);

		assert.deepStrictEqual(controller.getState().instances, []);
		assert.strictEqual(protocolMainService.objectUrls[0].disposed, true);
		assert.strictEqual(viewFactory.views[0].rawWebContents.closeCalls.length, 1);

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('recovered-instance');

		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			instanceId: instance.instanceId,
			worktreePath: instance.worktreePath,
			state: instance.state,
		})), [
			{
				instanceId: 'recovered-instance',
				worktreePath: alpha,
				state: 'active',
			},
		]);
	});

	test('failed retained attach emits coherent persistent cleanup', async () => {
		const scratch = createWorktree('failed-retained');
		const loadError = new Error('load failed');
		const { controller, stateChanges, window } = createController({
			loadUrlErrors: [loadError],
		});
		await controller.ensureRestored();
		stateChanges.length = 0;

		await assert.rejects(
			() => controller.retainAndOpenAdmittedWorkbench(URI.file(scratch)),
			/load failed/
		);

		assert.strictEqual(stateChanges.length, 2);
		assert.deepStrictEqual(stateChanges.at(-1), controller.getState());
		assert.deepStrictEqual(controller.getState().instances, []);
		assert.deepStrictEqual(
			controller.getState().retainedWorkbenches?.map(record => ({
				desiredState: record.desiredState,
				folderStatus: record.folderStatus,
			})),
			[{ desiredState: 'unloaded', folderStatus: undefined }]
		);
		assert.deepStrictEqual(
			window.config?.omniRetainedWorkbenches,
			controller.getState().retainedWorkbenches
		);
	});

	test('closing workspace owns its config object URL once', async () => {
		const alpha = createWorktree('alpha');
		const { controller, protocolMainService } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.closeWorkspace();

		assert.strictEqual(protocolMainService.objectUrls[0].disposeCalls, 1);
		controller.dispose();
		assert.strictEqual(protocolMainService.objectUrls[0].disposeCalls, 1);
	});

	test('opening crashed workspace creates a new resident view', async () => {
		const alpha = createWorktree('alpha');
		const ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator();
		const { controller, viewFactory } = createController({
			ownershipCoordinator,
		});

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		viewFactory.views[0].rawWebContents.emit('render-process-gone');

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-2');

		assert.strictEqual(viewFactory.views.length, 2);
		const ownership = ownershipCoordinator.lookup(resolvedPath(alpha));
		assert.deepStrictEqual(
			ownership.kind === 'current-owner' && ownership.ownership.owner,
			{ kind: 'hosted', windowId: 1, instanceId: 'instance-2' }
		);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			instanceId: instance.instanceId,
			worktreePath: instance.worktreePath,
			state: instance.state,
		})), [
			{
				instanceId: 'instance-2',
				worktreePath: alpha,
				state: 'active',
			},
		]);
	});

	test('smoke crash targets one live hosted instance', async () => {
		const alpha = createWorktree('crash-target-alpha');
		const bravo = createWorktree('crash-target-bravo');
		const { controller, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');

		controller.crashWorkspaceRendererForSmokeTest('instance-2');

		assert.strictEqual(
			viewFactory.views[0].rawWebContents
				.forcefullyCrashRendererCalls.length,
			0
		);
		assert.strictEqual(
			viewFactory.views[1].rawWebContents
				.forcefullyCrashRendererCalls.length,
			1
		);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			instanceId: instance.instanceId,
			state: instance.state,
		})), [
			{ instanceId: 'instance-2', state: 'crashed' },
			{ instanceId: 'instance-1', state: 'loaded' },
		]);
		assert.throws(
			() => controller.crashWorkspaceRendererForSmokeTest('missing'),
			/No live hosted workspace matches instance missing/
		);
	});

	test('openFilesInWorkspace waits for new workspace readiness', async () => {
		const alpha = createWorktree('alpha');
		const fileUri = URI.file(join(alpha, 'src/file.txt'));
		const request = {
			filesToOpenOrCreate: [{ fileUri }],
			termProgram: 'hucode',
		};
		const { controller, viewFactory } = createController();

		const openPromise = controller.openFilesInAdmittedWorkspace(
			alpha,
			request,
			'project-alpha'
		);
		setTimeout(() =>
			controller.notifyHostedWorkspaceReady('instance-1'), 0);

		assert.strictEqual(await openPromise, true);
		assert.strictEqual(viewFactory.views.length, 1);
		assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, [
			{
				channel: 'vscode:openFiles',
				request,
			}
		]);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			projectId: instance.projectId,
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
		})), [
			{
				projectId: 'project-alpha',
				worktreePath: alpha,
				state: 'active',
				visible: true,
			}
		]);
	});

	test('openFilesInActiveWorkspace waits for readiness', async () => {
		const alpha = createWorktree('alpha');
		const fileUri = URI.file(join(alpha, 'src/file.txt'));
		const request = {
			filesToOpenOrCreate: [{ fileUri }],
		};
		const { controller, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const openPromise = controller.openFilesInActiveWorkspace(request);
		await Promise.resolve();

		assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, []);
		controller.notifyHostedWorkspaceReady('instance-1');

		assert.strictEqual(await openPromise, true);
		assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, [
			{
				channel: 'vscode:openFiles',
				request,
			}
		]);
	});

	test('openFilesInActiveWorkspace fails when readiness times out', async () => {
		const alpha = createWorktree('alpha');
		const fileUri = URI.file(join(alpha, 'src/file.txt'));
		const { controller, viewFactory } = createController({
			readyTimeoutMs: 1,
		});

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');

		assert.strictEqual(
			await controller.openFilesInActiveWorkspace({
				filesToOpenOrCreate: [{ fileUri }],
			}),
			false
		);
		assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, []);
	});

	test('unload reply channels are unique across controllers', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const ipcMain = new TestHostedWorkspaceIpcMain();
		const first = createController({ ipcMain, windowId: 1 });
		const second = createController({ ipcMain, windowId: 2 });

		await first.controller.openAdmittedWorkspace(alpha, 'project-alpha');
		await second.controller.openAdmittedWorkspace(bravo, 'project-bravo');
		first.controller.notifyHostedWorkspaceReady('instance-1');
		second.controller.notifyHostedWorkspaceReady('instance-1');

		await Promise.all([
			first.controller.closeWorkspace(),
			second.controller.closeWorkspace(),
		]);

		const firstBeforeUnload = first.viewFactory.views[0].rawWebContents
			.sent[0].request as { okChannel: string; cancelChannel: string };
		const secondBeforeUnload = second.viewFactory.views[0].rawWebContents
			.sent[0].request as { okChannel: string; cancelChannel: string };
		const firstWillUnload = first.viewFactory.views[0].rawWebContents
			.sent[1].request as { replyChannel: string };
		const secondWillUnload = second.viewFactory.views[0].rawWebContents
			.sent[1].request as { replyChannel: string };

		assert.strictEqual(firstBeforeUnload.okChannel, 'vscode:ok:1:instance-1:0');
		assert.strictEqual(
			firstBeforeUnload.cancelChannel,
			'vscode:cancel:1:instance-1:0'
		);
		assert.strictEqual(
			secondBeforeUnload.okChannel,
			'vscode:ok:2:instance-1:0'
		);
		assert.strictEqual(
			secondBeforeUnload.cancelChannel,
			'vscode:cancel:2:instance-1:0'
		);
		assert.strictEqual(
			firstWillUnload.replyChannel,
			'vscode:reply:1:instance-1:1'
		);
		assert.strictEqual(
			secondWillUnload.replyChannel,
			'vscode:reply:2:instance-1:1'
		);
	});

	test('external ownership changes are published while a workbench is asked to close',
		async () => {
			const alpha = createWorktree('external-state-deferral');
			const { controller, ipcMain, stateChanges, viewFactory } =
				createController();
			await controller.retainAndOpenAdmittedWorkbench(URI.file(alpha));
			const instanceId = controller.getState().activeInstanceId;
			assert.ok(instanceId);
			controller.notifyHostedWorkspaceReady(instanceId);
			const webContents = viewFactory.views[0].rawWebContents;
			webContents.autoBeforeUnloadReply = false;
			const beforeClose = stateChanges.length;

			const closing = controller.closeWorkspace(instanceId);
			let beforeUnloadRequest = webContents.sent.find(
				message => message.channel === 'vscode:onBeforeUnload'
			);
			for (let attempt = 0;
				attempt < 20 && !beforeUnloadRequest;
				attempt++
			) {
				await Promise.resolve();
				beforeUnloadRequest = webContents.sent.find(
					message => message.channel === 'vscode:onBeforeUnload'
				);
			}
			const request = beforeUnloadRequest?.request as {
				cancelChannel: string;
			} | undefined;
			assert.ok(request);
			// The prompt behind this request can stay open for any time, so the
			// rest of the window must keep seeing state.
			controller.notifyExternalStateChanged();
			assert.strictEqual(stateChanges.length, beforeClose + 1);
			ipcMain.emitReply(request.cancelChannel);
			assert.strictEqual(await closing, false);

			assert.strictEqual(stateChanges.length, beforeClose + 1);
			assert.deepStrictEqual(
				stateChanges.at(-1)?.instances.map(instance => ({
					instanceId: instance.instanceId,
					state: instance.state,
				})),
				[{ instanceId, state: 'active' }]
			);
		}
	);

	test('closing active workspace unloads it and activates next MRU', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const {
			browserViewMainService,
			controller,
			untrustedProcessIds,
			untrustedWebContentsIds,
			viewFactory,
		} = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		now = 2000;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.closeWorkspace();

		const closedView = viewFactory.views[1];
		assert.deepStrictEqual(
			closedView.rawWebContents.sent.map(item => item.channel),
			['vscode:onBeforeUnload', 'vscode:onWillUnload']
		);
		assert.deepStrictEqual(closedView.rawWebContents.closeCalls, [
			{ waitForBeforeUnload: false },
		]);
		assert.deepStrictEqual(
			browserViewMainService.destroyedHostedWebContentsIds,
			[2]
		);
		assert.deepStrictEqual(untrustedWebContentsIds, [2]);
		assert.deepStrictEqual(untrustedProcessIds, [1002]);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
		})), [
			{ worktreePath: alpha, state: 'active', visible: true },
		]);
	});

	test('suspends active project workspace and activates next MRU', async () => {
		const alpha = createWorktree('suspend-active-alpha');
		const bravo = createWorktree('suspend-active-bravo');
		const { controller, stateChanges, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		now = 2000;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		const changesBeforeSuspend = stateChanges.length;

		await controller.suspendWorkspace('instance-2');

		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			worktreePath: instance.worktreePath,
			state: instance.state,
			lastActiveAt: instance.lastActiveAt,
		})), [
			{ worktreePath: alpha, state: 'active', lastActiveAt: 2000 },
			{ worktreePath: bravo, state: 'dormant', lastActiveAt: 2000 },
		]);
		assert.deepStrictEqual(
			viewFactory.views[1].rawWebContents.sent.map(item => item.channel),
			['vscode:onBeforeUnload', 'vscode:onWillUnload']
		);
		assert.strictEqual(stateChanges.length, changesBeforeSuspend + 1);
		assert.ok(stateChanges.slice(changesBeforeSuspend).every(state =>
			state.instances.every(instance => instance.state !== 'unloaded')
		));
	});

	test('suspends loaded retained workbench without unloading its record',
		async () => {
			const scratch = createWorktree('suspend-retained');
			const project = createWorktree('suspend-project');
			const { controller } = createController();

			await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
			const retainedInstanceId = controller.getState().activeInstanceId;
			assert.ok(retainedInstanceId);
			controller.notifyHostedWorkspaceReady(retainedInstanceId);
			now = 2000;
			await controller.openAdmittedWorkspace(project, 'project');
			const projectInstanceId = controller.getState().activeInstanceId;
			assert.ok(projectInstanceId);
			controller.notifyHostedWorkspaceReady(projectInstanceId);

			await controller.suspendWorkspace(retainedInstanceId);

			const state = controller.getState();
			assert.deepStrictEqual({
				activePath: state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId
				)?.worktreePath,
				retainedState: state.instances.find(instance =>
					instance.worktreePath === scratch
				)?.state,
				desiredState: state.retainedWorkbenches?.[0].desiredState,
			}, {
				activePath: project,
				retainedState: 'dormant',
				desiredState: 'loaded',
			});
		}
	);

	test('preserves active retained workbench when suspension is vetoed',
		async () => {
			const scratch = createWorktree('suspend-veto');
			const { controller, ipcMain, viewFactory } = createController();

			await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
			const instanceId = controller.getState().activeInstanceId;
			assert.ok(instanceId);
			controller.notifyHostedWorkspaceReady(instanceId);
			viewFactory.views[0].rawWebContents.sendHook = (channel, request) => {
				if (channel === 'vscode:onBeforeUnload') {
					const { cancelChannel } = request as { cancelChannel: string };
					setTimeout(() => ipcMain.emitReply(cancelChannel), 0);
				}
				return true;
			};

			await controller.suspendWorkspace(instanceId);

			assert.deepStrictEqual({
				activeInstanceId: controller.getState().activeInstanceId,
				state: controller.getState().instances[0].state,
				desiredState:
					controller.getState().retainedWorkbenches?.[0].desiredState,
				sent: viewFactory.views[0].rawWebContents.sent.map(
					message => message.channel
				),
				closeCalls: viewFactory.views[0].rawWebContents.closeCalls,
			}, {
				activeInstanceId: instanceId,
				state: 'active',
				desiredState: 'loaded',
				sent: ['vscode:onBeforeUnload'],
				closeCalls: [],
			});
		}
	);

	test('ignores unknown, loading, and dormant suspension targets', async () => {
		const alpha = createWorktree('suspend-guards');
		const { controller, stateChanges, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const loadingState = controller.getState();
		const instanceId = loadingState.activeInstanceId;
		assert.ok(instanceId);
		const changesBeforeGuards = stateChanges.length;

		await controller.suspendWorkspace('unknown-instance');
		await controller.suspendWorkspace(instanceId);

		assert.deepStrictEqual(controller.getState(), loadingState);
		assert.strictEqual(stateChanges.length, changesBeforeGuards);
		assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, []);

		controller.notifyHostedWorkspaceReady(instanceId);
		await controller.suspendWorkspace(instanceId);
		const dormantState = controller.getState();
		const dormantInstanceId = dormantState.instances[0].instanceId;
		const unloadMessages = viewFactory.views[0].rawWebContents.sent.length;
		const changesBeforeDormantGuard = stateChanges.length;

		await controller.suspendWorkspace(dormantInstanceId);

		assert.deepStrictEqual(controller.getState(), dormantState);
		assert.strictEqual(
			viewFactory.views[0].rawWebContents.sent.length,
			unloadMessages
		);
		assert.strictEqual(stateChanges.length, changesBeforeDormantGuard);
	});

	test('ordinary close preserves a silent workspace after timeout',
		async () => {
			const alpha = createWorktree('alpha-close-timeout');
			const {
				browserViewMainService,
				controller,
				ipcMain,
				unresponsiveRequests,
				viewFactory,
				window,
			} = createController({ beforeUnloadTimeoutMs: 5 });
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const hostedView = viewFactory.views[0];
			hostedView.rawWebContents.autoPingReply = false;
			let beforeUnload: {
				okChannel: string;
				preparationId: string;
			} | undefined;
			hostedView.rawWebContents.sendHook = (channel, request) => {
				if (channel === 'vscode:onBeforeUnload') {
					beforeUnload = request as {
						okChannel: string;
						preparationId: string;
					};
					return true;
				}
				return false;
			};

			await controller.closeWorkspace('instance-1');
			assert.ok(beforeUnload);
			ipcMain.emitReply(beforeUnload.okChannel);
			await Promise.resolve();

			assert.deepStrictEqual(
				controller.getState().instances.map(instance => ({
					instanceId: instance.instanceId,
					state: instance.state,
				})),
				[{ instanceId: 'instance-1', state: 'active' }]
			);
			assert.deepStrictEqual(browserWindow.contentView.children, [
				hostedView,
			]);
			assert.deepStrictEqual(hostedView.rawWebContents.closeCalls, []);
			assert.deepStrictEqual(
				browserViewMainService.destroyedHostedWebContentsIds,
				[]
			);
			assert.deepStrictEqual(
				hostedView.rawWebContents.sent.map(message => message.channel),
				[
					'vscode:onBeforeUnload',
					'vscode:onShutdownPreparationAbandoned',
				]
			);
			assert.strictEqual(
				(
					hostedView.rawWebContents.sent[1].request as {
						preparationId: string;
					}
				).preparationId,
				beforeUnload.preparationId
			);
			assert.deepStrictEqual(unresponsiveRequests, [{
				worktreePath: alpha,
				reason: UnloadReason.CLOSE,
			}]);
		}
	);

	test('ordinary close preserves a workspace when before-unload send fails',
		async () => {
			const alpha = createWorktree('alpha-close-send-failure');
			const {
				browserViewMainService,
				controller,
				viewFactory,
				window,
			} = createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const hostedView = viewFactory.views[0];
			hostedView.rawWebContents.sendHook = channel => {
				if (channel === 'vscode:onBeforeUnload') {
					throw new Error('send failed');
				}
				return false;
			};

			await controller.closeWorkspace('instance-1');

			assert.deepStrictEqual(
				controller.getState().instances.map(instance => ({
					instanceId: instance.instanceId,
					state: instance.state,
				})),
				[{ instanceId: 'instance-1', state: 'active' }]
			);
			assert.deepStrictEqual(browserWindow.contentView.children, [
				hostedView,
			]);
			assert.deepStrictEqual(hostedView.rawWebContents.closeCalls, []);
			assert.deepStrictEqual(
				browserViewMainService.destroyedHostedWebContentsIds,
				[]
			);
			assert.deepStrictEqual(
				hostedView.rawWebContents.sent.map(message => message.channel),
				[
					'vscode:onBeforeUnload',
					'vscode:onShutdownPreparationAbandoned',
				]
			);
			assert.strictEqual(hostedView.rawWebContents.reloadCalls.length, 0);
		}
	);

	test('does not close a workspace reactivated during unload', async () => {
		const alpha = createWorktree('alpha-reactivated');
		const bravo = createWorktree('bravo-reactivated');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		viewFactory.views[0].rawWebContents.autoBeforeUnloadReply = false;

		const closing = controller.closeWorkspace('instance-1');
		await Promise.resolve();
		const beforeUnload = viewFactory.views[0].rawWebContents.sent[0]
			.request as { okChannel: string };
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		ipcMain.emitReply(beforeUnload.okChannel);
		await closing;

		const rollbackRequest = viewFactory.views[0].rawWebContents.sent[1]
			.request as {
				preparationId: string;
				replyChannel?: string;
			};
		assert.ok(rollbackRequest.replyChannel);
		assert.deepStrictEqual({
			activeInstanceId: controller.getState().activeInstanceId,
			instanceIds: controller.getState().instances.map(
				instance => instance.instanceId
			).toSorted(),
			sent: viewFactory.views[0].rawWebContents.sent.map(item => item.channel),
			closeCalls: viewFactory.views[0].rawWebContents.closeCalls,
		}, {
			activeInstanceId: 'instance-1',
			instanceIds: ['instance-1', 'instance-2'],
			sent: [
				'vscode:onBeforeUnload',
				'vscode:onShutdownPreparationAbandoned',
			],
			closeCalls: [],
		});
	});

	test('reloads a reactivated workspace when preparation rollback send fails',
		async () => {
			const alpha = createWorktree('alpha-reactivated-rollback-failure');
			const bravo = createWorktree('bravo-reactivated-rollback-failure');
			const defaultProfile = createProfile('default', [], true);
			const firstProfile = createProfile('first', [URI.file(alpha)]);
			const secondProfile = createProfile('second');
			const {
				controller,
				ipcMain,
				protocolMainService,
				viewFactory,
				workspaceProfileOverrides,
			} = createController({
				profiles: [defaultProfile, firstProfile, secondProfile],
			});

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			const hostedWebContents = viewFactory.views[0].rawWebContents;
			hostedWebContents.autoBeforeUnloadReply = false;
			hostedWebContents.sendHook = channel => {
				if (channel === 'vscode:onShutdownPreparationAbandoned') {
					throw new Error('rollback send failed');
				}
				return false;
			};

			const closing = controller.closeWorkspace('instance-1');
			await Promise.resolve();
			const beforeUnload = hostedWebContents.sent[0].request as {
				okChannel: string;
			};
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			workspaceProfileOverrides.set(
				URI.file(alpha).toString(),
				secondProfile
			);
			ipcMain.emitReply(beforeUnload.okChannel);
			await closing;
			const configuration = protocolMainService.objectUrls[0]
				.value as INativeWindowConfiguration;

			assert.deepStrictEqual({
				activeInstanceId: controller.getState().activeInstanceId,
				instanceIds: controller.getState().instances.map(
					instance => instance.instanceId
				).toSorted(),
				sent: hostedWebContents.sent.map(item => item.channel),
				state: controller.getState().instances.find(instance =>
					instance.instanceId === 'instance-1'
				)?.state,
				reloadCalls: hostedWebContents.reloadCalls.length,
				profile: configuration.profiles.profile.id,
				closeCalls: hostedWebContents.closeCalls,
			}, {
				activeInstanceId: 'instance-1',
				instanceIds: ['instance-1', 'instance-2'],
				sent: [
					'vscode:onBeforeUnload',
					'vscode:onShutdownPreparationAbandoned',
				],
				state: 'loading',
				reloadCalls: 1,
				profile: 'second',
				closeCalls: [],
			});
		}
	);

	test('reloads when preparation rollback is not acknowledged', async () => {
		const alpha = createWorktree('alpha-rollback-timeout');
		const bravo = createWorktree('bravo-rollback-timeout');
		const { controller, ipcMain, viewFactory } = createController({
			beforeUnloadTimeoutMs: 5,
		});

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const hostedWebContents = viewFactory.views[0].rawWebContents;
		hostedWebContents.autoBeforeUnloadReply = false;
		hostedWebContents.autoPreparationRollbackReply = false;

		const closing = controller.closeWorkspace('instance-1');
		await Promise.resolve();
		const beforeUnload = hostedWebContents.sent[0].request as {
			okChannel: string;
		};
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		ipcMain.emitReply(beforeUnload.okChannel);
		await closing;

		assert.strictEqual(hostedWebContents.reloadCalls.length, 1);
		assert.strictEqual(
			controller.getState().instances.find(instance =>
				instance.instanceId === 'instance-1'
			)?.state,
			'loading'
		);
	});

	for (const invalidReply of [
		{
			name: 'wrong preparation token',
			createReply: (preparationId: string) => ({
				preparationId: `${preparationId}:wrong`,
				disposition: 'applied',
			}),
		},
		{
			name: 'invalid disposition',
			createReply: (preparationId: string) => ({
				preparationId,
				disposition: 'invalid',
			}),
		},
	]) {
		test(`reloads after rollback reply with ${invalidReply.name}`,
			async () => {
				const alpha = createWorktree(
					`alpha-rollback-${invalidReply.name}`
				);
				const bravo = createWorktree(
					`bravo-rollback-${invalidReply.name}`
				);
				const { controller, ipcMain, viewFactory } = createController();

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				await controller.openAdmittedWorkspace(bravo, 'project-bravo');
				controller.notifyHostedWorkspaceReady('instance-2');
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				const hostedWebContents = viewFactory.views[0].rawWebContents;
				hostedWebContents.autoBeforeUnloadReply = false;
				hostedWebContents.autoPreparationRollbackReply = false;
				hostedWebContents.sendHook = (channel, request) => {
					if (channel !==
						'vscode:onShutdownPreparationAbandoned') {
						return false;
					}

					const rollback = request as {
						preparationId: string;
						replyChannel: string;
					};
					setTimeout(() => ipcMain.emitReply(
						rollback.replyChannel,
						invalidReply.createReply(rollback.preparationId)
					), 0);
					return true;
				};

				const closing = controller.closeWorkspace('instance-1');
				await Promise.resolve();
				const beforeUnload = hostedWebContents.sent[0].request as {
					okChannel: string;
				};
				await controller.openAdmittedWorkspace(bravo, 'project-bravo');
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				ipcMain.emitReply(beforeUnload.okChannel);
				await closing;

				assert.strictEqual(hostedWebContents.reloadCalls.length, 1);
				assert.strictEqual(
					controller.getState().instances.find(instance =>
						instance.instanceId === 'instance-1'
					)?.state,
					'loading'
				);
			}
		);
	}

	test('settles rollback when the renderer is destroyed', async () => {
		const alpha = createWorktree('alpha-rollback-destroyed');
		const bravo = createWorktree('bravo-rollback-destroyed');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const hostedWebContents = viewFactory.views[0].rawWebContents;
		hostedWebContents.autoBeforeUnloadReply = false;
		hostedWebContents.autoPreparationRollbackReply = false;
		hostedWebContents.sendHook = channel => {
			if (channel === 'vscode:onShutdownPreparationAbandoned') {
				setTimeout(() => hostedWebContents.close({
					waitForBeforeUnload: false,
				}), 0);
				return true;
			}
			return false;
		};

		const closing = controller.closeWorkspace('instance-1');
		await Promise.resolve();
		const beforeUnload = hostedWebContents.sent[0].request as {
			okChannel: string;
		};
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		ipcMain.emitReply(beforeUnload.okChannel);
		await closing;

		const rollback = hostedWebContents.sent[1].request as {
			replyChannel: string;
		};
		assert.strictEqual(hostedWebContents.closeCalls.length, 1);
		assert.strictEqual(hostedWebContents.reloadCalls.length, 0);
		assert.strictEqual(ipcMain.listenerCount(rollback.replyChannel), 0);
		const recoveredInstance = controller.getState().instances.find(
			instance => instance.instanceId === 'instance-1'
		);
		assert.ok(recoveredInstance);
		assert.deepStrictEqual({
			state: recoveredInstance.state,
			focused: recoveredInstance.focused,
			visible: recoveredInstance.visible,
			processId: recoveredInstance.processId,
			webContentsId: recoveredInstance.webContentsId,
		}, {
			state: 'crashed',
			focused: false,
			visible: false,
			processId: undefined,
			webContentsId: undefined,
		});
	});

	test('a queued unload starts only after the older one rolled back', async () => {
		const alpha = createWorktree('alpha-overlapping-preparation');
		const bravo = createWorktree('bravo-overlapping-preparation');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const hostedWebContents = viewFactory.views[0].rawWebContents;
		hostedWebContents.autoBeforeUnloadReply = false;

		const closing = controller.closeWorkspace('instance-1');
		await Promise.resolve();
		const first = hostedWebContents.sent[0].request as {
			okChannel: string;
			preparationId: string;
		};
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const suspending = controller.suspendWorkspace('instance-1');
		await Promise.resolve();
		assert.strictEqual(hostedWebContents.sent.length, 1);

		hostedWebContents.autoBeforeUnloadReply = true;
		ipcMain.emitReply(first.okChannel);
		const closed = await closing;
		await suspending;

		const preparationIds = hostedWebContents.sent.map(({ request }) =>
			(request as { preparationId: string }).preparationId);
		assert.deepStrictEqual({
			closed,
			channels: hostedWebContents.sent.map(({ channel }) => channel),
			rolledBack: preparationIds[1],
			committed: preparationIds[3] === preparationIds[2],
			distinct: preparationIds[2] !== first.preparationId,
			reloadCalls: hostedWebContents.reloadCalls.length,
			states: controller.getState().instances.map(({ state }) => state)
				.sort(),
		}, {
			closed: false,
			channels: [
				'vscode:onBeforeUnload',
				'vscode:onShutdownPreparationAbandoned',
				'vscode:onBeforeUnload',
				'vscode:onWillUnload',
			],
			rolledBack: first.preparationId,
			committed: true,
			distinct: true,
			reloadCalls: 0,
			states: ['active', 'dormant'],
		});
	});

	test('reloads a workspace reactivated during will-unload', async () => {
		const alpha = createWorktree('alpha-reactivated-after-will');
		const bravo = createWorktree('bravo-reactivated-after-will');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		const willUnload = new DeferredPromise<{ replyChannel: string }>();
		viewFactory.views[0].rawWebContents.sendHook = (channel, request) => {
			if (channel === 'vscode:onBeforeUnload') {
				const { okChannel } = request as { okChannel: string };
				setTimeout(() => ipcMain.emitReply(okChannel), 0);
			}
			if (channel === 'vscode:onWillUnload') {
				willUnload.complete(request as { replyChannel: string });
			}
			return true;
		};

		const closing = controller.closeWorkspace('instance-1');
		const willUnloadRequest = await willUnload.p;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		ipcMain.emitReply(willUnloadRequest.replyChannel);
		await closing;

		assert.deepStrictEqual({
			activeInstanceId: controller.getState().activeInstanceId,
			state: controller.getState().instances.find(instance =>
				instance.instanceId === 'instance-1'
			)?.state,
			sent: viewFactory.views[0].rawWebContents.sent.map(
				item => item.channel
			),
			reloadCalls: viewFactory.views[0].rawWebContents.reloadCalls.length,
			closeCalls: viewFactory.views[0].rawWebContents.closeCalls,
		}, {
			activeInstanceId: 'instance-1',
			state: 'loading',
			sent: ['vscode:onBeforeUnload', 'vscode:onWillUnload'],
			reloadCalls: 1,
			closeCalls: [],
		});
	});

	test('reloads a loading workspace reactivated during will-unload',
		async () => {
			const alpha = createWorktree('alpha-loading-reactivated-after-will');
			const bravo = createWorktree('bravo-loading-reactivated-after-will');
			const { controller, ipcMain, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			const willUnload = new DeferredPromise<{ replyChannel: string }>();
			viewFactory.views[0].rawWebContents.sendHook = (channel, request) => {
				if (channel === 'vscode:onBeforeUnload') {
					const { okChannel } = request as { okChannel: string };
					setTimeout(() => ipcMain.emitReply(okChannel), 0);
				}
				if (channel === 'vscode:onWillUnload') {
					willUnload.complete(request as { replyChannel: string });
				}
				return true;
			};

			const closing = controller.closeWorkspace('instance-1');
			const willUnloadRequest = await willUnload.p;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			ipcMain.emitReply(willUnloadRequest.replyChannel);
			await closing;

			assert.strictEqual(
				viewFactory.views[0].rawWebContents.reloadCalls.length,
				1
			);
		}
	);

	test('overlapping closes destroy a workspace once', async () => {
		const alpha = createWorktree('alpha-overlapping-close');
		const { controller, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');

		const committed = await Promise.all([
			controller.closeWorkspace('instance-1'),
			controller.closeWorkspace('instance-1'),
		]);

		assert.deepStrictEqual(committed, [true, true]);
		assert.deepStrictEqual(
			viewFactory.views[0].rawWebContents.sent.map(item => item.channel),
			['vscode:onBeforeUnload', 'vscode:onWillUnload']
		);
		assert.strictEqual(controller.getState().instances.length, 0);
		assert.strictEqual(
			viewFactory.views[0].rawWebContents.closeCalls.length,
			1
		);
	});

	test('closing an old active workspace preserves newer activation', async () => {
		const alpha = createWorktree('alpha-newer-activation');
		const bravo = createWorktree('bravo-newer-activation');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		viewFactory.views[0].rawWebContents.autoBeforeUnloadReply = false;

		const closing = controller.closeWorkspace('instance-1');
		await Promise.resolve();
		const beforeUnload = viewFactory.views[0].rawWebContents.sent[0]
			.request as { okChannel: string };
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		ipcMain.emitReply(beforeUnload.okChannel);
		await closing;

		assert.deepStrictEqual({
			activeInstanceId: controller.getState().activeInstanceId,
			instances: controller.getState().instances.map(instance => ({
				instanceId: instance.instanceId,
				state: instance.state,
			})),
		}, {
			activeInstanceId: 'instance-2',
			instances: [{ instanceId: 'instance-2', state: 'active' }],
		});
	});

	test('switching workspaces hides inactive BrowserViews and raises active',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { browserViewMainService, controller, viewFactory, window } =
				createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			now = 3000;
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');

			assert.deepStrictEqual(browserViewMainService.visibleCalls.slice(-2), [
				{ id: 2, visible: false },
				{ id: 1, visible: true },
			]);
			assert.strictEqual(browserViewMainService.frontCalls.at(-1), 1);
			assert.deepStrictEqual(
				(window.win as unknown as TestBrowserWindow).contentView.children
					.map(view => view.webContents.id),
				[1]
			);

			now = 4000;
			const bravoInvalidateCallsBefore =
				viewFactory.views[1].rawWebContents.invalidateCalls.length;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');

			assert.deepStrictEqual(browserViewMainService.visibleCalls.slice(-2), [
				{ id: 1, visible: false },
				{ id: 2, visible: true },
			]);
			assert.deepStrictEqual(
				(window.win as unknown as TestBrowserWindow).contentView.children
					.map(view => view.webContents.id),
				[2]
			);
			assert.strictEqual(
				viewFactory.views[1].rawWebContents.invalidateCalls.length,
				bravoInvalidateCallsBefore + 1
			);
		});

	test('opening a new active workspace reconciles stale active views',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { browserViewMainService, controller, viewFactory, window } =
				createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');

			assert.deepStrictEqual(controller.getState().instances.map(instance => ({
				worktreePath: instance.worktreePath,
				state: instance.state,
				visible: instance.visible,
			})), [
				{ worktreePath: bravo, state: 'active', visible: true },
				{ worktreePath: alpha, state: 'loaded', visible: false },
			]);
			assert.deepStrictEqual(
				(browserWindow.contentView.children as IHostedWorkbenchView[])
					.map(view => view.webContents.id),
				[2]
			);
			assert.deepStrictEqual(viewFactory.views[0].visibleCalls.slice(-1), [
				false,
			]);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.slice(-2),
				[
					{ id: 1, visible: false },
					{ id: 2, visible: true },
				]
			);
		});

	test('lays out only the visible workspace and restores latest hidden bounds',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			const alphaView = viewFactory.views[0];
			const bravoView = viewFactory.views[1];
			const alphaBoundsBefore = alphaView.boundsCalls.length;
			const bravoBoundsBefore = bravoView.boundsCalls.length;
			const latestBounds = { x: 320, y: 0, width: 960, height: 720 };

			controller.layout(latestBounds);
			controller.layout(latestBounds);

			assert.deepStrictEqual({
				alphaLayoutCalls: alphaView.boundsCalls.length - alphaBoundsBefore,
				bravoLayoutCalls: bravoView.boundsCalls.length - bravoBoundsBefore,
				bravoBounds: bravoView.boundsCalls.at(-1),
			}, {
				alphaLayoutCalls: 0,
				bravoLayoutCalls: 1,
				bravoBounds: latestBounds,
			});

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');

			assert.deepStrictEqual({
				alphaBounds: alphaView.boundsCalls.at(-1),
				alphaLayoutCalls: alphaView.boundsCalls.length - alphaBoundsBefore,
			}, {
				alphaBounds: latestBounds,
				alphaLayoutCalls: 1,
			});
		}
	);

	test('showing projects sidebar restores cached inset at current window size',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const sidebarBounds = { x: 300, y: 0, width: 900, height: 800 };
			controller.layout(sidebarBounds);

			controller.setProjectsSidebarVisible(false);
			assert.deepStrictEqual(viewFactory.views[0].boundsCalls.at(-1), {
				x: 0,
				y: 0,
				width: 1200,
				height: 800,
			});
			controller.layout({ x: 0, y: 0, width: 1600, height: 900 });

			controller.setProjectsSidebarVisible(true);

			assert.deepStrictEqual(
				viewFactory.views[0].boundsCalls.at(-1),
				{ x: 300, y: 0, width: 1300, height: 900 }
			);
		}
	);

	test('overlay occlusion restores active workspace with repaint',
		async () => {
			const alpha = createWorktree('alpha');
			const {
				browserViewMainService,
				controller,
				viewFactory,
				window,
			} = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });

			const browserWindow = window.win as unknown as TestBrowserWindow;
			const view = viewFactory.views[0];
			const removedBefore = browserWindow.contentView.removed.length;
			const boundsBefore = view.boundsCalls.length;
			const invalidateCallsBefore = view.rawWebContents.invalidateCalls.length;

			await controller.setWorkspaceOverlayOcclusion(true);

			assert.deepStrictEqual(view.visibleCalls.slice(-1), [false]);
			assert.strictEqual(
				browserWindow.contentView.removed.length,
				removedBefore + 1
			);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.at(-1),
				{ id: 1, visible: false }
			);
			assert.strictEqual(
				view.rawWebContents.invalidateCalls.length,
				invalidateCallsBefore
			);

			await controller.setWorkspaceOverlayOcclusion(false);

			assert.deepStrictEqual(view.visibleCalls.slice(-1), [true]);
			assert.deepStrictEqual(view.boundsCalls.slice(boundsBefore), []);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.at(-1),
				{ id: 1, visible: true }
			);
			assert.strictEqual(browserViewMainService.frontCalls.at(-1), 1);
			assert.strictEqual(
				view.rawWebContents.invalidateCalls.length,
				invalidateCallsBefore + 1
			);
		});

	test('occluded workspace serves its pre-occlusion capture as placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;

			const visible = await controller.captureWorkspaceScreenshot();
			await controller.setWorkspaceOverlayOcclusion(true);
			const occluded = await controller.captureWorkspaceScreenshot();
			const occludedRect = await controller.captureWorkspaceScreenshot(
				{ x: 0, y: 0, width: 10, height: 10 }
			);
			const callsWhileOccluded = webContents.captureCalls.length;
			await controller.setWorkspaceOverlayOcclusion(false);
			const restored = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				visible: visible?.toString(),
				occluded: occluded?.toString(),
				occludedRect,
				callsWhileOccluded,
				restored: restored?.toString(),
				totalCalls: webContents.captureCalls.length,
			}, {
				visible: 'test',
				occluded: 'test',
				occludedRect: undefined,
				callsWhileOccluded: 1,
				restored: 'test',
				totalCalls: 2,
			});
		});

	test('explicit occlusion captures a placeholder before hiding',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory, window } = createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const view = viewFactory.views[0];
			const capture = new DeferredPromise<TestCapturedImage>();
			view.rawWebContents.capturePageResult = capture.p;
			const removedBefore = browserWindow.contentView.removed.length;

			const occlusion = controller.setWorkspaceOverlayOcclusion(true);
			await timeout(0);
			const beforeCapture = {
				captureCalls: view.rawWebContents.captureCalls.length,
				removed: browserWindow.contentView.removed.length -
					removedBefore,
			};
			capture.complete(capturedImage('placeholder'));
			await occlusion;
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				beforeCapture,
				removed: browserWindow.contentView.removed.length -
					removedBefore,
				lastVisible: view.visibleCalls.at(-1),
				placeholder: placeholder?.toString(),
				captureCalls: view.rawWebContents.captureCalls.length,
			}, {
				beforeCapture: { captureCalls: 1, removed: 0 },
				removed: 1,
				lastVisible: false,
				placeholder: 'placeholder',
				captureCalls: 1,
			});
		});

	test('overlay occlusion recaptures a placeholder older than one second',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;

			await controller.captureWorkspaceScreenshot();
			now += 500;
			await controller.setWorkspaceOverlayOcclusion(true);
			const recentCalls = webContents.captureCalls.length;
			await controller.setWorkspaceOverlayOcclusion(false);
			await controller.captureWorkspaceScreenshot();
			now += 1500;
			await controller.setWorkspaceOverlayOcclusion(true);

			assert.deepStrictEqual({
				recentCalls,
				staleCalls: webContents.captureCalls.length,
			}, {
				recentCalls: 1,
				staleCalls: 3,
			});
		});

	test('overlay occlusion never serves an expired or empty placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;

			await controller.captureWorkspaceScreenshot();
			now += 1500;
			webContents.capturePageError = new Error('capture failed');
			await controller.setWorkspaceOverlayOcclusion(true);
			const afterFailedRefresh =
				await controller.captureWorkspaceScreenshot();
			await controller.setWorkspaceOverlayOcclusion(false);

			webContents.capturePageError = undefined;
			webContents.capturePageResult = Promise.resolve(
				capturedImage('empty', true)
			);
			await controller.setWorkspaceOverlayOcclusion(true);
			const afterEmptyCapture =
				await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				afterFailedRefresh,
				afterEmptyCapture,
				captureCalls: webContents.captureCalls.length,
			}, {
				afterFailedRefresh: undefined,
				afterEmptyCapture: undefined,
				captureCalls: 3,
			});
		});

	test('overlay occlusion does not reuse a capture at another quality',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const binding = controller.acquireHostedShellBinding(1)!;
			const webContents = viewFactory.views[0].rawWebContents;

			await controller.captureHostedShellSelfScreenshot(
				binding,
				undefined,
				60
			);
			await controller.setWorkspaceOverlayOcclusion(true);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				placeholder: placeholder?.toString(),
				captureCalls: webContents.captureCalls.length,
			}, {
				placeholder: 'test',
				captureCalls: 2,
			});
		});

	test('a late capture at another quality cannot replace the placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const binding = controller.acquireHostedShellBinding(1)!;
			const webContents = viewFactory.views[0].rawWebContents;
			const selfCapture = new DeferredPromise<TestCapturedImage>();
			const placeholderCapture = new DeferredPromise<TestCapturedImage>();
			webContents.capturePageQueue.push(
				selfCapture.p,
				placeholderCapture.p
			);

			const self = controller.captureHostedShellSelfScreenshot(
				binding,
				undefined,
				60
			);
			const occlusion = controller.setWorkspaceOverlayOcclusion(true);
			placeholderCapture.complete(capturedImage('prepared'));
			await timeout(0);
			selfCapture.complete(capturedImage('self'));
			await Promise.all([self, occlusion]);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.strictEqual(placeholder?.toString(), 'prepared');
		});

	test('repeated occlusion keeps the placeholder of the hidden view',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;

			await controller.setWorkspaceOverlayOcclusion(true);
			now += 2000;
			await controller.setWorkspaceOverlayOcclusion(true);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				placeholder: placeholder?.toString(),
				captureCalls: webContents.captureCalls.length,
			}, {
				placeholder: 'test',
				captureCalls: 1,
			});
		});

	test('an earlier-started capture cannot replace a newer placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;
			const older = new DeferredPromise<TestCapturedImage>();
			const newer = new DeferredPromise<TestCapturedImage>();
			webContents.capturePageQueue.push(older.p, newer.p);

			// Both captures start in the same millisecond; start order alone
			// decides which one is newer.
			const shellCapture = controller.captureWorkspaceScreenshot();
			const occlusion = controller.setWorkspaceOverlayOcclusion(true);
			newer.complete(capturedImage('newer'));
			await timeout(0);
			older.complete(capturedImage('older'));
			await Promise.all([shellCapture, occlusion]);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.strictEqual(placeholder?.toString(), 'newer');
		});

	test('a capture of a no longer active workbench cannot become placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const alphaContents = viewFactory.views[0].rawWebContents;
			const bravoContents = viewFactory.views[1].rawWebContents;
			bravoContents.capturePageResult =
				Promise.resolve(capturedImage('bravo'));
			await controller.captureWorkspaceScreenshot();

			// Alpha's capture starts after Bravo's placeholder but completes
			// once Bravo is active again.
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			const alphaCapture = new DeferredPromise<TestCapturedImage>();
			alphaContents.capturePageQueue.push(alphaCapture.p);
			const alphaScreenshot = controller.captureWorkspaceScreenshot();
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			alphaCapture.complete(capturedImage('alpha'));
			await alphaScreenshot;

			await controller.setWorkspaceOverlayOcclusion(true);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				placeholder: placeholder?.toString(),
				bravoCaptures: bravoContents.captureCalls.length,
			}, {
				placeholder: 'bravo',
				bravoCaptures: 1,
			});
		});

	test('a capture pending when occlusion clears cannot restore a placeholder',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;
			const pending = new DeferredPromise<TestCapturedImage>();
			webContents.capturePageQueue.push(pending.p);

			const firstOcclusion = controller.setWorkspaceOverlayOcclusion(true);
			await controller.setWorkspaceOverlayOcclusion(false);
			pending.complete(capturedImage('before-clear'));
			await firstOcclusion;
			await controller.setWorkspaceOverlayOcclusion(true);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				placeholder: placeholder?.toString(),
				captureCalls: webContents.captureCalls.length,
			}, {
				placeholder: 'test',
				captureCalls: 2,
			});
		});

	test('placeholder age counts from when its capture started',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const webContents = viewFactory.views[0].rawWebContents;
			const slow = new DeferredPromise<TestCapturedImage>();
			webContents.capturePageQueue.push(slow.p);

			const shellCapture = controller.captureWorkspaceScreenshot();
			now += 900;
			slow.complete(capturedImage('slow'));
			await shellCapture;
			now += 200;
			await controller.setWorkspaceOverlayOcclusion(true);

			assert.strictEqual(webContents.captureCalls.length, 2);
		});

	test('overlay occlusion hides the workspace after in-flight captures',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory, window } = createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const view = viewFactory.views[0];
			const capture = new DeferredPromise<TestCapturedImage>();
			view.rawWebContents.capturePageResult = capture.p;
			const removedBefore = browserWindow.contentView.removed.length;

			const screenshot = controller.captureWorkspaceScreenshot();
			const occlusion = controller.setWorkspaceOverlayOcclusion(true);
			await timeout(0);
			const hiddenWhileCapturing =
				browserWindow.contentView.removed.length > removedBefore;
			const whilePending = controller.captureWorkspaceScreenshot();

			capture.complete(capturedImage('pending'));
			await occlusion;

			assert.deepStrictEqual({
				hiddenWhileCapturing,
				refusedWhilePending: (await whilePending)?.toString(),
				screenshot: (await screenshot)?.toString(),
				removed: browserWindow.contentView.removed.length -
					removedBefore,
				lastVisible: view.visibleCalls.at(-1),
			}, {
				hiddenWhileCapturing: false,
				refusedWhilePending: undefined,
				screenshot: 'pending',
				removed: 1,
				lastVisible: false,
			});
		});

	test('overlay occlusion abandons a capture that never settles',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, logService, viewFactory, window } =
				createController({ overlayCaptureSettleTimeoutMs: 10 });
			const browserWindow = window.win as unknown as TestBrowserWindow;
			const settleWarnings = () => logService.warnings.filter(warning =>
				warning.includes('did not settle before overlay occlusion')
			).length;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const view = viewFactory.views[0];
			const hung = new DeferredPromise<TestCapturedImage>();
			view.rawWebContents.capturePageResult = hung.p;
			const removedBefore = browserWindow.contentView.removed.length;

			void controller.captureWorkspaceScreenshot();
			await controller.setWorkspaceOverlayOcclusion(true);
			const afterTimeout = {
				removed: browserWindow.contentView.removed.length -
					removedBefore,
				lastVisible: view.visibleCalls.at(-1),
				warnings: settleWarnings(),
			};

			view.rawWebContents.capturePageResult = undefined;
			await controller.setWorkspaceOverlayOcclusion(false);
			await controller.setWorkspaceOverlayOcclusion(true);
			hung.complete(capturedImage('late'));
			await timeout(0);
			const placeholder = await controller.captureWorkspaceScreenshot();

			assert.deepStrictEqual({
				afterTimeout,
				laterWarnings: settleWarnings(),
				placeholder: placeholder?.toString(),
			}, {
				afterTimeout: { removed: 1, lastVisible: false, warnings: 1 },
				laterWarnings: 1,
				placeholder: 'test',
			});
		});

	test('a hung placeholder capture returns within the settle bound',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, logService, viewFactory, window } =
				createController({ overlayCaptureSettleTimeoutMs: 10 });
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const view = viewFactory.views[0];
			view.rawWebContents.capturePageResult =
				new DeferredPromise<TestCapturedImage>().p;
			const removedBefore = browserWindow.contentView.removed.length;

			// The sentinel only wins when the bound is missing, turning that
			// regression into an assertion failure instead of a test timeout.
			let sentinel: ReturnType<typeof setTimeout> | undefined;
			const screenshot = await Promise.race([
				controller.captureWorkspaceScreenshot(),
				new Promise<'still pending'>(resolve => {
					sentinel = setTimeout(() => resolve('still pending'), 1000);
				}),
			]);
			clearTimeout(sentinel);
			await controller.setWorkspaceOverlayOcclusion(true);

			assert.deepStrictEqual({
				screenshot,
				timedOut: logService.warnings.some(warning =>
					warning.includes('capture timed out')
				),
				// The timed-out capture stays pending, so occlusion still
				// waits for it before hiding the view.
				waitedForCapture: logService.warnings.some(warning =>
					warning.includes('did not settle before overlay occlusion')
				),
				removed: browserWindow.contentView.removed.length -
					removedBefore,
			}, {
				screenshot: undefined,
				timedOut: true,
				waitedForCapture: true,
				removed: 1,
			});
		});

	test('overlay clear cancels an occlusion still waiting on a capture',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory, window } = createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.layout({ x: 280, y: 0, width: 1000, height: 800 });
			const view = viewFactory.views[0];
			const capture = new DeferredPromise<TestCapturedImage>();
			view.rawWebContents.capturePageResult = capture.p;
			const removedBefore = browserWindow.contentView.removed.length;

			const screenshot = controller.captureWorkspaceScreenshot();
			const occlusion = controller.setWorkspaceOverlayOcclusion(true);
			await controller.setWorkspaceOverlayOcclusion(false);
			capture.complete(capturedImage('pending'));
			await Promise.all([screenshot, occlusion]);

			assert.deepStrictEqual({
				removed: browserWindow.contentView.removed.length -
					removedBefore,
				lastVisible: view.visibleCalls.at(-1),
				attached: browserWindow.contentView.children.includes(
					view as unknown as IHostedWorkbenchView
				),
			}, {
				removed: 0,
				lastVisible: true,
				attached: true,
			});
		});

	test('closing active workspace under overlay keeps MRU hidden until clear',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { browserViewMainService, controller, viewFactory, window } =
				createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			now = 3000;
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');

			await controller.setWorkspaceOverlayOcclusion(true);
			await controller.closeWorkspace('instance-1');

			assert.deepStrictEqual(controller.getState().instances.map(instance => ({
				worktreePath: instance.worktreePath,
				state: instance.state,
				visible: instance.visible,
			})), [
				{ worktreePath: bravo, state: 'active', visible: true },
			]);
			assert.deepStrictEqual(browserWindow.contentView.children, []);
			assert.deepStrictEqual(viewFactory.views[1].visibleCalls.slice(-1), [
				false,
			]);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.at(-1),
				{ id: 2, visible: false }
			);

			await controller.setWorkspaceOverlayOcclusion(false);

			assert.deepStrictEqual(
				(browserWindow.contentView.children as IHostedWorkbenchView[])
					.map(view => view.webContents.id),
				[2]
			);
			assert.deepStrictEqual(viewFactory.views[1].visibleCalls.slice(-1), [
				true,
			]);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.at(-1),
				{ id: 2, visible: true }
			);
		});

	test('repeated overlay occlusion reconciles promoted active workspace',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { browserViewMainService, controller, viewFactory, window } =
				createController();
			const browserWindow = window.win as unknown as TestBrowserWindow;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			now = 3000;
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');

			await controller.setWorkspaceOverlayOcclusion(true);
			await controller.closeWorkspace('instance-1');
			await controller.setWorkspaceOverlayOcclusion(true);

			assert.deepStrictEqual(browserWindow.contentView.children, []);
			assert.deepStrictEqual(viewFactory.views[1].visibleCalls.slice(-1), [
				false,
			]);
			assert.deepStrictEqual(
				browserViewMainService.visibleCalls.at(-1),
				{ id: 2, visible: false }
			);
		});

	test('closing inactive workspace cleans up its BrowserViews and trust',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const {
				browserViewMainService,
				controller,
				untrustedProcessIds,
				untrustedWebContentsIds,
				viewFactory,
			} = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			await controller.closeWorkspace('instance-1');

			assert.deepStrictEqual(
				browserViewMainService.destroyedHostedWebContentsIds,
				[1]
			);
			assert.deepStrictEqual(untrustedWebContentsIds, [1]);
			assert.deepStrictEqual(untrustedProcessIds, [1001]);
			assert.deepStrictEqual(viewFactory.views[0].visibleCalls.slice(-1), [
				false,
			]);
			assert.deepStrictEqual(controller.getState().instances.map(instance => ({
				worktreePath: instance.worktreePath,
				state: instance.state,
				visible: instance.visible,
			})), [
				{ worktreePath: bravo, state: 'active', visible: true },
			]);
		});

	test('closing last workspace restores hidden projects sidebar', async () => {
		const alpha = createWorktree('alpha');
		const { controller } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		controller.setProjectsSidebarVisible(false);

		assert.strictEqual(controller.getState().projectsSidebarVisible, false);

		await controller.closeWorkspace();

		assert.strictEqual(controller.getState().projectsSidebarVisible, true);
		assert.strictEqual(controller.getState().instances.length, 0);
	});

	test('a hosted veto keeps the window usable until a later shutdown', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const { controller, ipcMain, viewFactory } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		const alphaContents = viewFactory.views[0].rawWebContents;
		alphaContents.sendHook = (channel, request) => {
			if (channel !== 'vscode:onBeforeUnload') {
				return false;
			}
			const { cancelChannel } = request as { cancelChannel: string };
			setTimeout(() => ipcMain.emitReply(cancelChannel), 0);
			return true;
		};

		const closed = await controller.closeWorkspace();
		const vetoed = await controller.unloadAllWorkspaces(UnloadReason.QUIT);
		const stateAfterVeto = controller.getState().instances[0].state;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		alphaContents.sendHook = undefined;
		const retryVetoed = await controller.unloadAllWorkspaces(
			UnloadReason.QUIT
		);

		assert.deepStrictEqual({
			closed,
			vetoed,
			stateAfterVeto,
			views: viewFactory.views.length,
			retryVetoed,
			channels: alphaContents.sent.map(item => item.channel),
			states: controller.getState().instances.map(({ state }) => state),
		}, {
			closed: false,
			vetoed: true,
			stateAfterVeto: 'active',
			views: 2,
			retryVetoed: false,
			channels: [
				'vscode:onBeforeUnload',
				'vscode:onBeforeUnload',
				'vscode:onBeforeUnload',
				'vscode:onWillUnload',
			],
			states: ['unloaded', 'unloaded'],
		});
	});

	test('shutdown tells hosted workspaces whether the application restarts',
		async () => {
			for (const [reason, restartingAtShutdown, expected, suffix] of [
				[UnloadReason.QUIT, true, true, 'restart-quit'],
				[UnloadReason.QUIT, false, false, 'plain-quit'],
				[UnloadReason.QUIT, undefined, false, 'default-quit'],
				[UnloadReason.CLOSE, true, false, 'restart-close'],
			] as const) {
				const alpha = createWorktree(suffix);
				// A restart only begins when the application quits, long after
				// the controller and its workspaces exist.
				let restarting = false;
				const { controller, viewFactory } = createController({
					willRestart: restartingAtShutdown === undefined
						? undefined
						: () => restarting,
				});

				await controller.openAdmittedWorkspace(alpha, `project-${suffix}`);
				controller.notifyHostedWorkspaceReady('instance-1');
				restarting = restartingAtShutdown ?? true;
				await controller.unloadAllWorkspaces(reason);

				assert.deepStrictEqual(
					viewFactory.views[0].rawWebContents.sent
						.filter(({ channel }) =>
							channel === 'vscode:onBeforeUnload'
						)
						.map(({ request }) => {
							const payload = request as {
								reason: UnloadReason;
								willRestart: boolean;
							};
							return [payload.reason, payload.willRestart];
						}),
					[[reason, expected]],
					suffix
				);
			}
		}
	);

	test('shutdown times out a silent will-unload and destroys the view',
		async () => {
			const alpha = createWorktree('alpha');
			const {
				browserViewMainService,
				controller,
				logService,
				viewFactory,
			} = createController({ willUnloadTimeoutMs: 5 });

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			viewFactory.views[0].rawWebContents.sendHook = channel =>
				channel === 'vscode:onWillUnload';

			const vetoed = await controller.unloadAllWorkspaces(
				UnloadReason.QUIT
			);

			assert.deepStrictEqual({
				vetoed,
				channels: viewFactory.views[0].rawWebContents.sent.map(item =>
					item.channel),
				warnings: logService.warnings,
				destroyed: browserViewMainService.destroyedHostedWebContentsIds,
				state: controller.getState().instances[0].state,
			}, {
				vetoed: false,
				channels: ['vscode:onBeforeUnload', 'vscode:onWillUnload'],
				warnings: [
					'[HucodeShellMainService] Timed out waiting for hosted ' +
					`workspace will-unload reply for ${alpha}.`,
				],
				destroyed: [1],
				state: 'unloaded',
			});
		}
	);

	test('shutdown logs failed native cleanup and a retry finishes it',
		async () => {
			const paths = [
				createWorktree('alpha'),
				createWorktree('bravo'),
				createWorktree('charlie'),
			];
			const {
				browserViewMainService,
				controller,
				ipcMain,
				protocolMainService,
				viewFactory,
				window,
			} = createController();
			const phasesByWebContentsId = new Map<number, string[]>();
			for (const [index, path] of paths.entries()) {
				await controller.openAdmittedWorkspace(path, `project-${index + 1}`);
				controller.notifyHostedWorkspaceReady(`instance-${index + 1}`);
				const view = viewFactory.views[index].rawWebContents;
				const phases: string[] = [];
				phasesByWebContentsId.set(view.id, phases);
				view.sendHook = (channel, request) => {
					if (channel === 'vscode:onBeforeUnload') {
						phases.push('prepare');
						const { okChannel } = request as { okChannel: string };
						ipcMain.emitReply(okChannel);
						return true;
					}
					if (channel === 'vscode:onWillUnload') {
						phases.push('commit');
						const { replyChannel } = request as {
							replyChannel: string;
						};
						ipcMain.emitReply(replyChannel);
						return true;
					}
					return false;
				};
			}

			const firstFailure = new Error('alpha native teardown failed');
			const laterFailure = new Error('bravo config disposal failed');
			browserViewMainService.failNextDestroyHostedWebContents(
				1,
				firstFailure
			);
			protocolMainService.objectUrls[1].failNextDispose(laterFailure);
			const firstShutdown = controller.unloadAllWorkspaces(
				UnloadReason.QUIT
			);
			assert.strictEqual(
				controller.unloadAllWorkspaces(UnloadReason.QUIT),
				firstShutdown
			);
			// The workbenches already shut down, so the window still closes.
			assert.strictEqual(await firstShutdown, false);
			const restoreEntries = structuredClone(
				window.config?.omniResidentWorkspaces
			);
			assert.strictEqual(restoreEntries?.length, 3);

			assert.deepStrictEqual(
				[...phasesByWebContentsId.values()],
				[
					['prepare', 'commit'],
					['prepare', 'commit'],
					['prepare', 'commit'],
				]
			);
			assert.deepStrictEqual(
				browserViewMainService.destroyHostedWebContentsAttempts,
				[1, 2, 3]
			);
			assert.deepStrictEqual(
				browserViewMainService.destroyedHostedWebContentsIds,
				[2, 3]
			);
			assert.deepStrictEqual(
				protocolMainService.objectUrls.map(objectUrl => ({
					disposeCalls: objectUrl.disposeCalls,
					disposed: objectUrl.disposed,
				})),
				[
					{ disposeCalls: 0, disposed: false },
					{ disposeCalls: 1, disposed: false },
					{ disposeCalls: 1, disposed: true },
				]
			);
			assert.strictEqual(
				viewFactory.views[0].rawWebContents.isDestroyed(),
				false
			);
			assert.strictEqual(
				viewFactory.views[1].rawWebContents.isDestroyed(),
				true
			);

			const retry = controller.unloadAllWorkspaces(UnloadReason.QUIT);
			assert.notStrictEqual(retry, firstShutdown);
			assert.strictEqual(
				controller.unloadAllWorkspaces(UnloadReason.QUIT),
				retry
			);
			await retry;
			assert.deepStrictEqual(
				browserViewMainService.destroyHostedWebContentsAttempts,
				[1, 2, 3, 1]
			);
			assert.deepStrictEqual(
				browserViewMainService.destroyedHostedWebContentsIds,
				[2, 3, 1]
			);
			assert.deepStrictEqual(
				protocolMainService.objectUrls.map(objectUrl => ({
					disposeCalls: objectUrl.disposeCalls,
					disposed: objectUrl.disposed,
				})),
				[
					{ disposeCalls: 1, disposed: true },
					{ disposeCalls: 2, disposed: true },
					{ disposeCalls: 1, disposed: true },
				]
			);
			assert.deepStrictEqual(
				[...phasesByWebContentsId.values()],
				[
					['prepare', 'commit'],
					['prepare', 'commit'],
					['prepare', 'commit'],
				]
			);

			await controller.unloadAllWorkspaces(UnloadReason.QUIT);
			assert.deepStrictEqual(
				window.config?.omniResidentWorkspaces,
				restoreEntries
			);
			assert.deepStrictEqual(
				browserViewMainService.destroyHostedWebContentsAttempts,
				[1, 2, 3, 1]
			);
		}
	);

	test('a failed handshake registration rolls the shutdown back',
		async () => {
			const paths = [
				createWorktree('alpha'),
				createWorktree('bravo'),
				createWorktree('charlie'),
			];
			const {
				browserViewMainService,
				controller,
				ipcMain,
				viewFactory,
			} = createController();
			for (const [index, path] of paths.entries()) {
				await controller.openAdmittedWorkspace(path, `project-${index + 1}`);
				controller.notifyHostedWorkspaceReady(`instance-${index + 1}`);
			}

			const failure = new Error('reply registration failed');
			ipcMain.failNextRegistration(failure);
			const shutdown = controller.unloadAllWorkspaces(
				UnloadReason.QUIT
			);
			await assert.rejects(shutdown, error => {
				assert.strictEqual(error, failure);
				return true;
			});

			assert.deepStrictEqual(
				viewFactory.views.map(view =>
					view.rawWebContents.sent.map(item => item.channel)),
				[[], [], []]
			);
			assert.deepStrictEqual(
				browserViewMainService.destroyHostedWebContentsAttempts,
				[]
			);
			assert.deepStrictEqual(
				controller.getState().instances.map(({ state }) => state),
				['active', 'loaded', 'loaded']
			);

			const retry = controller.unloadAllWorkspaces(UnloadReason.QUIT);
			assert.notStrictEqual(retry, shutdown);
			await retry;
			assert.deepStrictEqual(
				browserViewMainService.destroyHostedWebContentsAttempts,
				[1, 2, 3]
			);
		}
	);

	test('shutdown prevents a late public workspace open', async () => {
		const alpha = createWorktree('alpha');
		const late = createWorktree('late');
		const {
			controller,
			ipcMain,
			stateChanges,
			viewFactory,
		} = createController();
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		let releasePreparation: (() => void) | undefined;
		viewFactory.views[0].rawWebContents.sendHook = (channel, request) => {
			if (channel !== 'vscode:onBeforeUnload') {
				return false;
			}
			const { okChannel } = request as { okChannel: string };
			releasePreparation = () => ipcMain.emitReply(okChannel);
			return true;
		};

		const shutdown = controller.unloadAllWorkspaces(UnloadReason.QUIT);
		for (let attempt = 0;
			attempt < 20 && !releasePreparation;
			attempt++
		) {
			await Promise.resolve();
		}
		assert.ok(releasePreparation);
		const stateBeforeLateOpen = structuredClone(controller.getState());
		const stateChangeCountBeforeLateOpen = stateChanges.length;
		const viewCountBeforeLateOpen = viewFactory.views.length;

		await controller.openAdmittedWorkspace(late, 'project-late');

		assert.deepStrictEqual(controller.getState(), stateBeforeLateOpen);
		assert.strictEqual(
			stateChanges.length,
			stateChangeCountBeforeLateOpen
		);
		assert.strictEqual(viewFactory.views.length, viewCountBeforeLateOpen);

		releasePreparation();
		await shutdown;
		assert.strictEqual(
			controller.getState().instances.some(instance =>
				instance.worktreePath === late
			),
			false
		);
	});

	test('load shutdown allows later workspace opens', async () => {
		const alpha = createWorktree('load-alpha');
		const bravo = createWorktree('load-bravo');
		const charlie = createWorktree('load-charlie');
		const {
			browserViewMainService,
			controller,
			viewFactory,
		} = createController();
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');

		const firstShutdown = controller.unloadAllWorkspaces(UnloadReason.LOAD);
		assert.strictEqual(
			controller.unloadAllWorkspaces(UnloadReason.LOAD),
			firstShutdown
		);
		await firstShutdown;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');

		assert.strictEqual(viewFactory.views.length, 2);
		assert.strictEqual(
			controller.getState().instances.find(instance =>
				instance.worktreePath === bravo
			)?.state,
			'active'
		);

		const secondShutdown = controller.unloadAllWorkspaces(UnloadReason.LOAD);
		assert.notStrictEqual(secondShutdown, firstShutdown);
		assert.strictEqual(
			controller.unloadAllWorkspaces(UnloadReason.LOAD),
			secondShutdown
		);
		await secondShutdown;
		assert.deepStrictEqual(
			browserViewMainService.destroyedHostedWebContentsIds,
			[1, 2]
		);
		assert.strictEqual(
			viewFactory.views[1].rawWebContents.isDestroyed(),
			true
		);
		assert.strictEqual(
			controller.getState().instances.find(instance =>
				instance.worktreePath === bravo
			)?.state,
			'unloaded'
		);

		await controller.openAdmittedWorkspace(charlie, 'project-charlie');
		controller.notifyHostedWorkspaceReady('instance-3');
		assert.strictEqual(viewFactory.views.length, 3);
		assert.strictEqual(
			controller.getState().instances.find(instance =>
				instance.worktreePath === charlie
			)?.state,
			'active'
		);
	});

	test('close and quit shutdown keep later workspace opens blocked',
		async () => {
			for (const [reason, suffix] of [
				[UnloadReason.CLOSE, 'close'],
				[UnloadReason.QUIT, 'quit'],
			] as const) {
				const alpha = createWorktree(`${suffix}-alpha`);
				const blocked = createWorktree(`${suffix}-blocked`);
				const { controller, viewFactory } = createController();
				await controller.openAdmittedWorkspace(alpha, `project-${suffix}`);
				controller.notifyHostedWorkspaceReady('instance-1');
				await controller.unloadAllWorkspaces(reason);
				const frozenState = structuredClone(controller.getState());
				const frozenViewCount = viewFactory.views.length;

				await controller.openAdmittedWorkspace(blocked, 'project-blocked');
				await controller.ensureRestored();

				assert.deepStrictEqual(controller.getState(), frozenState);
				assert.strictEqual(viewFactory.views.length, frozenViewCount);
			}
		}
	);

	test('an overlapping window shutdown joins the one that is running',
		async () => {
			const alpha = createWorktree('overlapping-shutdown');
			const { controller, ipcMain, viewFactory } = createController();
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const webContents = viewFactory.views[0].rawWebContents;
			const preparing = new DeferredPromise<{ okChannel: string }>();
			webContents.sendHook = (channel, request) => {
				if (channel !== 'vscode:onBeforeUnload') {
					return false;
				}
				void preparing.complete(request as { okChannel: string });
				return true;
			};

			const closing = controller.unloadAllWorkspaces(UnloadReason.CLOSE);
			const { okChannel } = await preparing.p;
			assert.strictEqual(
				controller.unloadAllWorkspaces(UnloadReason.LOAD),
				closing
			);
			ipcMain.emitReply(okChannel);

			assert.deepStrictEqual({
				vetoed: await closing,
				reasons: webContents.sent.map(({ request }) =>
					(request as { reason: UnloadReason }).reason),
			}, {
				vetoed: false,
				reasons: [UnloadReason.CLOSE, UnloadReason.CLOSE],
			});
		}
	);

	test('shutdown prevents a held restore from resuming attachment', async () => {
		const alpha = createWorktree('restore-alpha');
		const bravo = createWorktree('restore-bravo');
		const heldLoad = new DeferredPromise<void>();
		const { controller, viewFactory } = createController({
			activeWorktreePath: alpha,
			loadUrlPromises: [heldLoad.p],
			restoreEntries: [{
				projectId: 'project-alpha',
				worktreePath: alpha,
				state: 'active',
			}, {
				projectId: 'project-bravo',
				worktreePath: bravo,
				state: 'loaded',
			}],
			restorePolicy: 'all',
		});

		const restore = controller.ensureRestored();
		for (let attempt = 0;
			attempt < 20 && viewFactory.views.length < 1;
			attempt++
		) {
			await Promise.resolve();
		}
		assert.strictEqual(viewFactory.views.length, 1);
		await controller.unloadAllWorkspaces(UnloadReason.QUIT);
		const stateAfterShutdown = structuredClone(controller.getState());

		heldLoad.complete();
		await restore;

		assert.strictEqual(viewFactory.views.length, 1);
		assert.deepStrictEqual(controller.getState(), stateAfterShutdown);
		assert.strictEqual(
			controller.getState().instances.some(instance =>
				instance.state !== 'unloaded'
			),
			false
		);
	});

	test('held load rejection preserves frozen shutdown state', async () => {
		const alpha = createWorktree('reject-alpha');
		const heldLoad = new DeferredPromise<void>();
		const loadError = new Error('held load failed');
		const {
			controller,
			stateChanges,
			viewFactory,
		} = createController({
			loadUrlErrors: [loadError],
			loadUrlPromises: [heldLoad.p],
		});

		const open = controller.openAdmittedWorkspace(alpha, 'project-alpha');
		for (let attempt = 0;
			attempt < 20 && viewFactory.views.length < 1;
			attempt++
		) {
			await Promise.resolve();
		}
		assert.strictEqual(viewFactory.views.length, 1);
		await controller.unloadAllWorkspaces(UnloadReason.QUIT);
		const frozenState = structuredClone(controller.getState());
		const frozenActiveInstanceId = controller.getState().activeInstanceId;
		const frozenStateChangeCount = stateChanges.length;
		const rejectedOpen = assert.rejects(open, error => {
			assert.strictEqual(error, loadError);
			return true;
		});

		heldLoad.complete();
		await rejectedOpen;

		assert.deepStrictEqual(controller.getState(), frozenState);
		assert.strictEqual(
			controller.getState().activeInstanceId,
			frozenActiveInstanceId
		);
		assert.strictEqual(stateChanges.length, frozenStateChangeCount);
	});

	test('held attach settlement after reload preserves frozen state',
		async () => {
			for (const outcome of ['fulfilled', 'rejected'] as const) {
				const alpha = createWorktree(`reload-held-${outcome}`);
				const heldLoad = new DeferredPromise<void>();
				const loadError = new Error(`${outcome} held load failed`);
				const {
					controller,
					stateChanges,
					viewFactory,
				} = createController({
					loadUrlErrors: outcome === 'rejected' ? [loadError] : [],
					loadUrlPromises: [heldLoad.p],
				});

				const open = controller.openAdmittedWorkspace(
					alpha,
					`project-${outcome}`
				);
				for (let attempt = 0;
					attempt < 20 && viewFactory.views.length < 1;
					attempt++
				) {
					await Promise.resolve();
				}
				assert.strictEqual(viewFactory.views.length, 1);
				await controller.unloadAllWorkspaces(UnloadReason.RELOAD);
				const frozenState = structuredClone(controller.getState());
				const frozenActiveInstanceId =
					controller.getState().activeInstanceId;
				const frozenStateChangeCount = stateChanges.length;
				const frozenViewCount = viewFactory.views.length;
				const settlement = outcome === 'rejected'
					? assert.rejects(open, error => {
						assert.strictEqual(error, loadError);
						return true;
					})
					: open;

				heldLoad.complete();
				await settlement;

				assert.deepStrictEqual(controller.getState(), frozenState);
				assert.strictEqual(
					controller.getState().activeInstanceId,
					frozenActiveInstanceId
				);
				assert.strictEqual(
					stateChanges.length,
					frozenStateChangeCount
				);
				assert.strictEqual(viewFactory.views.length, frozenViewCount);
			}
		}
	);

	test('shutdown preserves the resident workspace restore snapshot', async () => {
		const alpha = createWorktree('alpha');
		const scratch = createWorktree('scratch');
		const { controller, viewFactory, window } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
		controller.notifyHostedWorkspaceReady('instance-2');
		viewFactory.views[1].blurWhenHidden = true;
		viewFactory.views[1].rawWebContents.focus();

		const restoreSnapshot = structuredClone(
			window.config?.omniResidentWorkspaces
		);
		assert.strictEqual(restoreSnapshot?.[0].state, 'loaded');

		await controller.unloadAllWorkspaces(UnloadReason.QUIT);

		assert.deepStrictEqual(
			window.config?.omniResidentWorkspaces,
			restoreSnapshot
		);
		assert.strictEqual(window.config?.omniActiveWorktreePath, scratch);
	});

	test('render process gone marks workspace crashed and clears trust', async () => {
		const alpha = createWorktree('alpha');
		const {
			browserViewMainService,
			controller,
			trustedProcessIds,
			trustedWebContentsIds,
			untrustedProcessIds,
			untrustedWebContentsIds,
			viewFactory,
		} = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		controller.setProjectsSidebarVisible(false);

		assert.strictEqual(controller.getState().projectsSidebarVisible, false);

		viewFactory.views[0].rawWebContents.emit('render-process-gone');

		assert.strictEqual(controller.getState().projectsSidebarVisible, true);
		assert.deepStrictEqual(
			browserViewMainService.destroyedHostedWebContentsIds,
			[1]
		);
		assert.deepStrictEqual(trustedWebContentsIds, [1]);
		assert.deepStrictEqual(trustedProcessIds, [1001]);
		assert.deepStrictEqual(untrustedWebContentsIds, [1]);
		assert.deepStrictEqual(untrustedProcessIds, [1001]);
		assert.deepStrictEqual(controller.getState().instances.map(instance => ({
			worktreePath: instance.worktreePath,
			state: instance.state,
			visible: instance.visible,
			focused: instance.focused,
		})), [
			{
				worktreePath: alpha,
				state: 'crashed',
				visible: false,
				focused: false,
			},
		]);
	});

	test('trust tracks hosted renderer process changes until close', async () => {
		const alpha = createWorktree('alpha');
		const {
			controller,
			trustedProcessIds,
			trustedWebContentsIds,
			untrustedProcessIds,
			untrustedWebContentsIds,
			viewFactory,
		} = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		viewFactory.views[0].rawWebContents.setProcessId(2001);
		viewFactory.views[0].rawWebContents.startNavigation(false, true);
		viewFactory.views[0].rawWebContents.emit('did-start-loading');

		await controller.closeWorkspace();

		assert.deepStrictEqual(trustedWebContentsIds, [1]);
		assert.deepStrictEqual(trustedProcessIds, [1001, 2001]);
		assert.deepStrictEqual(untrustedWebContentsIds, [1]);
		assert.deepStrictEqual(untrustedProcessIds, [1001, 2001]);
	});

	test('window restore state tracks active workspace and MRU ordering',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { controller, window } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			now = 3000;
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');

			assert.strictEqual(window.config?.omniActiveWorktreePath, alpha);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, [
				{
					projectId: 'project-alpha',
					worktreePath: alpha,
					lastActiveAt: 3000,
					state: 'active',
				},
				{
					projectId: 'project-bravo',
					worktreePath: bravo,
					lastActiveAt: 2000,
					state: 'loaded',
				},
			]);
		});

	test('window restore entries omit crashed and unloaded workspaces',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const charlie = createWorktree('charlie');
			const { controller, viewFactory, window } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			now = 2000;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			now = 3000;
			await controller.openAdmittedWorkspace(charlie, 'project-charlie');
			controller.notifyHostedWorkspaceReady('instance-3');

			viewFactory.views[1].rawWebContents.emit('render-process-gone');
			await controller.closeWorkspace('instance-3');

			assert.strictEqual(window.config?.omniActiveWorktreePath, alpha);
			assert.deepStrictEqual(window.config?.omniResidentWorkspaces, [
				{
					projectId: 'project-alpha',
					worktreePath: alpha,
					lastActiveAt: 3000,
					state: 'active',
				},
			]);
		});

	test('runActionInShell canonicalizes allowed legacy requests', () => {
		const { controller, logService, window } = createController();
		const shellWebContents = window.win!.webContents as unknown as
			TestWebContents;

		const allowedCommands = [
			TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
			ADD_PROJECT_COMMAND_ID,
			REFRESH_PROJECTS_COMMAND_ID,
			COLLAPSE_ALL_PROJECTS_COMMAND_ID,
			GO_BACK_WORKTREE_COMMAND_ID,
			GO_FORWARD_WORKTREE_COMMAND_ID,
		];
		for (const id of allowedCommands) {
			assert.strictEqual(controller.runActionInShell({
				id,
				from: 'keybinding',
				args: [{ callerControlled: true }],
			}), true);
		}

		assert.deepStrictEqual(shellWebContents.sent, allowedCommands.map(id => ({
			channel: 'vscode:runAction',
			request: {
				id,
				from: 'menu',
				hucodeForwardedFromOmniShell: true,
			},
		})));

		const rejectedCommands = [
			'hucode.projectSwitcher.dismissWorkbench',
			`${ADD_PROJECT_COMMAND_ID}.lookalike`,
			FOCUS_PROJECT_PANE_COMMAND_ID,
		];
		for (const id of rejectedCommands) {
			assert.strictEqual(controller.runActionInShell({
				id,
				from: 'menu',
				args: [{ arbitrary: 'value' }],
			}), false);
		}
		assert.strictEqual(shellWebContents.sent.length, allowedCommands.length);
		assert.strictEqual(logService.warnings.length, 3);
		for (const id of rejectedCommands) {
			assert.ok(logService.warnings.some(warning => warning.includes(id)));
		}
		assert.ok(logService.warnings.every(warning =>
			warning.includes('Rejected hosted shell action') &&
			!warning.includes('arbitrary')
		));
	});

	test('runActionInWorkspace restores and forwards to active workspace', async () => {
		const alpha = createWorktree('alpha');
		const { browserViewMainService, controller, viewFactory } =
			createController({
				activeWorktreePath: alpha,
				restoreEntries: [{
					projectId: 'project-alpha',
					worktreePath: alpha,
					lastActiveAt: 100,
					state: 'active',
				}],
			});

		const sent = await controller.runActionInWorkspace({
			id: 'workbench.action.files.save',
			from: 'keybinding',
			args: [{ source: 'test' }],
		});

		const workspaceWebContents = viewFactory.views[0].rawWebContents;
		const frontCalls = browserViewMainService.frontCalls;
		assert.strictEqual(sent, true);
		assert.strictEqual(workspaceWebContents.isFocused(), true);
		assert.strictEqual(frontCalls[frontCalls.length - 1], 1);
		assert.deepStrictEqual(workspaceWebContents.sent, [{
			channel: 'vscode:runAction',
			request: {
				id: 'workbench.action.files.save',
				from: 'keybinding',
				args: [{ source: 'test' }],
				hucodeForwardedFromOmniShell: true,
			},
		}]);
	});

	test('runKeybindingInWorkspace forwards when shell has focus', async () => {
		const alpha = createWorktree('alpha');
		const { controller, viewFactory, window } = createController();

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		const shellWebContents = window.win!.webContents as unknown as
			TestWebContents;
		shellWebContents.focus();

		const sent = await controller.runKeybindingInWorkspace({
			userSettingsLabel: 'ctrl+s',
		});

		const workspaceWebContents = viewFactory.views[0].rawWebContents;
		assert.strictEqual(sent, true);
		assert.strictEqual(workspaceWebContents.isFocused(), true);
		assert.deepStrictEqual(workspaceWebContents.sent, [{
			channel: 'vscode:runKeybinding',
			request: {
				userSettingsLabel: 'ctrl+s',
				hucodeForwardedFromOmniShell: true,
			},
		}]);
	});

	test('runKeybindingInWorkspace skips forwarding when workspace has focus',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			viewFactory.views[0].rawWebContents.focus();

			const sent = await controller.runKeybindingInWorkspace({
				userSettingsLabel: 'ctrl+s',
			});

			assert.strictEqual(sent, true);
			assert.deepStrictEqual(viewFactory.views[0].rawWebContents.sent, []);
		});

	test('triggerPasteInWorkspace focuses and pastes into active workspace',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');

			const pasted = controller.triggerPasteInWorkspace();

			const workspaceWebContents = viewFactory.views[0].rawWebContents;
			assert.strictEqual(pasted, true);
			assert.strictEqual(workspaceWebContents.isFocused(), true);
			assert.strictEqual(workspaceWebContents.pasteCalls.length, 1);
		});

	test('workspace paste key event is rerouted through native paste', async () => {
		const alpha = createWorktree('alpha');
		const { controller, viewFactory } = createController();
		let prevented = false;

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		viewFactory.views[0].rawWebContents.emit('before-input-event', {
			preventDefault() {
				prevented = true;
			},
		}, {
			type: 'keyDown',
			meta: true,
			control: false,
			alt: false,
			shift: false,
			key: 'v',
		});

		assert.strictEqual(prevented, true);
		assert.strictEqual(
			viewFactory.views[0].rawWebContents.pasteCalls.length,
			1
		);
	});

	test('reports owner window focus to hosted workbenches', async () => {
		const { controller, window } = createController();
		await controller.openAdmittedWorkspace(
			createWorktree('alpha'),
			'project-alpha'
		);
		const binding = controller.acquireHostedShellBinding(1)!;
		const isFocused = () =>
			controller.getHostedShellAuthorityState(binding).ownerWindowFocused;
		const reported = [isFocused()];
		disposables.add(controller.onDidChangeOwnerWindowFocus(
			() => reported.push(isFocused())
		));

		// Focus moving between the shell and a workbench stays in the window.
		window.win!.webContents.emit('focus');
		window.win!.emit('blur');
		window.win!.emit('blur');
		window.win!.emit('focus');

		assert.deepStrictEqual(reported, [true, false, true]);
	});

	suite('window geometry', () => {
		const geometryIn = (
			fixture: ReturnType<typeof createController>,
			index: number
		) => (fixture.protocolMainService.objectUrls[index]
			.value as INativeWindowConfiguration).hostedWindowGeometry;

		test('reaches the affected workbench before its bounds and only when it changes',
			async () => {
				const fixture = createController();
				const { controller, viewFactory } = fixture;
				controller.layout({ x: 300, y: 0, width: 900, height: 800 });
				const alpha = createWorktree('alpha');
				await controller.openAdmittedWorkspace(alpha, 'alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				await controller.openAdmittedWorkspace(
					createWorktree('bravo'), 'bravo');
				controller.notifyHostedWorkspaceReady('instance-2');
				const alphaBinding = controller.acquireHostedShellBinding(1)!;
				const bravoBinding = controller.acquireHostedShellBinding(2)!;
				// The state sent with a geometry must project like the full one.
				const geometryOf = (binding: typeof alphaBinding) => {
					const { navigationSnapshot, instances, ...full } =
						controller.getHostedShellAuthorityState(binding);
					assert.ok(navigationSnapshot);
					assert.deepStrictEqual(
						controller.getHostedShellSelfState(binding),
						{
							...full,
							instances: instances.filter(({ instanceId }) =>
								instanceId === binding.instanceId),
						}
					);
					return full.windowGeometry;
				};

				const events: [string, unknown][] = [];
				disposables.add(controller.onDidChangeWindowGeometry(id => {
					// The view must not have its new bounds yet.
					const view = viewFactory.views[id === 'instance-1' ? 0 : 1];
					events.push([id, view.boundsCalls.at(-1)?.x]);
				}));
				controller.layout({ x: 400, y: 0, width: 800, height: 800 });
				controller.layout({ x: 400, y: 0, width: 800, height: 800 });
				// Only the height changes, which moves nothing sideways.
				controller.layout({ x: 400, y: 0, width: 800, height: 700 });
				const afterDrag = {
					alpha: geometryOf(alphaBinding),
					bravo: geometryOf(bravoBinding),
				};
				controller.setProjectsSidebarVisible(false);
				const afterHide = geometryOf(bravoBinding);
				await controller.openAdmittedWorkspace(alpha, 'alpha');

				assert.deepStrictEqual({
					events, afterDrag, afterHide,
					alphaAfterActivation: geometryOf(alphaBinding),
				}, {
					events: [
						['instance-2', 300],
						['instance-2', 400],
						['instance-1', 300],
					],
					afterDrag: {
						alpha: {
							windowWidth: 1200,
							projectsWidth: 300,
							projectsVisible: true,
						},
						bravo: {
							windowWidth: 1200,
							projectsWidth: 400,
							projectsVisible: true,
						},
					},
					afterHide: {
						windowWidth: 1200,
						projectsWidth: 400,
						projectsVisible: false,
					},
					alphaAfterActivation: {
						windowWidth: 1200,
						projectsWidth: 400,
						projectsVisible: false,
					},
				});
			}
		);

		test('is in the configuration of a page that loads or reloads',
			async () => {
				const fixture = createController();
				const { controller } = fixture;
				await controller.openAdmittedWorkspace(
					createWorktree('alpha'), 'alpha');
				// The shell has not laid out yet.
				const unmeasured = geometryIn(fixture, 0);
				controller.layout({ x: 300, y: 0, width: 900, height: 800 });
				const loading = geometryIn(fixture, 0);
				controller.notifyHostedWorkspaceReady('instance-1');
				controller.setProjectsSidebarVisible(false);
				await controller.reloadWorkspace();

				assert.deepStrictEqual({
					unmeasured,
					loading,
					reloaded: geometryIn(fixture, 0),
				}, {
					unmeasured: { windowWidth: 1200, projectsVisible: true },
					loading: {
						windowWidth: 1200,
						projectsWidth: 300,
						projectsVisible: true,
					},
					reloaded: {
						windowWidth: 1200,
						projectsWidth: 300,
						projectsVisible: false,
					},
				});
			}
		);

		test('is in DIPs when the shell is zoomed', async () => {
			const fixture = createController();
			const { controller, viewFactory, window } = fixture;
			(window.win!.webContents as unknown as TestWebContents)
				.zoomFactor = 1.25;
			await controller.openAdmittedWorkspace(
				createWorktree('alpha'), 'alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			// 1200 by 800 DIPs are 960 by 640 pixels of the shell.
			controller.layout({ x: 240, y: 0, width: 720, height: 640 });
			const shown = geometryIn(fixture, 0);
			controller.setProjectsSidebarVisible(false);

			assert.deepStrictEqual({
				shown,
				hidden: geometryIn(fixture, 0),
				hiddenBounds: viewFactory.views[0].boundsCalls.at(-1),
			}, {
				shown: {
					windowWidth: 1200,
					projectsWidth: 300,
					projectsVisible: true,
				},
				hidden: {
					windowWidth: 1200,
					projectsWidth: 300,
					projectsVisible: false,
				},
				hiddenBounds: { x: 0, y: 0, width: 1200, height: 800 },
			});
		});
	});

	test('hosted shell bindings are sender-bound and generation-scoped',
		async () => {
			const alpha = createWorktree('alpha');
			const {
				controller,
				invalidatedHostedShellWebContentsIds,
			} = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			assert.strictEqual(
				controller.acquireHostedShellBinding(999),
				undefined
			);

			const first = controller.acquireHostedShellBinding(1)!;
			const replacement = controller.acquireHostedShellBinding(1)!;
			assert.strictEqual(first.instanceId, 'instance-1');
			assert.ok(
				replacement.connectionGeneration > first.connectionGeneration
			);
			assert.strictEqual(
				controller.getHostedShellAuthorityState(first).disposed,
				true
			);
			assert.strictEqual(
				controller.getHostedShellAuthorityState(replacement).disposed,
				false
			);

			assert.deepStrictEqual(
				invalidatedHostedShellWebContentsIds,
				[1, 1]
			);
		});

	test('only main-frame cross-document navigation invalidates hosted shell',
		async () => {
			const alpha = createWorktree('alpha');
			const {
				controller,
				invalidatedHostedShellWebContentsIds,
				viewFactory,
			} = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;

			viewFactory.views[0].rawWebContents.emit('did-start-loading');
			viewFactory.views[0].rawWebContents.startNavigation(false, false);
			viewFactory.views[0].rawWebContents.startNavigation(true, true);
			assert.strictEqual(
				controller.getHostedShellAuthorityState(binding).disposed,
				false
			);
			assert.deepStrictEqual(
				invalidatedHostedShellWebContentsIds,
				[1]
			);

			viewFactory.views[0].rawWebContents.startNavigation(false, true);
			assert.strictEqual(
				controller.getHostedShellAuthorityState(binding).disposed,
				true
			);
			assert.deepStrictEqual(
				invalidatedHostedShellWebContentsIds,
				[1, 1]
			);
		});

	test('appearance cache is bound to the current hosted connection', async () => {
		const alpha = createWorktree('appearance-alpha');
		const { controller, viewFactory } = createController();
		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		const stale = controller.acquireHostedShellBinding(1)!;
		const current = controller.acquireHostedShellBinding(1)!;
		const appearance = {
			colorScheme: 'hc-dark' as const,
			workbenchBackground: '#000000',
			colors: { 'sideBar.background': '#010203' },
			modernUI: true,
			modernUIUppercaseViewHeaders: true,
		};

		assert.strictEqual(
			controller.publishHostedShellAppearance(stale, appearance),
			false
		);
		assert.strictEqual(
			controller.publishHostedShellAppearance(current, appearance),
			true
		);
		assert.deepStrictEqual(
			controller.getState().instances[0].appearance,
			appearance
		);
		assert.deepStrictEqual(
			viewFactory.views[0].backgroundColors,
			['#00000000', '#000000']
		);
	});

	test('window controls follow the surface at the top right of the window',
		async () => {
			const {
				appliedWindowControls,
				controller,
				viewFactory,
				window,
			} = createController();
			const controls = window.hucodeOmniWindowControls!;
			const shell = window.win!.webContents as unknown as TestWebContents;
			/** A document commits, and later reports the state of its title bar. */
			const load = (view: number, color: string) => {
				viewFactory.views[view].rawWebContents.commitNavigation();
				controls.update(`instance-${view + 1}`, { backgroundColor: color });
			};
			const open = async (name: string, view: number, color: string) => {
				await controller.openAdmittedWorkspace(
					createWorktree(name),
					`project-${name}`
				);
				load(view, color);
				controller.notifyHostedWorkspaceReady(`instance-${view + 1}`);
			};
			const steps: unknown[] = [];
			const step = async (name: string, run: () => unknown) => {
				appliedWindowControls.length = 0;
				await run();
				steps.push([name, ...appliedWindowControls]);
			};

			await step('shell loads', () => {
				shell.commitNavigation();
				controls.update(undefined, { backgroundColor: 'shell' });
			});
			await step('opens Alpha', () => open('alpha', 0, 'alpha'));
			await step('a dialog opens in Alpha', () =>
				controls.update('instance-1', { dimmed: true }));
			await step('opens Bravo', () => open('bravo', 1, 'bravo'));
			await step('hidden Alpha closes its dialog', () =>
				controls.update('instance-1', { dimmed: false }));
			await step('a shell dialog covers Bravo', async () => {
				controls.update(undefined, { dimmed: true });
				await controller.setWorkspaceOverlayOcclusion(true);
			});
			await step('the shell dialog closes', async () => {
				controls.update(undefined, { dimmed: false });
				await controller.setWorkspaceOverlayOcclusion(false);
			});
			await step('a dialog opens in Bravo', () =>
				controls.update('instance-2', { dimmed: true }));
			await step('Bravo reloads', () => load(1, 'bravo'));
			await step('a dialog opens again', () =>
				controls.update('instance-2', { dimmed: true }));
			await step('Bravo crashes', () => {
				viewFactory.views[1].rawWebContents.emit('render-process-gone');
				controls.update('instance-2', { backgroundColor: 'late' });
			});
			await step('Bravo reopens', () => open('bravo', 2, 'bravo again'));
			await step('suspends Bravo', () =>
				controller.suspendWorkspace('instance-3'));
			await step('unloads Alpha', () =>
				controller.closeWorkspace('instance-1'));
			await step('a late message of Alpha', () =>
				controls.update('instance-1', { backgroundColor: 'late' }));

			assert.deepStrictEqual(steps, [
				['shell loads', 'shell'],
				['opens Alpha', 'alpha'],
				['a dialog opens in Alpha', 'alpha dimmed'],
				// The shell shows until Bravo has painted.
				['opens Bravo', 'shell', 'bravo'],
				['hidden Alpha closes its dialog'],
				['a shell dialog covers Bravo', 'bravo dimmed'],
				['the shell dialog closes', 'bravo'],
				['a dialog opens in Bravo', 'bravo dimmed'],
				['Bravo reloads', 'shell', 'bravo'],
				['a dialog opens again', 'bravo dimmed'],
				['Bravo crashes', 'shell'],
				['Bravo reopens', 'bravo again'],
				// Both within one synchronous step, so the window never paints it.
				['suspends Bravo', 'shell', 'alpha'],
				['unloads Alpha', 'shell'],
				['a late message of Alpha'],
			]);
		});

	test('an unsaved-edits report lasts as long as the document it came from',
		async () => {
			const alpha = createWorktree('unsaved-alpha');
			const { controller, viewFactory, stateChanges } = createController({
				ids: ['instance-1', 'instance-2'],
			});
			const report = () =>
				controller.getState().instances[0].hasUnsavedEdits;
			const steps: Record<string, unknown> = {};
			/** Records the resulting report and how often state was emitted. */
			const step = async (name: string, run: () => unknown) => {
				const before = stateChanges.length;
				const result = await run();
				steps[name] = [
					report(),
					stateChanges.length - before,
					...(typeof result === 'boolean' ? [result] : []),
				];
			};
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const stale = controller.acquireHostedShellBinding(1)!;
			let binding = controller.acquireHostedShellBinding(1)!;
			const { rawWebContents } = viewFactory.views[0];

			await step('stale', () =>
				controller.publishHostedShellUnsavedEdits(stale, true));
			await step('dirty', () =>
				controller.publishHostedShellUnsavedEdits(binding, true));
			await step('dirty again', () =>
				controller.publishHostedShellUnsavedEdits(binding, true));
			await step('new port', () => {
				binding = controller.acquireHostedShellBinding(1)!;
			});
			await step('same document', () =>
				rawWebContents.startNavigation(true, true));
			await step('subframe', () =>
				rawWebContents.startNavigation(false, false));
			await step('new document', () =>
				rawWebContents.startNavigation(false, true));
			await step('new document without a report', () =>
				rawWebContents.startNavigation(false, true));
			binding = controller.acquireHostedShellBinding(1)!;
			await step('clean', () =>
				controller.publishHostedShellUnsavedEdits(binding, false));
			await step('crashed', () =>
				rawWebContents.emit('render-process-gone') && undefined);

			assert.deepStrictEqual(steps, {
				stale: [undefined, 0, false],
				dirty: [true, 1, true],
				'dirty again': [true, 0, true],
				'new port': [true, 0],
				'same document': [true, 0],
				subframe: [true, 0],
				'new document': [undefined, 1],
				'new document without a report': [undefined, 0],
				clean: [false, 1, true],
				crashed: [undefined, 1],
			});
		});

	test('bound focus raises the owner window and keeps focus off the shell',
		async () => {
			const alpha = createWorktree('alpha');
			let applicationActivations = 0;
			const { controller, viewFactory, window } = createController({
				activateApplication: () => applicationActivations++,
			});
			const ownerWindow = window.win as unknown as TestBrowserWindow;
			const shellWebContents = window.win!.webContents as unknown as
				TestWebContents;

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;
			const focused: string[] = [];
			shellWebContents.on('focus', () => focused.push('shell'));
			viewFactory.views[0].rawWebContents.on(
				'focus',
				() => focused.push('workspace')
			);

			// The window blurs while the shell holds the keyboard, so its
			// next focus event would restore the shell.
			viewFactory.views[0].rawWebContents.blur();
			shellWebContents.focus();
			ownerWindow.blur();
			ownerWindow.minimized = true;

			assert.strictEqual(controller.focusHostedShellSelf(binding), true);
			ownerWindow.grantFocus();
			assert.deepStrictEqual({
				focused: focused.at(-1),
				focusCalls: ownerWindow.focusCalls,
				minimized: ownerWindow.minimized,
				applicationActivations,
			}, {
				focused: 'workspace',
				focusCalls: 1,
				minimized: false,
				applicationActivations: 0,
			});

			// A window that never held focus has no blur on record.
			shellWebContents.focus();
			ownerWindow.focused = false;

			assert.strictEqual(
				controller.focusHostedShellSelf(binding, { force: true }),
				true
			);
			ownerWindow.grantFocus();
			assert.deepStrictEqual({
				focused: focused.at(-1),
				applicationActivations,
			}, {
				focused: 'workspace',
				applicationActivations: 1,
			});
		});

	test('bound focus from the showing workbench does not interrupt its close',
		async () => {
			const alpha = createWorktree('alpha-focus-during-close');
			const { controller, ipcMain, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;
			const hostedWebContents = viewFactory.views[0].rawWebContents;
			const willUnload = new DeferredPromise<{ replyChannel: string }>();
			hostedWebContents.sendHook = (channel, request) => {
				if (channel === 'vscode:onBeforeUnload') {
					const { okChannel } = request as { okChannel: string };
					setTimeout(() => ipcMain.emitReply(okChannel), 0);
				}
				if (channel === 'vscode:onWillUnload') {
					willUnload.complete(request as { replyChannel: string });
				}
				return true;
			};

			const closing = controller.closeWorkspace('instance-1');
			const willUnloadRequest = await willUnload.p;
			assert.strictEqual(controller.focusHostedShellSelf(binding), true);
			ipcMain.emitReply(willUnloadRequest.replyChannel);
			await closing;

			assert.deepStrictEqual({
				instances: controller.getState().instances.length,
				reloadCalls: hostedWebContents.reloadCalls.length,
			}, {
				instances: 0,
				reloadCalls: 0,
			});
		});

	test('bound paste, screenshot, focus, and action never retarget',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { controller, viewFactory, window } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const alphaBinding = controller.acquireHostedShellBinding(1)!;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			const bravoBinding = controller.acquireHostedShellBinding(2)!;

			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(alphaBinding),
				false
			);
			assert.strictEqual(
				await controller.captureHostedShellSelfScreenshot(alphaBinding),
				undefined
			);
			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(bravoBinding),
				true
			);
			assert.strictEqual(
				(await controller.captureHostedShellSelfScreenshot(
					bravoBinding
				))?.toString(),
				'test'
			);
			await controller.setWorkspaceOverlayOcclusion(true);
			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(bravoBinding),
				false
			);
			assert.strictEqual(
				await controller.captureHostedShellSelfScreenshot(bravoBinding),
				undefined
			);
			assert.strictEqual(
				controller.runHostedShellAction(
					bravoBinding,
					HucodeHostedShellAction.AddProject
				),
				false
			);
			await controller.setWorkspaceOverlayOcclusion(false);
			assert.strictEqual(
				controller.focusHostedShellSelf(alphaBinding),
				true
			);
			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(alphaBinding),
				true
			);
			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(bravoBinding),
				false
			);
			assert.strictEqual(
				controller.runHostedShellAction(
					bravoBinding,
					HucodeHostedShellAction.AddProject
				),
				false
			);
			assert.strictEqual(
				controller.runHostedShellAction(
					alphaBinding,
					HucodeHostedShellAction.AddProject
				),
				true
			);
			const shellWebContents = window.win!.webContents as unknown as
				TestWebContents;
			assert.strictEqual(shellWebContents.sent.length, 1);
			assert.strictEqual(viewFactory.views[0].rawWebContents.pasteCalls.length, 1);
			assert.strictEqual(viewFactory.views[1].rawWebContents.pasteCalls.length, 1);
		});

	test('invalid binding cannot discover or reuse a sibling generation',
		async () => {
			const alpha = createWorktree('alpha');
			const bravo = createWorktree('bravo');
			const { controller, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			controller.acquireHostedShellBinding(1);
			const alphaBinding = controller.acquireHostedShellBinding(1)!;
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			const bravoBinding = controller.acquireHostedShellBinding(2)!;
			const navigationSnapshot = controller
				.getHostedShellAuthorityState(bravoBinding).navigationSnapshot;
			assert.deepStrictEqual(navigationSnapshot?.targets.map(target => ({
				path: URI.revive(target.folderUri).fsPath,
				section: target.section,
			})), [{ path: bravo, section: 'projects' }, {
				path: alpha, section: 'projects',
			}]);
			assert.strictEqual(JSON.stringify(navigationSnapshot)
				.includes('instanceId'), false);
			assert.notStrictEqual(
				alphaBinding.connectionGeneration,
				bravoBinding.connectionGeneration
			);

			const forged = {
				...bravoBinding,
				instanceId: alphaBinding.instanceId,
			};
			const authority = controller.getHostedShellAuthorityState(forged);
			assert.strictEqual(authority.disposed, true);
			assert.strictEqual(authority.connectionGeneration, -1);
			assert.strictEqual(await controller.reloadHostedShellSelf({
				...forged,
				connectionGeneration: authority.connectionGeneration,
			}), HucodeHostedShellOperationOutcome.Unavailable);
			assert.strictEqual(
				viewFactory.views[0].rawWebContents.reloadCalls.length,
				0
			);
		});

	test('stale hosted shell binding cannot control a reloading view',
		async () => {
			const alpha = createWorktree('alpha');
			const defaultProfile = createProfile('default', [], true);
			const firstProfile = createProfile('first', [URI.file(alpha)]);
			const secondProfile = createProfile('second');
			const {
				controller,
				protocolMainService,
				viewFactory,
				workspaceProfileOverrides,
			} = createController({
				profiles: [defaultProfile, firstProfile, secondProfile],
			});

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const stale = controller.acquireHostedShellBinding(1)!;
			viewFactory.views[0].rawWebContents.startNavigation(false, true);

			assert.strictEqual(
				await controller.reloadHostedShellSelf(stale),
				HucodeHostedShellOperationOutcome.Unavailable
			);
			assert.strictEqual(controller.focusHostedShellSelf(stale), false);
			assert.strictEqual(
				controller.triggerPasteInHostedShellSelf(stale),
				false
			);
			const current = controller.acquireHostedShellBinding(1)!;
			workspaceProfileOverrides.set(
				URI.file(alpha).toString(),
				secondProfile
			);
			assert.strictEqual(
				await controller.reloadHostedShellSelf(current),
				HucodeHostedShellOperationOutcome.Accepted
			);
			assert.strictEqual(
				viewFactory.views[0].rawWebContents.reloadCalls.length,
				1
			);
			assert.strictEqual(
				(protocolMainService.objectUrls[0]
					.value as INativeWindowConfiguration).profiles.profile.id,
				'second'
			);
		});

	test('hosted close cannot remove a reloaded capability generation',
		async () => {
			const alpha = createWorktree('alpha');
			const { controller, ipcMain, viewFactory } = createController();

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;
			const hostedWebContents = viewFactory.views[0].rawWebContents;
			hostedWebContents.autoBeforeUnloadReply = false;

			const closing = controller.closeHostedShellSelf(binding);
			await Promise.resolve();
			const beforeUnload = hostedWebContents.sent[0].request as {
				okChannel: string;
			};
			hostedWebContents.startNavigation(false, true);
			ipcMain.emitReply(beforeUnload.okChannel);

			assert.strictEqual(await closing, false);
			assert.deepStrictEqual(
				controller.getState().instances.map(instance => instance.instanceId),
				['instance-1']
			);
			assert.deepStrictEqual(
				hostedWebContents.sent.map(message => message.channel),
				[
					'vscode:onBeforeUnload',
					'vscode:onShutdownPreparationAbandoned',
				]
			);
			assert.deepStrictEqual(hostedWebContents.closeCalls, []);
		});

	test('failed hosted close keeps a retained workbench loaded', async () => {
		const alpha = createWorktree('alpha');
		const { controller } = createController();

		await controller.retainAndOpenAdmittedWorkbench(URI.file(alpha));
		controller.notifyHostedWorkspaceReady('instance-1');
		const staleBinding = controller.acquireHostedShellBinding(1)!;
		controller.acquireHostedShellBinding(1);

		assert.strictEqual(
			await controller.closeHostedShellSelf(staleBinding),
			false
		);
		assert.deepStrictEqual(
			controller.getState().retainedWorkbenches?.map(record => ({
				folderUri: URI.revive(record.folderUri).fsPath,
				desiredState: record.desiredState,
			})),
			[{ folderUri: alpha, desiredState: 'loaded' }]
		);
	});

	test('hosted close unloads the retained workbench', async () => {
		const alpha = createWorktree('alpha');
		const { controller } = createController();

		await controller.retainAndOpenAdmittedWorkbench(URI.file(alpha));
		controller.notifyHostedWorkspaceReady('instance-1');
		const binding = controller.acquireHostedShellBinding(1)!;

		assert.strictEqual(
			await controller.closeHostedShellSelf(binding),
			true
		);
		assert.deepStrictEqual(controller.getState().instances, []);
		assert.deepStrictEqual(
			controller.getState().retainedWorkbenches?.map(record => ({
				folderUri: URI.revive(record.folderUri).fsPath,
				desiredState: record.desiredState,
			})),
			[{ folderUri: alpha, desiredState: 'unloaded' }]
		);
	});

	test('failed standalone transfer recovery recreates a usable hosted owner',
		async () => {
			const alpha = createWorktree('transfer-recovery');
			const { controller } = createController();

			await controller.retainAndOpenAdmittedWorkbench(URI.file(alpha));
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;
			assert.strictEqual(
				await controller.closeHostedShellSelf(binding),
				true
			);
			const recovered = await controller.recoverTransferredWorkspace(alpha);
			assert.ok(recovered);
			assert.notStrictEqual(recovered.instanceId, 'instance-1');
			assert.strictEqual(recovered.state, 'loading');
			assert.deepStrictEqual(
				controller.getState().retainedWorkbenches?.map(record => ({
					folderUri: URI.revive(record.folderUri).fsPath,
					desiredState: record.desiredState,
				})),
				[{ folderUri: alpha, desiredState: 'loaded' }]
			);
			controller.notifyHostedWorkspaceReady(recovered.instanceId);
			assert.deepStrictEqual(
				controller.getState().instances.map(instance => ({
					instanceId: instance.instanceId,
					state: instance.state,
					worktreePath: instance.worktreePath,
				})),
				[{
					instanceId: recovered.instanceId,
					state: 'active',
					worktreePath: alpha,
				}]
			);
		}
	);

	test('hosted navigation focuses a workbench in another Omni window',
		async () => {
			const caller = createWorktree('cross-shell-caller');
			const target = createWorktree('cross-shell-target');
			const {
				controller,
				focusHostedWorkspaceByPathCalls,
				focusNormalWindowByPathCalls,
				lastActiveWorktreePathCalls,
				viewFactory,
			} = createController({ hostedWindowPaths: [target] });

			await controller.openAdmittedWorkspace(caller, 'project-caller');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;

			assert.strictEqual(
				await controller.navigateHostedShellToFolder(
					binding,
					{ folderUri: URI.file(target).toJSON() },
					{ isCurrentAndActiveVisible: async () => true }
				),
				HucodeHostedShellOperationOutcome.Accepted
			);
			assert.deepStrictEqual(focusHostedWorkspaceByPathCalls, [target]);
			assert.deepStrictEqual(focusNormalWindowByPathCalls, []);
			assert.deepStrictEqual(lastActiveWorktreePathCalls, [target]);
			assert.strictEqual(viewFactory.views.length, 1);
			assert.strictEqual(
				controller.getState().instances.some(instance =>
					instance.worktreePath === target),
				false
			);
		});

	test('hosted navigation reuses a sibling in the same Omni window',
		async () => {
			const target = createWorktree('same-shell-target');
			const caller = createWorktree('same-shell-caller');
			const {
				controller,
				focusHostedWorkspaceByPathCalls,
				lastActiveWorktreePathCalls,
				viewFactory,
			} = createController();

			await controller.openAdmittedWorkspace(target, 'project-target');
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller.openAdmittedWorkspace(caller, 'project-caller');
			controller.notifyHostedWorkspaceReady('instance-2');
			const binding = controller.acquireHostedShellBinding(2)!;

			assert.strictEqual(
				await controller.navigateHostedShellToFolder(
					binding,
					{ folderUri: URI.file(target).toJSON() },
					{ isCurrentAndActiveVisible: async () => true }
				),
				HucodeHostedShellOperationOutcome.Accepted
			);
			assert.deepStrictEqual(focusHostedWorkspaceByPathCalls, [target]);
			assert.deepStrictEqual(lastActiveWorktreePathCalls, [target]);
			assert.strictEqual(
				controller.getState().activeInstanceId,
				'instance-1'
			);
			assert.strictEqual(viewFactory.views.length, 2);
		});

	test('superseded cross-shell focus does not open a local duplicate',
		async () => {
			const caller = createWorktree('cross-shell-stale-caller');
			const target = createWorktree('cross-shell-stale-target');
			const {
				controller,
				focusHostedWorkspaceByPathCalls,
				lastActiveWorktreePathCalls,
				viewFactory,
			} = createController({
				hostedWindowPaths: [target],
				hostedWindowFocusOutcome:
					HucodeHostedShellOperationOutcome.Superseded,
			});

			await controller.openAdmittedWorkspace(caller, 'project-caller');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;

			assert.strictEqual(
				await controller.navigateHostedShellToFolder(
					binding,
					{ folderUri: URI.file(target).toJSON() },
					{ isCurrentAndActiveVisible: async () => true }
				),
				HucodeHostedShellOperationOutcome.Superseded
			);
			assert.deepStrictEqual(focusHostedWorkspaceByPathCalls, [target]);
			assert.deepStrictEqual(lastActiveWorktreePathCalls, []);
			assert.strictEqual(viewFactory.views.length, 1);
			assert.strictEqual(
				controller.getState().instances.some(instance =>
					instance.worktreePath === target),
				false
			);
		});

	test('hosted navigation focuses an existing standalone window', async () => {
		const caller = createWorktree('standalone-caller');
		const target = createWorktree('standalone-target');
		const {
			controller,
			focusNormalWindowByPathCalls,
			viewFactory,
		} = createController({ normalWindowPaths: [target] });

		await controller.openAdmittedWorkspace(caller, 'project-caller');
		controller.notifyHostedWorkspaceReady('instance-1');
		const binding = controller.acquireHostedShellBinding(1)!;

		assert.strictEqual(
			await controller.navigateHostedShellToFolder(
				binding,
				{ folderUri: URI.file(target).toJSON() },
				{ isCurrentAndActiveVisible: async () => true }
			),
			HucodeHostedShellOperationOutcome.Accepted
		);
		assert.deepStrictEqual(focusNormalWindowByPathCalls, [target]);
		assert.strictEqual(viewFactory.views.length, 1);
		assert.strictEqual(
			controller.getState().instances.some(instance =>
				instance.worktreePath === target),
			false
		);
	});

	test('superseded hosted navigation cannot regain activation', async () => {
		const alpha = createWorktree('alpha');
		const bravo = createWorktree('bravo');
		const charlie = createWorktree('charlie');
		const heldLoad = new DeferredPromise<void>();
		const { controller, stateChanges, window } = createController({
			loadUrlPromises: [
				Promise.resolve(),
				Promise.resolve(),
				heldLoad.p,
			],
		});

		await controller.openAdmittedWorkspace(alpha, 'project-alpha');
		controller.notifyHostedWorkspaceReady('instance-1');
		const alphaBinding = controller.acquireHostedShellBinding(1)!;
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		controller.notifyHostedWorkspaceReady('instance-2');
		assert.strictEqual(
			controller.focusHostedShellSelf(alphaBinding),
			true
		);
		const navigation = controller.navigateHostedShellToFolder(
			alphaBinding,
			{ folderUri: URI.file(charlie).toJSON() },
			{
				isCurrentAndActiveVisible: async () => {
					const state = controller.getHostedShellAuthorityState(
						alphaBinding
					);
					return !state.disposed &&
						state.activeInstanceId === alphaBinding.instanceId &&
						state.instances.some(instance =>
							instance.instanceId === alphaBinding.instanceId &&
							instance.visible
						);
				},
			}
		);
		await Promise.resolve();
		await controller.openAdmittedWorkspace(bravo, 'project-bravo');
		void heldLoad.complete();

		assert.strictEqual(
			await navigation,
			HucodeHostedShellOperationOutcome.Superseded
		);
		assert.strictEqual(
			controller.getState().activeInstanceId,
			'instance-2'
		);
		assert.strictEqual(
			controller.getState().instances.some(instance =>
				instance.worktreePath === charlie),
			false
		);
		assert.strictEqual(
			controller.getState().retainedWorkbenches?.some(record =>
				URI.revive(record.folderUri).fsPath === charlie),
			false
		);
		assert.deepStrictEqual(stateChanges.at(-1), controller.getState());
		assert.strictEqual(
			window.config?.omniResidentWorkspaces?.some(entry =>
				entry.worktreePath === charlie),
			false
		);
		assert.strictEqual(
			window.config?.omniRetainedWorkbenches?.some(record =>
				URI.revive(record.folderUri).fsPath === charlie),
			false
		);
	});

	test('superseded navigation restores an unloaded retained target',
		async () => {
			const caller = createWorktree('retained-caller');
			const target = createWorktree('retained-target');
			const heldLoad = new DeferredPromise<void>();
			const { controller, stateChanges, viewFactory, window } =
				createController({
					loadUrlPromises: [Promise.resolve(), heldLoad.p],
					retainedWorkbenches: [{
						id: 'retained-target',
						folderUri: URI.file(target).toJSON(),
						desiredState: 'unloaded',
						order: 0,
						lastActiveAt: 42,
					}],
				});

			await controller.openAdmittedWorkspace(caller, 'project-caller');
			controller.notifyHostedWorkspaceReady('instance-1');
			const binding = controller.acquireHostedShellBinding(1)!;
			const navigation = controller.navigateHostedShellToFolder(
				binding,
				{ folderUri: URI.file(target).toJSON() },
				{
					isCurrentAndActiveVisible: async () => true,
				}
			);
			await Promise.resolve();
			viewFactory.views[0].rawWebContents.startNavigation(false, true);
			void heldLoad.complete();

			assert.strictEqual(
				await navigation,
				HucodeHostedShellOperationOutcome.Superseded
			);
			const state = controller.getState();
			assert.strictEqual(state.instances.some(instance =>
				instance.worktreePath === target), false);
			assert.deepStrictEqual(state.retainedWorkbenches?.map(record => ({
				path: URI.revive(record.folderUri).fsPath,
				desiredState: record.desiredState,
				lastActiveAt: record.lastActiveAt,
			})), [{
				path: target,
				desiredState: 'unloaded',
				lastActiveAt: 42,
			}]);
			assert.deepStrictEqual(stateChanges.at(-1), state);
			assert.deepStrictEqual(
				window.config?.omniRetainedWorkbenches?.map(record => ({
					path: URI.revive(record.folderUri).fsPath,
					desiredState: record.desiredState,
				})),
				[{ path: target, desiredState: 'unloaded' }]
			);
		});

	test('superseded open restores a promoted retained record', async () => {
		const caller = createWorktree('promoted-caller');
		const target = createWorktree('promoted-target');
		const sibling = createWorktree('promoted-sibling');
		const heldLoad = new DeferredPromise<void>();
		const { controller, stateChanges, window } = createController({
			loadUrlPromises: [Promise.resolve(), heldLoad.p],
			retainedWorkbenches: [{
				id: 'retained-target',
				folderUri: URI.file(target).toJSON(),
				label: 'Scratch target',
				desiredState: 'unloaded',
				folderStatus: 'missing',
				order: 0,
				lastActiveAt: 42,
			}, {
				id: 'retained-sibling',
				folderUri: URI.file(sibling).toJSON(),
				desiredState: 'unloaded',
				order: 1,
			}],
		});

		await controller.openAdmittedWorkspace(caller, 'project-caller');
		let canApply = true;
		const open = controller.openAdmittedWorkspace(
			target,
			'project-target',
			() => true,
			() => canApply
		);
		await Promise.resolve();
		canApply = false;
		void heldLoad.complete();
		await open;

		const state = controller.getState();
		assert.strictEqual(state.instances.some(instance =>
			instance.worktreePath === target), false);
		assert.deepStrictEqual(state.retainedWorkbenches?.map(record => ({
			id: record.id,
			path: URI.revive(record.folderUri).fsPath,
			label: record.label,
			desiredState: record.desiredState,
			folderStatus: record.folderStatus,
			order: record.order,
			lastActiveAt: record.lastActiveAt,
		})), [{
			id: 'retained-target',
			path: target,
			label: 'Scratch target',
			desiredState: 'unloaded',
			folderStatus: 'missing',
			order: 0,
			lastActiveAt: 42,
		}, {
			id: 'retained-sibling',
			path: sibling,
			label: undefined,
			desiredState: 'unloaded',
			folderStatus: undefined,
			order: 1,
			lastActiveAt: undefined,
		}]);
		assert.deepStrictEqual(stateChanges.at(-1), state);
		assert.deepStrictEqual(
			window.config?.omniRetainedWorkbenches,
			state.retainedWorkbenches
		);
	});

	test('superseded navigation restores a dormant retained target',
		async () => {
			const target = createWorktree('dormant-target');
			const caller = createWorktree('dormant-caller');
			const heldLoad = new DeferredPromise<void>();
			const { controller, stateChanges, viewFactory, window } =
				createController({
					loadUrlPromises: [
						Promise.resolve(),
						Promise.resolve(),
						heldLoad.p,
					],
					deferDestroyedEvents: [false, false, true],
				});

			await controller.retainAndOpenAdmittedWorkbench(URI.file(target));
			const targetInstanceId = controller.getState().activeInstanceId;
			assert.ok(targetInstanceId);
			controller.notifyHostedWorkspaceReady(targetInstanceId);
			await controller.openAdmittedWorkspace(caller, 'project-caller');
			const callerState = controller.getState().instances.find(instance =>
				instance.worktreePath === caller);
			assert.ok(callerState?.webContentsId);
			controller.notifyHostedWorkspaceReady(callerState.instanceId);
			await controller.suspendWorkspace(targetInstanceId);
			const dormantBefore = controller.getState().instances.find(instance =>
				instance.worktreePath === target);
			assert.strictEqual(dormantBefore?.state, 'dormant');
			const binding = controller.acquireHostedShellBinding(
				callerState.webContentsId
			)!;
			const navigation = controller.navigateHostedShellToFolder(
				binding,
				{ folderUri: URI.file(target).toJSON() },
				{
					isCurrentAndActiveVisible: async () => true,
				}
			);
			await Promise.resolve();
			viewFactory.views[1].rawWebContents.startNavigation(false, true);
			void heldLoad.complete();

			assert.strictEqual(
				await navigation,
				HucodeHostedShellOperationOutcome.Superseded
			);
			await new Promise<void>(resolve => setTimeout(resolve, 0));
			const state = controller.getState();
			assert.deepStrictEqual(state.instances.find(instance =>
				instance.worktreePath === target), {
				instanceId: dormantBefore.instanceId,
				projectId: undefined,
				worktreePath: target,
				state: 'dormant',
				visible: false,
				focused: false,
				lastActiveAt: 1000,
				processId: undefined,
				webContentsId: undefined,
			});
			assert.strictEqual(
				state.retainedWorkbenches?.[0].desiredState,
				'loaded'
			);
			assert.deepStrictEqual(stateChanges.at(-1), state);
			assert.strictEqual(
				window.config?.omniResidentWorkspaces?.some(entry =>
					entry.worktreePath === target),
				false
			);
			assert.strictEqual(
				window.config?.omniRetainedWorkbenches?.find(record =>
					URI.revive(record.folderUri).fsPath === target
				)?.desiredState,
				'loaded'
			);
		});

	test('a superseded renderer that ends late keeps the window controls of the next one',
		async () => {
			const target = createWorktree('late-target');
			const caller = createWorktree('late-caller');
			const heldLoad = new DeferredPromise<void>();
			const rendererEnd = new DeferredPromise<void>();
			const { appliedWindowControls, controller, viewFactory, window } =
				createController({
					loadUrlPromises: [
						Promise.resolve(),
						Promise.resolve(),
						heldLoad.p,
					],
					deferDestroyedEvents: [false, false, rendererEnd.p],
				});
			await controller.openAdmittedWorkspace(target, 'project-target');
			const targetInstanceId = controller.getState().activeInstanceId!;
			controller.notifyHostedWorkspaceReady(targetInstanceId);
			await controller.openAdmittedWorkspace(caller, 'project-caller');
			controller.notifyHostedWorkspaceReady(
				controller.getState().activeInstanceId!
			);
			await controller.suspendWorkspace(targetInstanceId);
			const dormant = controller.getState().instances.find(instance =>
				instance.worktreePath === target);

			// The caller navigates away while the dormant workbench loads.
			const viewCreated = new DeferredPromise<void>();
			viewFactory.createViewHook = () => void viewCreated.complete();
			const navigation = controller.navigateHostedShellToFolder(
				controller.acquireHostedShellBinding(2)!,
				{ folderUri: URI.file(target).toJSON() },
				{ isCurrentAndActiveVisible: async () => true }
			);
			await viewCreated.p;
			viewFactory.views[1].rawWebContents.startNavigation(false, true);
			await heldLoad.complete();
			assert.strictEqual(
				await navigation,
				HucodeHostedShellOperationOutcome.Superseded
			);

			await controller.openAdmittedWorkspace(target, 'project-target');
			viewFactory.views[3].rawWebContents.commitNavigation();
			await rendererEnd.complete();
			window.hucodeOmniWindowControls!.update(
				dormant!.instanceId,
				{ backgroundColor: 'reopened' }
			);

			assert.deepStrictEqual({
				activeInstanceId: controller.getState().activeInstanceId,
				windowControls: appliedWindowControls.at(-1),
			}, {
				activeInstanceId: dormant!.instanceId,
				windowControls: 'reopened',
			});
		});

	suite('asynchronous folder stats', () => {
		function retainedRecord(id: string, path: string) {
			return {
				id,
				folderUri: URI.file(path).toJSON(),
				desiredState: 'loaded' as const,
				order: 0,
			};
		}

		function retainedStatus(controller: ResidentHostedWorkspacesController) {
			return controller.getState().retainedWorkbenches?.map(record => ({
				desiredState: record.desiredState,
				folderStatus: record.folderStatus,
			}));
		}

		/** Reports which workbench is active and whether its view is shown. */
		function activation(
			controller: ResidentHostedWorkspacesController,
			viewFactory: TestHostedWorkbenchViewFactory
		) {
			const state = controller.getState();
			return {
				activeInstanceId: state.activeInstanceId,
				visible: state.instances.map(instance => instance.visible),
				viewShown: viewFactory.views.map(view => view.visibleCalls.at(-1)),
			};
		}

		/**
		 * Drains the microtask queue. A released stat settles the controller's
		 * continuation through microtasks only, so one macrotask turn is a
		 * complete ordering boundary for it.
		 */
		function drainMicrotasks(): Promise<void> {
			return timeout(0);
		}

		test('restore treats a folder removed during its stat as missing',
			async () => {
				const scratch = createWorktree('vanishing-restore');
				const heldStat = new HeldStat();
				heldStat.hold(scratch);
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, protocolMainService, viewFactory } =
					createController({
						activeWorktreePath: scratch,
						retainedWorkbenches: [
							retainedRecord('vanishing', scratch),
						],
						ownershipCoordinator,
						stat: heldStat.stat,
					});

				const restoring = controller.ensureRestored();
				const statCall = await heldStat.next(scratch);
				assert.deepStrictEqual({
					states: controller.getState().instances.map(
						instance => instance.state
					),
					owners: ownershipCoordinator.snapshot().length,
				}, { states: ['restore-pending'], owners: 1 });
				rmSync(scratch, { recursive: true, force: true });
				statCall.release();
				await restoring;

				assert.deepStrictEqual({
					instances: controller.getState().instances,
					views: viewFactory.views.length,
					objectUrls: protocolMainService.objectUrls.length,
					owners: ownershipCoordinator.snapshot(),
					retained: retainedStatus(controller),
				}, {
					instances: [],
					views: 0,
					objectUrls: 0,
					owners: [],
					retained: [{ desiredState: 'unloaded', folderStatus: 'missing' }],
				});
			});

		test('shutdown during an attach stat prevents reservation and view',
			async () => {
				const alpha = createWorktree('shutdown-during-stat');
				const heldStat = new HeldStat();
				heldStat.hold(alpha);
				let ownershipChanges = 0;
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator({
						onDidChange: () => ownershipChanges++,
					});
				const { controller, protocolMainService, viewFactory } =
					createController({ ownershipCoordinator, stat: heldStat.stat });

				const open = controller.retainAndOpenAdmittedWorkbench(
					URI.file(alpha)
				);
				const statCall = await heldStat.next(alpha);
				const shutdown = controller.unloadAllWorkspaces(UnloadReason.QUIT);
				statCall.release();
				await open;
				await shutdown;

				assert.deepStrictEqual({
					instances: controller.getState().instances,
					views: viewFactory.views.length,
					objectUrls: protocolMainService.objectUrls.length,
					owners: ownershipCoordinator.snapshot(),
					ownershipChanges,
					retained: retainedStatus(controller),
				}, {
					instances: [],
					views: 0,
					objectUrls: 0,
					owners: [],
					ownershipChanges: 0,
					// Shutdown arrived before admission, so the open never
					// applied and the record keeps its pre-open state.
					retained: [{ desiredState: 'unloaded', folderStatus: undefined }],
				});
			});

		test('disposal during an attach stat leaks no reservation or view',
			async () => {
				const alpha = createWorktree('dispose-during-stat');
				const heldStat = new HeldStat();
				heldStat.hold(alpha);
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, protocolMainService, viewFactory } =
					createController({ ownershipCoordinator, stat: heldStat.stat });

				const open = controller.openAdmittedWorkspace(alpha, 'project-alpha');
				const statCall = await heldStat.next(alpha);
				controller.dispose();
				statCall.release();
				await open;

				assert.deepStrictEqual({
					views: viewFactory.views.length,
					objectUrls: protocolMainService.objectUrls.length,
					owners: ownershipCoordinator.snapshot(),
				}, { views: 0, objectUrls: 0, owners: [] });
			});

		// Each production stat completes in its own libuv callback, and Node
		// drains microtasks between callbacks. Releasing the held stats in
		// separate macrotasks models that; releasing both in one synchronous
		// call would interleave two admissions in a way production cannot.
		for (const order of ['first stat first', 'second stat first'] as const) {
			test(`concurrent opens with held stats create one view and owner (${order})`,
				async () => {
					const alpha = createWorktree(`concurrent-held-stats-${order}`);
					const heldStat = new HeldStat();
					heldStat.hold(alpha, 2);
					const ownershipCoordinator =
						new HucodeDesktopWorkbenchOwnershipCoordinator();
					const { controller, viewFactory } = createController({
						ownershipCoordinator,
						stat: heldStat.stat,
					});

					const first = controller.openAdmittedWorkspace(
						alpha,
						'project-alpha'
					);
					const firstStat = await heldStat.next(alpha);
					const second = controller.openAdmittedWorkspace(
						alpha,
						'project-alpha'
					);
					const secondStat = await heldStat.next(alpha);
					const [early, late] = order === 'first stat first'
						? [firstStat, secondStat]
						: [secondStat, firstStat];
					early.release();
					await timeout(0);
					late.release();
					await Promise.all([first, second]);

					const owners = ownershipCoordinator.snapshot();
					assert.deepStrictEqual({
						views: viewFactory.views.length,
						instances: controller.getState().instances.map(
							instance => instance.instanceId
						),
						owners: owners.map(ownership => ownership.owner),
						...activation(controller, viewFactory),
					}, {
						views: 1,
						instances: ['instance-1'],
						owners: [{
							kind: 'hosted',
							windowId: 1,
							instanceId: 'instance-1',
						}],
						activeInstanceId: 'instance-1',
						visible: [true],
						viewShown: [true],
					});
				});
		}

		test('a late missing stat from an overlapping open keeps the live view',
			async () => {
				const alpha = createWorktree('overlapping-missing-stat');
				const heldStat = new HeldStat();
				heldStat.hold(alpha, 2);
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					ownershipCoordinator,
					stat: heldStat.stat,
				});

				const first = controller.openAdmittedWorkspace(
					alpha,
					'project-alpha'
				);
				const firstStat = await heldStat.next(alpha);
				const second = controller.openAdmittedWorkspace(
					alpha,
					'project-alpha'
				);
				const secondStat = await heldStat.next(alpha);
				firstStat.release();
				await first;
				assert.strictEqual(viewFactory.views.length, 1);
				secondStat.fail('ENOENT');
				await second;

				assert.deepStrictEqual({
					views: viewFactory.views.length,
					closeCalls: viewFactory.views[0].rawWebContents
						.closeCalls.length,
					instances: controller.getState().instances.map(
						instance => instance.instanceId
					),
					owners: ownershipCoordinator.snapshot().map(
						ownership => ownership.owner.kind === 'hosted' &&
							ownership.owner.instanceId
					),
					...activation(controller, viewFactory),
				}, {
					views: 1,
					closeCalls: 0,
					instances: ['instance-1'],
					owners: ['instance-1'],
					activeInstanceId: 'instance-1',
					visible: [true],
					viewShown: [true],
				});
			});

		test('an overlapping open released after the first attaches activates it',
			async () => {
				const previous = createWorktree('overlap-after-attach-previous');
				const alpha = createWorktree('overlap-after-attach');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});
				await controller.openAdmittedWorkspace(previous, 'project-previous');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(alpha, 2);

				const first = controller.openAdmittedWorkspace(
					alpha,
					'project-alpha'
				);
				const firstStat = await heldStat.next(alpha);
				const second = controller.openAdmittedWorkspace(
					alpha,
					'project-alpha'
				);
				const secondStat = await heldStat.next(alpha);
				firstStat.release();
				await first;
				secondStat.release();
				await second;

				assert.deepStrictEqual({
					views: viewFactory.views.length,
					instances: controller.getState().instances.map(
						instance => instance.instanceId
					),
					...activation(controller, viewFactory),
				}, {
					views: 2,
					instances: ['instance-2', 'instance-1'],
					activeInstanceId: 'instance-2',
					visible: [true, false],
					viewShown: [false, true],
				});
			});

		/**
		 * Starts a navigation from the active alpha workbench to `target` and
		 * waits until its attach has created the target's view.
		 */
		async function startNavigationAttach(
			controller: ResidentHostedWorkspacesController,
			viewFactory: TestHostedWorkbenchViewFactory,
			heldStat: HeldStat,
			target: string
		) {
			const binding = controller.acquireHostedShellBinding(1)!;
			const navigation = controller.navigateHostedShellToFolder(
				binding,
				{ folderUri: URI.file(target).toJSON() },
				{
					isCurrentAndActiveVisible: async () =>
						controller.getState().activeInstanceId ===
						binding.instanceId,
				}
			);
			const navigationStat = await heldStat.next(target);
			return { navigation, navigationStat };
		}

		async function waitForViews(
			viewFactory: TestHostedWorkbenchViewFactory,
			count: number
		): Promise<void> {
			for (let attempt = 0; attempt < 100 &&
				viewFactory.views.length < count; attempt++) {
				await timeout(0);
			}
			assert.strictEqual(viewFactory.views.length, count);
		}

		function ownershipOf(
			coordinator: HucodeDesktopWorkbenchOwnershipCoordinator,
			path: string
		) {
			const lookup = coordinator.lookup(resolvedPath(path));
			return lookup.kind === 'current-owner'
				? {
					phase: lookup.ownership.phase,
					owner: lookup.ownership.owner,
				}
				: undefined;
		}

		for (const join of ['stat join', 'existing-live open'] as const) {
			test(`an open joining a navigation's attach (${join}) publishes ownership`,
				async () => {
					const alpha = createWorktree(`nav-join-alpha-${join}`);
					const target = createWorktree(`nav-join-target-${join}`);
					const heldLoad = new DeferredPromise<void>();
					const heldStat = new HeldStat();
					const ownershipCoordinator =
						new HucodeDesktopWorkbenchOwnershipCoordinator();
					const { controller, viewFactory } = createController({
						ownershipCoordinator,
						stat: heldStat.stat,
						loadUrlPromises: [Promise.resolve(), heldLoad.p],
					});
					await controller.openAdmittedWorkspace(alpha, 'project-alpha');
					controller.notifyHostedWorkspaceReady('instance-1');
					heldStat.hold(target, join === 'stat join' ? 2 : 1);

					const { navigation, navigationStat } =
						await startNavigationAttach(
							controller,
							viewFactory,
							heldStat,
							target
						);
					let sidebarOpen: Promise<boolean>;
					if (join === 'stat join') {
						sidebarOpen = controller.openAdmittedWorkspace(target);
						const sidebarStat = await heldStat.next(target);
						navigationStat.release();
						await waitForViews(viewFactory, 2);
						sidebarStat.release();
					} else {
						navigationStat.release();
						await waitForViews(viewFactory, 2);
						sidebarOpen = controller.openAdmittedWorkspace(target);
					}
					await sidebarOpen;
					const targetInstanceId = controller.getState().instances.find(
						instance => instance.worktreePath === target
					)?.instanceId;
					assert.ok(targetInstanceId);
					assert.strictEqual(
						controller.getState().activeInstanceId,
						targetInstanceId
					);
					heldLoad.complete();
					await navigation;

					assert.deepStrictEqual({
						activeInstanceId: controller.getState().activeInstanceId,
						ownership: ownershipOf(ownershipCoordinator, target),
						// Another window's admission must be routed to the live
						// owner instead of waiting on an unresolved reservation.
						laterAdmission: ownershipCoordinator.reserve(
							resolvedPath(target),
							{ kind: 'regular', windowId: 42 }
						).kind,
					}, {
						activeInstanceId: targetInstanceId,
						ownership: {
							phase: 'live',
							owner: {
								kind: 'hosted',
								windowId: 1,
								instanceId: targetInstanceId,
							},
						},
						laterAdmission: 'current-owner',
					});
				});
		}

		test('a transfer during an adopted navigation attach still transfers',
			async () => {
				const alpha = createWorktree('nav-join-transfer-alpha');
				const target = createWorktree('nav-join-transfer-target');
				const heldLoad = new DeferredPromise<void>();
				const heldStat = new HeldStat();
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					ownershipCoordinator,
					stat: heldStat.stat,
					loadUrlPromises: [Promise.resolve(), heldLoad.p],
				});
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(target);

				const { navigation, navigationStat } = await startNavigationAttach(
					controller,
					viewFactory,
					heldStat,
					target
				);
				navigationStat.release();
				await waitForViews(viewFactory, 2);
				await controller.openAdmittedWorkspace(target);
				const adopted = ownershipCoordinator.lookup(resolvedPath(target));
				assert.ok(adopted.kind === 'current-owner' &&
					adopted.ownership.phase === 'reserved');
				const targetInstanceId = adopted.ownership.owner.kind === 'hosted'
					? adopted.ownership.owner.instanceId
					: undefined;
				assert.ok(targetInstanceId);

				// Another window's admission waits on the reservation and, once
				// it settles, routes to a hosted owner the way routeWorkspaceOpen
				// does.
				const waiting = ownershipCoordinator.reserve(
					resolvedPath(target),
					{ kind: 'regular', windowId: 42 }
				);
				assert.strictEqual(waiting.kind, 'reserved-conflict');
				let rerouted: Promise<boolean> | undefined;
				if (waiting.kind === 'reserved-conflict') {
					void waiting.settled.then(() => {
						const current = ownershipCoordinator.lookup(resolvedPath(target));
						if (current.kind === 'current-owner' &&
							current.ownership.owner.kind === 'hosted' &&
							current.ownership.owner.windowId === 1) {
							rerouted = controller.openAdmittedWorkspace(target);
						}
					});
				}

				const transfer = transferHucodeDesktopWorkbenchToRegularWindow({
					coordinator: ownershipCoordinator,
					ownership: adopted.ownership,
					closeHostedOwner: () => controller.closeWorkspace(
						targetInstanceId
					),
					openRegularWindow: async () => 7,
					recoverHostedOwner: async () => ({ kind: 'failed' }),
				});
				assert.strictEqual(
					ownershipOf(ownershipCoordinator, target)?.phase,
					'transferring'
				);
				heldLoad.complete();
				const outcome = await transfer;
				await navigation;
				await rerouted;

				assert.deepStrictEqual({
					outcome: outcome.kind,
					ownership: ownershipOf(ownershipCoordinator, target),
					hostedTarget: controller.getState().instances.some(
						instance => instance.worktreePath === target
					),
				}, {
					outcome: 'transferred',
					ownership: {
						phase: 'live',
						owner: { kind: 'regular', windowId: 7 },
					},
					hostedTarget: false,
				});
			});

		test('an adopted navigation attach that crashed is not published live',
			async () => {
				const alpha = createWorktree('nav-join-crash-alpha');
				const target = createWorktree('nav-join-crash-target');
				const heldLoad = new DeferredPromise<void>();
				const heldStat = new HeldStat();
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					ownershipCoordinator,
					stat: heldStat.stat,
					loadUrlPromises: [Promise.resolve(), heldLoad.p],
				});
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(target);

				const { navigation, navigationStat } = await startNavigationAttach(
					controller,
					viewFactory,
					heldStat,
					target
				);
				navigationStat.release();
				await waitForViews(viewFactory, 2);
				await controller.openAdmittedWorkspace(target);
				viewFactory.views[1].rawWebContents.emit('render-process-gone');
				heldLoad.complete();
				await navigation;

				assert.deepStrictEqual({
					state: controller.getState().instances.find(instance =>
						instance.worktreePath === target)?.state,
					phase: ownershipOf(ownershipCoordinator, target)?.phase,
				}, { state: 'crashed', phase: 'recovering' });
			});

		for (const order of ['target first', 'alias first'] as const) {
			test(`overlapping opens through symlink aliases join one active view (${order})`,
				async () => {
					const real = createWorktree(`overlap-alias-real-${order}`);
					const alias = join(tempRoot, `overlap-alias-link-${order}`);
					symlinkSync(real, alias, 'dir');
					const heldStat = new HeldStat();
					heldStat.hold(real);
					heldStat.hold(alias);
					const ownershipCoordinator =
						new HucodeDesktopWorkbenchOwnershipCoordinator();
					const { controller, viewFactory } = createController({
						ownershipCoordinator,
						stat: heldStat.stat,
					});

					const first = controller.openAdmittedWorkspace(real);
					const realStat = await heldStat.next(real);
					const second = controller.openAdmittedWorkspace(alias);
					const aliasStat = await heldStat.next(alias);
					// Separate macrotasks model separate stat callbacks.
					const [early, late, openedPath] = order === 'target first'
						? [realStat, aliasStat, real]
						: [aliasStat, realStat, alias];
					early.release();
					await timeout(0);
					late.release();
					await Promise.all([first, second]);

					const state = controller.getState();
					const owners = ownershipCoordinator.snapshot();
					assert.deepStrictEqual({
						views: viewFactory.views.length,
						instancePaths: state.instances.map(
							instance => instance.worktreePath
						),
						activeIsTheInstance: state.activeInstanceId ===
							state.instances[0]?.instanceId,
						owners: owners.map(ownership =>
							ownership.owner.kind === 'hosted' &&
							ownership.owner.instanceId === state.instances[0]?.instanceId
						),
						retainedPaths: state.retainedWorkbenches?.map(record =>
							URI.revive(record.folderUri).fsPath
						),
						retainedStates: retainedStatus(controller),
						viewShown: viewFactory.views.map(view =>
							view.visibleCalls.at(-1)
						),
					}, {
						views: 1,
						instancePaths: [openedPath],
						activeIsTheInstance: true,
						owners: [true],
						retainedPaths: [openedPath],
						retainedStates: [
							{ desiredState: 'loaded', folderStatus: undefined },
						],
						viewShown: [true],
					});
				});
		}

		test('simultaneous opens of a retained workbench keep it loaded and active',
			async () => {
				const scratch = createWorktree('overlap-retained');
				const heldStat = new HeldStat();
				heldStat.hold(scratch, 2);
				const { controller, viewFactory } = createController({
					ids: ['record', 'instance-1', 'instance-2'],
					stat: heldStat.stat,
				});
				controller.retainWorkbench(URI.file(scratch));

				const first = controller.openAdmittedWorkspace(scratch);
				const firstStat = await heldStat.next(scratch);
				const second = controller.openAdmittedWorkspace(scratch);
				const secondStat = await heldStat.next(scratch);
				firstStat.release();
				await timeout(0);
				secondStat.release();
				await Promise.all([first, second]);

				assert.deepStrictEqual({
					views: viewFactory.views.length,
					retained: retainedStatus(controller),
					...activation(controller, viewFactory),
				}, {
					views: 1,
					retained: [{ desiredState: 'loaded', folderStatus: undefined }],
					activeInstanceId: 'instance-1',
					visible: [true],
					viewShown: [true],
				});
			});

		test('crash probe records a missing folder', async () => {
			const scratch = createWorktree('crash-probe-missing');
			const heldStat = new HeldStat();
			const { controller, viewFactory } = createController({
				ids: ['record', 'instance-1', 'instance-2'],
				stat: heldStat.stat,
			});

			await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
			controller.notifyHostedWorkspaceReady('instance-1');
			heldStat.hold(scratch);
			viewFactory.views[0].rawWebContents.emit('render-process-gone');
			const probe = await heldStat.next(scratch);
			assert.deepStrictEqual(retainedStatus(controller), [
				{ desiredState: 'unloaded', folderStatus: undefined },
			]);
			rmSync(scratch, { recursive: true, force: true });
			probe.release();
			await drainMicrotasks();

			assert.deepStrictEqual(retainedStatus(controller), [
				{ desiredState: 'unloaded', folderStatus: 'missing' },
			]);
		});

		test('stale crash probe cannot mark a reopened folder missing',
			async () => {
				const scratch = createWorktree('crash-probe-reopened');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					ids: ['record', 'instance-1', 'instance-2'],
					stat: heldStat.stat,
				});

				await controller.retainAndOpenAdmittedWorkbench(
					URI.file(scratch)
				);
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(scratch);
				viewFactory.views[0].rawWebContents.emit('render-process-gone');
				const probe = await heldStat.next(scratch);
				rmSync(scratch, { recursive: true, force: true });
				mkdirSync(scratch, { recursive: true });
				await controller.openAdmittedWorkspace(scratch);
				controller.notifyHostedWorkspaceReady('instance-2');
				probe.fail('ENOENT');
				await drainMicrotasks();

				assert.deepStrictEqual({
					instances: controller.getState().instances.map(instance => ({
						instanceId: instance.instanceId,
						state: instance.state,
					})),
					retained: retainedStatus(controller),
				}, {
					instances: [{ instanceId: 'instance-2', state: 'active' }],
					retained: [{ desiredState: 'loaded', folderStatus: undefined }],
				});
			});

		test('stale crash probe cannot mark a reopened and closed folder missing',
			async () => {
				const scratch = createWorktree('crash-probe-reopened-closed');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					ids: ['record', 'instance-1', 'instance-2'],
					stat: heldStat.stat,
				});

				await controller.retainAndOpenAdmittedWorkbench(
					URI.file(scratch)
				);
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(scratch);
				viewFactory.views[0].rawWebContents.emit('render-process-gone');
				const probe = await heldStat.next(scratch);
				await controller.openAdmittedWorkspace(scratch);
				controller.notifyHostedWorkspaceReady('instance-2');
				assert.strictEqual(await controller.closeWorkspace(), true);
				probe.fail('ENOENT');
				await drainMicrotasks();

				assert.deepStrictEqual(retainedStatus(controller), [
					{ desiredState: 'unloaded', folderStatus: undefined },
				]);
			});

		test('crash probe settling after dismissal is a no-op', async () => {
			const scratch = createWorktree('crash-probe-dismissed');
			const heldStat = new HeldStat();
			const { controller, stateChanges, viewFactory } = createController({
				ids: ['record', 'instance-1'],
				stat: heldStat.stat,
			});

			await controller.retainAndOpenAdmittedWorkbench(URI.file(scratch));
			controller.notifyHostedWorkspaceReady('instance-1');
			heldStat.hold(scratch);
			viewFactory.views[0].rawWebContents.emit('render-process-gone');
			const probe = await heldStat.next(scratch);
			const workbenchId = controller.getState().retainedWorkbenches![0].id;
			await controller.dismissRetainedWorkbench(workbenchId);
			assert.deepStrictEqual(controller.getState().retainedWorkbenches, []);
			const stateChangeCount = stateChanges.length;
			probe.fail('ENOENT');
			await drainMicrotasks();

			assert.deepStrictEqual({
				retained: controller.getState().retainedWorkbenches,
				stateChanges: stateChanges.length,
			}, { retained: [], stateChanges: stateChangeCount });
		});

		test('hosted self reload abandons a refresh after navigation',
			async () => {
				const alpha = createWorktree('self-reload-navigation');
				const defaultProfile = createProfile('default', [], true);
				const firstProfile = createProfile('first', [URI.file(alpha)]);
				const secondProfile = createProfile('second');
				const heldStat = new HeldStat();
				const {
					controller,
					protocolMainService,
					viewFactory,
					workspaceProfileOverrides,
				} = createController({
					profiles: [defaultProfile, firstProfile, secondProfile],
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				const binding = controller.acquireHostedShellBinding(1)!;
				heldStat.hold(alpha);
				const reloading = controller.reloadHostedShellSelf(binding);
				const statCall = await heldStat.next(alpha);
				viewFactory.views[0].rawWebContents.startNavigation(false, true);
				workspaceProfileOverrides.set(
					URI.file(alpha).toString(),
					secondProfile
				);
				statCall.release();

				assert.deepStrictEqual({
					reloaded: await reloading,
					reloadCalls: viewFactory.views[0].rawWebContents
						.reloadCalls.length,
					profile: (protocolMainService.objectUrls[0]
						.value as INativeWindowConfiguration).profiles.profile.id,
				}, {
					reloaded: HucodeHostedShellOperationOutcome.Unavailable,
					reloadCalls: 0,
					profile: 'first',
				});
			});

		test('workspace reload abandons a refresh after a renderer crash',
			async () => {
				const alpha = createWorktree('reload-crash');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(alpha);
				const reloading = controller.reloadWorkspace();
				const statCall = await heldStat.next(alpha);
				viewFactory.views[0].rawWebContents.emit('render-process-gone');
				statCall.release();
				await reloading;

				assert.deepStrictEqual({
					reloadCalls: viewFactory.views[0].rawWebContents
						.reloadCalls.length,
					state: controller.getState().instances[0].state,
				}, { reloadCalls: 0, state: 'crashed' });
			});

		test('repeated closes of an interrupted unload reload once', async () => {
			const alpha = createWorktree('alpha-concurrent-interrupted');
			const bravo = createWorktree('bravo-concurrent-interrupted');
			const heldStat = new HeldStat();
			const { controller, ipcMain, viewFactory } = createController({
				beforeUnloadTimeoutMs: 5,
				stat: heldStat.stat,
			});

			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			controller.notifyHostedWorkspaceReady('instance-1');
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			controller.notifyHostedWorkspaceReady('instance-2');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			const hostedWebContents = viewFactory.views[0].rawWebContents;
			hostedWebContents.autoBeforeUnloadReply = false;
			hostedWebContents.autoPreparationRollbackReply = false;

			const closings = [
				controller.closeWorkspace('instance-1'),
				controller.closeWorkspace('instance-1'),
			];
			for (let attempt = 0; attempt < 100 &&
				hostedWebContents.sent.length < 1; attempt++) {
				await timeout(0);
			}
			const beforeUnloads = hostedWebContents.sent.map(
				item => item.request as { okChannel: string }
			);
			assert.strictEqual(beforeUnloads.length, 1);
			await controller.openAdmittedWorkspace(bravo, 'project-bravo');
			await controller.openAdmittedWorkspace(alpha, 'project-alpha');
			heldStat.hold(alpha);
			for (const beforeUnload of beforeUnloads) {
				ipcMain.emitReply(beforeUnload.okChannel);
			}
			const statCall = await heldStat.next(alpha);
			statCall.release();
			assert.deepStrictEqual(await Promise.all(closings), [false, false]);

			assert.deepStrictEqual({
				reloadCalls: hostedWebContents.reloadCalls.length,
				state: controller.getState().instances.find(instance =>
					instance.instanceId === 'instance-1'
				)?.state,
			}, { reloadCalls: 1, state: 'loading' });
		});

		test('workspace reload abandons a refresh after a document navigation',
			async () => {
				const alpha = createWorktree('reload-navigation');
				const defaultProfile = createProfile('default', [], true);
				const firstProfile = createProfile('first', [URI.file(alpha)]);
				const secondProfile = createProfile('second');
				const heldStat = new HeldStat();
				const {
					controller,
					protocolMainService,
					viewFactory,
					workspaceProfileOverrides,
				} = createController({
					profiles: [defaultProfile, firstProfile, secondProfile],
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(alpha);
				const reloading = controller.reloadWorkspace();
				const statCall = await heldStat.next(alpha);
				viewFactory.views[0].rawWebContents.startNavigation(false, true);
				workspaceProfileOverrides.set(
					URI.file(alpha).toString(),
					secondProfile
				);
				statCall.release();
				await reloading;

				assert.deepStrictEqual({
					reloadCalls: viewFactory.views[0].rawWebContents
						.reloadCalls.length,
					profile: (protocolMainService.objectUrls[0]
						.value as INativeWindowConfiguration).profiles.profile.id,
				}, { reloadCalls: 0, profile: 'first' });
			});

		test('interrupted-unload reload abandons a refresh after a document navigation and can retry',
			async () => {
				const alpha = createWorktree('interrupted-navigation');
				const heldStat = new HeldStat();
				const { controller, ipcMain, viewFactory } = createController({
					beforeUnloadTimeoutMs: 5,
					stat: heldStat.stat,
				});
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				const hostedWebContents = viewFactory.views[0].rawWebContents;
				hostedWebContents.autoBeforeUnloadReply = false;
				hostedWebContents.autoPreparationRollbackReply = false;
				// A self-close superseded by a new connection, not by a
				// reactivation, needs a reload in the same lifecycle generation.
				const interruptSelfClose = async () => {
					const binding = controller.acquireHostedShellBinding(1)!;
					const sentBefore = hostedWebContents.sent.length;
					const closing = controller.closeHostedShellSelf(binding);
					for (let attempt = 0; attempt < 100 &&
						hostedWebContents.sent.length <= sentBefore; attempt++) {
						await timeout(0);
					}
					const beforeUnload = hostedWebContents.sent[sentBefore]
						.request as { okChannel: string };
					controller.acquireHostedShellBinding(1);
					ipcMain.emitReply(beforeUnload.okChannel);
					return closing;
				};

				heldStat.hold(alpha);
				const firstClose = interruptSelfClose();
				const statCall = await heldStat.next(alpha);
				hostedWebContents.startNavigation(false, true);
				statCall.release();
				const abandoned = {
					closed: await firstClose,
					reloadCalls: hostedWebContents.reloadCalls.length,
				};
				const retried = {
					closed: await interruptSelfClose(),
					reloadCalls: hostedWebContents.reloadCalls.length,
				};

				assert.deepStrictEqual({ abandoned, retried }, {
					abandoned: { closed: false, reloadCalls: 0 },
					// The abandoned refresh reset its claim, so a later
					// interruption in the same generation reloads.
					retried: { closed: false, reloadCalls: 1 },
				});
			});

		test('workspace reload survives a same-document shell reconnection',
			async () => {
				const alpha = createWorktree('reload-reconnection');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				const binding = controller.acquireHostedShellBinding(1)!;
				heldStat.hold(alpha);
				const reloading = controller.reloadWorkspace();
				const statCall = await heldStat.next(alpha);
				// The same document drops and re-acquires its shell port.
				controller.releaseHostedShellBinding(binding);
				controller.acquireHostedShellBinding(1);
				statCall.release();
				await reloading;

				assert.strictEqual(
					viewFactory.views[0].rawWebContents.reloadCalls.length,
					1
				);
			});

		test('workspace reload survives a reactivation of the same workbench',
			async () => {
				const alpha = createWorktree('reload-reactivation');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				heldStat.hold(alpha);
				const reloading = controller.reloadWorkspace();
				const statCall = await heldStat.next(alpha);
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				statCall.release();
				await reloading;

				assert.strictEqual(
					viewFactory.views[0].rawWebContents.reloadCalls.length,
					1
				);
			});

		test('hosted self reload survives a reactivation of the same workbench',
			async () => {
				const alpha = createWorktree('self-reload-reactivation');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				const binding = controller.acquireHostedShellBinding(1)!;
				heldStat.hold(alpha);
				const reloading = controller.reloadHostedShellSelf(binding);
				const statCall = await heldStat.next(alpha);
				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				statCall.release();

				assert.deepStrictEqual({
					reloaded: await reloading,
					reloadCalls: viewFactory.views[0].rawWebContents
						.reloadCalls.length,
				}, { reloaded: HucodeHostedShellOperationOutcome.Accepted, reloadCalls: 1 });
			});

		test('active profile query uses the attach-time workspace identity',
			async () => {
				const alpha = createWorktree('profile-after-delete');
				const defaultProfile = createProfile('default', [], true);
				const firstProfile = createProfile('first', [URI.file(alpha)]);
				const { controller } = createController({
					profiles: [defaultProfile, firstProfile],
				});

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				rmSync(alpha, { recursive: true, force: true });

				assert.strictEqual(
					controller.getActiveWorkspaceProfile()?.id,
					'first'
				);
			});

		test('active profile query is undefined before a restore attaches',
			async () => {
				const scratch = createWorktree('profile-restore-pending');
				const defaultProfile = createProfile('default', [], true);
				const firstProfile = createProfile('first', [URI.file(scratch)]);
				const heldStat = new HeldStat();
				heldStat.hold(scratch);
				const { controller } = createController({
					activeWorktreePath: scratch,
					retainedWorkbenches: [retainedRecord('pending', scratch)],
					profiles: [defaultProfile, firstProfile],
					stat: heldStat.stat,
				});

				const restoring = controller.ensureRestored();
				const statCall = await heldStat.next(scratch);
				const pending = {
					activeState: controller.getState().instances.find(
						instance => instance.instanceId ===
							controller.getState().activeInstanceId
					)?.state,
					profile: controller.getActiveWorkspaceProfile()?.id,
				};
				statCall.release();
				await restoring;

				assert.deepStrictEqual({
					pending,
					attachedProfile: controller.getActiveWorkspaceProfile()?.id,
				}, {
					pending: { activeState: 'restore-pending', profile: undefined },
					attachedProfile: 'first',
				});
			});

		suite('closing the row of a waiting open', () => {
			/** Creates a controller with one retained row that is not running. */
			function createRow(
				name: string,
				options: Parameters<typeof createController>[0] = {}
			) {
				const folder = createWorktree(name);
				const heldStat = new HeldStat();
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const created = createController({
					ids: ['record', 'instance-1', 'instance-2', 'instance-3'],
					ownershipCoordinator,
					stat: heldStat.stat,
					...options,
				});
				created.controller.retainWorkbench(URI.file(folder));
				return { ...created, folder, heldStat, ownershipCoordinator };
			}

			function rows(controller: ResidentHostedWorkspacesController) {
				const state = controller.getState();
				return {
					retained: retainedStatus(controller),
					instances: state.instances.map(instance => ({
						path: basename(instance.worktreePath),
						state: instance.state,
					})),
				};
			}

			function catalog(
				workbenches: readonly { readonly id: string; readonly path: string }[],
				projectPath?: string
			): ProjectCatalogSnapshot {
				return {
					epoch: 'test',
					revision: 1,
					projects: projectPath === undefined ? [] : [{
						id: 'project',
						label: 'Project',
						rootUri: URI.file(projectPath),
						pinned: false,
						order: 0,
						worktreeState: 'current',
						worktrees: [],
					}],
					workbenches: workbenches.map((workbench, order) => ({
						id: workbench.id,
						folderUri: URI.file(workbench.path),
						order,
					})),
				};
			}

			for (const outcome of ['existing', 'missing', 'EIO'] as const) {
				test(`a dismissal drops an open during its folder check (${outcome})`,
					async () => {
						const { controller, folder, heldStat, ownershipCoordinator, viewFactory } =
							createRow(`dismissed-${outcome}`);
						heldStat.hold(folder);
						const open = controller.openAdmittedWorkspace(folder);
						const statCall = await heldStat.next(folder);

						await controller.dismissRetainedWorkbench('record');
						if (outcome === 'EIO') {
							statCall.fail('EIO');
						} else {
							if (outcome === 'missing') {
								rmSync(folder, { recursive: true, force: true });
							}
							statCall.release();
						}
						const result = await open.catch(error => error.code);

						assert.deepStrictEqual({
							result,
							...rows(controller),
							views: viewFactory.views.length,
							owners: ownershipCoordinator.snapshot(),
						}, {
							result: true,
							retained: [],
							instances: [],
							views: 0,
							owners: [],
						});
					});
			}

			test('a failing folder check still rejects a current open', async () => {
				const { controller, folder, heldStat } = createRow('current-eio');
				heldStat.hold(folder);
				const open = controller.openAdmittedWorkspace(folder);
				(await heldStat.next(folder)).fail('EIO');

				await assert.rejects(open, { code: 'EIO' });
			});

			for (const order of ['older first', 'newer first'] as const) {
				test(`an open after the dismissal is not dropped (${order})`,
					async () => {
						const { controller, folder, heldStat, viewFactory } =
							createRow(`reopened-${order}`);
						heldStat.hold(folder, 2);
						const older = controller.openAdmittedWorkspace(folder);
						const olderStat = await heldStat.next(folder);
						await controller.dismissRetainedWorkbench('record');
						const newer = controller.openAdmittedWorkspace(folder);
						const newerStat = await heldStat.next(folder);

						if (order === 'older first') {
							olderStat.release();
							await older;
							assert.deepStrictEqual({
								...rows(controller),
								views: viewFactory.views.length,
							}, { retained: [], instances: [], views: 0 });
							newerStat.release();
						} else {
							newerStat.release();
							await newer;
							olderStat.release();
						}
						await Promise.all([older, newer]);

						assert.deepStrictEqual({
							...rows(controller),
							views: viewFactory.views.length,
						}, {
							retained: [
								{ desiredState: 'loaded', folderStatus: undefined },
							],
							instances: [{ path: basename(folder), state: 'loading' }],
							views: 1,
						});
					});
			}

			test('unloading a dormant row drops an open during its folder check',
				async () => {
					const folder = createWorktree('dormant-unloaded');
					const heldStat = new HeldStat();
					const { controller, viewFactory } = createController({
						restorePolicy: 'none',
						retainedWorkbenches: [retainedRecord('record', folder)],
						stat: heldStat.stat,
					});
					await controller.ensureRestored();
					assert.deepStrictEqual(rows(controller).instances, [
						{ path: basename(folder), state: 'dormant' },
					]);
					heldStat.hold(folder);
					const open = controller.openAdmittedWorkspace(folder);
					const statCall = await heldStat.next(folder);

					await controller.unloadRetainedWorkbench('record');
					statCall.release();
					await open;

					assert.deepStrictEqual({
						...rows(controller),
						views: viewFactory.views.length,
					}, {
						retained: [
							{ desiredState: 'unloaded', folderStatus: undefined },
						],
						instances: [],
						views: 0,
					});
				});

			/** Holds one open while a second one starts the workbench. */
			async function openWithEarlierOpenHeld(name: string) {
				const row = createRow(name);
				const { controller, folder, heldStat } = row;
				heldStat.hold(folder);
				const earlier = controller.openAdmittedWorkspace(folder);
				const statCall = await heldStat.next(folder);
				await controller.openAdmittedWorkspace(folder);
				controller.notifyHostedWorkspaceReady('instance-1');
				return { ...row, earlier, statCall };
			}

			test('suspending a row drops an earlier open', async () => {
				const { controller, earlier, folder, statCall } =
					await openWithEarlierOpenHeld('suspended');

				await controller.suspendWorkspace('instance-1');
				statCall.release();
				await earlier;

				assert.deepStrictEqual(rows(controller).instances, [
					{ path: basename(folder), state: 'dormant' },
				]);
			});

			for (const dropsWaitingOpens of [true, false]) {
				test(`closing a workbench ${dropsWaitingOpens ? 'for the user drops' : 'for a transfer keeps'} an earlier open`,
					async () => {
						const { controller, earlier, folder, statCall } =
							await openWithEarlierOpenHeld(`closed-${dropsWaitingOpens}`);

						assert.strictEqual(await controller.closeWorkspace(
							'instance-1',
							dropsWaitingOpens
						), true);
						statCall.release();
						await earlier;

						assert.deepStrictEqual(rows(controller), {
							retained: [{
								desiredState: dropsWaitingOpens ? 'unloaded' : 'loaded',
								folderStatus: undefined,
							}],
							instances: dropsWaitingOpens
								? []
								: [{ path: basename(folder), state: 'loading' }],
						});
					});
			}

			for (const dropsWaitingOpens of [true, false]) {
				test(`a hosted close ${dropsWaitingOpens ? 'for the user drops' : 'for a transfer keeps'} an earlier open`,
					async () => {
						const { controller, earlier, folder, statCall } =
							await openWithEarlierOpenHeld(`hosted-closed-${dropsWaitingOpens}`);
						const binding = controller.acquireHostedShellBinding(1)!;

						assert.strictEqual(await controller.closeHostedShellSelf(
							binding,
							dropsWaitingOpens
						), true);
						statCall.release();
						await earlier;

						assert.deepStrictEqual(rows(controller), {
							retained: [{
								desiredState: dropsWaitingOpens ? 'unloaded' : 'loaded',
								folderStatus: undefined,
							}],
							instances: dropsWaitingOpens
								? []
								: [{ path: basename(folder), state: 'loading' }],
						});
					});
			}

			test('a vetoed dismissal keeps an earlier open', async () => {
				const { controller, earlier, folder, ipcMain, statCall, viewFactory } =
					await openWithEarlierOpenHeld('vetoed');
				const { rawWebContents } = viewFactory.views[0];
				rawWebContents.autoBeforeUnloadReply = false;
				rawWebContents.sendHook = (channel, request) => {
					if (channel === 'vscode:onBeforeUnload') {
						const { cancelChannel } = request as { cancelChannel: string };
						queueMicrotask(() => ipcMain.emitReply(cancelChannel));
					}
					return false;
				};

				await controller.dismissRetainedWorkbench('record');
				assert.deepStrictEqual(rows(controller).instances, [
					{ path: basename(folder), state: 'active' },
				]);
				// A dropped open would not report the failed folder check.
				statCall.fail('EIO');
				await assert.rejects(earlier, { code: 'EIO' });
			});

			test('a dismissal in another window drops an open', async () => {
				const folder = createWorktree('dismissed-elsewhere');
				const heldStat = new HeldStat();
				const { controller, viewFactory } = createController({
					stat: heldStat.stat,
				});
				await controller.ensureRestored();
				controller.synchronizeGlobalWorkbenchCatalog(
					catalog([{ id: 'global', path: folder }])
				);
				heldStat.hold(folder);
				const open = controller.openAdmittedWorkspace(folder);
				const statCall = await heldStat.next(folder);

				controller.synchronizeGlobalWorkbenchCatalog(catalog([]));
				statCall.release();
				await open;

				assert.deepStrictEqual({
					...rows(controller),
					views: viewFactory.views.length,
				}, { retained: [], instances: [], views: 0 });
			});

			test('a row kept for this session keeps its open', async () => {
				const folder = createWorktree('session-only');
				const heldStat = new HeldStat();
				const { controller } = createController({
					restorePolicy: 'none',
					retainedWorkbenches: [retainedRecord('global', folder)],
					stat: heldStat.stat,
				});
				await controller.ensureRestored();
				controller.synchronizeGlobalWorkbenchCatalog(
					catalog([{ id: 'global', path: folder }])
				);
				heldStat.hold(folder);
				const open = controller.openAdmittedWorkspace(folder);
				const statCall = await heldStat.next(folder);

				controller.synchronizeGlobalWorkbenchCatalog(catalog([]));
				assert.strictEqual(
					controller.getState().retainedWorkbenches?.[0].sessionOnly,
					true
				);
				statCall.release();
				await open;

				assert.deepStrictEqual(rows(controller).instances, [
					{ path: basename(folder), state: 'loading' },
				]);
			});

			test('promoting a row to a project worktree keeps its open', async () => {
				const folder = createWorktree('promoted');
				const heldStat = new HeldStat();
				const { controller } = createController({ stat: heldStat.stat });
				await controller.ensureRestored();
				controller.synchronizeGlobalWorkbenchCatalog(
					catalog([{ id: 'global', path: folder }])
				);
				heldStat.hold(folder);
				const open = controller.openAdmittedWorkspace(folder);
				const statCall = await heldStat.next(folder);

				controller.synchronizeGlobalWorkbenchCatalog(catalog([], folder));
				statCall.release();
				await open;

				assert.deepStrictEqual({
					retained: controller.getState().retainedWorkbenches,
					projectIds: controller.getState().instances.map(
						instance => instance.projectId
					),
				}, { retained: [], projectIds: ['project'] });
			});

			for (const settlement of ['released', 'published'] as const) {
				for (const action of ['dismiss', 'unload'] as const) {
					test(`${action} drops an open that waits for another owner (${settlement})`,
						async () => {
							const { controller, folder, ownershipCoordinator, viewFactory } =
								createRow(`waiting-${action}-${settlement}`);
							const other = ownershipCoordinator.reserve(
								resolvedPath(folder),
								{ kind: 'regular', windowId: 42 }
							);
							assert.ok(other.kind === 'reserved');
							let beforeCreateCalls = 0;
							const open = controller.openAdmittedWorkspace(
								folder,
								undefined,
								undefined,
								undefined,
								async () => { beforeCreateCalls++; }
							);
							await drainMicrotasks();
							assert.strictEqual(
								retainedStatus(controller)?.[0].desiredState,
								'loaded'
							);

							if (action === 'dismiss') {
								await controller.dismissRetainedWorkbench('record');
							} else {
								await controller.unloadRetainedWorkbench('record');
							}
							const closed = controller.getState().retainedWorkbenches;
							if (settlement === 'released') {
								ownershipCoordinator.release(other.reservation);
							} else {
								ownershipCoordinator.publish(other.reservation);
							}

							assert.deepStrictEqual({
								result: await open,
								beforeCreateCalls,
								retained: controller.getState().retainedWorkbenches,
								instances: controller.getState().instances,
								views: viewFactory.views.length,
								owners: ownershipCoordinator.snapshot().map(
									ownership => ownership.owner.kind
								),
							}, {
								result: true,
								beforeCreateCalls: 0,
								retained: closed,
								instances: [],
								views: 0,
								owners: settlement === 'released' ? [] : ['regular'],
							});
						});
				}
			}

			test('a dismissal drops an open during its last step before creation',
				async () => {
					const { controller, folder, ownershipCoordinator, viewFactory } =
						createRow('dismissed-before-create');
					const reached = new DeferredPromise<void>();
					const release = new DeferredPromise<void>();
					const checks: (boolean | undefined)[] = [];
					const open = controller.openAdmittedWorkspace(
						folder,
						undefined,
						undefined,
						undefined,
						async canApply => {
							checks.push(canApply?.());
							void reached.complete();
							await release.p;
							checks.push(canApply?.());
						}
					);
					await reached.p;

					await controller.dismissRetainedWorkbench('record');
					void release.complete();

					assert.deepStrictEqual({
						result: await open,
						checks,
						...rows(controller),
						views: viewFactory.views.length,
						owners: ownershipCoordinator.snapshot(),
					}, {
						result: true,
						checks: [true, false],
						retained: [],
						instances: [],
						views: 0,
						owners: [],
					});
				});

			test('a dismissal that aborts the page load reports no error',
				async () => {
					const load = new DeferredPromise<void>();
					const { controller, folder, heldStat, viewFactory } =
						createRow('dismissed-while-loading', {
							loadUrlPromises: [load.p],
						});
					heldStat.hold(folder);
					const open = controller.openAdmittedWorkspace(folder);
					(await heldStat.next(folder)).release();
					await drainMicrotasks();
					assert.strictEqual(viewFactory.views.length, 1);

					await controller.dismissRetainedWorkbench('record');
					void load.error(new Error('ERR_FAILED'));
					const result = await open.catch(error => error.message);

					assert.deepStrictEqual(
						{ result, ...rows(controller) },
						{ result: true, retained: [], instances: [] }
					);
				});

			for (const wait of ['owner lookup', 'folder check'] as const) {
				test(`a dismissal drops a hosted navigation during its ${wait}`,
					async () => {
						const caller = createWorktree(`navigation-caller-${wait}`);
						const lookupStarted = new DeferredPromise<void>();
						const lookup = new DeferredPromise<void>();
						const { controller, folder, heldStat, lastActiveWorktreePathCalls } =
							createRow(`navigation-target-${wait}`, {
								normalWindowLookup: async () => {
									void lookupStarted.complete();
									await lookup.p;
								},
							});
						await controller.openAdmittedWorkspace(caller, 'project');
						controller.notifyHostedWorkspaceReady('instance-1');
						const binding = controller.acquireHostedShellBinding(1)!;
						if (wait === 'folder check') {
							heldStat.hold(folder);
							void lookup.complete();
						}
						const navigation = controller.navigateHostedShellToFolder(
							binding,
							{ folderUri: URI.file(folder).toJSON() },
							{ isCurrentAndActiveVisible: async () => true }
						);
						await lookupStarted.p;
						const statCall = wait === 'folder check'
							? await heldStat.next(folder)
							: undefined;

						await controller.dismissRetainedWorkbench('record');
						void lookup.complete();
						statCall?.release();

						assert.deepStrictEqual({
							outcome: await navigation,
							...rows(controller),
							lastActive: lastActiveWorktreePathCalls,
						}, {
							outcome: HucodeHostedShellOperationOutcome.Superseded,
							retained: [],
							instances: [{ path: basename(caller), state: 'active' }],
							lastActive: [],
						});
					});
			}
		});
	});
	suite('unsaved edits', () => {
		interface IPreparation {
			readonly reason: UnloadReason;
			readonly preparationId: string;
			readonly okChannel: string;
			readonly cancelChannel: string;
		}

		type Harness = ReturnType<typeof createController>;

		async function openWorkbenches(
			harness: Harness,
			...names: string[]
		): Promise<string[]> {
			const paths: string[] = [];
			for (const [index, name] of names.entries()) {
				const path = createWorktree(name);
				paths.push(path);
				await harness.controller.openAdmittedWorkspace(path, `project-${name}`);
				harness.controller.notifyHostedWorkspaceReady(
					`instance-${index + 1}`
				);
			}
			return paths;
		}

		/** Leaves before-unload requests to the test and hands them out in order. */
		function holdPreparations(harness: Harness, viewIndex: number) {
			const held: IPreparation[] = [];
			const waiting: DeferredPromise<IPreparation>[] = [];
			const webContents = harness.viewFactory.views[viewIndex].rawWebContents;
			webContents.sendHook = (channel, request) => {
				if (channel !== 'vscode:onBeforeUnload') {
					return false;
				}
				const waiter = waiting.shift();
				if (waiter) {
					void waiter.complete(request as IPreparation);
				} else {
					held.push(request as IPreparation);
				}
				return true;
			};
			return {
				webContents,
				get asked() { return held.length > 0; },
				next(): Promise<IPreparation> {
					const preparation = held.shift();
					if (preparation) {
						return Promise.resolve(preparation);
					}
					const waiter = new DeferredPromise<IPreparation>();
					waiting.push(waiter);
					return waiter.p;
				},
				accept: (preparation: IPreparation) =>
					harness.ipcMain.emitReply(preparation.okChannel),
				veto: (preparation: IPreparation) =>
					harness.ipcMain.emitReply(preparation.cancelChannel),
			};
		}

		const channelsOf = (harness: Harness, viewIndex: number) =>
			harness.viewFactory.views[viewIndex].rawWebContents.sent.map(
				item => item.channel.substring('vscode:'.length)
			);
		const statesOf = (harness: Harness) => Object.fromEntries(
			harness.controller.getState().instances.map(instance =>
				[basename(instance.worktreePath), instance.state])
		);
		const backupPathsOf = (harness: Harness) =>
			harness.protocolMainService.objectUrls.map(objectUrl =>
				(objectUrl.value as INativeWindowConfiguration).backupPath);

		/**
		 * Lets workbenches acknowledge a rollback, for which no operation waits.
		 * The fake schedules its reply before this timer.
		 */
		const rollbacksAcknowledged = () => timeout(0);

		test('a workbench keeps the backup folder of its worktree', async () => {
			const harness = createController();
			const [alpha] = await openWorkbenches(harness, 'alpha');
			const afterOpen = backupPathsOf(harness);
			await harness.controller.reloadWorkspace();
			harness.controller.notifyHostedWorkspaceReady('instance-1');
			const afterReload = backupPathsOf(harness);
			harness.viewFactory.views[0].rawWebContents.emit(
				'render-process-gone'
			);
			await harness.controller.openAdmittedWorkspace(alpha, 'project-alpha');

			assert.deepStrictEqual({
				afterOpen,
				afterReload,
				afterCrash: backupPathsOf(harness),
			}, {
				afterOpen: ['/backups/alpha'],
				afterReload: ['/backups/alpha'],
				afterCrash: ['/backups/alpha', '/backups/alpha'],
			});
		});

		test('a reload prepares, refreshes, shuts down and then reloads', async () => {
			for (const entryPoint of ['shell', 'self'] as const) {
				const log: string[] = [];
				const harness = createController({
					stat: async path => {
						log.push('refresh');
						return statSync(path);
					},
				});
				await openWorkbenches(harness, `alpha-${entryPoint}`);
				const webContents = harness.viewFactory.views[0].rawWebContents;
				webContents.sendHook = (channel, request) => {
					log.push(`${channel.substring('vscode:'.length)}:` +
						(request as { reason: UnloadReason }).reason);
					return false;
				};
				log.length = 0;
				webContents.reloadHook = () => log.push('reload');

				const outcome = entryPoint === 'shell'
					? await harness.controller.reloadWorkspace()
					: await harness.controller.reloadHostedShellSelf(
						harness.controller.acquireHostedShellBinding(1)!
					);

				assert.deepStrictEqual({ log, outcome, states: statesOf(harness) }, {
					log: [
						`onBeforeUnload:${UnloadReason.RELOAD}`,
						'refresh',
						`onWillUnload:${UnloadReason.RELOAD}`,
						'reload',
					],
					outcome: entryPoint === 'self'
						? HucodeHostedShellOperationOutcome.Accepted
						: undefined,
					states: { [`alpha-${entryPoint}`]: 'loading' },
				});
			}
		});

		test('a reload by id reaches only that loaded workbench', async () => {
			const harness = createController();
			const [alpha] = await openWorkbenches(harness, 'alpha', 'bravo');
			const reloads = () => harness.viewFactory.views.map(
				view => view.rawWebContents.reloadCalls.length
			);
			const seen: Record<string, unknown> = {};
			for (const [name, instanceId] of [
				['background', 'instance-1'],
				['still loading', 'instance-1'],
				['unknown', 'instance-9'],
				['active', 'instance-2'],
			]) {
				await harness.controller.reloadWorkspace(instanceId);
				seen[name] = [reloads(), statesOf(harness)];
			}
			harness.controller.notifyHostedWorkspaceReady('instance-1');
			harness.controller.notifyHostedWorkspaceReady('instance-2');
			await harness.controller.suspendWorkspace('instance-1');
			const suspended = harness.controller.getState().instances.find(
				instance => instance.worktreePath === alpha
			)!;
			await harness.controller.reloadWorkspace(suspended.instanceId);
			seen.suspended = [reloads(), statesOf(harness)];

			assert.deepStrictEqual(seen, {
				background: [[1, 0], { alpha: 'loading', bravo: 'active' }],
				'still loading': [[1, 0], { alpha: 'loading', bravo: 'active' }],
				unknown: [[1, 0], { alpha: 'loading', bravo: 'active' }],
				active: [[1, 1], { alpha: 'loading', bravo: 'loading' }],
				suspended: [[1, 1], { alpha: 'dormant', bravo: 'active' }],
			});
		});

		test('a reload by id that arrives while the workbench loads is dropped',
			async () => {
				const harness = createController();
				await openWorkbenches(harness, 'alpha', 'bravo');
				const { controller } = harness;
				await controller.reloadWorkspace('instance-1');
				const held = holdPreparations(harness, 1);
				const suspending = controller.suspendWorkspace('instance-2');
				const preparation = await held.next();

				// The suspend holds back every operation that is queued now.
				const whileLoading = controller.reloadWorkspace('instance-1');
				controller.notifyHostedWorkspaceReady('instance-1');
				const loaded = statesOf(harness);
				held.accept(preparation);
				await Promise.all([suspending, whileLoading]);

				assert.deepStrictEqual({
					loaded,
					states: statesOf(harness),
					reloads: harness.viewFactory.views[0].rawWebContents
						.reloadCalls.length,
				}, {
					loaded: { alpha: 'loaded', bravo: 'active' },
					states: { alpha: 'active', bravo: 'dormant' },
					reloads: 1,
				});
			});

		test('a vetoed or failed reload keeps the workbench running', async () => {
			const harness = createController();
			const [alpha] = await openWorkbenches(harness, 'alpha');
			const held = holdPreparations(harness, 0);
			const binding = harness.controller.acquireHostedShellBinding(1)!;

			const cancelling = harness.controller.reloadHostedShellSelf(binding);
			held.veto(await held.next());
			const cancelled = await cancelling;
			const failed = harness.controller.reloadHostedShellSelf(binding);
			const preparation = await held.next();
			rmSync(alpha, { recursive: true });
			held.accept(preparation);

			assert.deepStrictEqual({
				outcomes: [cancelled, await failed],
				channels: channelsOf(harness, 0),
				reloads: held.webContents.reloadCalls.length,
				states: statesOf(harness),
			}, {
				outcomes: [
					HucodeHostedShellOperationOutcome.Superseded,
					HucodeHostedShellOperationOutcome.Unavailable,
				],
				channels: [
					'onBeforeUnload',
					'onBeforeUnload',
					'onShutdownPreparationAbandoned',
				],
				reloads: 0,
				states: { alpha: 'active' },
			});
			await rollbacksAcknowledged();
		});

		test('reloading a crashed workbench skips the handshake and revives it',
			async () => {
				const scratch = createWorktree('scratch');
				const harness = createController();
				await harness.controller.retainAndOpenAdmittedWorkbench(
					URI.file(scratch)
				);
				const { instanceId } = harness.controller.getState().instances[0];
				harness.controller.notifyHostedWorkspaceReady(instanceId);
				const { rawWebContents } = harness.viewFactory.views[0];
				rawWebContents.emit('render-process-gone');
				const crashed = statesOf(harness);
				await harness.controller.reloadWorkspace();
				harness.controller.notifyHostedWorkspaceReady(instanceId);

				assert.deepStrictEqual({
					crashed,
					channels: channelsOf(harness, 0),
					reloads: rawWebContents.reloadCalls.length,
					states: statesOf(harness),
					visible: harness.controller.getState().instances[0].visible,
					retained: harness.controller.getState().retainedWorkbenches
						?.map(record => record.desiredState),
				}, {
					crashed: { scratch: 'crashed' },
					channels: [],
					reloads: 1,
					states: { scratch: 'active' },
					visible: true,
					retained: ['loaded'],
				});
			}
		);

		test('an unresponsive reload asks, and Reload Anyway replaces the process',
			async () => {
				for (const reloadAnyway of [false, true]) {
					const harness = createController({
						beforeUnloadTimeoutMs: 5,
						confirmUnresponsive: async () => reloadAnyway,
					});
					const [alpha] = await openWorkbenches(
						harness,
						`alpha-${reloadAnyway}`
					);
					const { rawWebContents } = harness.viewFactory.views[0];
					rawWebContents.autoPingReply = false;
					rawWebContents.sendHook = () => true;
					await harness.controller.reloadWorkspace();

					assert.deepStrictEqual({
						requests: harness.unresponsiveRequests,
						channels: channelsOf(harness, 0),
						crashes:
							rawWebContents.forcefullyCrashRendererCalls.length,
						reloads: rawWebContents.reloadCalls.length,
						states: Object.values(statesOf(harness)),
					}, {
						requests: [{
							worktreePath: alpha,
							reason: UnloadReason.RELOAD,
						}],
						channels: reloadAnyway
							? ['onBeforeUnload']
							: ['onBeforeUnload', 'onShutdownPreparationAbandoned'],
						crashes: reloadAnyway ? 1 : 0,
						reloads: reloadAnyway ? 1 : 0,
						states: [reloadAnyway ? 'loading' : 'active'],
					});
				}
			}
		);

		test('only a loading workbench whose code never connected ends unasked',
			async () => {
				interface ILoadingWorkbench {
					readonly controller: ResidentHostedWorkspacesController;
					readonly webContents: TestWebContents;
				}
				const navigate = ({ webContents }: ILoadingWorkbench) =>
					webContents.startNavigation(false, true);
				const connect = ({ controller, webContents }: ILoadingWorkbench) =>
					assert.ok(controller.acquireHostedShellBinding(webContents.id));
				const reload = async (workbench: ILoadingWorkbench) => {
					workbench.controller.notifyHostedWorkspaceReady('instance-1');
					await workbench.controller.reloadWorkspace();
					navigate(workbench);
				};
				const cases: Record<string, {
					readonly before?: (workbench: ILoadingWorkbench) => unknown;
					readonly whileAsking?: (workbench: ILoadingWorkbench) => void;
					readonly asked: boolean;
				}> = {
					'no sign of life': { before: navigate, asked: false },
					'connected': {
						before: workbench => {
							navigate(workbench);
							connect(workbench);
						},
						asked: true,
					},
					'connection lost': {
						before: workbench => {
							navigate(workbench);
							connect(workbench);
							const { controller, webContents } = workbench;
							controller.releaseHostedShellBinding(
								controller.acquireHostedShellBinding(webContents.id)!
							);
						},
						asked: true,
					},
					'connected before a reload': {
						before: async workbench => {
							navigate(workbench);
							connect(workbench);
							await reload(workbench);
						},
						asked: false,
					},
					'connected after a reload': {
						before: async workbench => {
							navigate(workbench);
							await reload(workbench);
							connect(workbench);
						},
						asked: true,
					},
					'connects while asked': { whileAsking: connect, asked: true },
					'answers one ping': {
						whileAsking: ({ webContents }) => webContents.replyToPing(),
						asked: true,
					},
				};
				const actual: Record<string, unknown> = {};
				const expected: Record<string, unknown> = {};
				for (const [name, { before, whileAsking, asked }] of
					Object.entries(cases)) {
					const { controller, unresponsiveRequests, viewFactory } =
						createController({ beforeUnloadTimeoutMs: 5 });
					await controller.openAdmittedWorkspace(
						createWorktree(name.replaceAll(' ', '-')),
						'project'
					);
					const webContents = viewFactory.views[0].rawWebContents;
					await before?.({ controller, webContents });
					const { state } = controller.getState().instances[0];
					webContents.autoPingReply = false;
					webContents.sendHook = channel =>
						channel === 'vscode:onBeforeUnload';
					const closing = controller.closeWorkspace();
					if (whileAsking) {
						await webContents.whenPinged(1);
						whileAsking({ controller, webContents });
					}

					actual[name] = {
						state,
						closed: await closing,
						asked: unresponsiveRequests.length,
						crashes: webContents.forcefullyCrashRendererCalls.length,
					};
					expected[name] = {
						state: 'loading',
						closed: !asked,
						asked: asked ? 1 : 0,
						crashes: asked ? 0 : 1,
					};
				}
				assert.deepStrictEqual(actual, expected);
			}
		);

		test('a loading workbench gets a request again that its page missed',
			async () => {
				const harness = createController();
				await harness.controller.openAdmittedWorkspace(
					createWorktree('alpha'),
					'project-alpha'
				);
				// The page has no listener yet, but will answer every ping.
				const held = holdPreparations(harness, 0);
				const unloading = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const missed = await held.next();
				const repeated = held.next();
				harness.controller.acquireHostedShellBinding(1);
				held.accept(await repeated);

				assert.deepStrictEqual({
					vetoed: await unloading,
					sameRequest: (await repeated).preparationId ===
						missed.preparationId,
					asked: harness.unresponsiveRequests.length,
					channels: channelsOf(harness, 0),
				}, {
					vetoed: false,
					sameRequest: true,
					asked: 0,
					channels: ['onBeforeUnload', 'onBeforeUnload', 'onWillUnload'],
				});
			}
		);

		test('a prompt shows its workbench and reactivation keeps the operation',
			async () => {
				const harness = createController();
				const [alpha] = await openWorkbenches(harness, 'alpha', 'bravo');
				const held = holdPreparations(harness, 0);
				const activePath = () => {
					const { activeInstanceId, instances } =
						harness.controller.getState();
					return basename(instances.find(instance =>
						instance.instanceId === activeInstanceId
					)?.worktreePath ?? '');
				};

				const closing = harness.controller.closeWorkspace('instance-1');
				const preparation = await held.next();
				const beforeDialog = activePath();
				held.webContents.setDialogOpen(true);
				const withDialog = activePath();
				await harness.controller.openAdmittedWorkspace(alpha, 'project-alpha');
				held.webContents.setDialogOpen(false);
				held.accept(preparation);

				assert.deepStrictEqual({
					beforeDialog,
					withDialog,
					closed: await closing,
					states: statesOf(harness),
				}, {
					beforeDialog: 'bravo',
					withDialog: 'alpha',
					closed: true,
					states: { bravo: 'active' },
				});
			}
		);

		test('two closes ask one after the other', async () => {
			const harness = createController();
			await openWorkbenches(harness, 'alpha', 'bravo', 'charlie');
			const alpha = holdPreparations(harness, 0);
			const bravo = holdPreparations(harness, 1);

			const closings = [
				harness.controller.closeWorkspace('instance-1'),
				harness.controller.closeWorkspace('instance-2'),
			];
			const first = await alpha.next();
			const bravoAskedDuringFirst = bravo.asked;
			alpha.veto(first);
			bravo.accept(await bravo.next());

			assert.deepStrictEqual({
				bravoAskedDuringFirst,
				closed: await Promise.all(closings),
				states: statesOf(harness),
			}, {
				bravoAskedDuringFirst: false,
				closed: [false, true],
				states: { alpha: 'loaded', charlie: 'active' },
			});
		});

		test('a workbench can open and become ready during a long prompt',
			async () => {
				const harness = createController();
				await openWorkbenches(harness, 'alpha');
				const held = holdPreparations(harness, 0);
				const closing = harness.controller.closeWorkspace('instance-1');
				const preparation = await held.next();

				await harness.controller.openAdmittedWorkspace(
					createWorktree('bravo'),
					'project-bravo'
				);
				harness.controller.notifyHostedWorkspaceReady('instance-2');
				const published = harness.stateChanges.at(-1)?.instances.map(
					({ state }) => state
				);
				held.veto(preparation);
				await closing;

				assert.deepStrictEqual({ published, states: statesOf(harness) }, {
					published: ['active', 'loaded'],
					states: { alpha: 'loaded', bravo: 'active' },
				});
			}
		);

		test('a vetoed window unload rolls back and keeps everything usable',
			async () => {
				const harness = createController();
				const [alpha, bravo] = await openWorkbenches(
					harness,
					'alpha',
					'bravo',
					'charlie'
				);
				const restoreEntries = structuredClone(
					harness.window.config?.omniResidentWorkspaces
				);
				const charlieHeld = holdPreparations(harness, 2);
				const alphaHeld = holdPreparations(harness, 0);

				const unloading = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const charliePreparation = await charlieHeld.next();
				const alphaAskedEarly = alphaHeld.asked;
				charlieHeld.accept(charliePreparation);
				const alphaPreparation = await alphaHeld.next();
				alphaHeld.webContents.setDialogOpen(true);
				// Nothing else may start, and nothing may wait for the prompt.
				await harness.controller.openAdmittedWorkspace(bravo, 'project-bravo');
				await harness.controller.openAdmittedWorkspace(
					createWorktree('delta'),
					'project-delta'
				);
				const closedMeanwhile =
					await harness.controller.closeWorkspace('instance-2');
				await harness.controller.suspendWorkspace('instance-2');
				await harness.controller.reloadWorkspace();
				const whilePrompting = {
					states: statesOf(harness),
					restorePath: harness.window.config?.omniActiveWorktreePath,
					restoreEntries:
						harness.window.config?.omniResidentWorkspaces,
				};
				alphaHeld.veto(alphaPreparation);
				const vetoed = await unloading;
				const abandoned = charlieHeld.webContents.sent.at(-1);
				await harness.controller.openAdmittedWorkspace(bravo, 'project-bravo');

				assert.deepStrictEqual({
					alphaAskedEarly,
					closedMeanwhile,
					whilePrompting,
					vetoed,
					channels: [0, 1, 2].map(index => channelsOf(harness, index)),
					abandoned: (abandoned?.request as IPreparation).preparationId,
					views: harness.viewFactory.views.length,
					states: statesOf(harness),
				}, {
					alphaAskedEarly: false,
					closedMeanwhile: false,
					whilePrompting: {
						states: {
							alpha: 'active',
							bravo: 'loaded',
							charlie: 'loaded',
						},
						restorePath: join(alpha, '..', 'charlie'),
						restoreEntries,
					},
					vetoed: true,
					channels: [
						['onBeforeUnload'],
						[],
						['onBeforeUnload', 'onShutdownPreparationAbandoned'],
					],
					abandoned: charliePreparation.preparationId,
					views: 3,
					states: { alpha: 'loaded', bravo: 'active', charlie: 'loaded' },
				});
			}
		);

		test('a window unload waits for the running operation and its veto',
			async () => {
				for (const veto of [true, false]) {
					const suffix = veto ? 'veto' : 'accept';
					const harness = createController();
					await openWorkbenches(
						harness,
						`alpha-${suffix}`,
						`bravo-${suffix}`
					);
					const held = holdPreparations(harness, 0);

					const running = harness.controller.closeWorkspace('instance-1');
					const notStarted =
						harness.controller.closeWorkspace('instance-2');
					const preparation = await held.next();
					const unloading = harness.controller.unloadAllWorkspaces(
						UnloadReason.QUIT
					);
					const notStartedResult = await notStarted;
					const bravoAsked = channelsOf(harness, 1);
					(veto ? held.veto : held.accept)(preparation);

					assert.deepStrictEqual({
						notStartedResult,
						bravoAsked,
						running: await running,
						vetoed: await unloading,
						bravo: channelsOf(harness, 1),
						states: Object.values(statesOf(harness)).sort(),
						restored: harness.window.config?.omniResidentWorkspaces
							?.map(entry => basename(entry.worktreePath)).sort(),
					}, {
						notStartedResult: false,
						bravoAsked: [],
						running: !veto,
						vetoed: veto,
						bravo: veto ? [] : ['onBeforeUnload', 'onWillUnload'],
						states: veto ? ['active', 'loaded'] : ['unloaded'],
						restored: veto
							? [`alpha-${suffix}`, `bravo-${suffix}`]
							: [`bravo-${suffix}`],
					});
				}
			}
		);

		test('Quit Anyway ends a stuck workbench without a will-unload',
			async () => {
				const harness = createController({
					beforeUnloadTimeoutMs: 5,
					confirmUnresponsive: async () => true,
				});
				await openWorkbenches(harness, 'alpha', 'bravo');
				const { rawWebContents } = harness.viewFactory.views[1];
				rawWebContents.autoPingReply = false;
				rawWebContents.sendHook = () => true;

				const vetoed = await harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);

				assert.deepStrictEqual({
					vetoed,
					reasons: harness.unresponsiveRequests.map(
						({ reason }) => reason
					),
					crashes: rawWebContents.forcefullyCrashRendererCalls.length,
					channels: [0, 1].map(index => channelsOf(harness, index)),
					closed: harness.viewFactory.views.map(view =>
						view.rawWebContents.closeCalls.length),
				}, {
					vetoed: false,
					reasons: [UnloadReason.QUIT],
					crashes: 1,
					channels: [
						['onBeforeUnload', 'onWillUnload'],
						['onBeforeUnload'],
					],
					closed: [1, 1],
				});
			}
		);

		test('a workbench that recovered under the warning continues its request',
			async () => {
				const operations = {
					close: (harness: Harness) =>
						harness.controller.closeWorkspace(),
					reload: (harness: Harness) =>
						harness.controller.reloadWorkspace(),
					quit: (harness: Harness) =>
						harness.controller.unloadAllWorkspaces(UnloadReason.QUIT),
				};
				for (const [name, run] of Object.entries(operations)) {
					for (const agrees of [true, false]) {
						const label = `${name}-${agrees}`;
						let hangs = 2;
						const harness: Harness = createController({
							beforeUnloadTimeoutMs: 5,
							confirmUnresponsive: async () => {
								// Hangs again after the first recovery.
								rawWebContents.autoPingReply = true;
								hangs--;
								return true;
							},
						});
						await openWorkbenches(harness, label);
						const { rawWebContents } = harness.viewFactory.views[0];
						rawWebContents.sendHook = (channel, request) => {
							if (channel !== 'vscode:onBeforeUnload') {
								return false;
							}
							if (hangs > 0) {
								rawWebContents.autoPingReply = false;
							} else {
								const { okChannel, cancelChannel } =
									request as IPreparation;
								queueMicrotask(() => harness.ipcMain.emitReply(
									agrees ? okChannel : cancelChannel
								));
							}
							return true;
						};
						await run(harness);

						assert.deepStrictEqual({
							asked: harness.unresponsiveRequests.length,
							crashes: rawWebContents
								.forcefullyCrashRendererCalls.length,
							channels: channelsOf(harness, 0),
							states: Object.values(statesOf(harness)),
						}, {
							asked: 2,
							crashes: 0,
							channels: [
								'onBeforeUnload',
								'onBeforeUnload',
								'onBeforeUnload',
								...(agrees ? ['onWillUnload'] : []),
							],
							states: !agrees ? ['active'] :
								name === 'reload' ? ['loading'] :
									name === 'quit' ? ['unloaded'] : [],
						}, label);
					}
				}
			}
		);

		test('a workbench that waits without a dialog is shown at quit',
			async () => {
				const harness = createController({ beforeUnloadTimeoutMs: 5 });
				await openWorkbenches(harness, 'alpha', 'bravo');
				const held = holdPreparations(harness, 0);
				const shown = () => harness.controller.getState().instances
					.filter(instance => instance.visible)
					.map(instance => basename(instance.worktreePath));

				const unloading = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const preparation = await held.next();
				const atFirst = shown();
				// The fourth ping follows the third answer.
				await held.webContents.whenPinged(4);
				const afterThreeAnswers = shown();
				held.accept(preparation);

				assert.deepStrictEqual({
					atFirst,
					afterThreeAnswers,
					vetoed: await unloading,
				}, {
					atFirst: ['bravo'],
					afterThreeAnswers: ['alpha'],
					vetoed: false,
				});
			}
		);

		test('a window unload acts only on what still holds', async () => {
			type Bravo = ReturnType<typeof holdPreparations>;
			const crash = ({ webContents }: Bravo) =>
				webContents.emit('render-process-gone');
			const navigate = ({ webContents }: Bravo) =>
				webContents.startNavigation(false, true);
			const recover = ({ webContents }: Bravo) =>
				webContents.autoPingReply = true;
			const ask = 'onBeforeUnload';
			const rollBack = 'onShutdownPreparationAbandoned';
			const end = 'onWillUnload';
			// Bravo is asked first. Something happens to it while alpha asks.
			const cases: Record<string, {
				readonly bravo: 'agrees' | 'silent';
				readonly meanwhile?: (bravo: Bravo) => unknown;
				readonly alpha: 'agrees' | 'refuses';
				readonly channels: readonly string[];
				/** Whether bravo is ended, and how often the user is asked. */
				readonly crashes?: number;
				readonly warnings?: number;
			}> = {
				'agreed': {
					bravo: 'agrees', alpha: 'agrees', channels: [ask, end],
				},
				'agreed, then ended': {
					bravo: 'agrees', meanwhile: crash, alpha: 'agrees',
					channels: [ask],
				},
				'agreed, then loaded a new document': {
					bravo: 'agrees', meanwhile: navigate, alpha: 'agrees',
					channels: [ask, ask, end],
				},
				'silent': {
					bravo: 'silent', alpha: 'agrees', channels: [ask],
					crashes: 1, warnings: 1,
				},
				'silent, then recovered': {
					bravo: 'silent', meanwhile: recover, alpha: 'agrees',
					channels: [ask, rollBack, ask, end], warnings: 1,
				},
				'silent, then ended': {
					bravo: 'silent', meanwhile: crash, alpha: 'agrees',
					channels: [ask], warnings: 1,
				},
				'agreed, then vetoed by alpha': {
					bravo: 'agrees', alpha: 'refuses', channels: [ask, rollBack],
				},
				'agreed and ended, then vetoed by alpha': {
					bravo: 'agrees', meanwhile: crash, alpha: 'refuses',
					channels: [ask],
				},
				'silent and recovered, then vetoed by alpha': {
					bravo: 'silent', meanwhile: recover, alpha: 'refuses',
					channels: [ask, rollBack], warnings: 1,
				},
			};
			const actual: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [index, [name, testCase]] of
				Object.entries(cases).entries()) {
				const harness = createController({
					beforeUnloadTimeoutMs: 5,
					confirmUnresponsive: async () => true,
				});
				await openWorkbenches(harness, `alpha-${index}`, `bravo-${index}`);
				const alpha = holdPreparations(harness, 0);
				const bravo = holdPreparations(harness, 1);
				const { webContents } = bravo;
				const silent = testCase.bravo === 'silent';
				webContents.autoPingReply = !silent;

				const unloading = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const first = await bravo.next();
				if (!silent) {
					bravo.accept(first);
				}
				const alphaPreparation = await alpha.next();
				testCase.meanwhile?.(bravo);
				const asksAgain = testCase.channels
					.filter(channel => channel === ask).length > 1;
				const second = asksAgain ? bravo.next() : undefined;
				(testCase.alpha === 'agrees'
					? alpha.accept : alpha.veto)(alphaPreparation);
				if (second) {
					bravo.accept(await second);
				}

				actual[name] = {
					vetoed: await unloading,
					channels: channelsOf(harness, 1),
					newRequest: (await second)?.preparationId !==
						first.preparationId,
					crashes: webContents.forcefullyCrashRendererCalls.length,
					warnings: harness.unresponsiveRequests.length,
				};
				expected[name] = {
					vetoed: testCase.alpha === 'refuses',
					channels: testCase.channels,
					newRequest: true,
					crashes: testCase.crashes ?? 0,
					warnings: testCase.warnings ?? 0,
				};
			}
			await rollbacksAcknowledged();
			assert.deepStrictEqual(actual, expected);
		});

		test('several silent workbenches are each asked about once', async () => {
			const harness = createController({
				beforeUnloadTimeoutMs: 5,
				confirmUnresponsive: async () => true,
			});
			await openWorkbenches(harness, 'alpha', 'bravo', 'charlie');
			const contents = harness.viewFactory.views.map(view =>
				view.rawWebContents);
			for (const webContents of contents) {
				webContents.autoPingReply = false;
				webContents.sendHook = () => true;
			}
			const vetoed = await harness.controller.unloadAllWorkspaces(
				UnloadReason.QUIT
			);

			assert.deepStrictEqual({
				vetoed,
				warnings: harness.unresponsiveRequests.length,
				crashes: contents.map(webContents =>
					webContents.forcefullyCrashRendererCalls.length),
			}, { vetoed: false, warnings: 3, crashes: [1, 1, 1] });
		});

		test('a silent workbench that connects during another prompt is asked about',
			async () => {
				const harness = createController({
					beforeUnloadTimeoutMs: 5,
					confirmUnresponsive: async () => true,
				});
				await openWorkbenches(harness, 'alpha');
				const alpha = holdPreparations(harness, 0);
				await harness.controller.openAdmittedWorkspace(
					createWorktree('loading'),
					'project-loading'
				);
				const { rawWebContents } = harness.viewFactory.views[1];
				rawWebContents.startNavigation(false, true);
				rawWebContents.autoPingReply = false;
				rawWebContents.sendHook = channel =>
					channel === 'vscode:onBeforeUnload';
				const unloading = harness.controller.unloadAllWorkspaces(
					UnloadReason.QUIT
				);
				const preparation = await alpha.next();
				const askedBefore = harness.unresponsiveRequests.length;
				harness.controller.acquireHostedShellBinding(rawWebContents.id);
				alpha.accept(preparation);

				assert.deepStrictEqual({
					vetoed: await unloading,
					asked: [askedBefore, harness.unresponsiveRequests.length],
					crashes: rawWebContents.forcefullyCrashRendererCalls.length,
				}, { vetoed: false, asked: [0, 1], crashes: 1 });
			}
		);

		test('a reload acts only on what still holds after the refresh',
			async () => {
				const ask = 'onBeforeUnload';
				const rollBack = 'onShutdownPreparationAbandoned';
				const cases = {
					'still silent': {
						recovers: false, folder: true,
						channels: [ask], crashes: 1, reloads: 1,
					},
					'recovered': {
						recovers: true, folder: true,
						channels: [ask, rollBack, ask, 'onWillUnload'],
						crashes: 0, reloads: 1,
					},
					'recovered, and the folder is gone': {
						recovers: true, folder: false,
						channels: [ask, rollBack], crashes: 0, reloads: 0,
					},
				};
				const actual: Record<string, unknown> = {};
				const expected: Record<string, unknown> = {};
				for (const [name, testCase] of Object.entries(cases)) {
					const { recovers, folder, ...result } = testCase;
					let refresh = (path: string) => statSync(path);
					const harness = createController({
						beforeUnloadTimeoutMs: 5,
						confirmUnresponsive: async () => true,
						stat: async path => refresh(path),
					});
					const [alpha] = await openWorkbenches(
						harness,
						name.replaceAll(/\W+/g, '-')
					);
					const { rawWebContents } = harness.viewFactory.views[0];
					rawWebContents.autoPingReply = false;
					rawWebContents.sendHook = channel =>
						channel === 'vscode:onBeforeUnload' &&
						!rawWebContents.autoPingReply;
					refresh = path => {
						rawWebContents.autoPingReply = recovers;
						if (!folder) {
							rmSync(alpha, { recursive: true });
						}
						return statSync(path);
					};
					await harness.controller.reloadWorkspace();

					actual[name] = {
						channels: channelsOf(harness, 0),
						crashes:
							rawWebContents.forcefullyCrashRendererCalls.length,
						reloads: rawWebContents.reloadCalls.length,
					};
					expected[name] = result;
				}
				await rollbacksAcknowledged();
				assert.deepStrictEqual(actual, expected);
			}
		);

		test('losing the renderer during a prompt completes the close', async () => {
			const harness = createController();
			await openWorkbenches(harness, 'alpha');
			const held = holdPreparations(harness, 0);
			const closing = harness.controller.closeWorkspace('instance-1');
			await held.next();
			held.webContents.emit('render-process-gone');

			assert.deepStrictEqual({
				closed: await closing,
				channels: channelsOf(harness, 0),
				states: statesOf(harness),
			}, { closed: true, channels: ['onBeforeUnload'], states: {} });
		});

		test('DOM unload handlers in a workbench cannot block it', async () => {
			const harness = createController();
			await openWorkbenches(harness, 'alpha');
			let prevented = 0;
			harness.viewFactory.views[0].rawWebContents.emit(
				'will-prevent-unload',
				{ preventDefault: () => prevented++ }
			);
			assert.strictEqual(prevented, 1);
		});
	});

	suite('window reload', () => {
		type Harness = ReturnType<typeof createController>;
		type Candidates = NonNullable<
			IResidentHostedWorkspacesControllerOptions['selectRestoreCandidates']
		>;

		/** Alpha, the active one, and Bravo are projects. Charlie is retained. */
		function createReloadHarness(
			options: Parameters<typeof createController>[0] = {},
			names: readonly ('alpha' | 'bravo' | 'charlie')[] =
				['alpha', 'bravo', 'charlie']
		) {
			const ownershipCoordinator =
				new HucodeDesktopWorkbenchOwnershipCoordinator();
			const paths = Object.fromEntries(names.map(name =>
				[name, createWorktree(name)]));
			const harness = createController({
				activeWorktreePath: paths.alpha,
				restoreEntries: names.filter(name => name !== 'charlie')
					.map((name, index) => ({
						projectId: `project-${name}`,
						worktreePath: paths[name],
						lastActiveAt: 100 - index,
					})),
				retainedWorkbenches: names.includes('charlie') ? [{
					id: 'charlie',
					folderUri: URI.file(paths.charlie).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}] : [],
				ids: Array.from({ length: 20 }, (_, index) => `id-${index + 1}`),
				restorePolicy: 'all',
				// Only the tests about the timeout may run into it.
				readyTimeoutMs: 60_000,
				ownershipCoordinator,
				...options,
			});
			return { ...harness, ownershipCoordinator, paths };
		}

		const shellOf = (harness: Harness) =>
			harness.window.win!.webContents as unknown as TestWebContents;

		const reload = (harness: Harness) =>
			harness.controller.unloadAllWorkspaces(UnloadReason.RELOAD);

		/** Swaps in the new configuration and finishes loading the new shell. */
		function finishShellLoad(
			harness: Harness,
			config: Partial<INativeWindowConfiguration> = {}
		): void {
			Object.assign(harness.window, {
				config: { ...harness.window.config, ...config },
			});
			shellOf(harness).emit('did-finish-load');
		}

		function markReady(harness: Harness): void {
			for (const instance of harness.controller.getState().instances) {
				if (instance.state === 'loading') {
					harness.controller.notifyHostedWorkspaceReady(
						instance.instanceId
					);
				}
			}
		}

		async function restore(harness: Harness): Promise<void> {
			await harness.controller.ensureRestored();
			markReady(harness);
		}

		const statesOf = (harness: Harness) => Object.fromEntries(
			harness.controller.getState().instances.map(instance =>
				[basename(instance.worktreePath), instance.state])
		);

		const idsOf = (harness: Harness) =>
			harness.controller.getState().instances
				.map(instance => instance.instanceId).toSorted();

		/** Owners in this window, which must match its instances exactly. */
		const ownersOf = (coordinator:
			HucodeDesktopWorkbenchOwnershipCoordinator) =>
			coordinator.snapshot().map(({ owner, phase }) =>
				`${owner.kind === 'hosted' ? owner.instanceId : owner.kind}:${phase}`
			).toSorted();

		/** Whether a promise settles. Only a failure uses up the deadline. */
		const settles = async (promise: Promise<unknown>): Promise<boolean> =>
			await raceTimeout(promise.then(() => true), 1000) ?? false;

		for (const { policy, states } of [
			{
				policy: 'active',
				states: { alpha: 'active', bravo: 'dormant', charlie: 'dormant' },
			}, {
				policy: 'all',
				states: { alpha: 'active', bravo: 'loaded', charlie: 'loaded' },
			}, {
				policy: 'none',
				states: { alpha: 'dormant', bravo: 'dormant', charlie: 'dormant' },
			},
		] as const) {
			test(`every reload restores the workbenches again (${policy})`,
				async () => {
					const harness = createReloadHarness({
						restorePolicy: () => policy,
					});
					await restore(harness);
					const observed = [];
					const ids = new Set(idsOf(harness));
					for (let round = 0; round < 2; round++) {
						const vetoed = await reload(harness);
						const list = structuredClone(
							harness.window.config?.omniResidentWorkspaces);
						// Releasing ownership makes every window emit its state.
						harness.controller.notifyExternalStateChanged();
						const listKept = structuredClone(
							harness.window.config?.omniResidentWorkspaces);
						finishShellLoad(harness);
						await restore(harness);
						idsOf(harness).forEach(id => ids.add(id));
						observed.push({
							vetoed,
							listed: list?.map(entry =>
								basename(entry.worktreePath)).toSorted(),
							listUnchanged:
								JSON.stringify(list) === JSON.stringify(listKept),
							states: statesOf(harness),
							owners: ownersOf(harness.ownershipCoordinator),
							expectedOwners: idsOf(harness).map(id => `${id}:live`),
						});
					}

					assert.deepStrictEqual({
						rounds: observed.map(({ expectedOwners, owners, ...rest }) => ({
							...rest,
							owned: JSON.stringify(owners) ===
								JSON.stringify(expectedOwners),
						})),
						distinctIds: ids.size,
						openViews: harness.viewFactory.views.filter(view =>
							!view.rawWebContents.isDestroyed()).length,
					}, {
						rounds: [0, 1].map(() => ({
							vetoed: false,
							listed: ['alpha', 'bravo'],
							listUnchanged: true,
							states,
							owned: true,
						})),
						distinctIds: 9,
						openViews: Object.values(states)
							.filter(state => state !== 'dormant').length,
					});
				});
		}

		test('forgets unsaved edits, which each new workbench reports itself',
			async () => {
				const harness = createReloadHarness({}, ['alpha']);
				const reports = () => harness.controller.getState().instances
					.map(instance => instance.hasUnsavedEdits);
				await restore(harness);
				const binding = harness.controller.acquireHostedShellBinding(
					harness.viewFactory.views[0].rawWebContents.id)!;
				harness.controller.publishHostedShellUnsavedEdits(binding, true);
				const beforeReload = reports();
				await reload(harness);
				finishShellLoad(harness);
				await restore(harness);

				assert.deepStrictEqual({
					beforeReload,
					latePublishAccepted: harness.controller
						.publishHostedShellUnsavedEdits(binding, true),
					afterReload: reports(),
				}, {
					beforeReload: [true],
					latePublishAccepted: false,
					afterReload: [undefined],
				});
			});

		test('waits for the configuration of the new shell document', async () => {
			const harness = createReloadHarness({}, ['alpha']);
			const delta = createWorktree('delta');
			await restore(harness);
			await reload(harness);

			// A caller from another window can come before the new shell.
			const otherCaller = harness.controller.ensureRestored();
			const open = harness.controller.openAdmittedWorkspace(
				delta,
				'project-delta'
			);
			await timeout(0);
			const viewsBeforeLoad = harness.viewFactory.views.length;
			finishShellLoad(harness, { 'disable-extensions': true });
			await Promise.all([otherCaller, open]);
			markReady(harness);

			assert.deepStrictEqual({
				viewsBeforeLoad,
				disableExtensions: harness.protocolMainService.objectUrls.map(
					objectUrl => (objectUrl.value as INativeWindowConfiguration)[
						'disable-extensions']
				),
				states: statesOf(harness),
				listeners: shellOf(harness).listenerCount('did-finish-load'),
			}, {
				viewsBeforeLoad: 1,
				disableExtensions: [undefined, true, true],
				states: { alpha: 'loaded', delta: 'active' },
				listeners: 0,
			});
		});

		test('restores only once a slow shell has loaded, although waits end',
			async () => {
				const harness = createReloadHarness({ readyTimeoutMs: 1 });
				const delta = createWorktree('delta');
				await restore(harness);
				await reload(harness);
				const list = structuredClone(
					harness.window.config?.omniResidentWorkspaces);

				// Only the bound can end the first two, because nothing loads.
				await Promise.all([
					harness.controller.ensureRestored(),
					harness.controller.openAdmittedWorkspace(delta, 'project-delta'),
				]);
				await harness.controller.openAdmittedWorkspace(
					delta,
					'project-delta'
				);
				await harness.controller.unloadRetainedWorkbench('charlie');
				const beforeLoad = {
					states: statesOf(harness),
					owners: ownersOf(harness.ownershipCoordinator),
					views: harness.viewFactory.views.length,
					listKept: JSON.stringify(list) === JSON.stringify(
						harness.window.config?.omniResidentWorkspaces),
				};

				const restoreStarted = Event.toPromise(Event.filter(
					harness.controller.onDidChangeState,
					state => state.instances.length > 0
				));
				finishShellLoad(harness, { 'disable-extensions': true });
				const startedUnasked = await settles(restoreStarted);
				await restore(harness);

				assert.deepStrictEqual({
					beforeLoad,
					startedUnasked,
					disableExtensions: harness.protocolMainService.objectUrls.map(
						objectUrl => (objectUrl.value as INativeWindowConfiguration)[
							'disable-extensions']
					),
					states: statesOf(harness),
					retained: harness.controller.getState().retainedWorkbenches?.map(
						record => [record.id, record.desiredState]),
					listeners: shellOf(harness).listenerCount('did-finish-load'),
				}, {
					beforeLoad: { states: {}, owners: [], views: 3, listKept: true },
					startedUnasked: true,
					disableExtensions: [undefined, undefined, undefined, true, true],
					states: { alpha: 'active', bravo: 'loaded' },
					retained: [['charlie', 'unloaded']],
					listeners: 0,
				});
			});

		test('stops waiting for the new shell document on disposal', async () => {
			const harness = createReloadHarness({}, ['alpha']);
			await restore(harness);
			await reload(harness);
			const waiting = harness.controller.ensureRestored();
			await timeout(0);
			harness.controller.dispose();

			assert.deepStrictEqual({
				settled: await settles(waiting),
				views: harness.viewFactory.views.length,
				owners: ownersOf(harness.ownershipCoordinator),
				listeners: shellOf(harness).listenerCount('did-finish-load'),
			}, { settled: true, views: 1, owners: [], listeners: 0 });
		});

		test('uses the current policy until the new shell sends its own',
			async () => {
				let configured: 'all' | 'none' = 'none';
				const harness = createReloadHarness({
					restorePolicy: () => configured,
				}, ['alpha', 'bravo']);
				harness.controller.setRestorePolicy('active');
				await restore(harness);
				const first = statesOf(harness);

				configured = 'all';
				await reload(harness);
				finishShellLoad(harness);
				await restore(harness);
				const fromConfiguration = statesOf(harness);

				await reload(harness);
				harness.controller.setRestorePolicy('none');
				finishShellLoad(harness);
				await restore(harness);

				assert.deepStrictEqual({
					first,
					fromConfiguration,
					fromShell: statesOf(harness),
				}, {
					first: { alpha: 'active', bravo: 'dormant' },
					fromConfiguration: { alpha: 'active', bravo: 'loaded' },
					fromShell: { alpha: 'dormant', bravo: 'dormant' },
				});
			});

		test('leaves out workbenches that the user unloaded', async () => {
			const harness = createReloadHarness();
			await restore(harness);
			const bravo = harness.controller.getState().instances.find(instance =>
				instance.worktreePath === harness.paths.bravo)!;
			await harness.controller.closeWorkspace(bravo.instanceId);
			await harness.controller.unloadRetainedWorkbench('charlie');
			await reload(harness);
			finishShellLoad(harness);
			await restore(harness);

			// Alpha closes itself while the restore still attaches Bravo.
			const heldLoad = new DeferredPromise<void>();
			const restoring = createReloadHarness({
				loadUrlPromises: [Promise.resolve(), heldLoad.p],
			}, ['alpha', 'bravo']);
			const firstRestore = restoring.controller.ensureRestored();
			await timeout(0);
			const alphaClosed = await restoring.controller.closeHostedShellSelf(
				restoring.controller.acquireHostedShellBinding(1)!
			);
			await reload(restoring);
			heldLoad.complete();
			finishShellLoad(restoring);
			await firstRestore;
			markReady(restoring);

			assert.deepStrictEqual({
				states: statesOf(harness),
				retained: harness.controller.getState().retainedWorkbenches?.map(
					record => [record.id, record.desiredState]),
				alphaClosed,
				restoring: statesOf(restoring),
			}, {
				states: { alpha: 'active' },
				retained: [['charlie', 'unloaded']],
				alphaClosed: true,
				restoring: { bravo: 'active' },
			});
		});

		/** Starts a restore of all three workbenches and holds it at one step. */
		async function holdRestoreAt(
			heldStep: 'selection' | 'stat' | 'attach',
			beforeRestore?: () => Promise<void>
		) {
			const gate = new DeferredPromise<void>();
			const reached = new DeferredPromise<void>();
			const heldStat = new HeldStat();
			if (heldStep === 'stat') {
				heldStat.hold(join(tempRoot, 'bravo'));
			}
			const select: Candidates = async candidates => {
				if (heldStep === 'selection' && !reached.isSettled) {
					void reached.complete();
					await gate.p;
				}
				return candidates.map(() => true);
			};
			const harness = createReloadHarness({
				restorePolicy: 'none',
				stat: heldStat.stat,
				selectRestoreCandidates: select,
				beforeRestore,
				loadUrlPromises: heldStep === 'attach'
					? [Promise.resolve(), gate.p]
					: [],
			});
			harness.controller.setRestorePolicy('all');
			let settled = false;
			const waiting = harness.controller.ensureRestored()
				.finally(() => settled = true);
			if (heldStep === 'selection') {
				await reached.p;
			} else if (heldStep === 'stat') {
				const call = await heldStat.next(harness.paths.bravo);
				gate.p.then(() => call.release(), () => call.fail('EIO'));
			} else {
				await timeout(0);
				assert.strictEqual(harness.viewFactory.views.length, 2);
			}
			return { harness, gate, waiting, isSettled: () => settled };
		}

		for (const heldStep of ['selection', 'stat', 'attach'] as const) {
			for (const released of ['before', 'after'] as const) {
				test(`abandons a restore held at its ${heldStep} and released ` +
					`${released} the next one`,
					async () => {
						const { harness, gate, waiting, isSettled } =
							await holdRestoreAt(heldStep);

						await reload(harness);
						const viewsAtReload = harness.viewFactory.views.length;
						const ownersAtReload = ownersOf(harness.ownershipCoordinator);
						harness.controller.setRestorePolicy('all');
						if (released === 'before') {
							gate.complete();
							await timeout(0);
						}
						const settledEarly = isSettled();
						const viewsBeforeLoad = harness.viewFactory.views.length;
						finishShellLoad(harness);
						// The caller must not depend on the step that is held.
						const settledByNextRestore = await settles(waiting);
						if (released === 'after') {
							gate.complete();
							await timeout(0);
						}
						markReady(harness);

						assert.deepStrictEqual({
							settledEarly,
							settledByNextRestore,
							ownersAtReload,
							createdBeforeLoad: viewsBeforeLoad - viewsAtReload,
							createdAfterLoad:
								harness.viewFactory.views.length - viewsBeforeLoad,
							states: statesOf(harness),
							owners: ownersOf(harness.ownershipCoordinator),
						}, {
							settledEarly: false,
							settledByNextRestore: true,
							ownersAtReload: [],
							createdBeforeLoad: 0,
							createdAfterLoad: 3,
							states: {
								alpha: 'active',
								bravo: 'loaded',
								charlie: 'loaded',
							},
							owners: idsOf(harness).map(id => `${id}:live`),
						});
					});
			}

			test(`disposal ends the wait for a restore held at its ${heldStep}`,
				async () => {
					let restoresRequested = 0;
					const { harness, gate, waiting } = await holdRestoreAt(
						heldStep,
						async () => { restoresRequested++; }
					);
					const views = harness.viewFactory.views.length;
					harness.controller.dispose();
					const settled = await settles(waiting);
					const settledLater = await settles(
						harness.controller.ensureRestored());

					// Nobody is left to catch this. The runner fails on an
					// unhandled rejection.
					void gate.error(new Error('late failure'));
					await timeout(0);

					assert.deepStrictEqual({
						settled,
						settledLater,
						restoresRequested,
						created: harness.viewFactory.views.length - views,
						owners: ownersOf(harness.ownershipCoordinator),
					}, {
						settled: true,
						settledLater: true,
						restoresRequested: 1,
						created: 0,
						owners: [],
					});
				});
		}

		test('a failed attach that a reload abandoned does not hold back state',
			async () => {
				const heldStat = new HeldStat();
				const load = new DeferredPromise<void>();
				const harness = createReloadHarness({
					stat: heldStat.stat,
					loadUrlPromises: [Promise.resolve(), Promise.resolve(), load.p],
				});
				const waiting = harness.controller.ensureRestored();
				await timeout(0);
				assert.strictEqual(harness.viewFactory.views.length, 3);
				// The next stat of Charlie is the check after the failed attach.
				heldStat.hold(harness.paths.charlie);
				void load.error(new Error('attach failed'));
				const folderCheck = await heldStat.next(harness.paths.charlie);

				await reload(harness);
				finishShellLoad(harness);
				await waiting;
				markReady(harness);
				const lastState = () => Object.fromEntries(
					harness.stateChanges.at(-1)!.instances.map(instance =>
						[basename(instance.worktreePath), instance.state]));
				const restored = lastState();
				const bravo = harness.controller.getState().instances.find(
					instance => instance.worktreePath === harness.paths.bravo)!;
				await harness.controller.closeWorkspace(bravo.instanceId);
				const closed = lastState();
				const list = harness.window.config?.omniResidentWorkspaces?.map(
					entry => basename(entry.worktreePath));
				folderCheck.release();
				await timeout(0);

				assert.deepStrictEqual({
					restored,
					closed,
					list,
					afterCheck: lastState(),
				}, {
					restored: { alpha: 'active', bravo: 'loaded' },
					closed: { alpha: 'active' },
					list: ['alpha'],
					afterCheck: { alpha: 'active' },
				});
			});

		for (const { policy, states } of [
			{
				policy: 'active',
				states: { alpha: 'dormant', bravo: 'active', charlie: 'dormant' },
			}, {
				policy: 'all',
				states: { alpha: 'dormant', bravo: 'active', charlie: 'loaded' },
			},
		] as const) {
			test(`a folder that cannot be read stays openable (${policy})`,
				async () => {
					const heldStat = new HeldStat();
					heldStat.hold(join(tempRoot, 'alpha'));
					const harness = createReloadHarness({
						restorePolicy: policy,
						stat: heldStat.stat,
					});
					const restoring = harness.controller.ensureRestored();
					(await heldStat.next(harness.paths.alpha)).fail('EIO');
					await restoring;
					markReady(harness);
					const restored = statesOf(harness);
					const owners = ownersOf(harness.ownershipCoordinator);
					const expectedOwners = idsOf(harness).map(id => `${id}:live`);
					await harness.controller.openAdmittedWorkspace(
						harness.paths.alpha,
						'project-alpha'
					);
					markReady(harness);

					assert.deepStrictEqual({
						restored,
						owners,
						reopened: statesOf(harness).alpha,
					}, {
						restored: states,
						owners: expectedOwners,
						reopened: 'active',
					});
				});
		}

		test('a vetoed reload changes nothing', async () => {
			const harness = createReloadHarness({}, ['alpha', 'bravo']);
			await restore(harness);
			await harness.controller.setWorkspaceOverlayOcclusion(true);
			const snapshot = () => structuredClone({
				ids: idsOf(harness),
				states: statesOf(harness),
				owners: ownersOf(harness.ownershipCoordinator),
				list: harness.window.config?.omniResidentWorkspaces,
				views: harness.viewFactory.views.length,
				occluded: harness.viewFactory.views[0].visibleCalls.at(-1),
				listeners: shellOf(harness).listenerCount('did-finish-load'),
			});
			const before = snapshot();
			harness.viewFactory.views[0].rawWebContents.sendHook =
				(channel, request) => {
					if (channel !== 'vscode:onBeforeUnload') {
						return false;
					}
					const { cancelChannel } = request as { cancelChannel: string };
					harness.ipcMain.emitReply(cancelChannel);
					return true;
				};

			const vetoed = await reload(harness);
			await harness.controller.ensureRestored();

			assert.deepStrictEqual(
				{ vetoed, ...snapshot() },
				{ vetoed: true, ...before }
			);
		});

		const failing = () => { throw new Error('native teardown failed'); };
		const teardownFailures: Record<string, (harness: Harness) => void> = {
			'destroying the browser views once': harness =>
				harness.browserViewMainService.failNextDestroyHostedWebContents(
					1,
					new Error('native teardown failed')
				),
			'destroying the browser views': harness =>
				harness.browserViewMainService
					.destroyBrowserViewsForHostedWebContents = id => {
						if (id === 1) {
							failing();
						}
					},
			'hiding the view': harness =>
				harness.viewFactory.views[0].setVisible = failing,
			'detaching the view once': harness => {
				const contentView = (harness.window.win as unknown as
					TestBrowserWindow).contentView;
				const removeChildView = contentView.removeChildView;
				contentView.removeChildView = () => {
					contentView.removeChildView = removeChildView;
					failing();
				};
			},
			'closing the renderer once': harness => {
				const { rawWebContents } = harness.viewFactory.views[0];
				rawWebContents.closeHook = () => {
					rawWebContents.closeHook = undefined;
					failing();
				};
			},
			'releasing the configuration once': harness =>
				harness.protocolMainService.objectUrls[0].failNextDispose(
					new Error('native teardown failed')
				),
		};
		for (const [step, fail] of Object.entries(teardownFailures)) {
			test(`a reload leaves no old view behind when ${step} fails`,
				async () => {
					const harness = createReloadHarness({}, ['alpha', 'bravo']);
					await restore(harness);
					const oldViews = [...harness.viewFactory.views];
					fail(harness);
					await reload(harness);
					const { contentView } =
						harness.window.win as unknown as TestBrowserWindow;
					const atReload = {
						destroyed: oldViews.map(view =>
							view.rawWebContents.isDestroyed()),
						attached: contentView.children.length,
						urlsDisposed: harness.protocolMainService.objectUrls.map(
							objectUrl => objectUrl.disposed),
						trusted: harness.trustedWebContentsIds.filter(id =>
							!harness.untrustedWebContentsIds.includes(id)),
						owners: ownersOf(harness.ownershipCoordinator),
					};
					finishShellLoad(harness);
					await restore(harness);

					assert.deepStrictEqual({
						atReload,
						states: statesOf(harness),
						owners: ownersOf(harness.ownershipCoordinator),
					}, {
						atReload: {
							destroyed: [true, true],
							attached: 0,
							urlsDisposed: [true, true],
							trusted: [],
							owners: [],
						},
						states: { alpha: 'active', bravo: 'loaded' },
						owners: idsOf(harness).map(id => `${id}:live`),
					});
				});
		}

		test('drops an open that already started when the window reloads',
			async () => {
				const heldStat = new HeldStat();
				const harness = createReloadHarness(
					{ stat: heldStat.stat },
					['alpha']
				);
				await restore(harness);
				const delta = createWorktree('delta');
				heldStat.hold(delta);
				const open = harness.controller.openAdmittedWorkspace(delta);
				const statCall = await heldStat.next(delta);
				await reload(harness);
				finishShellLoad(harness);
				await restore(harness);
				statCall.release();
				await open;

				assert.deepStrictEqual({
					states: statesOf(harness),
					views: harness.viewFactory.views.length,
					retained: harness.controller.getState().retainedWorkbenches,
					owners: ownersOf(harness.ownershipCoordinator),
				}, {
					states: { alpha: 'active' },
					views: 2,
					retained: [],
					owners: idsOf(harness).map(id => `${id}:live`),
				});
			});

		for (const { policy, charlie } of [
			{ policy: 'active', charlie: 'dormant' },
			{ policy: 'all', charlie: 'loaded' },
		] as const) {
			for (const released of ['during', 'after'] as const) {
				test('an open dropped by a reload leaves the restored record alone ' +
					`(${policy}, released ${released} the restore)`,
					async () => {
						const harness = createReloadHarness(
							{ restorePolicy: policy },
							['alpha', 'charlie']
						);
						await restore(harness);
						await harness.controller.unloadRetainedWorkbench('charlie');
						const reached = new DeferredPromise<void>();
						const gate = new DeferredPromise<void>();
						const open = harness.controller.openAdmittedWorkspace(
							harness.paths.charlie,
							undefined,
							undefined,
							undefined,
							() => {
								void reached.complete();
								return gate.p;
							}
						);
						await reached.p;
						await reload(harness);
						const ownersAtReload = ownersOf(harness.ownershipCoordinator);
						finishShellLoad(harness);
						const restoring = restore(harness);
						if (released === 'after') {
							await restoring;
						}
						gate.complete();
						await Promise.all([open, restoring]);
						const observe = () => ({
							states: statesOf(harness),
							retained: harness.controller.getState().retainedWorkbenches
								?.map(record => [record.id, record.desiredState]),
							owned: JSON.stringify(
								ownersOf(harness.ownershipCoordinator)
							) === JSON.stringify(
								idsOf(harness).map(id => `${id}:live`)
							),
						});
						const first = observe();
						await reload(harness);
						finishShellLoad(harness);
						await restore(harness);

						const expected = {
							states: { alpha: 'active', charlie },
							retained: [['charlie', 'loaded']],
							owned: true,
						};
						assert.deepStrictEqual(
							{ ownersAtReload, first, second: observe() },
							{ ownersAtReload: [], first: expected, second: expected }
						);
					});
			}
		}

		for (const settlement of ['released', 'published'] as const) {
			test('an open that waited for another owner across a reload gains ' +
				`nothing when that is ${settlement}`,
				async () => {
					const harness = createReloadHarness({}, ['alpha', 'charlie']);
					const coordinator = harness.ownershipCoordinator;
					await restore(harness);
					await harness.controller.unloadRetainedWorkbench('charlie');
					const other = coordinator.reserve(
						resolvedPath(harness.paths.charlie),
						{ kind: 'regular', windowId: 9 }
					);
					assert.ok(other.kind === 'reserved');
					let prepared = 0;
					const open = harness.controller.openAdmittedWorkspace(
						harness.paths.charlie,
						undefined,
						undefined,
						undefined,
						async () => { prepared++; }
					);
					await timeout(0);
					await reload(harness);
					if (settlement === 'published') {
						coordinator.publish(other.reservation);
						await open;
					}
					coordinator.release(other.reservation);
					await open;
					const ownersBeforeRestore = ownersOf(coordinator);
					finishShellLoad(harness);
					await restore(harness);

					assert.deepStrictEqual({
						prepared,
						ownersBeforeRestore,
						states: statesOf(harness),
						retained: harness.controller.getState().retainedWorkbenches
							?.map(record => [record.id, record.desiredState]),
						owners: ownersOf(coordinator),
					}, {
						prepared: 0,
						ownersBeforeRestore: [],
						states: { alpha: 'active', charlie: 'loaded' },
						retained: [['charlie', 'loaded']],
						owners: idsOf(harness).map(id => `${id}:live`),
					});
				});
		}

		test('an open that waited for another owner gains nothing after disposal',
			async () => {
				const harness = createReloadHarness({}, ['alpha']);
				const coordinator = harness.ownershipCoordinator;
				await restore(harness);
				const delta = createWorktree('delta');
				const other = coordinator.reserve(
					resolvedPath(delta),
					{ kind: 'regular', windowId: 9 }
				);
				assert.ok(other.kind === 'reserved');
				const open = harness.controller.openAdmittedWorkspace(
					delta,
					'project-delta'
				);
				await timeout(0);
				const waitedFor = ownersOf(coordinator);
				harness.controller.dispose();
				coordinator.release(other.reservation);
				await open;

				assert.deepStrictEqual({
					waitedFor,
					owners: ownersOf(coordinator),
					views: harness.viewFactory.views.length,
				}, {
					waitedFor: ['id-1:live', 'regular:reserved'],
					owners: [],
					views: 1,
				});
			});

		test('an open does not join a crash recovery that a reload abandoned',
			async () => {
				const harness = createReloadHarness({}, ['alpha', 'bravo']);
				await restore(harness);
				const openBravo = (beforeCreate?: () => Promise<void>) =>
					harness.controller.openAdmittedWorkspace(
						harness.paths.bravo,
						'project-bravo',
						undefined,
						undefined,
						beforeCreate
					);
				harness.viewFactory.views[1].rawWebContents
					.forcefullyCrashRenderer();
				const reached = new DeferredPromise<void>();
				const gate = new DeferredPromise<void>();
				const recovering = openBravo(() => {
					void reached.complete();
					return gate.p;
				});
				await reached.p;
				const joined = openBravo();
				await timeout(0);
				await reload(harness);
				const joinedSettled = await settles(joined);
				finishShellLoad(harness);
				await restore(harness);
				const reopened = await settles(openBravo());
				const states = statesOf(harness);
				gate.complete();
				await recovering;

				assert.deepStrictEqual({
					joinedSettled,
					reopened,
					states,
					afterRelease: statesOf(harness),
					owners: ownersOf(harness.ownershipCoordinator),
				}, {
					joinedSettled: true,
					reopened: true,
					states: { alpha: 'loaded', bravo: 'active' },
					afterRelease: { alpha: 'loaded', bravo: 'active' },
					owners: idsOf(harness).map(id => `${id}:live`),
				});
			});

		test('an overlay of the old shell does not hide a restored workbench',
			async () => {
				const harness = createReloadHarness({}, ['alpha']);
				await restore(harness);
				await harness.controller.setWorkspaceOverlayOcclusion(true);
				const hidden = harness.viewFactory.views[0].visibleCalls.at(-1);
				await reload(harness);
				finishShellLoad(harness);
				await restore(harness);

				assert.deepStrictEqual({
					hidden,
					restored: harness.viewFactory.views[1].visibleCalls.at(-1),
				}, { hidden: false, restored: true });
			});
	});

	suite('asynchronous ownership paths', () => {
		test('disposal during restore path resolution leaves no reservations',
			async () => {
				const alpha = createWorktree('restore-resolution-dispose-alpha');
				const bravo = createWorktree('restore-resolution-dispose-bravo');
				const resolutionGate = new DeferredPromise<void>();
				const resolutionCalls: string[] = [];
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					restoreEntries: [
						{ worktreePath: alpha, projectId: 'project-alpha' },
						{ worktreePath: bravo, projectId: 'project-bravo' },
					],
					activeWorktreePath: alpha,
					restorePolicy: 'all',
					ownershipCoordinator,
					resolvePath: async path => {
						resolutionCalls.push(path);
						await resolutionGate.p;
						return resolvedPath(path);
					},
				});

				const restoring = controller.ensureRestored();
				for (let attempt = 0; attempt < 100 &&
					resolutionCalls.length < 2; attempt++) {
					await timeout(0);
				}
				assert.deepStrictEqual(resolutionCalls.toSorted(), [alpha, bravo]);
				controller.dispose();
				resolutionGate.complete();
				await restoring;

				assert.deepStrictEqual({
					owners: ownershipCoordinator.snapshot(),
					instances: controller.getState().instances,
					views: viewFactory.views.length,
				}, { owners: [], instances: [], views: 0 });
			});

		/** Holds every restore path resolution until the test releases them. */
		function createHeldRestoreResolution() {
			const gate = new DeferredPromise<void>();
			const calls: string[] = [];
			return {
				calls,
				release: () => gate.complete(),
				resolvePath: async (path: string) => {
					calls.push(path);
					await gate.p;
					return resolvedPath(path);
				},
				async started(count: number): Promise<void> {
					for (let attempt = 0; attempt < 100 &&
						calls.length < count; attempt++) {
						await timeout(0);
					}
					assert.strictEqual(calls.length, count);
				},
			};
		}

		function catalogWith(
			workbenches: readonly { readonly id: string; readonly path: string }[]
		): ProjectCatalogSnapshot {
			return {
				epoch: 'test',
				revision: 1,
				projects: [],
				workbenches: workbenches.map((workbench, order) => ({
					id: workbench.id,
					folderUri: URI.file(workbench.path),
					order,
				})),
			};
		}

		test('a catalog remap during restore resolution still unloads a losing record',
			async () => {
				const scratch = createWorktree('restore-remap-loser');
				const resolution = createHeldRestoreResolution();
				const { controller, viewFactory } = createController({
					activeWorktreePath: scratch,
					retainedWorkbenches: [{
						id: 'local',
						folderUri: URI.file(scratch).toJSON(),
						desiredState: 'loaded',
						order: 0,
					}],
					shouldRestoreCandidate: () => false,
					resolvePath: resolution.resolvePath,
				});

				const restoring = controller.ensureRestored();
				await resolution.started(1);
				controller.synchronizeGlobalWorkbenchCatalog(
					catalogWith([{ id: 'global', path: scratch }])
				);
				resolution.release();
				await restoring;

				assert.deepStrictEqual({
					retained: controller.getState().retainedWorkbenches?.map(
						record => ({
							id: record.id,
							desiredState: record.desiredState,
						})
					),
					instances: controller.getState().instances,
					views: viewFactory.views.length,
				}, {
					retained: [{ id: 'global', desiredState: 'unloaded' }],
					instances: [],
					views: 0,
				});
			});

		test('a catalog drop during restore resolution restores no orphan instance',
			async () => {
				const scratch = createWorktree('restore-drop');
				const resolution = createHeldRestoreResolution();
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					activeWorktreePath: scratch,
					retainedWorkbenches: [{
						id: 'local',
						folderUri: URI.file(scratch).toJSON(),
						desiredState: 'loaded',
						order: 0,
					}],
					ownershipCoordinator,
					resolvePath: resolution.resolvePath,
				});

				const restoring = controller.ensureRestored();
				await resolution.started(1);
				controller.synchronizeGlobalWorkbenchCatalog(catalogWith([]));
				resolution.release();
				await restoring;

				assert.deepStrictEqual({
					retained: controller.getState().retainedWorkbenches,
					instances: controller.getState().instances,
					owners: ownershipCoordinator.snapshot(),
					views: viewFactory.views.length,
				}, { retained: [], instances: [], owners: [], views: 0 });
			});

		test('disposal during restore candidate selection leaves no reservations',
			async () => {
				const alpha = createWorktree('restore-selection-dispose-alpha');
				const bravo = createWorktree('restore-selection-dispose-bravo');
				const selectionGate = new DeferredPromise<void>();
				let selecting = false;
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					restoreEntries: [
						{ worktreePath: alpha, projectId: 'project-alpha' },
						{ worktreePath: bravo, projectId: 'project-bravo' },
					],
					activeWorktreePath: alpha,
					restorePolicy: 'all',
					ownershipCoordinator,
					selectRestoreCandidates: async candidates => {
						selecting = true;
						await selectionGate.p;
						return candidates.map(() => true);
					},
				});

				const restoring = controller.ensureRestored();
				for (let attempt = 0; attempt < 100 && !selecting; attempt++) {
					await timeout(0);
				}
				assert.strictEqual(selecting, true);
				controller.dispose();
				selectionGate.complete();
				await restoring;

				assert.deepStrictEqual({
					owners: ownershipCoordinator.snapshot(),
					instances: controller.getState().instances,
					views: viewFactory.views.length,
				}, { owners: [], instances: [], views: 0 });
			});

		test('disposal during the restore fallback ends the restore',
			async () => {
				const missing = join(createWorktree('fallback-parent'), 'missing');
				const alpha = createWorktree('fallback-alpha');
				const bravo = createWorktree('fallback-bravo');
				const statGate = new DeferredPromise<void>();
				const statStarted = new DeferredPromise<void>();
				const checked: string[] = [];
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator();
				const { controller, viewFactory } = createController({
					restoreEntries: [missing, alpha, bravo].map(worktreePath => ({
						worktreePath,
						projectId: 'project',
					})),
					activeWorktreePath: missing,
					restorePolicy: 'active',
					ownershipCoordinator,
					stat: async path => {
						checked.push(path);
						if (path !== missing) {
							void statStarted.complete();
							await statGate.p;
						}
						return statSync(path);
					},
				});

				const restoring = controller.ensureRestored();
				await statStarted.p;
				controller.dispose();
				statGate.complete();
				await restoring;

				assert.deepStrictEqual({
					checked: checked.length,
					owners: ownershipCoordinator.snapshot(),
					views: viewFactory.views.length,
				}, { checked: 2, owners: [], views: 0 });
			});

		test('selective restore maps decisions across retained and project candidates',
			async () => {
				const retainedKept = createWorktree('mixed-retained-kept');
				const retainedLost = createWorktree('mixed-retained-lost');
				const projectKept = createWorktree('mixed-project-kept');
				const projectLost = createWorktree('mixed-project-lost');
				const kept = new Set([retainedKept, projectKept]);
				const { controller } = createController({
					restoreEntries: [
						{ worktreePath: projectLost, projectId: 'project-lost' },
						{ worktreePath: projectKept, projectId: 'project-kept' },
					],
					// Retained decisions [kept, lost] and project decisions
					// [lost, kept] differ, so an offset error changes the result.
					retainedWorkbenches: [{
						id: 'retained-kept',
						folderUri: URI.file(retainedKept).toJSON(),
						desiredState: 'loaded',
						order: 0,
					}, {
						id: 'retained-lost',
						folderUri: URI.file(retainedLost).toJSON(),
						desiredState: 'loaded',
						order: 1,
					}],
					activeWorktreePath: projectKept,
					restorePolicy: 'all',
					shouldRestoreCandidate: candidate => kept.has(candidate.path),
				});

				await controller.ensureRestored();

				assert.deepStrictEqual({
					instances: controller.getState().instances
						.map(instance => instance.worktreePath)
						.toSorted(),
					retained: controller.getState().retainedWorkbenches?.map(
						record => [record.id, record.desiredState]
					),
				}, {
					instances: [projectKept, retainedKept].toSorted(),
					retained: [
						['retained-kept', 'loaded'],
						['retained-lost', 'unloaded'],
					],
				});
			});

		test('suspend hands ownership from release to seed without an await',
			async () => {
				const alpha = createWorktree('suspend-handoff');
				let watchRelease = false;
				let intrusion:
					| ReturnType<HucodeDesktopWorkbenchOwnershipCoordinator['reserve']>
					| undefined;
				const ownershipCoordinator =
					new HucodeDesktopWorkbenchOwnershipCoordinator({
						onDidChange: () => {
							if (watchRelease &&
								ownershipCoordinator.lookup(
									resolvedPath(alpha)
								).kind === 'absent') {
								watchRelease = false;
								// Another admission arriving on the next
								// microtask after the release.
								queueMicrotask(() => {
									intrusion = ownershipCoordinator.reserve(
										resolvedPath(alpha),
										{ kind: 'regular', windowId: 99 }
									);
								});
							}
						},
					});
				const { controller } = createController({ ownershipCoordinator });

				await controller.openAdmittedWorkspace(alpha, 'project-alpha');
				controller.notifyHostedWorkspaceReady('instance-1');
				watchRelease = true;
				await controller.suspendWorkspace('instance-1');
				await timeout(0);

				const owner = ownershipCoordinator.lookup(resolvedPath(alpha));
				assert.deepStrictEqual({
					intrusion: intrusion?.kind,
					owner: owner.kind === 'current-owner'
						? owner.ownership.owner
						: undefined,
					state: controller.getState().instances.map(instance => ({
						instanceId: instance.instanceId,
						state: instance.state,
					})),
				}, {
					intrusion: 'current-owner',
					owner: { kind: 'hosted', windowId: 1, instanceId: 'instance-2' },
					state: [{ instanceId: 'instance-2', state: 'dormant' }],
				});
			});
	});
});
