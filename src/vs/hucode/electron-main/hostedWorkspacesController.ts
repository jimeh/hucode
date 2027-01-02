/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import electron from 'electron';
import { promises as fsPromises, Stats } from 'fs';
import { validatedIpcMain } from '../../base/parts/ipc/electron-main/ipcMain.js';
import {
	DeferredPromise,
	disposableTimeout,
	raceTimeout,
} from '../../base/common/async.js';
import { VSBuffer } from '../../base/common/buffer.js';
import { Emitter } from '../../base/common/event.js';
import { Iterable } from '../../base/common/iterator.js';
import {
	Disposable,
	DisposableStore,
	IDisposable,
	MutableDisposable,
	toDisposable,
} from '../../base/common/lifecycle.js';
import { FileAccess } from '../../base/common/network.js';
import { isLinux, isMacintosh } from '../../base/common/platform.js';
import { URI } from '../../base/common/uri.js';
import { generateUuid } from '../../base/common/uuid.js';
import { IEnvironmentMainService } from
	'../../platform/environment/electron-main/environmentMainService.js';
import { ILogService } from '../../platform/log/common/log.js';
import {
	IIPCObjectUrl,
	IProtocolMainService,
} from '../../platform/protocol/electron-main/protocol.js';
import { IUserDataProfilesMainService } from
	'../../platform/userDataProfile/electron-main/userDataProfile.js';
import { IUserDataProfile } from
	'../../platform/userDataProfile/common/userDataProfile.js';
import {
	ICodeWindow,
	UnloadReason,
} from '../../platform/window/electron-main/window.js';
import {
	INativeWindowConfiguration,
	INativeOpenFileRequest,
	INativeRunActionInWindowRequest,
	INativeRunKeybindingInWindowRequest,
	IOmniWorkspaceRestoreEntry,
	IRectangle,
} from '../../platform/window/common/window.js';
import {
	createLegacyHucodeHostedShellActionRequest,
	HucodeHostedShellAction,
	formatHucodeHostedShellActionCommandIdForLog,
	getHucodeHostedShellAction,
} from '../../platform/window/common/hucodeHostedShellActions.js';
import {
	areHucodeHostedWindowGeometriesEqual,
	IHucodeHostedWindowGeometry,
} from '../../platform/window/common/hucodeHostedWindowGeometry.js';
import {
	HucodeHostedShellOperationOutcome,
	IHucodeHostedFocusSelfOptions,
	IHucodeHostedNavigationRequest,
	IHucodeHostedAppearanceSnapshot,
	IHucodeHostedShellAuthorityState,
	IHucodeHostedShellBinding,
	IHucodeHostedShellContinuationAuthorization,
} from '../../platform/window/common/hucodeHostedShellService.js';
import { createHucodeHostedNavigationSnapshot } from
	'../common/projectSwitcher/switchProjectWorktreeModel.js';
import { getSingleFolderWorkspaceIdentifier } from
	'../../platform/workspaces/node/workspaces.js';
import { ISingleFolderWorkspaceIdentifier } from
	'../../platform/workspace/common/workspace.js';
import {
	getProjectManagerPathComparisonKey,
	projectManagerPathsEqual,
} from
	'../../platform/projectManager/common/projectManagerState.js';
import { ProjectCatalogSnapshot } from
	'../../platform/projectManager/common/projectManager.js';
import {
	HucodeHostedWorkbenchLifecycleState,
	IHucodeHostedWorkbenchInstance,
	IHucodeHostedWorkspaceState,
} from '../common/omniWindow.js';
import { ClosedWorkbenchRows } from '../common/closedWorkbenchRows.js';
import {
	createHostedWorkspaceRestoreEntries,
	getReadyHostedWorkspaceState,
	getMostRecentHostedWorkspace,
	hasLoadedHostedWorkspace,
	HostedWorkspaceStateModel,
	isHostedWorkspaceRestorable,
	waitForHostedWorkspaceReady,
} from '../common/hostedWorkspaceState.js';
import {
	createHostedWorkbenchRestorePlan,
	HucodeHostedWorkbenchRestorePolicy,
	HucodeRetainedWorkbenchDesiredState,
	IHucodeRetainedWorkbench,
	RetainedWorkbenchCatalog,
} from '../common/retainedWorkbench.js';
import { ProjectSwitcherOmniSection } from
	'../common/projectSwitcher/projectSwitcherViewState.js';
import type { IBrowserViewMainService } from
	'../../platform/browserView/electron-main/browserViewMainService.js';
import {
	getHucodeLegacyRetainedRestoreCandidateId,
	getHucodeProjectRestoreCandidateId,
	getHucodeRetainedRestoreCandidateId,
	HucodeDesktopWorkbenchOwnershipCoordinator,
	HucodeDesktopWorkbenchPathLookup,
	IHucodeDesktopWorkbenchOwnershipToken,
	IHucodeDesktopWorkbenchPath,
	resolveHucodeDesktopWorkbenchPath,
	resolveHucodeDesktopWorkbenchPaths,
} from './desktopWorkbenchOwnership.js';
import {
	HostedLifecycleQueue,
	HostedWorkbenchUnloadHandshake,
	IHostedLifecycleOperationContext,
	IHostedUnloadRenderer,
	IHostedWorkspaceIpcMain,
} from './hostedWorkbenchUnload.js';

export interface IHostedWorkbenchView extends Electron.View {
	readonly webContents: Electron.WebContents;
	setBackgroundColor(color: string): void;
	setBounds(bounds: IRectangle): void;
	setVisible(visible: boolean): void;
}

export interface IHostedWorkbenchViewFactory {
	createView(
		configObjectUrl: IIPCObjectUrl<INativeWindowConfiguration>,
		useCodeCache: boolean
	): IHostedWorkbenchView;
}

export interface IResidentHostedWorkspacesControllerOptions {
	/**
	 * Reads the policy for a restore that starts before the shell has sent
	 * one. Defaults to `active`.
	 */
	readonly restorePolicy?: () => HucodeHostedWorkbenchRestorePolicy;
	/**
	 * How long a renderer may give no sign of life after a before-unload
	 * request before it counts as unresponsive.
	 */
	readonly beforeUnloadTimeoutMs?: number;
	readonly willUnloadTimeoutMs?: number;
	readonly readyTimeoutMs?: number;
	/**
	 * Upper bound for waiting on hosted captures: the shell's placeholder
	 * request, and in-flight captures before overlay occlusion hides the
	 * active view.
	 */
	readonly overlayCaptureSettleTimeoutMs?: number;
	readonly createInstanceId?: () => string;
	readonly now?: () => number;
	/**
	 * Decides once per restore which candidates this window may restore,
	 * returning one decision per candidate in order.
	 */
	readonly selectRestoreCandidates?: (
		candidates: readonly IHucodeHostedRestoreCandidate[]
	) => Promise<readonly boolean[]>;
	readonly beforeRestore?: () => Promise<void>;
	readonly viewFactory?: IHostedWorkbenchViewFactory;
	readonly ipc?: IHostedWorkspaceIpcMain;
	/** Brings an inactive application forward for a forced hosted focus. */
	readonly activateApplication?: () => void;
	/** Reads hosted folder metadata; defaults to `fs.promises.stat`. */
	readonly stat?: (path: string) => Promise<Stats>;
	/**
	 * Resolves the ownership key of a hosted path; defaults to
	 * `resolveHucodeDesktopWorkbenchPath`.
	 */
	readonly resolvePath?: (path: string) => Promise<IHucodeDesktopWorkbenchPath>;
	/**
	 * Whether the application is quitting to start again right away, such as
	 * for an update or a relaunch. Defaults to `false`.
	 */
	readonly willRestart?: () => boolean;
	/**
	 * Registers a hosted folder for backups and returns its backup path. A
	 * hosted workbench without one asks before it discards unsaved edits.
	 */
	readonly registerFolderBackup?: (folderUri: URI) => string;
	/**
	 * Asks the user whether to go on without an unresponsive workbench.
	 * Defaults to keeping it.
	 */
	readonly confirmUnresponsive?: (
		request: IHostedUnresponsiveWorkbenchRequest
	) => Promise<boolean>;
}

/** A hosted workbench that stopped responding while it had to unload. */
export interface IHostedUnresponsiveWorkbenchRequest {
	readonly worktreePath: string;
	/** What the user asked for, seen from the workbench. */
	readonly reason: UnloadReason;
}

/** Full-view capture served as the shell placeholder while occluded. */
interface IOcclusionPlaceholder {
	readonly instanceId: string;
	/** Orders placeholder captures; later captures win. */
	readonly sequence: number;
	/** When the capture started; used for freshness. */
	readonly capturedAt: number;
	readonly screenshot: VSBuffer;
}

export interface IHucodeHostedRestoreCandidate {
	readonly path: string;
	readonly stableInstanceId: string;
	readonly persistedActive: boolean;
	readonly lastActiveAt?: number;
}

/**
 * How a hosted workbench may be unloaded:
 *
 * - `prepared`: it agreed, and waits for will-unload or a rollback.
 * - `terminate`: it did not respond, and the user goes on without it. It can
 *   still recover, so its request has to be rolled back as well.
 * - `gone`: it has no running renderer that could hold unsaved edits.
 */
type HostedUnloadDecision =
	| {
		readonly kind: 'prepared' | 'terminate';
		readonly renderer: IHostedUnloadRenderer;
		readonly preparationId: string;
		/** The document that the decision is about. */
		readonly documentGeneration: number;
		/** Whether that document could have been edited at the time. */
		readonly canHoldUnsavedEdits: boolean;
	}
	| { readonly kind: 'gone' };

type HostedUnloadDecisions =
	Map<IHostedWorkbenchInstance, HostedUnloadDecision>;

/** Returns whether a file-system error makes a hosted folder unavailable. */
export function isHostedWorkspaceFolderUnavailableError(
	error: unknown
): boolean {
	const code = error && typeof error === 'object'
		? (error as NodeJS.ErrnoException).code
		: undefined;
	return code === 'ENOENT' || code === 'ENOTDIR' ||
		code === 'EACCES' || code === 'EPERM';
}

interface IHostedWorkbenchInstance {
	instanceId: string;
	projectId?: string;
	worktreePath: string;
	/**
	 * Resolved ownership key for {@link worktreePath}, fixed at creation so
	 * ownership calls never wait on path resolution.
	 */
	readonly ownershipPath: IHucodeDesktopWorkbenchPath;
	view?: IHostedWorkbenchView;
	configObjectUrl?: IIPCObjectUrl<INativeWindowConfiguration>;
	trustedProcessIds: Set<number>;
	trustedWebContentsId?: number;
	attached: boolean;
	state: HucodeHostedWorkbenchLifecycleState;
	visible: boolean;
	focused: boolean;
	lastActiveAt?: number;
	appearance?: IHucodeHostedAppearanceSnapshot;
	/** Last report of the current document. */
	hasUnsavedEdits?: boolean;
	lifecycleGeneration: number;
	connectionGeneration: number;
	/**
	 * Advances on every main-frame, cross-document navigation, so a pending
	 * configuration refresh can tell that its renderer moved to a newer
	 * document. Unlike `connectionGeneration`, it does not advance when the
	 * same document only acquires or releases its hosted-shell connection.
	 */
	documentGeneration: number;
	/**
	 * The {@link documentGeneration} whose code last acquired a hosted-shell
	 * connection. A document requests it before it renders any workbench part,
	 * so one that never did cannot hold unsaved edits.
	 */
	connectedDocumentGeneration?: number;
	appliedBounds?: IRectangle;
	/** What {@link configObjectUrl} answers a page that loads now. */
	configuration?: INativeWindowConfiguration;
	/** Where the view sits in the window, as last published to its page. */
	windowGeometry?: IHucodeHostedWindowGeometry;
	/**
	 * Workspace identifier from the stat behind the latest hosted
	 * configuration, recorded at attach and configuration refresh.
	 */
	workspace?: ISingleFolderWorkspaceIdentifier;
	interruptedUnloadReloadGeneration?: number;
	/**
	 * Whether an unload of this workbench waits on the user, because it shows a
	 * dialog or takes long to decide. Once set, it stays set until the
	 * workbench answers.
	 */
	waitingOnUser?: boolean;
	/** Whether the next end of the renderer process is deliberate. */
	terminatingRenderer?: boolean;
	ownership?: IHucodeDesktopWorkbenchOwnershipToken;
	disposed: boolean;
}

interface IProjectCatalogSnapshot {
	readonly liveProjectIds: ReadonlySet<string> | undefined;
	readonly projectIdsByPath: ReadonlyMap<string, string>;
}

/** A window reload whose new shell document has not loaded yet. */
interface IShellReload extends IDisposable {
	/**
	 * Ends the wait for the document: it loaded, took too long, or nothing
	 * waits for it any more.
	 */
	readonly waitEnded: Promise<void>;
}

interface ICrashRecoveryOperation {
	readonly instance: IHostedWorkbenchInstance;
	readonly completed: Promise<void>;
	readonly complete: () => void;
	activationIntent: number;
	canActivate: () => boolean;
	canApply: () => boolean;
}

type OmniFocusedSurface = 'shell' | 'workspace';

const TRANSPARENT_HOSTED_BACKGROUND = '#00000000';

const defaultHostedWorkbenchViewFactory: IHostedWorkbenchViewFactory = {
	createView(configObjectUrl, useCodeCache) {
		return new electron.WebContentsView({
			webPreferences: {
				preload: FileAccess.asFileUri(
					'vs/base/parts/sandbox/electron-browser/preload.js'
				).fsPath,
				additionalArguments: [
					`--vscode-window-config=${configObjectUrl.resource.toString()}`
				],
				disableHtmlFullscreenWindowResize: true, // media previews expand in a dialog, not the native window
				v8CacheOptions: useCodeCache ? 'bypassHeatCheck' : 'none',
				backgroundThrottling: false,
				spellcheck: false,
				nodeIntegration: false,
				contextIsolation: true,
				sandbox: true,
			},
		});
	}
};

function defaultActivateApplication(): void {
	// Only macOS lets a window run an action while its application is
	// inactive; elsewhere focusing the window is enough.
	if (isMacintosh) {
		electron.app.focus({ steal: true });
	}
}

export class ResidentHostedWorkspacesController extends Disposable {
	private static readonly BEFORE_UNLOAD_TIMEOUT_MS = 5000;
	private static readonly WILL_UNLOAD_TIMEOUT_MS = 15000;
	private static readonly READY_TIMEOUT_MS = 30000;
	private static readonly OVERLAY_CAPTURE_SETTLE_TIMEOUT_MS = 500;
	private static readonly OCCLUSION_PLACEHOLDER_MAX_AGE_MS = 1000;
	private static readonly WORKSPACE_SCREENSHOT_QUALITY = 80;

	private readonly _onDidChangeState =
		this._register(new Emitter<IHucodeHostedWorkspaceState>());
	readonly onDidChangeState = this._onDidChangeState.event;
	private readonly _onDidChangeOwnerWindowFocus =
		this._register(new Emitter<void>());
	readonly onDidChangeOwnerWindowFocus =
		this._onDidChangeOwnerWindowFocus.event;
	private ownerWindowFocused = false;
	/** Fires with the ID of the only instance whose geometry changed. */
	private readonly _onDidChangeWindowGeometry =
		this._register(new Emitter<string>());
	readonly onDidChangeWindowGeometry = this._onDidChangeWindowGeometry.event;

	private readonly hostedWorkspaces: HostedWorkspaceStateModel<
		IHostedWorkbenchInstance
	>;
	private readonly retainedWorkbenches: RetainedWorkbenchCatalog;
	private pendingWorkbenchOverlays: INativeWindowConfiguration[
		'omniWorkbenchOverlays'
	];
	private globalCatalogHydrated = false;
	private globalWorkbenchIds = new Set<string>();
	private readonly pendingWorkbenchAdoptions = new Map<string, string>();
	/** The policy that the current shell document sent, if it did yet. */
	private shellRestorePolicy: HucodeHostedWorkbenchRestorePolicy | undefined;
	private readonly readRestorePolicy:
		() => HucodeHostedWorkbenchRestorePolicy;

	private bounds: IRectangle = { x: 0, y: 0, width: 0, height: 0 };
	private projectsSidebarOffset: Pick<IRectangle, 'x' | 'y'> | undefined;
	/**
	 * Left edge in DIPs of the last view laid out beside the visible Projects
	 * sidebar.
	 */
	private appliedProjectsWidth: number | undefined;
	private restored = false;
	/**
	 * Whether the instance maps hold everything that the restore list in the
	 * window configuration names. Until then the list must not be overwritten.
	 */
	private holdsRestoreList = false;
	/** Advances on every window reload, which abandons a running restore. */
	private restoreGeneration = 0;
	/** Set from a window reload until the new shell document has loaded. */
	private readonly shellReload = this._register(
		new MutableDisposable<IShellReload>()
	);
	private shuttingDown = false;
	private windowUnload: Promise<boolean> | undefined;
	private readonly lifecycleQueue = new HostedLifecycleQueue();
	private stateEmissionDeferrals = 0;
	private stateEmissionPending = false;
	private activationIntentGeneration = 0;
	private projectCatalogSnapshot: IProjectCatalogSnapshot | undefined;
	private authoritativeCatalog: ProjectCatalogSnapshot | undefined;
	private catalogReconciledAfterRestore = false;
	private lifecycleGeneration = 0;
	/** The running restore. A reload or disposal settles it early. */
	private runningRestore: DeferredPromise<void> | undefined;
	/** Whether the active view is currently hidden for a shell overlay. */
	private overlayOccluded = false;
	/**
	 * Whether a shell overlay has asked to occlude the active view. This leads
	 * {@link overlayOccluded} while in-flight captures settle.
	 */
	private overlayOcclusionRequested = false;
	private overlayOcclusionGeneration = 0;
	private readonly pendingCaptures = new Set<Promise<unknown>>();
	private occlusionPlaceholder: IOcclusionPlaceholder | undefined;
	private captureSequence = 0;
	/** Advances whenever occlusion clears, invalidating older captures. */
	private placeholderEpoch = 0;
	private readonly overlayCaptureSettleTimeoutMs: number;
	private lastFocusedSurface: OmniFocusedSurface = 'shell';
	private windowFocusRestoreSurface: OmniFocusedSurface | undefined;
	private readonly traceRestoreToStdout: boolean;
	private readonly traceRestoreStartedAt: number;
	private readonly unloadHandshake: HostedWorkbenchUnloadHandshake;
	private readonly readyTimeoutMs: number;
	private readonly createInstanceId: () => string;
	private readonly now: () => number;
	private readonly crashRecoveries =
		new Map<string, ICrashRecoveryOperation>();
	private readonly selectRestoreCandidates: (
		candidates: readonly IHucodeHostedRestoreCandidate[]
	) => Promise<readonly boolean[]>;
	private readonly resolvePath: (
		path: string
	) => Promise<IHucodeDesktopWorkbenchPath>;
	private readonly beforeRestore: () => Promise<void>;
	private readonly viewFactory: IHostedWorkbenchViewFactory;
	private readonly activateApplication: () => void;
	private readonly stat: (path: string) => Promise<Stats>;
	private readonly registerFolderBackup:
		((folderUri: URI) => string) | undefined;
	private readonly confirmUnresponsive: (
		request: IHostedUnresponsiveWorkbenchRequest
	) => Promise<boolean>;
	/**
	 * Per-path counter advanced by every synchronous `folderStatus` write, so
	 * an asynchronous crash probe can detect that its result went stale.
	 */
	private readonly folderStatusEpochs = new Map<string, number>();
	private readonly closedWorkbenchRows = new ClosedWorkbenchRows(
		path => getProjectManagerPathComparisonKey(path, isLinux)
	);

	constructor(
		private readonly protocolMainService: IProtocolMainService,
		private readonly environmentMainService: IEnvironmentMainService,
		private readonly userDataProfilesMainService:
			IUserDataProfilesMainService,
		private readonly logService: ILogService,
		private readonly browserViewMainService: IBrowserViewMainService,
		private readonly window: ICodeWindow,
		private readonly ownershipCoordinator:
			HucodeDesktopWorkbenchOwnershipCoordinator,
		private readonly trustHostedWorkspaceProcess:
			(processId: number) => void,
		private readonly untrustHostedWorkspaceProcess:
			(processId: number) => void,
		private readonly trustHostedWorkspaceWebContents:
			(webContentsId: number, instanceId: string) => void,
		private readonly untrustHostedWorkspaceWebContents:
			(webContentsId: number, instanceId: string) => void,
		private readonly invalidateHostedShellConnection:
			(webContentsId: number) => void,
		private readonly focusHostedWorkspaceByPath:
			(
				worktreePath: string,
				canApply: () => boolean
			) => Promise<HucodeHostedShellOperationOutcome>,
		private readonly focusNormalWindowByPath:
			(
				worktreePath: string,
				canApply: () => boolean
			) => Promise<boolean>,
		private readonly recordLastActiveWorktreeByPath:
			(worktreePath: string) => Promise<void>,
		private readonly onStateChange: (state: IHucodeHostedWorkspaceState) => void,
		options: IResidentHostedWorkspacesControllerOptions = {},
	) {
		super();
		this.traceRestoreToStdout =
			process.env.HUCODE_OMNI_RESTORE_TRACE === '1';
		this.readRestorePolicy = options.restorePolicy ?? (() => 'active');
		this.unloadHandshake = new HostedWorkbenchUnloadHandshake({
			windowId: this.window.id,
			ipc: options.ipc ?? validatedIpcMain,
			logService: this.logService,
			willRestart: options.willRestart ?? (() => false),
			silenceTimeoutMs: options.beforeUnloadTimeoutMs ??
				ResidentHostedWorkspacesController.BEFORE_UNLOAD_TIMEOUT_MS,
			willUnloadTimeoutMs: options.willUnloadTimeoutMs ??
				ResidentHostedWorkspacesController.WILL_UNLOAD_TIMEOUT_MS,
		});
		this.readyTimeoutMs =
			options.readyTimeoutMs ??
			ResidentHostedWorkspacesController.READY_TIMEOUT_MS;
		this.overlayCaptureSettleTimeoutMs =
			options.overlayCaptureSettleTimeoutMs ??
			ResidentHostedWorkspacesController.OVERLAY_CAPTURE_SETTLE_TIMEOUT_MS;
		this.createInstanceId = options.createInstanceId ?? generateUuid;
		this.now = options.now ?? Date.now;
		this.selectRestoreCandidates = options.selectRestoreCandidates ??
			(async candidates => candidates.map(() => true));
		this.resolvePath = options.resolvePath ??
			resolveHucodeDesktopWorkbenchPath;
		this.beforeRestore = options.beforeRestore ?? (async () => { });
		this.hostedWorkspaces = new HostedWorkspaceStateModel(
			path => getProjectManagerPathComparisonKey(path, isLinux),
			this.now
		);
		this.retainedWorkbenches = new RetainedWorkbenchCatalog(
			this.window.config?.omniRetainedWorkbenches,
			uri => getProjectManagerPathComparisonKey(uri.fsPath, isLinux),
			this.createInstanceId
		);
		this.pendingWorkbenchOverlays =
			this.window.config?.omniWorkbenchOverlays;
		for (const pending of
			this.window.config?.omniPendingWorkbenchAdoptions ?? []) {
			if (!pending.worktreePath) {
				continue;
			}
			this.pendingWorkbenchAdoptions.set(
				this.getPendingWorkbenchPathKey(pending.worktreePath),
				pending.worktreePath
			);
			this.retainWorkbenchRecord(
				URI.file(pending.worktreePath),
				pending.desiredState,
				pending.lastActiveAt
			);
		}
		this.traceRestoreStartedAt = this.now();
		this.viewFactory = options.viewFactory ??
			defaultHostedWorkbenchViewFactory;
		this.activateApplication = options.activateApplication ??
			defaultActivateApplication;
		this.stat = options.stat ?? (path => fsPromises.stat(path));
		this.registerFolderBackup = options.registerFolderBackup;
		this.confirmUnresponsive = options.confirmUnresponsive ??
			(async () => false);

		const shellWebContents = this.window.win?.webContents;
		if (shellWebContents) {
			const onShellFocus = () => {
				this.lastFocusedSurface = 'shell';
			};
			const onShellNavigated = () =>
				this.window.hucodeOmniWindowControls?.reset(undefined);
			shellWebContents.on('focus', onShellFocus);
			shellWebContents.on('did-navigate', onShellNavigated);
			this._register(toDisposable(() => {
				shellWebContents.off('focus', onShellFocus);
				shellWebContents.off('did-navigate', onShellNavigated);
			}));
		}

		if (this.window.win) {
			this.ownerWindowFocused = this.window.win.isFocused();
			const onWindowBlur = () => {
				this.windowFocusRestoreSurface = this.getFocusedSurface();
				this.setOwnerWindowFocused(false);
			};
			const onWindowFocus = () => {
				this.setOwnerWindowFocused(true);
				this.restoreWindowFocus();
			};

			this.window.win.on('blur', onWindowBlur);
			this.window.win.on('focus', onWindowFocus);
			this._register(toDisposable(() => {
				this.window.win?.off('blur', onWindowBlur);
				this.window.win?.off('focus', onWindowFocus);
			}));
		}
	}

	private setOwnerWindowFocused(focused: boolean): void {
		if (this.ownerWindowFocused !== focused) {
			this.ownerWindowFocused = focused;
			this._onDidChangeOwnerWindowFocus.fire();
		}
	}

	getState(): IHucodeHostedWorkspaceState {
		return {
			...this.hostedWorkspaces.toState(
				instance => this.toExternalInstance(instance)
			),
			retainedWorkbenches: this.retainedWorkbenches.all,
		};
	}

	acquireHostedShellBinding(
		webContentsId: number
	): IHucodeHostedShellBinding | undefined {
		const instance = Array.from(this.instancesById.values()).find(candidate =>
			candidate.trustedWebContentsId === webContentsId &&
			this.getLiveWebContents(candidate)?.id === webContentsId
		);
		if (!instance || instance.disposed) {
			return undefined;
		}

		this.invalidateHostedShellBinding(instance);
		instance.connectedDocumentGeneration = instance.documentGeneration;
		// Starting up can take most of the silence budget of a pending unload.
		this.unloadHandshake.notifyAlive(instance.instanceId);
		return {
			windowId: this.window.id,
			instanceId: instance.instanceId,
			connectionGeneration: instance.connectionGeneration,
		};
	}

	releaseHostedShellBinding(binding: IHucodeHostedShellBinding): void {
		const instance = this.instancesById.get(binding.instanceId);
		if (instance && this.isCurrentHostedShellBinding(instance, binding)) {
			this.invalidateHostedShellBinding(instance);
		}
	}

	getHostedShellAuthorityState(
		binding: IHucodeHostedShellBinding
	): IHucodeHostedShellAuthorityState {
		const instance = this.instancesById.get(binding.instanceId);
		const bindingIsCurrent = !!instance &&
			this.isCurrentHostedShellBinding(instance, binding);
		const state = this.getState();
		return {
			connectionGeneration: bindingIsCurrent
				? instance.connectionGeneration
				: -1,
			disposed: !bindingIsCurrent,
			projectsSidebarVisible: state.projectsSidebarVisible,
			projectSwitcherCanGoBack: state.projectSwitcherCanGoBack,
			projectSwitcherCanGoForward: state.projectSwitcherCanGoForward,
			activeInstanceId: state.activeInstanceId,
			ownerWindowFocused: this.ownerWindowFocused,
			windowGeometry: bindingIsCurrent ? instance.windowGeometry : undefined,
			instances: state.instances.map(candidate => ({
				instanceId: candidate.instanceId,
				state: candidate.state,
				visible: candidate.visible,
			})),
			navigationSnapshot: createHucodeHostedNavigationSnapshot(state, isLinux),
		};
	}

	/**
	 * The authority state without other workbenches and navigation, whose cost
	 * grows with the workbenches of the window.
	 */
	getHostedShellSelfState(
		binding: IHucodeHostedShellBinding
	): IHucodeHostedShellAuthorityState {
		const instance = this.instancesById.get(binding.instanceId);
		const current = instance &&
			this.isCurrentHostedShellBinding(instance, binding)
			? instance
			: undefined;
		return {
			connectionGeneration: current?.connectionGeneration ?? -1,
			disposed: !current,
			projectsSidebarVisible: this.projectsSidebarVisible,
			projectSwitcherCanGoBack:
				this.hostedWorkspaces.projectSwitcherCanGoBack,
			projectSwitcherCanGoForward:
				this.hostedWorkspaces.projectSwitcherCanGoForward,
			activeInstanceId: this.activeInstanceId,
			ownerWindowFocused: this.ownerWindowFocused,
			windowGeometry: current?.windowGeometry,
			instances: current
				? [{
					instanceId: current.instanceId,
					state: current.state,
					visible: current.visible,
				}]
				: [],
		};
	}

	private toExternalInstance(
		instance: IHostedWorkbenchInstance
	): IHucodeHostedWorkbenchInstance {
		const webContents = this.getLiveWebContents(instance);
		return {
			instanceId: instance.instanceId,
			projectId: instance.projectId,
			worktreePath: instance.worktreePath,
			state: instance.state,
			webContentsId: webContents?.id,
			processId: webContents?.getProcessId(),
			visible: instance.visible,
			focused: instance.focused,
			lastActiveAt: instance.lastActiveAt,
			...(instance.appearance ? { appearance: instance.appearance } : {}),
			...(instance.hasUnsavedEdits === undefined
				? {}
				: { hasUnsavedEdits: instance.hasUnsavedEdits }),
		};
	}

	private emitState(): void {
		if (this.stateEmissionDeferrals > 0) {
			this.stateEmissionPending = true;
			return;
		}
		this.ensureProjectsSidebarVisibleWithoutLoadedWorkbench();
		this.updateWindowRestoreState();
		const state = this.getState();
		this._onDidChangeState.fire(state);
		this.onStateChange(state);
	}

	/** Re-emits shell-owned projection state without bypassing lifecycle batching. */
	notifyExternalStateChanged(): void {
		this.emitState();
	}

	private hasLoadedWorkbench(): boolean {
		return hasLoadedHostedWorkspace(
			this.instancesById.values(),
			instance => instance.disposed
		);
	}

	private ensureProjectsSidebarVisibleWithoutLoadedWorkbench(): void {
		this.hostedWorkspaces.setProjectsSidebarVisible(
			this.projectsSidebarVisible,
			this.hasLoadedWorkbench()
		);
	}

	private waitForInstanceReady(
		instance: IHostedWorkbenchInstance
	): Promise<boolean> {
		return waitForHostedWorkspaceReady(
			instance,
			this.onDidChangeState,
			this.readyTimeoutMs,
			candidate => !!(candidate as IHostedWorkbenchInstance).disposed
		);
	}

	private updateWindowRestoreState(): void {
		if (!this.shuttingDown) {
			this.writeWindowRestoreState(this.getActiveInstance());
		}
	}

	private writeWindowRestoreState(
		activeInstance: IHostedWorkbenchInstance | undefined
	): void {
		if (!this.holdsRestoreList || !this.window.config) {
			return;
		}

		this.window.config.omniActiveWorktreePath =
			activeInstance?.worktreePath;
		this.window.config.omniResidentWorkspaces = createHostedWorkspaceRestoreEntries(
			Array.from(this.instancesById.values()).filter(instance =>
				!!instance.projectId
			),
			activeInstance?.instanceId
		);
		if (this.globalCatalogHydrated) {
			this.window.config.omniWorkbenchOverlays =
				this.retainedWorkbenches.all
					.filter(workbench => this.globalWorkbenchIds.has(workbench.id))
					.map(workbench => ({
						workbenchId: workbench.id,
						desiredState: workbench.desiredState,
						...(workbench.lastActiveAt === undefined
							? {}
							: { lastActiveAt: workbench.lastActiveAt }),
					}));
			// Only successful migration may clear the legacy snapshot. Catalog
			// hydration can succeed after an import failure and does not prove
			// these records were persisted globally.
		} else {
			// Preserve the legacy snapshot until the global catalog has hydrated.
			// Startup migration consumes this value; clearing it early would lose
			// restore intent when catalog loading is temporarily unavailable.
			this.window.config.omniRetainedWorkbenches =
				this.retainedWorkbenches.all;
		}
		this.window.config.omniPendingWorkbenchAdoptions = Array.from(
			this.pendingWorkbenchAdoptions.values(),
			worktreePath => {
				const retained = this.retainedWorkbenches.getByUri(
					URI.file(worktreePath)
				);
				return {
					worktreePath,
					desiredState: retained?.desiredState ?? 'loaded',
					...(retained?.lastActiveAt === undefined
						? {}
						: { lastActiveAt: retained.lastActiveAt }),
				};
			}
		);
	}

	setRestorePolicy(policy: HucodeHostedWorkbenchRestorePolicy): void {
		if (!this.restored && !this.runningRestore) {
			this.shellRestorePolicy = policy;
		}
	}

	private getActiveInstance(): IHostedWorkbenchInstance | undefined {
		if (!this.activeInstanceId) {
			return undefined;
		}

		return this.instancesById.get(this.activeInstanceId);
	}

	/**
	 * Returns the profile associated with the active hosted workspace.
	 *
	 * This query stays synchronous and does no file I/O: it resolves the
	 * profile from the workspace identifier recorded when the active
	 * workbench was last configured. As a result it returns the running
	 * workbench's profile even after its folder is deleted, and `undefined`
	 * for an active instance that has not attached yet, such as one still
	 * `restore-pending`.
	 */
	getActiveWorkspaceProfile(): IUserDataProfile | undefined {
		const workspace = this.getActiveInstance()?.workspace;
		return workspace
			? this.userDataProfilesMainService.getProfileForWorkspace(workspace) ??
			this.userDataProfilesMainService.defaultProfile
			: undefined;
	}

	private updateInstanceState(
		instance: IHostedWorkbenchInstance,
		update: Partial<
			Pick<
				IHostedWorkbenchInstance,
				| 'projectId'
				| 'state'
				| 'visible'
				| 'focused'
				| 'lastActiveAt'
				| 'hasUnsavedEdits'
			>
		>
	): void {
		Object.assign(instance, update);
		this.emitState();
	}

	notifyHostedWorkspaceReady(instanceId: string): void {
		const instance = this.instancesById.get(instanceId);
		if (
			!instance
			|| instance.disposed
			|| instance.state === 'crashed'
			|| instance.state === 'unloaded'
		) {
			return;
		}

		this.unloadHandshake.notifyAlive(instanceId);
		const state = getReadyHostedWorkspaceState(
			instance,
			this.activeInstanceId
		);
		if (instance.state === state) {
			return;
		}

		this.traceRestore(
			`ready previousState=${instance.state} nextState=${state}`,
			instance
		);
		this.hostedWorkspaces.markInstanceReady(instance);
		this.emitState();
		if (state === 'active') {
			this.reconcileViewVisibility('ready:active');
		}
	}

	notifyHostedShellReady(binding: IHucodeHostedShellBinding): boolean {
		const instance = this.getBoundHostedShellInstance(binding);
		if (!instance) {
			return false;
		}
		this.notifyHostedWorkspaceReady(instance.instanceId);
		return true;
	}

	/** Publishes appearance for the current binding and reports acceptance. */
	publishHostedShellAppearance(
		binding: IHucodeHostedShellBinding,
		appearance: IHucodeHostedAppearanceSnapshot
	): boolean {
		const instance = this.getBoundHostedShellInstance(binding);
		if (!instance) {
			return false;
		}
		instance.appearance = appearance;
		instance.view?.setBackgroundColor(appearance.workbenchBackground);
		this.emitState();
		return true;
	}

	/** Records the unsaved-edits report of the currently bound document. */
	publishHostedShellUnsavedEdits(
		binding: IHucodeHostedShellBinding,
		unsaved: boolean
	): boolean {
		const instance = this.getBoundHostedShellInstance(binding);
		if (!instance) {
			return false;
		}
		if (instance.hasUnsavedEdits !== unsaved) {
			this.updateInstanceState(instance, { hasUnsavedEdits: unsaved });
		}
		return true;
	}

	private setViewVisible(
		instance: IHostedWorkbenchInstance,
		visible: boolean
	): void {
		instance.visible = visible;
		this.reconcileViewVisibility('setViewVisible');
	}

	/**
	 * Whether an instance is what the user sees. Under a dialog of the shell
	 * that is a still image of it.
	 */
	private isInstanceShown(instance: IHostedWorkbenchInstance): boolean {
		return instance.visible
			&& instance.instanceId === this.activeInstanceId
			&& !instance.disposed
			&& instance.state !== 'crashed'
			&& instance.state !== 'unloaded';
	}

	private isViewActuallyVisible(instance: IHostedWorkbenchInstance): boolean {
		return this.isInstanceShown(instance) && !this.overlayOccluded;
	}

	/** Tells the window whose state its native window controls show. */
	private updateWindowControlsSurface(): void {
		const active = this.getActiveInstance();
		this.window.hucodeOmniWindowControls?.show(
			active && this.isInstanceShown(active)
				? active.instanceId
				: undefined
		);
	}

	private reconcileViewVisibility(reason: string): void {
		this.traceRestore(`reconcile:visibility reason=${reason}`);
		this.updateWindowControlsSurface();
		const instances = Array.from(this.instancesById.values());
		for (const instance of instances) {
			if (!this.isViewActuallyVisible(instance)) {
				this.applyInstanceViewVisibility(instance, false);
			}
		}

		for (const instance of instances) {
			if (this.isViewActuallyVisible(instance)) {
				this.applyInstanceViewVisibility(instance, true);
			}
		}
	}

	private applyInstanceViewVisibility(
		instance: IHostedWorkbenchInstance,
		visible: boolean
	): void {
		const wasActuallyVisible = instance.attached && visible;
		this.traceRestore(
			`visibility requested=${instance.visible} actual=${visible} ` +
			`wasActual=${wasActuallyVisible} attached=${instance.attached}`,
			instance
		);
		const view = instance.view;
		const webContents = this.getLiveWebContents(instance);
		if (view && !webContents) {
			instance.attached = false;
			return;
		}

		if (!visible && webContents?.isFocused()) {
			this.window.win?.webContents.focus();
		}
		if (view && webContents) {
			if (visible) {
				this.attachInstanceView(instance);
				if (!wasActuallyVisible) {
					this.setInstanceBounds(instance, this.bounds);
				}
				view.setVisible(true);
				this.browserViewMainService.setHostedWebContentsVisible(
					webContents.id,
					true
				);
			} else {
				this.browserViewMainService.setHostedWebContentsVisible(
					webContents.id,
					false
				);
				view.setVisible(false);
				this.detachInstanceView(instance);
			}
		}
		if (visible) {
			this.bringInstanceToFront(instance);
			if (
				!wasActuallyVisible &&
				instance.instanceId === this.activeInstanceId
			) {
				webContents?.invalidate();
			}
		}
	}

	private canBringInstanceToFront(
		instance: IHostedWorkbenchInstance
	): boolean {
		return this.isViewActuallyVisible(instance)
			&& (
				!instance.view
				|| !!this.getLiveWebContents(instance)
			);
	}

	private getLiveWebContents(
		instance: IHostedWorkbenchInstance
	): Electron.WebContents | undefined {
		const webContents = instance.view?.webContents;
		if (!webContents || webContents.isDestroyed()) {
			return undefined;
		}

		return webContents;
	}

	private attachInstanceView(instance: IHostedWorkbenchInstance): void {
		if (!instance.view || !this.window.win) {
			return;
		}

		// Re-adding an attached Electron View moves it above its siblings.
		this.window.win.contentView.addChildView(instance.view);
		instance.attached = true;
	}

	private detachInstanceView(instance: IHostedWorkbenchInstance): void {
		if (!instance.view || !this.window.win || !instance.attached) {
			return;
		}

		this.window.win.contentView.removeChildView(instance.view);
		instance.attached = false;
	}

	private bringInstanceToFront(instance: IHostedWorkbenchInstance): void {
		if (!this.canBringInstanceToFront(instance)) {
			return;
		}

		const webContents = this.getLiveWebContents(instance);
		if (!instance.view || !webContents) {
			return;
		}

		this.attachInstanceView(instance);
		this.browserViewMainService.bringHostedBrowserViewsToFront(
			webContents.id
		);
	}

	private setInstanceBounds(
		instance: IHostedWorkbenchInstance,
		bounds: IRectangle
	): void {
		if (!instance.view || !this.window.win) {
			return;
		}

		const zoomFactor = this.window.win.webContents.getZoomFactor();
		const appliedBounds = {
			x: Math.round(bounds.x * zoomFactor),
			y: Math.round(bounds.y * zoomFactor),
			width: Math.round(bounds.width * zoomFactor),
			height: Math.round(bounds.height * zoomFactor),
		};
		// Before the bounds, so that the page more often knows its new place by
		// the time it gets its new size. It handles the other order too.
		this.publishWindowGeometry(instance, appliedBounds);
		if (instance.appliedBounds &&
			instance.appliedBounds.x === appliedBounds.x &&
			instance.appliedBounds.y === appliedBounds.y &&
			instance.appliedBounds.width === appliedBounds.width &&
			instance.appliedBounds.height === appliedBounds.height) {
			return;
		}
		instance.view.setBounds(appliedBounds);
		instance.appliedBounds = appliedBounds;
	}

	/** Tells one page where its view with `appliedBounds` sits in the window. */
	private publishWindowGeometry(
		instance: IHostedWorkbenchInstance,
		appliedBounds: IRectangle
	): void {
		if (
			appliedBounds.width > 0 &&
			appliedBounds.x > 0 &&
			this.projectsSidebarVisible
		) {
			this.appliedProjectsWidth = appliedBounds.x;
		}
		const windowGeometry = this.toWindowGeometry(appliedBounds);
		if (areHucodeHostedWindowGeometriesEqual(
			instance.windowGeometry,
			windowGeometry
		)) {
			return;
		}
		instance.windowGeometry = windowGeometry;
		// A page that loads now has no connection yet, only its configuration.
		if (instance.configuration) {
			this.updateHostedConfiguration(instance, {
				...instance.configuration,
				hostedWindowGeometry: windowGeometry,
			});
		}
		this._onDidChangeWindowGeometry.fire(instance.instanceId);
	}

	/**
	 * Before the shell has laid out, views have no size. The window's content
	 * then stands in for the right edge, which every view reaches.
	 */
	private toWindowGeometry(
		appliedBounds: IRectangle | undefined
	): IHucodeHostedWindowGeometry {
		return {
			windowWidth: appliedBounds && appliedBounds.width > 0
				? appliedBounds.x + appliedBounds.width
				: this.window.win?.getContentBounds().width ?? 0,
			...(this.appliedProjectsWidth === undefined
				? {}
				: { projectsWidth: this.appliedProjectsWidth }),
			projectsVisible: this.projectsSidebarVisible,
		};
	}

	private updateHostedConfiguration(
		instance: IHostedWorkbenchInstance,
		configuration: INativeWindowConfiguration
	): void {
		instance.configuration = configuration;
		instance.configObjectUrl?.update(configuration);
	}

	private expandActiveInstanceToWindowLeft(): void {
		const activeInstance = this.getActiveInstance();
		if (
			!activeInstance
			|| !this.isViewActuallyVisible(activeInstance)
			|| !this.window.win
		) {
			return;
		}

		// The shell measures in its CSS pixels, the window in DIPs.
		const contentBounds = this.window.win.getContentBounds();
		const zoomFactor = this.window.win.webContents.getZoomFactor();
		const contentWidth = contentBounds.width / zoomFactor;
		const contentHeight = contentBounds.height / zoomFactor;
		const width = this.bounds.width > 0
			? Math.max(this.bounds.x + this.bounds.width, contentWidth)
			: contentWidth;
		const height = this.bounds.height > 0
			? Math.max(this.bounds.height, contentHeight)
			: contentHeight;

		this.setInstanceBounds(activeInstance, {
			x: 0,
			y: 0,
			width,
			height,
		});
		this.bringInstanceToFront(activeInstance);
	}

	private bringActiveInstanceToFront(): void {
		const activeInstance = this.getActiveInstance();
		if (activeInstance && this.isViewActuallyVisible(activeInstance)) {
			this.bringInstanceToFront(activeInstance);
		}
	}

	private trustView(instance: IHostedWorkbenchInstance): void {
		const view = instance.view;
		if (!view) {
			return;
		}

		if (instance.trustedWebContentsId !== view.webContents.id) {
			instance.trustedWebContentsId = view.webContents.id;
			this.trustHostedWorkspaceWebContents(
				view.webContents.id,
				instance.instanceId
			);
		}

		const processId = view.webContents.getProcessId();
		if (processId > 0 && !instance.trustedProcessIds.has(processId)) {
			instance.trustedProcessIds.add(processId);
			this.trustHostedWorkspaceProcess(processId);
		}
	}

	/** Cuts off an instance whose renderer ended or is about to. */
	private untrustView(instance: IHostedWorkbenchInstance): void {
		this.invalidateHostedShellBinding(instance);
		if (typeof instance.trustedWebContentsId === 'number') {
			// Once per renderer: its late end must not affect a newer instance
			// that took over the ID.
			this.window.hucodeOmniWindowControls?.remove(instance.instanceId);
			this.untrustHostedWorkspaceWebContents(
				instance.trustedWebContentsId,
				instance.instanceId
			);
			instance.trustedWebContentsId = undefined;
		}

		for (const processId of instance.trustedProcessIds) {
			this.untrustHostedWorkspaceProcess(processId);
		}

		instance.trustedProcessIds.clear();
	}

	private invalidateHostedShellBinding(
		instance: IHostedWorkbenchInstance
	): void {
		instance.connectionGeneration++;
		const webContentsId = instance.trustedWebContentsId ??
			instance.view?.webContents.id;
		if (typeof webContentsId === 'number') {
			this.invalidateHostedShellConnection(webContentsId);
		}
	}

	private isCurrentHostedShellBinding(
		instance: IHostedWorkbenchInstance,
		binding: IHucodeHostedShellBinding
	): boolean {
		return binding.windowId === this.window.id &&
			binding.instanceId === instance.instanceId &&
			binding.connectionGeneration === instance.connectionGeneration &&
			this.instancesById.get(instance.instanceId) === instance &&
			!instance.disposed &&
			instance.trustedWebContentsId === instance.view?.webContents.id;
	}

	private getBoundHostedShellInstance(
		binding: IHucodeHostedShellBinding,
		requireActiveVisible = false
	): IHostedWorkbenchInstance | undefined {
		const instance = this.instancesById.get(binding.instanceId);
		if (!instance || !this.isCurrentHostedShellBinding(instance, binding)) {
			return undefined;
		}
		if (requireActiveVisible && (
			this.activeInstanceId !== instance.instanceId ||
			!instance.visible ||
			this.overlayOcclusionRequested
		)) {
			return undefined;
		}
		return instance;
	}

	private getOwnershipOwner(instanceId: string) {
		return {
			kind: 'hosted' as const,
			windowId: this.window.id,
			instanceId,
		};
	}

	private async reserveInstanceOwnership(
		instance: IHostedWorkbenchInstance
	): Promise<boolean> {
		if (instance.ownership) {
			return true;
		}

		const restoreGeneration = this.restoreGeneration;
		while (!this.shuttingDown && !this._store.isDisposed &&
			this.restoreGeneration === restoreGeneration) {
			const outcome = this.ownershipCoordinator.reserve(
				instance.ownershipPath,
				this.getOwnershipOwner(instance.instanceId)
			);
			if (outcome.kind === 'reserved') {
				instance.ownership = outcome.reservation;
				return true;
			}
			if (outcome.kind === 'current-owner') {
				return false;
			}

			let settled = await outcome.settled;
			while (settled.kind === 'recovering') {
				settled = await settled.settled;
			}
			if (settled.kind === 'published') {
				return false;
			}
		}

		return false;
	}

	private seedInstanceOwnership(
		instance: IHostedWorkbenchInstance,
		phase: 'live' | 'recovering' = 'live'
	): boolean {
		const outcome = this.ownershipCoordinator.seed({
			path: instance.ownershipPath,
			owner: this.getOwnershipOwner(instance.instanceId),
			phase,
		});
		if (outcome.kind === 'conflict') {
			return false;
		}
		instance.ownership = outcome.token;
		return true;
	}

	private publishInstanceOwnership(
		instance: IHostedWorkbenchInstance
	): boolean {
		return !!instance.ownership &&
			this.ownershipCoordinator.publish(instance.ownership).kind ===
			'published';
	}

	private markInstanceOwnershipRecovering(
		instance: IHostedWorkbenchInstance
	): void {
		if (instance.ownership) {
			this.ownershipCoordinator.markRecovering(instance.ownership);
		}
	}

	private releaseInstanceOwnership(
		instance: IHostedWorkbenchInstance
	): void {
		if (!instance.ownership) {
			return;
		}
		this.ownershipCoordinator.release(instance.ownership);
		instance.ownership = undefined;
	}

	/** Releases everything that this window's hosted workbenches own. */
	private releaseWindowOwnership(): void {
		this.ownershipCoordinator.releaseOwners(owner =>
			owner.kind === 'hosted' && owner.windowId === this.window.id
		);
	}

	/**
	 * Restores the workbenches once. Returns without a restore when the
	 * controller is disposed or a reloading shell takes too long to load. In
	 * the latter case the restore follows when the shell has loaded.
	 */
	async ensureRestored(): Promise<void> {
		if (this.restored) {
			return;
		}
		// A window reload abandons a restore, so wait for the one after it.
		while (!this.restored) {
			if (this._store.isDisposed) {
				return;
			}
			await this.beforeRestore();
			const shellReload = this.shellReload.value;
			if (shellReload) {
				await shellReload.waitEnded;
				if (this.shellReload.value === shellReload) {
					return;
				}
			} else if (!this._store.isDisposed) {
				await (this.runningRestore ??= this.startRestore()).p;
			}
		}
		if (!this.catalogReconciledAfterRestore && this.authoritativeCatalog) {
			this.catalogReconciledAfterRestore = true;
			if (this.reconcileAuthoritativeProjectCatalog(
				this.authoritativeCatalog
			)) {
				this.emitState();
			}
		}
	}

	private startRestore(): DeferredPromise<void> {
		const restore = new DeferredPromise<void>();
		void restore.settleWith(this.restoreResidentWorkspaces().finally(() => {
			if (this.runningRestore === restore) {
				this.runningRestore = undefined;
			}
		}));
		return restore;
	}

	private async restoreResidentWorkspaces(): Promise<void> {
		if (this.restored) {
			return;
		}

		const restoreGeneration = this.restoreGeneration;
		const isCurrentRestore = () =>
			this.restoreGeneration === restoreGeneration;
		const restorePolicy =
			this.shellRestorePolicy ?? this.readRestorePolicy();
		const restoreEntries = this.window.config?.omniResidentWorkspaces ?? [];
		const adoptedLegacyPaths =
			this.adoptLegacyRetainedWorkbenches(restoreEntries);
		const configuredActiveWorktreePath =
			this.window.config?.omniActiveWorktreePath;
		const retainedRecords = this.retainedWorkbenches.all
			.filter(record => record.desiredState === 'loaded')
			.map(record => ({
				record,
				worktreePath: URI.revive(record.folderUri).fsPath,
			}));
		const projectEntries = restoreEntries.filter(entry => !!entry.projectId);
		// Resolve every path the restore can touch before the synchronous
		// candidate, dormant, and pending batches below.
		const resolvePath = await resolveHucodeDesktopWorkbenchPaths([
			...adoptedLegacyPaths,
			...retainedRecords.map(({ worktreePath }) => worktreePath),
			...projectEntries.map(entry => entry.worktreePath),
		], path => this.resolvePath(path));
		if (await this.isRestoreAbandoned(restoreGeneration)) {
			return;
		}
		const legacyCandidateIds = new Map(adoptedLegacyPaths.map(path => [
			getProjectManagerPathComparisonKey(path, isLinux),
			getHucodeLegacyRetainedRestoreCandidateId(resolvePath(path)),
		]));
		const isPersistedActive = (worktreePath: string) =>
			configuredActiveWorktreePath !== undefined &&
			pathsEqual(configuredActiveWorktreePath, worktreePath);
		const restoreCandidates: IHucodeHostedRestoreCandidate[] = [
			...retainedRecords.map(({ record, worktreePath }) => ({
				path: worktreePath,
				stableInstanceId: legacyCandidateIds.get(
					getProjectManagerPathComparisonKey(worktreePath, isLinux)
				) ?? getHucodeRetainedRestoreCandidateId(record.id),
				persistedActive: isPersistedActive(worktreePath),
				lastActiveAt: record.lastActiveAt,
			})),
			...projectEntries.map(entry => ({
				path: entry.worktreePath,
				stableInstanceId: getHucodeProjectRestoreCandidateId(
					entry.projectId!,
					entry.worktreePath
				),
				persistedActive: isPersistedActive(entry.worktreePath),
				lastActiveAt: entry.lastActiveAt,
			})),
		];
		const selected = await this.selectRestoreCandidates(restoreCandidates);
		if (await this.isRestoreAbandoned(restoreGeneration)) {
			return;
		}
		// A catalog synchronization during the awaits above can remap a
		// record to its global id or drop it. Act on each candidate's current
		// record, and skip one that vanished or is no longer desired loaded.
		const retainedCandidates = retainedRecords.flatMap(
			({ record: snapshot, worktreePath }, index) => {
				const record = this.retainedWorkbenches.getByUri(
					URI.revive(snapshot.folderUri)
				);
				if (record?.desiredState !== 'loaded') {
					return [];
				}
				if (!selected[index]) {
					this.retainedWorkbenches.update(record.id, {
						desiredState: 'unloaded',
					});
					return [];
				}
				return [{
					worktreePath,
					retainedWorkbenchId: record.id,
					lastActiveAt: record.lastActiveAt,
				}];
			}
		);
		const projectCandidates = projectEntries
			.filter((_entry, index) => selected[retainedRecords.length + index])
			.map(entry => ({
				worktreePath: entry.worktreePath,
				projectId: entry.projectId,
				lastActiveAt: entry.lastActiveAt,
			}));
		const candidates = [...projectCandidates, ...retainedCandidates];
		if (!candidates.length) {
			this.traceRestore('restore:start entries=0');
			this.holdsRestoreList = true;
			this.restored = true;
			this.emitState();
			return;
		}

		const plan = createHostedWorkbenchRestorePlan(
			candidates,
			configuredActiveWorktreePath,
			restorePolicy,
			pathsEqual
		);
		const activeWorktreePath = plan.eager[0]?.worktreePath;
		this.traceRestore(
			`restore:start entries=${candidates.length} ` +
			`active=${activeWorktreePath ?? '<none>'}`
		);
		this.createDormantInstances(plan.dormant, resolvePath);
		this.createRestorePendingInstances(
			plan.eager,
			activeWorktreePath,
			resolvePath
		);
		this.holdsRestoreList = true;

		for (const [index, entry] of plan.eager.entries()) {
			try {
				this.traceRestore(
					`restore:entry index=${index + 1}/${plan.eager.length} ` +
					`makeActive=${entry.worktreePath === activeWorktreePath} ` +
					`path=${entry.worktreePath}`
				);
				const folderStat = await this.getHostedWorkspaceFolderStat(
					entry.worktreePath
				);
				if (await this.isRestoreAbandoned(restoreGeneration)) {
					return;
				}
				await this.createOrRestoreInstance(
					entry.worktreePath,
					folderStat,
					resolvePath(entry.worktreePath),
					entry.projectId,
					entry.worktreePath === activeWorktreePath,
					undefined,
					undefined,
					isCurrentRestore
				);
			} catch (error) {
				this.logService.warn(
					`[HucodeShellMainService] Failed to restore hosted ` +
					`workspace ${entry.worktreePath}: ${error}`
				);
				if (isCurrentRestore()) {
					this.makePendingInstanceDormant(entry);
				}
			}
			if (!isCurrentRestore()) {
				return;
			}
		}
		if (!this.getActiveInstance() && restorePolicy === 'active') {
			for (const entry of [...plan.dormant].sort((a, b) =>
				(b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)
			)) {
				try {
					const folderStat = await this.getHostedWorkspaceFolderStat(
						entry.worktreePath
					);
					if (await this.isRestoreAbandoned(restoreGeneration)) {
						return;
					}
					const instance = await this.createOrRestoreInstance(
						entry.worktreePath,
						folderStat,
						resolvePath(entry.worktreePath),
						entry.projectId,
						true,
						undefined,
						undefined,
						isCurrentRestore
					);
					if (instance) {
						break;
					}
				} catch (error) {
					this.logService.warn(
						'[HucodeShellMainService] Failed to restore fallback ' +
						`workspace ${entry.worktreePath}: ${error}`
					);
				}
			}
			if (!isCurrentRestore()) {
				return;
			}
		}

		this.restored = true;
		this.activateMostRecentRestoredInstance();
		this.traceRestore('restore:complete');
		this.emitState();
	}

	/**
	 * Abandons a restore after one of its awaits when the controller was
	 * disposed or its window unloaded. Continuing would create reservations
	 * that nothing settles, and other windows waiting on them would hang. A
	 * window unload that is still undecided is awaited first, because the
	 * restore has to go on when the user cancels it. After a reload, `restored`
	 * stays `false` for the restore that follows it.
	 */
	private async isRestoreAbandoned(
		restoreGeneration: number
	): Promise<boolean> {
		const unloading = this.windowUnload;
		const unloaded = !!unloading &&
			!await unloading.catch(() => true /* vetoed */);
		if (this.restoreGeneration !== restoreGeneration) {
			return true;
		}
		if (!unloaded && !this._store.isDisposed && !this.shuttingDown) {
			return false;
		}
		this.holdsRestoreList = true;
		this.restored = true;
		return true;
	}

	/**
	 * Retains project-less legacy restore entries. Returns the paths that had
	 * no retained record, which keep a legacy restore-candidate ID.
	 */
	private adoptLegacyRetainedWorkbenches(
		entries: readonly IOmniWorkspaceRestoreEntry[]
	): string[] {
		const adoptedPaths: string[] = [];
		for (const entry of entries) {
			if (!entry.projectId) {
				const folderUri = URI.file(entry.worktreePath);
				const existing = this.retainedWorkbenches.getByUri(folderUri);
				this.retainWorkbenchRecord(
					folderUri,
					'loaded',
					entry.lastActiveAt
				);
				if (!existing) {
					adoptedPaths.push(entry.worktreePath);
				}
			}
		}
		return adoptedPaths;
	}

	private createDormantInstances(
		entries: readonly {
			readonly projectId?: string;
			readonly worktreePath: string;
			readonly lastActiveAt?: number;
		}[],
		resolvePath: HucodeDesktopWorkbenchPathLookup
	): void {
		for (const entry of entries) {
			if (this.hostedWorkspaces.getInstanceByPath(entry.worktreePath)) {
				continue;
			}

			const instance: IHostedWorkbenchInstance = {
				instanceId: this.createInstanceId(),
				projectId: entry.projectId,
				worktreePath: entry.worktreePath,
				ownershipPath: resolvePath(entry.worktreePath),
				trustedProcessIds: new Set<number>(),
				attached: false,
				state: 'dormant',
				visible: false,
				focused: false,
				lastActiveAt: entry.lastActiveAt,
				lifecycleGeneration: 0,
				connectionGeneration: 0,
				documentGeneration: 0,
				disposed: false,
			};
			if (!this.seedInstanceOwnership(instance)) {
				this.markRetainedWorkbenchOwnershipConflict(entry.worktreePath);
				continue;
			}
			this.hostedWorkspaces.addInstance(instance);
		}
	}

	/** Settles an instance that its restore could not start. */
	private makePendingInstanceDormant(entry: {
		readonly worktreePath: string;
		readonly lastActiveAt?: number;
	}): void {
		const instance =
			this.hostedWorkspaces.getInstanceByPath(entry.worktreePath);
		if (instance?.state !== 'restore-pending') {
			return;
		}
		instance.state = 'dormant';
		instance.lastActiveAt = entry.lastActiveAt;
		this.publishInstanceOwnership(instance);
		if (this.activeInstanceId === instance.instanceId) {
			this.activeInstanceId = undefined;
		}
	}

	private activateMostRecentRestoredInstance(): void {
		if (this.getActiveInstance()) {
			return;
		}

		const nextActive = getMostRecentHostedWorkspace(
			this.instancesById.values(),
			undefined,
			instance => instance.disposed
		);

		if (nextActive) {
			this.activateInstance(nextActive);
		}
	}

	private createRestorePendingInstances(
		entries: readonly {
			readonly projectId?: string;
			readonly worktreePath: string;
			readonly lastActiveAt?: number;
		}[],
		activeWorktreePath: string | undefined,
		resolvePath: HucodeDesktopWorkbenchPathLookup
	): void {
		for (const entry of entries) {
			if (this.hostedWorkspaces.getInstanceByPath(entry.worktreePath)) {
				continue;
			}

			const instance: IHostedWorkbenchInstance = {
				instanceId: this.createInstanceId(),
				projectId: entry.projectId,
				worktreePath: entry.worktreePath,
				ownershipPath: resolvePath(entry.worktreePath),
				trustedProcessIds: new Set<number>(),
				attached: false,
				state: 'restore-pending',
				visible: false,
				focused: false,
				lastActiveAt: entry.worktreePath === activeWorktreePath
					? this.now()
					: entry.lastActiveAt,
				lifecycleGeneration: 0,
				connectionGeneration: 0,
				documentGeneration: 0,
				disposed: false,
			};
			const reservation = this.ownershipCoordinator.reserve(
				instance.ownershipPath,
				this.getOwnershipOwner(instance.instanceId)
			);
			if (reservation.kind !== 'reserved') {
				this.markRetainedWorkbenchOwnershipConflict(entry.worktreePath);
				continue;
			}
			instance.ownership = reservation.reservation;
			this.hostedWorkspaces.addInstance(instance);
			if (entry.worktreePath === activeWorktreePath) {
				this.activeInstanceId = instance.instanceId;
			}
			this.traceRestore('restore:pending', instance);
		}

		this.emitState();
	}

	/**
	 * Advances the folder-status epoch for a path. Every synchronous
	 * `folderStatus` write goes through this so that a pending crash probe
	 * started before the write cannot overwrite it.
	 */
	private advanceFolderStatusEpoch(worktreePath: string): number {
		const key = getProjectManagerPathComparisonKey(worktreePath, isLinux);
		const epoch = (this.folderStatusEpochs.get(key) ?? 0) + 1;
		this.folderStatusEpochs.set(key, epoch);
		return epoch;
	}

	/** Retains a folder record; retaining also clears its folder status. */
	private retainWorkbenchRecord(
		folderUri: URI,
		desiredState: HucodeRetainedWorkbenchDesiredState,
		lastActiveAt?: number
	): IHucodeRetainedWorkbench {
		this.advanceFolderStatusEpoch(folderUri.fsPath);
		return this.retainedWorkbenches.retain(
			folderUri,
			desiredState,
			lastActiveAt
		);
	}

	/** Updates a retained record, including a synchronous folder status. */
	private updateRetainedWorkbenchFolderStatus(
		record: IHucodeRetainedWorkbench,
		update: Partial<Pick<
			IHucodeRetainedWorkbench,
			'desiredState' | 'lastActiveAt'
		>> & {
			readonly folderStatus: IHucodeRetainedWorkbench['folderStatus'];
		}
	): IHucodeRetainedWorkbench | undefined {
		this.advanceFolderStatusEpoch(URI.revive(record.folderUri).fsPath);
		return this.retainedWorkbenches.update(record.id, update);
	}

	private markRetainedWorkbenchOwnershipConflict(
		worktreePath: string
	): void {
		const retained = this.retainedWorkbenches.getByUri(URI.file(worktreePath));
		if (retained) {
			this.retainedWorkbenches.update(retained.id, {
				desiredState: 'unloaded',
			});
		}
	}

	/**
	 * Returns a check that is true until the user closes the folder's row in
	 * this window. An open must not change anything once it is false.
	 */
	trackOpenRequest(worktreePath: string): () => boolean {
		return this.closedWorkbenchRows.track(worktreePath);
	}

	/**
	 * Creates or activates a hosted workbench after main-process routing. Returns
	 * false when it cannot because the folder is missing, and true otherwise,
	 * including for a request that no longer applies.
	 */
	async openAdmittedWorkspace(
		worktreePath: string,
		projectId?: string,
		canActivate: () => boolean = () => true,
		canApply: () => boolean = () => true,
		beforeCreate?: (canApply: () => boolean) => Promise<void>
	): Promise<boolean> {
		if (this.shuttingDown) {
			return true;
		}

		const isRowOpen = this.trackOpenRequest(worktreePath);
		await this.ensureRestored();
		// A window reload drops an open that already started.
		const restoreGeneration = this.restoreGeneration;
		const requestCanApply = canApply;
		canApply = () => this.restoreGeneration === restoreGeneration &&
			isRowOpen() && requestCanApply();
		if (!this.restored || this.shuttingDown || !canApply()) {
			return true;
		}

		// Take the activation intent at request time so that overlapping opens
		// keep request order even when their folder stats finish out of order.
		const activationIntent = ++this.activationIntentGeneration;
		// Stat the folder and resolve its ownership key before admission, never
		// inside it. Each completes in its own libuv callback, and Node drains
		// microtasks after every callback, so the admission below runs its
		// existing-instance check, registration, and reservation without
		// interleaving with another open's admission, exactly as when the stat
		// was synchronous. A live instance needs neither: the existing-live
		// branch below activates it without reaching createOrRestoreInstance.
		const requested = this.hostedWorkspaces.getInstanceByPath(worktreePath);
		let folder: Awaited<ReturnType<typeof this.prepareAdmission>> | undefined;
		try {
			folder = requested && this.isOpenableLiveInstance(requested)
				? undefined
				: await this.prepareAdmission(worktreePath);
		} catch (error) {
			if (!canApply()) {
				return true;
			}
			throw error;
		}
		if (folder &&
			(this.shuttingDown || !canApply() || this._store.isDisposed)) {
			return true;
		}
		// An open through a symlink alias of a folder that a live instance in
		// this window already serves continues under that instance's own path,
		// as routeWorkspaceOpen does once the owner is visible. The base
		// existing-live branch below then activates it in request order. The
		// owner is always registered by now: an admission's chain from its
		// prepared stat to registration is microtask-only unless an onboarding
		// beforeCreate runs, and that window exists for same-path opens too.
		const aliasedInstance = folder &&
			!this.hostedWorkspaces.getInstanceByPath(worktreePath)
			? this.getOpenableLiveOwnerInstance(folder.ownershipPath)
			: undefined;
		if (aliasedInstance) {
			worktreePath = aliasedInstance.worktreePath;
		}

		const retainedBeforeOpen = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		const retainedSnapshot = retainedBeforeOpen && {
			...retainedBeforeOpen,
		};
		const pathKey = getProjectManagerPathComparisonKey(worktreePath, isLinux);
		const pendingRecovery = this.crashRecoveries.get(pathKey);
		if (pendingRecovery) {
			pendingRecovery.instance.projectId =
				this.resolveProjectIdAgainstCatalog(
					worktreePath,
					projectId ?? pendingRecovery.instance.projectId
				);
			// An open whose stat finished after a newer request must not
			// replace that request's activation.
			if (activationIntent === this.activationIntentGeneration) {
				pendingRecovery.activationIntent = activationIntent;
				pendingRecovery.canActivate = canActivate;
				pendingRecovery.canApply = canApply;
			}
			await pendingRecovery.completed;
			return true;
		}
		let existing = this.hostedWorkspaces.getInstanceByPath(worktreePath);
		const instanceBeforeTeardown = existing;
		let recoveryOperation: ICrashRecoveryOperation | undefined;
		let effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			projectId ?? existing?.projectId
		);

		if (existing) {
			if (
				!existing.disposed &&
				existing.state !== 'crashed' &&
				existing.state !== 'unloaded' &&
				existing.state !== 'dormant' &&
				existing.state !== 'restore-pending'
			) {
				const retained = this.retainedWorkbenches.getByUri(
					URI.file(worktreePath)
				);
				if (effectiveProjectId && retained) {
					this.retainedWorkbenches.dismiss(retained.id);
				} else if (!effectiveProjectId) {
					this.retainWorkbenchRecord(
						URI.file(worktreePath),
						'loaded'
					);
				}
				existing.projectId = effectiveProjectId;
				if (canActivate()) {
					this.activateInstance(existing, activationIntent);
				}
				return true;
			}

			if (existing.state !== 'dormant' &&
				existing.state !== 'restore-pending') {
				if (existing.state === 'crashed' && existing.ownership) {
					const instanceId = this.createInstanceId();
					const reassigned = this.ownershipCoordinator.reassign(
						existing.ownership,
						this.getOwnershipOwner(instanceId)
					);
					if (reassigned.kind !== 'reassigned') {
						return true;
					}
					let completeRecovery!: () => void;
					const completed = new Promise<void>(resolve => {
						completeRecovery = resolve;
					});
					const recoveryInstance: IHostedWorkbenchInstance = {
						instanceId,
						projectId: effectiveProjectId,
						worktreePath,
						ownershipPath: existing.ownershipPath,
						trustedProcessIds: new Set<number>(),
						attached: false,
						state: 'restore-pending',
						visible: false,
						focused: false,
						lastActiveAt: this.now(),
						lifecycleGeneration: 0,
						connectionGeneration: 0,
						documentGeneration: 0,
						ownership: reassigned.reservation,
						disposed: false,
					};
					recoveryOperation = {
						instance: recoveryInstance,
						completed,
						complete: completeRecovery,
						activationIntent,
						canActivate,
						canApply,
					};
					this.crashRecoveries.set(pathKey, recoveryOperation);
					this.hostedWorkspaces.addInstance(recoveryInstance);
					existing.ownership = undefined;
				}
				try {
					this.destroyInstance(existing, true);
					// Catalog updates and newer opens that the teardown triggered
					// go first; everything below re-reads what they changed.
					await Promise.resolve();
				} catch (error) {
					if (recoveryOperation) {
						this.hostedWorkspaces.removeInstance(
							recoveryOperation.instance
						);
						this.releaseInstanceOwnership(
							recoveryOperation.instance
						);
						this.finishCrashRecovery(pathKey, recoveryOperation);
					}
					throw error;
				}
				if (!canApply()) {
					if (recoveryOperation) {
						this.hostedWorkspaces.removeInstance(
							recoveryOperation.instance
						);
						this.releaseInstanceOwnership(
							recoveryOperation.instance
						);
						this.finishCrashRecovery(pathKey, recoveryOperation);
					}
					this.emitState();
					return true;
				}
			}
		}

		existing = this.hostedWorkspaces.getInstanceByPath(worktreePath);
		effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			existing && existing !== instanceBeforeTeardown
				? existing.projectId
				: projectId ?? existing?.projectId
		);
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		if (effectiveProjectId && retained) {
			this.retainedWorkbenches.dismiss(retained.id);
		} else if (!effectiveProjectId) {
			this.retainWorkbenchRecord(
				URI.file(worktreePath),
				'loaded'
			);
		}
		if (existing && (
			existing !== recoveryOperation?.instance &&
			!existing.disposed &&
			existing.state !== 'crashed' &&
			existing.state !== 'unloaded' &&
			existing.state !== 'dormant' &&
			existing.state !== 'restore-pending'
		)) {
			existing.projectId = effectiveProjectId;
			if (activationIntent === this.activationIntentGeneration &&
				canActivate()) {
				this.activateInstance(existing, activationIntent);
			}
			return true;
		}

		// Unreachable without a prepared admission: a live instance at request
		// time takes the existing-live branch above. Prepare defensively.
		const admission = folder ?? await this.prepareAdmission(worktreePath);
		let supersededOpenRolledBack = false;
		let created: IHostedWorkbenchInstance | undefined;
		try {
			created = await this.createOrRestoreInstance(
				worktreePath,
				admission.stat,
				admission.ownershipPath,
				effectiveProjectId,
				true,
				recoveryOperation ? undefined : activationIntent,
				recoveryOperation
					? () => recoveryOperation!.activationIntent ===
						this.activationIntentGeneration &&
						recoveryOperation!.canActivate()
					: canActivate,
				recoveryOperation
					? () => recoveryOperation!.canApply()
					: canApply,
				() => supersededOpenRolledBack = true,
				beforeCreate
			);
		} catch (error) {
			// Closing the row aborts the page load of its workbench.
			if (!isRowOpen()) {
				return true;
			}
			throw error;
		} finally {
			if (recoveryOperation) {
				this.finishCrashRecovery(pathKey, recoveryOperation);
			}
		}
		if (this.restoreGeneration !== restoreGeneration) {
			// The restore after the window reload owns the record now.
			return admission.stat !== undefined;
		}
		if (!created && canApply()) {
			const ownership = this.ownershipCoordinator.lookup(
				admission.ownershipPath
			);
			if (ownership.kind === 'current-owner' && (
				ownership.ownership.owner.kind !== 'hosted' ||
				ownership.ownership.owner.windowId !== this.window.id
			)) {
				this.markRetainedWorkbenchOwnershipConflict(worktreePath);
			}
		}
		// Closing the row already settled its record.
		if (supersededOpenRolledBack && isRowOpen()) {
			if (retainedSnapshot) {
				const restored = this.updateRetainedWorkbenchFolderStatus(
					retainedSnapshot,
					{
						desiredState: retainedSnapshot.desiredState,
						folderStatus: retainedSnapshot.folderStatus,
						lastActiveAt: retainedSnapshot.lastActiveAt,
					}
				);
				if (!restored) {
					this.retainedWorkbenches.restore(retainedSnapshot);
				}
			} else if (!retained &&
				!this.hostedWorkspaces.getInstanceByPath(worktreePath)) {
				const createdRetained = this.retainedWorkbenches.getByUri(
					URI.file(worktreePath)
				);
				if (createdRetained) {
					this.retainedWorkbenches.dismiss(createdRetained.id);
				}
			}
			this.emitState();
		}
		return admission.stat !== undefined;
	}

	private finishCrashRecovery(
		pathKey: string,
		operation: ICrashRecoveryOperation
	): void {
		if (this.crashRecoveries.get(pathKey) === operation) {
			this.crashRecoveries.delete(pathKey);
		}
		operation.complete();
	}

	/** Retains and opens a workbench for controller-level admission tests. */
	async retainAndOpenAdmittedWorkbench(folderUri: URI): Promise<void> {
		this.retainWorkbenchRecord(folderUri, 'unloaded');
		await this.openAdmittedWorkspace(folderUri.fsPath);
	}

	/** Recreates a usable hosted owner after a standalone transfer failed. */
	async recoverTransferredWorkspace(
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkbenchInstance | undefined> {
		await this.openAdmittedWorkspace(worktreePath, projectId);
		return this.getState().instances.find(instance =>
			pathsEqual(instance.worktreePath, worktreePath) && (
				instance.state === 'loading' ||
				instance.state === 'loaded' ||
				instance.state === 'active'
			)
		);
	}

	/** Records an arbitrary workbench before main-process admission. */
	retainWorkbench(folderUri: URI): void {
		this.retainWorkbenchRecord(folderUri, 'unloaded');
		this.emitState();
	}

	/** Applies the authoritative catalog while preserving session lifecycle. */
	synchronizeGlobalWorkbenchCatalog(
		catalog: ProjectCatalogSnapshot
	): void {
		this.globalCatalogHydrated = true;
		this.authoritativeCatalog = catalog;
		const workbenches = catalog.workbenches;
		const savedRecords = this.retainedWorkbenches.all.filter(record =>
			this.globalWorkbenchIds.has(record.id));
		this.globalWorkbenchIds = new Set(workbenches.map(workbench => workbench.id));
		const pendingPathKeys = new Set(this.pendingWorkbenchAdoptions.keys());
		let changed = this.retainedWorkbenches.synchronizeGlobalRecords(
			workbenches,
			record => {
				const worktreePath = URI.revive(record.folderUri).fsPath;
				return !!this.hostedWorkspaces.getInstanceByPath(worktreePath) ||
					pendingPathKeys.has(getProjectManagerPathComparisonKey(
						worktreePath,
						isLinux
					));
			}
		);
		if (this.pendingWorkbenchOverlays) {
			for (const overlay of this.pendingWorkbenchOverlays) {
				changed = !!this.retainedWorkbenches.update(
					overlay.workbenchId,
					{
						desiredState: overlay.desiredState,
						lastActiveAt: overlay.lastActiveAt,
					}
				) || changed;
			}
			this.pendingWorkbenchOverlays = undefined;
		}
		changed = this.reconcileAuthoritativeProjectCatalog(catalog) || changed;
		this.markRowsClosedElsewhere(savedRecords);
		if (changed) {
			this.emitState();
		}
	}

	/**
	 * Marks the saved rows that a catalog update removed because the user
	 * dismissed them in another window. A row that a project claimed instead
	 * was not closed.
	 */
	private markRowsClosedElsewhere(
		savedRecords: readonly IHucodeRetainedWorkbench[]
	): void {
		const toKey = (record: IHucodeRetainedWorkbench) =>
			getProjectManagerPathComparisonKey(
				URI.revive(record.folderUri).fsPath,
				isLinux
			);
		const retainedKeys = new Set(this.retainedWorkbenches.all.map(toKey));
		for (const record of savedRecords) {
			const key = toKey(record);
			if (!retainedKeys.has(key) &&
				!this.projectCatalogSnapshot?.projectIdsByPath.has(key)) {
				this.closedWorkbenchRows.markClosed(
					URI.revive(record.folderUri).fsPath
				);
			}
		}
	}

	private reconcileAuthoritativeProjectCatalog(
		catalog: ProjectCatalogSnapshot
	): boolean {
		const liveProjectIds = new Set(catalog.projects.map(project => project.id));
		const projectFolders = catalog.projects.flatMap(project => [{
			projectId: project.id,
			folderUri: URI.revive(project.rootUri),
		}, ...(project.worktreeState === 'current'
			? project.worktrees.map(worktree => ({
				projectId: project.id,
				folderUri: URI.file(worktree.path),
			}))
			: [])]);
		const projectIdsByPath = new Map(projectFolders.map(folder => [
			getProjectManagerPathComparisonKey(folder.folderUri.fsPath, isLinux),
			folder.projectId,
		]));
		this.projectCatalogSnapshot = { liveProjectIds, projectIdsByPath };
		let changed = false;
		for (const instance of this.instancesById.values()) {
			const claimedProjectId = projectIdsByPath.get(
				getProjectManagerPathComparisonKey(instance.worktreePath, isLinux)
			);
			if (claimedProjectId) {
				changed ||= instance.projectId !== claimedProjectId;
				instance.projectId = claimedProjectId;
				continue;
			}
			if (!isHostedWorkspaceRestorable(instance) || !instance.projectId ||
				liveProjectIds.has(instance.projectId)) {
				continue;
			}
			this.retainWorkbenchRecord(
				URI.file(instance.worktreePath),
				'loaded',
				instance.lastActiveAt
			);
			this.pendingWorkbenchAdoptions.set(
				this.getPendingWorkbenchPathKey(instance.worktreePath),
				instance.worktreePath
			);
			instance.projectId = undefined;
			changed = true;
		}
		return this.retainedWorkbenches.reconcileProjectPaths(
			projectFolders.map(folder => folder.folderUri)
		) || changed;
	}

	async navigateHostedShellToFolder(
		binding: IHucodeHostedShellBinding,
		request: IHucodeHostedNavigationRequest,
		authorization: IHucodeHostedShellContinuationAuthorization
	): Promise<HucodeHostedShellOperationOutcome> {
		const resource = URI.revive(request.folderUri);
		if (resource.scheme !== 'file') {
			return HucodeHostedShellOperationOutcome.Unsupported;
		}
		if (!this.getBoundHostedShellInstance(binding, true)) {
			return HucodeHostedShellOperationOutcome.Rejected;
		}

		const isRowOpen = this.trackOpenRequest(resource.fsPath);
		await this.ensureRestored();
		if (!await authorization.isCurrentAndActiveVisible()) {
			return HucodeHostedShellOperationOutcome.Superseded;
		}
		const canApply = () => isRowOpen() &&
			!!this.getBoundHostedShellInstance(binding, true);
		const hostedFocusOutcome = await this.focusHostedWorkspaceByPath(
			resource.fsPath,
			canApply
		);
		if (hostedFocusOutcome !==
			HucodeHostedShellOperationOutcome.Unavailable) {
			await this.recordAcceptedHostedNavigation(
				resource.fsPath,
				hostedFocusOutcome
			);
			return hostedFocusOutcome;
		}
		if (canApply() &&
			await this.focusNormalWindowByPath(resource.fsPath, canApply)) {
			await this.recordAcceptedHostedNavigation(
				resource.fsPath,
				HucodeHostedShellOperationOutcome.Accepted
			);
			return HucodeHostedShellOperationOutcome.Accepted;
		}
		let activationAuthorized = false;
		const canActivate = () => {
			activationAuthorized = canApply();
			return activationAuthorized;
		};
		await this.openAdmittedWorkspace(
			resource.fsPath,
			undefined,
			canActivate,
			canApply
		);
		const active = this.getActiveInstance();
		const outcome = activationAuthorized && active &&
			this.hostedWorkspaces.getInstanceByPath(resource.fsPath) === active &&
			this.getBoundHostedShellInstance(binding)
			? HucodeHostedShellOperationOutcome.Accepted
			: HucodeHostedShellOperationOutcome.Superseded;
		await this.recordAcceptedHostedNavigation(resource.fsPath, outcome);
		return outcome;
	}

	private async recordAcceptedHostedNavigation(
		worktreePath: string,
		outcome: HucodeHostedShellOperationOutcome
	): Promise<void> {
		if (outcome !== HucodeHostedShellOperationOutcome.Accepted) {
			return;
		}
		try {
			await this.recordLastActiveWorktreeByPath(worktreePath);
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to record the last-active ' +
				`worktree for ${worktreePath}: ${error}`
			);
		}
	}

	/** Gracefully unloads a ready renderer and leaves it dormant. */
	async suspendWorkspace(instanceId: string): Promise<void> {
		if (this.shuttingDown) {
			return;
		}
		await this.ensureRestored();
		const instance = this.instancesById.get(instanceId);
		if (!instance) {
			return;
		}

		await this.runLifecycleOperation('suspend', instanceId, undefined, async context => {
			if (instance.state !== 'active' && instance.state !== 'loaded' ||
				!await this.unloadInstance(instance, context)) {
				return;
			}

			this.batchStateEmission(() => {
				this.closedWorkbenchRows.markClosed(instance.worktreePath);
				this.destroyInstance(instance, true, false);
				// The release and seed below form one synchronous handoff; reuse
				// the released key so no await can let another owner in between.
				const dormantInstance: IHostedWorkbenchInstance = {
					instanceId: this.createInstanceId(),
					projectId: instance.projectId,
					worktreePath: instance.worktreePath,
					ownershipPath: instance.ownershipPath,
					trustedProcessIds: new Set<number>(),
					attached: false,
					state: 'dormant',
					visible: false,
					focused: false,
					lastActiveAt: instance.lastActiveAt,
					lifecycleGeneration: 0,
					connectionGeneration: 0,
					documentGeneration: 0,
					disposed: false,
				};
				this.releaseInstanceOwnership(instance);
				if (!this.seedInstanceOwnership(dormantInstance)) {
					this.markRetainedWorkbenchOwnershipConflict(
						dormantInstance.worktreePath
					);
					this.emitState();
					return;
				}
				this.hostedWorkspaces.addInstance(dormantInstance);
				this.activateNextInstance();
				this.emitState();
			});
		});
	}

	/** Force-crashes one exact live renderer for packaged smoke recovery. */
	crashWorkspaceRendererForSmokeTest(instanceId: string): void {
		const instance = this.instancesById.get(instanceId);
		const webContents = instance && this.getLiveWebContents(instance);
		if (!webContents || (
			instance.state !== 'active' && instance.state !== 'loaded'
		)) {
			throw new Error(
				`No live hosted workspace matches instance ${instanceId}.`
			);
		}
		webContents.forcefullyCrashRenderer();
	}

	async unloadRetainedWorkbench(workbenchId: string): Promise<void> {
		await this.removeRetainedInstance('unload', workbenchId, record => {
			const pendingAdoption = this.pendingWorkbenchAdoptions.delete(
				this.getPendingWorkbenchPathKey(
					URI.revive(record.folderUri).fsPath
				)
			);
			if (record.sessionOnly || pendingAdoption) {
				this.retainedWorkbenches.dismiss(workbenchId);
			} else {
				this.retainedWorkbenches.update(workbenchId, {
					desiredState: 'unloaded',
				});
			}
		});
	}

	async dismissRetainedWorkbench(workbenchId: string): Promise<void> {
		await this.removeRetainedInstance('dismiss', workbenchId, record => {
			this.retainedWorkbenches.dismiss(workbenchId);
			this.pendingWorkbenchAdoptions.delete(
				this.getPendingWorkbenchPathKey(
					URI.revive(record.folderUri).fsPath
				)
			);
		});
	}

	/**
	 * Unloads the workbench of a retained record, if it has one, and then
	 * applies what happens to the record. Only a running workbench can prompt,
	 * so only that takes its turn in the lifecycle queue.
	 */
	private async removeRetainedInstance(
		operation: 'unload' | 'dismiss',
		workbenchId: string,
		updateRecord: (record: IHucodeRetainedWorkbench) => void
	): Promise<void> {
		if (this.shuttingDown) {
			return;
		}
		await this.ensureRestored();
		const record = this.retainedWorkbenches.getById(workbenchId);
		if (!record || this.shuttingDown) {
			return;
		}

		const worktreePath = URI.revive(record.folderUri).fsPath;
		const getInstance = () =>
			this.hostedWorkspaces.getInstanceByPath(worktreePath);
		const closeRow = () => {
			this.closedWorkbenchRows.markClosed(worktreePath);
			updateRecord(record);
		};
		const removeWithoutRenderer = () => this.batchStateEmission(() => {
			const instance = getInstance();
			if (instance) {
				this.hostedWorkspaces.removeInstance(instance);
				this.releaseInstanceOwnership(instance);
			}
			closeRow();
			this.emitState();
		});
		const hasRenderer = () => {
			const instance = getInstance();
			return !!instance && instance.state !== 'dormant';
		};
		if (!hasRenderer()) {
			removeWithoutRenderer();
			return;
		}
		await this.runLifecycleOperation(operation, workbenchId, undefined, async context => {
			if (!hasRenderer()) {
				removeWithoutRenderer();
				return;
			}
			await this.closeInstance(getInstance()!, context, closeRow);
		});
	}

	/** Runs one operation that can prompt, unless the window is unloading. */
	private runLifecycleOperation<T>(
		operation: 'close' | 'suspend' | 'unload' | 'dismiss' | 'reload',
		id: string,
		notPerformed: T,
		perform: (context: IHostedLifecycleOperationContext) => Promise<T>
	): Promise<T> {
		return this.shuttingDown
			? Promise.resolve(notPerformed)
			: this.lifecycleQueue.run(`${operation}:${id}`, notPerformed, perform);
	}

	/** Emits one state change for everything a synchronous operation changes. */
	private batchStateEmission(operation: () => void): void {
		this.stateEmissionDeferrals++;
		try {
			operation();
		} finally {
			this.stateEmissionDeferrals--;
			if (this.stateEmissionDeferrals === 0 && this.stateEmissionPending) {
				this.stateEmissionPending = false;
				this.emitState();
			}
		}
	}

	reorderRetainedWorkbenches(orderedIds: readonly string[]): void {
		if (this.retainedWorkbenches.reorder(orderedIds)) {
			this.emitState();
		}
	}

	/**
	 * Updates or resets a retained workbench label, emitting state when the
	 * catalog changes.
	 */
	setRetainedWorkbenchLabel(
		workbenchId: string,
		label: string | undefined,
	): void {
		if (this.retainedWorkbenches.getById(workbenchId)?.sessionOnly) {
			return;
		}
		if (this.retainedWorkbenches.setLabel(workbenchId, label)) {
			this.emitState();
		}
	}

	async reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
		projects: readonly {
			readonly projectId: string;
			readonly folderUris: readonly URI[];
		}[]
	): Promise<void> {
		await this.ensureRestored();
		const liveProjectIds = new Set(projects.map(project =>
			project.projectId
		));
		const projectFolders = projects.flatMap(project =>
			project.folderUris.map(folderUri => ({
				projectId: project.projectId,
				folderUri,
			}))
		);
		const projectIdsByPath = new Map(projectFolders.map(folder => [
			getProjectManagerPathComparisonKey(
				folder.folderUri.fsPath,
				isLinux
			),
			folder.projectId,
		]));
		this.projectCatalogSnapshot = {
			liveProjectIds,
			projectIdsByPath,
		};
		let changed = false;
		for (const instance of this.instancesById.values()) {
			const claimedProjectId = projectIdsByPath.get(
				getProjectManagerPathComparisonKey(
					instance.worktreePath,
					isLinux
				)
			);
			if (claimedProjectId) {
				changed ||= instance.projectId !== claimedProjectId;
				instance.projectId = claimedProjectId;
				continue;
			}
			if (
				!isHostedWorkspaceRestorable(instance) ||
				!instance.projectId ||
				liveProjectIds.has(instance.projectId)
			) {
				continue;
			}

			this.retainWorkbenchRecord(
				URI.file(instance.worktreePath),
				'loaded',
				instance.lastActiveAt
			);
			this.pendingWorkbenchAdoptions.set(
				this.getPendingWorkbenchPathKey(instance.worktreePath),
				instance.worktreePath
			);
			instance.projectId = undefined;
			changed = true;
		}
		if (this.retainedWorkbenches.reconcileProjectPaths(
			projectFolders.map(folder => folder.folderUri)
		)) {
			changed = true;
		}
		if (changed) {
			this.emitState();
		}
	}

	async promoteRetainedWorkbenchProjectFolders(
		projectFolders: readonly {
			readonly projectId: string;
			readonly folderUri: URI;
		}[]
	): Promise<void> {
		await this.ensureRestored();
		this.recordProjectFolderPromotions(projectFolders);
		if (this.applyProjectFolderPromotions(projectFolders)) {
			this.emitState();
		}
	}

	private applyProjectFolderPromotions(projectFolders: readonly {
		readonly projectId: string;
		readonly folderUri: URI;
	}[]): boolean {
		let changed = false;
		for (const projectFolder of projectFolders) {
			const instance = this.hostedWorkspaces.getInstanceByPath(
				projectFolder.folderUri.fsPath
			);
			if (instance) {
				changed ||= instance.projectId !== projectFolder.projectId;
				instance.projectId = projectFolder.projectId;
			}
		}
		if (this.retainedWorkbenches.reconcileProjectPaths(
			projectFolders.map(folder => folder.folderUri)
		)) {
			changed = true;
		}
		return changed;
	}

	private recordProjectFolderPromotions(projectFolders: readonly {
		readonly projectId: string;
		readonly folderUri: URI;
	}[]): void {
		if (projectFolders.length === 0) {
			return;
		}
		const current = this.projectCatalogSnapshot;
		const liveProjectIds = current?.liveProjectIds
			? new Set(current.liveProjectIds)
			: undefined;
		const projectIdsByPath = new Map(current?.projectIdsByPath);
		for (const projectFolder of projectFolders) {
			liveProjectIds?.add(projectFolder.projectId);
			projectIdsByPath.set(
				getProjectManagerPathComparisonKey(
					projectFolder.folderUri.fsPath,
					isLinux
				),
				projectFolder.projectId
			);
		}
		this.projectCatalogSnapshot = {
			liveProjectIds,
			projectIdsByPath,
		};
	}

	private resolveProjectIdAgainstCatalog(
		worktreePath: string,
		projectId: string | undefined
	): string | undefined {
		const catalog = this.projectCatalogSnapshot;
		if (!catalog) {
			return projectId;
		}
		const claimedProjectId = catalog.projectIdsByPath.get(
			getProjectManagerPathComparisonKey(worktreePath, isLinux)
		);
		if (claimedProjectId) {
			return claimedProjectId;
		}
		if (!catalog.liveProjectIds) {
			return projectId;
		}
		return projectId && catalog.liveProjectIds.has(projectId)
			? projectId
			: undefined;
	}

	/** Opens files after the main process selected this controller as owner. */
	async openFilesInAdmittedWorkspace(
		worktreePath: string,
		request: INativeOpenFileRequest,
		projectId?: string
	): Promise<boolean> {
		await this.openAdmittedWorkspace(worktreePath, projectId);

		const instance = this.getActiveInstance();
		if (!instance || !pathsEqual(instance.worktreePath, worktreePath)) {
			return false;
		}

		if (!await this.waitForInstanceReady(instance)) {
			this.logService.warn(
				'[HucodeShellMainService] Timed out waiting for hosted ' +
				`workspace before opening files for ${worktreePath}.`
			);
			return false;
		}

		return this.sendToWorkspace(instance, 'vscode:openFiles', request);
	}

	async openFilesInActiveWorkspace(
		request: INativeOpenFileRequest
	): Promise<boolean> {
		await this.ensureRestored();

		const instance = this.getActiveInstance();
		if (!instance) {
			return false;
		}

		if (!await this.waitForInstanceReady(instance)) {
			this.logService.warn(
				'[HucodeShellMainService] Timed out waiting for active ' +
				'hosted workspace before opening files.'
			);
			return false;
		}

		return this.sendToWorkspace(instance, 'vscode:openFiles', request);
	}

	/**
	 * Admits a hosted workbench for a folder the caller has already statted
	 * and resolved. Callers await both first so that this method, like the
	 * synchronous stat it replaces, reaches registration and reservation
	 * without an await that another open of the same path could interleave
	 * with.
	 */
	private async createOrRestoreInstance(
		worktreePath: string,
		workspaceFolderStat: Stats | undefined,
		ownershipPath: IHucodeDesktopWorkbenchPath,
		projectId: string | undefined,
		makeActive: boolean,
		activationIntent?: number,
		canActivate: () => boolean = () => true,
		canApply: () => boolean = () => true,
		onSupersededRollback: () => void = () => { },
		beforeCreate?: (canApply: () => boolean) => Promise<void>
	): Promise<IHostedWorkbenchInstance | undefined> {
		if (this.shuttingDown || !canApply() || this._store.isDisposed) {
			return undefined;
		}

		const pendingInstance =
			this.hostedWorkspaces.getInstanceByPath(worktreePath);
		if (!workspaceFolderStat) {
			if (pendingInstance) {
				if (pendingInstance.view || pendingInstance.attached) {
					this.destroyInstance(pendingInstance, true);
				} else {
					this.hostedWorkspaces.removeInstance(pendingInstance);
					this.releaseInstanceOwnership(pendingInstance);
				}
			}
			const retained = this.retainedWorkbenches.getByUri(
				URI.file(worktreePath)
			);
			if (retained) {
				this.updateRetainedWorkbenchFolderStatus(retained, {
					...(activationIntent === undefined
						? { desiredState: 'unloaded' as const }
						: {}),
					folderStatus: 'missing',
				});
			}
			this.emitState();
			return undefined;
		}
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		if (retained?.folderStatus === 'missing') {
			this.updateRetainedWorkbenchFolderStatus(retained, {
				folderStatus: undefined,
			});
		}
		const previousActiveInstanceId = this.activeInstanceId;
		const reusedPendingInstance =
			pendingInstance?.state === 'restore-pending' ||
			pendingInstance?.state === 'dormant';
		const pendingSnapshot = reusedPendingInstance && pendingInstance ? {
			instanceId: pendingInstance.instanceId,
			projectId: pendingInstance.projectId,
			state: pendingInstance.state,
			visible: pendingInstance.visible,
			focused: pendingInstance.focused,
			lastActiveAt: pendingInstance.lastActiveAt,
			lifecycleGeneration: pendingInstance.lifecycleGeneration,
			connectionGeneration: pendingInstance.connectionGeneration,
		} : undefined;
		const instance: IHostedWorkbenchInstance =
			reusedPendingInstance
				? pendingInstance
				: {
					instanceId: this.createInstanceId(),
					projectId,
					worktreePath,
					ownershipPath,
					trustedProcessIds: new Set<number>(),
					attached: false,
					state: 'loading',
					visible: false,
					focused: false,
					lastActiveAt: makeActive ? this.now() : undefined,
					lifecycleGeneration: 0,
					connectionGeneration: 0,
					documentGeneration: 0,
					disposed: false,
				};

		if (instance.ownership) {
			this.ownershipCoordinator.markRecovering(instance.ownership);
		} else {
			const restoreGeneration = this.restoreGeneration;
			const reserved = await this.reserveInstanceOwnership(instance);
			if (this.restoreGeneration !== restoreGeneration) {
				// A window reload abandoned this request.
				return undefined;
			}
			if (!canApply()) {
				if (reserved) {
					this.releaseInstanceOwnership(instance);
				}
				onSupersededRollback();
				return undefined;
			}
			if (!reserved) {
				this.markRetainedWorkbenchOwnershipConflict(worktreePath);
				this.emitState();
				return undefined;
			}
		}

		try {
			await beforeCreate?.(canApply);
			const currentOwnership = this.ownershipCoordinator.lookup(
				instance.ownershipPath
			);
			if (this.shuttingDown || !canApply() || !instance.ownership || currentOwnership.kind !== 'current-owner' || currentOwnership.ownership.generation !== instance.ownership.generation || currentOwnership.ownership.owner.kind !== 'hosted' || currentOwnership.ownership.owner.instanceId !== instance.instanceId) {
				this.releaseInstanceOwnership(instance);
				if (!canApply()) {
					onSupersededRollback();
				}
				return undefined;
			}
		} catch (error) {
			this.releaseInstanceOwnership(instance);
			throw error;
		}

		instance.projectId = projectId ?? instance.projectId;
		instance.disposed = false;
		instance.state = 'loading';
		if (makeActive) {
			instance.lastActiveAt = this.now();
		}

		this.hostedWorkspaces.addInstance(instance);
		this.traceRestore(
			`instance:create makeActive=${makeActive} state=${instance.state}`,
			instance
		);
		this.emitState();

		try {
			await this.attachInstance(instance, makeActive, workspaceFolderStat);
			// A window unload disposes the instance. While one is undecided, the
			// attach completes normally, because the user can still cancel it.
			if (
				instance.disposed ||
				this.hostedWorkspaces.getInstanceByPath(worktreePath) !==
				instance
			) {
				return undefined;
			}
			if (!canApply()) {
				const requestStillOwnsInstance =
					instance.lifecycleGeneration ===
					(pendingSnapshot?.lifecycleGeneration ?? 0) &&
					this.activeInstanceId !== instance.instanceId;
				if (requestStillOwnsInstance) {
					this.destroyInstance(instance, true);
					if (pendingSnapshot) {
						const restoredInstance: IHostedWorkbenchInstance = {
							instanceId: pendingSnapshot.instanceId,
							projectId: pendingSnapshot.projectId,
							worktreePath,
							// Reuse the released key: this rollback must not
							// wait on path resolution.
							ownershipPath: instance.ownershipPath,
							trustedProcessIds: new Set<number>(),
							attached: false,
							state: pendingSnapshot.state,
							visible: pendingSnapshot.visible,
							focused: pendingSnapshot.focused,
							lastActiveAt: pendingSnapshot.lastActiveAt,
							lifecycleGeneration:
								pendingSnapshot.lifecycleGeneration,
							connectionGeneration:
								pendingSnapshot.connectionGeneration,
							documentGeneration: 0,
							disposed: false,
						};
						const restoredOwnership = pendingSnapshot.state ===
							'dormant'
							? this.seedInstanceOwnership(restoredInstance)
							: await this.reserveInstanceOwnership(restoredInstance);
						if (restoredOwnership) {
							this.hostedWorkspaces.addInstance(restoredInstance);
							if (restoredInstance.state === 'restore-pending' &&
								restoredInstance.ownership) {
								this.ownershipCoordinator.markRecovering(
									restoredInstance.ownership
								);
							}
						}
					}
					onSupersededRollback();
				} else {
					// Another open adopted and activated this instance while it
					// attached. This attach still holds the only reservation, so
					// publish it, or the live workbench keeps a reservation
					// whose waiters never settle.
					this.publishOwnAdoptedReservation(instance);
				}
				return undefined;
			}
			if (!this.publishInstanceOwnership(instance)) {
				this.destroyInstance(instance, true);
				return undefined;
			}

			this.traceRestore(
				`instance:attached makeActive=${makeActive} state=${instance.state}`,
				instance
			);
			if (makeActive && !this.shuttingDown && canActivate() && (
				activationIntent === undefined ||
				activationIntent === this.activationIntentGeneration
			)) {
				this.activateInstance(instance, activationIntent);
			} else {
				if (instance.instanceId !== this.activeInstanceId) {
					instance.visible = false;
					instance.focused = false;
					this.reconcileViewVisibility('attach:inactive');
				}
				this.emitState();
			}

			return instance;
		} catch (error) {
			if (
				instance.disposed ||
				this.hostedWorkspaces.getInstanceByPath(worktreePath) !==
				instance
			) {
				throw error;
			}

			let crashRecorded: Promise<void> | undefined;
			this.batchStateEmission(() => {
				crashRecorded = this.markRetainedWorkbenchCrashed(
					instance.worktreePath
				);
				this.destroyInstance(instance, true);
				if (instance.instanceId === this.activeInstanceId) {
					this.activeInstanceId =
						previousActiveInstanceId !== instance.instanceId
							? previousActiveInstanceId
							: undefined;
				}
				this.emitState();
			});
			await crashRecorded;
			throw error;
		}
	}

	/** Returns this window's live hosted instance owning a resolved path. */
	private getOpenableLiveOwnerInstance(
		ownershipPath: IHucodeDesktopWorkbenchPath
	): IHostedWorkbenchInstance | undefined {
		const current = this.ownershipCoordinator.lookup(ownershipPath);
		const owner = current.kind === 'current-owner'
			? current.ownership.owner
			: undefined;
		const instance = owner?.kind === 'hosted' &&
			owner.windowId === this.window.id
			? this.instancesById.get(owner.instanceId)
			: undefined;
		return instance && this.isOpenableLiveInstance(instance)
			? instance
			: undefined;
	}

	/** Stats a folder and resolves its ownership key concurrently. */
	private async prepareAdmission(worktreePath: string): Promise<{
		readonly stat: Stats | undefined;
		readonly ownershipPath: IHucodeDesktopWorkbenchPath;
	}> {
		const [stat, ownershipPath] = await Promise.all([
			this.getHostedWorkspaceFolderStat(worktreePath),
			this.resolvePath(worktreePath),
		]);
		return { stat, ownershipPath };
	}

	/**
	 * Mirrors the existing-live branch of openAdmittedWorkspace: such an
	 * instance is activated in place rather than created or restored.
	 */
	private isOpenableLiveInstance(
		instance: IHostedWorkbenchInstance
	): boolean {
		return !instance.disposed &&
			instance.state !== 'crashed' &&
			instance.state !== 'unloaded' &&
			instance.state !== 'dormant' &&
			instance.state !== 'restore-pending';
	}

	/**
	 * Publishes an adopted instance's reservation only while the coordinator
	 * still holds this instance's own record in the `reserved` phase. Any
	 * other phase belongs to another actor: a transfer, crash recovery, or a
	 * release or replacement.
	 */
	private publishOwnAdoptedReservation(
		instance: IHostedWorkbenchInstance
	): void {
		const token = instance.ownership;
		if (!token || instance.disposed) {
			return;
		}
		const current = this.ownershipCoordinator.lookup(instance.ownershipPath);
		const owner = current.kind === 'current-owner'
			? current.ownership.owner
			: undefined;
		if (
			current.kind === 'current-owner' &&
			current.ownership.phase === 'reserved' &&
			current.ownership.generation === token.generation &&
			owner?.kind === 'hosted' &&
			owner.windowId === this.window.id &&
			owner.instanceId === instance.instanceId
		) {
			this.publishInstanceOwnership(instance);
		}
	}

	private async attachInstance(
		instance: IHostedWorkbenchInstance,
		makeActive: boolean,
		workspaceFolderStat: Stats
	): Promise<void> {
		this.traceRestore(`attach:start makeActive=${makeActive}`, instance);
		const configObjectUrl = this.protocolMainService
			.createIPCObjectUrl<INativeWindowConfiguration>();
		const view = this.viewFactory.createView(
			configObjectUrl,
			this.environmentMainService.useCodeCache
		);

		instance.view = view;
		instance.appliedBounds = undefined;
		instance.configObjectUrl = configObjectUrl;
		const webContents = view.webContents;
		const webContentsId = webContents.id;

		this.updateHostedConfiguration(
			instance,
			this.createHostedConfiguration(
				instance,
				webContentsId,
				workspaceFolderStat
			)
		);

		view.setBackgroundColor(
			instance.appearance?.workbenchBackground ??
			TRANSPARENT_HOSTED_BACKGROUND
		);
		view.setVisible(false);
		view.webContents.on('focus', () => {
			if (!this.instancesById.has(instance.instanceId)) {
				return;
			}

			this.lastFocusedSurface = 'workspace';
			this.updateInstanceState(instance, { focused: true });
		});
		view.webContents.on('blur', () => {
			if (!this.instancesById.has(instance.instanceId)) {
				return;
			}

			this.updateInstanceState(instance, { focused: false });
		});
		view.webContents.on('before-input-event', (_event, input) => {
			if (
				instance.instanceId !== this.activeInstanceId ||
				!this.isPasteKeyDown(input)
			) {
				return;
			}

			_event.preventDefault();
			this.triggerPasteInWorkspace();
		});
		view.webContents.on('did-start-loading', () => {
			this.trustView(instance);
		});
		view.webContents.on('did-start-navigation', ({
			isSameDocument,
			isMainFrame,
		}) => {
			if (isMainFrame && !isSameDocument) {
				instance.documentGeneration++;
				this.invalidateHostedShellBinding(instance);
				if (instance.hasUnsavedEdits !== undefined) {
					this.updateInstanceState(instance, {
						hasUnsavedEdits: undefined,
					});
				}
			}
			this.trustView(instance);
		});
		// The old document can report until here, and the new one only after.
		view.webContents.on('did-navigate', () => {
			if (!instance.disposed) {
				this.window.hucodeOmniWindowControls?.reset(instance.instanceId);
			}
		});
		// As for a regular window, the lifecycle handshake decides whether a
		// workbench unloads, not DOM events in it or in its iframes.
		view.webContents.on('will-prevent-unload', event =>
			event.preventDefault());
		view.webContents.on('render-process-gone', () => {
			if (!this.instancesById.has(instance.instanceId) ||
				instance.disposed) {
				return;
			}

			this.untrustView(instance);
			this.browserViewMainService
				.destroyBrowserViewsForHostedWebContents(webContentsId);
			if (instance.terminatingRenderer) {
				instance.terminatingRenderer = false;
				return;
			}
			this.setViewVisible(instance, false);
			this.markInstanceOwnershipRecovering(instance);
			void this.markRetainedWorkbenchCrashed(instance.worktreePath);
			this.updateInstanceState(instance, {
				state: 'crashed',
				focused: false,
				visible: false,
				hasUnsavedEdits: undefined,
			});
		});
		webContents.once('destroyed', () => {
			this.untrustView(instance);
			if (!instance.disposed &&
				this.instancesById.has(instance.instanceId)) {
				this.browserViewMainService
					.destroyBrowserViewsForHostedWebContents(webContentsId);
				instance.view = undefined;
				instance.attached = false;
				this.markInstanceOwnershipRecovering(instance);
				void this.markRetainedWorkbenchCrashed(instance.worktreePath);
				this.updateInstanceState(instance, {
					state: 'crashed',
					focused: false,
					visible: false,
					hasUnsavedEdits: undefined,
				});
				this.updateWindowControlsSurface();
			}
		});

		this.attachInstanceView(instance);
		this.setInstanceBounds(instance, this.bounds);
		this.setViewVisible(instance, makeActive);
		this.trustView(instance);

		const windowResourcePath = this.environmentMainService.isBuilt
			? 'vs/code/electron-browser/workbench/workbench.html'
			: 'vs/code/electron-browser/workbench/workbench-dev.html';
		const windowUrl = FileAccess
			.asBrowserUri(windowResourcePath)
			.toString(true);

		const loadStartedAt = Date.now();
		this.traceRestore('loadURL:start', instance);
		await view.webContents.loadURL(windowUrl);
		this.traceRestore(
			`loadURL:complete duration=${Date.now() - loadStartedAt}ms`,
			instance
		);
	}

	/**
	 * Records a crash on the path's retained record. The desired state changes
	 * synchronously. The folder status follows from an asynchronous stat and
	 * is applied only while the same record is still unloaded and no other
	 * folder-status write happened in the meantime, so a stale probe cannot
	 * mark a recreated and reopened folder missing. The returned promise never
	 * rejects.
	 */
	private markRetainedWorkbenchCrashed(worktreePath: string): Promise<void> {
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		if (!retained) {
			return Promise.resolve();
		}
		this.retainedWorkbenches.update(retained.id, {
			desiredState: 'unloaded',
		});
		const epoch = this.advanceFolderStatusEpoch(worktreePath);
		return this.applyCrashedFolderStatus(worktreePath, retained.id, epoch);
	}

	private async applyCrashedFolderStatus(
		worktreePath: string,
		retainedId: string,
		epoch: number
	): Promise<void> {
		try {
			const folderStatus =
				await this.getRetainedWorkbenchFolderStatus(worktreePath);
			const retained = this.retainedWorkbenches.getByUri(
				URI.file(worktreePath)
			);
			if (
				this._store.isDisposed ||
				this.folderStatusEpochs.get(
					getProjectManagerPathComparisonKey(worktreePath, isLinux)
				) !== epoch ||
				retained?.id !== retainedId ||
				retained.desiredState !== 'unloaded' ||
				retained.folderStatus === folderStatus
			) {
				return;
			}
			this.retainedWorkbenches.update(retainedId, { folderStatus });
			this.emitState();
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to record hosted workspace ' +
				`folder status for ${worktreePath}: ${error}`
			);
		}
	}

	private async getRetainedWorkbenchFolderStatus(
		worktreePath: string
	): Promise<'missing' | undefined> {
		try {
			return (await this.stat(worktreePath)).isDirectory()
				? undefined
				: 'missing';
		} catch (error) {
			return isHostedWorkspaceFolderUnavailableError(error)
				? 'missing'
				: undefined;
		}
	}

	private async getHostedWorkspaceFolderStat(
		worktreePath: string
	): Promise<Stats | undefined> {
		try {
			const stat = await this.stat(worktreePath);
			return stat.isDirectory() ? stat : undefined;
		} catch (error) {
			if (isHostedWorkspaceFolderUnavailableError(error)) {
				return undefined;
			}
			throw error;
		}
	}

	/**
	 * Builds the hosted configuration and records its workspace identifier on
	 * the instance for {@link getActiveWorkspaceProfile}.
	 */
	private createHostedConfiguration(
		instance: IHostedWorkbenchInstance,
		hostedWebContentsId: number,
		workspaceFolderStat: Stats
	): INativeWindowConfiguration {
		const baseConfig = this.window.config;
		if (!baseConfig) {
			throw new Error('Omni-window configuration is unavailable.');
		}

		const workspace = getSingleFolderWorkspaceIdentifier(
			URI.file(instance.worktreePath),
			workspaceFolderStat
		);
		if (!workspace) {
			throw new Error(
				`Unable to resolve hosted workspace identifier for ` +
				`${instance.worktreePath}.`
			);
		}
		instance.workspace = workspace;
		instance.windowGeometry = this.toWindowGeometry(instance.appliedBounds);

		return {
			...baseConfig,
			partsSplash: undefined,
			profiles: {
				home: this.userDataProfilesMainService.profilesHome,
				all: this.userDataProfilesMainService.profiles,
				profile: this.userDataProfilesMainService
					.getProfileForWorkspace(workspace) ??
					this.userDataProfilesMainService.defaultProfile,
			},
			workspace,
			// The key a regular window uses for this folder, so unsaved edits
			// follow the folder wherever it opens next.
			backupPath: this.registerFolderBackup?.(workspace.uri),
			filesToOpenOrCreate: undefined,
			filesToDiff: undefined,
			filesToMerge: undefined,
			filesToWait: undefined,
			isSessionsWindow: false,
			isOmniWindow: false,
			isHostedOmniWorkspace: true,
			hostedWebContentsId,
			hostedInstanceId: instance.instanceId,
			hostedWindowGeometry: instance.windowGeometry,
			omniActiveWorktreePath: undefined,
			omniResidentWorkspaces: undefined,
			omniRetainedWorkbenches: undefined,
		};
	}

	private activateInstance(
		instance: IHostedWorkbenchInstance,
		activationIntent?: number
	): boolean {
		if (this.shuttingDown && !instance.waitingOnUser) {
			return false;
		}
		if (activationIntent === undefined) {
			activationIntent = ++this.activationIntentGeneration;
		} else if (activationIntent !== this.activationIntentGeneration) {
			return false;
		}
		this.showInstance(instance);
		return true;
	}

	/** Activates the most recent workbench when none is active. */
	private activateNextInstance(): void {
		const nextActive = this.getActiveInstance()
			? undefined
			: getMostRecentHostedWorkspace(
				this.instancesById.values(),
				undefined,
				instance => instance.disposed
			);
		if (nextActive) {
			this.activationIntentGeneration++;
			this.showInstance(nextActive);
		}
	}

	/**
	 * Makes an instance the visible workbench. This supersedes an unload of it,
	 * except while that unload waits on the user: showing the prompt must not
	 * cancel what it asks about.
	 */
	private showInstance(instance: IHostedWorkbenchInstance): void {
		if (!instance.waitingOnUser) {
			instance.lifecycleGeneration = ++this.lifecycleGeneration;
		}
		this.traceRestore(
			`activate:start previousActive=${this.activeInstanceId ?? '<none>'}`,
			instance
		);
		const previousActive = this.getActiveInstance();
		if (previousActive &&
			previousActive.instanceId !== instance.instanceId) {
			this.setViewVisible(previousActive, false);
			this.updateInstanceState(previousActive, {
				focused: false,
			});
		}

		this.hostedWorkspaces.activateInstance(instance);
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(instance.worktreePath)
		);
		if (retained) {
			this.updateRetainedWorkbenchFolderStatus(retained, {
				desiredState: 'loaded',
				folderStatus: undefined,
				lastActiveAt: instance.lastActiveAt,
			});
		}
		this.setViewVisible(instance, true);
		this.updateInstanceState(instance, {
			visible: true,
			lastActiveAt: instance.lastActiveAt,
		});
		this.traceRestore(`activate:complete state=${instance.state}`, instance);
	}

	/**
	 * Shows and focuses a workbench whose unload waits on a dialog in it.
	 * Returns whether it does.
	 */
	showWorkspaceWaitingOnUser(instanceId: string): boolean {
		const instance = this.instancesById.get(instanceId);
		if (!instance?.waitingOnUser) {
			return false;
		}
		if (instance.instanceId !== this.activeInstanceId || !instance.visible) {
			this.showInstance(instance);
		}
		if (!this.window.win?.isFocused()) {
			this.windowFocusRestoreSurface = 'workspace';
		}
		this.focusWorkspace();
		return true;
	}

	layout(bounds: IRectangle): void {
		this.bounds = bounds;
		if (this.projectsSidebarVisible) {
			this.projectsSidebarOffset = { x: bounds.x, y: bounds.y };
		}
		if (!this.window.win) {
			return;
		}

		const activeInstance = this.getActiveInstance();
		if (activeInstance && this.isViewActuallyVisible(activeInstance)) {
			this.setInstanceBounds(activeInstance, bounds);
		}
		this.bringActiveInstanceToFront();
	}

	/**
	 * Unloads and removes a workbench. `dropsWaitingOpens` is for a workbench
	 * that the user closes. When it moves to a regular window instead, opens
	 * that wait for its folder follow it there.
	 */
	async closeWorkspace(
		instanceId?: string,
		dropsWaitingOpens = false
	): Promise<boolean> {
		if (this.shuttingDown) {
			return false;
		}
		await this.ensureRestored();

		const target = instanceId
			? this.instancesById.get(instanceId)
			: this.getActiveInstance();
		return !!target &&
			this.closeInstanceByRequest(target, undefined, dropsWaitingOpens);
	}

	/** Closes the bound workbench; the flag works as in {@link closeWorkspace}. */
	async closeHostedShellSelf(
		binding: IHucodeHostedShellBinding,
		dropsWaitingOpens = false
	): Promise<boolean> {
		const instance = this.getBoundHostedShellInstance(binding);
		return !!instance && this.closeInstanceByRequest(
			instance,
			binding.connectionGeneration,
			dropsWaitingOpens
		);
	}

	private closeInstanceByRequest(
		target: IHostedWorkbenchInstance,
		expectedConnectionGeneration?: number,
		dropsWaitingOpens = false
	): Promise<boolean> {
		return this.runLifecycleOperation(
			'close',
			target.instanceId,
			false,
			context => this.closeInstance(target, context, () => {
				if (dropsWaitingOpens) {
					this.closedWorkbenchRows.markClosed(target.worktreePath);
				}
				const retained = this.retainedWorkbenches.getByUri(
					URI.file(target.worktreePath)
				);
				if (retained) {
					this.retainedWorkbenches.update(retained.id, {
						desiredState: 'unloaded',
					});
				}
			}, expectedConnectionGeneration)
		);
	}

	/**
	 * Unloads and removes a workbench. `onRemoved` runs together with the
	 * removal, so observers never see one without the other.
	 */
	private async closeInstance(
		target: IHostedWorkbenchInstance,
		context: IHostedLifecycleOperationContext,
		onRemoved: () => void,
		expectedConnectionGeneration?: number
	): Promise<boolean> {
		if (!await this.unloadInstance(
			target,
			context,
			expectedConnectionGeneration
		)) {
			return false;
		}

		this.batchStateEmission(() => {
			this.destroyInstance(target, true);
			onRemoved();
			this.activateNextInstance();
			this.emitState();
		});
		return true;
	}

	/**
	 * Asks one workbench to unload and lets it shut down. Resolves to whether
	 * the caller may now remove it. Activating the workbench meanwhile keeps
	 * it, unless it was only shown to answer its own prompt.
	 */
	private async unloadInstance(
		instance: IHostedWorkbenchInstance,
		context: IHostedLifecycleOperationContext,
		expectedConnectionGeneration?: number
	): Promise<boolean> {
		const isRemoved = () => !this.isCurrentInstance(instance);
		if (isRemoved()) {
			return false;
		}
		const lifecycleGeneration = instance.lifecycleGeneration;
		const isSuperseded = () => isRemoved() ||
			instance.lifecycleGeneration !== lifecycleGeneration ||
			expectedConnectionGeneration !== undefined &&
			instance.connectionGeneration !== expectedConnectionGeneration;
		if (isSuperseded()) {
			return false;
		}

		const decisions: HostedUnloadDecisions = new Map();
		if (!await this.prepareInstances(
			() => [instance],
			UnloadReason.CLOSE,
			decisions
		)) {
			context.vetoed = true;
			return false;
		}
		const decision = decisions.get(instance);
		if (!decision || decision.kind === 'gone') {
			return !isRemoved();
		}
		const { renderer, preparationId } = decision;
		if (decision.kind === 'terminate') {
			if (!isRemoved()) {
				await this.terminateRenderer(instance, renderer);
			}
			return !isRemoved();
		}

		if (isSuperseded()) {
			if (!await this.unloadHandshake.abandon(
				renderer,
				preparationId
			)) {
				await this.reloadInstanceAfterInterruptedUnload(instance);
			}
			return false;
		}
		await this.unloadHandshake.willUnload(
			renderer,
			UnloadReason.CLOSE,
			preparationId
		);
		if (isSuperseded()) {
			await this.reloadInstanceAfterInterruptedUnload(instance);
			return false;
		}
		return true;
	}

	private isCurrentInstance(instance: IHostedWorkbenchInstance): boolean {
		return !instance.disposed && this.hostedWorkspaces.getInstanceByPath(
			instance.worktreePath
		) === instance;
	}

	private getUnloadRenderer(
		instance: IHostedWorkbenchInstance
	): IHostedUnloadRenderer | undefined {
		const webContents = this.getLiveWebContents(instance);
		return webContents && instance.state !== 'crashed'
			? {
				instanceId: instance.instanceId,
				worktreePath: instance.worktreePath,
				webContents,
			}
			: undefined;
	}

	/**
	 * Asks workbenches one after the other until the decision about each of them
	 * holds at the same time, so the caller can act on all of them right away.
	 * A decision can become outdated while another workbench asks the user, or
	 * while the caller waited for something else: the renderer can end or load
	 * a new document, and one that was silent can recover.
	 *
	 * Resolves to `false` when a workbench vetoed. `decisions` then holds what
	 * the caller has to roll back.
	 */
	private async prepareInstances(
		getInstances: () => Iterable<IHostedWorkbenchInstance>,
		reason: UnloadReason,
		decisions: HostedUnloadDecisions
	): Promise<boolean> {
		// Workbenches known to be silent since the last wait.
		let silent = new Set<IHostedWorkbenchInstance>();
		while (true) {
			const next = Iterable.find(getInstances(), instance =>
				!this.isCurrentDecision(instance, decisions.get(instance)));
			if (next) {
				this.withdrawDecision(next, decisions);
				const renderer = this.getUnloadRenderer(next);
				if (!renderer) {
					decisions.set(next, { kind: 'gone' });
					continue;
				}
				const decision = await this.prepareInstance(
					next,
					renderer,
					reason
				);
				if (!decision) {
					return false;
				}
				decisions.set(next, decision);
				silent = new Set(decision.kind === 'terminate' ? [next] : []);
				continue;
			}

			const terminating = Array.from(decisions).flatMap(
				([instance, decision]) => decision.kind === 'terminate'
					? [{ instance, renderer: decision.renderer }]
					: []
			);
			if (terminating.every(({ instance }) => silent.has(instance))) {
				return true;
			}
			silent = new Set();
			await Promise.all(terminating.map(async ({ instance, renderer }) => {
				if (await this.unloadHandshake.isResponsive(renderer)) {
					this.withdrawDecision(instance, decisions);
				} else {
					silent.add(instance);
				}
			}));
		}
	}

	/** Whether a decision still describes the workbench it was made about. */
	private isCurrentDecision(
		instance: IHostedWorkbenchInstance,
		decision: HostedUnloadDecision | undefined
	): boolean {
		if (!decision) {
			return false;
		}
		if (decision.kind === 'gone') {
			return !this.getUnloadRenderer(instance);
		}
		return this.isDecisionReachable(instance, decision) && (
			decision.kind === 'prepared' ||
			decision.canHoldUnsavedEdits ||
			!this.canHoldUnsavedEdits(instance)
		);
	}

	/** Whether the document that received the request is still running. */
	private isDecisionReachable(
		instance: IHostedWorkbenchInstance,
		decision: Exclude<HostedUnloadDecision, { kind: 'gone' }>
	): boolean {
		return this.getUnloadRenderer(instance)?.webContents ===
			decision.renderer.webContents &&
			instance.documentGeneration === decision.documentGeneration;
	}

	/** Forgets a decision and lets its workbench go on, if it still runs. */
	private withdrawDecision(
		instance: IHostedWorkbenchInstance,
		decisions: HostedUnloadDecisions
	): void {
		const decision = decisions.get(instance);
		decisions.delete(instance);
		if (decision && decision.kind !== 'gone' &&
			this.isDecisionReachable(instance, decision)) {
			// The handshake logs a missing reply. Nothing waits for it, because
			// a silent workbench may never answer.
			void this.unloadHandshake.abandon(
				decision.renderer,
				decision.preparationId
			);
		}
	}

	/** Lets one workbench shut down, or ends it when it is still silent. */
	private async commitDecision(
		instance: IHostedWorkbenchInstance,
		decision: HostedUnloadDecision,
		reason: UnloadReason
	): Promise<void> {
		if (decision.kind === 'prepared') {
			await this.unloadHandshake.willUnload(
				decision.renderer,
				reason,
				decision.preparationId
			);
		} else if (decision.kind === 'terminate') {
			await this.terminateRenderer(instance, decision.renderer);
		}
	}

	/**
	 * Runs the before-unload phase of one workbench, including what the user
	 * decides about it. A workbench that asks is shown, and one that stopped
	 * responding is asked about in a native dialog. Resolves to `undefined`
	 * when the workbench stays.
	 */
	private async prepareInstance(
		instance: IHostedWorkbenchInstance,
		renderer: IHostedUnloadRenderer,
		reason: UnloadReason
	): Promise<HostedUnloadDecision | undefined> {
		let answeredGeneration: number | undefined;
		const { outcome, preparationId } = await this.unloadHandshake.beforeUnload(
			renderer,
			reason,
			{
				onWaitingOnUser: () => {
					instance.waitingOnUser = true;
					this.showWorkspaceWaitingOnUser(instance.instanceId);
				},
				onDidAnswer: () =>
					answeredGeneration = instance.documentGeneration,
				onUnresponsive: async answered =>
					!answered && !this.canHoldUnsavedEdits(instance) ||
					this.confirmUnresponsive({
						worktreePath: instance.worktreePath,
						reason,
					}),
			}
		).finally(() => instance.waitingOnUser = false);
		switch (outcome) {
			case 'ready':
			case 'unresponsive':
				return {
					kind: outcome === 'ready' ? 'prepared' : 'terminate',
					renderer,
					preparationId,
					documentGeneration:
						answeredGeneration ?? instance.documentGeneration,
					canHoldUnsavedEdits: this.canHoldUnsavedEdits(instance),
				};
			case 'gone':
				return { kind: 'gone' };
			case 'vetoed':
				this.logService.trace(
					'[HucodeShellMainService] Hosted workspace unload ' +
					`vetoed for ${instance.worktreePath}.`
				);
				return undefined;
		}
	}

	/**
	 * Whether the current document can have been edited. A workbench counts as
	 * loading until some time after that, so its state alone cannot tell.
	 */
	private canHoldUnsavedEdits(instance: IHostedWorkbenchInstance): boolean {
		return instance.state !== 'loading' ||
			instance.connectedDocumentGeneration === instance.documentGeneration;
	}

	/** Ends a stuck renderer without recording it as a crash. */
	private async terminateRenderer(
		instance: IHostedWorkbenchInstance,
		renderer: IHostedUnloadRenderer
	): Promise<void> {
		instance.terminatingRenderer = true;
		try {
			await this.unloadHandshake.terminate(renderer);
		} finally {
			instance.terminatingRenderer = false;
		}
	}

	private destroyInstance(
		instance: IHostedWorkbenchInstance,
		removeFromMaps: boolean,
		releaseOwnership = true
	): void {
		instance.disposed = true;
		instance.state = 'unloaded';
		instance.focused = false;
		instance.visible = false;
		this.updateWindowControlsSurface();

		for (const step of this.getNativeTeardownSteps(instance)) {
			step();
		}

		if (removeFromMaps) {
			this.hostedWorkspaces.removeInstance(instance);
		}
		if (releaseOwnership) {
			this.releaseInstanceOwnership(instance);
		}
	}

	/** What removes the native side of an instance, in order. */
	private getNativeTeardownSteps(
		instance: IHostedWorkbenchInstance
	): readonly (() => void)[] {
		const view = instance.view;
		const webContents = this.getLiveWebContents(instance);
		return [
			...(webContents ? [
				() => this.browserViewMainService
					.destroyBrowserViewsForHostedWebContents(webContents.id),
			] : []),
			...(view ? [
				() => this.untrustView(instance),
				() => view.setVisible(false),
				() => this.detachInstanceView(instance),
				() => webContents?.close({ waitForBeforeUnload: false }),
				() => { instance.view = undefined; },
			] : []),
			() => {
				instance.configObjectUrl?.dispose();
				instance.configObjectUrl = undefined;
				instance.configuration = undefined;
			},
		];
	}

	private getPendingWorkbenchPathKey(worktreePath: string): string {
		return getProjectManagerPathComparisonKey(URI.file(worktreePath).fsPath, isLinux);
	}

	/** Returns project-removal paths awaiting durable global adoption. */
	getPendingWorkbenchAdoptions(): readonly string[] {
		return Array.from(this.pendingWorkbenchAdoptions.values());
	}

	/** Tests pending adoption using the server's path comparison semantics. */
	hasPendingWorkbenchAdoption(worktreePath: string): boolean {
		return this.pendingWorkbenchAdoptions.has(
			this.getPendingWorkbenchPathKey(worktreePath)
		);
	}

	/** Completes one pending adoption after the catalog authority accepts it. */
	completePendingWorkbenchAdoption(worktreePath: string): void {
		if (this.pendingWorkbenchAdoptions.delete(
			this.getPendingWorkbenchPathKey(worktreePath)
		)) {
			this.emitState();
		}
	}

	private async reloadInstanceAfterInterruptedUnload(
		instance: IHostedWorkbenchInstance
	): Promise<void> {
		const ownsPath = () => this.isCurrentInstance(instance);
		if (
			!ownsPath() ||
			instance.interruptedUnloadReloadGeneration ===
			instance.lifecycleGeneration
		) {
			return;
		}

		// Claim the reload before the configuration stat so that a concurrent
		// caller for the same generation returns instead of reloading twice.
		const previousClaim = instance.interruptedUnloadReloadGeneration;
		const claim = instance.lifecycleGeneration;
		instance.interruptedUnloadReloadGeneration = claim;
		const ownsClaim = () =>
			instance.interruptedUnloadReloadGeneration === claim;
		let webContents: Electron.WebContents | undefined;
		try {
			// A reactivation during the stat does not cancel this reload: the
			// renderer still holds an unconfirmed unload preparation.
			webContents = await this.refreshHostedConfiguration(
				instance,
				() => ownsPath() && ownsClaim()
			);
		} finally {
			if (!webContents && ownsClaim()) {
				instance.interruptedUnloadReloadGeneration = previousClaim;
			}
		}
		if (!webContents) {
			return;
		}

		this.logService.trace(
			'[HucodeShellMainService] Reloading hosted workspace after an ' +
			`interrupted unload for ${instance.worktreePath}.`
		);
		this.startReload(instance, webContents);
	}

	/** Reloads a renderer whose configuration was just refreshed. */
	private startReload(
		instance: IHostedWorkbenchInstance,
		webContents: Electron.WebContents
	): void {
		const wasCrashed = instance.state === 'crashed';
		instance.state = 'loading';
		webContents.reload();
		if (wasCrashed) {
			this.publishInstanceOwnership(instance);
			const retained = this.retainedWorkbenches.getByUri(
				URI.file(instance.worktreePath)
			);
			if (retained) {
				this.updateRetainedWorkbenchFolderStatus(retained, {
					desiredState: 'loaded',
					folderStatus: undefined,
				});
			}
			this.setViewVisible(
				instance,
				instance.instanceId === this.activeInstanceId
			);
		}
		this.emitState();
	}

	/**
	 * Unloads every hosted workbench because the window closes, quits or
	 * reloads. Resolves to `true` when one of them vetoed; the window and all
	 * its workbenches then stay usable. After `CLOSE` and `QUIT` the controller
	 * accepts no further opens. After `RELOAD` it restores the workbenches again
	 * for the new shell document.
	 */
	unloadAllWorkspaces(reason: UnloadReason): Promise<boolean> {
		return this.windowUnload ??= this.doUnloadAllWorkspaces(reason)
			.finally(() => this.windowUnload = undefined);
	}

	private async doUnloadAllWorkspaces(
		reason: UnloadReason
	): Promise<boolean> {
		// Record what to restore before a prompt can change what is shown. A
		// retry after everything was unloaded has nothing left to record.
		const activeInstance = this.getActiveInstance();
		const alreadyUnloaded = this.shuttingDown;
		this.updateWindowRestoreState();
		this.shuttingDown = true;

		const decisions: HostedUnloadDecisions = new Map();
		let committed = false;
		try {
			if (await this.lifecycleQueue.drain()) {
				return true;
			}
			if (!alreadyUnloaded) {
				// The operation that was still running can have removed a
				// workbench.
				this.writeWindowRestoreState(
					activeInstance && this.isCurrentInstance(activeInstance)
						? activeInstance
						: this.getActiveInstance()
				);
			}

			const isLive = (instance: IHostedWorkbenchInstance) =>
				!instance.disposed && !!instance.view;
			const activeInstances = activeInstance ? [activeInstance] : [];
			if (!await this.prepareInstances(
				() => Iterable.filter(Iterable.concat(
					activeInstances,
					this.instancesById.values()
				), isLive),
				reason,
				decisions
			)) {
				return true;
			}

			committed = true;
			await Promise.allSettled(Array.from(decisions,
				([instance, decision]) =>
					this.commitDecision(instance, decision, reason)));
			this.destroyAllInstances();
			if (reason === UnloadReason.RELOAD && !this._store.isDisposed) {
				this.resetForWindowReload();
			}
			return false;
		} finally {
			if (!committed) {
				for (const instance of Array.from(decisions.keys())) {
					this.withdrawDecision(instance, decisions);
				}
			}
			if (!committed || reason === UnloadReason.RELOAD ||
				reason === UnloadReason.LOAD) {
				this.shuttingDown = false;
			}
			if (!committed) {
				this.emitState();
			}
		}
	}

	/** Removes every native view, in order, once all renderers are done. */
	private destroyAllInstances(): void {
		for (const instance of this.instancesById.values()) {
			if (
				instance.disposed &&
				!instance.view &&
				!instance.configObjectUrl
			) {
				continue;
			}

			try {
				this.destroyInstance(instance, false);
			} catch (error) {
				// The workbenches already shut down, so the window goes on.
				this.logTeardownFailure(instance, error);
			}
		}
	}

	private logTeardownFailure(
		instance: IHostedWorkbenchInstance,
		error: unknown
	): void {
		this.logService.error(
			'[HucodeShellMainService] Failed to remove hosted ' +
			`workspace ${instance.worktreePath}`,
			error
		);
	}

	/**
	 * Returns to the state before the first restore, so that the reloaded shell
	 * gets its workbenches back the way an app start restores them.
	 */
	private resetForWindowReload(): void {
		for (const instance of Array.from(this.instancesById.values())) {
			this.hostedWorkspaces.removeInstance(instance);
			// Nothing retries a teardown that failed, so each step that is left
			// has to run even when another one fails again.
			for (const step of this.getNativeTeardownSteps(instance)) {
				try {
					step();
				} catch (error) {
					this.logTeardownFailure(instance, error);
				}
			}
		}
		// Includes the reservation of an open that has no instance yet.
		this.releaseWindowOwnership();
		for (const [pathKey, recovery] of Array.from(this.crashRecoveries)) {
			this.finishCrashRecovery(pathKey, recovery);
		}
		this.restoreGeneration++;
		void this.runningRestore?.complete();
		this.runningRestore = undefined;
		this.restored = false;
		this.holdsRestoreList = false;
		this.catalogReconciledAfterRestore = false;
		this.shellRestorePolicy = undefined;
		void this.setWorkspaceOverlayOcclusion(false);
		this.shellReload.value = this.trackShellReload();
	}

	/**
	 * Waits for the new shell document. `CodeWindow` replaces the window
	 * configuration, from which hosted configurations derive, in its own
	 * earlier `did-finish-load` listener. The wait is bounded because opens in
	 * other windows depend on it, but nothing is restored before the document
	 * has loaded.
	 */
	private trackShellReload(): IShellReload {
		const store = new DisposableStore();
		const waitEnded = new DeferredPromise<void>();
		const endWait = () => void waitEnded.complete();
		store.add(toDisposable(endWait));
		store.add(disposableTimeout(endWait, this.readyTimeoutMs));
		const onDidFinishLoad = () => {
			const timedOut = waitEnded.isSettled;
			this.shellReload.clear();
			if (timedOut) {
				// The callers are gone. The shell gets the state as a change.
				this.ensureRestored().catch(error => this.logService.warn(
					'[HucodeShellMainService] Failed to restore hosted ' +
					`workspaces after a window reload: ${error}`
				));
			}
		};
		const webContents = this.window.win?.webContents;
		if (webContents) {
			webContents.on('did-finish-load', onDidFinishLoad);
			store.add(toDisposable(() =>
				webContents.off('did-finish-load', onDidFinishLoad)));
		}
		return { waitEnded: waitEnded.p, dispose: () => store.dispose() };
	}

	focusWorkspace(): void {
		const activeInstance = this.getActiveInstance();
		if (!activeInstance?.view) {
			return;
		}

		this.lastFocusedSurface = 'workspace';
		this.bringInstanceToFront(activeInstance);
		activeInstance.view.webContents.focus();
	}

	focusHostedShellSelf(
		binding: IHucodeHostedShellBinding,
		options?: IHucodeHostedFocusSelfOptions
	): boolean {
		const instance = this.getBoundHostedShellInstance(binding);
		if (!instance?.view || instance.view.webContents.isDestroyed()) {
			return false;
		}
		// A workbench that is already showing only needs the keyboard.
		// Activating it again would supersede its own in-flight close and
		// any pending open of another workbench.
		if (instance.instanceId !== this.activeInstanceId || !instance.visible) {
			this.activateInstance(instance);
		}
		this.lastFocusedSurface = 'workspace';
		this.focusOwnerWindow(options?.force === true);
		this.bringInstanceToFront(instance);
		instance.view.webContents.focus();
		return true;
	}

	/**
	 * Raises the owning window without choosing which of its views takes
	 * keyboard focus. `ICodeWindow.focus()` cannot be used for a hosted
	 * workbench because it always ends on the shell renderer.
	 */
	private focusOwnerWindow(force: boolean): void {
		const win = this.window.win;
		if (!win) {
			return;
		}

		if (force) {
			this.activateApplication();
		}
		if (win.isMinimized()) {
			win.restore();
		}
		// The window's focus event restores the surface recorded when it
		// blurred, or else the last focused one. On Windows and Linux the
		// shell takes focus just before that event, so either would hand
		// the keyboard back to the shell.
		if (!win.isFocused()) {
			this.windowFocusRestoreSurface = 'workspace';
		}
		win.focus();
	}

	focusShell(): void {
		this.lastFocusedSurface = 'shell';
		this.window.win?.webContents.focus();
	}

	focusShellFromHosted(binding: IHucodeHostedShellBinding): boolean {
		if (!this.getBoundHostedShellInstance(binding, true)) {
			return false;
		}
		this.focusShell();
		return true;
	}

	setProjectsSidebarVisible(visible: boolean): void {
		if (!this.hostedWorkspaces.setProjectsSidebarVisible(
			visible,
			this.hasLoadedWorkbench()
		)) {
			return;
		}

		if (!this.projectsSidebarVisible) {
			this.expandActiveInstanceToWindowLeft();
		} else {
			const activeInstance = this.getActiveInstance();
			if (activeInstance && this.isViewActuallyVisible(activeInstance)) {
				const offset = this.projectsSidebarOffset;
				const bounds = offset ? {
					x: offset.x,
					y: offset.y,
					width: Math.max(
						0,
						this.bounds.x + this.bounds.width - offset.x
					),
					height: Math.max(
						0,
						this.bounds.y + this.bounds.height - offset.y
					),
				} : this.bounds;
				this.setInstanceBounds(
					activeInstance,
					bounds
				);
				this.bringInstanceToFront(activeInstance);
			}
		}
		this.emitState();
	}

	setProjectSwitcherNavigationState(
		canGoBack: boolean,
		canGoForward: boolean
	): void {
		if (!this.hostedWorkspaces.setProjectSwitcherNavigationState(
			canGoBack,
			canGoForward
		)) {
			return;
		}

		this.emitState();
	}

	setProjectSwitcherSectionOrder(
		order: readonly ProjectSwitcherOmniSection[]
	): void {
		if (!this.hostedWorkspaces.setProjectSwitcherSectionOrder(order)) {
			return;
		}

		this.emitState();
	}

	runActionInShell(request: INativeRunActionInWindowRequest): boolean {
		const action = getHucodeHostedShellAction(request.id);
		if (!action) {
			this.logService.warn(
				'[HucodeShellMainService] Rejected hosted shell action from ' +
				`legacy desktop connection for Omni window ${this.window.id}: ` +
				'unsupported command id ' +
				`${formatHucodeHostedShellActionCommandIdForLog(request.id)}.`
			);
			return false;
		}

		const webContents = this.window.win?.webContents;
		if (!webContents || webContents.isDestroyed()) {
			return false;
		}

		try {
			webContents.send(
				'vscode:runAction',
				this.withOmniForwardingMarker(
					createLegacyHucodeHostedShellActionRequest(action)
				)
			);
			return true;
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to forward shell action ' +
				`${request.id}: ${error}`
			);
			return false;
		}
	}

	runHostedShellAction(
		binding: IHucodeHostedShellBinding,
		action: HucodeHostedShellAction
	): boolean {
		if (!this.getBoundHostedShellInstance(binding, true)) {
			return false;
		}
		return this.runActionInShell(
			createLegacyHucodeHostedShellActionRequest(action)
		);
	}

	/** Reloads the active workbench, or only the given one while it is loaded. */
	async reloadWorkspace(instanceId?: string): Promise<void> {
		const instance = instanceId === undefined
			? this.getActiveInstance()
			: this.instancesById.get(instanceId);
		if (!instance) {
			return;
		}
		const isInGivenState = () => instanceId === undefined ||
			instance.state === 'active' || instance.state === 'loaded';
		// Check before the reload is queued as well. Otherwise a request for a
		// workbench that is still loading reloads it once more afterwards.
		if (isInGivenState()) {
			await this.reloadInstance(
				instance,
				() => this.isCurrentInstance(instance) && isInGivenState()
			);
		}
	}

	async reloadHostedShellSelf(
		binding: IHucodeHostedShellBinding
	): Promise<HucodeHostedShellOperationOutcome> {
		const instance = this.getBoundHostedShellInstance(binding);
		return instance
			? this.reloadInstance(
				instance,
				() => this.getBoundHostedShellInstance(binding) === instance
			)
			: HucodeHostedShellOperationOutcome.Unavailable;
	}

	/**
	 * Reloads a workbench after it backed up or asked about its unsaved edits.
	 * `canApply` can withdraw the reload until the workbench starts to shut
	 * down. The outcome is `Superseded` when the workbench deliberately keeps
	 * running, for example because the user cancelled.
	 */
	private reloadInstance(
		instance: IHostedWorkbenchInstance,
		canApply: () => boolean
	): Promise<HucodeHostedShellOperationOutcome> {
		const { Accepted, Superseded, Unavailable } =
			HucodeHostedShellOperationOutcome;
		return this.runLifecycleOperation<HucodeHostedShellOperationOutcome>('reload', instance.instanceId, Superseded, async context => {
			if (!canApply()) {
				return Unavailable;
			}
			const decisions: HostedUnloadDecisions = new Map();
			const prepare = () => this.prepareInstances(
				() => [instance],
				UnloadReason.RELOAD,
				decisions
			);
			// Only a running workbench can still be left alone.
			const canStillApply = () =>
				decisions.get(instance)?.kind === 'prepared'
					? canApply()
					: this.isCurrentInstance(instance);
			let webContents: Electron.WebContents | undefined;
			let committed = false;
			try {
				if (!await prepare()) {
					context.vetoed = true;
					return Superseded;
				}
				// Refresh while the workbench can still go on. Once it shut
				// down, nothing may delay or prevent the reload.
				webContents = await this.refreshHostedConfiguration(
					instance,
					canStillApply
				);
				if (!webContents) {
					return Unavailable;
				}
				if (!await prepare()) {
					context.vetoed = true;
					return Superseded;
				}
				if (!canStillApply()) {
					return Unavailable;
				}
				committed = true;
			} finally {
				if (!committed) {
					this.withdrawDecision(instance, decisions);
				}
			}
			const decision = decisions.get(instance);
			if (decision) {
				await this.commitDecision(
					instance,
					decision,
					UnloadReason.RELOAD
				);
			}
			if (!this.isCurrentInstance(instance) ||
				this.getLiveWebContents(instance) !== webContents) {
				return Unavailable;
			}
			this.startReload(instance, webContents);
			return Accepted;
		});
	}

	/**
	 * Rewrites the hosted configuration from a fresh folder stat before a
	 * reload. Returns the web contents to reload, or `undefined` when the
	 * folder is unavailable or the instance changed while the stat was
	 * pending: it was disposed or replaced, its renderer or configuration
	 * object changed, it navigated to a newer document, it crashed, or
	 * `canApply` no longer holds. A reactivation does not abandon the refresh;
	 * the same document is still the one to reload.
	 */
	private async refreshHostedConfiguration(
		instance: IHostedWorkbenchInstance,
		canApply: () => boolean = () => true
	): Promise<Electron.WebContents | undefined> {
		const webContents = this.getLiveWebContents(instance);
		const configObjectUrl = instance.configObjectUrl;
		if (!webContents || !configObjectUrl) {
			return undefined;
		}
		const documentGeneration = instance.documentGeneration;
		const crashedBeforeStat = instance.state === 'crashed';
		const workspaceFolderStat = await this.getHostedWorkspaceFolderStat(
			instance.worktreePath
		);
		if (
			!workspaceFolderStat ||
			this._store.isDisposed ||
			instance.disposed ||
			this.instancesById.get(instance.instanceId) !== instance ||
			this.getLiveWebContents(instance) !== webContents ||
			instance.configObjectUrl !== configObjectUrl ||
			instance.documentGeneration !== documentGeneration ||
			(!crashedBeforeStat && instance.state === 'crashed') ||
			!canApply()
		) {
			return undefined;
		}
		this.updateHostedConfiguration(instance, this.createHostedConfiguration(
			instance,
			webContents.id,
			workspaceFolderStat
		));
		return webContents;
	}

	toggleWorkspaceDevTools(): boolean {
		const webContents = this.getActiveInstance()?.view?.webContents;
		if (!webContents || webContents.isDestroyed()) {
			return false;
		}

		webContents.toggleDevTools();
		return true;
	}

	/**
	 * Captures the active hosted view for the shell placeholder. While overlay
	 * occlusion is requested, returns the full-view capture taken before the
	 * view was hidden instead of capturing the hidden view.
	 */
	async captureWorkspaceScreenshot(
		rect?: IRectangle,
		quality: number =
			ResidentHostedWorkspacesController.WORKSPACE_SCREENSHOT_QUALITY
	): Promise<VSBuffer | undefined> {
		const instance = this.getActiveInstance();
		if (!instance) {
			return undefined;
		}

		if (this.overlayOcclusionRequested) {
			const placeholder = this.occlusionPlaceholder;
			return !rect &&
				quality ===
				ResidentHostedWorkspacesController.WORKSPACE_SCREENSHOT_QUALITY &&
				placeholder?.instanceId === instance.instanceId
				? placeholder.screenshot
				: undefined;
		}

		try {
			// Bounded so a hung capture cannot hold back the shell's occlusion
			// request; the capture stays pending for the occlusion wait.
			return await raceTimeout(
				this.captureInstance(instance, rect, quality),
				this.overlayCaptureSettleTimeoutMs,
				() => this.logService.warn(
					'[HucodeShellMainService] Hosted workspace capture timed ' +
					'out'
				)
			);
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to capture hosted ' +
				`workspace screenshot: ${error}`
			);
			return undefined;
		}
	}

	async captureHostedShellSelfScreenshot(
		binding: IHucodeHostedShellBinding,
		rect?: IRectangle,
		quality: number = 80
	): Promise<VSBuffer | undefined> {
		const instance = this.getBoundHostedShellInstance(binding, true);
		if (!instance) {
			return undefined;
		}

		try {
			const screenshot = await this.captureInstance(
				instance,
				rect,
				quality
			);
			if (!this.getBoundHostedShellInstance(binding, true)) {
				return undefined;
			}
			return screenshot;
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to capture bound hosted ' +
				`workspace screenshot: ${error}`
			);
			return undefined;
		}
	}

	/**
	 * Captures a hosted view only while it is attached, visible, and not about
	 * to be occluded. Hosted views disable background throttling, so a capture
	 * released after the view is hidden can let Chromium evict its frame, and
	 * the reattached view then stays blank until a resize.
	 */
	private async captureInstance(
		instance: IHostedWorkbenchInstance,
		rect: IRectangle | undefined,
		quality: number,
		forOcclusionPlaceholder = false
	): Promise<VSBuffer | undefined> {
		const webContents = this.getLiveWebContents(instance);
		if (
			!webContents ||
			(this.overlayOcclusionRequested && !forOcclusionPlaceholder) ||
			!instance.attached ||
			!this.isViewActuallyVisible(instance)
		) {
			return undefined;
		}

		const sequence = ++this.captureSequence;
		const epoch = this.placeholderEpoch;
		const startedAt = this.now();
		const capture = webContents.capturePage(rect, { stayHidden: true });
		this.pendingCaptures.add(capture);
		try {
			const image = await capture;
			if (image.isEmpty()) {
				return undefined;
			}
			const screenshot = VSBuffer.wrap(image.toJPEG(quality));
			// Only a full-view capture of the still-active workbench at the
			// shell's placeholder quality may become the placeholder. An
			// occlusion that stopped waiting abandoned this capture, a capture
			// that started before occlusion last cleared is stale, and a
			// capture that started before the current placeholder's must not
			// replace it. Placeholder age counts from when its capture started.
			const current = this.occlusionPlaceholder;
			if (
				!rect &&
				quality ===
				ResidentHostedWorkspacesController.WORKSPACE_SCREENSHOT_QUALITY &&
				this.pendingCaptures.has(capture) &&
				epoch === this.placeholderEpoch &&
				instance.instanceId === this.activeInstanceId &&
				(!current || current.sequence < sequence)
			) {
				this.occlusionPlaceholder = {
					instanceId: instance.instanceId,
					sequence,
					capturedAt: startedAt,
					screenshot,
				};
			}
			return screenshot;
		} finally {
			this.pendingCaptures.delete(capture);
		}
	}

	/**
	 * Starts a placeholder capture of the still-visible active view unless a
	 * recent one exists. Occlusion requested without a preceding shell capture,
	 * such as around a contribution's Quick Input, otherwise has no placeholder.
	 */
	private captureOcclusionPlaceholder(): void {
		const instance = this.getActiveInstance();
		// A view already hidden by occlusion cannot be recaptured, so keep the
		// placeholder that is being served for it.
		if (
			!instance ||
			!instance.attached ||
			!this.isViewActuallyVisible(instance)
		) {
			return;
		}

		const placeholder = this.occlusionPlaceholder;
		if (
			placeholder?.instanceId === instance.instanceId &&
			this.now() - placeholder.capturedAt <=
			ResidentHostedWorkspacesController.OCCLUSION_PLACEHOLDER_MAX_AGE_MS
		) {
			return;
		}

		// Never fall back to an unsuitable placeholder if the replacement
		// capture fails.
		this.occlusionPlaceholder = undefined;
		this.captureInstance(
			instance,
			undefined,
			ResidentHostedWorkspacesController.WORKSPACE_SCREENSHOT_QUALITY,
			true
		).catch(error => this.logService.warn(
			'[HucodeShellMainService] Failed to capture hosted workspace ' +
			`placeholder before overlay occlusion: ${error}`
		));
	}

	/**
	 * Hides or restores the active hosted view for a shell overlay. Hiding
	 * first lets in-flight captures settle, within a bound, so no capture is
	 * released after the view is hidden.
	 */
	async setWorkspaceOverlayOcclusion(occluded: boolean): Promise<void> {
		this.overlayOcclusionRequested = occluded;
		const generation = ++this.overlayOcclusionGeneration;
		if (!occluded) {
			this.occlusionPlaceholder = undefined;
			this.placeholderEpoch++;
		} else {
			this.captureOcclusionPlaceholder();
		}

		if (occluded && this.pendingCaptures.size > 0) {
			const pending = Array.from(this.pendingCaptures);
			const settled = await raceTimeout(
				Promise.allSettled(pending).then(() => true),
				this.overlayCaptureSettleTimeoutMs,
				() => this.logService.warn(
					'[HucodeShellMainService] Hosted workspace capture did ' +
					'not settle before overlay occlusion'
				)
			);
			if (!settled) {
				// Abandon captures that outlived the bound so later occlusions
				// do not wait on them again.
				for (const capture of pending) {
					this.pendingCaptures.delete(capture);
				}
			}
			if (
				generation !== this.overlayOcclusionGeneration ||
				this._store.isDisposed
			) {
				return;
			}
		}

		this.applyWorkspaceOverlayOcclusion(occluded);
	}

	private applyWorkspaceOverlayOcclusion(occluded: boolean): void {
		const wasOccluded = this.overlayOccluded;
		if (wasOccluded === occluded) {
			this.reconcileViewVisibility('overlay:unchanged');
			return;
		}

		this.overlayOccluded = occluded;
		this.reconcileViewVisibility('overlay:changed');
	}

	async runActionInWorkspace(
		request: INativeRunActionInWindowRequest
	): Promise<boolean> {
		await this.ensureRestored();
		return this.sendToActiveWorkspace(
			'vscode:runAction',
			this.withOmniForwardingMarker(request)
		);
	}

	async runKeybindingInWorkspace(
		request: INativeRunKeybindingInWindowRequest
	): Promise<boolean> {
		await this.ensureRestored();
		if (this.getFocusedSurface() === 'workspace') {
			return this.hasActiveWorkspace();
		}

		return this.sendToActiveWorkspace(
			'vscode:runKeybinding',
			this.withOmniForwardingMarker(request)
		);
	}

	triggerPasteInWorkspace(): boolean {
		const activeInstance = this.getActiveInstance();
		if (!activeInstance) {
			return false;
		}

		const webContents = activeInstance.view?.webContents;
		if (!webContents || webContents.isDestroyed()) {
			return false;
		}

		try {
			this.lastFocusedSurface = 'workspace';
			this.bringInstanceToFront(activeInstance);
			webContents.focus();
			webContents.paste();
			return true;
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to trigger hosted ' +
				`workspace paste: ${error}`
			);
			return false;
		}
	}

	triggerPasteInHostedShellSelf(
		binding: IHucodeHostedShellBinding
	): boolean {
		const instance = this.getBoundHostedShellInstance(binding, true);
		const webContents = instance?.view?.webContents;
		if (!instance || !webContents || webContents.isDestroyed()) {
			return false;
		}

		try {
			this.lastFocusedSurface = 'workspace';
			this.bringInstanceToFront(instance);
			webContents.focus();
			webContents.paste();
			return true;
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to trigger bound hosted ' +
				`workspace paste: ${error}`
			);
			return false;
		}
	}

	private sendToActiveWorkspace(channel: string, request: unknown): boolean {
		const activeInstance = this.getActiveInstance();
		if (!activeInstance) {
			return false;
		}

		return this.sendToWorkspace(activeInstance, channel, request);
	}

	private sendToWorkspace(
		instance: IHostedWorkbenchInstance,
		channel: string,
		request: unknown
	): boolean {
		if (this.activeInstanceId !== instance.instanceId) {
			this.activateInstance(instance);
		}

		const webContents = instance.view?.webContents;
		if (!webContents || webContents.isDestroyed()) {
			return false;
		}

		try {
			this.lastFocusedSurface = 'workspace';
			this.bringInstanceToFront(instance);
			webContents.focus();
			webContents.send(channel, request);
			return true;
		} catch (error) {
			this.logService.warn(
				'[HucodeShellMainService] Failed to forward ' +
				`hosted workspace ${channel}: ${error}`
			);
			return false;
		}
	}

	private withOmniForwardingMarker<
		T extends
		| INativeRunActionInWindowRequest
		| INativeRunKeybindingInWindowRequest
	>(request: T): T {
		return {
			...request,
			hucodeForwardedFromOmniShell: true,
		};
	}

	private hasActiveWorkspace(): boolean {
		const webContents = this.getActiveInstance()?.view?.webContents;
		return !!webContents && !webContents.isDestroyed();
	}

	private getFocusedSurface(): OmniFocusedSurface {
		const activeWebContents = this.getActiveInstance()?.view?.webContents;
		if (
			activeWebContents &&
			!activeWebContents.isDestroyed() &&
			activeWebContents.isFocused()
		) {
			return 'workspace';
		}

		const shellWebContents = this.window.win?.webContents;
		if (
			shellWebContents &&
			!shellWebContents.isDestroyed() &&
			shellWebContents.isFocused()
		) {
			return 'shell';
		}

		return this.lastFocusedSurface;
	}

	private restoreWindowFocus(): void {
		const surface =
			this.windowFocusRestoreSurface ?? this.lastFocusedSurface;
		this.windowFocusRestoreSurface = undefined;

		if (surface === 'workspace' && this.hasActiveWorkspace()) {
			this.focusWorkspace();
			return;
		}

		this.focusShell();
	}

	private isPasteKeyDown(input: Electron.Input): boolean {
		return input.type === 'keyDown' &&
			input.meta &&
			!input.control &&
			!input.alt &&
			!input.shift &&
			input.key.toLowerCase() === 'v';
	}

	private traceRestore(
		message: string,
		instance?: IHostedWorkbenchInstance
	): void {
		if (!this.traceRestoreToStdout) {
			return;
		}

		const elapsed = this.now() - this.traceRestoreStartedAt;
		const instanceDetails = instance
			? ` instance=${instance.instanceId}` +
			` state=${instance.state}` +
			` active=${instance.instanceId === this.activeInstanceId}` +
			` visible=${instance.visible}` +
			` attached=${instance.attached}` +
			` path=${instance.worktreePath}`
			: '';
		console.log(
			`[HucodeOmniRestore +${elapsed}ms win=${this.window.id}] ` +
			`${message}${instanceDetails}`
		);
	}

	private get instancesById(): Map<string, IHostedWorkbenchInstance> {
		return this.hostedWorkspaces.instancesById;
	}

	private get activeInstanceId(): string | undefined {
		return this.hostedWorkspaces.activeInstanceId;
	}

	private set activeInstanceId(instanceId: string | undefined) {
		this.hostedWorkspaces.activeInstanceId = instanceId;
	}

	private get projectsSidebarVisible(): boolean {
		return this.hostedWorkspaces.projectsSidebarVisible;
	}

	private set projectsSidebarVisible(visible: boolean) {
		this.hostedWorkspaces.projectsSidebarVisible = visible;
	}

	override dispose(): void {
		this.releaseWindowOwnership();
		for (const instance of Array.from(this.instancesById.values())) {
			this.destroyInstance(instance, true);
		}

		super.dispose();
		void this.runningRestore?.complete();
	}
}

function pathsEqual(left: string, right: string): boolean {
	return projectManagerPathsEqual(left, right, isLinux);
}
