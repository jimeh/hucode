/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type {
	IProjectManagerService,
	ProjectRecord,
} from '../../../platform/projectManager/common/projectManager.js';
import type { IHucodeShellControllerService } from
	'../../../platform/window/common/hucodeShellControllerService.js';
import { isHostedWorkspaceAvailable } from
	'../../common/hostedWorkspaceState.js';

export interface IRemoveProjectRouting {
	readonly isOmniWindow: boolean;
}

/**
 * Removes a project after confirming it still exists and the user wants to
 * remove it. In the current Omni window, its workbenches are closed first, the
 * snapshot-active one last. The project stays when one of them stays open, for
 * example because the user cancelled its prompt about unsaved edits.
 */
export async function removeProjectWithHostedWorkbenchCleanup(
	projectId: string,
	routing: IRemoveProjectRouting,
	projectManagerService: Pick<
		IProjectManagerService,
		'getProjects' | 'removeProject'
	>,
	shellService: Pick<
		IHucodeShellControllerService,
		'getState' | 'closeWorkspace'
	>,
	confirmRemoval: (project: ProjectRecord) => Promise<boolean>
): Promise<void> {
	const projects = await projectManagerService.getProjects();
	const project = projects.find(entry => entry.id === projectId);
	if (!project || !await confirmRemoval(project)) {
		return;
	}

	if (routing.isOmniWindow) {
		const state = await shellService.getState();
		const matches = state.instances.filter(instance =>
			instance.projectId === projectId
		);
		const active = matches.find(instance =>
			instance.instanceId === state.activeInstanceId
		);
		// The shell decides whether these attempts overlap; on desktop it runs
		// them one at a time. The snapshot-active workbench closes last because
		// closing it activates a sibling, which can supersede that sibling's
		// in-flight close.
		await Promise.allSettled(matches
			.filter(instance => instance !== active)
			.map(instance => shellService.closeWorkspace(instance.instanceId)));
		if (active) {
			await Promise.allSettled([
				shellService.closeWorkspace(active.instanceId),
			]);
		}
		if (matches.length > 0 && (await shellService.getState()).instances.some(
			instance => instance.projectId === projectId &&
				isHostedWorkspaceAvailable(instance)
		)) {
			return;
		}
	}

	await projectManagerService.removeProject(projectId);
}
