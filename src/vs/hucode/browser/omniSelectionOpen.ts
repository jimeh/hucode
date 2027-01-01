/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { onUnexpectedError } from '../../base/common/errors.js';
import { URI } from '../../base/common/uri.js';
import { INotificationService } from
	'../../platform/notification/common/notification.js';
import { IProjectManagerService } from
	'../../platform/projectManager/common/projectManager.js';
import { IHostService } from '../../workbench/services/host/browser/host.js';
import { IHucodeShellControllerService } from
	'../../platform/window/common/hucodeShellControllerService.js';
import { IProjectSwitcherSelectionTarget } from
	'../common/projectSwitcher/switchProjectWorktreeModel.js';
import {
	focusNormalWindowByPathBestEffort,
	focusWorkspaceBestEffort,
	setLastActiveWorktreeBestEffort,
} from './projectSwitcher/openProjectSwitcherTarget.js';

/**
 * Opens the selected worktree target in the Omni window, or notifies when
 * nothing is selected.
 */
export async function openSelectionInOmniWindow(
	selection: IProjectSwitcherSelectionTarget | undefined,
	shellService: IHucodeShellControllerService,
	projectManagerService: IProjectManagerService,
	notificationService: INotificationService,
	noSelectionMessage: string
): Promise<void> {
	if (!selection) {
		notificationService.info(noSelectionMessage);
		return;
	}

	await openTargetInOmniWindow(
		selection,
		shellService,
		projectManagerService
	);
}

/**
 * Opens a worktree target as a hosted workspace and focuses it, or focuses the
 * normal window that already owns the path. Rejects when the target could not
 * be opened.
 */
export async function openTargetInOmniWindow(
	target: IProjectSwitcherSelectionTarget,
	shellService: IHucodeShellControllerService,
	projectManagerService: IProjectManagerService
): Promise<void> {
	if (await focusNormalWindowByPathBestEffort(
		shellService,
		target.worktreePath
	)) {
		await setLastActiveWorktreeBestEffort(
			projectManagerService,
			target.projectId,
			target.worktreePath
		);
		return;
	}

	await shellService.openWorkspace(
		target.worktreePath,
		target.projectId
	);
	await setLastActiveWorktreeBestEffort(
		projectManagerService,
		target.projectId,
		target.worktreePath
	);
	await focusWorkspaceBestEffort(shellService);
}

/**
 * Opens a selected worktree target in a standalone workbench window. Does
 * nothing when the user closes the target's row before that starts.
 */
export async function openSelectionInStandaloneWindow(
	selection: IProjectSwitcherSelectionTarget | undefined,
	hostService: IHostService,
	shellService: IHucodeShellControllerService,
	projectManagerService: IProjectManagerService,
	notificationService: INotificationService,
	noSelectionMessage: string,
	retainedWorkbench?: {
		readonly id: string;
	}
): Promise<void> {
	if (!selection) {
		notificationService.info(noSelectionMessage);
		return;
	}

	// A hosted workbench knows the path only until it closes.
	const folderPath = await getFolderPathToOpenBestEffort(
		shellService,
		selection.worktreePath
	);
	if (folderPath === undefined) {
		return;
	}
	const disposition = await shellService.prepareWorkspaceForStandaloneOpen({
		folderUri: URI.file(selection.worktreePath).toJSON(),
		retainedWorkbenchId: retainedWorkbench?.id,
	});
	if (disposition === 'failed') {
		return;
	}
	if (disposition === 'opened') {
		await setLastActiveWorktreeBestEffort(
			projectManagerService,
			selection.projectId,
			selection.worktreePath
		);
		return;
	}

	await hostService.openWindow(
		[{ folderUri: URI.file(folderPath) }],
		{ forceNewWindow: true }
	);
	await setLastActiveWorktreeBestEffort(
		projectManagerService,
		selection.projectId,
		selection.worktreePath
	);
}

/**
 * A failed lookup does not prevent the open. Returns undefined when the folder's
 * row was closed meanwhile.
 */
async function getFolderPathToOpenBestEffort(
	shellService: IHucodeShellControllerService,
	folderPath: string
): Promise<string | undefined> {
	try {
		return await shellService.getFolderPathToOpen(folderPath);
	} catch (error) {
		onUnexpectedError(error);
		return folderPath;
	}
}
