/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../base/browser/window.js';
import { basename } from '../../../base/common/path.js';
import { isWeb } from '../../../base/common/platform.js';
import { localize, localize2 } from '../../../nls.js';
import { Action2, registerAction2 } from
	'../../../platform/actions/common/actions.js';
import { ServicesAccessor } from
	'../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import { IProjectManagerService } from
	'../../../platform/projectManager/common/projectManager.js';
import { IQuickInputService } from
	'../../../platform/quickinput/common/quickInput.js';
import { TreeViewItemHandleArg } from
	'../../../workbench/common/views.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import { IHucodeShellControllerService } from
	'../../../platform/window/common/hucodeShellControllerService.js';
import {
	createFolderPathComparer,
	RENAME_PROJECT_COMMAND_ID,
	RENAME_WORKTREE_COMMAND_ID,
} from './projectSwitcherCommon.js';
import { tryForwardShellRenameCommand } from
	'./renameProjectWorktreeRouting.js';

const omniShellControllerUnavailable = localize(
	'omniShellControllerUnavailable',
	'Omni shell controller is unavailable.'
);

function parseProjectHandle(handle: string | undefined): string | undefined {
	if (!handle?.startsWith('project:')) {
		return undefined;
	}

	const [, section, projectId] = handle.split(':', 3);
	if ((section === 'pinned' || section === 'unpinned') && projectId) {
		return projectId;
	}

	return handle.slice('project:'.length);
}

function parseWorktreeHandle(
	handle: string | undefined
): { projectId: string; worktreePath: string } | undefined {
	if (!handle?.startsWith('worktree:')) {
		return undefined;
	}

	const [, projectId, encodedPath] = handle.split(':', 3);
	if (!projectId || !encodedPath) {
		return undefined;
	}

	return {
		projectId,
		worktreePath: decodeURIComponent(encodedPath),
	};
}

function getHandle(
	arg: string | TreeViewItemHandleArg | undefined
): string | undefined {
	if (typeof arg === 'string') {
		return arg;
	}

	return arg?.$treeItemHandle;
}

async function runShellRenameInput<T>(
	quickInputService: IQuickInputService,
	environmentService: IWorkbenchEnvironmentService,
	shellService: IHucodeShellControllerService | undefined,
	callback: () => Promise<T>
): Promise<T> {
	if (environmentService.isOmniWindow) {
		if (!shellService) {
			throw new Error(omniShellControllerUnavailable);
		}
		await shellService.focusShell();
	}

	const result = callback();
	if (environmentService.isOmniWindow) {
		mainWindow.requestAnimationFrame(() => quickInputService.focus());
		mainWindow.setTimeout(() => quickInputService.focus(), 0);
	}

	return result;
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RENAME_PROJECT_COMMAND_ID,
			title: localize2('renameProject', 'Rename Project'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle?: string | TreeViewItemHandleArg
	): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const quickInputService = accessor.get(IQuickInputService);
		const notificationService = accessor.get(INotificationService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const shellService = environmentService.isOmniWindow
			? accessor.get(IHucodeShellControllerService)
			: undefined;

		try {
			const forwarded = shellService
				? await tryForwardShellRenameCommand(
					{
						isOmniWindow: environmentService.isOmniWindow,
						isWebClient: isWeb,
					},
					shellService,
					RENAME_PROJECT_COMMAND_ID,
					handle
				)
				: false;
			if (forwarded) {
				return;
			}

			const projectId = parseProjectHandle(getHandle(handle));
			if (!projectId) {
				return;
			}

			const projects = await projectManagerService.getProjects();
			const project = projects.find(entry => entry.id === projectId);
			if (!project) {
				return;
			}

			const label = await runShellRenameInput(
				quickInputService,
				environmentService,
				shellService,
				() => quickInputService.input({
					prompt: localize('renameProjectPrompt', 'Project label'),
					value: project.label,
					validateInput: async value => value.trim()
						? undefined
						: localize(
							'renameProjectValidate',
							'Project label is required.'
						),
				})
			);
			if (!label) {
				return;
			}

			await projectManagerService.renameProject(projectId, label);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RENAME_WORKTREE_COMMAND_ID,
			title: localize2('renameWorktree', 'Rename Worktree'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle?: string | TreeViewItemHandleArg
	): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const quickInputService = accessor.get(IQuickInputService);
		const notificationService = accessor.get(INotificationService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const shellService = environmentService.isOmniWindow
			? accessor.get(IHucodeShellControllerService)
			: undefined;

		try {
			const forwarded = shellService
				? await tryForwardShellRenameCommand(
					{
						isOmniWindow: environmentService.isOmniWindow,
						isWebClient: isWeb,
					},
					shellService,
					RENAME_WORKTREE_COMMAND_ID,
					handle
				)
				: false;
			if (forwarded) {
				return;
			}

			const parsed = parseWorktreeHandle(getHandle(handle));
			if (!parsed) {
				return;
			}

			const pathsEqual = createFolderPathComparer(environmentService);
			const projects = await projectManagerService.getProjects();
			const project = projects.find(entry => entry.id === parsed.projectId);
			const worktree = project?.worktrees.find(entry =>
				pathsEqual(entry.path, parsed.worktreePath)
			);
			if (!project || !worktree) {
				return;
			}

			const defaultLabel = worktree.isMain
				? localize('localWorktree', 'local')
				: basename(worktree.path);
			const currentLabel = worktree.customLabel ?? defaultLabel;
			const label = await runShellRenameInput(
				quickInputService,
				environmentService,
				shellService,
				() => quickInputService.input({
					prompt: localize('renameWorktreePrompt', 'Worktree label'),
					value: currentLabel,
					validateInput: async value => value.trim()
						? undefined
						: localize(
							'renameWorktreeValidate',
							'Worktree label is required.'
						),
				})
			);
			// Confirming the prefilled default would otherwise store it as a
			// custom name, which branch-priority rows show instead of the branch.
			if (!label || label.trim() === currentLabel) {
				return;
			}

			await projectManagerService.renameWorktree(
				parsed.projectId,
				parsed.worktreePath,
				label
			);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});
