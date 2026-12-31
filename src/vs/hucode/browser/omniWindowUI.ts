/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../nls.js';
import {
	Action2,
	type IAction2Options,
} from '../../platform/actions/common/actions.js';
import type { ILocalizedString } from
	'../../platform/action/common/action.js';
import { registerOmniShellAction2 } from './omniShellCommandRegistration.js';
import { ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { IsOmniWindowContext } from '../../workbench/common/contextkeys.js';
import { IsDevelopmentContext } from '../../platform/contextkey/common/contextkeys.js';
import { ContextKeyExpr } from '../../platform/contextkey/common/contextkey.js';
import { KeyCode, KeyMod } from '../../base/common/keyCodes.js';
import { KeybindingWeight } from '../../platform/keybinding/common/keybindingsRegistry.js';
import {
	CLOSE_WORKSPACE_COMMAND_ID,
	FOCUS_PROJECT_PANE_COMMAND_ID,
	FOCUS_WORKSPACE_COMMAND_ID,
	OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
	OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
	RELOAD_WORKSPACE_COMMAND_ID,
} from '../../platform/window/common/hucodeOmniCommandRouting.js';
import { IHucodeShellControllerService } from
	'../../platform/window/common/hucodeShellControllerService.js';
import { INotificationService } from
	'../../platform/notification/common/notification.js';
import { IProjectManagerService } from
	'../../platform/projectManager/common/projectManager.js';
import { IHostService } from '../../workbench/services/host/browser/host.js';
import { IWorkbenchEnvironmentService } from
	'../../workbench/services/environment/common/environmentService.js';
import { IWorkbenchLayoutService, Parts } from
	'../../workbench/services/layout/browser/layoutService.js';
import {
	openSelectionInOmniWindow,
	openSelectionInStandaloneWindow,
} from './omniSelectionOpen.js';
import { getSelectedProjectSwitcherTarget } from
	'./projectSwitcher/projectSwitcher.contribution.js';
import { createFolderPathComparer } from
	'./projectSwitcher/projectSwitcherCommon.js';

abstract class BaseOmniWindowAction extends Action2 {
	constructor(
		id: string,
		title: ILocalizedString,
		keybinding?: IAction2Options['keybinding']
	) {
		super({
			id,
			title,
			f1: true,
			precondition: IsOmniWindowContext,
			keybinding
		});
	}
}

registerOmniShellAction2(FOCUS_PROJECT_PANE_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			FOCUS_PROJECT_PANE_COMMAND_ID,
			localize2(
				'omniWindowFocusProjectPane',
				'Omni-Window: Focus Project Pane'
			)
		);
	}

	override run(accessor: ServicesAccessor): void {
		accessor.get(IWorkbenchLayoutService).focusPart(Parts.SIDEBAR_PART);
	}
});

registerOmniShellAction2(OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
			localize2(
				'omniWindowOpenSelectedInOmniWindow',
				'Omni-Window: Open Selected Worktree'
			)
		);
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return openSelectionInOmniWindow(
			getSelectedProjectSwitcherTarget(),
			accessor.get(IHucodeShellControllerService),
			accessor.get(IProjectManagerService),
			accessor.get(INotificationService),
			localize(
				'omniSelectWorktreeFirst',
				'Select a project or worktree first.'
			)
		);
	}
});

registerOmniShellAction2(OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
			localize2(
				'omniWindowOpenSelectedInNewWindow',
				'Omni-Window: Open Selected Worktree In New Window'
			)
		);
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return openSelectionInStandaloneWindow(
			getSelectedProjectSwitcherTarget(),
			accessor.get(IHostService),
			accessor.get(IHucodeShellControllerService),
			accessor.get(IProjectManagerService),
			accessor.get(INotificationService),
			createFolderPathComparer(accessor.get(IWorkbenchEnvironmentService)),
			localize(
				'omniSelectWorktreeFirstStandalone',
				'Select a project or worktree first.'
			)
		);
	}
});

registerOmniShellAction2(FOCUS_WORKSPACE_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			FOCUS_WORKSPACE_COMMAND_ID,
			localize2(
				'omniWindowFocusWorkspace',
				'Omni-Window: Focus Workspace'
			)
		);
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return accessor.get(IHucodeShellControllerService).focusWorkspace();
	}
});

registerOmniShellAction2(RELOAD_WORKSPACE_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			RELOAD_WORKSPACE_COMMAND_ID,
			localize2(
				'omniWindowReloadWorkspace',
				'Omni-Window: Reload Workspace'
			),
			{
				weight: KeybindingWeight.WorkbenchContrib + 50,
				when: ContextKeyExpr.and(
					IsDevelopmentContext,
					IsOmniWindowContext
				),
				primary: KeyMod.CtrlCmd | KeyCode.KeyR
			}
		);
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return accessor.get(IHucodeShellControllerService).reloadWorkspace();
	}
});

registerOmniShellAction2(CLOSE_WORKSPACE_COMMAND_ID, class extends BaseOmniWindowAction {
	constructor() {
		super(
			CLOSE_WORKSPACE_COMMAND_ID,
			localize2(
				'omniWindowCloseWorkspace',
				'Omni-Window: Close Workspace'
			)
		);
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IHucodeShellControllerService).closeWorkspace();
	}
});
