/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Event } from '../../../base/common/event.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from
	'../../../platform/commands/common/commands.js';
import { IConfigurationService } from
	'../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from
	'../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from
	'../../../platform/contextview/browser/contextView.js';
import { TestInstantiationService } from
	'../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ILabelService } from
	'../../../platform/label/common/label.js';
import { ILogService, NullLogService } from
	'../../../platform/log/common/log.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import { IProjectManagerService } from
	'../../../platform/projectManager/common/projectManager.js';
import { IStorageService } from
	'../../../platform/storage/common/storage.js';
import {
	CLOSE_WORKSPACE_COMMAND_ID,
	FOCUS_PROJECT_PANE_COMMAND_ID,
	FOCUS_WORKSPACE_COMMAND_ID,
	OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
	OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
	RELOAD_WORKSPACE_COMMAND_ID,
} from '../../../platform/window/common/hucodeOmniCommandRouting.js';
import { IHucodeShellControllerService } from
	'../../../platform/window/common/hucodeShellControllerService.js';
import { IWorkspaceContextService } from
	'../../../platform/workspace/common/workspace.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import { IHostService } from
	'../../../workbench/services/host/browser/host.js';
import { IWorkbenchLayoutService } from
	'../../../workbench/services/layout/browser/layoutService.js';
import '../../browser/omniWindowUI.js';
import { ProjectSwitcherWidget } from
	'../../browser/projectSwitcher/projectSwitcher.contribution.js';

suite('OmniWindowUI', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	/** Stubs the services only; no workbench contribution is instantiated. */
	function createServices(calls: string[]): TestInstantiationService {
		const services = disposables.add(new TestInstantiationService());
		services.stub(IWorkbenchLayoutService, {
			focusPart: (part: string) => { calls.push(`focusPart:${part}`); },
		} as unknown as IWorkbenchLayoutService);
		services.stub(INotificationService, {
			info: (message: string) => { calls.push(`info:${message}`); },
		} as unknown as INotificationService);
		services.stub(IProjectManagerService, {
			onDidChangeProjects: Event.None,
			onDidChangeGitWorktreeTargets: Event.None,
			clearGitWorktreeTargets: async () => undefined,
			setLastActiveWorktree: async (projectId: string, path: string) => {
				calls.push(`setLastActive:${projectId}:${path}`);
			},
		} as unknown as IProjectManagerService);
		services.stub(IWorkbenchEnvironmentService, {});
		services.stub(IHostService, {
			onDidChangeFocus: Event.None,
			openWindow: async (toOpen: readonly { folderUri: URI }[]) => {
				calls.push(`openWindow:${toOpen[0].folderUri.path}`);
			},
		} as unknown as IHostService);
		services.stub(IHucodeShellControllerService, {
			onDidChangeState: Event.None,
			getState: async () => ({ instances: [] }),
			setProjectSwitcherNavigationState: async () => undefined,
			focusNormalWindowByPath: async () => false,
			prepareWorkspaceForStandaloneOpen: async () => 'open-by-caller',
			openWorkspace: async (path: string, projectId?: string) => {
				calls.push(`openWorkspace:${path}:${projectId}`);
			},
			focusWorkspace: async () => { calls.push('focusWorkspace'); },
			reloadWorkspace: async () => { calls.push('reloadWorkspace'); },
			closeWorkspace: async () => { calls.push('closeWorkspace'); },
		} as unknown as IHucodeShellControllerService);
		return services;
	}

	/** Makes a Projects widget with a focused worktree row the current one. */
	function focusWorktreeRow(services: TestInstantiationService): void {
		services.stub(IContextMenuService, {});
		services.stub(IContextKeyService, {
			createKey: () => ({ set: () => undefined }),
		} as unknown as IContextKeyService);
		services.stub(IWorkspaceContextService, {
			onDidChangeWorkspaceFolders: Event.None,
			onDidChangeWorkbenchState: Event.None,
		});
		services.stub(ICommandService, {});
		services.stub(IStorageService, {
			get: () => undefined,
			store: () => undefined,
		} as unknown as IStorageService);
		services.stub(IWorkbenchEnvironmentService, { isOmniWindow: true });
		services.stub(ILabelService, {});
		services.stub(IConfigurationService, {
			onDidChangeConfiguration: Event.None,
			getValue: () => undefined,
		} as unknown as IConfigurationService);
		services.stub(ILogService, new NullLogService());
		const widget = disposables.add(
			services.createInstance(ProjectSwitcherWidget)
		);
		Reflect.set(widget, 'tree', {
			getFocus: () => [{
				kind: 'worktree',
				projectId: 'project',
				worktreePath: '/repo',
			}],
		});
	}

	async function runCommand(
		services: TestInstantiationService,
		id: string
	): Promise<void> {
		const command = CommandsRegistry.getCommand(id);
		assert.ok(command, `missing command ${id}`);
		await services.invokeFunction(command.handler);
	}

	const selectFirst = 'info:Select a project or worktree first.';
	for (const { id, selected, expected } of [
		{
			id: FOCUS_PROJECT_PANE_COMMAND_ID,
			expected: ['focusPart:workbench.parts.sidebar'],
		},
		{ id: FOCUS_WORKSPACE_COMMAND_ID, expected: ['focusWorkspace'] },
		{ id: RELOAD_WORKSPACE_COMMAND_ID, expected: ['reloadWorkspace'] },
		{ id: CLOSE_WORKSPACE_COMMAND_ID, expected: ['closeWorkspace'] },
		{
			id: OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
			expected: [selectFirst],
		},
		{
			id: OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
			expected: [selectFirst],
		},
		{
			id: OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
			selected: true,
			expected: [
				'openWorkspace:/repo:project',
				'setLastActive:project:/repo',
				'focusWorkspace',
			],
		},
		{
			id: OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
			selected: true,
			expected: [
				'openWindow:/repo',
				'setLastActive:project:/repo',
			],
		},
	]) {
		const selection = selected ? ' for the focused worktree' : '';
		test(`runs ${id}${selection}`, async () => {
			const calls: string[] = [];
			const services = createServices(calls);
			if (selected) {
				focusWorktreeRow(services);
			}

			await runCommand(services, id);

			assert.deepStrictEqual(calls, expected);
		});
	}
});
