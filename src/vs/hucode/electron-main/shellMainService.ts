/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createOnboardingAssociationCommit, resolveOnboardingWorkspaceIdentifier } from './onboarding/onboardingHandoff.js';
import { HucodeOnboardingTarget, HucodeOnboardingOpenRequest, HucodeOnboardingOpenResult } from '../../platform/window/common/hucodeOnboardingHandoff.js';
import { OnboardingMain } from './onboarding/onboardingMain.js';
import { IStorageMainService } from '../../platform/storage/electron-main/storageMainService.js';
import { VSBuffer } from '../../base/common/buffer.js';
import { DeferredPromise } from '../../base/common/async.js';
import { CancellationToken } from '../../base/common/cancellation.js';
import { Emitter, Event } from '../../base/common/event.js';
import {
	Disposable,
	DisposableMap,
	DisposableStore,
	toDisposable,
} from '../../base/common/lifecycle.js';
import { Client as MessagePortClient } from
	'../../base/parts/ipc/electron-main/ipc.mp.js';
import { validatedIpcMain } from
	'../../base/parts/ipc/electron-main/ipcMain.js';
import { MessageChannelMain } from 'electron';
import { basename } from '../../base/common/path.js';
import { isLinux } from '../../base/common/platform.js';
import { URI, UriComponents } from '../../base/common/uri.js';
import { localize } from '../../nls.js';
import { IBackupMainService } from
	'../../platform/backup/electron-main/backup.js';
import { IDialogMainService } from
	'../../platform/dialogs/electron-main/dialogMainService.js';
import { IEnvironmentMainService } from
	'../../platform/environment/electron-main/environmentMainService.js';
import { IConfigurationService } from
	'../../platform/configuration/common/configuration.js';
import { ILogService } from '../../platform/log/common/log.js';
import { ILifecycleMainService } from
	'../../platform/lifecycle/electron-main/lifecycleMainService.js';
import { IHucodeWindowUnloadRequest } from
	'../../platform/lifecycle/electron-main/hucodeWindowUnloadParticipant.js';
import { IProtocolMainService } from
	'../../platform/protocol/electron-main/protocol.js';
import { IProjectManagerMainService } from
	'../../platform/projectManager/electron-main/projectManager.js';
import { ProjectCatalogSnapshot } from
	'../../platform/projectManager/common/projectManager.js';
import {
	getProjectManagerPathComparisonKey,
	projectManagerPathsEqual,
} from
	'../../platform/projectManager/common/projectManagerState.js';
import { isSingleFolderWorkspaceIdentifier } from
	'../../platform/workspace/common/workspace.js';
import { IUserDataProfilesMainService } from
	'../../platform/userDataProfile/electron-main/userDataProfile.js';
import {
	ICodeWindow,
	UnloadReason,
} from '../../platform/window/electron-main/window.js';
import {
	INativeOpenFileRequest,
	INativeRunActionInWindowRequest,
	INativeRunKeybindingInWindowRequest,
	IRectangle,
} from '../../platform/window/common/window.js';
import { IWindowsMainService, OpenContext } from
	'../../platform/windows/electron-main/windows.js';
import { applyHucodeOmniWorkbenchMigrationToWindowState } from
	'../../platform/windows/electron-main/windowsStateHandler.js';
import {
	createHucodeWorkspaceUnavailableError,
	IHucodeCompleteProjectCatalogEntry,
	IHucodeHostedWorkspaceState,
	IHucodeHostedWorkspaceOwner,
	IHucodeProjectFolderPromotion,
	IHucodeShellWindowStateChange,
} from '../common/omniWindow.js';
import { ProjectSwitcherOmniSection } from
	'../common/projectSwitcher/projectSwitcherViewState.js';
import { IHucodeShellMainService } from './omniWindow.js';
import { findWindowOnWorkspaceOrFolder } from
	'../../platform/windows/electron-main/windowsFinder.js';
import { IBrowserViewMainService } from
	'../../platform/browserView/electron-main/browserViewMainService.js';
import { getHostedUnloadReason } from './hostedWorkbenchUnload.js';
import {
	IHostedUnresponsiveWorkbenchRequest,
	IHucodeHostedRestoreCandidate,
	ResidentHostedWorkspacesController,
} from './hostedWorkspacesController.js';
import { getHucodeFoldersWithBackups } from './workbenchBackups.js';
import { ensureHucodeHostedFolderInCatalog, findHucodeProjectWorktreeByPath } from './omniWorkspaceOpen.js';
import {
	HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING,
	HucodeHostedWorkbenchRestorePolicy,
	deserializeRetainedWorkbenches,
} from
	'../common/retainedWorkbench.js';
import { ShellControllerStore } from '../common/shellControllerStore.js';
import { createHucodeHostedNavigationSnapshotWithCatalog } from
	'../common/projectSwitcher/switchProjectWorktreeModel.js';
import {
	createBoundHucodeHostedShellFacade,
	createHucodeHostedShellServerChannel,
	HUCODE_HOSTED_SHELL_CHANNEL,
	HUCODE_HOSTED_SHELL_PORT_REQUEST_CHANNEL,
	HucodeHostedShellOperationOutcome,
	HucodeHostedShellOperationResult,
	IHucodeHostedShellBinding,
	IHucodeHostedShellDelegate,
	IHucodeHostedShellService,
} from '../../platform/window/common/hucodeHostedShellService.js';
import {
	acceptHucodeHostedShellPortRequest,
	bindHucodeHostedShellPortLifetime,
	IHucodeHostedShellPortConnection,
} from './hostedShellPortAcceptor.js';
import {
	createHucodeShellControllerServerChannel,
	HUCODE_SHELL_CONTROLLER_CHANNEL,
	HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL,
	IHucodeShellControllerService,
	IHucodeStandaloneWorkspaceRequest,
	type HucodeStandaloneWorkspaceOpenDisposition,
} from '../../platform/window/common/hucodeShellControllerService.js';
import {
	acceptHucodeShellControllerPortRequest,
	assertHucodeSmokeTestCrashEnabled,
	IHucodeShellControllerPortConnection,
	IHucodeShellControllerPortOwner,
	registerHucodeShellControllerOwnerLifecycle,
} from './shellControllerPortAcceptor.js';
import { bindEditorMigrationWriterLease, EditorMigrationWriterLeaseAuthority } from './migration/editorMigrationWriterLease.js';
import {
	admitHucodeRegularWorkbench,
	assertHucodeDesktopWorkspaceOpened,
	createHucodeDesktopOwnershipState,
	getHucodeDesktopRestoreArbitrationPaths,
	getHucodeDesktopWorkbenchPathOf,
	HucodeDesktopWorkbenchOwnershipCoordinator,
	HucodeRegularWindowOwnershipLifetimes,
	HucodeRegularWindowOwnershipReconciler,
	type HucodeDesktopWorkbenchRouteOutcome,
	type HucodeDesktopWorkbenchTransferOutcome,
	type HucodeDesktopWorkbenchTransferRecoveryOutcome,
	type IHucodeDesktopRestoreArbitrationSource,
	type IHucodeDesktopWorkbenchOwnership,
	type HucodeRegularWorkbenchAdmissionOutcome,
	type HucodeRegularWorkbenchOpenAttempt,
	resolveHucodeDesktopWorkbenchPath,
	resolveHucodeDesktopWorkbenchPaths,
	routeHucodeDesktopWorkspaceOpen,
	selectHucodeDesktopRestoreCandidates,
	transferHucodeDesktopWorkbenchToRegularWindow,
	validateHucodeDesktopHostedOwnership,
} from './desktopWorkbenchOwnership.js';

class HucodeRegularOpenAttemptError extends Error {
	constructor(
		readonly attempt: Exclude<
			HucodeRegularWorkbenchOpenAttempt<ICodeWindow>,
			{ readonly kind: 'committed' }
		>
	) {
		super('Regular workbench window did not commit its open.');
	}
}

/**
 * Main-process hosted workspace controller for Hucode Omni-windows.
 */
export class HucodeShellMainService extends Disposable
	implements IHucodeShellMainService {

	declare readonly _serviceBrand: undefined;
	readonly supportsWorkspaceScreenshotOverlay = true;

	getActiveHostedWorkspaceProfile(windowId: number) {
		return this.controllers.get(windowId)?.getActiveWorkspaceProfile();
	}

	private readonly _onDidChangeWindowState =
		this._register(new Emitter<IHucodeShellWindowStateChange>());
	readonly onDidChangeWindowState = this._onDidChangeWindowState.event;

	private readonly controllers: ShellControllerStore<
		ICodeWindow,
		ResidentHostedWorkspacesController
	>;
	private readonly trustedHostedWorkspaceProcessIds = new Map<number, number>();
	private readonly trustedHostedWorkspaceWebContentsIds =
		new Map<number, number>();
	private readonly hostedWorkspaceOwnersByWebContentsId = new Map<
		number,
		{ readonly windowId: number; readonly instanceId: string }
	>();
	private readonly hostedShellConnections = this._register(
		new DisposableMap<number>()
	);
	private readonly shellControllerConnections = this._register(
		new DisposableMap<number>()
	);
	private readonly ownershipCoordinator:
		HucodeDesktopWorkbenchOwnershipCoordinator;
	private readonly regularWindowOwnershipLifetimes:
		HucodeRegularWindowOwnershipLifetimes;
	private readonly regularWindowOwnershipReconciler:
		HucodeRegularWindowOwnershipReconciler<ICodeWindow>;
	private regularAdmissionId = 0;
	private ownershipBroadcastPending = false;
	private readonly onboarding: OnboardingMain;
	private readonly editorMigrationWriterLeaseAuthority = new EditorMigrationWriterLeaseAuthority();
	private globalCatalog: ProjectCatalogSnapshot | undefined;
	private readonly desktopWorkbenchMigrationSettled =
		new DeferredPromise<void>();
	private readonly pendingAdoptionRetries = new Map<string, {
		attempt: number;
		running?: boolean;
		timer?: ReturnType<typeof setTimeout>;
	}>();

	constructor(
		@IStorageMainService storageMainService: IStorageMainService,
		@IWindowsMainService private readonly windowsMainService: IWindowsMainService,
		@IProtocolMainService
		private readonly protocolMainService: IProtocolMainService,
		@IEnvironmentMainService
		private readonly environmentMainService: IEnvironmentMainService,
		@IUserDataProfilesMainService
		private readonly userDataProfilesMainService:
			IUserDataProfilesMainService,
		@ILogService
		private readonly logService: ILogService,
		@IBrowserViewMainService
		private readonly browserViewMainService: IBrowserViewMainService,
		@IConfigurationService
		private readonly configurationService: IConfigurationService,
		@IProjectManagerMainService
		private readonly projectManagerMainService: IProjectManagerMainService,
		@ILifecycleMainService
		private readonly lifecycleMainService: ILifecycleMainService,
		@IBackupMainService
		private readonly backupMainService: IBackupMainService,
		@IDialogMainService
		private readonly dialogMainService: IDialogMainService,
	) {
		super();
		this.lifecycleMainService.setHucodeWindowUnloadParticipant({
			unloadWindow: request => this.unloadHostedWorkbenches(request),
		});
		this.onboarding = new OnboardingMain(storageMainService.applicationStorage, () => this.logService.warn('Automatic onboarding skipped a malformed navigation record. Use Hucode: Open Onboarding to recover.'));
		this._register(this.windowsMainService.onDidDestroyWindow(window => this.onboarding.release(window.id)));
		this.ownershipCoordinator =
			new HucodeDesktopWorkbenchOwnershipCoordinator({
				onDidChange: () => this.scheduleOwnershipBroadcast(),
			});
		this.regularWindowOwnershipLifetimes = this._register(
			new HucodeRegularWindowOwnershipLifetimes(
				this.ownershipCoordinator
			)
		);
		this.regularWindowOwnershipReconciler = this._register(
			new HucodeRegularWindowOwnershipReconciler<ICodeWindow>(
				this.ownershipCoordinator,
				{
					getWorkspacePath: window => {
						const workspace = window.openedWorkspace;
						const resource = isSingleFolderWorkspaceIdentifier(workspace)
							? workspace.uri
							: workspace?.configPath;
						return resource?.scheme === 'file'
							? resource.fsPath
							: undefined;
					},
					isCurrent: window =>
						this.windowsMainService.getWindowById(window.id) ===
						window &&
						!!window.win &&
						!window.win.isDestroyed(),
				}
			)
		);

		this.controllers = this._register(new ShellControllerStore(
			windowId => this.windowsMainService.getWindowById(windowId),
			(windowId, window) => this.createController(windowId, window),
			Event.map(
				this.windowsMainService.onDidDestroyWindow,
				window => window.id
			)
		));
		this._register(this.projectManagerMainService.onDidChangeCatalog(catalog => {
			this.globalCatalog = catalog;
			this.synchronizeControllerCatalogs(catalog);
			this.retryPendingWorkbenchAdoptions();
		}));
		this._register(toDisposable(() => {
			for (const retry of this.pendingAdoptionRetries.values()) {
				if (retry.timer) {
					clearTimeout(retry.timer);
				}
			}
			this.pendingAdoptionRetries.clear();
		}));
		void this.loadAndMigrateDesktopWorkbenchCatalog()
			.then(catalog => {
				this.globalCatalog = catalog;
				this.synchronizeControllerCatalogs(catalog);
			}, error => this.logService.warn(
				`[hucode] Global workbench catalog is unavailable: ${String(error)}`
			))
			.finally(() => this.desktopWorkbenchMigrationSettled.complete());

		const onHostedShellPortRequest = (
			event: Electron.IpcMainEvent,
			nonce: unknown
		) => this.acceptHostedShellPort(event, nonce);
		validatedIpcMain.on(
			HUCODE_HOSTED_SHELL_PORT_REQUEST_CHANNEL,
			onHostedShellPortRequest
		);
		this._register(toDisposable(() => validatedIpcMain.removeListener(
			HUCODE_HOSTED_SHELL_PORT_REQUEST_CHANNEL,
			onHostedShellPortRequest
		)));

		const onShellControllerPortRequest = (
			event: Electron.IpcMainEvent,
			nonce: unknown
		) => this.acceptShellControllerPort(event, nonce);
		validatedIpcMain.on(
			HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL,
			onShellControllerPortRequest
		);
		this._register(toDisposable(() => validatedIpcMain.removeListener(
			HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL,
			onShellControllerPortRequest
		)));
		this._register(this.windowsMainService.onDidDestroyWindow(window =>
			this.shellControllerConnections.deleteAndDispose(window.id)
		));
		for (const window of this.windowsMainService.getWindows()) {
			this.regularWindowOwnershipLifetimes.add(window);
			this.reconcileRegularWindowOwnership(window);
		}
		this._register(this.windowsMainService.onDidOpenWindow(window =>
			this.regularWindowOwnershipLifetimes.add(window)
		));
		this._register(this.windowsMainService.onDidSignalReadyWindow(window =>
			this.reconcileRegularWindowOwnership(window)
		));
		this._register(this.windowsMainService.onDidDestroyWindow(window =>
			this.ownershipCoordinator.releaseOwners(owner =>
				owner.windowId === window.id
			)
		));
	}

	/** Reconciles one window's regular ownership in the background. */
	private reconcileRegularWindowOwnership(window: ICodeWindow): void {
		this.regularWindowOwnershipReconciler.reconcile(window).catch(error =>
			this.logService.warn(
				'[HucodeShellMainService] Failed to reconcile regular window ' +
				`ownership for window ${window.id}: ${error}`
			)
		);
	}

	/** Reconciles every window, resolving first and applying in one turn. */
	private reconcileAllRegularWindowOwnership(): Promise<void> {
		return this.regularWindowOwnershipReconciler.reconcileAll(
			this.windowsMainService.getWindows()
		);
	}

	isTrustedHostedWorkspaceRequest(
		processId: number,
		webContentsId?: number
	): boolean {
		return this.trustedHostedWorkspaceProcessIds.has(processId) ||
			(typeof webContentsId === 'number' &&
				this.trustedHostedWorkspaceWebContentsIds.has(webContentsId));
	}

	async openRegularWorkbenchWithAdmission(
		workbenchPath: string,
		request: {
			readonly filesToOpen?: INativeOpenFileRequest;
			readonly forceStandalone?: boolean;
			openRegularWindow(): Promise<
				HucodeRegularWorkbenchOpenAttempt<ICodeWindow>
			>;
		}
	): Promise<HucodeRegularWorkbenchAdmissionOutcome<ICodeWindow>> {
		await this.reconcileAllRegularWindowOwnership();
		for (const window of this.windowsMainService.getWindows()
			.filter(candidate => candidate.isOmniWindow)) {
			await this.getOrCreateController(window.id).ensureRestored();
		}
		const pendingOwner = {
			kind: 'regular' as const,
			windowId: -(++this.regularAdmissionId),
		};
		// The admission resolves the path itself, at each reservation attempt.
		return admitHucodeRegularWorkbench({
			coordinator: this.ownershipCoordinator,
			path: workbenchPath,
			pendingOwner,
			openRegularWindow: request.openRegularWindow,
			resolveCurrent: ownership => this.resolveRegularAdmissionOwner(
				ownership,
				request
			),
			showPendingOwner: ownership => this.showPendingHostedOwner(ownership),
		});
	}

	private async resolveRegularAdmissionOwner(
		ownership: IHucodeDesktopWorkbenchOwnership,
		request: {
			readonly filesToOpen?: INativeOpenFileRequest;
			readonly forceStandalone?: boolean;
			openRegularWindow(): Promise<
				HucodeRegularWorkbenchOpenAttempt<ICodeWindow>
			>;
		}
	): Promise<
		HucodeRegularWorkbenchAdmissionOutcome<ICodeWindow> |
		{ readonly kind: 'stale' | 'retry' }
	> {
		const owner = ownership.owner;
		if (owner.kind === 'regular') {
			const window = this.windowsMainService.getWindowById(owner.windowId);
			if (!window || window.isOmniWindow) {
				return { kind: 'stale' };
			}
			window.focus();
			if (request.filesToOpen) {
				window.sendWhenReady(
					'vscode:openFiles',
					CancellationToken.None,
					request.filesToOpen
				);
			}
			return {
				kind: 'focused-regular',
				value: window,
				filesDelivered: !!request.filesToOpen,
				payloadDisposition: request.filesToOpen
					? 'delivered'
					: 'preserve',
			};
		}

		const controller = this.controllers.get(owner.windowId);
		if (!controller) {
			return { kind: 'stale' };
		}
		const instance = validateHucodeDesktopHostedOwnership(
			this.ownershipCoordinator,
			ownership,
			controller.getState().instances
		);
		if (!instance) {
			return { kind: 'stale' };
		}
		if (request.forceStandalone) {
			return this.transferHostedAdmissionToRegular(
				controller,
				instance.instanceId,
				instance.projectId,
				ownership,
				request.openRegularWindow
			);
		}

		const route = await this.routeWorkspaceOpen(
			owner.windowId,
			ownership.displayPath
		);
		if (route.kind === 'failed') {
			return {
				...route,
				payloadDisposition: 'preserve',
			};
		}
		if (route.kind === 'superseded') {
			return { kind: 'retry' };
		}
		const window = this.windowsMainService.getWindowById(
			route.ownership.owner.windowId
		);
		if (!window) {
			return { kind: 'stale' };
		}
		let filesDelivered = false;
		if (request.filesToOpen) {
			filesDelivered = await this.deliverFilesToRoute(
				route,
				request.filesToOpen
			);
		}
		return {
			kind: route.kind === 'focused-regular'
				? 'focused-regular'
				: 'focused-hosted',
			value: window,
			filesDelivered,
			payloadDisposition: request.filesToOpen
				? filesDelivered ? 'delivered' : 'preserve'
				: 'preserve',
		};
	}

	/** Accepts a sender-derived hosted-shell capability request. */
	private acceptHostedShellPort(
		event: Electron.IpcMainEvent,
		nonce: unknown
	): void {
		acceptHucodeHostedShellPortRequest({
			ownersByWebContentsId:
				this.hostedWorkspaceOwnersByWebContentsId,
			getController: windowId => this.controllers.get(windowId),
			connections: this.hostedShellConnections,
			createConnection: (controller, binding) =>
				this.createHostedShellPortConnection(controller, binding),
			logRefusal: reason => this.logService.debug(
				'[HucodeShellMainService] Refused hosted shell port: ' + reason
			),
			logFailure: error => this.logService.warn(
				'[HucodeShellMainService] Failed to transfer hosted shell port: ' +
				`${error}`
			),
		}, event, nonce);
	}

	/** Creates and owns the MessagePort connection for one bound instance. */
	private createHostedShellPortConnection(
		controller: ResidentHostedWorkspacesController,
		binding: IHucodeHostedShellBinding
	): IHucodeHostedShellPortConnection {
		const connection = new DisposableStore();
		const { port1, port2 } = new MessageChannelMain();
		let portTransferred = false;
		connection.add(toDisposable(() => {
			if (!portTransferred) {
				port2.close();
			}
		}));
		connection.add(bindHucodeHostedShellPortLifetime(
			port1,
			() => controller.releaseHostedShellBinding(binding)
		));
		const client = connection.add(new MessagePortClient(
			port1,
			`hucodeHostedDesktop:${binding.instanceId}`
		));
		client.registerChannel(
			HUCODE_HOSTED_SHELL_CHANNEL,
			createHucodeHostedShellServerChannel(
				this.createHostedShellFacade(controller, binding),
				connection
			)
		);
		return Object.assign(connection, {
			transferPort: port2,
			markTransferred: () => portTransferred = true,
		});
	}

	/** Exposes only operations scoped to the supplied hosted-shell binding. */
	private createHostedShellFacade(
		controller: ResidentHostedWorkspacesController,
		binding: IHucodeHostedShellBinding
	): IHucodeHostedShellService {
		const delegate: IHucodeHostedShellDelegate = {
			onDidChangeState: Event.any(
				Event.map(
					Event.any<unknown>(
						Event.filter(this.onDidChangeWindowState, change =>
							change.windowId === binding.windowId),
						controller.onDidChangeOwnerWindowFocus
					),
					() => controller.getHostedShellAuthorityState(binding)
				),
				// Comes with every frame of a resize, so for its own instance
				// only and without reading any other workbench.
				Event.map(
					Event.filter(controller.onDidChangeWindowGeometry,
						instanceId => instanceId === binding.instanceId),
					() => controller.getHostedShellSelfState(binding)
				)
			),
			getState: async () =>
				controller.getHostedShellAuthorityState(binding),
			getNavigationSnapshot: async () =>
				createHucodeHostedNavigationSnapshotWithCatalog(
					() => controller.getState(),
					isLinux,
					() => this.projectManagerMainService.getProjects(),
					error => this.logService.warn(
						'[hucode] Hosted navigation catalog is unavailable; ' +
						`using lifecycle-only state: ${String(error)}`
					)
				),
			notifyReady: async current => {
				controller.notifyHostedShellReady(current);
			},
			publishAppearance: async (current, appearance) =>
				controller.publishHostedShellAppearance(current, appearance),
			publishUnsavedEdits: async (current, unsaved) =>
				controller.publishHostedShellUnsavedEdits(current, unsaved),
			closeSelf: async current =>
				await controller.closeHostedShellSelf(current, true) ||
				this.getKeptHostedShellOutcome(controller, current),
			reopenSelfInNormalWindow: current =>
				this.reopenHostedShellSelf(controller, current),
			reloadSelf: async current =>
				controller.reloadHostedShellSelf(current),
			focusSelf: async (current, options) =>
				controller.focusHostedShellSelf(current, options),
			focusShell: async current =>
				controller.focusShellFromHosted(current),
			requestShellAction: async (current, action) =>
				controller.runHostedShellAction(current, action),
			navigateToFolder: (current, request, authorization) =>
				controller.navigateHostedShellToFolder(
					current,
					request,
					authorization
				),
			triggerPasteInSelf: async current =>
				controller.triggerPasteInHostedShellSelf(current),
			captureSelfScreenshot: (current, rect, quality) =>
				controller.captureHostedShellSelfScreenshot(
					current,
					rect,
					quality
				),
		};
		return createBoundHucodeHostedShellFacade(binding, delegate);
	}

	/** Reopens only the workspace identified by the bound capability. */
	private async reopenHostedShellSelf(
		controller: ResidentHostedWorkspacesController,
		binding: IHucodeHostedShellBinding
	): Promise<HucodeHostedShellOperationResult> {
		if (controller.getHostedShellAuthorityState(binding).disposed) {
			return false;
		}
		const outcome = await this.transferHostedWorkspaceToRegular(
			controller,
			binding.instanceId,
			() => controller.closeHostedShellSelf(binding)
		);
		return outcome === 'vetoed'
			? this.getKeptHostedShellOutcome(controller, binding)
			: outcome === 'transferred';
	}

	/**
	 * Outcome of a request that left its workbench running, for example because
	 * the user cancelled. Nothing is wrong with the connection, so the request
	 * must not read as unavailable.
	 */
	private getKeptHostedShellOutcome(
		controller: ResidentHostedWorkspacesController,
		binding: IHucodeHostedShellBinding
	): HucodeHostedShellOperationResult {
		return controller.getHostedShellAuthorityState(binding).disposed
			? false
			: HucodeHostedShellOperationOutcome.Superseded;
	}

	/** Accepts a privileged port only from an Omni shell's owner renderer. */
	private acceptShellControllerPort(
		event: Electron.IpcMainEvent,
		nonce: unknown
	): void {
		acceptHucodeShellControllerPortRequest({
			resolveOwner: sender => this.resolveShellControllerPortOwner(sender),
			connections: this.shellControllerConnections,
			createConnection: owner =>
				this.createShellControllerPortConnection(owner),
			logRefusal: reason => this.logService.debug(
				'[HucodeShellMainService] Refused shell controller port: ' +
				reason
			),
			logFailure: error => this.logService.warn(
				'[HucodeShellMainService] Failed to transfer shell controller ' +
				`port: ${error}`
			),
		}, event, nonce);
	}

	private resolveShellControllerPortOwner(
		sender: Electron.WebContents
	): IHucodeShellControllerPortOwner | undefined {
		const window = this.windowsMainService.getWindowByWebContents(sender);
		if (!window?.isOmniWindow ||
			window.win?.webContents.id !== sender.id) {
			return undefined;
		}
		return { windowId: window.id, webContentsId: sender.id };
	}

	/** Creates one owner-bound privileged port and its reload/crash cleanup. */
	private createShellControllerPortConnection(
		owner: IHucodeShellControllerPortOwner
	): IHucodeShellControllerPortConnection {
		const window = this.windowsMainService.getWindowById(owner.windowId);
		const webContents = window?.win?.webContents;
		if (!window?.isOmniWindow || !webContents ||
			webContents.id !== owner.webContentsId || webContents.isDestroyed()) {
			throw new Error('Omni shell owner is no longer available.');
		}

		const connection = new DisposableStore();
		const disposeConnection = () =>
			this.shellControllerConnections.deleteAndDispose(owner.windowId);
		connection.add(registerHucodeShellControllerOwnerLifecycle(
			webContents,
			disposeConnection
		));

		const { port1, port2 } = new MessageChannelMain();
		let portTransferred = false;
		connection.add(toDisposable(() => {
			if (!portTransferred) {
				port2.close();
			}
		}));
		const client = connection.add(new MessagePortClient(
			port1,
			`hucodeShellController:${owner.windowId}`
		));
		client.registerChannel(
			HUCODE_SHELL_CONTROLLER_CHANNEL,
			createHucodeShellControllerServerChannel(
				this.createShellControllerFacade(owner.windowId, connection),
				connection
			)
		);
		return Object.assign(connection, {
			transferPort: port2,
			markTransferred: () => portTransferred = true,
		});
	}

	/** Maps the no-identity wire contract onto one authoritative shell window. */
	private createShellControllerFacade(
		windowId: number,
		connection: DisposableStore
	): IHucodeShellControllerService {
		const webContents = this.windowsMainService.getWindowById(windowId)?.win?.webContents;
		if (webContents) {
			const release = () => this.onboarding.release(windowId);
			webContents.on('render-process-gone', release);
			connection.add(toDisposable(() => webContents.removeListener('render-process-gone', release)));
		}
		const editorMigrationWriterLease = bindEditorMigrationWriterLease(this.editorMigrationWriterLeaseAuthority, windowId, connection);
		return {
			_serviceBrand: undefined,
			supportsWorkspaceScreenshotOverlay: true,
			onDidChangeState: Event.map(
				Event.filter(this.onDidChangeWindowState, change =>
					change.windowId === windowId),
				change => change.state
			),
			readOnboarding: () => this.onboarding.read(),
			admitOnboarding: () => this.onboarding.admit(windowId, () => {
				const window = this.windowsMainService.getWindowById(windowId);
				return !!window?.isOmniWindow && !this.environmentMainService.args['skip-welcome'] && !this.environmentMainService.extensionTestsLocationURI;
			}),
			inspectOnboardingTarget: (path, profileId) => this.inspectOnboardingTarget(path, profileId),
			openOnboardingWorkbench: request => this.openOnboardingWorkbench(windowId, request),
			checkpointOnboarding: record => this.onboarding.checkpoint(record),
			getState: () => this.getWindowState(windowId),
			getWorkbenchesWithBackups: folderPaths =>
				this.getWorkbenchesWithBackups(folderPaths),
			getFolderPathToOpen: folderPath =>
				this.getFolderPathToOpen(folderPath),
			// These searches intentionally span windows so existing workbenches are
			// reused instead of duplicated in the requesting shell.
			focusHostedWorkspaceByPath: async (path, projectId) => {
				const isRowOpen = this.getOrCreateController(windowId).trackOpenRequest(path);
				return await this.focusHostedWorkspaceByPathWithContinuation(path, projectId, isRowOpen) ===
					HucodeHostedShellOperationOutcome.Accepted || !isRowOpen();
			},
			focusNormalWindowByPath: async path => {
				const isRowOpen = this.getOrCreateController(windowId).trackOpenRequest(path);
				return await this.focusNormalWindowByPath(path, isRowOpen) || !isRowOpen();
			},
			openWorkspace: (path, projectId) =>
				this.openWorkspace(windowId, path, projectId),
			openAndFocusWorkspace: (path, projectId) =>
				this.openAndFocusWorkspace(windowId, path, projectId),
			crashWorkspaceRendererForSmokeTest: instanceId =>
				this.crashWorkspaceRendererForSmokeTest(windowId, instanceId),
			suspendWorkspace: instanceId =>
				this.suspendWorkspace(windowId, instanceId),
			retainAndOpenWorkbench: folderUri =>
				this.retainAndOpenWorkbench(windowId, folderUri),
			unloadRetainedWorkbench: workbenchId =>
				this.unloadRetainedWorkbench(windowId, workbenchId),
			dismissRetainedWorkbench: workbenchId =>
				this.dismissRetainedWorkbench(windowId, workbenchId),
			moveRetainedWorkbench: (id, beforeId) =>
				this.moveRetainedWorkbench(windowId, id, beforeId),
			setRetainedWorkbenchLabel: (workbenchId, label) =>
				this.setRetainedWorkbenchLabel(windowId, workbenchId, label),
			reconcileRetainedWorkbenchesWithCompleteProjectCatalog: projects =>
				this.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					windowId,
					projects
				),
			promoteRetainedWorkbenchProjectFolders: projectFolders =>
				this.promoteRetainedWorkbenchProjectFolders(
					windowId,
					projectFolders
				),
			setHostedWorkbenchRestorePolicy: policy =>
				this.setHostedWorkbenchRestorePolicy(windowId, policy),
			openFilesInWorkspace: (path, request, projectId) =>
				this.openFilesInWorkspace(windowId, path, request, projectId),
			openFilesInActiveWorkspace: request =>
				this.openFilesInActiveWorkspace(windowId, request),
			closeWorkspace: instanceId =>
				this.closeWorkspace(windowId, instanceId),
			reopenWorkspaceInNormalWindow: instanceId =>
				this.reopenWorkspaceInNormalWindow(windowId, instanceId),
			prepareWorkspaceForStandaloneOpen: request =>
				this.prepareWorkspaceForStandaloneOpen(windowId, request),
			focusWorkspace: () => this.focusWorkspace(windowId),
			focusShell: () => this.focusShell(windowId),
			setProjectsSidebarVisible: visible =>
				this.setProjectsSidebarVisible(windowId, visible),
			setProjectSwitcherNavigationState: (canGoBack, canGoForward) =>
				this.setProjectSwitcherNavigationState(
					windowId,
					canGoBack,
					canGoForward
				),
			setProjectSwitcherSectionOrder: order =>
				this.setProjectSwitcherSectionOrder(windowId, order),
			runActionInWorkspace: request =>
				this.runActionInWorkspace(windowId, request),
			runKeybindingInWorkspace: request =>
				this.runKeybindingInWorkspace(windowId, request),
			triggerPasteInWorkspace: () =>
				this.triggerPasteInWorkspace(windowId),
			reloadWorkspace: instanceId =>
				this.reloadWorkspace(windowId, instanceId),
			toggleWorkspaceDevTools: () =>
				this.toggleWorkspaceDevTools(windowId),
			layoutWorkspace: bounds => this.layoutWorkspace(windowId, bounds),
			captureWorkspaceScreenshot: (rect, quality) =>
				this.captureWorkspaceScreenshot(windowId, rect, quality),
			setWorkspaceOverlayOcclusion: occluded =>
				this.setWorkspaceOverlayOcclusion(windowId, occluded),
			acquireEditorMigrationWriterLease: editorMigrationWriterLease.acquire,
			validateEditorMigrationWriterLease: editorMigrationWriterLease.validate,
			releaseEditorMigrationWriterLease: editorMigrationWriterLease.release,
		};
	}

	/** Releases any hosted owner before the shell opens a path standalone. */
	private async prepareWorkspaceForStandaloneOpen(
		windowId: number,
		request: IHucodeStandaloneWorkspaceRequest
	): Promise<HucodeStandaloneWorkspaceOpenDisposition> {
		const folderUri = URI.revive(request.folderUri);
		if (!folderUri || folderUri.scheme !== 'file') {
			return 'failed';
		}
		const owner = await this.findHostedWorkspaceByPath(folderUri.fsPath);
		if (owner) {
			const controller = this.controllers.get(owner.windowId);
			if (!controller) {
				return 'failed';
			}
			return await this.transferHostedWorkspaceToRegular(
				controller,
				owner.instanceId,
				() => controller.closeWorkspace(owner.instanceId)
			) === 'transferred' ? 'opened' : 'failed';
		}
		if (await this.focusNormalWindowByPath(folderUri.fsPath)) {
			return 'opened';
		}
		if (request.retainedWorkbenchId) {
			const state = await this.unloadRetainedWorkbench(
				windowId,
				request.retainedWorkbenchId
			);
			const retained = state.retainedWorkbenches?.find(record =>
				record.id === request.retainedWorkbenchId
			);
			if (retained && retained.desiredState !== 'unloaded') {
				return 'failed';
			}
		}
		return 'open-by-caller';
	}

	private scheduleOwnershipBroadcast(): void {
		if (this.ownershipBroadcastPending) {
			return;
		}
		this.ownershipBroadcastPending = true;
		queueMicrotask(() => {
			this.ownershipBroadcastPending = false;
			for (const window of this.windowsMainService.getWindows()) {
				const controller = this.controllers.get(window.id);
				if (window.isOmniWindow && controller) {
					controller.notifyExternalStateChanged();
				}
			}
		});
	}

	private fireWindowState(
		windowId: number,
		state: IHucodeHostedWorkspaceState
	): void {
		this._onDidChangeWindowState.fire({
			windowId,
			state: this.withDesktopOwnershipState(windowId, state),
		});
	}

	private withDesktopOwnershipState(
		windowId: number,
		state: IHucodeHostedWorkspaceState
	): IHucodeHostedWorkspaceState {
		return {
			...state,
			desktopOwnerships: createHucodeDesktopOwnershipState(
				windowId,
				this.ownershipCoordinator.snapshot()
			),
		};
	}

	async getWindowState(windowId: number): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.ensureRestored();
		for (const worktreePath of controller.getPendingWorkbenchAdoptions()) {
			void this.attemptPendingWorkbenchAdoption(windowId, worktreePath);
		}
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async getWorkbenchesWithBackups(
		folderPaths: readonly string[]
	): Promise<readonly string[]> {
		return getHucodeFoldersWithBackups(this.backupMainService, folderPaths);
	}

	async getFolderPathToOpen(folderPath: string): Promise<string> {
		return folderPath;
	}

	async findHostedWorkspaceByPath(
		worktreePath: string
	): Promise<IHucodeHostedWorkspaceOwner | undefined> {
		return this.findHostedWorkspaceByPathInWindows(worktreePath);
	}

	private async findHostedWorkspaceByPathInWindows(
		worktreePath: string,
		excludedWindowId?: number
	): Promise<IHucodeHostedWorkspaceOwner | undefined> {
		await this.reconcileAllRegularWindowOwnership();
		const omniWindows = this.windowsMainService.getWindows()
			.filter(window => window.isOmniWindow)
			.toSorted((a, b) => b.lastFocusTime - a.lastFocusTime);
		for (const window of omniWindows) {
			const controller = this.getOrCreateController(window.id);
			await controller.ensureRestored();
		}

		// Resolve after the restore waits, right before the lookup.
		const lookup = this.ownershipCoordinator.lookup(
			await resolveHucodeDesktopWorkbenchPath(worktreePath)
		);
		if (lookup.kind === 'absent' ||
			lookup.ownership.owner.kind !== 'hosted' ||
			lookup.ownership.owner.windowId === excludedWindowId) {
			return undefined;
		}
		const owner = lookup.ownership.owner;
		const controller = this.controllers.get(owner.windowId);
		const instance = validateHucodeDesktopHostedOwnership(
			this.ownershipCoordinator,
			lookup.ownership,
			controller?.getState().instances ?? []
		);
		if (!instance) {
			return undefined;
		}

		return {
			windowId: owner.windowId,
			instanceId: owner.instanceId,
			projectId: instance.projectId,
			worktreePath: instance.worktreePath,
		};
	}

	async focusHostedWorkspaceByPath(
		worktreePath: string,
		projectId?: string
	): Promise<boolean> {
		return await this.focusHostedWorkspaceByPathWithContinuation(
			worktreePath,
			projectId,
			() => true
		) === HucodeHostedShellOperationOutcome.Accepted;
	}

	private async routeWorkspaceOpen(
		windowId: number,
		worktreePath: string,
		projectId?: string,
		canApply: () => boolean = () => true,
		beforeCreate?: (canApply: () => boolean) => Promise<void>
	): Promise<HucodeDesktopWorkbenchRouteOutcome> {
		const requestCanApply = canApply;
		try {
			const isRowOpen = this.getOrCreateController(windowId).trackOpenRequest(worktreePath);
			canApply = () => isRowOpen() && requestCanApply();
			await this.reconcileAllRegularWindowOwnership();
			for (const window of this.windowsMainService.getWindows()
				.filter(candidate => candidate.isOmniWindow)) {
				await this.getOrCreateController(window.id).ensureRestored();
			}
			if (!canApply()) {
				return { kind: 'superseded' };
			}

			return await routeHucodeDesktopWorkspaceOpen({
				coordinator: this.ownershipCoordinator,
				windowId,
				worktreePath,
				projectId,
				canApply,
				addFolderToCatalog: async path => {
					const target = await ensureHucodeHostedFolderInCatalog(
						this.projectManagerMainService,
						URI.file(path)
					);
					return {
						worktreePath: target.worktreePath,
						projectId: target.projectId,
						apply: () => {
							this.globalCatalog = target.catalog;
							this.synchronizeControllerCatalogs(this.globalCatalog);
						},
					};
				},
				openInRequestingWindow: (path, requestedProjectId) =>
					this.openInController(
						this.getOrCreateController(windowId),
						path,
						requestedProjectId,
						canApply,
						beforeCreate
					),
				focusRegularOwner: ownerWindowId => {
					const window = this.windowsMainService.getWindowById(
						ownerWindowId
					);
					if (!window || window.isOmniWindow) {
						return false;
					}
					window.focus();
					return true;
				},
				openHostedOwner: async (ownership, requestedProjectId) => {
					if (ownership.owner.kind !== 'hosted') {
						return false;
					}
					const controller = this.controllers.get(
						ownership.owner.windowId
					);
					const instance = validateHucodeDesktopHostedOwnership(
						this.ownershipCoordinator,
						ownership,
						controller?.getState().instances ?? []
					);
					if (!controller || !instance) {
						return false;
					}
					await this.openInController(
						controller,
						instance.worktreePath,
						requestedProjectId ?? instance.projectId,
						canApply
					);
					return true;
				},
				focusHostedOwner: ownership =>
					this.focusHostedOwnership(ownership),
				showPendingOwner: ownership =>
					this.showPendingHostedOwner(ownership),
			});
		} catch (error) {
			return canApply() ? { kind: 'failed', error } : { kind: 'superseded' };
		}
	}

	/** Opens an admitted workspace, throwing when its folder is missing. */
	private async openInController(
		controller: ResidentHostedWorkspacesController,
		worktreePath: string,
		projectId: string | undefined,
		canApply: () => boolean,
		beforeCreate?: (canApply: () => boolean) => Promise<void>
	): Promise<void> {
		const folderExists = await controller.openAdmittedWorkspace(
			worktreePath,
			projectId,
			canApply,
			canApply,
			beforeCreate
		);
		if (!folderExists && canApply()) {
			throw createHucodeWorkspaceUnavailableError(worktreePath);
		}
	}

	private focusHostedOwnership(
		ownership: IHucodeDesktopWorkbenchOwnership
	): void {
		if (ownership.owner.kind !== 'hosted') {
			return;
		}
		const window = this.windowsMainService.getWindowById(
			ownership.owner.windowId
		);
		const controller = this.controllers.get(ownership.owner.windowId);
		if (!window?.isOmniWindow || !controller) {
			return;
		}
		window.focus();
		controller.focusWorkspace();
	}

	/** Shows the prompt of a workbench that asks before it moves elsewhere. */
	private showPendingHostedOwner(
		ownership: IHucodeDesktopWorkbenchOwnership
	): void {
		const { owner } = ownership;
		if (owner.kind === 'hosted' && this.controllers.get(owner.windowId)
			?.showWorkspaceWaitingOnUser(owner.instanceId)) {
			this.windowsMainService.getWindowById(owner.windowId)?.focus();
			this.controllers.get(owner.windowId)?.focusWorkspace();
		}
	}

	private async focusHostedWorkspaceByPathWithContinuation(
		worktreePath: string,
		projectId: string | undefined,
		canApply: () => boolean,
		excludedWindowId?: number
	): Promise<HucodeHostedShellOperationOutcome> {
		const owner = await this.findHostedWorkspaceByPathInWindows(
			worktreePath,
			excludedWindowId
		);
		if (!owner) {
			return HucodeHostedShellOperationOutcome.Unavailable;
		}
		const outcome = await this.routeWorkspaceOpen(
			owner.windowId,
			owner.worktreePath,
			projectId ?? owner.projectId,
			canApply
		);
		if (outcome.kind === 'superseded') {
			return HucodeHostedShellOperationOutcome.Superseded;
		}
		return outcome.kind === 'failed'
			? HucodeHostedShellOperationOutcome.Rejected
			: HucodeHostedShellOperationOutcome.Accepted;
	}

	async focusNormalWindowByPath(
		worktreePath: string,
		canApply: () => boolean = () => true
	): Promise<boolean> {
		const [, path] = await Promise.all([
			this.reconcileAllRegularWindowOwnership(),
			resolveHucodeDesktopWorkbenchPath(worktreePath),
		]);
		const lookup = this.ownershipCoordinator.lookup(path);
		const owner = lookup.kind === 'current-owner' &&
			lookup.ownership.owner.kind === 'regular'
			? lookup.ownership.owner
			: undefined;
		const window = owner
			? this.windowsMainService.getWindowById(owner.windowId)
			: findWindowOnWorkspaceOrFolder(
				this.windowsMainService.getWindows()
					.filter(window => !window.isOmniWindow),
				URI.file(worktreePath)
			);
		if (!window || !canApply()) {
			return false;
		}

		window.focus();
		return true;
	}

	private async inspectOnboardingTarget(worktreePath: string, profileId?: string): Promise<HucodeOnboardingTarget> {
		await this.reconcileAllRegularWindowOwnership();
		for (const window of this.windowsMainService.getWindows()) {
			if (window.isOmniWindow) { await this.getOrCreateController(window.id).ensureRestored(); }
		}
		// Resolve after the restore waits and look up in the same turn.
		const path = await resolveHucodeDesktopWorkbenchPath(worktreePath);
		const alreadyOpen = this.ownershipCoordinator.lookup(path).kind !== 'absent';
		const canonical = path.canonicalPath;
		const workspace = await resolveOnboardingWorkspaceIdentifier(canonical);
		const associated = this.userDataProfilesMainService.getProfileForWorkspace(workspace);
		const imported = this.userDataProfilesMainService.profiles.find(profile => profile.id === profileId && !profile.isDefault && !profile.isTransient && !profile.isAgentsWindowProfile);
		return {
			worktreePath: canonical,
			alreadyOpen,
			associatedProfileId: associated?.id,
			associatedProfileName: associated?.name,
			importedProfile: imported ? { id: imported.id, name: imported.name } : undefined,
		};
	}

	private async openOnboardingWorkbench(windowId: number, request: HucodeOnboardingOpenRequest): Promise<HucodeOnboardingOpenResult> {
		const isRowOpen = this.getOrCreateController(windowId).trackOpenRequest(request.worktreePath);
		let associationSaved = false;
		let conflict = false;
		let created = false;
		const canonical = (
			await resolveHucodeDesktopWorkbenchPath(request.worktreePath)
		).canonicalPath;
		const beforeCreate = createOnboardingAssociationCommit(async canApply => {
			const workspace = await resolveOnboardingWorkspaceIdentifier(canonical);
			if (!canApply()) { return false; }
			const saved = await this.userDataProfilesMainService.setProfileForWorkspaceWithAcknowledgement(workspace, request.profileId, request.expectedProfileId);
			if (!saved) {
				conflict = true;
				throw new Error('The folder association or imported profile changed.');
			}
			associationSaved = request.profileId !== undefined;
			conflict = false;
			created = true;
			return true;
		});
		const outcome = await this.routeWorkspaceOpen(windowId, canonical, request.projectId, isRowOpen, beforeCreate);
		if (!isRowOpen() && (outcome.kind === 'failed' || outcome.kind === 'superseded')) { return { kind: 'dropped' }; }
		if (conflict) { return { kind: 'conflict' }; }
		if (outcome.kind === 'failed' || outcome.kind === 'superseded') {
			return { kind: 'failed', associationSaved, message: outcome.kind === 'failed' && outcome.error instanceof Error ? outcome.error.message : 'The workbench could not be opened.' };
		}
		return { kind: created ? 'opened' : 'alreadyOpen', associationSaved };
	}

	async openWorkspace(
		windowId: number,
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		assertHucodeDesktopWorkspaceOpened(
			await this.routeWorkspaceOpen(windowId, worktreePath, projectId)
		);
		return this.withDesktopOwnershipState(
			windowId,
			this.getOrCreateController(windowId).getState()
		);
	}

	async openAndFocusWorkspace(
		windowId: number,
		worktreePath: string,
		projectId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		assertHucodeDesktopWorkspaceOpened(
			await this.routeWorkspaceOpen(windowId, worktreePath, projectId)
		);
		return this.withDesktopOwnershipState(
			windowId,
			this.getOrCreateController(windowId).getState()
		);
	}

	async suspendWorkspace(
		windowId: number,
		instanceId: string,
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.suspendWorkspace(instanceId);
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	private async crashWorkspaceRendererForSmokeTest(
		windowId: number,
		instanceId: string
	): Promise<void> {
		assertHucodeSmokeTestCrashEnabled(
			!!this.environmentMainService.args['enable-smoke-test-driver']
		);
		this.getOrCreateController(windowId)
			.crashWorkspaceRendererForSmokeTest(instanceId);
	}

	async retainAndOpenWorkbench(
		windowId: number,
		folderUri: UriComponents
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		const folder = URI.revive(folderUri);
		const target = await ensureHucodeHostedFolderInCatalog(this.projectManagerMainService, folder);
		this.globalCatalog = target.catalog;
		this.synchronizeControllerCatalogs(target.catalog);
		assertHucodeDesktopWorkspaceOpened(
			await this.routeWorkspaceOpen(windowId, target.worktreePath, target.projectId)
		);
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async unloadRetainedWorkbench(
		windowId: number,
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.unloadRetainedWorkbench(workbenchId);
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async dismissRetainedWorkbench(
		windowId: number,
		workbenchId: string
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.dismissRetainedWorkbench(workbenchId);
		if (this.globalCatalog?.workbenches.some(
			workbench => workbench.id === workbenchId
		) && !controller.getState().retainedWorkbenches?.some(
			workbench => workbench.id === workbenchId
		)) {
			await this.projectManagerMainService.removeWorkbench(workbenchId);
		}
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async moveRetainedWorkbench(
		windowId: number,
		workbenchId: string,
		beforeWorkbenchId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		const globalIds = new Set(this.globalCatalog?.workbenches.map(
			workbench => workbench.id
		));
		if (globalIds.has(workbenchId) &&
			(beforeWorkbenchId === undefined || globalIds.has(beforeWorkbenchId))) {
			await this.projectManagerMainService.moveWorkbench(
				workbenchId,
				beforeWorkbenchId
			);
		}
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	/**
	 * Updates or resets a retained workbench label and returns the resulting
	 * Omni workspace state.
	 */
	async setRetainedWorkbenchLabel(
		windowId: number,
		workbenchId: string,
		label: string | undefined,
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		if (!this.globalCatalog?.workbenches.some(
			workbench => workbench.id === workbenchId
		)) {
			return this.withDesktopOwnershipState(windowId, controller.getState());
		}
		if (label === undefined) {
			await this.projectManagerMainService.resetWorkbenchLabel(workbenchId);
		} else {
			await this.projectManagerMainService.renameWorkbench(workbenchId, label);
		}
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
		windowId: number,
		projects: readonly IHucodeCompleteProjectCatalogEntry[]
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
			projects.map(project => ({
				projectId: project.projectId,
				folderUris: project.folderUris.map(folderUri =>
					URI.revive(folderUri)!
				),
			}))
		);
		await Promise.all(controller.getPendingWorkbenchAdoptions().map(
			worktreePath => this.attemptPendingWorkbenchAdoption(
				windowId,
				worktreePath
			)
		));
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async promoteRetainedWorkbenchProjectFolders(
		windowId: number,
		projectFolders: readonly IHucodeProjectFolderPromotion[]
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.promoteRetainedWorkbenchProjectFolders(
			projectFolders.map(folder => ({
				projectId: folder.projectId,
				folderUri: URI.revive(folder.folderUri),
			}))
		);
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async setHostedWorkbenchRestorePolicy(
		windowId: number,
		policy: HucodeHostedWorkbenchRestorePolicy
	): Promise<void> {
		this.getOrCreateController(windowId).setRestorePolicy(policy);
	}

	/**
	 * Opens files in a hosted workspace owned by an Omni shell window.
	 */
	async openFilesInWorkspace(
		windowId: number,
		worktreePath: string,
		request: INativeOpenFileRequest,
		projectId?: string
	): Promise<boolean> {
		const outcome = await this.routeWorkspaceOpen(
			windowId,
			worktreePath,
			projectId
		);
		if (outcome.kind === 'failed' || outcome.kind === 'superseded') {
			return false;
		}
		return this.deliverFilesToRoute(outcome, request, projectId);
	}

	private async deliverFilesToRoute(
		outcome: Exclude<HucodeDesktopWorkbenchRouteOutcome, {
			readonly kind: 'failed' | 'superseded';
		}>,
		request: INativeOpenFileRequest,
		projectId?: string
	): Promise<boolean> {
		if (outcome.kind === 'focused-regular') {
			const window = this.windowsMainService.getWindowById(
				outcome.ownership.owner.windowId
			);
			if (!window || window.isOmniWindow) {
				return false;
			}
			window.sendWhenReady(
				'vscode:openFiles',
				CancellationToken.None,
				request
			);
			return true;
		}
		return this.getOrCreateController(
			outcome.ownership.owner.windowId
		).openFilesInAdmittedWorkspace(
			outcome.ownership.displayPath,
			request,
			projectId
		);
	}

	/**
	 * Opens files in the active hosted workspace owned by an Omni shell window.
	 */
	async openFilesInActiveWorkspace(
		windowId: number,
		request: INativeOpenFileRequest
	): Promise<boolean> {
		return this.getOrCreateController(windowId).openFilesInActiveWorkspace(
			request
		);
	}

	async closeWorkspace(
		windowId: number,
		instanceId?: string
	): Promise<IHucodeHostedWorkspaceState> {
		const controller = this.getOrCreateController(windowId);
		await controller.closeWorkspace(instanceId, true);
		return this.withDesktopOwnershipState(windowId, controller.getState());
	}

	async reopenWorkspaceInNormalWindow(
		windowId: number,
		instanceId: string
	): Promise<boolean> {
		const controller = this.getOrCreateController(windowId);
		await controller.ensureRestored();
		return await this.transferHostedWorkspaceToRegular(
			controller,
			instanceId,
			() => controller.closeWorkspace(instanceId)
		) === 'transferred';
	}

	private async transferHostedWorkspaceToRegular(
		controller: ResidentHostedWorkspacesController,
		instanceId: string,
		closeHostedOwner: () => Promise<boolean>
	): Promise<HucodeDesktopWorkbenchTransferOutcome['kind']> {
		const findInstance = () => controller.getState().instances.find(
			candidate =>
				candidate.instanceId === instanceId &&
				candidate.state !== 'crashed' &&
				candidate.state !== 'unloaded'
		);
		const instance = findInstance();
		if (!instance) {
			return 'failed';
		}
		const path = await resolveHucodeDesktopWorkbenchPath(
			instance.worktreePath
		);
		// The instance can crash or unload while the path resolves.
		if (!findInstance()) {
			return 'failed';
		}
		const lookup = this.ownershipCoordinator.lookup(path);
		if (lookup.kind !== 'current-owner' ||
			lookup.ownership.owner.kind !== 'hosted' ||
			lookup.ownership.owner.instanceId !== instanceId) {
			return 'failed';
		}
		const outcome = await transferHucodeDesktopWorkbenchToRegularWindow({
			coordinator: this.ownershipCoordinator,
			ownership: lookup.ownership,
			closeHostedOwner,
			openRegularWindow: async () => {
				const [window] = await this.windowsMainService.open({
					context: OpenContext.API,
					cli: {
						...this.environmentMainService.args,
						_: [],
					},
					urisToOpen: [{
						folderUri: URI.file(instance.worktreePath),
					}],
					forceNewWindow: true,
					hucodeDesktopOwnershipAlreadyReserved: true,
				});
				if (!window) {
					throw new Error('Regular workbench window did not open.');
				}
				return window.id;
			},
			recoverHostedOwner: () => this.recoverHostedTransferOwner(
				controller,
				lookup.ownership,
				instance.projectId
			),
		});
		return outcome.kind;
	}

	private async transferHostedAdmissionToRegular(
		controller: ResidentHostedWorkspacesController,
		instanceId: string,
		projectId: string | undefined,
		ownership: IHucodeDesktopWorkbenchOwnership,
		openRegularWindow: () => Promise<
			HucodeRegularWorkbenchOpenAttempt<ICodeWindow>
		>
	): Promise<
		HucodeRegularWorkbenchAdmissionOutcome<ICodeWindow> |
		{ readonly kind: 'stale' | 'retry' }
	> {
		let opened: HucodeRegularWorkbenchOpenAttempt<ICodeWindow> | undefined;
		const outcome = await transferHucodeDesktopWorkbenchToRegularWindow({
			coordinator: this.ownershipCoordinator,
			ownership,
			closeHostedOwner: () => controller.closeWorkspace(instanceId),
			openRegularWindow: async () => {
				opened = await openRegularWindow();
				if (opened.kind !== 'committed') {
					throw new HucodeRegularOpenAttemptError(opened);
				}
				return opened.windowId;
			},
			recoverHostedOwner: () => this.recoverHostedTransferOwner(
				controller,
				ownership,
				projectId
			),
		});
		if (outcome.kind === 'transferred' && opened?.kind === 'committed') {
			return {
				kind: 'opened',
				value: opened.value,
				filesDelivered: opened.filesDelivered,
				payloadDisposition: opened.filesDelivered
					? 'delivered'
					: 'preserve',
			};
		}
		if (outcome.kind === 'failed' &&
			outcome.error instanceof HucodeRegularOpenAttemptError) {
			return outcome.error.attempt.kind === 'vetoed'
				? { kind: 'vetoed', payloadDisposition: 'consumed' }
				: {
					kind: 'failed',
					error: outcome.error.attempt.error,
					payloadDisposition: 'preserve',
				};
		}
		return outcome.kind === 'vetoed'
			? { kind: 'vetoed', payloadDisposition: 'consumed' }
			: outcome.kind === 'superseded'
				? { kind: 'retry' }
				: outcome.kind === 'failed'
					? {
						kind: 'failed',
						error: outcome.error,
						payloadDisposition: 'preserve',
					}
					: { kind: 'retry' };
	}

	private async recoverHostedTransferOwner(
		controller: ResidentHostedWorkspacesController,
		previousOwnership: IHucodeDesktopWorkbenchOwnership,
		projectId?: string
	): Promise<HucodeDesktopWorkbenchTransferRecoveryOutcome> {
		const recovered = await controller.recoverTransferredWorkspace(
			previousOwnership.displayPath,
			projectId
		);
		const current = this.ownershipCoordinator.lookup(
			getHucodeDesktopWorkbenchPathOf(previousOwnership)
		);
		if (current.kind !== 'current-owner') {
			return { kind: 'failed' };
		}
		if (current.ownership.owner.kind !== 'hosted' ||
			previousOwnership.owner.kind !== 'hosted' ||
			current.ownership.owner.windowId !==
			previousOwnership.owner.windowId) {
			return {
				kind: 'superseded',
				ownership: current.ownership,
			};
		}
		if (!recovered) {
			return { kind: 'failed' };
		}
		if (current.ownership.owner.instanceId !== recovered.instanceId) {
			return {
				kind: 'superseded',
				ownership: current.ownership,
			};
		}
		return { kind: 'restored', ownership: current.ownership };
	}

	async notifyHostedWorkspaceReady(
		windowId: number,
		instanceId: string
	): Promise<void> {
		this.controllers.get(windowId)?.notifyHostedWorkspaceReady(instanceId);
	}

	async focusWorkspace(windowId: number): Promise<void> {
		this.getOrCreateController(windowId).focusWorkspace();
	}

	async focusShell(windowId: number): Promise<void> {
		this.getOrCreateController(windowId).focusShell();
	}

	async setProjectsSidebarVisible(
		windowId: number,
		visible: boolean
	): Promise<void> {
		this.getOrCreateController(windowId)
			.setProjectsSidebarVisible(visible);
	}

	async setProjectSwitcherNavigationState(
		windowId: number,
		canGoBack: boolean,
		canGoForward: boolean
	): Promise<void> {
		this.getOrCreateController(windowId)
			.setProjectSwitcherNavigationState(canGoBack, canGoForward);
	}

	async setProjectSwitcherSectionOrder(
		windowId: number,
		order: readonly ProjectSwitcherOmniSection[]
	): Promise<void> {
		this.getOrCreateController(windowId)
			.setProjectSwitcherSectionOrder(order);
	}

	async runActionInShell(
		windowId: number,
		request: INativeRunActionInWindowRequest
	): Promise<boolean> {
		return this.getOrCreateController(windowId).runActionInShell(request);
	}

	async reloadWorkspace(
		windowId: number,
		instanceId?: string
	): Promise<void> {
		await this.getOrCreateController(windowId).reloadWorkspace(instanceId);
	}

	async toggleWorkspaceDevTools(windowId: number): Promise<boolean> {
		return this.getOrCreateController(windowId).toggleWorkspaceDevTools();
	}

	async runActionInWorkspace(
		windowId: number,
		request: INativeRunActionInWindowRequest
	): Promise<boolean> {
		return this.getOrCreateController(windowId).runActionInWorkspace(request);
	}

	async runKeybindingInWorkspace(
		windowId: number,
		request: INativeRunKeybindingInWindowRequest
	): Promise<boolean> {
		return this.getOrCreateController(windowId)
			.runKeybindingInWorkspace(request);
	}

	async triggerPasteInWorkspace(windowId: number): Promise<boolean> {
		return this.getOrCreateController(windowId).triggerPasteInWorkspace();
	}

	async layoutWorkspace(windowId: number, bounds: IRectangle): Promise<void> {
		this.getOrCreateController(windowId).layout(bounds);
	}

	async captureWorkspaceScreenshot(
		windowId: number,
		rect?: IRectangle,
		quality?: number
	): Promise<VSBuffer | undefined> {
		return this.getOrCreateController(windowId)
			.captureWorkspaceScreenshot(rect, quality);
	}

	async setWorkspaceOverlayOcclusion(
		windowId: number,
		occluded: boolean
	): Promise<void> {
		await this.getOrCreateController(windowId)
			.setWorkspaceOverlayOcclusion(occluded);
	}

	/**
	 * Unloads the workbenches hosted in a window that closes, quits or reloads,
	 * once its shell has agreed. Resolves to `true` when one of them vetoed.
	 */
	private async unloadHostedWorkbenches(
		{ window, reason, preparationId }: IHucodeWindowUnloadRequest
	): Promise<boolean> {
		const controller = this.controllers.get(window.id);
		if (!controller) {
			return false;
		}

		let veto = true;
		try {
			veto = await controller.unloadAllWorkspaces(
				getHostedUnloadReason(
					reason,
					this.windowsMainService.getWindowCount()
				)
			);
			return veto;
		} finally {
			if (veto) {
				// The shell already prepared to close and resets only on this.
				window.send('vscode:onShutdownPreparationAbandoned', {
					preparationId,
				});
			}
		}
	}

	/** Asks whether to go on without a workbench that stopped responding. */
	private async confirmUnresponsiveWorkbench(
		window: ICodeWindow,
		{ worktreePath, reason }: IHostedUnresponsiveWorkbenchRequest
	): Promise<boolean> {
		const { response } = await this.dialogMainService.showMessageBox({
			type: 'warning',
			buttons: [
				getUnresponsiveWorkbenchActionLabel(reason),
				localize({ key: 'hostedWorkbenchStalled.cancel', comment: ['&& denotes a mnemonic'] }, "&&Cancel"),
			],
			defaultId: 1,
			cancelId: 1,
			message: localize('hostedWorkbenchStalled', "The workbench '{0}' is not responding", basename(worktreePath)),
			detail: localize('hostedWorkbenchStalled.detail', "Its most recent unsaved changes may be lost if you continue.\n\n{0}", worktreePath),
		}, window.win ?? undefined);
		return response === 0;
	}

	private getOrCreateController(
		windowId: number
	): ResidentHostedWorkspacesController {
		return this.controllers.getOrCreate(windowId);
	}

	private createController(
		windowId: number,
		window: ICodeWindow
	): ResidentHostedWorkspacesController {
		const controller =
			new ResidentHostedWorkspacesController(
				this.protocolMainService,
				this.environmentMainService,
				this.userDataProfilesMainService,
				this.logService,
				this.browserViewMainService,
				window,
				this.ownershipCoordinator,
				processId => this.trackTrust(
					this.trustedHostedWorkspaceProcessIds,
					processId,
					1
				),
				processId => this.trackTrust(
					this.trustedHostedWorkspaceProcessIds,
					processId,
					-1
				),
				(webContentsId, instanceId) => {
					this.trackTrust(
						this.trustedHostedWorkspaceWebContentsIds,
						webContentsId,
						1
					);
					this.hostedWorkspaceOwnersByWebContentsId.set(
						webContentsId,
						{ windowId, instanceId }
					);
				},
				(webContentsId, instanceId) => {
					this.trackTrust(
						this.trustedHostedWorkspaceWebContentsIds,
						webContentsId,
						-1
					);
					const owner =
						this.hostedWorkspaceOwnersByWebContentsId.get(
							webContentsId
						);
					if (owner?.windowId === windowId &&
						owner.instanceId === instanceId) {
						this.hostedWorkspaceOwnersByWebContentsId.delete(
							webContentsId
						);
					}
					this.hostedShellConnections.deleteAndDispose(
						webContentsId
					);
				},
				webContentsId => this.hostedShellConnections.deleteAndDispose(
					webContentsId
				),
				async (worktreePath, canApply) => {
					const outcome = await this.routeWorkspaceOpen(
						windowId,
						worktreePath,
						undefined,
						canApply
					);
					if (outcome.kind === 'superseded') {
						return HucodeHostedShellOperationOutcome.Superseded;
					}
					return outcome.kind === 'failed'
						? HucodeHostedShellOperationOutcome.Rejected
						: HucodeHostedShellOperationOutcome.Accepted;
				},
				(worktreePath, canApply) =>
					this.focusNormalWindowByPath(worktreePath, canApply),
				worktreePath =>
					this.recordLastActiveWorktreeByPath(worktreePath),
				(state: IHucodeHostedWorkspaceState) =>
					this.fireWindowState(windowId, state),
				{
					restorePolicy: () => this.configurationService.getValue<
						HucodeHostedWorkbenchRestorePolicy
					>(HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING) ??
						'active',
					selectRestoreCandidates: candidates =>
						this.selectRestoreCandidateWinners(windowId, candidates),
					beforeRestore: () => this.desktopWorkbenchMigrationSettled.p,
					willRestart: () => this.lifecycleMainService.willRestart,
					registerFolderBackup: folderUri =>
						this.backupMainService.registerFolderBackup({ folderUri }),
					confirmUnresponsive: request =>
						this.confirmUnresponsiveWorkbench(window, request),
				}
			);
		if (this.globalCatalog) {
			controller.synchronizeGlobalWorkbenchCatalog(this.globalCatalog);
		}
		for (const worktreePath of controller.getPendingWorkbenchAdoptions()) {
			void this.attemptPendingWorkbenchAdoption(windowId, worktreePath);
		}
		return controller;
	}

	private retryPendingWorkbenchAdoptions(): void {
		for (const window of this.windowsMainService.getWindows()) {
			const windowId = window.id;
			const controller = this.controllers.get(windowId);
			if (!controller) {
				continue;
			}
			for (const worktreePath of
				controller.getPendingWorkbenchAdoptions()) {
				void this.attemptPendingWorkbenchAdoption(windowId, worktreePath);
			}
		}
	}

	private async attemptPendingWorkbenchAdoption(
		windowId: number,
		worktreePath: string
	): Promise<void> {
		const controller = this.controllers.get(windowId);
		if (!controller?.hasPendingWorkbenchAdoption(worktreePath)) {
			this.clearPendingAdoptionRetry(windowId, worktreePath);
			return;
		}
		const key = `${windowId}:${getProjectManagerPathComparisonKey(
			worktreePath,
			isLinux
		)}`;
		const retry = this.pendingAdoptionRetries.get(key) ?? { attempt: 0 };
		if (retry.running) {
			return;
		}
		if (retry.timer) {
			clearTimeout(retry.timer);
			retry.timer = undefined;
		}
		this.pendingAdoptionRetries.set(key, retry);
		retry.running = true;
		try {
			await this.projectManagerMainService.ensureWorkbench(
				URI.file(worktreePath)
			);
			controller.completePendingWorkbenchAdoption(worktreePath);
			this.pendingAdoptionRetries.delete(key);
			const catalog = await this.projectManagerMainService.getCatalog();
			this.globalCatalog = catalog;
			this.synchronizeControllerCatalogs(catalog);
		} catch (error) {
			retry.running = false;
			if (!controller.hasPendingWorkbenchAdoption(worktreePath)) {
				this.pendingAdoptionRetries.delete(key);
				return;
			}
			const delay = [1000, 5000, 30000][
				Math.min(retry.attempt++, 2)
			];
			this.logService.warn(
				`[hucode] Failed to adopt ${worktreePath}; retrying in ` +
				`${delay}ms: ${String(error)}`
			);
			retry.timer = setTimeout(() => {
				retry.timer = undefined;
				void this.attemptPendingWorkbenchAdoption(windowId, worktreePath);
			}, delay);
		}
	}

	private clearPendingAdoptionRetry(
		windowId: number,
		worktreePath: string
	): void {
		const key = `${windowId}:${getProjectManagerPathComparisonKey(
			worktreePath,
			isLinux
		)}`;
		const retry = this.pendingAdoptionRetries.get(key);
		if (retry?.timer) {
			clearTimeout(retry.timer);
		}
		this.pendingAdoptionRetries.delete(key);
	}

	private synchronizeControllerCatalogs(catalog: ProjectCatalogSnapshot): void {
		for (const window of this.windowsMainService.getWindows()) {
			this.controllers.get(window.id)?.synchronizeGlobalWorkbenchCatalog(
				catalog
			);
		}
	}

	private async loadAndMigrateDesktopWorkbenchCatalog(): Promise<
		ProjectCatalogSnapshot
	> {
		const sources = [
			...(this.windowsMainService
				.getHucodeOmniMigrationWindowStates?.() ?? []),
			...this.windowsMainService.getWindows().flatMap(window =>
				window.config ? [{
					sourceId: `live:${window.id}`,
					retainedWorkbenches:
						window.config.omniRetainedWorkbenches ?? [],
					residentWorkspaces:
						window.config.omniResidentWorkspaces ?? [],
					workbenchOverlays:
						window.config.omniWorkbenchOverlays ?? [],
				}] : []
			),
		];
		const byPath = new Map<string, {
			legacyId: string;
			folderUri: URI;
			label?: string;
			order: number;
			lastActiveAt?: number;
			contributors: {
				sourceId: string;
				legacyId?: string;
				worktreePath: string;
			}[];
		}>();
		let order = 0;
		for (const source of sources) {
			const retainedRecords = deserializeRetainedWorkbenches(
				source.retainedWorkbenches,
				uri => getProjectManagerPathComparisonKey(uri.fsPath, isLinux)
			);
			for (const retained of retainedRecords) {
				const folderUri = URI.revive(retained.folderUri);
				const key = getProjectManagerPathComparisonKey(
					folderUri.fsPath,
					isLinux
				);
				const current = byPath.get(key);
				if (!current) {
					byPath.set(key, {
						legacyId: retained.id,
						folderUri,
						...(retained.label === undefined
							? {}
							: { label: retained.label }),
						order: order++,
						lastActiveAt: retained.lastActiveAt,
						contributors: [{
							sourceId: source.sourceId,
							legacyId: retained.id,
							worktreePath: folderUri.fsPath,
						}],
					});
				} else {
					current.contributors.push({
						sourceId: source.sourceId,
						legacyId: retained.id,
						worktreePath: folderUri.fsPath,
					});
					if ((retained.lastActiveAt ?? -1) >
						(current.lastActiveAt ?? -1)) {
						current.label = retained.label;
						current.lastActiveAt = retained.lastActiveAt;
					}
				}
			}
			for (const resident of source.residentWorkspaces) {
				if (resident.projectId) {
					continue;
				}
				const folderUri = URI.file(resident.worktreePath);
				const key = getProjectManagerPathComparisonKey(
					folderUri.fsPath,
					isLinux
				);
				const current = byPath.get(key);
				if (!current) {
					byPath.set(key, {
						legacyId: `resident:${order}`,
						folderUri,
						order: order++,
						lastActiveAt: resident.lastActiveAt,
						contributors: [{
							sourceId: source.sourceId,
							worktreePath: folderUri.fsPath,
						}],
					});
				} else {
					current.contributors.push({
						sourceId: source.sourceId,
						worktreePath: folderUri.fsPath,
					});
				}
			}
		}
		if (byPath.size === 0) {
			return this.projectManagerMainService.getCatalogWithoutHydration();
		}
		const candidates = Array.from(byPath.values());
		const imported = await this.projectManagerMainService.importWorkbenches(
			candidates.map(candidate => ({
				legacyId: candidate.legacyId,
				folderUri: candidate.folderUri,
				...(candidate.label === undefined
					? {}
					: { label: candidate.label }),
				order: candidate.order,
			}))
		);
		const results = new Map<string, {
			sourceId: string;
			workbenchIdsByLegacyId: Record<string, string>;
			workbenchIdsByPath: Record<string, string>;
			projectIdsByPath: Record<string, string>;
		}>();
		for (const source of sources) {
			results.set(source.sourceId, {
				sourceId: source.sourceId,
				workbenchIdsByLegacyId: {},
				workbenchIdsByPath: {},
				projectIdsByPath: {},
			});
		}
		for (let index = 0; index < candidates.length; index++) {
			const candidate = candidates[index];
			const outcome = imported.outcomes[index];
			for (const contributor of candidate.contributors) {
				const result = results.get(contributor.sourceId)!;
				if (outcome.kind === 'workbench') {
					result.workbenchIdsByPath[contributor.worktreePath] =
						outcome.workbenchId;
					if (contributor.legacyId) {
						result.workbenchIdsByLegacyId[contributor.legacyId] =
							outcome.workbenchId;
					}
				} else {
					result.projectIdsByPath[contributor.worktreePath] =
						outcome.projectId;
				}
			}
		}
		this.windowsMainService.applyHucodeOmniWorkbenchMigration?.(
			Array.from(results.values())
		);
		for (const window of this.windowsMainService.getWindows()) {
			const config = window.config;
			const result = results.get(`live:${window.id}`);
			if (!config || !result) {
				continue;
			}
			applyHucodeOmniWorkbenchMigrationToWindowState(config, result);
		}
		return imported.catalog;
	}

	private async recordLastActiveWorktreeByPath(
		worktreePath: string
	): Promise<void> {
		const target = findHucodeProjectWorktreeByPath(
			await this.projectManagerMainService.getProjects(),
			worktreePath
		);
		if (target) {
			await this.projectManagerMainService.setLastActiveWorktree(
				target.projectId,
				target.worktreePath
			);
		}
	}

	/**
	 * Decides which of one window's restore candidates win cross-window
	 * arbitration. Resolves every path the arbitration reads once, then
	 * decides the whole batch synchronously.
	 */
	private async selectRestoreCandidateWinners(
		windowId: number,
		candidates: readonly IHucodeHostedRestoreCandidate[]
	): Promise<readonly boolean[]> {
		const source: IHucodeDesktopRestoreArbitrationSource = {
			globalWorkbenches: (this.globalCatalog?.workbenches ?? []).map(
				workbench => ({
					id: workbench.id,
					path: URI.revive(workbench.folderUri).fsPath,
				})
			),
			windows: this.windowsMainService.getWindows()
				.filter(window => window.isOmniWindow)
				.map(window => ({
					windowId: window.id,
					windowLastFocusTime: window.lastFocusTime,
					activeWorktreePath: window.config?.omniActiveWorktreePath,
					residentWorkspaces: (
						window.config?.omniResidentWorkspaces ?? []
					).map(entry => ({
						path: entry.worktreePath,
						projectId: entry.projectId,
						lastActiveAt: entry.lastActiveAt,
					})),
					retainedWorkbenches: (
						window.config?.omniRetainedWorkbenches ?? []
					).map(record => ({
						path: URI.revive(record.folderUri).fsPath,
						id: record.id,
						desiredState: record.desiredState,
						lastActiveAt: record.lastActiveAt,
					})),
					overlays: window.config?.omniWorkbenchOverlays ?? [],
					pendingAdoptions: (
						window.config?.omniPendingWorkbenchAdoptions ?? []
					).map(pending => ({
						path: pending.worktreePath,
						desiredState: pending.desiredState,
						lastActiveAt: pending.lastActiveAt,
					})),
				})),
		};
		const resolvePath = await resolveHucodeDesktopWorkbenchPaths(
			getHucodeDesktopRestoreArbitrationPaths(source, candidates)
		);
		return selectHucodeDesktopRestoreCandidates(
			windowId,
			candidates,
			source,
			resolvePath,
			{
				pathsEqual: (left, right) =>
					projectManagerPathsEqual(left, right, isLinux),
			}
		);
	}

	private trackTrust(
		store: Map<number, number>,
		id: number,
		delta: 1 | -1
	): void {
		const nextValue = (store.get(id) ?? 0) + delta;
		if (nextValue <= 0) {
			store.delete(id);
			return;
		}

		store.set(id, nextValue);
	}
}

function getUnresponsiveWorkbenchActionLabel(reason: UnloadReason): string {
	switch (reason) {
		case UnloadReason.RELOAD:
			return localize({ key: 'hostedWorkbenchStalled.reload', comment: ['&& denotes a mnemonic'] }, "&&Reload Anyway");
		case UnloadReason.QUIT:
			return localize({ key: 'hostedWorkbenchStalled.quit', comment: ['&& denotes a mnemonic'] }, "&&Quit Anyway");
		case UnloadReason.CLOSE:
		case UnloadReason.LOAD:
			return localize({ key: 'hostedWorkbenchStalled.close', comment: ['&& denotes a mnemonic'] }, "&&Close Anyway");
	}
}
