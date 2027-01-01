/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasDriveLetter, isEqual } from '../../../base/common/extpath.js';
import { Schemas } from '../../../base/common/network.js';
import { basename } from '../../../base/common/path.js';
import { isLinux, isWeb, isWindows } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { RawContextKey } from
	'../../../platform/contextkey/common/contextkey.js';
import { getHucodeServerPathCaseSensitive } from
	'../../../platform/environment/common/hucodeWebConfiguration.js';
import { ILabelService } from '../../../platform/label/common/label.js';
import { WorktreeRecord } from
	'../../../platform/projectManager/common/projectManager.js';
import { isWindowsFolderPath, toServerFolderUriPath } from
	'../../../platform/projectManager/common/projectFolderPath.js';
import { projectManagerPathsEqual } from
	'../../../platform/projectManager/common/projectManagerState.js';
import type { IBrowserWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/browser/environmentService.js';
import type { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';

export {
	ADD_PROJECT_COMMAND_ID,
	COLLAPSE_ALL_PROJECTS_COMMAND_ID,
	GO_BACK_WORKTREE_COMMAND_ID,
	GO_FORWARD_WORKTREE_COMMAND_ID,
	REFRESH_PROJECTS_COMMAND_ID,
} from '../../../platform/window/common/hucodeHostedShellActions.js';

export const SWITCH_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchWorktree';
export const ADD_WORKBENCH_COMMAND_ID =
	'hucode.projectSwitcher.addWorkbench';
export const ProjectSwitcherCanGoBackContext = new RawContextKey<boolean>(
	'hucode.projectSwitcher.canGoBack',
	false,
	localize(
		'projectSwitcherCanGoBack',
		'Whether the Hucode project switcher can navigate back'
	)
);
export const ProjectSwitcherCanGoForwardContext = new RawContextKey<boolean>(
	'hucode.projectSwitcher.canGoForward',
	false,
	localize(
		'projectSwitcherCanGoForward',
		'Whether the Hucode project switcher can navigate forward'
	)
);
export const SWITCH_PREVIOUS_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchPreviousWorktree';
export const SWITCH_NEXT_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchNextWorktree';
export const SWITCH_PREVIOUS_LOADED_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchPreviousLoadedWorktree';
export const SWITCH_NEXT_LOADED_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchNextLoadedWorktree';
export const SWITCH_LAST_ACTIVE_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.switchLastActiveWorktree';
export const QUICK_SWITCH_LOADED_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.quickSwitchLoadedWorktree';
export const QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_NEXT_COMMAND_ID =
	'hucode.projectSwitcher.quickSwitchLoadedWorktreeNavigateNext';
export const QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_PREVIOUS_COMMAND_ID =
	'hucode.projectSwitcher.quickSwitchLoadedWorktreeNavigatePrevious';
export const QUICK_SWITCH_LOADED_WORKTREE_CONTEXT_KEY =
	'inQuickSwitchLoadedProjectWorktree';
export const CREATE_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.createWorktree';
export const RENAME_PROJECT_COMMAND_ID =
	'hucode.projectSwitcher.renameProject';
export const RENAME_WORKTREE_COMMAND_ID =
	'hucode.projectSwitcher.renameWorktree';

/** Only the web environment service has options. */
function getWebOptions(
	environmentService: IWorkbenchEnvironmentService
): IBrowserWorkbenchEnvironmentService['options'] {
	return (environmentService as IBrowserWorkbenchEnvironmentService).options;
}

/**
 * Returns whether folders can differ only in the case of their paths. On the
 * web that depends on the server, not on the system of the browser.
 */
export function isFolderPathCaseSensitive(
	environmentService: IWorkbenchEnvironmentService
): boolean {
	const options = getWebOptions(environmentService);
	return options ? getHucodeServerPathCaseSensitive(options) : isLinux;
}

/** Returns whether two paths are the same folder on the system that holds it. */
export type FolderPathComparer = (pathA: string, pathB: string) => boolean;

/** Creates the comparer for project, worktree and workbench folder paths. */
export function createFolderPathComparer(
	environmentService: IWorkbenchEnvironmentService
): FolderPathComparer {
	const isCaseSensitive = isFolderPathCaseSensitive(environmentService);
	// The server and the web shell compare lowercased paths. `isEqual()` treats
	// a few non-ASCII letters differently.
	return getWebOptions(environmentService)
		? (pathA, pathB) =>
			projectManagerPathsEqual(pathA, pathB, isCaseSensitive)
		: (pathA, pathB) => isEqual(pathA, pathB, !isCaseSensitive);
}

/**
 * Returns the label of a project, worktree or workbench path.
 *
 * Labels of `file` folders follow the browser's system: on Windows they have
 * backslashes and no `~`. Labels of remote folders follow the server's system,
 * once the server has reported it. Until then only the separator is known. They
 * are used where the two systems differ.
 */
export function getProjectFolderPathLabel(
	labelService: ILabelService,
	path: string,
	browserSystem = isWeb ? (isWindows ? 'windows' : 'posix') : undefined
): string {
	const hasDrive = hasDriveLetter(path, true);
	const serverSystem = hasDrive ? 'windows' : 'posix';
	// The label of a remote folder leaves out the host of a UNC path.
	const isUncPath = !hasDrive && isWindowsFolderPath(path);
	return browserSystem && browserSystem !== serverSystem && !isUncPath
		? labelService.getUriLabel(
			URI.from({
				scheme: Schemas.vscodeRemote,
				path: toServerFolderUriPath(path),
			}),
			{ separator: serverSystem === 'windows' ? '\\' : '/' }
		)
		: labelService.getUriLabel(URI.file(path));
}

export function getWorktreeDisplayLabel(worktree: WorktreeRecord): string {
	return worktree.customLabel ??
		(worktree.isMain
			? localize('localWorktree', 'local')
			: basename(worktree.path));
}
