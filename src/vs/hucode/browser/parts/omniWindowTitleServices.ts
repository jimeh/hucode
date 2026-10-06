/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { constObservable, IObservable } from '../../../base/common/observable.js';
import { ResourceMap } from '../../../base/common/map.js';
import { ServiceCollection } from
	'../../../platform/instantiation/common/serviceCollection.js';
import {
	IFocusedSessionHostService,
	ISessionHost,
} from '../../../workbench/services/sessions/browser/sessionHost.js';
import {
	IRecentSessionWorkspace,
	IResolvedSessionWorkspaceFile,
	ISessionWorkspacesService,
	IWorkspaceRecency,
} from '../../../workbench/services/sessions/common/sessionWorkspaces.js';

function unavailableInOmniShell(member: string): Error {
	return new Error(
		`${member} is not available in the Omni shell, which has no Agent Sessions.`
	);
}

/**
 * Stands in for the editor-window session focus tracking that the Omni shell
 * does not register. Upstream `WindowTitle` reads it only in Agents mode, which
 * the shell cannot enter, so any read is a contract change worth surfacing.
 */
class OmniShellFocusedSessionHostService implements IFocusedSessionHostService {

	declare readonly _serviceBrand: undefined;

	get focusedHost(): IObservable<ISessionHost> {
		throw unavailableInOmniShell('IFocusedSessionHostService.focusedHost');
	}

	getFocusedHost(): ISessionHost {
		throw unavailableInOmniShell('IFocusedSessionHostService.getFocusedHost');
	}
}

/**
 * A disabled, empty session workspace catalogue for the Omni shell's window
 * title. Changes are refused because the shell owns no session workspaces.
 */
class OmniShellSessionWorkspacesService implements ISessionWorkspacesService {

	declare readonly _serviceBrand: undefined;

	readonly enabled = constObservable(false);
	readonly managedWorkspaces =
		constObservable<readonly IRecentSessionWorkspace[]>([]);
	readonly recentWorkspaceFiles =
		constObservable<readonly IRecentSessionWorkspace[]>([]);
	readonly workspaces =
		constObservable<readonly IRecentSessionWorkspace[]>([]);

	getWorkspace(): IRecentSessionWorkspace | undefined {
		return undefined;
	}

	async resolveWorkspaceFile(): Promise<IResolvedSessionWorkspaceFile> {
		throw unavailableInOmniShell('ISessionWorkspacesService.resolveWorkspaceFile');
	}

	async createWorkspace(): Promise<IRecentSessionWorkspace> {
		throw unavailableInOmniShell('ISessionWorkspacesService.createWorkspace');
	}

	async updateWorkspace(): Promise<IRecentSessionWorkspace> {
		throw unavailableInOmniShell('ISessionWorkspacesService.updateWorkspace');
	}

	async restoreWorkspaceFile(): Promise<IRecentSessionWorkspace> {
		throw unavailableInOmniShell('ISessionWorkspacesService.restoreWorkspaceFile');
	}

	async removeWorkspace(): Promise<void> {
		throw unavailableInOmniShell('ISessionWorkspacesService.removeWorkspace');
	}

	async openWorkspace(): Promise<IRecentSessionWorkspace> {
		throw unavailableInOmniShell('ISessionWorkspacesService.openWorkspace');
	}

	touchWorkspace(): void { }

	getRecencies(): ResourceMap<IWorkspaceRecency> {
		return new ResourceMap();
	}

	async refresh(): Promise<void> { }
}

/**
 * Returns the Agents-mode services that upstream `WindowTitle` injects but the
 * Omni shell does not register. Scope them to the title's own child
 * instantiation service so no other shell contribution can resolve them.
 */
export function createOmniWindowTitleServices(): ServiceCollection {
	return new ServiceCollection(
		[IFocusedSessionHostService, new OmniShellFocusedSessionHostService()],
		[ISessionWorkspacesService, new OmniShellSessionWorkspacesService()],
	);
}
