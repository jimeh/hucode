/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import { Sequencer } from '../../base/common/async.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { isObject } from '../../base/common/types.js';
import { Action2 } from '../../platform/actions/common/actions.js';
import { registerOmniShellAction2 } from './omniShellCommandRegistration.js';
import { ICommandActionTitle } from '../../platform/action/common/action.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import { IFileService } from '../../platform/files/common/files.js';
import { ICodeEditorService } from
	'../../editor/browser/services/codeEditorService.js';
import { ICodeEditor } from '../../editor/browser/editorBrowser.js';
import { Handler } from '../../editor/common/editorCommon.js';
import {
	IInstantiationService,
	ServicesAccessor,
} from '../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../platform/log/common/log.js';
import { INotificationService } from
	'../../platform/notification/common/notification.js';
import {
	INativeOpenFileRequest,
} from '../../platform/window/common/window.js';
import { localize2 } from '../../nls.js';
import {
	CLOSE_WORKSPACE_COMMAND_ID,
	FOCUS_PROJECT_PANE_COMMAND_ID,
	FOCUS_WORKSPACE_COMMAND_ID,
	isHucodeOmniClipboardAction,
	RELOAD_WORKSPACE_COMMAND_ID,
} from '../../platform/window/common/hucodeOmniCommandRouting.js';
import { IsHostedOmniWorkspaceContext } from '../../workbench/common/contextkeys.js';
import { getWorkbenchContribution, IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../workbench/common/contributions.js';
import { IEditorService } from
	'../../workbench/services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../workbench/services/environment/common/environmentService.js';
import { IHostService } from
	'../../workbench/services/host/browser/host.js';
import { ILifecycleService } from '../../workbench/services/lifecycle/common/lifecycle.js';
import { ITextFileService } from
	'../../workbench/services/textfile/common/textfiles.js';
import { BrowserWorkingCopyBackupTracker } from
	'../../workbench/services/workingCopy/browser/workingCopyBackupTracker.js';
import { IHucodeOmniWebWorkbenchClient } from
	'../../platform/window/common/hucodeOmniWebMessages.js';
import { IHucodeHostedOmniWebConnectionService } from
	'./hostedOmniWebConnection.js';
import { settleHucodePendingEdits } from './hostedOmniWebPendingEdits.js';
import { HucodeHostedOmniWebUnloadCoordinator } from
	'./hostedOmniWebUnload.js';
import {
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
	isHucodeHostedShellServiceAvailable,
} from '../../platform/window/common/hucodeHostedShellService.js';
import { notifyHucodeHostedOperationOutcome } from
	'./omniProjectsSidebarActions.js';
import { openHucodeFilesRequest } from
	'../../workbench/browser/hucodeOpenFilesRequest.js';
import './hostedOmniWebShellService.js';
import './hostedOmniWebWindowCenter.contribution.js';
import './projectManager/webProjectManagerService.js';
import './hostedOmniWorkspace.contribution.js';

type IHostedOmniWebCodeEditor = Pick<ICodeEditor, 'focus' | 'trigger'>;
type IHostedOmniWebCodeEditorService = {
	getActiveCodeEditor(): IHostedOmniWebCodeEditor | null;
};
type IHostedOmniWebCommandService = {
	executeCommand(commandId: string, ...args: unknown[]): Promise<unknown>;
};

/** Runs a remote command with the browser-specific editor clipboard behavior. */
export async function runHostedOmniWebCommand(
	commandId: string,
	args: readonly unknown[],
	commandService: IHostedOmniWebCommandService,
	codeEditorService: IHostedOmniWebCodeEditorService
): Promise<void> {
	const editor = codeEditorService.getActiveCodeEditor();
	if (isHucodeOmniClipboardAction(commandId)) {
		editor?.focus();
	}

	if (commandId === 'editor.action.clipboardCutAction' && editor) {
		await commandService.executeCommand(
			'editor.action.clipboardCopyAction'
		);
		editor.trigger(undefined, Handler.Cut, undefined);
		return;
	}

	await commandService.executeCommand(commandId, ...args);
}

/**
 * Connects a hosted iframe workbench to its Omni web shell: it exposes the
 * workbench-side channel, signals restore readiness, and relays focus.
 */
class HostedOmniWebBridgeContribution extends Disposable
	implements IWorkbenchContribution, IHucodeOmniWebWorkbenchClient {

	static readonly ID = 'hucode.hostedOmniWebBridge';

	private readonly unloadCoordinator: HucodeHostedOmniWebUnloadCoordinator;
	private readonly expectedShutdowns = new Sequencer();

	constructor(
		@IWorkbenchEnvironmentService
		environmentService: IWorkbenchEnvironmentService,
		@IHucodeHostedOmniWebConnectionService
		private readonly connectionService: IHucodeHostedOmniWebConnectionService,
		@ICommandService private readonly commandService: ICommandService,
		@ICodeEditorService
		private readonly codeEditorService: ICodeEditorService,
		@IEditorService private readonly editorService: IEditorService,
		@IFileService private readonly fileService: IFileService,
		@IInstantiationService
		private readonly instantiationService: IInstantiationService,
		@ILifecycleService lifecycleService: ILifecycleService,
		@ILogService private readonly logService: ILogService,
		@IHostService private readonly hostService: IHostService,
		@ITextFileService textFileService: ITextFileService,
	) {
		super();

		this.unloadCoordinator = new HucodeHostedOmniWebUnloadCoordinator(
			lifecycleService,
			logService,
			deadline => settleHucodePendingEdits(
				getWorkbenchContribution<BrowserWorkingCopyBackupTracker>(
					BrowserWorkingCopyBackupTracker.ID
				),
				() => textFileService.files.models,
				deadline
			)
		);

		if (
			!environmentService.isHostedOmniWorkspace ||
			!environmentService.hostedInstanceId ||
			!this.connectionService.isHosted
		) {
			return;
		}

		this.registerHostedShellCommands();
		this.connectionService.registerWorkbenchClient(this);
		this.connectionService.signalReady();

		this._register(addDisposableListener(
			mainWindow,
			'focus',
			() => this.connectionService.notifyFocus(true)
		));
		this._register(addDisposableListener(
			mainWindow,
			'blur',
			() => this.connectionService.notifyFocus(false)
		));
	}

	async runCommand(
		commandId: string,
		args: readonly unknown[]
	): Promise<boolean> {
		try {
			await runHostedOmniWebCommand(
				commandId,
				args,
				this.commandService,
				this.codeEditorService
			);
			return true;
		} catch (error) {
			this.logService.error(error);
			return false;
		}
	}

	async openFiles(request: INativeOpenFileRequest): Promise<boolean> {
		if (!isNativeOpenFileRequest(request)) {
			return false;
		}

		try {
			return await openHucodeFilesRequest(request, {
				editorService: this.editorService,
				fileService: this.fileService,
				instantiationService: this.instantiationService,
				logService: this.logService,
			});
		} catch (error) {
			this.logService.error(error);
			return false;
		}
	}

	prepareUnload(): Promise<boolean> {
		return this.unloadCoordinator.prepareUnload();
	}

	prepareUnloadForCommit(
		reason?: 'reload',
		deadline?: number
	): Promise<boolean> {
		if (reason !== 'reload') {
			return this.unloadCoordinator.prepareUnloadForCommit(
				reason,
				deadline
			);
		}
		// The user asked for the reload, so `window.confirmBeforeClose` must not
		// take a modifier key that is still held for an attempt to close. The
		// host service restores what it found, so these calls must not overlap.
		return this.expectedShutdowns.queue(
			() => this.hostService.withExpectedShutdown(
				() => this.unloadCoordinator.prepareUnloadForCommit(
					reason,
					deadline
				)
			)
		);
	}

	commitUnload(deadline?: number): Promise<boolean> {
		return this.unloadCoordinator.commitUnload(deadline);
	}

	private registerHostedShellCommands(): void {
		this._register(registerHostedOmniWebShellCommand(
			FOCUS_PROJECT_PANE_COMMAND_ID,
			localize2(
				'hostedOmniWebShellFocusProjects',
				'Omni-Window: Focus Projects'
			),
			shellService => shellService.focusShell()
		));
		this._register(registerHostedOmniWebShellCommand(
			FOCUS_WORKSPACE_COMMAND_ID,
			localize2(
				'hostedOmniWebShellFocusWorkbench',
				'Omni-Window: Focus Workbench'
			),
			shellService => shellService.focusSelf()
		));
		this._register(registerHostedOmniWebShellCommand(
			RELOAD_WORKSPACE_COMMAND_ID,
			localize2(
				'hostedOmniWebShellReloadWorkbench',
				'Omni-Window: Reload Workbench'
			),
			shellService => shellService.reloadSelf()
		));
		this._register(registerHostedOmniWebShellCommand(
			CLOSE_WORKSPACE_COMMAND_ID,
			localize2(
				'hostedOmniWebShellCloseWorkbench',
				'Omni-Window: Close Workbench'
			),
			shellService => shellService.closeSelf()
		));
	}
}

function isNativeOpenFileRequest(
	value: unknown
): value is INativeOpenFileRequest {
	return isObject(value);
}

registerWorkbenchContribution2(
	HostedOmniWebBridgeContribution.ID,
	HostedOmniWebBridgeContribution,
	WorkbenchPhase.AfterRestored
);

function registerHostedOmniWebShellCommand(
	id: string,
	title: ICommandActionTitle,
	run: (
		shellService: IHucodeHostedShellService
	) => Promise<HucodeHostedShellOperationOutcome>
) {
	return registerOmniShellAction2(id, class extends Action2 {
		constructor() {
			super({
				id,
				title,
				f1: true,
				precondition: IsHostedOmniWorkspaceContext,
			});
		}

		override async run(accessor: ServicesAccessor): Promise<void> {
			const environmentService = accessor.get(IWorkbenchEnvironmentService);
			if (!environmentService.isHostedOmniWorkspace ||
				!environmentService.hostedInstanceId) {
				return;
			}

			const shellService = accessor.get(IHucodeHostedShellService);
			const notificationService = accessor.get(INotificationService);
			const outcome = isHucodeHostedShellServiceAvailable(shellService)
				? await run(shellService)
				: HucodeHostedShellOperationOutcome.Unavailable;
			notifyHucodeHostedOperationOutcome(
				title.value,
				outcome,
				notificationService
			);
		}
	});
}
