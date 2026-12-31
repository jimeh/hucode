/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { DeferredPromise } from '../../base/common/async.js';
import { Emitter, Event } from '../../base/common/event.js';
import {
	Disposable,
	DisposableStore,
	IDisposable,
	MutableDisposable,
	toDisposable,
} from '../../base/common/lifecycle.js';
import { Client as MessagePortClient } from
	'../../base/parts/ipc/common/ipc.mp.js';
import {
	acquirePortOrUndefinedCancellable,
	observeMessagePortClose,
} from './messagePortAcquisition.js';
import { SyncDescriptor } from
	'../../platform/instantiation/common/descriptors.js';
import { registerSingleton } from
	'../../platform/instantiation/common/extensions.js';
import { INativeWorkbenchEnvironmentService } from
	'../../workbench/services/environment/electron-browser/environmentService.js';
import {
	createHucodeShellControllerClient,
	HUCODE_SHELL_CONTROLLER_CHANNEL,
	HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL,
	HUCODE_SHELL_CONTROLLER_PORT_RESPONSE_CHANNEL,
	HucodeShellControllerTimeoutError,
	HucodeShellControllerUnavailableError,
	IHucodeShellControllerService,
} from '../../platform/window/common/hucodeShellControllerService.js';

/** One cancellable attempt to acquire the privileged controller capability. */
export interface IDesktopShellControllerConnectionAttempt extends IDisposable {
	readonly promise: Promise<IDesktopShellControllerConnection | undefined>;
}

/** One acquired controller capability and its transport lifetime. */
export interface IDesktopShellControllerConnection extends IDisposable {
	readonly shell: IHucodeShellControllerService;
	readonly onDidClose: Event<void>;
	readonly closed: boolean;
}

export type DesktopShellControllerConnector = () =>
	IDesktopShellControllerConnectionAttempt;

/** Bounds privileged connection acquisition and controller operations. */
interface IDesktopShellControllerAdapterOptions {
	/** Overall budget for calls waiting on the initial connection. */
	readonly connectionTimeoutMs?: number;
	/** Budget for each individual port acquisition attempt. */
	readonly acquisitionTimeoutMs?: number;
	/** Budget for one dispatched controller operation that cannot prompt. */
	readonly operationTimeoutMs?: number;
	readonly retryDelaysMs?: readonly number[];
}

const defaultRetryDelaysMs = [100, 250, 500, 1_000, 2_000];

/** Desktop client for the privileged capability bound to one Omni shell. */
export class DesktopShellControllerServiceAdapter extends Disposable
	implements IHucodeShellControllerService {

	declare readonly _serviceBrand: undefined;
	readonly supportsWorkspaceScreenshotOverlay: boolean;

	private readonly initialConnection =
		new DeferredPromise<IHucodeShellControllerService | undefined>();
	private shell: IHucodeShellControllerService | undefined;
	private readonly shellDisposables =
		this._register(new MutableDisposable<DisposableStore>());
	private connectionAttempt:
		IDesktopShellControllerConnectionAttempt | undefined;
	private acquisitionTimer: ReturnType<typeof setTimeout> | undefined;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private initialConnectionTimer: ReturnType<typeof setTimeout> | undefined;
	private retryIndex = 0;
	private disposed = false;
	private readonly acquisitionTimeoutMs: number;
	private readonly operationTimeoutMs: number;
	private readonly retryDelaysMs: readonly number[];
	private readonly _onDidChangeState = this._register(new Emitter<
		Awaited<ReturnType<IHucodeShellControllerService['getState']>>
	>());
	readonly onDidChangeState = this._onDidChangeState.event;

	constructor(
		private readonly connect: DesktopShellControllerConnector,
		options: IDesktopShellControllerAdapterOptions = {},
		@INativeWorkbenchEnvironmentService
		environmentService: INativeWorkbenchEnvironmentService
	) {
		super();
		this.acquisitionTimeoutMs = options.acquisitionTimeoutMs ?? 5_000;
		this.operationTimeoutMs = options.operationTimeoutMs ?? 15_000;
		this.retryDelaysMs = (options.retryDelaysMs ?? defaultRetryDelaysMs)
			.filter(delay => Number.isFinite(delay) && delay >= 0);
		this.supportsWorkspaceScreenshotOverlay =
			!!environmentService.isOmniShellWindow;
		if (!environmentService.isOmniShellWindow) {
			void this.initialConnection.complete(undefined);
			return;
		}

		this._register({ dispose: () => this.shutdown() });
		this.initialConnectionTimer = setTimeout(() => {
			this.initialConnectionTimer = undefined;
			void this.initialConnection.complete(undefined);
		}, options.connectionTimeoutMs ?? 10_000);
		this.beginConnectionAttempt();
	}

	private async withShell<T>(
		run: (shell: IHucodeShellControllerService) => Promise<T>
	): Promise<T> {
		const shell = await this.getConnectedShell();
		return this.invokeBounded(shell, () => run(shell));
	}

	/**
	 * Runs an operation that can wait for the user to answer a prompt. This
	 * includes one that opens or focuses a folder: it can wait until another
	 * window gives that folder up. It has no response timeout and settles at
	 * the latest when its connection ends.
	 */
	private async withShellWaitingOnUser<T>(
		run: (shell: IHucodeShellControllerService) => Promise<T>
	): Promise<T> {
		const shell = await this.getConnectedShell();
		const disposables = this.shellDisposables.value;
		const connectionLost = new DeferredPromise<never>();
		const onConnectionLost = toDisposable(() => void connectionLost.error(
			new HucodeShellControllerUnavailableError()
		));
		disposables?.add(onConnectionLost);
		try {
			return await Promise.race([run(shell), connectionLost.p]);
		} finally {
			disposables?.delete(onConnectionLost);
		}
	}

	private async getConnectedShell(): Promise<IHucodeShellControllerService> {
		const shell = this.shell ?? await this.initialConnection.p;
		if (!shell || this.shell !== shell) {
			throw new HucodeShellControllerUnavailableError();
		}
		return shell;
	}

	private beginConnectionAttempt(): void {
		if (this.disposed || this.shell || this.connectionAttempt) {
			return;
		}

		let attempt: IDesktopShellControllerConnectionAttempt;
		try {
			attempt = this.connect();
		} catch {
			this.scheduleRetry();
			return;
		}
		this.connectionAttempt = attempt;
		this.acquisitionTimer = setTimeout(() => {
			if (this.connectionAttempt !== attempt) {
				return;
			}
			this.connectionAttempt = undefined;
			this.acquisitionTimer = undefined;
			attempt.dispose();
			this.scheduleRetry();
		}, this.acquisitionTimeoutMs);

		void attempt.promise.then(connection => {
			this.finishConnectionAttempt(attempt, connection);
		}, () => {
			this.finishConnectionAttempt(attempt, undefined);
		});
	}

	private finishConnectionAttempt(
		attempt: IDesktopShellControllerConnectionAttempt,
		connection: IDesktopShellControllerConnection | undefined
	): void {
		if (this.connectionAttempt !== attempt) {
			connection?.dispose();
			return;
		}
		this.connectionAttempt = undefined;
		this.clearAcquisitionTimer();
		attempt.dispose();
		if (this.disposed || !connection) {
			connection?.dispose();
			if (!this.disposed) {
				this.scheduleRetry();
			}
			return;
		}

		this.installConnection(connection);
	}

	private installConnection(
		connection: IDesktopShellControllerConnection
	): void {
		const { shell } = connection;
		const publishRecoveredState = this.initialConnection.isSettled;
		const disposables = new DisposableStore();
		disposables.add(connection);
		disposables.add(connection.onDidClose(() =>
			this.invalidateConnection(shell)));
		disposables.add(shell.onDidChangeState(state => {
			if (this.shell === shell) {
				this._onDidChangeState.fire(state);
			}
		}));
		this.shellDisposables.value = disposables;
		this.shell = shell;
		if (connection.closed) {
			this.invalidateConnection(shell);
			return;
		}
		this.retryIndex = 0;
		this.clearInitialConnectionTimer();
		void this.initialConnection.complete(shell);
		if (publishRecoveredState) {
			void this.refreshState(shell);
		}
	}

	private async refreshState(
		shell: IHucodeShellControllerService
	): Promise<void> {
		try {
			const state = await this.invokeBounded(shell, () => shell.getState());
			if (this.shell === shell) {
				this._onDidChangeState.fire(state);
			}
		} catch {
			// invokeBounded has already invalidated a timed-out connection.
		}
	}

	private async invokeBounded<T>(
		shell: IHucodeShellControllerService,
		operation: () => Promise<T>
	): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const result = await Promise.race([
				Promise.resolve().then(operation).then(
					value => ({ kind: 'value' as const, value }),
					error => ({ kind: 'failure' as const, error })
				),
				new Promise<{ readonly kind: 'timeout' }>(resolve => {
					timer = setTimeout(
						() => resolve({ kind: 'timeout' }),
						this.operationTimeoutMs
					);
				}),
			]);
			if (result.kind === 'value') {
				return result.value;
			}
			if (result.kind === 'failure') {
				// A round-tripped rejection proves the response path remains live.
				throw result.error;
			}
			this.invalidateConnection(shell);
			throw new HucodeShellControllerTimeoutError();
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	private invalidateConnection(
		shell: IHucodeShellControllerService
	): void {
		if (this.shell !== shell) {
			return;
		}
		this.shell = undefined;
		this.shellDisposables.clear();
		this.scheduleRetry();
	}

	private scheduleRetry(): void {
		if (this.disposed || this.shell || this.connectionAttempt ||
			this.retryTimer) {
			return;
		}
		const delay = this.retryDelaysMs.length === 0
			? 0
			: this.retryDelaysMs[Math.min(
				this.retryIndex,
				this.retryDelaysMs.length - 1
			)];
		this.retryIndex++;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			this.beginConnectionAttempt();
		}, delay);
	}

	private clearAcquisitionTimer(): void {
		if (this.acquisitionTimer !== undefined) {
			clearTimeout(this.acquisitionTimer);
			this.acquisitionTimer = undefined;
		}
	}

	private clearInitialConnectionTimer(): void {
		if (this.initialConnectionTimer !== undefined) {
			clearTimeout(this.initialConnectionTimer);
			this.initialConnectionTimer = undefined;
		}
	}

	private shutdown(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		this.clearAcquisitionTimer();
		this.clearInitialConnectionTimer();
		if (this.retryTimer !== undefined) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
		this.connectionAttempt?.dispose();
		this.connectionAttempt = undefined;
		this.shell = undefined;
		this.shellDisposables.clear();
		void this.initialConnection.complete(undefined);
	}

	getState() { return this.withShell(shell => shell.getState()); }
	getWorkbenchesWithBackups(folderPaths: readonly string[]) {
		return this.withShell(shell =>
			shell.getWorkbenchesWithBackups(folderPaths));
	}
	getFolderPathToOpen(folderPath: string) {
		return this.withShell(shell => shell.getFolderPathToOpen(folderPath));
	}
	focusHostedWorkspaceByPath(path: string, projectId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.focusHostedWorkspaceByPath(path, projectId));
	}
	focusNormalWindowByPath(path: string) {
		return this.withShell(shell => shell.focusNormalWindowByPath(path));
	}
	openWorkspace(path: string, projectId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.openWorkspace(path, projectId));
	}
	openAndFocusWorkspace(path: string, projectId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.openAndFocusWorkspace(path, projectId));
	}
	crashWorkspaceRendererForSmokeTest(instanceId: string) {
		return this.withShell(shell =>
			shell.crashWorkspaceRendererForSmokeTest(instanceId));
	}
	suspendWorkspace(instanceId: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.suspendWorkspace(instanceId));
	}
	retainAndOpenWorkbench(folderUri: Parameters<
		IHucodeShellControllerService['retainAndOpenWorkbench']
	>[0]) {
		return this.withShellWaitingOnUser(shell =>
			shell.retainAndOpenWorkbench(folderUri));
	}
	unloadRetainedWorkbench(id: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.unloadRetainedWorkbench(id));
	}
	dismissRetainedWorkbench(id: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.dismissRetainedWorkbench(id));
	}
	moveRetainedWorkbench(id: string, beforeId?: string) {
		return this.withShell(shell =>
			shell.moveRetainedWorkbench(id, beforeId));
	}
	setRetainedWorkbenchLabel(id: string, label: string | undefined) {
		return this.withShell(shell =>
			shell.setRetainedWorkbenchLabel(id, label));
	}
	reconcileRetainedWorkbenchesWithCompleteProjectCatalog(projects: Parameters<
		IHucodeShellControllerService[
		'reconcileRetainedWorkbenchesWithCompleteProjectCatalog'
		]
	>[0]) {
		return this.withShell(shell =>
			shell.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(projects));
	}
	promoteRetainedWorkbenchProjectFolders(folders: Parameters<
		IHucodeShellControllerService['promoteRetainedWorkbenchProjectFolders']
	>[0]) {
		return this.withShell(shell =>
			shell.promoteRetainedWorkbenchProjectFolders(folders));
	}
	setHostedWorkbenchRestorePolicy(policy: Parameters<
		IHucodeShellControllerService['setHostedWorkbenchRestorePolicy']
	>[0]) {
		return this.withShell(shell =>
			shell.setHostedWorkbenchRestorePolicy(policy));
	}
	openFilesInWorkspace(path: string, request: Parameters<
		IHucodeShellControllerService['openFilesInWorkspace']
	>[1], projectId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.openFilesInWorkspace(path, request, projectId));
	}
	openFilesInActiveWorkspace(request: Parameters<
		IHucodeShellControllerService['openFilesInActiveWorkspace']
	>[0]) {
		return this.withShell(shell => shell.openFilesInActiveWorkspace(request));
	}
	closeWorkspace(instanceId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.closeWorkspace(instanceId));
	}
	reopenWorkspaceInNormalWindow(instanceId: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.reopenWorkspaceInNormalWindow(instanceId));
	}
	prepareWorkspaceForStandaloneOpen(request: Parameters<
		IHucodeShellControllerService['prepareWorkspaceForStandaloneOpen']
	>[0]) {
		return this.withShellWaitingOnUser(shell =>
			shell.prepareWorkspaceForStandaloneOpen(request));
	}
	focusWorkspace() { return this.withShell(shell => shell.focusWorkspace()); }
	focusShell() { return this.withShell(shell => shell.focusShell()); }
	setProjectsSidebarVisible(visible: boolean) {
		return this.withShell(shell => shell.setProjectsSidebarVisible(visible));
	}
	setProjectSwitcherNavigationState(back: boolean, forward: boolean) {
		return this.withShell(shell =>
			shell.setProjectSwitcherNavigationState(back, forward));
	}
	setProjectSwitcherSectionOrder(order: Parameters<
		IHucodeShellControllerService['setProjectSwitcherSectionOrder']
	>[0]) {
		return this.withShell(shell => shell.setProjectSwitcherSectionOrder(order));
	}
	runActionInWorkspace(request: Parameters<
		IHucodeShellControllerService['runActionInWorkspace']
	>[0]) {
		return this.withShell(shell => shell.runActionInWorkspace(request));
	}
	runKeybindingInWorkspace(request: Parameters<
		IHucodeShellControllerService['runKeybindingInWorkspace']
	>[0]) {
		return this.withShell(shell => shell.runKeybindingInWorkspace(request));
	}
	triggerPasteInWorkspace() {
		return this.withShell(shell => shell.triggerPasteInWorkspace());
	}
	reloadWorkspace(instanceId?: string) {
		return this.withShellWaitingOnUser(shell =>
			shell.reloadWorkspace(instanceId));
	}
	toggleWorkspaceDevTools() {
		return this.withShell(shell => shell.toggleWorkspaceDevTools());
	}
	layoutWorkspace(bounds: Parameters<
		IHucodeShellControllerService['layoutWorkspace']
	>[0]) {
		return this.withShell(shell => shell.layoutWorkspace(bounds));
	}
	captureWorkspaceScreenshot(rect?: Parameters<
		IHucodeShellControllerService['captureWorkspaceScreenshot']
	>[0], quality?: number) {
		return this.withShell(shell =>
			shell.captureWorkspaceScreenshot(rect, quality));
	}
	setWorkspaceOverlayOcclusion(occluded: boolean) {
		return this.withShell(shell =>
			shell.setWorkspaceOverlayOcclusion(occluded));
	}
	/** Reads the main-owned profile offer for one folder. */
	inspectOnboardingTarget(worktreePath: string, profileId?: string) {
		return this.withShell(shell => shell.inspectOnboardingTarget(worktreePath, profileId));
	}
	/** Revalidates and opens the user's onboarding folder choice. */
	openOnboardingWorkbench(request: Parameters<IHucodeShellControllerService['openOnboardingWorkbench']>[0]) {
		return this.withShellWaitingOnUser(shell =>
			shell.openOnboardingWorkbench(request));
	}
	/** Reads accepted main-owned onboarding state without waiting for the storage mirror. */
	readOnboarding(): Promise<string | undefined> { return this.withShell(shell => shell.readOnboarding()); }
	/** Requests automatic onboarding admission from the owning main process. */
	admitOnboarding(): Promise<boolean> {
		return this.withShell(shell => shell.admitOnboarding());
	}
	/** Awaits the main process's durable onboarding checkpoint. */
	checkpointOnboarding(record: string): Promise<void> {
		return this.withShell(shell => shell.checkpointOnboarding(record));
	}
	/** Acquires the migration writer lease through the privileged Omni shell. */
	acquireEditorMigrationWriterLease(operationId: string) {
		return this.withShell(shell =>
			shell.acquireEditorMigrationWriterLease(operationId));
	}
	/** Validates the current migration writer lease through the privileged Omni shell. */
	validateEditorMigrationWriterLease(operationId: string) {
		return this.withShell(shell =>
			shell.validateEditorMigrationWriterLease(operationId));
	}
	/** Releases the migration writer lease through the privileged Omni shell. */
	releaseEditorMigrationWriterLease(operationId: string) {
		return this.withShell(shell =>
			shell.releaseEditorMigrationWriterLease(operationId));
	}
}

/** Acquires the owner-bound privileged controller port for an Omni shell. */
export function connectDesktopShellController():
	IDesktopShellControllerConnectionAttempt {
	const acquisition = acquirePortOrUndefinedCancellable(
		HUCODE_SHELL_CONTROLLER_PORT_REQUEST_CHANNEL,
		HUCODE_SHELL_CONTROLLER_PORT_RESPONSE_CHANNEL
	);
	return {
		promise: acquisition.promise.then(port => {
			if (!port) {
				return undefined;
			}
			const disposables = new DisposableStore();
			const lifetime = disposables.add(observeMessagePortClose(port));
			const client = disposables.add(new MessagePortClient(
				port,
				'hucodeDesktopShellController'
			));
			return {
				shell: createHucodeShellControllerClient(
					client.getChannel(HUCODE_SHELL_CONTROLLER_CHANNEL)
				),
				onDidClose: lifetime.onDidClose,
				get closed() { return lifetime.closed; },
				dispose: () => disposables.dispose(),
			};
		}),
		dispose: () => acquisition.dispose(),
	};
}

registerSingleton(
	IHucodeShellControllerService,
	new SyncDescriptor(
		DesktopShellControllerServiceAdapter,
		[connectDesktopShellController, {}],
		true
	)
);
