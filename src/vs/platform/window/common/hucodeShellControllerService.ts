/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { HucodeOnboardingTarget, HucodeOnboardingOpenRequest, HucodeOnboardingOpenResult } from './hucodeOnboardingHandoff.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { Event } from '../../../base/common/event.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { UriComponents } from '../../../base/common/uri.js';
import {
	IChannel,
	IServerChannel,
	ProxyChannel,
} from '../../../base/parts/ipc/common/ipc.js';
import { localize } from '../../../nls.js';
import { createDecorator } from
	'../../instantiation/common/instantiation.js';
import {
	INativeOpenFileRequest,
	INativeRunActionInWindowRequest,
	INativeRunKeybindingInWindowRequest,
	IOmniRetainedWorkbench,
	IRectangle,
} from './window.js';

type HucodeHostedWorkbenchLifecycleState =
	| 'restore-pending'
	| 'loading'
	| 'active'
	| 'loaded'
	| 'dormant'
	| 'unloaded'
	| 'missing'
	| 'crashed';

interface IHucodeHostedWorkbenchInstance {
	readonly instanceId: string;
	readonly projectId?: string;
	readonly worktreePath: string;
	readonly state: HucodeHostedWorkbenchLifecycleState;
	readonly webContentsId?: number;
	readonly processId?: number;
	readonly visible: boolean;
	readonly focused: boolean;
	readonly lastActiveAt?: number;
	readonly hasUnsavedEdits?: boolean;
}

type ProjectSwitcherOmniSection = 'workbenches' | 'projects';

interface IHucodeHostedWorkspaceState {
	readonly activeInstanceId?: string;
	readonly projectsSidebarVisible: boolean;
	readonly projectSwitcherCanGoBack: boolean;
	readonly projectSwitcherCanGoForward: boolean;
	readonly projectSwitcherSectionOrder?:
	readonly ProjectSwitcherOmniSection[];
	readonly instances: readonly IHucodeHostedWorkbenchInstance[];
	readonly retainedWorkbenches?: readonly IOmniRetainedWorkbench[];
	readonly desktopOwnerships?: readonly IHucodeDesktopWorkbenchOwnershipState[];
}

interface IHucodeDesktopWorkbenchOwnershipState {
	readonly worktreePath: string;
	readonly location: 'this-omni' | 'another-omni' | 'regular';
	readonly windowId: number;
	readonly instanceId?: string;
	readonly phase: 'live' | 'recovering' | 'transferring';
}

interface IHucodeCompleteProjectCatalogEntry {
	readonly projectId: string;
	readonly folderUris: readonly UriComponents[];
}

interface IHucodeProjectFolderPromotion {
	readonly projectId: string;
	readonly folderUri: UriComponents;
}

type HucodeHostedWorkbenchRestorePolicy = 'active' | 'all' | 'none';

/** MessagePort channel exposing the privileged, owner-bound shell capability. */
export const HUCODE_SHELL_CONTROLLER_CHANNEL = 'hucodeShellController';

/** Desktop IPC request used only to acquire the bound shell capability port. */
export const HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL =
	'vscode:hucodeShellControllerPort';

/** Desktop IPC response carrying the bound shell capability port. */
export const HUCODE_SHELL_CONTROLLER_PORT_RESPONSE_CHANNEL =
	'vscode:hucodeShellControllerPortResult';

/** A privileged shell call could not be dispatched to a bound controller. */
export class HucodeShellControllerUnavailableError extends Error {
	constructor() {
		super(localize(
			'hucodeShellControllerUnavailable',
			'Desktop Omni shell capability is unavailable.'
		));
		this.name = 'HucodeShellControllerUnavailableError';
	}
}

/** A dispatched privileged shell call timed out with ambiguous delivery. */
export class HucodeShellControllerTimeoutError extends Error {
	constructor() {
		super(localize(
			'hucodeShellControllerTimeout',
			'Desktop Omni shell capability timed out after dispatch.'
		));
		this.name = 'HucodeShellControllerTimeoutError';
	}
}

/** Path-scoped preparation before a shell opens a folder standalone. */
export interface IHucodeStandaloneWorkspaceRequest {
	readonly folderUri: UriComponents;
	readonly retainedWorkbenchId?: string;
}

export type HucodeStandaloneWorkspaceOpenDisposition =
	'opened' | 'open-by-caller' | 'failed';

export const IHucodeShellControllerService =
	createDecorator<IHucodeShellControllerService>(
		'hucodeShellControllerService'
	);

/** Privileged operations available only to one bound Omni shell renderer. */
export interface IHucodeShellControllerService {
	readonly _serviceBrand: undefined;
	readonly supportsWorkspaceScreenshotOverlay: boolean;
	readonly onDidChangeState: Event<IHucodeHostedWorkspaceState>;

	/** Attempts automatic onboarding admission for this trusted shell. */
	admitOnboarding(): Promise<boolean>;
	/** Returns authoritative navigation state after earlier checkpoint operations settle. */
	readOnboarding(): Promise<string | undefined>;
	/** Reads the exact-folder handoff offer from authoritative profiles and owners. */
	inspectOnboardingTarget(worktreePath: string, profileId?: string): Promise<HucodeOnboardingTarget>;
	/** Opens under ownership admission, optionally saving an explicit profile association. */
	openOnboardingWorkbench(request: HucodeOnboardingOpenRequest): Promise<HucodeOnboardingOpenResult>;
	/** Persists a validated navigation checkpoint and waits for database acknowledgement. */
	checkpointOnboarding(record: string): Promise<void>;
	getState(): Promise<IHucodeHostedWorkspaceState>;
	/** Returns the given folders that have backed-up unsaved edits. */
	getWorkbenchesWithBackups(
		folderPaths: readonly string[]
	): Promise<readonly string[]>;
	/**
	 * Returns the path under which a new window finds the folder's unsaved
	 * edits. It can differ from the given one in letter case. Returns undefined
	 * when the folder's row was closed meanwhile, and callers must then not open
	 * the folder.
	 */
	getFolderPathToOpen(folderPath: string): Promise<string | undefined>;
	/**
	 * Focuses the hosted workbench of a folder, if any. Callers open the folder
	 * when this returns false, so it also returns true when the folder's row was
	 * closed in this window during the lookup.
	 */
	focusHostedWorkspaceByPath(
		worktreePath: string,
		projectId?: string
	): Promise<boolean>;
	/**
	 * Focuses the regular window of a folder, if any. Also returns true when the
	 * folder's row was closed meanwhile, like {@link focusHostedWorkspaceByPath}.
	 */
	focusNormalWindowByPath(worktreePath: string): Promise<boolean>;
	/** Opens a workspace, rejecting when it could not be opened. */
	openWorkspace(
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState>;
	/** Opens and focuses a workspace, rejecting when it could not be opened. */
	openAndFocusWorkspace(
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState>;
	/** Force-crashes one hosted renderer in an enabled desktop smoke test. */
	crashWorkspaceRendererForSmokeTest(instanceId: string): Promise<void>;
	suspendWorkspace(instanceId: string): Promise<IHucodeHostedWorkspaceState>;
	/**
	 * Retains and opens a folder, rejecting when it could not be opened. The
	 * folder then stays retained.
	 */
	retainAndOpenWorkbench(
		folderUri: UriComponents
	): Promise<IHucodeHostedWorkspaceState>;
	unloadRetainedWorkbench(
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState>;
	dismissRetainedWorkbench(
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState>;
	moveRetainedWorkbench(
		workbenchId: string,
		beforeWorkbenchId?: string
	): Promise<IHucodeHostedWorkspaceState>;
	setRetainedWorkbenchLabel(
		workbenchId: string,
		label: string | undefined
	): Promise<IHucodeHostedWorkspaceState>;
	reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
		projects: readonly IHucodeCompleteProjectCatalogEntry[]
	): Promise<IHucodeHostedWorkspaceState>;
	promoteRetainedWorkbenchProjectFolders(
		projectFolders: readonly IHucodeProjectFolderPromotion[]
	): Promise<IHucodeHostedWorkspaceState>;
	setHostedWorkbenchRestorePolicy(
		policy: HucodeHostedWorkbenchRestorePolicy
	): Promise<void>;
	openFilesInWorkspace(
		worktreePath: string,
		request: INativeOpenFileRequest,
		projectId?: string
	): Promise<boolean>;
	openFilesInActiveWorkspace(request: INativeOpenFileRequest): Promise<boolean>;
	closeWorkspace(instanceId?: string): Promise<IHucodeHostedWorkspaceState>;
	reopenWorkspaceInNormalWindow(instanceId: string): Promise<boolean>;
	prepareWorkspaceForStandaloneOpen(
		request: IHucodeStandaloneWorkspaceRequest
	): Promise<HucodeStandaloneWorkspaceOpenDisposition>;
	focusWorkspace(): Promise<void>;
	focusShell(): Promise<void>;
	setProjectsSidebarVisible(visible: boolean): Promise<void>;
	setProjectSwitcherNavigationState(
		canGoBack: boolean,
		canGoForward: boolean
	): Promise<void>;
	setProjectSwitcherSectionOrder(
		order: readonly ProjectSwitcherOmniSection[]
	): Promise<void>;
	runActionInWorkspace(
		request: INativeRunActionInWindowRequest
	): Promise<boolean>;
	runKeybindingInWorkspace(
		request: INativeRunKeybindingInWindowRequest
	): Promise<boolean>;
	triggerPasteInWorkspace(): Promise<boolean>;
	/**
	 * Reloads one active or loaded workbench. Without an id, it reloads the
	 * active workbench. An id that is gone or not loaded does nothing.
	 */
	reloadWorkspace(instanceId?: string): Promise<void>;
	toggleWorkspaceDevTools(): Promise<boolean>;
	layoutWorkspace(bounds: IRectangle): Promise<void>;
	captureWorkspaceScreenshot(
		rect?: IRectangle,
		quality?: number
	): Promise<VSBuffer | undefined>;
	setWorkspaceOverlayOcclusion(occluded: boolean): Promise<void>;
	/** Acquires Hucode's installation-wide editor migration writer lease. */
	acquireEditorMigrationWriterLease(operationId: string): Promise<boolean>;
	/** Checks that this bound shell connection still owns its writer lease. */
	validateEditorMigrationWriterLease(operationId: string): Promise<boolean>;
	/** Releases a writer lease held by this bound shell connection. */
	releaseEditorMigrationWriterLease(operationId: string): Promise<void>;
}

/** Exact remotely exposed surface of the privileged shell capability. */
export const HUCODE_SHELL_CONTROLLER_REMOTE_MEMBERS = Object.freeze([
	'onDidChangeState',
	'getState',
	'getWorkbenchesWithBackups',
	'getFolderPathToOpen',
	'focusHostedWorkspaceByPath',
	'focusNormalWindowByPath',
	'openWorkspace',
	'openAndFocusWorkspace',
	'crashWorkspaceRendererForSmokeTest',
	'suspendWorkspace',
	'retainAndOpenWorkbench',
	'unloadRetainedWorkbench',
	'dismissRetainedWorkbench',
	'moveRetainedWorkbench',
	'setRetainedWorkbenchLabel',
	'reconcileRetainedWorkbenchesWithCompleteProjectCatalog',
	'promoteRetainedWorkbenchProjectFolders',
	'setHostedWorkbenchRestorePolicy',
	'openFilesInWorkspace',
	'openFilesInActiveWorkspace',
	'closeWorkspace',
	'reopenWorkspaceInNormalWindow',
	'prepareWorkspaceForStandaloneOpen',
	'focusWorkspace',
	'focusShell',
	'setProjectsSidebarVisible',
	'setProjectSwitcherNavigationState',
	'setProjectSwitcherSectionOrder',
	'runActionInWorkspace',
	'runKeybindingInWorkspace',
	'triggerPasteInWorkspace',
	'reloadWorkspace',
	'toggleWorkspaceDevTools',
	'layoutWorkspace',
	'captureWorkspaceScreenshot',
	'setWorkspaceOverlayOcclusion',
	'inspectOnboardingTarget',
	'openOnboardingWorkbench',
	'readOnboarding',
	'admitOnboarding',
	'checkpointOnboarding',
	'acquireEditorMigrationWriterLease',
	'validateEditorMigrationWriterLease',
	'releaseEditorMigrationWriterLease',
] as const satisfies readonly (keyof IHucodeShellControllerService)[]);

type MissingShellControllerRemoteMember = Exclude<
	keyof IHucodeShellControllerService,
	typeof HUCODE_SHELL_CONTROLLER_REMOTE_MEMBERS[number] |
	'_serviceBrand' | 'supportsWorkspaceScreenshotOverlay'
>;
const shellControllerRemoteMembersAreExhaustive:
	MissingShellControllerRemoteMember extends never ? true : never = true;
void shellControllerRemoteMembersAreExhaustive;

const hucodeShellControllerRemoteMemberSet = new Set<string>(
	HUCODE_SHELL_CONTROLLER_REMOTE_MEMBERS
);

/** Creates a server channel that rejects inherited or undeclared members. */
export function createHucodeShellControllerServerChannel(
	service: IHucodeShellControllerService,
	disposables: DisposableStore
): IServerChannel {
	const channel = ProxyChannel.fromService(service, disposables);
	return {
		listen(context, event, arg) {
			if (event !== 'onDidChangeState') {
				throw new Error(`Event not found: ${event}`);
			}
			return channel.listen(context, event, arg);
		},
		call(context, command, args, cancellationToken) {
			if (command === 'onDidChangeState' ||
				!hucodeShellControllerRemoteMemberSet.has(command)) {
				return Promise.reject(new Error(`Method not found: ${command}`));
			}
			return channel.call(context, command, args, cancellationToken);
		},
	};
}

/** Creates the typed client for an owner-authenticated shell port. */
export function createHucodeShellControllerClient(
	channel: IChannel
): IHucodeShellControllerService {
	const remote = ProxyChannel.toService<IHucodeShellControllerService>(channel, {
		properties: new Map([
			['supportsWorkspaceScreenshotOverlay', true],
		]),
	});
	// Keep a concrete literal so Promise assimilation cannot synthesize a
	// remote `then` call, and so every argument mapping remains explicit.
	return {
		_serviceBrand: undefined,
		supportsWorkspaceScreenshotOverlay:
			remote.supportsWorkspaceScreenshotOverlay,
		onDidChangeState: remote.onDidChangeState,
		getState: () => remote.getState(),
		getWorkbenchesWithBackups: folderPaths =>
			remote.getWorkbenchesWithBackups(folderPaths),
		getFolderPathToOpen: folderPath =>
			remote.getFolderPathToOpen(folderPath),
		focusHostedWorkspaceByPath: (path, projectId) =>
			remote.focusHostedWorkspaceByPath(path, projectId),
		focusNormalWindowByPath: path => remote.focusNormalWindowByPath(path),
		openWorkspace: (path, projectId) =>
			remote.openWorkspace(path, projectId),
		openAndFocusWorkspace: (path, projectId) =>
			remote.openAndFocusWorkspace(path, projectId),
		crashWorkspaceRendererForSmokeTest: instanceId =>
			remote.crashWorkspaceRendererForSmokeTest(instanceId),
		suspendWorkspace: instanceId => remote.suspendWorkspace(instanceId),
		retainAndOpenWorkbench: folderUri =>
			remote.retainAndOpenWorkbench(folderUri),
		unloadRetainedWorkbench: workbenchId =>
			remote.unloadRetainedWorkbench(workbenchId),
		dismissRetainedWorkbench: workbenchId =>
			remote.dismissRetainedWorkbench(workbenchId),
		moveRetainedWorkbench: (id, beforeId) =>
			remote.moveRetainedWorkbench(id, beforeId),
		setRetainedWorkbenchLabel: (workbenchId, label) =>
			remote.setRetainedWorkbenchLabel(workbenchId, label),
		reconcileRetainedWorkbenchesWithCompleteProjectCatalog: projects =>
			remote.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(projects),
		promoteRetainedWorkbenchProjectFolders: projectFolders =>
			remote.promoteRetainedWorkbenchProjectFolders(projectFolders),
		setHostedWorkbenchRestorePolicy: policy =>
			remote.setHostedWorkbenchRestorePolicy(policy),
		openFilesInWorkspace: (path, request, projectId) =>
			remote.openFilesInWorkspace(path, request, projectId),
		openFilesInActiveWorkspace: request =>
			remote.openFilesInActiveWorkspace(request),
		closeWorkspace: instanceId => remote.closeWorkspace(instanceId),
		reopenWorkspaceInNormalWindow: instanceId =>
			remote.reopenWorkspaceInNormalWindow(instanceId),
		prepareWorkspaceForStandaloneOpen: request =>
			remote.prepareWorkspaceForStandaloneOpen(request),
		focusWorkspace: () => remote.focusWorkspace(),
		focusShell: () => remote.focusShell(),
		setProjectsSidebarVisible: visible =>
			remote.setProjectsSidebarVisible(visible),
		setProjectSwitcherNavigationState: (back, forward) =>
			remote.setProjectSwitcherNavigationState(back, forward),
		setProjectSwitcherSectionOrder: order =>
			remote.setProjectSwitcherSectionOrder(order),
		runActionInWorkspace: request => remote.runActionInWorkspace(request),
		runKeybindingInWorkspace: request =>
			remote.runKeybindingInWorkspace(request),
		triggerPasteInWorkspace: () => remote.triggerPasteInWorkspace(),
		reloadWorkspace: instanceId => remote.reloadWorkspace(instanceId),
		toggleWorkspaceDevTools: () => remote.toggleWorkspaceDevTools(),
		layoutWorkspace: bounds => remote.layoutWorkspace(bounds),
		captureWorkspaceScreenshot: (rect, quality) =>
			remote.captureWorkspaceScreenshot(rect, quality),
		setWorkspaceOverlayOcclusion: occluded =>
			remote.setWorkspaceOverlayOcclusion(occluded),
		inspectOnboardingTarget: (path, profileId) => remote.inspectOnboardingTarget(path, profileId),
		openOnboardingWorkbench: request => remote.openOnboardingWorkbench(request),
		readOnboarding: () => remote.readOnboarding(),
		admitOnboarding: () => remote.admitOnboarding(),
		checkpointOnboarding: record => remote.checkpointOnboarding(record),
		acquireEditorMigrationWriterLease: operationId =>
			remote.acquireEditorMigrationWriterLease(operationId),
		validateEditorMigrationWriterLease: operationId =>
			remote.validateEditorMigrationWriterLease(operationId),
		releaseEditorMigrationWriterLease: operationId =>
			remote.releaseEditorMigrationWriterLease(operationId),
	};
}
