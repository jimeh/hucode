/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	addDisposableListener,
	disposableWindowInterval,
	getWindowId,
	isHTMLElement,
} from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { distinct } from '../../base/common/arrays.js';
import { raceCancellation } from '../../base/common/async.js';
import { VSBuffer } from '../../base/common/buffer.js';
import {
	CancellationToken,
	CancellationTokenSource,
} from '../../base/common/cancellation.js';
import { Emitter, Event } from '../../base/common/event.js';
import { getServerProductSegment, Schemas } from '../../base/common/network.js';
import {
	combinedDisposable,
	Disposable,
	DisposableStore,
	IDisposable,
	toDisposable,
} from '../../base/common/lifecycle.js';
import { equals } from '../../base/common/objects.js';
import { basename } from '../../base/common/path.js';
import { generateUuid } from '../../base/common/uuid.js';
import { URI, UriComponents } from '../../base/common/uri.js';
import { localize } from '../../nls.js';
import { Client as MessagePortClient } from
	'../../base/parts/ipc/browser/ipc.mp.js';
import { ProxyChannel } from '../../base/parts/ipc/common/ipc.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import { IConfigurationService } from
	'../../platform/configuration/common/configuration.js';
import { IDialogService } from '../../platform/dialogs/common/dialogs.js';
import {
	IProgressService,
	ProgressLocation,
} from '../../platform/progress/common/progress.js';
import {
	FileOperationResult,
	IFileService,
	toFileOperationResult,
} from '../../platform/files/common/files.js';
import { InstantiationType, registerSingleton } from
	'../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../platform/log/common/log.js';
import {
	INativeOpenFileRequest,
	INativeRunActionInWindowRequest,
	INativeRunKeybindingInWindowRequest,
	IRectangle,
} from '../../platform/window/common/window.js';
import {
	FOCUS_PROJECT_PANE_COMMAND_ID,
	isHucodeOmniClipboardAction,
} from '../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	getHucodeHostedShellActionCommandId,
} from '../../platform/window/common/hucodeHostedShellActions.js';
import {
	createBoundHucodeHostedShellFacade,
	createHucodeHostedShellServerChannel,
	HUCODE_HOSTED_SHELL_CHANNEL,
	HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
	HucodeHostedShellCapability,
	HucodeHostedShellOperationOutcome,
	HucodeHostedShellOperationResult,
	IHucodeHostedAppearanceSnapshot,
	IHucodeHostedNavigationRequest,
	IHucodeHostedShellAuthorityState,
	IHucodeHostedShellBinding,
	IHucodeHostedShellContinuationAuthorization,
	IHucodeHostedShellDelegate,
	negotiateHucodeHostedShellCapabilities,
} from '../../platform/window/common/hucodeHostedShellService.js';
import {
	createHucodeHostedNavigationSnapshot,
	createHucodeHostedNavigationSnapshotWithCatalog,
} from '../common/projectSwitcher/switchProjectWorktreeModel.js';
import { ShutdownReason } from
	'../../workbench/services/lifecycle/common/lifecycle.js';
import { IBrowserWorkbenchEnvironmentService } from
	'../../workbench/services/environment/browser/environmentService.js';
import {
	createHucodeWorkspaceUnavailableError,
	HucodeHostedWorkbenchLifecycleState,
	IHucodeCompleteProjectCatalogEntry,
	IHucodeHostedWorkspaceOwner,
	IHucodeHostedWorkspaceState,
	IHucodeProjectFolderPromotion,
	IHucodeShellService,
	IHucodeShellWindowStateChange,
} from '../common/omniWindow.js';
import { ClosedWorkbenchRows } from '../common/closedWorkbenchRows.js';
import {
	createEmptyHostedWorkspaceState,
	getMostRecentHostedWorkspace,
	hasLoadedHostedWorkspace,
	HostedWorkspaceStateModel,
	isHostedWorkspaceAvailable,
	isHostedWorkspacePendingReady,
	isHostedWorkspaceRestorable,
	waitForHostedWorkspaceReady,
} from '../common/hostedWorkspaceState.js';
import { reopenHucodeHostedWorkspaceInNormalWindow } from
	'../common/omniWorkspaceReopen.js';
import {
	HUCODE_OMNI_WEB_WORKBENCH_CHANNEL,
	getHucodeOmniWebBuildCompatibility,
	HucodeOmniWebChildMessage,
	HucodeOmniWebChildMessageType,
	HucodeOmniWebParentMessageType,
	HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
	IHucodeOmniWebConnectionBootstrap,
	IHucodeOmniWebReadyMessage,
	IHucodeOmniWebWorkbenchClient,
	isHucodeOmniWebConnectionBootstrapMetadata,
} from '../../platform/window/common/hucodeOmniWebMessages.js';
import {
	getHucodeOmniHostedWorkbenchRoute,
	getHucodeOmniWorkbenchRoute,
	getHucodeServerPathCaseSensitive,
} from '../../platform/environment/common/hucodeWebConfiguration.js';
import { getProjectFolderPath, toServerFolderUriPath } from
	'../../platform/projectManager/common/projectFolderPath.js';
import { getProjectManagerPathComparisonKey } from
	'../../platform/projectManager/common/projectManagerState.js';
import { IHucodeWebOmniHostSurfaceService } from
	'./webOmniHostSurfaceService.js';
import {
	createHostedWorkbenchRestorePlan,
	deserializeRetainedWorkbenches,
	HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING,
	HucodeHostedWorkbenchRestorePolicy,
	IHucodeRetainedWorkbench,
	RetainedWorkbenchCatalog,
} from '../common/retainedWorkbench.js';
import { ProjectSwitcherOmniSection } from
	'../common/projectSwitcher/projectSwitcherViewState.js';
import {
	IProjectManagerService,
	ProjectCatalogSnapshot,
	ProjectRecord,
} from
	'../../platform/projectManager/common/projectManager.js';
import product from '../../platform/product/common/product.js';
import { showHucodeWebVersionMismatchBlocker } from
	'./hucodeWebVersionMismatch.js';
import { getWebFoldersWithBackups, IWebFolderBackups } from
	'./webWorkbenchBackups.js';

interface IHostedIframeConnection {
	readonly workbench: IHucodeOmniWebWorkbenchClient;
	readonly disposables: DisposableStore;
}

/**
 * Deadline for one hosted iframe to connect, bound to the iframe and the
 * connection generation it was armed for.
 */
interface IHostedLoadWatchdog {
	readonly timer: WebHucodeShellTimer;
	readonly iframe: HTMLIFrameElement;
	readonly connectionGeneration: number;
}

/** A question that the user has not answered yet. */
interface IHostedQuestion {
	/** Cancelling it withdraws the question. */
	readonly source: CancellationTokenSource;
	/** Gives focus back to the workbench that had it before the question. */
	readonly restoreFocus: () => void;
}

interface IHostedIframeInstance {
	instanceId: string;
	projectId?: string;
	retainedWorkbenchId?: string;
	worktreePath: string;
	state: HucodeHostedWorkbenchLifecycleState;
	iframe?: HTMLIFrameElement;
	visible: boolean;
	focused: boolean;
	lastActiveAt?: number;
	appearance?: IHucodeHostedAppearanceSnapshot;
	/** Last report of the current document. */
	hasUnsavedEdits?: boolean;
	lifecycleGeneration: number;
	connection?: IHostedIframeConnection;
	protocolVersion?: number;
	hostedShellProtocolVersion?: number;
	hostedShellCapabilities?: readonly HucodeHostedShellCapability[];
	connectionGeneration: number;
	pendingReloadConnectionGeneration?: number;
	pendingReloadIframe?: HTMLIFrameElement;
	pendingReloadIframeReplaced?: boolean;
	bootstrapId?: string;
	bootstrapAttempt?: number;
	retiredBootstrapIds?: Set<string>;
	/** Covers the handshake, the question that can follow, and the removal. */
	pendingUnload?: Promise<boolean>;
	/**
	 * The strongest disposition requested since the workbench was asked to shut
	 * down. Only meaningful while `pendingUnload` or `timedOutLegacyUnload` is set.
	 */
	pendingUnloadDisposition?: HostedUnloadDisposition;
	/**
	 * The connected single-phase workbench that was asked to shut down and has
	 * not answered in time. It can still do so, also after the user cancelled.
	 */
	timedOutLegacyUnload?: IHucodeOmniWebWorkbenchClient;
	/** Set when an unload removed the instance, not a reopen after a crash. */
	removedByUnload?: boolean;
	/**
	 * A reload that has neither replaced the iframe nor given up. It never
	 * rejects, and an unload waits for it, so that it does not take a workbench
	 * that is only `loading` for one without unsaved edits.
	 */
	pendingReload?: Promise<void>;
	/** Open while the user is asked whether to close or reload anyway. */
	question?: IHostedQuestion;
	loadWatchdog?: IHostedLoadWatchdog;
	/** Automatic iframe replacements made for the current load. */
	loadWatchdogReplacements: number;
}

interface IProjectFolder {
	readonly projectId: string;
	/** The path as the catalog spells it. */
	readonly path: string;
}

interface IProjectCatalogSnapshot {
	readonly generation: number;
	readonly liveProjectIds: ReadonlySet<string> | undefined;
	readonly projectFoldersByPath: ReadonlyMap<string, IProjectFolder>;
}

/** Persisted serve-web catalog and hosted-workbench restore snapshot. */
export interface IWebHucodeShellPersistedState {
	readonly retainedWorkbenches: readonly IHucodeRetainedWorkbench[];
	readonly workbenchOverlays?: readonly {
		readonly workbenchId: string;
		readonly desiredState: 'loaded' | 'unloaded';
		readonly lastActiveAt?: number;
	}[];
	readonly pendingWorkbenchAdoptions?: readonly {
		readonly worktreePath: string;
		readonly desiredState: 'loaded' | 'unloaded';
		readonly lastActiveAt?: number;
		readonly observedWorkbenchId?: string;
	}[];
	readonly residentWorkspaces: readonly {
		readonly projectId?: string;
		readonly worktreePath: string;
		readonly lastActiveAt?: number;
	}[];
	readonly activeWorktreePath?: string;
	/**
	 * Every spelling under which this tab has hosted a folder, and may have left
	 * unsaved edits. The spellings of one folder are in order, the most recent
	 * one first. Absent where letter case tells folders apart.
	 */
	readonly hostedPaths?: readonly string[];
}

/** Persistence seam for serve-web Omni catalog and restore state. */
export interface IWebHucodeShellPersistenceAdapter {
	load(): IWebHucodeShellPersistedState | undefined;
	save(state: IWebHucodeShellPersistedState): void;
}

/** File-system seam used to reject missing folders before iframe creation. */
export interface IWebHucodeShellFolderAccess {
	exists(worktreePath: string): Promise<boolean>;
}

/** Looks up which of the given folder paths have backed-up unsaved edits. */
export type FindFoldersWithBackups = (
	folderPaths: readonly string[]
) => Promise<IWebFolderBackups>;

/** The paths under which a folder may have unsaved edits. */
interface IKnownSpellings {
	/** Without duplicates, in the order in which an open considers them. */
	readonly spellings: readonly string[];
	readonly storedPath: string;
}

/** Resolves a server path through the active remote file-system provider. */
export function getWebHucodeShellFolderResource(
	worktreePath: string,
	remoteAuthority: string | undefined
): URI {
	return remoteAuthority
		? URI.from({
			scheme: Schemas.vscodeRemote,
			authority: remoteAuthority,
			path: toServerFolderUriPath(worktreePath),
		})
		: URI.file(worktreePath);
}

/** Creates the production folder preflight adapter around file-service stat. */
export function createWebHucodeShellFolderAccess(
	remoteAuthority: string | undefined,
	stat: (resource: URI) => Promise<{ readonly isDirectory: boolean }>
): IWebHucodeShellFolderAccess {
	return {
		async exists(worktreePath: string): Promise<boolean> {
			try {
				const resource = getWebHucodeShellFolderResource(
					worktreePath,
					remoteAuthority
				);
				return (await stat(resource)).isDirectory;
			} catch (error) {
				if (toFileOperationResult(error) ===
					FileOperationResult.FILE_NOT_FOUND) {
					return false;
				}
				throw error;
			}
		},
	};
}

/** Drops malformed serve-web persistence entries before restore scheduling. */
export function sanitizeWebHucodeShellPersistedState(
	value: unknown
): IWebHucodeShellPersistedState | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const candidate = value as Partial<IWebHucodeShellPersistedState>;
	if ((!Array.isArray(candidate.retainedWorkbenches) &&
		!Array.isArray(candidate.workbenchOverlays)) ||
		!Array.isArray(candidate.residentWorkspaces)
	) {
		return undefined;
	}
	return {
		retainedWorkbenches: Array.isArray(candidate.retainedWorkbenches)
			? candidate.retainedWorkbenches
			: [],
		workbenchOverlays: Array.isArray(candidate.workbenchOverlays)
			? candidate.workbenchOverlays.filter(overlay =>
				!!overlay && typeof overlay === 'object' &&
				typeof overlay.workbenchId === 'string' &&
				(overlay.desiredState === 'loaded' ||
					overlay.desiredState === 'unloaded') &&
				(overlay.lastActiveAt === undefined ||
					Number.isFinite(overlay.lastActiveAt))
			)
			: undefined,
		...(Array.isArray(candidate.pendingWorkbenchAdoptions)
			? {
				pendingWorkbenchAdoptions:
					candidate.pendingWorkbenchAdoptions.filter(entry =>
						!!entry && typeof entry === 'object' &&
						typeof entry.worktreePath === 'string' &&
						entry.worktreePath.length > 0 &&
						(entry.desiredState === 'loaded' ||
							entry.desiredState === 'unloaded') &&
						(entry.lastActiveAt === undefined ||
							Number.isFinite(entry.lastActiveAt)) &&
						(entry.observedWorkbenchId === undefined ||
							typeof entry.observedWorkbenchId === 'string')
					),
			}
			: {}),
		residentWorkspaces: candidate.residentWorkspaces.filter(entry =>
			!!entry && typeof entry === 'object' &&
			typeof entry.worktreePath === 'string' &&
			entry.worktreePath.length > 0 &&
			(entry.projectId === undefined ||
				typeof entry.projectId === 'string') &&
			(entry.lastActiveAt === undefined ||
				Number.isFinite(entry.lastActiveAt))
		),
		activeWorktreePath: typeof candidate.activeWorktreePath === 'string'
			? candidate.activeWorktreePath
			: undefined,
		...(Array.isArray(candidate.hostedPaths)
			? {
				hostedPaths: candidate.hostedPaths.filter(path =>
					typeof path === 'string' && path.length > 0
				),
			}
			: {}),
	};
}

const emptyWebPersistence: IWebHucodeShellPersistenceAdapter = {
	load: () => undefined,
	save: () => { },
};

const assumeFoldersExist: IWebHucodeShellFolderAccess = {
	exists: async () => true,
};

const silentWebShellLog: IWebHucodeShellLogService = {
	info: () => { },
	warn: () => { },
};

const WEB_OMNI_WORKBENCHES_STORAGE_KEY =
	'hucode.omni.webRetainedWorkbenches';

export class SessionStorageWebHucodeShellPersistence
	implements IWebHucodeShellPersistenceAdapter {
	private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | undefined;

	constructor(
		storage?: Pick<Storage, 'getItem' | 'setItem'>,
		getDefaultStorage: () => Pick<Storage, 'getItem' | 'setItem'> =
			() => mainWindow.sessionStorage
	) {
		try {
			this.storage = storage ?? getDefaultStorage();
		} catch {
			// Browser policy may reject sessionStorage access itself.
			this.storage = undefined;
		}
	}

	load(): IWebHucodeShellPersistedState | undefined {
		try {
			const raw = this.storage?.getItem(WEB_OMNI_WORKBENCHES_STORAGE_KEY);
			if (!raw) {
				return undefined;
			}
			return sanitizeWebHucodeShellPersistedState(JSON.parse(raw));
		} catch {
			return undefined;
		}
	}

	save(state: IWebHucodeShellPersistedState): void {
		try {
			this.storage?.setItem(
				WEB_OMNI_WORKBENCHES_STORAGE_KEY,
				JSON.stringify({
					version: 2,
					workbenchOverlays: state.retainedWorkbenches.map(workbench => ({
						workbenchId: workbench.id,
						desiredState: workbench.desiredState,
						...(workbench.lastActiveAt === undefined
							? {}
							: { lastActiveAt: workbench.lastActiveAt }),
					})),
					...(state.pendingWorkbenchAdoptions?.length
						? {
							pendingWorkbenchAdoptions:
								state.pendingWorkbenchAdoptions,
						}
						: {}),
					residentWorkspaces: state.residentWorkspaces,
					...(state.activeWorktreePath === undefined
						? {}
						: { activeWorktreePath: state.activeWorktreePath }),
					...(state.hostedPaths?.length
						? { hostedPaths: state.hostedPaths }
						: {}),
				})
			);
		} catch {
			// A blocked or exhausted session store disables restoration only.
		}
	}
}

type WebHucodeShellTimer = ReturnType<typeof setTimeout>;
/**
 * Outcome of one phase of the hosted unload handshake.
 *
 * The two phases fail in opposite directions, so an unknown outcome means
 * something different in each. Before the commit there is a live workbench to
 * protect, so after `prepare-failed` and `prepare-timeout` only the user can
 * decide to go on. After the commit has been sent there is not: it is
 * irreversible and preparation already found no objection, so `commit-failed`
 * and `commit-timeout` remove the workbench rather than leave the page wrapping
 * one that has gone. Only `refused` is an answer rather than a silence, and it
 * leads to a question like a veto.
 */
type HostedUnloadResult =
	| 'ready'
	| 'vetoed'
	| 'prepare-failed'
	| 'prepare-timeout'
	| 'refused'
	| 'commit-failed'
	| 'commit-timeout';

/**
 * What a caller wants to become of a workbench once its unload succeeds.
 *
 * Concurrent requests share one handshake, so they also share one outcome:
 * the strongest disposition any of them asked for is applied once, centrally,
 * when the handshake completes. Without that, a workbench somebody closed
 * comes back as a dormant record because somebody else asked to suspend it at
 * the same moment, and which of the two wins depends on arrival order.
 */
type HostedUnloadDisposition = 'shutdown' | 'suspend' | 'unload' | 'dismiss';

const HOSTED_UNLOAD_DISPOSITION_RANK:
	Record<HostedUnloadDisposition, number> = {
	// Page teardown must not rewrite the restore set at all, so it is the
	// weakest; anything a user asked for outranks it.
	shutdown: 0,
	suspend: 1,
	unload: 2,
	dismiss: 3,
};

/** Picks the disposition a shared unload has to honour. */
function strongestUnloadDisposition(
	a: HostedUnloadDisposition,
	b: HostedUnloadDisposition
): HostedUnloadDisposition {
	return HOSTED_UNLOAD_DISPOSITION_RANK[a] >= HOSTED_UNLOAD_DISPOSITION_RANK[b]
		? a
		: b;
}

/** What the shell needs the agreement of a hosted workbench for. */
export type HostedOperation = 'reload' | 'close';

/** Why a hosted workbench is not reloaded or closed without asking the user. */
export type HostedObjection = 'vetoed' | 'unresponsive';

/**
 * Asks the user whether to go on with an operation that may lose the unsaved
 * edits of a workbench. Cancelling the token withdraws the question.
 */
export type ConfirmHostedOperation = (
	operation: HostedOperation,
	worktreePath: string,
	objection: HostedObjection,
	token: CancellationToken
) => Promise<boolean>;

/** Most workbenches need less, so only a slow answer shows progress. */
const ANSWER_PROGRESS_DELAY_MS = 1000;

/** Shows that an operation waits for a workbench, until `answered` resolves. */
export type ShowHostedOperationProgress = (
	operation: HostedOperation,
	worktreePath: string,
	answered: Promise<void>
) => void;

type IWebHucodeShellCommandService = Pick<ICommandService, 'executeCommand'>;
type IWebHucodeShellLogService = Pick<ILogService, 'info' | 'warn'>;
type IWebHucodeShellHostSurfaceService = Pick<
	IHucodeWebOmniHostSurfaceService,
	'onDidChangeSurface' | 'getSurface'
>;

const REQUEST_TIMEOUT = Symbol('hucodeOmniWebRequestTimeout');
const COMMAND_DELIVERY_UNKNOWN =
	Symbol('hucodeOmniWebCommandDeliveryUnknown');

/**
 * Server routing configuration the web shell needs to build workbench URLs.
 */
export interface IWebHucodeShellOptions {
	readonly workbenchRoute: string;
	readonly hostedWorkbenchRoute: string;
	readonly serverPathCaseSensitive: boolean;
	readonly remoteAuthority?: string;
}

/** Project authority used by hosted navigation after URI validation. */
export interface IWebHucodeHostedNavigationProjectManager {
	readonly onDidChangeCatalog?: Event<ProjectCatalogSnapshot>;
	getProjects(): Promise<readonly ProjectRecord[]>;
	getCatalog?(): Promise<ProjectCatalogSnapshot>;
	ensureWorkbench?(uri: URI): ReturnType<IProjectManagerService['ensureWorkbench']>;
	importWorkbenches?(
		entries: Parameters<IProjectManagerService['importWorkbenches']>[0]
	): ReturnType<IProjectManagerService['importWorkbenches']>;
	renameWorkbench?(id: string, label: string): Promise<void>;
	resetWorkbenchLabel?(id: string): Promise<void>;
	moveWorkbench?(id: string, beforeWorkbenchId?: string): Promise<void>;
	removeWorkbench?(id: string): Promise<void>;
	setLastActiveWorktree(
		projectId: string,
		worktreePath: string
	): Promise<void>;
}

/**
 * Browser and DOM seams used by the web shell, injectable so the controller
 * can be unit-tested without a live window.
 */
export interface IWebHucodeShellBrowserAdapter {
	readonly windowId: number;
	readonly origin: string;
	createIframe(): HTMLIFrameElement;
	addMessageListener(listener: (event: MessageEvent) => void): IDisposable;
	setTimeout(callback: () => void, timeout: number): WebHucodeShellTimer;
	clearTimeout(handle: WebHucodeShellTimer): void;
	open(url: string): void;
	focusIframe(iframe: HTMLIFrameElement): void;
	focusIframeContent(iframe: HTMLIFrameElement): void;
	/**
	 * Remembers which element has focus inside `iframe`, because the browser
	 * forgets it once the shell document takes focus. The result focuses that
	 * element again.
	 */
	captureIframeFocus(iframe: HTMLIFrameElement): () => void;
	/** Whether `iframe` currently owns focus in the shell document. */
	isIframeFocused(iframe: HTMLIFrameElement): boolean;
	/** Whether the page has focus, in the shell document or in an iframe. */
	hasPageFocus(): boolean;
	/**
	 * Reports moments at which {@link hasPageFocus} may have changed. Not every
	 * change has a DOM event, so this also fires at a regular interval.
	 */
	addPageFocusListener(listener: () => void): IDisposable;
	createMessageChannel(): MessageChannel;
	postPortMessage(
		iframe: HTMLIFrameElement,
		message: object,
		port: MessagePort
	): void;
	showVersionMismatch(): void;
}

const PAGE_FOCUS_CHECK_INTERVAL = 500;

function defaultWebHucodeShellBrowserAdapter():
	IWebHucodeShellBrowserAdapter {
	return {
		windowId: getWindowId(mainWindow),
		origin: mainWindow.location.origin,
		createIframe: () => document.createElement('iframe'),
		addMessageListener: listener => {
			mainWindow.addEventListener('message', listener);
			return toDisposable(() => {
				mainWindow.removeEventListener('message', listener);
			});
		},
		setTimeout: (callback, timeout) => setTimeout(callback, timeout),
		clearTimeout: handle => clearTimeout(handle),
		open: url => {
			mainWindow.open(url);
		},
		focusIframe: iframe => iframe.focus(),
		focusIframeContent: iframe => iframe.contentWindow?.focus(),
		captureIframeFocus: iframe => {
			const element = iframe.contentDocument?.activeElement;
			return () => {
				if (element && isHTMLElement(element)) {
					element.focus();
				}
			};
		},
		isIframeFocused: iframe => iframe.ownerDocument.activeElement === iframe,
		hasPageFocus: () => mainWindow.document.hasFocus(),
		addPageFocusListener: listener => combinedDisposable(
			addDisposableListener(mainWindow, 'focus', listener),
			addDisposableListener(mainWindow, 'blur', listener),
			addDisposableListener(
				mainWindow.document,
				'visibilitychange',
				listener
			),
			// While a webview nested in a workbench holds the keyboard, neither
			// the shell nor the workbench hears of the page losing focus.
			disposableWindowInterval(
				mainWindow,
				() => { listener(); },
				PAGE_FOCUS_CHECK_INTERVAL
			)
		),
		createMessageChannel: () => new MessageChannel(),
		postPortMessage: (iframe, message, port) => {
			iframe.contentWindow?.postMessage(
				message,
				mainWindow.location.origin,
				[port]
			);
		},
		showVersionMismatch: () => showHucodeWebVersionMismatchBlocker(),
	};
}

/**
 * Waits for one step of an open. A failure of an open that no longer applies is
 * no error, and resolves to undefined instead.
 */
async function settleOpenStep<T>(
	step: Promise<T>,
	canApply: () => boolean
): Promise<T | undefined> {
	try {
		return await step;
	} catch (error) {
		if (canApply()) {
			throw error;
		}
		return undefined;
	}
}

/**
 * Browser implementation of the Hucode Omni shell service.
 *
 * Hosted iframes bootstrap over window messages (`Ready`/`Focus`) and are
 * then driven over a per-instance MessagePort IPC connection: the shell
 * exposes itself as the shell channel and calls back into the hosted
 * workbench through the workbench channel.
 */
export class WebHucodeShellController extends Disposable
	implements IHucodeShellService {

	declare readonly _serviceBrand: undefined;
	readonly supportsWorkspaceScreenshotOverlay = false;
	private static readonly READY_TIMEOUT_MS = 30000;
	// Healthy hosted loads have measured well under half this deadline, and it
	// matches the ready wait after which queued work gives up on a workbench.
	private static readonly HOSTED_LOAD_WATCHDOG_TIMEOUT_MS = 30000;
	private static readonly HOSTED_LOAD_WATCHDOG_MAX_REPLACEMENTS = 2;
	private static readonly COMMAND_TIMEOUT_MS = 5000;
	// Neither phase can block on the user: the web lifecycle service treats a
	// pending veto answer as a veto and never awaits one. What both phases do
	// await is a storage flush against IndexedDB and the backup of pending
	// edits. The workbench refuses when that is not done by the deadline it is
	// sent, which leaves a margin for its answer to arrive in. `onWillShutdown` joiners are invoked
	// without being awaited, so no budget here has ever protected them.
	// Neither budget can be tight: a timeout does not cancel the phase it gave
	// up on, and a preparation that lands late has already run shutdown
	// listeners that do not all reset themselves.
	private static readonly PREPARE_UNLOAD_TIMEOUT_MS = 5000;
	private static readonly COMMIT_UNLOAD_TIMEOUT_MS = 5000;
	private static readonly UNLOAD_ANSWER_MARGIN_MS = 1000;

	private readonly windowId: number;
	private readonly workbenchRoute: string;
	private readonly hostedWorkbenchRoute: string;
	private readonly serverPathCaseSensitive: boolean;
	private readonly remoteAuthority: string | undefined;
	private readonly hostedWorkspaces: HostedWorkspaceStateModel<
		IHostedIframeInstance
	>;
	private readonly retainedWorkbenches: RetainedWorkbenchCatalog;
	private readonly closedWorkbenchRows = new ClosedWorkbenchRows(
		path => this.toPathKey(path)
	);
	private restorePolicy: HucodeHostedWorkbenchRestorePolicy;
	private readonly initialization: Promise<void>;
	private pendingGlobalRestore: IWebHucodeShellPersistedState | undefined;
	private globalRestoreAttempt: Promise<void> | undefined;
	private initialGlobalCatalogLoading = false;
	private deferredInitialCatalog: ProjectCatalogSnapshot | undefined;
	private deferredRecoveryCatalog: ProjectCatalogSnapshot | undefined;
	private pendingSessionOverlays: IWebHucodeShellPersistedState[
		'workbenchOverlays'
	];
	private globalWorkbenchIds = new Set<string>();
	private globalCatalogHydrated = false;
	private readonly pendingWorkbenchAdoptions = new Map<string, {
		worktreePath: string;
		desiredState: 'loaded' | 'unloaded';
		lastActiveAt?: number;
		observedWorkbenchId?: string;
		attempt: number;
		running?: boolean;
		timer?: WebHucodeShellTimer;
	}>();
	private initializationCancelled = false;
	private shuttingDown = false;
	private shutdownPromise: Promise<void> | undefined;
	private stateEmissionDeferrals = 0;
	private stateEmissionPending = false;
	private activationIntentGeneration = 0;
	private lifecycleGeneration = 0;
	private projectCatalogSnapshot: IProjectCatalogSnapshot | undefined;
	/**
	 * Every spelling under which this tab has hosted a folder, the most recent
	 * one first. A spelling stays when it has no backup, because its workbench
	 * may still write one. Stays empty on a server where the letter case of a
	 * path matters.
	 */
	private readonly hostedPathsByKey = new Map<string, readonly string[]>();
	private versionMismatchBlocked = false;
	private readonly buildIdentity = getServerProductSegment(product);

	private readonly pendingConnectionDisposals = new Set<DisposableStore>();

	private readonly _onDidChangeWindowState =
		this._register(new Emitter<IHucodeShellWindowStateChange>());
	readonly onDidChangeWindowState = this._onDidChangeWindowState.event;
	private readonly _onDidChangePageFocus =
		this._register(new Emitter<void>());
	private pageFocused: boolean;

	constructor(
		options: IWebHucodeShellOptions,
		private readonly commandService: IWebHucodeShellCommandService,
		private readonly hostSurfaceService: IWebHucodeShellHostSurfaceService,
		private readonly browser: IWebHucodeShellBrowserAdapter =
			defaultWebHucodeShellBrowserAdapter(),
		private readonly persistence: IWebHucodeShellPersistenceAdapter =
			emptyWebPersistence,
		restorePolicy: HucodeHostedWorkbenchRestorePolicy = 'active',
		private readonly folderAccess: IWebHucodeShellFolderAccess =
			assumeFoldersExist,
		private readonly logService: IWebHucodeShellLogService =
			silentWebShellLog,
		private readonly navigationProjectManager?:
			IWebHucodeHostedNavigationProjectManager,
		private readonly confirmOperation: ConfirmHostedOperation =
			async () => false,
		private readonly showOperationProgress: ShowHostedOperationProgress =
			() => { },
		private readonly findFoldersWithBackups: FindFoldersWithBackups =
			async () => ({ found: new Set(), unreadable: new Map() }),
	) {
		super();

		this.windowId = browser.windowId;
		this.workbenchRoute = options.workbenchRoute;
		this.hostedWorkbenchRoute = options.hostedWorkbenchRoute;
		this.serverPathCaseSensitive = options.serverPathCaseSensitive;
		this.remoteAuthority = options.remoteAuthority;
		this.hostedWorkspaces = new HostedWorkspaceStateModel(
			path => this.toPathKey(path)
		);
		this.restorePolicy = restorePolicy;
		const persisted = sanitizeWebHucodeShellPersistedState(
			this.persistence.load()
		);
		this.pendingSessionOverlays = persisted?.workbenchOverlays;
		this.retainedWorkbenches = new RetainedWorkbenchCatalog(
			this.navigationProjectManager?.getCatalog &&
				this.navigationProjectManager.importWorkbenches
				? undefined
				: persisted?.retainedWorkbenches,
			uri => this.toPathKey(getProjectFolderPath(uri)),
			generateUuid
		);
		for (const pending of persisted?.pendingWorkbenchAdoptions ?? []) {
			this.pendingWorkbenchAdoptions.set(
				this.toPathKey(pending.worktreePath),
				{ ...pending, attempt: 0 }
			);
			this.retainedWorkbenches.retain(
				URI.file(pending.worktreePath),
				pending.desiredState,
				pending.lastActiveAt
			);
		}
		// Older state has no `hostedPaths`, but names folders in other fields. The
		// last path of a folder here counts as the most recent one.
		for (const path of [
			...deserializeRetainedWorkbenches(persisted?.retainedWorkbenches)
				.map(record => getProjectFolderPath(URI.revive(record.folderUri))),
			...(persisted?.pendingWorkbenchAdoptions ?? [])
				.map(pending => pending.worktreePath),
			...(persisted?.residentWorkspaces ?? [])
				.map(resident => resident.worktreePath),
			...(persisted?.activeWorktreePath
				? [persisted.activeWorktreePath]
				: []),
			...(persisted?.hostedPaths ?? []).toReversed(),
		]) {
			this.rememberHostedPath(path);
		}
		if (this.navigationProjectManager?.onDidChangeCatalog) {
			this._register(this.navigationProjectManager.onDidChangeCatalog(
				catalog => this.handleGlobalCatalog(catalog)
			));
		}
		this.initialization = this.initializePersistedWorkbenches(persisted);
		void this.initialization.then(() => this.retryPendingWorkbenchAdoptions());
		this._register(this.hostSurfaceService.onDidChangeSurface(surface => {
			if (surface) {
				this.attachIframes(surface);
			}
		}));
		this._register(this.browser.addMessageListener(this.onMessage));
		this.pageFocused = this.browser.hasPageFocus();
		this._register(this.browser.addPageFocusListener(
			() => this.updatePageFocus()
		));
		this._register(toDisposable(() => {
			for (const instance of this.instancesById.values()) {
				this.disposeConnection(instance);
			}
		}));
	}

	private updatePageFocus(): void {
		const focused = this.browser.hasPageFocus();
		if (this.pageFocused !== focused) {
			this.pageFocused = focused;
			this._onDidChangePageFocus.fire();
		}
	}

	async getWindowState(
		windowId: number
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		return windowId === this.windowId ? this.getState() : emptyState();
	}

	async findHostedWorkspaceByPath(
		worktreePath: string
	): Promise<IHucodeHostedWorkspaceOwner | undefined> {
		await this.initialization;
		const candidate = this.getInstanceByPath(worktreePath);
		const instance = candidate && isHostedWorkspaceRestorable(candidate)
			? candidate
			: undefined;
		return instance
			? {
				windowId: this.windowId,
				instanceId: instance.instanceId,
				projectId: instance.projectId,
				worktreePath: instance.worktreePath,
			}
			: undefined;
	}

	async focusHostedWorkspaceByPath(
		worktreePath: string,
		projectId?: string
	): Promise<boolean> {
		await this.initialization;
		const isRowOpen = this.closedWorkbenchRows.track(worktreePath);
		let instance = this.getInstanceByPath(worktreePath);
		if (!instance || !isHostedWorkspaceRestorable(instance)) {
			return false;
		}

		let effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			projectId ?? instance.projectId
		);
		if (instance.state === 'dormant') {
			await this.doOpenWorkspace(
				this.windowId,
				worktreePath,
				effectiveProjectId,
				false,
				undefined,
				undefined,
				undefined,
				isRowOpen
			);
			if (!isRowOpen()) {
				// Callers open the folder when this returns false.
				return true;
			}
			instance = this.getAvailableInstanceByPath(worktreePath);
			if (!instance) {
				return false;
			}
		}
		effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			projectId ?? instance.projectId
		);
		let retained = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		if (effectiveProjectId && retained) {
			this.retainedWorkbenches.dismiss(retained.id);
			retained = undefined;
		} else if (!effectiveProjectId && !retained) {
			retained = this.retainedWorkbenches.retain(
				URI.file(worktreePath),
				'loaded'
			);
		}
		instance.projectId = effectiveProjectId;
		instance.retainedWorkbenchId = retained?.id;
		this.activateInstance(instance);
		this.focusIframe(instance);
		return true;
	}

	async focusNormalWindowByPath(_worktreePath: string): Promise<boolean> {
		return false;
	}

	async openWorkspace(
		windowId: number,
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		return this.openWorkspaceOrThrow(
			windowId,
			worktreePath,
			projectId,
			false
		);
	}

	async openAndFocusWorkspace(
		windowId: number,
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		return this.openWorkspaceOrThrow(
			windowId,
			worktreePath,
			projectId,
			true
		);
	}

	private async openWorkspaceOrThrow(
		windowId: number,
		worktreePath: string,
		projectId: string | undefined,
		focus: boolean,
		canApply?: () => boolean
	): Promise<IHucodeHostedWorkspaceState> {
		if (!await this.doOpenWorkspace(
			windowId,
			worktreePath,
			projectId,
			focus,
			undefined,
			undefined,
			undefined,
			canApply
		)) {
			throw createHucodeWorkspaceUnavailableError(worktreePath);
		}
		return this.getState();
	}

	private async navigateToFolderFromHosted(
		instance: IHostedIframeInstance,
		binding: IHucodeHostedShellBinding,
		request: IHucodeHostedNavigationRequest,
		authorization: IHucodeHostedShellContinuationAuthorization
	): Promise<HucodeHostedShellOperationOutcome> {
		await this.initialization;
		if (!this.isBoundInstanceActiveVisible(instance, binding)) {
			return HucodeHostedShellOperationOutcome.Rejected;
		}

		const resource = URI.revive(request.folderUri);
		if (
			resource.scheme !== Schemas.file &&
			(
				resource.scheme !== Schemas.vscodeRemote ||
				!this.optionsRemoteAuthorityMatches(resource)
			)
		) {
			return HucodeHostedShellOperationOutcome.Unsupported;
		}

		const activationIntent = ++this.activationIntentGeneration;
		const isRowOpen = this.closedWorkbenchRows.track(getProjectFolderPath(resource));
		let worktreePath = getProjectFolderPath(resource);
		let projectId: string | undefined;
		if (this.navigationProjectManager) {
			let projects: Awaited<ReturnType<
				IWebHucodeHostedNavigationProjectManager['getProjects']
			>> = [];
			try {
				projects = await this.navigationProjectManager.getProjects();
			} catch {
				// An unavailable project catalog leaves the path eligible as an
				// arbitrary retained workbench.
			}
			if (!await authorization.isCurrentAndActiveVisible() ||
				!isRowOpen() ||
				activationIntent !== this.activationIntentGeneration) {
				return HucodeHostedShellOperationOutcome.Superseded;
			}
			const pathKey = this.toPathKey(worktreePath);
			for (const project of projects) {
				const worktree = project.worktrees.find(candidate =>
					this.toPathKey(candidate.path) === pathKey);
				if (worktree) {
					projectId = project.id;
					worktreePath = worktree.path;
					break;
				}
			}
		}

		if (!await authorization.isCurrentAndActiveVisible() ||
			!isRowOpen() ||
			activationIntent !== this.activationIntentGeneration) {
			return HucodeHostedShellOperationOutcome.Superseded;
		}
		if (!projectId && this.navigationProjectManager?.ensureWorkbench &&
			this.navigationProjectManager.getCatalog) {
			if (this.pendingGlobalRestore) {
				return HucodeHostedShellOperationOutcome.Rejected;
			}
			try {
				const ensured = await this.navigationProjectManager.ensureWorkbench(
					URI.file(worktreePath)
				);
				if (ensured.kind === 'projectWorktree') {
					projectId = ensured.projectId;
					worktreePath = ensured.worktree.path;
				} else {
					const catalog = await this.navigationProjectManager.getCatalog();
					if (isRowOpen()) {
						this.applyGlobalCatalog(catalog);
					}
				}
			} catch {
				return isRowOpen()
					? HucodeHostedShellOperationOutcome.Rejected
					: HucodeHostedShellOperationOutcome.Superseded;
			}
		}
		if (!await authorization.isCurrentAndActiveVisible() ||
			!isRowOpen() ||
			activationIntent !== this.activationIntentGeneration) {
			return HucodeHostedShellOperationOutcome.Superseded;
		}
		const folderExists = this.getAvailableInstanceByPath(worktreePath)
			? undefined
			: await settleOpenStep(
				this.folderAccess.exists(worktreePath),
				isRowOpen
			);
		if (!await authorization.isCurrentAndActiveVisible() ||
			!isRowOpen() ||
			activationIntent !== this.activationIntentGeneration) {
			return HucodeHostedShellOperationOutcome.Superseded;
		}
		const canApply = () => isRowOpen() &&
			activationIntent === this.activationIntentGeneration &&
			this.isBoundInstanceActiveVisible(instance, binding);
		let activationAuthorized = false;
		const canActivate = () => {
			activationAuthorized = canApply();
			return activationAuthorized;
		};
		await this.doOpenWorkspace(
			this.windowId,
			worktreePath,
			projectId,
			true,
			activationIntent,
			canActivate,
			folderExists,
			canApply
		);
		const outcome = activationAuthorized &&
			activationIntent === this.activationIntentGeneration
			? HucodeHostedShellOperationOutcome.Accepted
			: HucodeHostedShellOperationOutcome.Superseded;
		if (outcome === HucodeHostedShellOperationOutcome.Accepted &&
			projectId && this.navigationProjectManager) {
			try {
				await this.navigationProjectManager.setLastActiveWorktree(
					projectId,
					worktreePath
				);
			} catch {
				// MRU persistence is best-effort; ownership remains the
				// authoritative catalog match above.
			}
		}
		return outcome;
	}

	private optionsRemoteAuthorityMatches(resource: URI): boolean {
		return !!this.remoteAuthority &&
			resource.authority === this.remoteAuthority;
	}

	/**
	 * Opens a workspace and optionally transfers browser focus while this
	 * request remains the latest activation intent. Returns false when it cannot
	 * open because the folder is missing, and true otherwise, including for a
	 * request that no longer applies.
	 */
	private async doOpenWorkspace(
		windowId: number,
		worktreePath: string,
		projectId: string | undefined,
		focus: boolean,
		activationIntent = ++this.activationIntentGeneration,
		canActivate: () => boolean = () => true,
		knownFolderExists: boolean | undefined = undefined,
		canApply: () => boolean = () => true
	): Promise<boolean> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return true;
		}
		// Closes wait for the initialization as well, so tracking after it keeps
		// a close and an open in the order in which they were requested.
		const isRowOpen = this.closedWorkbenchRows.track(worktreePath);
		const requestCanApply = canApply;
		canApply = () => isRowOpen() && requestCanApply();
		if (!canApply()) {
			return true;
		}
		if (!this.getInstanceByPath(worktreePath) &&
			!this.retainedWorkbenches.getByUri(URI.file(worktreePath)) &&
			!this.resolveProjectIdAgainstCatalog(worktreePath, projectId) &&
			this.navigationProjectManager?.ensureWorkbench &&
			this.navigationProjectManager.getCatalog) {
			this.assertWorkbenchMigrationComplete();
			const ensured = await settleOpenStep(
				this.navigationProjectManager.ensureWorkbench(
					URI.file(worktreePath)
				),
				canApply
			);
			if (!ensured || !canApply()) {
				return true;
			}
			if (ensured.kind === 'projectWorktree') {
				worktreePath = ensured.worktree.path;
				projectId = ensured.projectId;
			} else {
				worktreePath = getProjectFolderPath(ensured.workbench.folderUri);
			}
			const catalog = await settleOpenStep(
				this.navigationProjectManager.getCatalog(),
				canApply
			);
			if (!catalog || !canApply()) {
				return true;
			}
			this.applyGlobalCatalog(catalog);
		}
		const existing = this.getInstanceByPath(worktreePath);
		const projectCatalogGeneration =
			this.projectCatalogSnapshot?.generation;
		let effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			projectId ?? existing?.projectId
		);
		const wasProjectBacked = effectiveProjectId !== undefined;
		let retained = this.retainedWorkbenches.getByUri(
			URI.file(worktreePath)
		);
		if (effectiveProjectId && retained) {
			this.retainedWorkbenches.dismiss(retained.id);
			retained = undefined;
		} else if (!effectiveProjectId) {
			this.assertWorkbenchMigrationComplete();
			retained = this.retainedWorkbenches.retain(
				URI.file(worktreePath),
				'loaded'
			);
		}

		const retainedWorkbenchId = retained?.id;
		if (existing && isHostedWorkspaceAvailable(existing)) {
			existing.projectId = effectiveProjectId;
			existing.retainedWorkbenchId = retained?.id;
			if (retained?.folderStatus === 'missing') {
				this.retainedWorkbenches.update(retained.id, {
					folderStatus: undefined,
				});
			}
			if (
				activationIntent === this.activationIntentGeneration &&
				canActivate()
			) {
				this.activateInstance(existing);
				if (focus) {
					this.focusIframe(existing);
				}
			}
			return true;
		}

		const folderExists = knownFolderExists ?? await settleOpenStep(
			this.folderAccess.exists(worktreePath),
			canApply
		);
		const hostedPaths = folderExists
			? this.resolveHostedPaths([worktreePath])
			: undefined;
		const hostedPath = hostedPaths ? (await hostedPaths)[0] : worktreePath;
		if (!canApply()) {
			this.focusActiveInstanceIfCurrent(
				activationIntent,
				focus,
				canActivate
			);
			return true;
		}
		retained = this.retainedWorkbenches.getByUri(URI.file(worktreePath));
		const currentInstance = this.getInstanceByPath(worktreePath);
		effectiveProjectId = this.resolveProjectIdAgainstCatalog(
			worktreePath,
			projectId ?? currentInstance?.projectId
		);
		const invalidatedByNewCatalog =
			wasProjectBacked &&
			effectiveProjectId === undefined &&
			this.projectCatalogSnapshot?.generation !== projectCatalogGeneration;
		if (effectiveProjectId && retained) {
			this.retainedWorkbenches.dismiss(retained.id);
			retained = undefined;
		} else if (invalidatedByNewCatalog && !retained) {
			retained = this.retainedWorkbenches.retain(
				URI.file(worktreePath),
				'loaded'
			);
		}
		if (currentInstance && isHostedWorkspaceAvailable(currentInstance)) {
			currentInstance.projectId = effectiveProjectId;
			currentInstance.retainedWorkbenchId = retained?.id;
			if (retained?.folderStatus === 'missing') {
				this.retainedWorkbenches.update(retained.id, {
					folderStatus: undefined,
				});
			}
			if (activationIntent === this.activationIntentGeneration &&
				canActivate()) {
				this.activateInstance(currentInstance);
				if (focus) {
					this.focusIframe(currentInstance);
				}
			}
			return true;
		}
		if (!effectiveProjectId && (
			!retained ||
			retained.id !== retainedWorkbenchId ||
			retained.desiredState !== 'loaded'
		) && !invalidatedByNewCatalog) {
			this.focusActiveInstanceIfCurrent(
				activationIntent,
				focus,
				canActivate
			);
			return true;
		}

		if (!folderExists) {
			await this.deferStateEmission(async () => {
				if (currentInstance) {
					this.removeInstance(currentInstance);
				}
				if (retained) {
					this.retainedWorkbenches.update(retained.id, {
						folderStatus: 'missing',
					});
				}
				this.emitState();
			});
			this.focusActiveInstanceIfCurrent(
				activationIntent,
				focus,
				canActivate
			);
			return false;
		}
		if (retained?.folderStatus === 'missing') {
			this.retainedWorkbenches.update(retained.id, {
				folderStatus: undefined,
			});
		}

		if (currentInstance) {
			if (currentInstance.state === 'dormant') {
				this.hostedWorkspaces.removeInstance(currentInstance);
			} else {
				this.removeInstance(currentInstance);
			}
		}

		const instance = this.createInstance(
			hostedPath,
			effectiveProjectId,
			retained?.id
		);
		this.hostedWorkspaces.addInstance(instance);
		this.attachIframe(instance);
		if (activationIntent === this.activationIntentGeneration &&
			canActivate()) {
			this.activateInstance(instance);
			if (focus) {
				this.focusIframe(instance);
			}
		} else {
			this.emitState();
		}
		return true;
	}

	/**
	 * Picks the spelling under which each folder is hosted, in the given order.
	 *
	 * The server may ignore letter case, but a workbench finds its unsaved
	 * edits by the exact path. The stored spelling is therefore used unless the
	 * edits are under the given path or under one that this tab has hosted.
	 * Returns undefined when there is nothing to decide, so that callers do not
	 * wait.
	 */
	private resolveHostedPaths(
		worktreePaths: readonly string[]
	): Promise<readonly string[]> | undefined {
		const folders = worktreePaths.map(path => this.getKnownSpellings(path));
		return folders.some(({ spellings }) => spellings.length > 1)
			? this.lookUpHostedPaths(worktreePaths, folders)
			: undefined;
	}

	private async lookUpHostedPaths(
		worktreePaths: readonly string[],
		folders: readonly IKnownSpellings[]
	): Promise<readonly string[]> {
		let backups: IWebFolderBackups;
		try {
			backups = await this.lookUpBackups(folders.flatMap(({ spellings }) =>
				spellings.length > 1 ? spellings : []));
		} catch (error) {
			this.logService.warn(
				`[hucode] Unsaved edits lookup failed; opening folders as ` +
				`requested: ${String(error)}`
			);
			return worktreePaths;
		}
		// The catalog can store another spelling since the lookup started.
		if (!equals(folders, worktreePaths.map(path =>
			this.getKnownSpellings(path)))) {
			return await this.resolveHostedPaths(worktreePaths) ?? worktreePaths;
		}
		const { found, unreadable } = backups;
		return folders.map(({ spellings, storedPath }, index) => {
			const path = spellings.find(candidate =>
				found.has(candidate) || unreadable.has(candidate));
			if (path === undefined) {
				return storedPath;
			}
			return found.has(path) ? path : worktreePaths[index];
		});
	}

	private getKnownSpellings(worktreePath: string): IKnownSpellings {
		if (this.serverPathCaseSensitive) {
			return { storedPath: worktreePath, spellings: [worktreePath] };
		}
		const storedPath = this.getStoredPath(worktreePath) ?? worktreePath;
		return {
			storedPath,
			spellings: distinct([
				worktreePath,
				...this.hostedPathsByKey.get(this.toPathKey(worktreePath)) ?? [],
				storedPath,
			]),
		};
	}

	private async lookUpBackups(
		folderPaths: readonly string[]
	): Promise<IWebFolderBackups> {
		const backups = await this.findFoldersWithBackups(distinct(folderPaths));
		if (backups.unreadable.size > 0) {
			this.logService.warn(
				`[hucode] Failed to look for unsaved edits: ` +
				Array.from(backups.unreadable, ([path, error]) =>
					`${path}: ${String(error)}`).join('; ')
			);
		}
		return backups;
	}

	async getWorkbenchesWithBackups(
		folderPaths: readonly string[]
	): Promise<readonly string[]> {
		const folders = folderPaths.map(path => this.getKnownSpellings(path));
		const { found } = await this.lookUpBackups(
			folders.flatMap(({ spellings }) => spellings)
		);
		return folderPaths.filter((_, index) =>
			folders[index].spellings.some(path => found.has(path)));
	}

	async getFolderPathToOpen(folderPath: string): Promise<string | undefined> {
		await this.initialization;
		// As in `doOpenWorkspace()`, after the wait that closes share.
		const isRowOpen = this.closedWorkbenchRows.track(folderPath);
		const getHostedPath = () =>
			this.getAvailableInstanceByPath(folderPath)?.worktreePath;
		const hostedPaths = getHostedPath() === undefined
			? await this.resolveHostedPaths([folderPath])
			: undefined;
		if (!isRowOpen()) {
			return undefined;
		}
		// A hosted workbench can still write a backup when it closes.
		return getHostedPath() ?? hostedPaths?.[0] ?? folderPath;
	}

	/** Returns the path under which Hucode has saved a folder, if it has. */
	private getStoredPath(worktreePath: string): string | undefined {
		const key = this.toPathKey(worktreePath);
		let storedPath = this.projectCatalogSnapshot
			?.projectFoldersByPath.get(key)?.path;
		if (storedPath === undefined) {
			const record = this.retainedWorkbenches.getByUri(
				URI.file(worktreePath)
			);
			storedPath = record &&
				getProjectFolderPath(URI.revive(record.folderUri));
		}
		// A URI can also change the separators of a Windows path. Instances are
		// found by key, so another spelling must never change it.
		return storedPath !== undefined && this.toPathKey(storedPath) === key
			? storedPath
			: undefined;
	}

	private rememberHostedPath(worktreePath: string): void {
		if (this.serverPathCaseSensitive) {
			return;
		}
		const key = this.toPathKey(worktreePath);
		this.hostedPathsByKey.set(key, distinct([
			worktreePath,
			...this.hostedPathsByKey.get(key) ?? [],
		]));
	}

	/**
	 * Restores browser focus to the available active instance when this request
	 * still owns the latest activation intent.
	 */
	private focusActiveInstanceIfCurrent(
		activationIntent: number,
		focus: boolean,
		canActivate: () => boolean = () => true
	): void {
		if (!focus || activationIntent !== this.activationIntentGeneration ||
			!canActivate()) {
			return;
		}
		const active = this.getAvailableActiveInstance();
		if (active) {
			this.focusIframe(active);
		}
	}

	async retainAndOpenWorkbench(
		windowId: number,
		folderUri: UriComponents
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		this.assertWorkbenchMigrationComplete();
		const folder = URI.revive(folderUri);
		const isRowOpen = this.closedWorkbenchRows.track(getProjectFolderPath(folder));
		if (this.navigationProjectManager?.ensureWorkbench &&
			this.navigationProjectManager.getCatalog) {
			const ensured = await settleOpenStep(
				this.navigationProjectManager.ensureWorkbench(folder),
				isRowOpen
			);
			if (!ensured || !isRowOpen()) {
				return this.getState();
			}
			if (ensured.kind === 'projectWorktree') {
				return this.openWorkspaceOrThrow(
					windowId,
					ensured.worktree.path,
					ensured.projectId,
					false,
					isRowOpen
				);
			}
			const catalog = await settleOpenStep(
				this.navigationProjectManager.getCatalog(),
				isRowOpen
			);
			if (!catalog || !isRowOpen()) {
				return this.getState();
			}
			this.applyGlobalCatalog(catalog);
		}
		return this.openWorkspaceOrThrow(
			windowId,
			getProjectFolderPath(folder),
			undefined,
			false,
			isRowOpen
		);
	}

	private assertWorkbenchMigrationComplete(): void {
		if (this.pendingGlobalRestore) {
			throw new Error(localize('workbenchMigrationUnavailable',
				"Saved workbenches are unavailable until their catalog reconnects."));
		}
	}

	/** Gracefully unloads a ready iframe and leaves it dormant. */
	async suspendWorkspace(
		windowId: number,
		instanceId: string,
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		const instance = this.instancesById.get(instanceId);
		if (!instance || (
			instance.state !== 'active' && instance.state !== 'loaded'
		)) {
			return this.getState();
		}

		await this.unloadAndRemoveInstance(instance, 'suspend');
		return this.getState();
	}

	async unloadRetainedWorkbench(
		windowId: number,
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		const record = this.retainedWorkbenches.getById(workbenchId);
		if (!record) {
			return this.getState();
		}
		await this.unloadRetainedRecord(
			record,
			record.sessionOnly ? 'dismiss' : 'unload'
		);
		if (!this.retainedWorkbenches.getById(workbenchId) &&
			this.globalWorkbenchIds.has(workbenchId)) {
			await this.navigationProjectManager?.removeWorkbench?.(workbenchId);
		}
		return this.getState();
	}

	async dismissRetainedWorkbench(
		windowId: number,
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		const record = this.retainedWorkbenches.getById(workbenchId);
		if (!record) {
			return this.getState();
		}
		await this.unloadRetainedRecord(record, 'dismiss');
		if (!this.retainedWorkbenches.getById(workbenchId) &&
			this.globalWorkbenchIds.has(workbenchId)) {
			await this.navigationProjectManager?.removeWorkbench?.(workbenchId);
		}
		return this.getState();
	}

	/** Unloads the workbench of a retained record, or only updates the record. */
	private async unloadRetainedRecord(
		record: IHucodeRetainedWorkbench,
		disposition: 'unload' | 'dismiss'
	): Promise<void> {
		const worktreePath = getProjectFolderPath(URI.revive(record.folderUri));
		const instance = this.getInstanceByPath(worktreePath);
		if (instance && instance.state !== 'dormant') {
			await this.unloadAndRemoveInstance(instance, disposition);
			return;
		}
		this.applyTerminalUnloadDisposition(
			worktreePath,
			disposition,
			record.id
		);
	}

	/**
	 * Holds back state until `operation` settled. Never wrap a question to the
	 * user in it: other workbenches keep loading while the user decides.
	 */
	private async deferStateEmission<T>(operation: () => Promise<T>): Promise<T> {
		this.stateEmissionDeferrals++;
		try {
			return await operation();
		} finally {
			this.endStateEmissionDeferral();
		}
	}

	private endStateEmissionDeferral(): void {
		this.stateEmissionDeferrals--;
		if (this.stateEmissionDeferrals === 0 && this.stateEmissionPending) {
			this.stateEmissionPending = false;
			this.emitState();
		}
	}

	async moveRetainedWorkbench(
		windowId: number,
		workbenchId: string,
		beforeWorkbenchId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId === this.windowId) {
			if (this.navigationProjectManager?.moveWorkbench) {
				if (this.globalWorkbenchIds.has(workbenchId) &&
					(beforeWorkbenchId === undefined ||
						this.globalWorkbenchIds.has(beforeWorkbenchId))) {
					await this.navigationProjectManager.moveWorkbench(
						workbenchId,
						beforeWorkbenchId
					);
				}
			} else if (this.retainedWorkbenches.move(
				workbenchId,
				beforeWorkbenchId
			)) {
				this.emitState();
			}
		}
		return this.getState();
	}

	async setRetainedWorkbenchLabel(
		windowId: number,
		workbenchId: string,
		label: string | undefined,
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId === this.windowId) {
			const record = this.retainedWorkbenches.getById(workbenchId);
			if (!record || record.sessionOnly) {
				return this.getState();
			}
			if (this.navigationProjectManager?.renameWorkbench &&
				this.navigationProjectManager.resetWorkbenchLabel) {
				if (label === undefined) {
					await this.navigationProjectManager.resetWorkbenchLabel(workbenchId);
				} else {
					await this.navigationProjectManager.renameWorkbench(
						workbenchId,
						label
					);
				}
			} else if (this.retainedWorkbenches.setLabel(workbenchId, label)) {
				this.emitState();
			}
		}
		return this.getState();
	}

	async reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
		windowId: number,
		projects: readonly IHucodeCompleteProjectCatalogEntry[]
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		const liveProjectIds = new Set(projects.map(project =>
			project.projectId
		));
		const projectFolders = projects.flatMap(project =>
			project.folderUris.map(folderUri => ({
				projectId: project.projectId,
				folderUri: URI.revive(folderUri),
			}))
		);
		const projectFoldersByPath = new Map(projectFolders.map(folder =>
			this.toProjectFolderEntry(folder)));
		this.projectCatalogSnapshot = {
			generation: (this.projectCatalogSnapshot?.generation ?? 0) + 1,
			liveProjectIds,
			projectFoldersByPath,
		};
		let changed = false;
		const adoptionPaths: string[] = [];
		for (const instance of this.instancesById.values()) {
			const claimedProjectId = projectFoldersByPath.get(
				this.toPathKey(instance.worktreePath)
			)?.projectId;
			if (claimedProjectId) {
				changed ||= instance.projectId !== claimedProjectId ||
					instance.retainedWorkbenchId !== undefined;
				instance.projectId = claimedProjectId;
				instance.retainedWorkbenchId = undefined;
				continue;
			}
			if (
				!isHostedWorkspaceRestorable(instance) ||
				!instance.projectId ||
				liveProjectIds.has(instance.projectId)
			) {
				continue;
			}

			const retained = this.retainedWorkbenches.retain(
				URI.file(instance.worktreePath),
				'loaded',
				instance.lastActiveAt
			);
			instance.projectId = undefined;
			instance.retainedWorkbenchId = retained.id;
			adoptionPaths.push(instance.worktreePath);
			this.pendingWorkbenchAdoptions.set(
				this.toPathKey(instance.worktreePath),
				{
					worktreePath: instance.worktreePath,
					desiredState: 'loaded',
					lastActiveAt: instance.lastActiveAt,
					attempt: 0,
				}
			);
			changed = true;
		}
		await Promise.all(adoptionPaths.map(worktreePath =>
			this.attemptPendingWorkbenchAdoption(worktreePath)
		));
		if (this.retainedWorkbenches.reconcileProjectPaths(
			projectFolders.map(folder => folder.folderUri)
		)) {
			changed = true;
		}
		if (changed) {
			this.emitState();
		}
		return this.getState();
	}

	async promoteRetainedWorkbenchProjectFolders(
		windowId: number,
		projectFolders: readonly IHucodeProjectFolderPromotion[]
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}
		const revivedProjectFolders = projectFolders.map(folder => ({
			projectId: folder.projectId,
			folderUri: URI.revive(folder.folderUri),
		}));
		this.recordProjectFolderPromotions(revivedProjectFolders);
		if (this.applyProjectFolderPromotions(revivedProjectFolders)) {
			this.emitState();
		}
		return this.getState();
	}

	private applyProjectFolderPromotions(projectFolders: readonly {
		readonly projectId: string;
		readonly folderUri: URI;
	}[]): boolean {
		let changed = false;
		for (const projectFolder of projectFolders) {
			const instance = this.getInstanceByPath(
				getProjectFolderPath(projectFolder.folderUri)
			);
			if (instance) {
				changed ||= instance.projectId !== projectFolder.projectId ||
					instance.retainedWorkbenchId !== undefined;
				instance.projectId = projectFolder.projectId;
				instance.retainedWorkbenchId = undefined;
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
		const projectFoldersByPath = new Map(current?.projectFoldersByPath);
		for (const projectFolder of projectFolders) {
			liveProjectIds?.add(projectFolder.projectId);
			projectFoldersByPath.set(...this.toProjectFolderEntry(projectFolder));
		}
		this.projectCatalogSnapshot = {
			generation: (current?.generation ?? 0) + 1,
			liveProjectIds,
			projectFoldersByPath,
		};
	}

	/**
	 * Returns the path key and the exact path of a project folder. A URI changes
	 * the case of a Windows drive letter, so the path known from the catalog is
	 * preferred when both name the same URI.
	 */
	private toProjectFolderEntry(folder: {
		readonly projectId: string;
		readonly folderUri: URI;
		readonly path?: string;
	}): [string, IProjectFolder] {
		const uriPath = getProjectFolderPath(folder.folderUri);
		const key = this.toPathKey(uriPath);
		const knownPath = folder.path ??
			this.projectCatalogSnapshot?.projectFoldersByPath.get(key)?.path;
		return [key, {
			projectId: folder.projectId,
			path: knownPath !== undefined &&
				getProjectFolderPath(URI.file(knownPath)) === uriPath
				? knownPath
				: uriPath,
		}];
	}

	private resolveProjectIdAgainstCatalog(
		worktreePath: string,
		projectId: string | undefined
	): string | undefined {
		const catalog = this.projectCatalogSnapshot;
		if (!catalog) {
			return projectId;
		}
		const claimedProjectId = catalog.projectFoldersByPath.get(
			this.toPathKey(worktreePath)
		)?.projectId;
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

	async setHostedWorkbenchRestorePolicy(
		windowId: number,
		policy: HucodeHostedWorkbenchRestorePolicy
	): Promise<void> {
		await this.initialization;
		if (windowId === this.windowId) {
			this.restorePolicy = policy;
		}
	}

	async openFilesInWorkspace(
		windowId: number,
		worktreePath: string,
		request: INativeOpenFileRequest,
		projectId?: string
	): Promise<boolean> {
		if (windowId !== this.windowId) {
			return false;
		}

		await this.doOpenWorkspace(windowId, worktreePath, projectId, false);

		const instance = this.getAvailableInstanceByPath(worktreePath);
		if (!instance || instance.instanceId !== this.activeInstanceId) {
			return false;
		}

		return this.openFilesInInstance(instance, request);
	}

	async openFilesInActiveWorkspace(
		windowId: number,
		request: INativeOpenFileRequest
	): Promise<boolean> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return false;
		}

		const instance = this.getAvailableActiveInstance();
		return instance
			? this.openFilesInInstance(instance, request)
			: false;
	}

	async closeWorkspace(
		windowId: number,
		instanceId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return this.getState();
		}

		const instance = instanceId
			? this.instancesById.get(instanceId)
			: this.getActiveInstance();
		if (!instance) {
			return this.getState();
		}

		await this.unloadAndRemoveInstance(instance, 'unload');
		return this.getState();
	}

	async reopenWorkspaceInNormalWindow(
		windowId: number,
		instanceId: string
	): Promise<boolean> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return false;
		}

		return reopenHucodeHostedWorkspaceInNormalWindow({
			getState: () => this.getState(),
			closeWorkspace: async targetInstanceId => {
				const instance = this.instancesById.get(targetInstanceId);
				if (!instance || instance.pendingUnload) {
					return { committed: false };
				}
				return {
					committed: await this.unloadAndRemoveInstance(
						instance,
						'unload'
					),
				};
			},
			focusNormalWindowByPath: worktreePath =>
				this.focusNormalWindowByPath(worktreePath),
			openNormalWindow: worktreePath => {
				this.browser.open(this.toNormalWorkbenchUrl(worktreePath));
			},
		}, instanceId);
	}

	async notifyHostedWorkspaceReady(
		windowId: number,
		instanceId: string
	): Promise<void> {
		await this.initialization;
		if (windowId !== this.windowId) {
			return;
		}

		const instance = this.instancesById.get(instanceId);
		if (!instance || !isHostedWorkspaceAvailable(instance)) {
			return;
		}

		if (!this.markInstanceReadyFromCurrentConnection(instance)) {
			return;
		}
		this.emitState();
	}

	async focusWorkspace(_windowId: number): Promise<void> {
		await this.initialization;
		const instance = this.getAvailableActiveInstance();
		if (instance) {
			this.focusIframe(instance);
		}
	}

	async focusShell(_windowId: number): Promise<void> {
		await this.commandService.executeCommand(FOCUS_PROJECT_PANE_COMMAND_ID);
	}

	async setProjectsSidebarVisible(
		_windowId: number,
		visible: boolean
	): Promise<void> {
		await this.initialization;
		this.hostedWorkspaces.setProjectsSidebarVisible(
			visible,
			hasLoadedHostedWorkspace(this.instancesById.values())
		);
		this.emitState();
	}

	async setProjectSwitcherNavigationState(
		_windowId: number,
		canGoBack: boolean,
		canGoForward: boolean
	): Promise<void> {
		await this.initialization;
		if (!this.hostedWorkspaces.setProjectSwitcherNavigationState(
			canGoBack,
			canGoForward
		)) {
			return;
		}

		this.emitState();
	}

	async setProjectSwitcherSectionOrder(
		_windowId: number,
		order: readonly ProjectSwitcherOmniSection[]
	): Promise<void> {
		await this.initialization;
		if (!this.hostedWorkspaces.setProjectSwitcherSectionOrder(order)) {
			return;
		}

		this.emitState();
	}

	async runActionInShell(
		_windowId: number,
		request: INativeRunActionInWindowRequest
	): Promise<boolean> {
		await this.commandService.executeCommand(
			request.id,
			...(request.args ?? [])
		);
		return true;
	}

	async runActionInWorkspace(
		_windowId: number,
		request: INativeRunActionInWindowRequest
	): Promise<boolean> {
		await this.initialization;
		const instance = this.getAvailableActiveInstance();
		if (!instance ||
			instance.pendingReloadConnectionGeneration !== undefined) {
			return false;
		}

		if (isHucodeOmniClipboardAction(request.id)) {
			this.focusIframe(instance);
		}
		const result = await this.runCommandInInstance(
			instance,
			request.id,
			request.args ?? []
		);
		if (result !== COMMAND_DELIVERY_UNKNOWN) {
			return result;
		}

		// A timed-out request may still execute in the child after this point.
		// Treat delivery as consumed: retrying it locally can duplicate commands
		// whose child-side completion includes a user interaction such as a Quick
		// Input. The tradeoff is that an actually lost request remains unapplied.
		this.logService.warn(
			`[hucode] Hosted command ${request.id} did not confirm completion; ` +
			'delivery is unconfirmed, so it will not be retried locally.'
		);
		return true;
	}

	async runKeybindingInWorkspace(
		_windowId: number,
		_request: INativeRunKeybindingInWindowRequest
	): Promise<boolean> {
		await this.initialization;
		const instance = this.getAvailableActiveInstance();
		if (instance?.iframe) {
			this.browser.focusIframeContent(instance.iframe);
		}
		return false;
	}

	async triggerPasteInWorkspace(_windowId: number): Promise<boolean> {
		await this.initialization;
		const instance = this.getAvailableActiveInstance();
		if (instance?.iframe) {
			this.browser.focusIframeContent(instance.iframe);
		}
		return false;
	}

	async reloadWorkspace(
		_windowId: number,
		instanceId?: string
	): Promise<void> {
		await this.initialization;
		const instance = instanceId === undefined
			? this.getAvailableActiveInstance()
			: this.instancesById.get(instanceId);
		if (!instance || instanceId !== undefined &&
			instance.state !== 'active' && instance.state !== 'loaded') {
			return;
		}

		this.reloadInstance(instance);
	}

	/**
	 * Reloads a hosted workbench without waiting for the result, because a
	 * connected one can first ask the user. While a reload is being decided,
	 * another request joins it, and while the user is asked about this
	 * workbench, a request does nothing.
	 *
	 * Only a workbench that agreed, or a user who confirmed, lets go of a
	 * connected iframe. Without a connection there is nobody to ask, and a load
	 * that hangs has to stay recoverable, so that iframe is replaced at once.
	 */
	private reloadInstance(instance: IHostedIframeInstance): void {
		if (instance.pendingReload || instance.question) {
			return;
		}
		if (!instance.connection && !instance.pendingUnload) {
			this.swapReloadingIframe(instance);
			return;
		}
		this.runReloadStep(instance, isCurrent => {
			const handshake = this.runReloadHandshake(instance, isCurrent);
			this.showProgressUntil(handshake, 'reload', instance);
			return handshake;
		});
	}

	private showProgressUntil(
		handshake: Promise<unknown>,
		operation: HostedOperation,
		instance: IHostedIframeInstance
	): void {
		this.showOperationProgress(
			operation,
			instance.worktreePath,
			handshake.then(() => undefined, () => undefined)
		);
	}

	/**
	 * Returns a check that `instance` still shows the document it shows now. An
	 * instance that is still in the model also owns its path, because a
	 * replacement for the same path evicts it.
	 */
	private captureDocument(instance: IHostedIframeInstance): () => boolean {
		const { iframe, connectionGeneration } = instance;
		return () =>
			this.instancesById.get(instance.instanceId) === instance &&
			instance.iframe === iframe &&
			instance.connectionGeneration === connectionGeneration;
	}

	/**
	 * Runs one step of a reload as its owner. An unload that starts meanwhile
	 * waits for the step, and the step waits for an unload that was already
	 * running. It waits only once: a later unload is waiting for this step.
	 */
	private runReloadStep(
		instance: IHostedIframeInstance,
		run: (
			isCurrent: () => boolean
		) => Promise<HostedObjection | undefined>
	): void {
		const isSameDocument = this.captureDocument(instance);
		// A document that reloaded itself, or an instance that is gone, has
		// nothing left to reload.
		const isCurrent = () => !this._store.isDisposed &&
			!this.versionMismatchBlocked &&
			isSameDocument();
		const runStep = async () => {
			let objection: HostedObjection | undefined;
			try {
				await instance.pendingUnload?.catch(() => undefined);
				if (isCurrent()) {
					objection = await run(isCurrent);
				}
			} catch (error) {
				this.logService.warn(
					'[hucode] Reloading the hosted workbench for ' +
					`${instance.worktreePath} failed: ${String(error)}`
				);
			}
			instance.pendingReload = undefined;
			if (objection && isCurrent()) {
				void this.askToReload(instance, objection, isCurrent);
			}
		};
		instance.pendingReload = runStep();
	}

	/**
	 * Asks a connected workbench to agree to a reload and replaces its iframe
	 * once it did. Resolves to what stands in the way otherwise. The workbench
	 * stays fully usable until it agreed.
	 */
	private async runReloadHandshake(
		instance: IHostedIframeInstance,
		isCurrent: () => boolean
	): Promise<HostedObjection | undefined> {
		const workbench = instance.connection?.workbench;
		if (!workbench) {
			this.swapReloadingIframe(instance);
			return undefined;
		}

		const singlePhase = this.isSinglePhaseUnload(instance);
		const prepared = await this.prepareUnload(
			instance,
			workbench,
			singlePhase,
			'reload'
		);
		if (!isCurrent()) {
			return undefined;
		}
		if (prepared === 'vetoed') {
			return 'vetoed';
		}
		if (singlePhase) {
			// The request was the whole shutdown, so without an answer the
			// workbench may be gone already.
			this.swapReloadingIframe(instance);
			return undefined;
		}
		if (prepared !== 'ready') {
			return 'unresponsive';
		}

		this.markInstanceReloading(instance);
		this.emitState();
		const committed = await this.commitUnload(instance, workbench);
		if (!isCurrent()) {
			return undefined;
		}
		if (committed === 'refused') {
			this.clearReloadMarkers(instance);
			this.hostedWorkspaces.markInstanceReady(instance);
			this.emitState();
			return 'vetoed';
		}
		this.swapReloadingIframe(instance);
		return undefined;
	}

	/** Reloads a workbench that did not agree if the user wants that. */
	private async askToReload(
		instance: IHostedIframeInstance,
		objection: HostedObjection,
		isCurrent: () => boolean
	): Promise<void> {
		if (
			await this.askToContinue(instance, 'reload', objection) &&
			isCurrent()
		) {
			this.runReloadStep(instance, async () => {
				this.swapReloadingIframe(instance);
				return undefined;
			});
		}
	}

	/**
	 * Asks the user whether to go on without the agreement of a workbench.
	 * Cancel, a failed dialog and a withdrawn question all resolve to `false`.
	 * The caller has to check what changed while the question was open.
	 *
	 * An instance has one question at most: an unload replaces that of a reload.
	 * Withdrawing one takes effect at once, because its dialog can still wait
	 * behind another one.
	 */
	private async askToContinue(
		instance: IHostedIframeInstance,
		operation: HostedOperation,
		objection: HostedObjection
	): Promise<boolean> {
		if (
			this._store.isDisposed ||
			this.versionMismatchBlocked ||
			this.shuttingDown // must never wait for a dialog
		) {
			return false;
		}

		// While another question is open, its dialog has focus.
		const restoreFocus = Array.from(
			this.instancesById.values(),
			candidate => candidate.question?.restoreFocus
		).find(restore => !!restore) ?? this.captureWorkbenchFocus();
		instance.question?.source.cancel();
		const source = new CancellationTokenSource();
		const question: IHostedQuestion = { source, restoreFocus };
		instance.question = question;
		const ask = async () => {
			try {
				return await this.confirmOperation(
					operation,
					instance.worktreePath,
					objection,
					source.token
				);
			} catch (error) {
				this.logService.warn(
					`[hucode] Asking whether to ${operation} the hosted ` +
					`workbench for ${instance.worktreePath} failed: ` +
					String(error)
				);
				return false;
			} finally {
				restoreFocus();
			}
		};
		const confirmed =
			await raceCancellation(ask(), source.token, false) &&
			!source.token.isCancellationRequested;
		if (instance.question === question) {
			instance.question = undefined;
		}
		source.dispose();
		return confirmed;
	}

	/**
	 * Remembers which workbench has focus, and where. The user may be typing in
	 * another workbench than the one that a question is about.
	 *
	 * The dialog returns focus to the iframe itself. If it did not, the next
	 * dialog or something else in the shell has focus and keeps it.
	 */
	private captureWorkbenchFocus(): () => void {
		const focused = Array.from(this.instancesById.values()).find(
			({ iframe }) => !!iframe && this.browser.isIframeFocused(iframe)
		);
		const iframe = focused?.iframe;
		if (!iframe) {
			return () => { };
		}
		const restoreContentFocus = this.browser.captureIframeFocus(iframe);
		return () => {
			if (
				!this._store.isDisposed &&
				focused.iframe === iframe &&
				focused.visible &&
				this.browser.isIframeFocused(iframe)
			) {
				this.focusIframe(focused);
				restoreContentFocus();
			}
		};
	}

	/** Replaces the iframe of a reload that nothing stands in the way of. */
	private swapReloadingIframe(instance: IHostedIframeInstance): void {
		this.markInstanceReloading(instance);
		this.replaceReloadingIframe(
			instance,
			instance.connectionGeneration,
			instance.iframe
		);
		this.emitState();
	}

	private markInstanceReloading(instance: IHostedIframeInstance): void {
		// The reload owns this load from here; its replacement iframe gets a
		// fresh deadline and retry budget once it is attached.
		this.disarmLoadWatchdog(instance);
		instance.pendingReloadConnectionGeneration =
			instance.connectionGeneration;
		instance.pendingReloadIframe = instance.iframe;
		instance.pendingReloadIframeReplaced = false;
		instance.state = 'loading';
	}

	private clearReloadMarkers(instance: IHostedIframeInstance): void {
		instance.pendingReloadConnectionGeneration = undefined;
		instance.pendingReloadIframe = undefined;
		instance.pendingReloadIframeReplaced = undefined;
	}

	async toggleWorkspaceDevTools(_windowId: number): Promise<boolean> {
		return false;
	}

	async layoutWorkspace(
		_windowId: number,
		_bounds: IRectangle
	): Promise<void> {
		// Hosted iframes fill the host surface through CSS, so the shell has no
		// per-bounds layout work to do in the web surface.
	}

	async captureWorkspaceScreenshot(
		_windowId: number,
		_rect?: IRectangle,
		_quality?: number
	): Promise<VSBuffer | undefined> {
		return undefined;
	}

	async setWorkspaceOverlayOcclusion(
		_windowId: number,
		_occluded: boolean
	): Promise<void> {
		// Web overlays are normal DOM and can layer above same-origin iframes.
	}

	async shutdownWindowWorkspaces(
		windowId: number,
		_reason: ShutdownReason
	): Promise<void> {
		if (windowId !== this.windowId) {
			return;
		}

		// Page teardown must not wait forever for a slow remote folder stat.
		// Restore checks cancellation after every asynchronous preflight, so
		// no iframe can be attached after this shutdown snapshots its batch.
		this.initializationCancelled = true;
		if (this.shutdownPromise) {
			await this.shutdownPromise;
			return;
		}

		const shutdown = this.runWindowWorkspaceShutdown();
		this.shutdownPromise = shutdown;
		let failed = false;
		try {
			await shutdown;
		} catch (error) {
			failed = true;
			throw error;
		} finally {
			// Complete teardown keeps the settled promise and frozen restore
			// snapshot. Recovery or a failed task makes a later request start
			// a fresh batch, including when persistence failed or no live
			// workbench survived the task failure.
			if (
				(failed || !this.shuttingDown) &&
				this.shutdownPromise === shutdown
			) {
				this.shutdownPromise = undefined;
			}
		}
	}

	private async runWindowWorkspaceShutdown(): Promise<void> {
		// Teardown must not rewrite the resident set used for the next startup.
		this.shuttingDown = true;
		const batch = [...this.instancesById.values()];
		for (const instance of batch) {
			instance.question?.source.cancel();
		}
		let taskFailure: { readonly error: unknown } | undefined;
		let reconciliationFailure: { readonly error: unknown } | undefined;
		let recoveryFailure: { readonly error: unknown } | undefined;
		try {
			await this.deferStateEmission(async () => {
				const results = await Promise.allSettled(batch.map(instance =>
					this.unloadAndRemoveInstance(instance, 'shutdown')
				));
				const rejected = results.find(
					(result): result is PromiseRejectedResult =>
						result.status === 'rejected'
				);
				if (rejected) {
					taskFailure = { error: rejected.reason };
				}

				const survivors = [...this.instancesById.values()];
				if (survivors.length === 0) {
					return;
				}

				try {
					this.reconcileRetainedShutdownBatch(batch, survivors);
					if (!this.getAvailableActiveInstance()) {
						const next = getMostRecentHostedWorkspace(survivors);
						if (next) {
							this.activateInstance(next);
						}
					}
				} catch (error) {
					reconciliationFailure = { error };
				} finally {
					// A retained workbench means page teardown did not finish.
					// Resume persistence once with the coherent surviving set,
					// then allow a later shutdown request to start a fresh batch.
					this.shuttingDown = false;
					for (const survivor of this.instancesById.values()) {
						this.resumeLoadWatchdog(survivor);
					}
					this.emitState();
				}
			});
		} catch (error) {
			recoveryFailure = { error };
		}

		if (taskFailure) {
			throw taskFailure.error;
		}
		if (reconciliationFailure) {
			throw reconciliationFailure.error;
		}
		if (recoveryFailure) {
			throw recoveryFailure.error;
		}
	}

	private reconcileRetainedShutdownBatch(
		batch: readonly IHostedIframeInstance[],
		survivors: readonly IHostedIframeInstance[]
	): void {
		const batchRetainedIds = new Set(batch.flatMap(instance =>
			instance.retainedWorkbenchId
				? [instance.retainedWorkbenchId]
				: []
		));
		const survivorRetainedIds = new Set(survivors.flatMap(instance =>
			instance.retainedWorkbenchId &&
				isHostedWorkspaceRestorable(instance)
				? [instance.retainedWorkbenchId]
				: []
		));
		for (const retainedId of batchRetainedIds) {
			if (!survivorRetainedIds.has(retainedId)) {
				this.retainedWorkbenches.update(retainedId, {
					desiredState: 'unloaded',
				});
			}
		}
	}

	private readonly onMessage = (event: MessageEvent): void => {
		if (this.versionMismatchBlocked ||
			event.origin !== this.browser.origin) {
			return;
		}
		const target = getHucodeOmniWebChildMessageTarget(event.data);
		if (!target) {
			return;
		}

		const instance = this.instancesById.get(target.instanceId);
		if (!instance?.iframe ||
			event.source !== instance.iframe.contentWindow
		) {
			return;
		}
		if (target.type === HucodeOmniWebChildMessageType.Ready) {
			if (!isHucodeOmniWebReadyMessageWireShape(event.data)) {
				return;
			}
			const compatibility = getHucodeOmniWebBuildCompatibility(
				event.data,
				this.buildIdentity
			);
			if (compatibility === 'mismatch') {
				this.blockForVersionMismatch(instance);
				return;
			}
			if (compatibility !== 'match') {
				return;
			}
		}
		if (!isHucodeOmniWebChildMessage(event.data)) {
			return;
		}

		this.handleChildMessage(instance, event.data);
	};

	private blockForVersionMismatch(instance: IHostedIframeInstance): void {
		if (this.versionMismatchBlocked) {
			return;
		}
		this.versionMismatchBlocked = true;
		for (const candidate of this.instancesById.values()) {
			this.disarmLoadWatchdog(candidate);
			candidate.question?.source.cancel();
		}
		this.disposeConnection(instance);
		this.browser.showVersionMismatch();
	}

	private handleChildMessage(
		instance: IHostedIframeInstance,
		message: HucodeOmniWebChildMessage
	): void {
		if (!isHostedWorkspaceAvailable(instance)) {
			return;
		}

		switch (message.type) {
			case HucodeOmniWebChildMessageType.Ready: {
				if (instance.pendingReloadConnectionGeneration !== undefined &&
					!instance.pendingReloadIframeReplaced) {
					return;
				}
				const negotiatedCapabilities =
					negotiateHucodeHostedShellCapabilities(
						message.hostedShellProtocolVersion,
						message.hostedShellCapabilities
					);
				if (!negotiatedCapabilities) {
					return;
				}
				if (instance.bootstrapId !==
					message.connectionBootstrap.id &&
					instance.retiredBootstrapIds?.has(
						message.connectionBootstrap.id
					)) {
					return;
				}
				if (instance.bootstrapId === message.connectionBootstrap.id &&
					instance.bootstrapAttempt !== undefined &&
					message.connectionBootstrap.attempt <=
					instance.bootstrapAttempt) {
					return;
				}
				this.retireBootstrapDocument(
					instance,
					message.connectionBootstrap.id
				);
				instance.bootstrapId = message.connectionBootstrap.id;
				instance.bootstrapAttempt =
					message.connectionBootstrap.attempt;
				// A workbench that announces nothing predates the two-phase
				// unload handshake.
				instance.protocolVersion = message.protocolVersion ?? 1;
				instance.hostedShellProtocolVersion =
					message.hostedShellProtocolVersion;
				instance.hostedShellCapabilities =
					message.hostedShellCapabilities;
				this.connectInstance(
					instance,
					message.connectionBootstrap,
					negotiatedCapabilities
				);
				void this.notifyHostedWorkspaceReady(
					this.windowId,
					message.instanceId
				);
				break;
			}
			case HucodeOmniWebChildMessageType.Focus:
				// Separate from the state below, whose emission a shutdown in
				// progress can hold back for seconds.
				this.updatePageFocus();
				instance.focused = message.focused && instance.visible;
				if (instance.focused) {
					if (this.activeInstanceId === instance.instanceId) {
						this.emitState();
					} else {
						this.activateInstance(instance);
					}
				} else {
					this.emitState();
				}
				break;
		}
	}

	private retireBootstrapDocument(
		instance: IHostedIframeInstance,
		nextBootstrapId?: string
	): void {
		if (instance.bootstrapId === undefined ||
			instance.bootstrapId === nextBootstrapId) {
			return;
		}
		(instance.retiredBootstrapIds ??= new Set()).add(instance.bootstrapId);
		instance.hasUnsavedEdits = undefined;
	}

	/**
	 * Establishes the per-instance MessagePort IPC connection. A repeated
	 * ready signal means the iframe document reloaded, so any previous
	 * connection is replaced.
	 */
	private connectInstance(
		instance: IHostedIframeInstance,
		connectionBootstrap: IHucodeOmniWebConnectionBootstrap,
		negotiatedCapabilities: readonly HucodeHostedShellCapability[]
	): void {
		this.disposeConnection(instance);
		instance.connectionGeneration++;
		this.disarmLoadWatchdog(instance);

		const disposables = new DisposableStore();
		const channel = this.browser.createMessageChannel();
		const client = disposables.add(new MessagePortClient(
			channel.port1,
			`hucodeOmniWebShell:${instance.instanceId}`
		));
		client.registerChannel(
			HUCODE_HOSTED_SHELL_CHANNEL,
			createHucodeHostedShellServerChannel(
				this.createHostedConnectionFacade(instance),
				disposables,
				negotiatedCapabilities
			)
		);
		instance.connection = {
			workbench: ProxyChannel.toService<IHucodeOmniWebWorkbenchClient>(
				client.getChannel(HUCODE_OMNI_WEB_WORKBENCH_CHANNEL)
			),
			disposables,
		};
		if (!instance.iframe) {
			return;
		}
		this.browser.postPortMessage(instance.iframe, {
			type: HucodeOmniWebParentMessageType.Port,
			instanceId: instance.instanceId,
			connectionBootstrap,
			buildIdentity: this.buildIdentity,
			hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			hostedShellCapabilities: negotiatedCapabilities,
		}, channel.port2);
	}

	/** Builds the shared least-authority facade for a current web connection. */
	private createHostedConnectionFacade(instance: IHostedIframeInstance) {
		const binding: IHucodeHostedShellBinding = {
			windowId: this.windowId,
			instanceId: instance.instanceId,
			connectionGeneration: instance.connectionGeneration,
		};
		const delegate: IHucodeHostedShellDelegate = {
			onDidChangeState: Event.map(
				Event.any<unknown>(
					this.onDidChangeWindowState,
					this._onDidChangePageFocus.event
				),
				() => this.getHostedAuthorityState(instance)
			),
			getState: async () => {
				await this.initialization;
				return this.getHostedAuthorityState(instance);
			},
			getNavigationSnapshot: async () => {
				await this.initialization;
				const projectManager = this.navigationProjectManager;
				return createHucodeHostedNavigationSnapshotWithCatalog(
					() => this.getState(),
					this.serverPathCaseSensitive,
					projectManager
						? () => projectManager.getProjects()
						: undefined,
					error => this.logService.warn(
						'[hucode] Hosted navigation catalog is unavailable; ' +
						`using lifecycle-only state: ${String(error)}`
					)
				);
			},
			notifyReady: async current => {
				await this.initialization;
				if (!this.isCurrentHostedBinding(instance, current) ||
					!isHostedWorkspaceAvailable(instance)) {
					return;
				}
				if (!this.markInstanceReadyFromCurrentConnection(instance)) {
					return;
				}
				this.emitState();
			},
			publishAppearance: async (current, appearance) => {
				if (!this.isCurrentHostedBinding(instance, current)) {
					return false;
				}
				instance.appearance = appearance;
				this.emitState();
				return true;
			},
			publishUnsavedEdits: async (current, unsaved) => {
				if (!this.isCurrentHostedBinding(instance, current)) {
					return false;
				}
				if (instance.hasUnsavedEdits !== unsaved) {
					instance.hasUnsavedEdits = unsaved;
					this.emitState();
				}
				return true;
			},
			closeSelf: async current => {
				await this.initialization;
				if (!this.isCurrentHostedBinding(instance, current)) {
					return false;
				}
				return await this.unloadAndRemoveInstance(
					instance,
					'unload',
					current.connectionGeneration
				) || this.getKeptHostedShellOutcome(instance, current);
			},
			reopenSelfInNormalWindow: async current => {
				await this.initialization;
				if (!this.isCurrentHostedBinding(instance, current)) {
					return false;
				}
				return await reopenHucodeHostedWorkspaceInNormalWindow({
					getState: () => this.getState(),
					closeWorkspace: async targetInstanceId => {
						if (targetInstanceId !== current.instanceId ||
							!this.isCurrentHostedBinding(instance, current) ||
							instance.pendingUnload) {
							return { committed: false };
						}
						return {
							committed: await this.unloadAndRemoveInstance(
								instance,
								'unload',
								current.connectionGeneration
							),
						};
					},
					focusNormalWindowByPath: worktreePath =>
						this.focusNormalWindowByPath(worktreePath),
					openNormalWindow: worktreePath => {
						this.browser.open(this.toNormalWorkbenchUrl(worktreePath));
					},
				}, current.instanceId) ||
					this.getKeptHostedShellOutcome(instance, current);
			},
			reloadSelf: async current => {
				if (!this.isCurrentHostedBinding(instance, current)) {
					return false;
				}
				this.reloadInstance(instance);
				return true;
			},
			focusSelf: async current => {
				if (!this.isCurrentHostedBinding(instance, current) ||
					!isHostedWorkspaceAvailable(instance)) {
					return false;
				}
				this.activateInstance(instance);
				this.focusIframe(instance);
				return true;
			},
			focusShell: async current => {
				if (!this.isBoundInstanceActiveVisible(instance, current)) {
					return false;
				}
				await this.focusShell(current.windowId);
				return true;
			},
			requestShellAction: async (current, action) => {
				if (!this.isBoundInstanceActiveVisible(instance, current)) {
					return false;
				}
				await this.commandService.executeCommand(
					getHucodeHostedShellActionCommandId(action)
				);
				return true;
			},
			navigateToFolder: (current, request, authorization) =>
				this.navigateToFolderFromHosted(
					instance,
					current,
					request,
					authorization
				),
			triggerPasteInSelf: async () => false,
			captureSelfScreenshot: async () => undefined,
		};
		return createBoundHucodeHostedShellFacade(binding, delegate);
	}

	/**
	 * Outcome of a request that left its workbench running, for example because
	 * the user cancelled. Nothing is wrong with the connection, so the request
	 * must not read as unavailable.
	 */
	private getKeptHostedShellOutcome(
		instance: IHostedIframeInstance,
		binding: IHucodeHostedShellBinding
	): HucodeHostedShellOperationResult {
		return this.isCurrentHostedBinding(instance, binding)
			? HucodeHostedShellOperationOutcome.Superseded
			: false;
	}

	private getHostedAuthorityState(
		instance: IHostedIframeInstance
	): IHucodeHostedShellAuthorityState {
		const state = this.getState();
		return {
			connectionGeneration: instance.connectionGeneration,
			disposed: this.instancesById.get(instance.instanceId) !== instance ||
				!instance.connection ||
				this.isCurrentConnectionPendingReload(instance),
			projectsSidebarVisible: state.projectsSidebarVisible,
			projectSwitcherCanGoBack: state.projectSwitcherCanGoBack,
			projectSwitcherCanGoForward: state.projectSwitcherCanGoForward,
			activeInstanceId: state.activeInstanceId,
			ownerWindowFocused: this.pageFocused,
			instances: state.instances.map(candidate => ({
				instanceId: candidate.instanceId,
				state: candidate.state,
				visible: candidate.visible,
			})),
			navigationSnapshot: createHucodeHostedNavigationSnapshot(
				state,
				this.serverPathCaseSensitive
			),
		};
	}

	private isCurrentHostedBinding(
		instance: IHostedIframeInstance,
		binding: IHucodeHostedShellBinding
	): boolean {
		return binding.windowId === this.windowId &&
			binding.instanceId === instance.instanceId &&
			binding.connectionGeneration === instance.connectionGeneration &&
			this.instancesById.get(instance.instanceId) === instance &&
			!!instance.connection &&
			!this.isCurrentConnectionPendingReload(instance);
	}

	private isCurrentConnectionPendingReload(
		instance: IHostedIframeInstance
	): boolean {
		return instance.pendingReloadConnectionGeneration ===
			instance.connectionGeneration;
	}

	private markInstanceReadyFromCurrentConnection(
		instance: IHostedIframeInstance
	): boolean {
		const pendingReloadGeneration =
			instance.pendingReloadConnectionGeneration;
		if (pendingReloadGeneration !== undefined) {
			if (pendingReloadGeneration === instance.connectionGeneration) {
				return false;
			}
			this.clearReloadMarkers(instance);
		}

		this.hostedWorkspaces.markInstanceReady(instance);
		return true;
	}

	private isBoundInstanceActiveVisible(
		instance: IHostedIframeInstance,
		binding: IHucodeHostedShellBinding
	): boolean {
		return this.isCurrentHostedBinding(instance, binding) &&
			this.activeInstanceId === instance.instanceId &&
			instance.visible &&
			isHostedWorkspaceAvailable(instance);
	}

	private disposeConnection(instance: IHostedIframeInstance): void {
		// An open question is about the document behind this connection.
		instance.question?.source.cancel();
		const connection = instance.connection;
		if (!connection) {
			return;
		}

		instance.timedOutLegacyUnload = undefined;
		instance.connection = undefined;
		// Closing a workspace over its own shell channel must not close the
		// port before the pending response has been flushed to the iframe.
		this.pendingConnectionDisposals.add(connection.disposables);
		this.browser.setTimeout(() => {
			if (this.pendingConnectionDisposals.delete(connection.disposables)) {
				connection.disposables.dispose();
			}
		}, 0);
	}

	override dispose(): void {
		super.dispose();
		for (const instance of this.instancesById.values()) {
			this.disarmLoadWatchdog(instance);
		}
		for (const pending of this.pendingWorkbenchAdoptions.values()) {
			if (pending.timer) {
				this.browser.clearTimeout(pending.timer);
			}
		}

		for (const disposables of this.pendingConnectionDisposals) {
			disposables.dispose();
		}
		this.pendingConnectionDisposals.clear();
	}

	private async initializePersistedWorkbenches(
		persisted: IWebHucodeShellPersistedState | undefined
	): Promise<void> {
		const projectManager = this.navigationProjectManager;
		if (!projectManager?.getCatalog || !projectManager.importWorkbenches) {
			await this.restorePersistedWorkbenches(persisted);
			return;
		}
		this.pendingGlobalRestore = persisted;
		this.initialGlobalCatalogLoading = true;
		try {
			const migrated = await this.loadOrImportGlobalCatalog(persisted);
			this.applyGlobalCatalog(migrated.catalog);
			this.pendingGlobalRestore = undefined;
			await this.restorePersistedWorkbenches(migrated.persisted);
			this.applyGlobalCatalog(migrated.catalog);
		} catch (error) {
			this.logService.warn(
				`[hucode] Workbench catalog is unavailable; ` +
				`resident projects will restore first: ${String(error)}`
			);
			await this.restorePersistedWorkbenches(persisted ? {
				...persisted,
				retainedWorkbenches: [],
			} : undefined, false);
		} finally {
			this.initialGlobalCatalogLoading = false;
			const deferred = this.deferredInitialCatalog;
			this.deferredInitialCatalog = undefined;
			if (deferred) {
				this.handleGlobalCatalog(deferred);
			}
		}
	}

	private async loadOrImportGlobalCatalog(
		persisted: IWebHucodeShellPersistedState | undefined
	): Promise<{
		readonly catalog: ProjectCatalogSnapshot;
		readonly persisted: IWebHucodeShellPersistedState | undefined;
	}> {
		const projectManager = this.navigationProjectManager!;
		if (!persisted?.retainedWorkbenches.length) {
			return {
				catalog: await projectManager.getCatalog!(),
				persisted,
			};
		}
		const imported = await projectManager.importWorkbenches!(
			persisted.retainedWorkbenches.map(workbench => ({
				legacyId: workbench.id,
				folderUri: URI.revive(workbench.folderUri),
				...(workbench.label === undefined
					? {}
					: { label: workbench.label }),
				order: workbench.order,
			}))
		);
		const migratedOverlays: NonNullable<IWebHucodeShellPersistedState[
			'workbenchOverlays'
		]>[number][] = [];
		const migratedResidents = new Map(persisted.residentWorkspaces.map(
			resident => [this.toPathKey(resident.worktreePath), resident]
		));
		for (let index = 0; index < persisted.retainedWorkbenches.length; index++) {
			const workbench = persisted.retainedWorkbenches[index];
			const outcome = imported.outcomes[index];
			if (outcome?.kind === 'workbench') {
				migratedOverlays.push({
					workbenchId: outcome.workbenchId,
					desiredState: workbench.desiredState,
					...(workbench.lastActiveAt === undefined
						? {}
						: { lastActiveAt: workbench.lastActiveAt }),
				});
			} else if (outcome?.kind === 'projectWorktree' &&
				workbench.desiredState === 'loaded') {
				const key = this.toPathKey(outcome.worktreePath);
				const resident = migratedResidents.get(key);
				migratedResidents.set(key, {
					...resident,
					projectId: outcome.projectId,
					worktreePath: outcome.worktreePath,
					lastActiveAt: workbench.lastActiveAt ?? resident?.lastActiveAt,
				});
			}
		}
		this.pendingSessionOverlays = migratedOverlays;
		for (const [key, resident] of migratedResidents) {
			if (resident.projectId) {
				continue;
			}
			const project = imported.catalog.projects.find(candidate =>
				this.toPathKey(getProjectFolderPath(URI.revive(candidate.rootUri))) === key ||
				(candidate.worktreeState === 'current' &&
					candidate.worktrees.some(worktree =>
						this.toPathKey(worktree.path) === key))
			);
			if (project) {
				migratedResidents.set(key, { ...resident, projectId: project.id });
			}
		}
		return {
			catalog: imported.catalog,
			persisted: {
				...persisted,
				retainedWorkbenches: [],
				workbenchOverlays: this.pendingSessionOverlays,
				residentWorkspaces: Array.from(migratedResidents.values()),
			},
		};
	}

	private handleGlobalCatalog(catalog: ProjectCatalogSnapshot): void {
		if (this.initialGlobalCatalogLoading) {
			this.deferredInitialCatalog = catalog;
			return;
		}
		if (this.globalRestoreAttempt) {
			this.deferredRecoveryCatalog = catalog;
			return;
		}
		if (!this.pendingGlobalRestore) {
			this.applyGlobalCatalog(catalog);
			this.retryPendingWorkbenchAdoptions();
			return;
		}
		const persisted = this.pendingGlobalRestore;
		const restoredResidentPaths = new Set(persisted.residentWorkspaces.map(
			resident => this.toPathKey(resident.worktreePath)
		));
		this.globalRestoreAttempt = Promise.resolve()
			.then(() => this.loadOrImportGlobalCatalog(persisted))
			.then(async imported => {
				this.applyGlobalCatalog(imported.catalog);
				this.pendingGlobalRestore = undefined;
				await this.restorePersistedWorkbenches(imported.persisted ? {
					...imported.persisted,
					// Residents were handled during startup. Only newly promoted
					// legacy workbenches remain eligible on this recovery pass.
					residentWorkspaces: imported.persisted.residentWorkspaces.filter(
						resident => !restoredResidentPaths.has(
							this.toPathKey(resident.worktreePath)
						)
					),
				} : undefined, true, true);
				// A newer catalog may already lack a row that the user dismissed.
				this.applyGlobalCatalog(
					this.deferredRecoveryCatalog ?? imported.catalog
				);
			})
			.catch(error => this.logService.warn(
				`[hucode] Workbench catalog retry failed: ${String(error)}`
			))
			.finally(() => {
				this.globalRestoreAttempt = undefined;
				const deferred = this.deferredRecoveryCatalog;
				this.deferredRecoveryCatalog = undefined;
				if (deferred) {
					this.handleGlobalCatalog(deferred);
				}
			});
	}

	private applyGlobalCatalog(catalog: ProjectCatalogSnapshot): void {
		let pendingChanged = false;
		const workbenchesByPath = new Map(catalog.workbenches.map(workbench => [
			this.toPathKey(getProjectFolderPath(URI.revive(workbench.folderUri))),
			workbench,
		]));
		const projectPathKeys = new Set(catalog.projects.flatMap(project => [
			getProjectFolderPath(URI.revive(project.rootUri)),
			...(project.worktreeState === 'current'
				? project.worktrees.map(worktree => worktree.path)
				: []),
		]).map(path => this.toPathKey(path)));
		for (const [key, pending] of this.pendingWorkbenchAdoptions) {
			if (projectPathKeys.has(key)) {
				if (pending.timer) {
					this.browser.clearTimeout(pending.timer);
				}
				this.pendingWorkbenchAdoptions.delete(key);
				pendingChanged = true;
				continue;
			}
			const workbench = workbenchesByPath.get(key);
			if (workbench) {
				if (pending.timer) {
					this.browser.clearTimeout(pending.timer);
					pending.timer = undefined;
				}
				pendingChanged ||= pending.observedWorkbenchId !== workbench.id;
				pending.observedWorkbenchId = workbench.id;
				continue;
			}
			if (pending.observedWorkbenchId) {
				if (pending.timer) {
					this.browser.clearTimeout(pending.timer);
				}
				this.pendingWorkbenchAdoptions.delete(key);
				pendingChanged = true;
				if (!this.getInstanceByPath(pending.worktreePath)) {
					const retained = this.retainedWorkbenches.getByUri(
						URI.file(pending.worktreePath)
					);
					if (retained) {
						this.retainedWorkbenches.dismiss(retained.id);
					}
				}
			}
		}
		this.globalWorkbenchIds = new Set(catalog.workbenches.map(
			workbench => workbench.id
		));
		this.globalCatalogHydrated = true;
		let changed = this.reconcileAuthoritativeProjectCatalog(catalog);
		changed = this.retainedWorkbenches.synchronizeGlobalRecords(
			catalog.workbenches,
			record => {
				const worktreePath = getProjectFolderPath(URI.revive(record.folderUri));
				return !!this.getInstanceByPath(worktreePath) ||
					this.pendingWorkbenchAdoptions.has(this.toPathKey(worktreePath));
			}
		) || changed;
		if (this.pendingSessionOverlays) {
			for (const overlay of this.pendingSessionOverlays) {
				changed = !!this.retainedWorkbenches.update(
					overlay.workbenchId,
					{
						desiredState: overlay.desiredState,
						lastActiveAt: overlay.lastActiveAt,
					}
				) || changed;
			}
			this.pendingSessionOverlays = undefined;
		}
		for (const instance of this.instancesById.values()) {
			if (!instance.projectId) {
				instance.retainedWorkbenchId = this.retainedWorkbenches.getByUri(
					URI.file(instance.worktreePath)
				)?.id;
			}
		}
		if (changed || pendingChanged) {
			this.emitState();
		}
	}

	private reconcileAuthoritativeProjectCatalog(
		catalog: ProjectCatalogSnapshot
	): boolean {
		const liveProjectIds = new Set(catalog.projects.map(project => project.id));
		const projectFolders: {
			readonly projectId: string;
			readonly folderUri: URI;
			readonly path?: string;
		}[] = catalog.projects.flatMap(project => [{
			projectId: project.id,
			folderUri: URI.revive(project.rootUri),
		}, ...(project.worktreeState === 'current'
			? project.worktrees.map(worktree => ({
				projectId: project.id,
				folderUri: URI.file(worktree.path),
				path: worktree.path,
			}))
			: [])]);
		const projectFoldersByPath = new Map(projectFolders.map(folder =>
			this.toProjectFolderEntry(folder)));
		this.projectCatalogSnapshot = {
			generation: (this.projectCatalogSnapshot?.generation ?? 0) + 1,
			liveProjectIds,
			projectFoldersByPath,
		};
		let changed = false;
		for (const instance of this.instancesById.values()) {
			const claimedProjectId = projectFoldersByPath.get(
				this.toPathKey(instance.worktreePath)
			)?.projectId;
			if (claimedProjectId) {
				changed ||= instance.projectId !== claimedProjectId ||
					instance.retainedWorkbenchId !== undefined;
				instance.projectId = claimedProjectId;
				instance.retainedWorkbenchId = undefined;
				continue;
			}
			if (!isHostedWorkspaceRestorable(instance) || !instance.projectId ||
				liveProjectIds.has(instance.projectId)) {
				continue;
			}
			const retained = this.retainedWorkbenches.retain(
				URI.file(instance.worktreePath),
				'loaded',
				instance.lastActiveAt
			);
			instance.projectId = undefined;
			instance.retainedWorkbenchId = retained.id;
			const key = this.toPathKey(instance.worktreePath);
			if (!this.pendingWorkbenchAdoptions.has(key)) {
				this.pendingWorkbenchAdoptions.set(key, {
					worktreePath: instance.worktreePath,
					desiredState: 'loaded',
					lastActiveAt: instance.lastActiveAt,
					attempt: 0,
				});
			}
			changed = true;
		}
		return this.retainedWorkbenches.reconcileProjectPaths(
			projectFolders.map(folder => folder.folderUri)
		) || changed;
	}

	private retryPendingWorkbenchAdoptions(): void {
		for (const pending of this.pendingWorkbenchAdoptions.values()) {
			if (!pending.observedWorkbenchId) {
				void this.attemptPendingWorkbenchAdoption(pending.worktreePath);
			}
		}
	}

	private async attemptPendingWorkbenchAdoption(
		worktreePath: string
	): Promise<void> {
		const projectManager = this.navigationProjectManager;
		if (!projectManager?.ensureWorkbench) {
			return;
		}
		const key = this.toPathKey(worktreePath);
		const pending = this.pendingWorkbenchAdoptions.get(key);
		if (!pending || pending.running || pending.observedWorkbenchId) {
			return;
		}
		if (pending.timer) {
			this.browser.clearTimeout(pending.timer);
			pending.timer = undefined;
		}
		pending.running = true;
		try {
			await projectManager.ensureWorkbench(URI.file(worktreePath));
			this.pendingWorkbenchAdoptions.delete(key);
			if (projectManager.getCatalog) {
				this.handleGlobalCatalog(await projectManager.getCatalog());
			} else {
				this.emitState();
			}
		} catch (error) {
			pending.running = false;
			if (this.pendingWorkbenchAdoptions.get(key) !== pending) {
				return;
			}
			const delay = [1000, 5000, 30000][
				Math.min(pending.attempt++, 2)
			];
			this.logService.warn(
				`[hucode] Failed to adopt ${worktreePath}; retrying in ` +
				`${delay}ms: ${String(error)}`
			);
			pending.timer = this.browser.setTimeout(() => {
				pending.timer = undefined;
				void this.attemptPendingWorkbenchAdoption(worktreePath);
			}, delay);
			this.emitState();
		}
	}

	private async restorePersistedWorkbenches(
		persisted: IWebHucodeShellPersistedState | undefined,
		includeRetained = true,
		preserveCurrentActivation = false
	): Promise<void> {
		if (!persisted || this.initializationCancelled) {
			return;
		}
		const activationIntent = this.activationIntentGeneration;
		const retainedCandidates = (includeRetained
			? this.retainedWorkbenches.all
			: [])
			.filter(record => record.desiredState === 'loaded')
			.map(record => ({
				worktreePath: getProjectFolderPath(URI.revive(record.folderUri)),
				retainedWorkbenchId: record.id,
				lastActiveAt: record.lastActiveAt,
			}));
		const availableCandidates = await this.filterAvailableRestoreCandidates([
			...persisted.residentWorkspaces.filter(entry => !!entry.projectId),
			...retainedCandidates,
		].map(candidate => ({
			...candidate,
			// The user can close rows while a recovery restore waits.
			isRowOpen: this.closedWorkbenchRows.track(candidate.worktreePath),
		})));
		if (this.initializationCancelled) {
			return;
		}
		const hostedPaths = this.resolveHostedPaths(
			availableCandidates.map(candidate => candidate.worktreePath)
		);
		const candidates = hostedPaths
			? (await hostedPaths).map((worktreePath, index) => ({
				...availableCandidates[index],
				worktreePath,
			}))
			: availableCandidates;
		if (this.initializationCancelled) {
			return;
		}
		const plan = createHostedWorkbenchRestorePlan(
			candidates.filter(candidate => candidate.isRowOpen()),
			persisted.activeWorktreePath,
			this.restorePolicy,
			(a, b) =>
				this.toPathKey(a) === this.toPathKey(b));

		for (const candidate of plan.dormant) {
			if (this.getInstanceByPath(candidate.worktreePath)) {
				continue;
			}
			this.hostedWorkspaces.addInstance({
				instanceId: generateUuid(),
				projectId: candidate.projectId,
				retainedWorkbenchId: candidate.retainedWorkbenchId,
				worktreePath: candidate.worktreePath,
				state: 'dormant',
				visible: false,
				focused: false,
				lastActiveAt: candidate.lastActiveAt,
				lifecycleGeneration: 0,
				connectionGeneration: 0,
				loadWatchdogReplacements: 0,
			});
		}

		let activeInstance: IHostedIframeInstance | undefined;
		for (const [index, candidate] of plan.eager.entries()) {
			const existing = this.getInstanceByPath(candidate.worktreePath);
			if (existing) {
				if (index === 0) {
					activeInstance = existing;
				}
				continue;
			}
			const instance = this.createInstance(
				candidate.worktreePath,
				candidate.projectId,
				candidate.retainedWorkbenchId
			);
			instance.lastActiveAt = candidate.lastActiveAt;
			this.hostedWorkspaces.addInstance(instance);
			this.attachIframe(instance);
			if (index === 0) {
				activeInstance = instance;
			}
		}
		if (activeInstance && (!preserveCurrentActivation ||
			(!this.getActiveInstance() &&
				activationIntent === this.activationIntentGeneration))) {
			this.activateInstance(activeInstance);
		} else {
			this.emitState();
		}
	}

	private async filterAvailableRestoreCandidates(
		candidates: readonly {
			readonly worktreePath: string;
			readonly projectId?: string;
			readonly retainedWorkbenchId?: string;
			readonly lastActiveAt?: number;
			readonly isRowOpen: () => boolean;
		}[]
	): Promise<typeof candidates> {
		const available = [];
		for (const candidate of candidates) {
			if (this.initializationCancelled) {
				break;
			}
			let exists: boolean;
			try {
				exists = await this.folderAccess.exists(candidate.worktreePath);
			} catch {
				continue;
			}
			if (this.initializationCancelled) {
				break;
			}
			if (!candidate.isRowOpen()) {
				continue;
			}
			if (exists) {
				if (candidate.retainedWorkbenchId) {
					this.retainedWorkbenches.update(
						candidate.retainedWorkbenchId,
						{ folderStatus: undefined }
					);
				}
				available.push(candidate);
				continue;
			}
			if (candidate.retainedWorkbenchId) {
				this.retainedWorkbenches.update(candidate.retainedWorkbenchId, {
					desiredState: 'unloaded',
					folderStatus: 'missing',
				});
			}
		}
		return available;
	}

	private createInstance(
		worktreePath: string,
		projectId: string | undefined,
		retainedWorkbenchId?: string
	): IHostedIframeInstance {
		const instanceId = generateUuid();

		return {
			instanceId,
			projectId,
			retainedWorkbenchId,
			worktreePath,
			state: 'loading',
			iframe: this.createHostedIframe(instanceId, worktreePath, false),
			visible: false,
			focused: false,
			lifecycleGeneration: 0,
			connectionGeneration: 0,
			loadWatchdogReplacements: 0,
		};
	}

	private createHostedIframe(
		instanceId: string,
		worktreePath: string,
		visible: boolean
	): HTMLIFrameElement {
		this.rememberHostedPath(worktreePath);
		const iframe = this.browser.createIframe();
		iframe.className = 'hucode-omni-host-iframe';
		iframe.classList.toggle('hidden', !visible);
		iframe.title = worktreePath;
		iframe.dataset.hucodeHostedInstanceId = instanceId;
		iframe.src = this.toWorkbenchUrl(instanceId, worktreePath);
		return iframe;
	}

	private replaceReloadingIframe(
		instance: IHostedIframeInstance,
		connectionGeneration: number,
		expectedIframe: HTMLIFrameElement | undefined
	): boolean {
		if (!expectedIframe ||
			instance.pendingReloadConnectionGeneration !== connectionGeneration ||
			instance.iframe !== expectedIframe) {
			return false;
		}

		const replacement = this.replaceHostedIframe(
			instance,
			expectedIframe,
			instance.visible &&
			(instance.focused || this.browser.isIframeFocused(expectedIframe))
		);
		instance.pendingReloadIframe = replacement;
		instance.pendingReloadIframeReplaced = true;
		return true;
	}

	/**
	 * Swaps a fresh document for the same instance and URL into `current`'s
	 * position. The old document's connection and bootstrap identity are
	 * dropped so its late messages are ignored.
	 */
	private replaceHostedIframe(
		instance: IHostedIframeInstance,
		current: HTMLIFrameElement,
		restoreFocus: boolean
	): HTMLIFrameElement {
		const replacement = this.createHostedIframe(
			instance.instanceId,
			instance.worktreePath,
			instance.visible
		);
		instance.iframe = replacement;
		this.retireBootstrapDocument(instance);
		instance.bootstrapId = undefined;
		instance.bootstrapAttempt = undefined;
		this.disposeConnection(instance);
		current.replaceWith(replacement);
		if (restoreFocus) {
			this.focusIframe(instance);
		}
		this.armLoadWatchdog(instance);
		return replacement;
	}

	/**
	 * Starts the load deadline for a loading instance's current iframe,
	 * replacing any earlier deadline. A detached iframe does not load, so it
	 * is armed when it is attached instead.
	 */
	private armLoadWatchdog(instance: IHostedIframeInstance): void {
		this.clearLoadWatchdogTimer(instance);
		const iframe = instance.iframe;
		if (
			this._store.isDisposed ||
			this.shuttingDown ||
			this.versionMismatchBlocked ||
			instance.state !== 'loading' ||
			!iframe?.isConnected ||
			this.instancesById.get(instance.instanceId) !== instance
		) {
			return;
		}

		const connectionGeneration = instance.connectionGeneration;
		instance.loadWatchdog = {
			iframe,
			connectionGeneration,
			timer: this.browser.setTimeout(
				() => this.onLoadWatchdogExpired(
					instance,
					iframe,
					connectionGeneration
				),
				WebHucodeShellController.HOSTED_LOAD_WATCHDOG_TIMEOUT_MS
			),
		};
	}

	private clearLoadWatchdogTimer(instance: IHostedIframeInstance): void {
		if (instance.loadWatchdog) {
			this.browser.clearTimeout(instance.loadWatchdog.timer);
			instance.loadWatchdog = undefined;
		}
	}

	/**
	 * Re-arms a load whose deadline lapsed, or was refused, while a shutdown
	 * or unload claim held it, keeping the retry budget already spent. Only
	 * the shell accepting Ready creates a connection, and every swap drops
	 * it, so a loading instance without one has not connected since its last
	 * arming. An explicit reload still on its original document owns its
	 * load until it swaps in a replacement.
	 */
	private resumeLoadWatchdog(instance: IHostedIframeInstance): void {
		if (
			instance.loadWatchdog ||
			instance.pendingUnload ||
			instance.connection ||
			(instance.pendingReloadConnectionGeneration !== undefined &&
				!instance.pendingReloadIframeReplaced)
		) {
			return;
		}
		this.armLoadWatchdog(instance);
	}

	/** Ends watchdog supervision of the current load and its retry budget. */
	private disarmLoadWatchdog(instance: IHostedIframeInstance): void {
		this.clearLoadWatchdogTimer(instance);
		instance.loadWatchdogReplacements = 0;
	}

	/**
	 * Replaces an iframe that never connected, or marks the instance crashed
	 * once the retry budget is spent. Any sign that the load moved on since
	 * arming makes the expiry a no-op.
	 */
	private onLoadWatchdogExpired(
		instance: IHostedIframeInstance,
		iframe: HTMLIFrameElement,
		connectionGeneration: number
	): void {
		if (instance.loadWatchdog?.iframe === iframe) {
			instance.loadWatchdog = undefined;
		}
		if (
			this._store.isDisposed ||
			this.shuttingDown ||
			this.versionMismatchBlocked ||
			this.instancesById.get(instance.instanceId) !== instance ||
			instance.state !== 'loading' ||
			instance.iframe !== iframe ||
			!iframe.isConnected ||
			instance.connectionGeneration !== connectionGeneration ||
			instance.pendingUnload
		) {
			return;
		}

		const timeoutMs =
			WebHucodeShellController.HOSTED_LOAD_WATCHDOG_TIMEOUT_MS;
		const maxReplacements =
			WebHucodeShellController.HOSTED_LOAD_WATCHDOG_MAX_REPLACEMENTS;
		if (instance.loadWatchdogReplacements < maxReplacements) {
			const attempt = ++instance.loadWatchdogReplacements;
			this.logService.warn(
				`[hucode] Hosted workbench for ${instance.worktreePath} did ` +
				`not connect within ${timeoutMs} ms; replacing its iframe ` +
				`(attempt ${attempt} of ${maxReplacements}).`
			);
			// A document that never booted sends no Focus messages, so
			// `instance.focused` can be stale here; the shell document's
			// focus says whether the user is still on this workbench.
			const replacement = this.replaceHostedIframe(
				instance,
				iframe,
				instance.visible && this.browser.isIframeFocused(iframe)
			);
			// A stalled reload replacement stays part of that reload: its
			// markers follow the new iframe, and the next accepted Ready
			// settles them.
			if (instance.pendingReloadConnectionGeneration !== undefined) {
				instance.pendingReloadIframe = replacement;
				instance.pendingReloadIframeReplaced = true;
			}
			return;
		}

		this.markInstanceCrashed(instance);
		this.clearReloadMarkers(instance);
		this.disposeConnection(instance);
		this.retireBootstrapDocument(instance);
		instance.bootstrapId = undefined;
		instance.bootstrapAttempt = undefined;
		iframe.remove();
		instance.iframe = undefined;
		instance.loadWatchdogReplacements = 0;
		this.logService.warn(
			`[hucode] Hosted workbench for ${instance.worktreePath} did not ` +
			`connect after ${maxReplacements} iframe replacements; marking ` +
			'it crashed.'
		);
		this.emitState();
	}

	/**
	 * Records a failed load: the workbench becomes `crashed` and a retained
	 * record stops asking to be restored on the next page load.
	 */
	private markInstanceCrashed(instance: IHostedIframeInstance): void {
		instance.state = 'crashed';
		instance.hasUnsavedEdits = undefined;
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(instance.worktreePath)
		);
		if (retained) {
			this.retainedWorkbenches.update(
				retained.id,
				{ desiredState: 'unloaded' }
			);
		}
	}

	private activateInstance(instance: IHostedIframeInstance): void {
		instance.lifecycleGeneration = ++this.lifecycleGeneration;
		this.hostedWorkspaces.activateInstance(instance);
		const retained = this.retainedWorkbenches.getByUri(
			URI.file(instance.worktreePath)
		);
		if (retained) {
			this.retainedWorkbenches.update(retained.id, {
				desiredState: 'loaded',
				lastActiveAt: instance.lastActiveAt,
			});
		}
		for (const candidate of this.instancesById.values()) {
			const visible = candidate.instanceId === instance.instanceId;
			candidate.visible = visible;
			candidate.focused = visible ? candidate.focused : false;
			candidate.iframe?.classList.toggle('hidden', !visible);
		}
		this.emitState();
	}

	private removeInstance(instance: IHostedIframeInstance): void {
		const wasActive = this.activeInstanceId === instance.instanceId;
		const hadFocus = !!instance.iframe &&
			this.browser.isIframeFocused(instance.iframe);
		instance.state = 'unloaded';
		this.disarmLoadWatchdog(instance);
		this.clearReloadMarkers(instance);
		this.disposeConnection(instance);
		instance.iframe?.remove();
		this.hostedWorkspaces.removeInstance(instance);
		if (wasActive && !this.shuttingDown) {
			const next = getMostRecentHostedWorkspace(this.instancesById.values());
			if (next) {
				this.activateInstance(next);
				if (hadFocus) {
					// Removing the focused iframe leaves the page without focus.
					this.focusIframe(next);
				}
				return;
			}
		}
		this.emitState();
	}

	/**
	 * Unloads a hosted workbench and removes it once removal is certain.
	 *
	 * Concurrent requests for the same workbench share one handshake, one
	 * question to the user, and one outcome. The commit sits between the
	 * shell's checks and the removal, so without sharing two callers both pass
	 * the checks, both remove, the workbench is asked to shut down twice, and
	 * each caller then applies its own follow-up to a workbench the other has
	 * already disposed of differently. The disposition each caller wants is
	 * merged here and applied once, by the handshake that owns the claim.
	 */
	private unloadAndRemoveInstance(
		instance: IHostedIframeInstance,
		disposition: HostedUnloadDisposition,
		expectedConnectionGeneration?: number
	): Promise<boolean> {
		if (expectedConnectionGeneration !== undefined &&
			(instance.connectionGeneration !== expectedConnectionGeneration ||
				this.instancesById.get(instance.instanceId) !== instance)) {
			return Promise.resolve(false);
		}
		// A workbench that can still shut down late keeps what was asked of it.
		const pending = instance.pendingUnload;
		instance.pendingUnloadDisposition =
			pending || instance.timedOutLegacyUnload
				? strongestUnloadDisposition(
					instance.pendingUnloadDisposition ?? disposition,
					disposition
				)
				: disposition;
		if (pending) {
			return pending;
		}

		const unload = this.runUnload(
			instance,
			expectedConnectionGeneration
		).finally(() => {
			// A failed handshake still holds the claim, and a later request
			// may already have replaced it.
			if (instance.pendingUnload === unload) {
				instance.pendingUnload = undefined;
				this.resumeLoadWatchdog(instance);
			}
		});
		instance.pendingUnload = unload;
		return unload;
	}

	/**
	 * Runs one unload as its owner. A workbench that objects is removed only if
	 * the user wants that, and then without a second handshake.
	 *
	 * Every check here sits in the same synchronous step as the question or the
	 * removal it allows. A late answer of a single-phase workbench can remove the
	 * instance at any `await`, which completes this unload as well.
	 */
	private async runUnload(
		instance: IHostedIframeInstance,
		expectedConnectionGeneration?: number
	): Promise<boolean> {
		const lifecycleGeneration = instance.lifecycleGeneration;
		// A reload that is still being decided makes the instance look
		// pending-ready while its workbench can still refuse. Once it replaced
		// the iframe, this unload removes the replacement, also when the
		// replaced document asked for it.
		if (instance.pendingReload) {
			await instance.pendingReload;
			if (expectedConnectionGeneration !== undefined &&
				instance.connectionGeneration !== expectedConnectionGeneration) {
				return false;
			}
		}
		// Pending-ready workbenches close directly: a never-connected iframe
		// cannot hold unsaved state and is not listening yet, and the document
		// of a reloading one already shut down.
		//
		// Both phases address the connection captured here. A workbench that
		// connects part-way through would be asked to commit an unload it
		// never prepared, and would rightly refuse.
		const workbench = isHostedWorkspaceAvailable(instance) &&
			!isHostedWorkspacePendingReady(instance)
			? instance.connection?.workbench
			: undefined;
		const isSameDocument = this.captureDocument(instance);
		const isCurrent = () => isSameDocument() &&
			instance.lifecycleGeneration === lifecycleGeneration;
		if (!workbench) {
			// Without an `await`, so that an open right after this request
			// creates a new instance instead of reusing this one.
			if (isCurrent()) {
				this.removeUnloadedInstance(instance);
			}
			return !!instance.removedByUnload;
		}

		const handshake = this.runUnloadHandshake(
			instance,
			workbench,
			isCurrent
		);
		if (!this.shuttingDown) {
			this.showProgressUntil(handshake, 'close', instance);
		}
		const result = await handshake;
		if (result === 'shut-down') {
			// Even if it was activated meanwhile: there is no way back.
			if (isSameDocument()) {
				this.removeUnloadedInstance(instance);
			}
		} else if (result !== 'abandoned' && isCurrent()) {
			// The user answers last, so only another document makes the answer
			// outdated.
			if (
				await this.askToContinue(instance, 'close', result) &&
				isSameDocument()
			) {
				this.removeUnloadedInstance(instance);
			}
		}
		return !!instance.removedByUnload;
	}

	/**
	 * Asks a connected workbench to shut down. Resolves to `shut-down` once it
	 * did, or may have done so without an answer, and to `abandoned` if something
	 * newer than this request kept the commit from being sent. The caller has to
	 * check what changed before it acts on the result.
	 */
	private async runUnloadHandshake(
		instance: IHostedIframeInstance,
		workbench: IHucodeOmniWebWorkbenchClient,
		isCurrent: () => boolean
	): Promise<HostedObjection | 'shut-down' | 'abandoned'> {
		if (instance.timedOutLegacyUnload === workbench) {
			// It is still busy with an earlier request, which was the shutdown
			// itself and must not be repeated.
			return 'unresponsive';
		}
		// A workbench from before the handshake was split shuts itself down
		// during preparation, so for those there is nothing left to decide
		// afterwards and nothing to commit.
		const singlePhase = this.isSinglePhaseUnload(instance);
		const prepared = await this.prepareUnload(
			instance,
			workbench,
			singlePhase
		);
		if (prepared !== 'ready') {
			return prepared === 'vetoed' ? 'vetoed' : 'unresponsive';
		}
		if (singlePhase) {
			return 'shut-down';
		}
		// The workbench shuts down only once its removal is decided: a
		// preparation the shell abandons here leaves it running.
		if (!isCurrent()) {
			return 'abandoned';
		}
		return await this.commitUnload(instance, workbench) === 'refused'
			? 'vetoed'
			: 'shut-down';
	}

	/**
	 * Removes an instance and applies the strongest disposition requested for
	 * it, as one change of state.
	 */
	private removeUnloadedInstance(instance: IHostedIframeInstance): void {
		// Clear the shared unload before removal so a request arriving from
		// here on starts its own lifecycle operation.
		instance.pendingUnload = undefined;
		instance.removedByUnload = true;
		this.stateEmissionDeferrals++;
		try {
			this.removeInstance(instance);
			this.applyUnloadDisposition(
				instance,
				instance.pendingUnloadDisposition ?? 'shutdown'
			);
		} finally {
			this.endStateEmissionDeferral();
		}
	}

	/**
	 * Applies the outcome the callers of a completed unload agreed on. Every
	 * follow-up lives here so that a workbench several requests raced for
	 * ends up in one state rather than the last writer's.
	 */
	private applyUnloadDisposition(
		instance: IHostedIframeInstance,
		disposition: HostedUnloadDisposition
	): void {
		if (disposition === 'shutdown') {
			return; // teardown must not rewrite the restore set
		}

		if (disposition === 'suspend') {
			this.closedWorkbenchRows.markClosed(instance.worktreePath);
			this.hostedWorkspaces.addInstance({
				instanceId: generateUuid(),
				projectId: instance.projectId,
				retainedWorkbenchId: instance.retainedWorkbenchId,
				worktreePath: instance.worktreePath,
				state: 'dormant',
				visible: false,
				focused: false,
				lastActiveAt: instance.lastActiveAt,
				lifecycleGeneration: 0,
				connectionGeneration: 0,
				loadWatchdogReplacements: 0,
			});
			this.emitState();
			return;
		}

		this.applyTerminalUnloadDisposition(
			instance.worktreePath,
			disposition,
			instance.retainedWorkbenchId
		);
	}

	/**
	 * Applies a disposition that ends a workbench rather than parking it. No
	 * dormant placeholder may survive one: it would offer to restore a
	 * workbench the user closed or dismissed.
	 */
	private applyTerminalUnloadDisposition(
		worktreePath: string,
		disposition: 'unload' | 'dismiss',
		retainedWorkbenchId?: string
	): void {
		this.closedWorkbenchRows.markClosed(worktreePath);
		const dormant = this.getInstanceByPath(worktreePath);
		if (dormant?.state === 'dormant') {
			this.hostedWorkspaces.removeInstance(dormant);
		}
		// Resolve the record that belongs to the workbench, not whichever
		// record holds this path by the time the handshake ends. A record that
		// has since been dismissed leaves nothing to act on, which is the safe
		// answer; acting by path would instead unload or dismiss a record
		// somebody created for the same folder in the meantime.
		const retained = retainedWorkbenchId
			? this.retainedWorkbenches.getById(retainedWorkbenchId)
			: this.retainedWorkbenches.getByUri(URI.file(worktreePath));
		if (retained) {
			const pendingKey = this.toPathKey(worktreePath);
			const pending = this.pendingWorkbenchAdoptions.get(pendingKey);
			if (pending?.timer) {
				this.browser.clearTimeout(pending.timer);
			}
			this.pendingWorkbenchAdoptions.delete(pendingKey);
			if (disposition === 'dismiss') {
				this.retainedWorkbenches.dismiss(retained.id);
			} else {
				this.retainedWorkbenches.update(retained.id, {
					desiredState: 'unloaded',
				});
			}
		}
		this.emitState();
	}

	/** Whether the workbench predates the separate commit phase. */
	private isSinglePhaseUnload(instance: IHostedIframeInstance): boolean {
		return (instance.protocolVersion ?? 1) <
			HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION;
	}

	/**
	 * Asks a hosted workbench to prepare for unload. Preparation leaves the
	 * lifecycle service untouched, so the shell can still abandon the unload
	 * afterwards, and it fails closed: after a veto, a lost answer or a silence
	 * only the user can decide to go on. Its shutdown listeners do run, and
	 * not all of them are idempotent.
	 *
	 * A single-phase reload that times out does not claim the late answer:
	 * the claim removes the instance, and a reload replaces its iframe.
	 */
	private async prepareUnload(
		instance: IHostedIframeInstance,
		workbench: IHucodeOmniWebWorkbenchClient,
		singlePhase: boolean,
		reason?: 'reload'
	): Promise<HostedUnloadResult> {
		const answer = (
			singlePhase
				? workbench.prepareUnload()
				: workbench.prepareUnloadForCommit(
					reason,
					Date.now() +
					WebHucodeShellController.PREPARE_UNLOAD_TIMEOUT_MS -
					WebHucodeShellController.UNLOAD_ANSWER_MARGIN_MS
				)
		).then(
			ready => ready ? 'ready' as const : 'vetoed' as const,
			() => 'prepare-failed' as const
		);
		const result = await this.raceTimeout(
			answer,
			WebHucodeShellController.PREPARE_UNLOAD_TIMEOUT_MS
		);
		if (result === REQUEST_TIMEOUT) {
			const awaitsLateShutdown = singlePhase &&
				reason !== 'reload' &&
				instance.connection?.workbench === workbench;
			if (awaitsLateShutdown) {
				instance.timedOutLegacyUnload = workbench;
			}
			this.logService.warn(
				'[hucode] Hosted workbench did not answer the unload ' +
				`preparation for ${instance.worktreePath}.`
			);
			// The preparation cannot be called off, and the workbench being
			// kept is not the untouched one the caller assumes: its shutdown
			// listeners run whenever the answer finally arrives.
			void answer.then(late => {
				this.logService.warn(
					'[hucode] Hosted workbench unload preparation for ' +
					`${instance.worktreePath} completed (${late}) after the ` +
					'shell gave up on it; its shutdown listeners have run.'
				);
				// Protocol-v1 preparation is the shutdown itself. Once it
				// eventually succeeds, keeping the iframe would retain a dead
				// workbench. Only the exact connection asked to shut down may
				// remove the instance; a reloaded child must survive an old
				// connection's delayed answer. An unload that is pending by now,
				// for example because the user is still being asked, completes
				// with this removal.
				if (
					awaitsLateShutdown &&
					instance.timedOutLegacyUnload === workbench
				) {
					instance.timedOutLegacyUnload = undefined;
					if (
						late === 'ready' &&
						this.instancesById.get(instance.instanceId) ===
						instance &&
						instance.connection?.workbench === workbench
					) {
						this.removeUnloadedInstance(instance);
					}
				}
			});
			return 'prepare-timeout';
		}
		if (result === 'vetoed') {
			this.logService.info(
				'[hucode] Hosted workbench vetoed its unload for ' +
				`${instance.worktreePath}.`
			);
		}
		if (result === 'prepare-failed') {
			this.logService.warn(
				'[hucode] Hosted workbench unload preparation failed for ' +
				`${instance.worktreePath}.`
			);
		}
		return result;
	}

	/**
	 * Commits a prepared unload. This phase fails open: the request is
	 * irreversible and already sent, and preparation established that the
	 * workbench had no objection, so a silence or a lost reply says nothing
	 * about whether the workbench survived. Keeping its iframe would leave
	 * the page holding a workbench that has already gone. An answered
	 * refusal is different — the workbench is still running and said so.
	 */
	private async commitUnload(
		instance: IHostedIframeInstance,
		workbench: IHucodeOmniWebWorkbenchClient
	): Promise<HostedUnloadResult> {
		const result = await this.raceTimeout(
			workbench.commitUnload(
				Date.now() +
				WebHucodeShellController.COMMIT_UNLOAD_TIMEOUT_MS -
				WebHucodeShellController.UNLOAD_ANSWER_MARGIN_MS
			).then(
				committed => committed ? 'ready' as const : 'refused' as const,
				() => 'commit-failed' as const
			),
			WebHucodeShellController.COMMIT_UNLOAD_TIMEOUT_MS
		);
		if (result === REQUEST_TIMEOUT) {
			this.logService.warn(
				'[hucode] Hosted workbench did not confirm its unload commit ' +
				`for ${instance.worktreePath}; removing it anyway.`
			);
			return 'commit-timeout';
		}
		if (result === 'commit-failed') {
			this.logService.warn(
				'[hucode] Hosted workbench lost its connection during the ' +
				`unload commit for ${instance.worktreePath}; removing it ` +
				'anyway.'
			);
		}
		return result;
	}

	private async openFilesInInstance(
		instance: IHostedIframeInstance,
		request: INativeOpenFileRequest
	): Promise<boolean> {
		if (!await this.waitForInstanceReady(instance)) {
			return false;
		}

		const workbench = instance.connection?.workbench;
		if (!workbench) {
			return false;
		}

		const result = await this.raceTimeout(
			workbench.openFiles(request).catch(() => false),
			WebHucodeShellController.COMMAND_TIMEOUT_MS
		);
		return result === true;
	}

	private waitForInstanceReady(instance: IHostedIframeInstance): Promise<boolean> {
		return waitForHostedWorkspaceReady(
			instance,
			this.onDidChangeWindowState,
			WebHucodeShellController.READY_TIMEOUT_MS
		);
	}

	/**
	 * Runs a workbench command in an instance. Completed results
	 * also settle a pending `loading` state: success marks the workbench ready
	 * and failure marks it crashed. A command that was sent before a reload
	 * leaves that state untouched, so that the replacement's Ready remains
	 * authoritative.
	 */
	private async runCommandInInstance(
		instance: IHostedIframeInstance,
		commandId: string,
		args: readonly unknown[]
	): Promise<boolean | typeof COMMAND_DELIVERY_UNKNOWN> {
		const workbench = instance.connection?.workbench;
		if (!workbench) {
			return false;
		}
		const connectionGeneration = instance.connectionGeneration;

		const result = await this.raceTimeout<
			boolean | typeof COMMAND_DELIVERY_UNKNOWN
		>(
			workbench.runCommand(commandId, args).catch(
				() => COMMAND_DELIVERY_UNKNOWN
			),
			WebHucodeShellController.COMMAND_TIMEOUT_MS
		);
		if (result === REQUEST_TIMEOUT ||
			result === COMMAND_DELIVERY_UNKNOWN) {
			return COMMAND_DELIVERY_UNKNOWN;
		}

		if (
			instance.state === 'loading' &&
			instance.connectionGeneration === connectionGeneration &&
			instance.connection?.workbench === workbench &&
			instance.pendingReloadConnectionGeneration !== connectionGeneration
		) {
			this.disarmLoadWatchdog(instance);
			if (result) {
				this.hostedWorkspaces.markInstanceReady(instance);
			} else {
				this.markInstanceCrashed(instance);
			}
			this.emitState();
		}
		return result;
	}

	private raceTimeout<T>(
		promise: Promise<T>,
		timeoutMs: number
	): Promise<T | typeof REQUEST_TIMEOUT> {
		return new Promise(resolve => {
			const handle = this.browser.setTimeout(
				() => resolve(REQUEST_TIMEOUT),
				timeoutMs
			);
			void promise.then(value => {
				this.browser.clearTimeout(handle);
				resolve(value);
			});
		});
	}

	private focusIframe(instance: IHostedIframeInstance): void {
		if (!instance.iframe) {
			return;
		}
		this.browser.focusIframe(instance.iframe);
		this.browser.focusIframeContent(instance.iframe);
	}

	private attachIframes(surface: HTMLElement): void {
		for (const instance of this.instancesById.values()) {
			if (instance.iframe && instance.iframe.parentElement !== surface) {
				surface.append(instance.iframe);
				this.armLoadWatchdog(instance);
			}
		}
	}

	private attachIframe(instance: IHostedIframeInstance): void {
		const surface = this.hostSurfaceService.getSurface();
		if (surface && instance.iframe) {
			surface.append(instance.iframe);
			this.armLoadWatchdog(instance);
		}
	}

	private toWorkbenchUrl(instanceId: string, worktreePath: string): string {
		const workbenchUrl = new URL(
			this.hostedWorkbenchRoute,
			this.browser.origin
		);
		workbenchUrl.searchParams.set(
			'folder',
			toServerFolderUriPath(worktreePath)
		);
		workbenchUrl.searchParams.set('payload', JSON.stringify([
			['isHostedOmniWorkspace', 'true'],
			['hostedInstanceId', instanceId],
		]));
		return workbenchUrl.toString();
	}

	private toNormalWorkbenchUrl(worktreePath: string): string {
		const workbenchUrl = new URL(this.workbenchRoute, this.browser.origin);
		workbenchUrl.searchParams.set(
			'folder',
			toServerFolderUriPath(worktreePath)
		);
		return workbenchUrl.toString();
	}

	private getActiveInstance(): IHostedIframeInstance | undefined {
		return this.activeInstanceId
			? this.instancesById.get(this.activeInstanceId)
			: undefined;
	}

	private getAvailableActiveInstance(): IHostedIframeInstance | undefined {
		const instance = this.getActiveInstance();
		return instance && isHostedWorkspaceAvailable(instance)
			? instance
			: undefined;
	}

	private getInstanceByPath(
		worktreePath: string
	): IHostedIframeInstance | undefined {
		return this.hostedWorkspaces.getInstanceByPath(worktreePath);
	}

	private getAvailableInstanceByPath(
		worktreePath: string
	): IHostedIframeInstance | undefined {
		const instance = this.getInstanceByPath(worktreePath);
		return instance && isHostedWorkspaceAvailable(instance)
			? instance
			: undefined;
	}

	private getState(): IHucodeHostedWorkspaceState {
		return {
			...this.hostedWorkspaces.toState(),
			retainedWorkbenches: this.retainedWorkbenches.all,
			...(this.navigationProjectManager?.getCatalog
				? { workbenchCatalogHydrated: this.globalCatalogHydrated }
				: {}),
		};
	}

	private emitState(): void {
		if (this.stateEmissionDeferrals > 0) {
			this.stateEmissionPending = true;
			return;
		}
		this.hostedWorkspaces.setProjectsSidebarVisible(
			this.hostedWorkspaces.projectsSidebarVisible,
			hasLoadedHostedWorkspace(this.instancesById.values())
		);
		if (!this.shuttingDown && !this.pendingGlobalRestore &&
			(!this.navigationProjectManager?.getCatalog ||
				this.globalCatalogHydrated)) {
			const hostedPaths = Array.from(this.hostedPathsByKey.values()).flat();
			this.persistence.save({
				retainedWorkbenches: this.retainedWorkbenches.all.filter(
					workbench => !this.navigationProjectManager?.getCatalog ||
						this.globalWorkbenchIds.has(workbench.id)
				),
				pendingWorkbenchAdoptions: Array.from(
					this.pendingWorkbenchAdoptions.values(),
					pending => ({
						worktreePath: pending.worktreePath,
						desiredState: pending.desiredState,
						...(pending.lastActiveAt === undefined
							? {}
							: { lastActiveAt: pending.lastActiveAt }),
						...(pending.observedWorkbenchId === undefined
							? {}
							: {
								observedWorkbenchId:
									pending.observedWorkbenchId,
							}),
					})
				),
				residentWorkspaces: Array.from(this.instancesById.values())
					.filter(instance => !!instance.projectId &&
						instance.state !== 'unloaded' &&
						instance.state !== 'crashed')
					.map(instance => ({
						projectId: instance.projectId,
						worktreePath: instance.worktreePath,
						lastActiveAt: instance.lastActiveAt,
					})),
				activeWorktreePath: this.getActiveInstance()?.worktreePath,
				...(hostedPaths.length ? { hostedPaths } : {}),
			});
		}
		this._onDidChangeWindowState.fire({
			windowId: this.windowId,
			state: this.getState(),
		});
	}

	private toPathKey(path: string): string {
		return getProjectManagerPathComparisonKey(
			path,
			this.serverPathCaseSensitive
		);
	}

	private get instancesById(): Map<string, IHostedIframeInstance> {
		return this.hostedWorkspaces.instancesById;
	}

	private get activeInstanceId(): string | undefined {
		return this.hostedWorkspaces.activeInstanceId;
	}
}

function isHucodeOmniWebChildMessage(
	value: unknown
): value is HucodeOmniWebChildMessage {
	if (!value || typeof value !== 'object') {
		return false;
	}

	const message = value as {
		readonly type?: unknown;
		readonly instanceId?: unknown;
		readonly connectionBootstrap?: unknown;
		readonly buildIdentity?: unknown;
		readonly hostedShellProtocolVersion?: unknown;
		readonly hostedShellCapabilities?: unknown;
		readonly focused?: unknown;
	};
	if (typeof message.instanceId !== 'string' || !message.instanceId) {
		return false;
	}
	if (message.type === HucodeOmniWebChildMessageType.Ready) {
		return isHucodeOmniWebReadyMessageWireShape(message) &&
			typeof message.buildIdentity === 'string';
	}
	return message.type === HucodeOmniWebChildMessageType.Focus &&
		typeof message.focused === 'boolean';
}

/** Extracts a child-message target before validating its complete wire shape. */
function getHucodeOmniWebChildMessageTarget(value: unknown): {
	readonly type: HucodeOmniWebChildMessageType;
	readonly instanceId: string;
} | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const message = value as {
		readonly type?: unknown;
		readonly instanceId?: unknown;
	};
	if ((message.type !== HucodeOmniWebChildMessageType.Ready &&
		message.type !== HucodeOmniWebChildMessageType.Focus) ||
		typeof message.instanceId !== 'string' || !message.instanceId) {
		return undefined;
	}
	return { type: message.type, instanceId: message.instanceId };
}

/**
 * Validates required Ready-message fields while leaving the optional build
 * identity untyped for compatibility classification.
 */
function isHucodeOmniWebReadyMessageWireShape(
	value: unknown
): value is Omit<IHucodeOmniWebReadyMessage, 'buildIdentity'> & {
	readonly buildIdentity?: unknown;
} {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const message = value as {
		readonly type?: unknown;
		readonly instanceId?: unknown;
		readonly connectionBootstrap?: unknown;
		readonly hostedShellProtocolVersion?: unknown;
		readonly hostedShellCapabilities?: unknown;
	};
	return message.type === HucodeOmniWebChildMessageType.Ready &&
		typeof message.instanceId === 'string' && !!message.instanceId &&
		isHucodeOmniWebConnectionBootstrapMetadata(message) &&
		typeof message.hostedShellProtocolVersion === 'number' &&
		Array.isArray(message.hostedShellCapabilities);
}

function emptyState(): IHucodeHostedWorkspaceState {
	return createEmptyHostedWorkspaceState();
}

/**
 * Dependency-injected web shell service that wires the shell controller to the
 * serve-web environment configuration and host surface.
 */
export class WebHucodeShellService extends WebHucodeShellController {
	constructor(
		@IBrowserWorkbenchEnvironmentService
		environmentService: IBrowserWorkbenchEnvironmentService,
		@ICommandService commandService: ICommandService,
		@IHucodeWebOmniHostSurfaceService
		hostSurfaceService: IHucodeWebOmniHostSurfaceService,
		@IConfigurationService configurationService: IConfigurationService,
		@IFileService fileService: IFileService,
		@ILogService logService: ILogService,
		@IProjectManagerService projectManagerService: IProjectManagerService,
		@IDialogService dialogService: IDialogService,
		@IProgressService progressService: IProgressService,
	) {
		super({
			workbenchRoute: getHucodeOmniWorkbenchRoute(
				environmentService.options
			),
			hostedWorkbenchRoute: getHucodeOmniHostedWorkbenchRoute(
				environmentService.options
			),
			serverPathCaseSensitive: getHucodeServerPathCaseSensitive(
				environmentService.options
			),
			remoteAuthority: environmentService.remoteAuthority,
		}, commandService, hostSurfaceService, undefined,
			new SessionStorageWebHucodeShellPersistence(),
			configurationService.getValue<HucodeHostedWorkbenchRestorePolicy>(
				HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING
			) ?? 'active', createWebHucodeShellFolderAccess(
				environmentService.remoteAuthority,
				resource => fileService.stat(resource)
			), logService, projectManagerService,
			(operation, worktreePath, objection, token) =>
				confirmHostedOperation(
					dialogService,
					operation,
					worktreePath,
					objection,
					token
				),
			(operation, worktreePath, answered) => void progressService.withProgress({
				location: ProgressLocation.Notification,
				title: operation === 'reload'
					? localize('hostedWebReloadWaiting', "Waiting for the workbench '{0}' to reload...", basename(worktreePath))
					: localize('hostedWebCloseWaiting', "Waiting for the workbench '{0}' to close...", basename(worktreePath)),
				delay: ANSWER_PROGRESS_DELAY_MS,
			}, () => answered),
			folderPaths => getWebFoldersWithBackups(
				fileService,
				environmentService.userRoamingDataHome,
				folderPaths,
				environmentService.remoteAuthority
			));
	}
}

async function confirmHostedOperation(
	dialogService: IDialogService,
	operation: HostedOperation,
	worktreePath: string,
	objection: HostedObjection,
	token: CancellationToken
): Promise<boolean> {
	const name = basename(worktreePath);
	const { confirmed } = await dialogService.confirm({
		type: 'warning',
		...(objection === 'unresponsive'
			? {
				message: localize('hostedWebWorkbenchStalled', "The workbench '{0}' is not responding", name),
				detail: localize('hostedWebWorkbenchStalled.detail', "Your most recent unsaved changes may be lost if you continue.\n\n{0}", worktreePath),
			}
			: {
				message: operation === 'reload'
					? localize('confirmHostedWebReload', "Do you want to reload the workbench '{0}'?", name)
					: localize('confirmHostedWebClose', "Do you want to close the workbench '{0}'?", name),
				detail: localize('confirmHostedWebOperation.detail', "Unsaved changes may be lost if you continue.\n\n{0}", worktreePath),
			}),
		primaryButton: operation === 'reload'
			? localize({ key: 'confirmHostedWebReload.reload', comment: ['&& denotes a mnemonic'] }, "&&Reload Anyway")
			: localize({ key: 'confirmHostedWebClose.close', comment: ['&& denotes a mnemonic'] }, "&&Close Anyway"),
		custom: { buttonFocus: 1 }, // Cancel
		token,
	});
	return confirmed;
}

registerSingleton(
	IHucodeShellService,
	WebHucodeShellService,
	InstantiationType.Delayed
);
