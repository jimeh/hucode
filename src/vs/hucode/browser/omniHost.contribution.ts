/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import { getWindowId } from '../../base/browser/dom.js';
import { mainWindow } from '../../base/browser/window.js';
import {
	IWorkbenchContribution,
	registerWorkbenchContribution2,
	WorkbenchPhase,
} from '../../workbench/common/contributions.js';
import { IWorkbenchLayoutService, Parts } from
	'../../workbench/services/layout/browser/layoutService.js';
import { IWorkbenchEnvironmentService } from
	'../../workbench/services/environment/common/environmentService.js';
import { IHucodeShellControllerService } from
	'../../platform/window/common/hucodeShellControllerService.js';
import { ICommandService } from '../../platform/commands/common/commands.js';
import { FOCUS_WORKSPACE_COMMAND_ID } from
	'../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	IHucodeOmniSmokeTestDriverTarget,
	registerOmniSmokeTestDriver,
} from './omniSmokeTestDriver.js';
import './omniAppearanceProjection.contribution.js';
import './omniWindowUI.js';

class OmniWindowShellContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.omniWindowShell';

	constructor(
		@IWorkbenchEnvironmentService
		private readonly environmentService: IWorkbenchEnvironmentService,
		@IWorkbenchLayoutService
		private readonly layoutService: IWorkbenchLayoutService,
		@IHucodeShellControllerService
		private readonly shellService: IHucodeShellControllerService,
	) {
		super();

		if (!this.environmentService.isOmniWindow) {
			return;
		}

		this.updateProjectsSidebarVisibility();
		this._register(this.layoutService.onDidChangePartVisibility(change => {
			if (change.partId === Parts.SIDEBAR_PART) {
				this.updateProjectsSidebarVisibility();
			}
		}));
	}

	private updateProjectsSidebarVisibility(): void {
		void this.shellService.setProjectsSidebarVisible(
			this.layoutService.isVisible(Parts.SIDEBAR_PART)
		);
	}
}

/** Registers the enabled smoke-test driver only in a trusted Omni shell. */
class OmniSmokeTestDriverContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.omniSmokeTestDriver';

	constructor(
		@IWorkbenchEnvironmentService
		environmentService: IWorkbenchEnvironmentService,
		@IHucodeShellControllerService
		shellService: IHucodeShellControllerService,
		@ICommandService commandService: ICommandService,
	) {
		super();
		this._register(registerOmniSmokeTestDriver({
			target: mainWindow as IHucodeOmniSmokeTestDriverTarget,
			enableSmokeTestDriver:
				!!environmentService.enableSmokeTestDriver,
			isOmniShellWindow: environmentService.isOmniShellWindow,
			windowId: getWindowId(mainWindow),
			openWorkspace: (_windowId, worktreePath) =>
				shellService.openWorkspace(worktreePath),
			crashWorkspace: (_windowId, instanceId) =>
				shellService.crashWorkspaceRendererForSmokeTest(instanceId),
			suspendWorkspace: (_windowId, instanceId) =>
				shellService.suspendWorkspace(instanceId),
			reloadWorkspace: _windowId => shellService.reloadWorkspace(),
			focusWorkspace: _windowId => commandService.executeCommand(
				FOCUS_WORKSPACE_COMMAND_ID
			),
		}));
	}
}

registerWorkbenchContribution2(
	OmniSmokeTestDriverContribution.ID,
	OmniSmokeTestDriverContribution,
	WorkbenchPhase.BlockRestore
);

registerWorkbenchContribution2(
	OmniWindowShellContribution.ID,
	OmniWindowShellContribution,
	WorkbenchPhase.AfterRestored
);
