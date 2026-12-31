/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../base/browser/window.js';
import { Codicon } from '../../../base/common/codicons.js';
import { getErrorMessage } from '../../../base/common/errors.js';
import { Event } from '../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../base/common/keyCodes.js';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { basename } from '../../../base/common/path.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { URI } from '../../../base/common/uri.js';
import { localize, localize2 } from '../../../nls.js';
import { Action2, registerAction2 } from
	'../../../platform/actions/common/actions.js';
import { HucodeMenuId } from
	'../../../platform/actions/common/hucodeMenuIds.js';
import { ContextKeyExpr } from
	'../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from
	'../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from
	'../../../platform/keybinding/common/keybinding.js';
import { KeybindingsRegistry, KeybindingWeight } from
	'../../../platform/keybinding/common/keybindingsRegistry.js';
import { ILabelService } from
	'../../../platform/label/common/label.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import {
	IProjectManagerService,
	ProjectRecord,
	WorktreeRecord,
} from '../../../platform/projectManager/common/projectManager.js';
import { getProjectFolderPath } from
	'../../../platform/projectManager/common/projectFolderPath.js';
import { IQuickInputService, IQuickNavigateConfiguration } from
	'../../../platform/quickinput/common/quickInput.js';
import {
	IHucodeHostedNavigationSnapshot,
	IHucodeHostedNavigationTarget,
	IHucodeHostedShellService,
	isHucodeHostedShellServiceAvailable,
} from '../../../platform/window/common/hucodeHostedShellService.js';
import { IWorkspaceContextService, WorkbenchState } from
	'../../../platform/workspace/common/workspace.js';
import { getQuickNavigateHandler, inQuickPickContext } from
	'../../../workbench/browser/quickaccess.js';
import { IHostService } from
	'../../../workbench/services/host/browser/host.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import {
	IsHostedOmniWorkspaceContext,
	IsOmniWindowContext,
} from '../../../workbench/common/contextkeys.js';
import {
	combineProjectSwitcherTargets,
	compareSwitchWorktreePicks,
	filterSwitchWorktreePicks,
	getAdjacentProjectWorktreeTarget,
	getDefaultSwitchWorktreeActivePick,
	getLastActiveSwitchWorkbenchPick,
	getLoadedProjectWorktreeTargets,
	getLoadedSwitchWorktreePicks,
	getRetainedWorkbenchQuickPickPresentation,
	getVisualProjectWorktreeTargets,
	IProjectSwitcherSelectionTarget,
	reviveHucodeHostedNavigationProjects,
	SwitchWorktreeQuickPick,
	SwitchWorktreeSearchField,
	withSwitchWorktreeSeparators,
} from '../../common/projectSwitcher/switchProjectWorktreeModel.js';
import {
	DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
	ProjectSwitcherOmniSection,
} from '../../common/projectSwitcher/projectSwitcherViewState.js';
import { getRetainedWorkbenchPresentation } from
	'../../common/projectSwitcher/projectSwitcherTreeModel.js';
import {
	IHucodeHostedWorkspaceState,
} from '../../common/omniWindow.js';
import { IHucodeShellControllerService } from
	'../../../platform/window/common/hucodeShellControllerService.js';
import { isHostedWorkspaceAvailable } from
	'../../common/hostedWorkspaceState.js';
import { Menus } from '../menus.js';
import {
	ProjectsSidebarHiddenContext,
	ProjectsTitleBarControlsEnabledContext,
} from
	'../omniProjectsSidebarActions.js';
import {
	createFolderPathComparer,
	FolderPathComparer,
	getProjectFolderPathLabel,
	getWorktreeDisplayLabel,
	QUICK_SWITCH_LOADED_WORKTREE_COMMAND_ID,
	QUICK_SWITCH_LOADED_WORKTREE_CONTEXT_KEY,
	QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_NEXT_COMMAND_ID,
	QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_PREVIOUS_COMMAND_ID,
	SWITCH_LAST_ACTIVE_WORKTREE_COMMAND_ID,
	SWITCH_NEXT_LOADED_WORKTREE_COMMAND_ID,
	SWITCH_NEXT_WORKTREE_COMMAND_ID,
	SWITCH_PREVIOUS_LOADED_WORKTREE_COMMAND_ID,
	SWITCH_PREVIOUS_WORKTREE_COMMAND_ID,
	SWITCH_WORKTREE_COMMAND_ID,
} from './projectSwitcherCommon.js';
import {
	openProjectSwitcherTargetInWindow,
} from './openProjectSwitcherTarget.js';

export type { IProjectSwitcherSelectionTarget } from
	'../../common/projectSwitcher/switchProjectWorktreeModel.js';
export { setLastActiveWorktreeBestEffort } from './openProjectSwitcherTarget.js';

const omniShellControllerUnavailable = localize(
	'omniShellControllerUnavailable',
	'Omni shell controller is unavailable.'
);

interface ILoadedWorkbenchWorktree {
	readonly path: string;
	readonly lastActiveAt?: number;
}

function getProjectPickLabel(project: ProjectRecord): string {
	const projectBasename = basename(getProjectFolderPath(URI.revive(project.rootUri)));
	const projectLabel = project.label === projectBasename
		? project.label
		: `${project.label} (${projectBasename})`;

	return projectLabel;
}

function getWorktreePickIconClass(worktree: WorktreeRecord): string {
	return ThemeIcon.asClassName(
		worktree.isMain ? Codicon.repo : Codicon.gitBranch
	);
}

function getWorktreePickDescription(
	worktree: WorktreeRecord,
	worktreeLabel: string
): string {
	const worktreeBasename = basename(worktree.path);
	return worktree.isMain ||
		worktreeLabel === worktreeBasename
		? worktreeLabel
		: `${worktreeLabel} (${worktreeBasename})`;
}

function getWorktreeBranchLabel(worktree: WorktreeRecord): string {
	return worktree.branch ??
		(worktree.isDetached
			? localize('detachedWorktree', 'Detached')
			: localize('unknownWorktreeBranch', 'Unknown branch'));
}

function getWorktreePickDetail(
	worktree: WorktreeRecord,
	labelService: ILabelService
): string {
	const branchLabel = getWorktreeBranchLabel(worktree);
	const pathLabel = getProjectFolderPathLabel(labelService, worktree.path);

	return `${branchLabel} - ${pathLabel}`;
}

function getSwitchWorktreeSearchFields(
	projectLabel: string,
	worktreeDescription: string,
	branchLabel: string
): readonly SwitchWorktreeSearchField[] {
	return [
		{ target: 'label', text: projectLabel },
		{ target: 'description', text: worktreeDescription },
		{ target: 'detail', text: branchLabel },
	];
}

function getSwitchWorktreePicks(
	projects: readonly ProjectRecord[],
	activeWorktreePath: string | undefined,
	loadedWorktrees: readonly ILoadedWorkbenchWorktree[],
	labelService: ILabelService,
	pathsEqual: FolderPathComparer
): SwitchWorktreeQuickPick[] {
	const picks: SwitchWorktreeQuickPick[] = [];
	const logicalTargets = getVisualProjectWorktreeTargets(projects);
	for (const project of projects) {
		for (const [worktreeOrder, worktree] of project.worktrees.entries()) {
			const worktreeLabel = getWorktreeDisplayLabel(worktree);
			const branchLabel = getWorktreeBranchLabel(worktree);
			const projectLabel = getProjectPickLabel(project);
			const isCurrent = activeWorktreePath !== undefined &&
				pathsEqual(activeWorktreePath, worktree.path);
			const worktreeDescription = getWorktreePickDescription(
				worktree,
				worktreeLabel
			);
			const loadedWorktree = loadedWorktrees.find(entry =>
				pathsEqual(entry.path, worktree.path)
			);
			const logicalOrder = logicalTargets.findIndex(target =>
				pathsEqual(target.worktreePath, worktree.path)
			);
			picks.push({
				projectId: project.id,
				worktreePath: worktree.path,
				isCurrent,
				isLoaded: isCurrent || !!loadedWorktree,
				lastVisitedAt: loadedWorktree?.lastActiveAt ??
					worktree.lastVisitedAt,
				logicalOrder: logicalOrder < 0
					? Number.MAX_SAFE_INTEGER
					: logicalOrder,
				projectOrder: project.order,
				worktreeOrder,
				label: projectLabel,
				iconClass: getWorktreePickIconClass(worktree),
				description: worktreeDescription,
				detail: getWorktreePickDetail(worktree, labelService),
				tooltip: worktree.path,
				searchFields: getSwitchWorktreeSearchFields(
					projectLabel,
					worktreeDescription,
					branchLabel
				),
			});
		}
	}

	return picks.sort(compareSwitchWorktreePicks);
}

function getRetainedWorkbenchPicks(
	state: IHucodeHostedWorkspaceState | undefined,
	activeWorktreePath: string | undefined,
	labelService: ILabelService,
	pathsEqual: FolderPathComparer
): SwitchWorktreeQuickPick[] {
	if (!state) {
		return [];
	}
	return (state.retainedWorkbenches ?? [])
		.toSorted((a, b) => a.order - b.order)
		.map(record => {
			const presentation = getRetainedWorkbenchPresentation(
				record,
				path => getProjectFolderPathLabel(labelService, path)
			);
			const path = presentation.path;
			const instance = state.instances.find(candidate =>
				pathsEqual(candidate.worktreePath, path)
			);
			const isLoaded = !!instance && isHostedWorkspaceAvailable(instance);
			const lifecycleState = instance?.state ??
				(record.folderStatus === 'missing'
					? 'missing'
					: record.desiredState === 'loaded' ? 'dormant' : 'unloaded');
			const isDormant = lifecycleState === 'dormant';
			const quickPickPresentation =
				getRetainedWorkbenchQuickPickPresentation(
					presentation.label,
					presentation.pathLabel,
					path
				);
			return {
				worktreePath: path,
				isCurrent: activeWorktreePath !== undefined &&
					pathsEqual(activeWorktreePath, path),
				isLoaded,
				isDormant,
				lastVisitedAt: instance?.lastActiveAt ?? record.lastActiveAt,
				logicalOrder: record.order,
				projectOrder: -1,
				worktreeOrder: record.order,
				...quickPickPresentation,
				iconClass: ThemeIcon.asClassName(
					lifecycleState === 'restore-pending' ||
						lifecycleState === 'loading'
						? ThemeIcon.modify(Codicon.loading, 'spin')
						: isDormant ? Codicon.debugPause
							: lifecycleState === 'unloaded'
								? Codicon.circleOutline
								: lifecycleState === 'missing' ||
									lifecycleState === 'crashed'
									? Codicon.warning
									: Codicon.window
				),
			};
		});
}

/**
 * Reads the shell-owned hosted workspace state without allowing a hosted child
 * to authoritatively reconcile the complete project catalog.
 */
export async function getOmniHostedWorkspaceState(
	environmentService: IWorkbenchEnvironmentService,
	shellService: IHucodeShellControllerService | undefined,
	_projects: readonly ProjectRecord[]
): Promise<IHucodeHostedWorkspaceState | undefined> {
	if (environmentService.isHostedOmniWorkspace) {
		return undefined;
	}
	if (!environmentService.isOmniShellWindow) {
		return undefined;
	}
	if (!shellService) {
		throw new Error(omniShellControllerUnavailable);
	}
	return shellService.getState();
}

export function getCombinedSwitchWorkbenchPicks(
	projects: readonly ProjectRecord[],
	state: IHucodeHostedWorkspaceState | undefined,
	activeWorktreePath: string | undefined,
	loadedWorktrees: readonly ILoadedWorkbenchWorktree[],
	labelService: ILabelService,
	pathsEqual: FolderPathComparer,
	sectionOrder: readonly ProjectSwitcherOmniSection[] =
		DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
	navigationSnapshot?: IHucodeHostedNavigationSnapshot
): SwitchWorktreeQuickPick[] {
	const navigationTarget = (path: string) =>
		navigationSnapshot?.targets.find(candidate =>
			pathsEqual(getProjectFolderPath(URI.revive(candidate.folderUri)), path)
		);
	const projectPicks = getSwitchWorktreePicks(
		projects,
		activeWorktreePath,
		loadedWorktrees,
		labelService,
		pathsEqual
	).map(pick => {
		const instance = state?.instances.find(candidate =>
			pathsEqual(candidate.worktreePath, pick.worktreePath)
		);
		const lifecycleState = navigationTarget(pick.worktreePath)
			?.lifecycleState ?? instance?.state;
		const icon = !state && !navigationSnapshot
			? undefined
			: lifecycleState === 'restore-pending' ||
				lifecycleState === 'loading'
				? ThemeIcon.modify(Codicon.loading, 'spin')
				: lifecycleState === 'dormant'
					? Codicon.debugPause
					: lifecycleState === 'crashed' ||
						lifecycleState === 'missing'
						? Codicon.warning
						: lifecycleState === 'unloaded' ||
							(!instance && !navigationTarget(pick.worktreePath))
							? Codicon.circleOutline
							: undefined;
		return {
			...pick,
			...(lifecycleState === 'dormant' ? { isDormant: true } : {}),
			lastVisitedAt: navigationTarget(pick.worktreePath)?.lastActiveAt ??
				instance?.lastActiveAt ?? pick.lastVisitedAt,
			...(icon ? { iconClass: ThemeIcon.asClassName(icon) } : {}),
		};
	});
	return combineProjectSwitcherTargets(
		navigationSnapshot
			? getRetainedWorkbenchPicksFromNavigationSnapshot(
				navigationSnapshot,
				activeWorktreePath,
				labelService,
				pathsEqual
			)
			: getRetainedWorkbenchPicks(
				state,
				activeWorktreePath,
				labelService,
				pathsEqual
			),
		projectPicks,
		pathsEqual,
		sectionOrder
	).sort((a, b) => compareSwitchWorktreePicks(
		a,
		b,
		state || navigationSnapshot ? sectionOrder : undefined
	));
}

function getRetainedWorkbenchPicksFromNavigationSnapshot(
	snapshot: IHucodeHostedNavigationSnapshot,
	activeWorktreePath: string | undefined,
	labelService: ILabelService,
	pathsEqual: FolderPathComparer
): SwitchWorktreeQuickPick[] {
	return snapshot.targets
		.filter(target => target.section === 'workbenches')
		.map(target => getRetainedWorkbenchPickFromNavigationTarget(
			target,
			activeWorktreePath,
			labelService,
			pathsEqual
		));
}

function getRetainedWorkbenchPickFromNavigationTarget(
	target: IHucodeHostedNavigationTarget,
	activeWorktreePath: string | undefined,
	labelService: ILabelService,
	pathsEqual: FolderPathComparer
): SwitchWorktreeQuickPick {
	const path = getProjectFolderPath(URI.revive(target.folderUri));
	const label = target.label ?? basename(path);
	const pathLabel = target.pathLabel ?? getProjectFolderPathLabel(labelService, path);
	const lifecycleState = target.lifecycleState;
	return {
		worktreePath: path,
		isCurrent: activeWorktreePath !== undefined &&
			pathsEqual(activeWorktreePath, path),
		isLoaded: lifecycleState === 'loading' || lifecycleState === 'active' ||
			lifecycleState === 'loaded',
		...(lifecycleState === 'dormant' ? { isDormant: true } : {}),
		lastVisitedAt: target.lastActiveAt,
		logicalOrder: target.order,
		projectOrder: -1,
		worktreeOrder: target.order,
		...getRetainedWorkbenchQuickPickPresentation(label, pathLabel, path),
		iconClass: ThemeIcon.asClassName(
			lifecycleState === 'loading'
				? ThemeIcon.modify(Codicon.loading, 'spin')
				: lifecycleState === 'dormant' ? Codicon.debugPause
					: lifecycleState === 'unloaded' ? Codicon.circleOutline
						: lifecycleState === 'missing' ||
							lifecycleState === 'crashed'
							? Codicon.warning
							: Codicon.window
		),
	};
}

/**
 * Resolves the active worktree across shell, hosted, and standalone workbenches.
 */
export async function getActiveWorkbenchWorktreePath(
	environmentService: IWorkbenchEnvironmentService,
	workspaceContextService: IWorkspaceContextService,
	shellService: IHucodeShellControllerService | undefined
): Promise<string | undefined> {
	if (environmentService.isHostedOmniWorkspace) {
		const folderUri = workspaceContextService.getWorkspace().folders[0]?.uri;
		return folderUri && getProjectFolderPath(folderUri);
	}
	if (environmentService.isOmniShellWindow) {
		if (!shellService) {
			throw new Error(omniShellControllerUnavailable);
		}
		const state = await shellService.getState();
		return state.instances.find(instance =>
			instance.instanceId === state.activeInstanceId
		)?.worktreePath;
	}
	if (workspaceContextService.getWorkbenchState() !== WorkbenchState.FOLDER) {
		return undefined;
	}

	const folderUri = workspaceContextService.getWorkspace().folders[0]?.uri;
	return folderUri?.scheme === 'file' ? folderUri.fsPath : undefined;
}

async function getLoadedWorkbenchWorktreePaths(
	environmentService: IWorkbenchEnvironmentService,
	workspaceContextService: IWorkspaceContextService,
	shellService: IHucodeShellControllerService | undefined,
	navigationSnapshot?: IHucodeHostedNavigationSnapshot
): Promise<readonly string[]> {
	return (await getLoadedWorkbenchWorktrees(
		environmentService,
		workspaceContextService,
		shellService,
		navigationSnapshot
	)).map(worktree => worktree.path);
}

async function getLoadedWorkbenchWorktrees(
	environmentService: IWorkbenchEnvironmentService,
	workspaceContextService: IWorkspaceContextService,
	shellService: IHucodeShellControllerService | undefined,
	navigationSnapshot?: IHucodeHostedNavigationSnapshot
): Promise<readonly ILoadedWorkbenchWorktree[]> {
	if (environmentService.isHostedOmniWorkspace) {
		if (navigationSnapshot) {
			return navigationSnapshot.targets
				.filter(target => target.lifecycleState === 'loading' ||
					target.lifecycleState === 'active' ||
					target.lifecycleState === 'loaded')
				.map(target => ({
					path: getProjectFolderPath(URI.revive(target.folderUri)),
					lastActiveAt: target.lastActiveAt,
				}));
		}
		const folderUri = workspaceContextService.getWorkspace().folders[0]?.uri;
		return folderUri ? [{ path: getProjectFolderPath(folderUri) }] : [];
	}
	if (environmentService.isOmniShellWindow) {
		if (!shellService) {
			throw new Error(omniShellControllerUnavailable);
		}
		const state = await shellService.getState();
		return state.instances
			.filter(isHostedWorkspaceAvailable)
			.map(instance => ({
				path: instance.worktreePath,
				lastActiveAt: instance.lastActiveAt,
			}));
	}
	if (workspaceContextService.getWorkbenchState() !== WorkbenchState.FOLDER) {
		return [];
	}

	const folderUri = workspaceContextService.getWorkspace().folders[0]?.uri;
	return folderUri?.scheme === 'file' ? [{ path: folderUri.fsPath }] : [];
}

async function getHostedNavigationSnapshot(
	environmentService: IWorkbenchEnvironmentService,
	hostedShellService: IHucodeHostedShellService | undefined
): Promise<IHucodeHostedNavigationSnapshot | undefined> {
	if (!environmentService.isHostedOmniWorkspace || !hostedShellService ||
		!isHucodeHostedShellServiceAvailable(hostedShellService)) {
		return undefined;
	}
	return hostedShellService.getNavigationSnapshot?.();
}

/** Resolves the switcher catalog without re-reading hosted project authority. */
export async function getProjectSwitcherProjects(
	projectManagerService: IProjectManagerService,
	environmentService: IWorkbenchEnvironmentService,
	navigationSnapshot: IHucodeHostedNavigationSnapshot | undefined
): Promise<readonly ProjectRecord[]> {
	if (environmentService.isHostedOmniWorkspace) {
		const hostedProjects = reviveHucodeHostedNavigationProjects(
			navigationSnapshot
		);
		if (hostedProjects) {
			return hostedProjects;
		}
	}
	return projectManagerService.getProjects();
}

/** Lifetime and presentation options for a Hucode workbench switcher. */
export interface ISwitchWorktreeQuickPickOptions {
	readonly cancelOn?: Event<void>;
	readonly contextKey?: string;
	readonly hideInput?: boolean;
	readonly quickNavigate?: IQuickNavigateConfiguration;
	readonly validateBeforeShow?: () => Promise<boolean>;
}

function getHostedSwitcherQuickPickOptions(
	environmentService: IWorkbenchEnvironmentService,
	hostedShellService: IHucodeHostedShellService | undefined
): ISwitchWorktreeQuickPickOptions {
	if (!environmentService.isHostedOmniWorkspace || !hostedShellService) {
		return {};
	}
	return {
		cancelOn: Event.map(Event.filter(
			hostedShellService.onDidChangeState,
			state => !state.available || !state.active || !state.visible
		), () => undefined),
		validateBeforeShow: async () => {
			const state = await hostedShellService.getState();
			return state.available && state.active && state.visible;
		},
	};
}

export async function openProjectSwitcherTarget(
	target: IProjectSwitcherSelectionTarget,
	projectManagerService: IProjectManagerService,
	environmentService: IWorkbenchEnvironmentService,
	shellService: IHucodeShellControllerService | undefined,
	hostService: IHostService,
	hostedShellService?: IHucodeHostedShellService
): Promise<void> {
	await openProjectSwitcherTargetInWindow(
		target,
		projectManagerService,
		environmentService,
		shellService,
		hostService,
		hostedShellService
	);
}

/** Shows a switcher whose lifetime can be bound to hosted-workbench state. */
export function pickSwitchWorktree(
	quickInputService: IQuickInputService,
	picks: readonly SwitchWorktreeQuickPick[],
	options: ISwitchWorktreeQuickPickOptions = {}
): Promise<SwitchWorktreeQuickPick | undefined> {
	const disposables = new DisposableStore();
	const quickPick =
		disposables.add(quickInputService.createQuickPick<SwitchWorktreeQuickPick>({
			useSeparators: true,
		}));
	quickPick.placeholder = localize(
		'switchWorktreePlaceholder',
		'Select a workbench'
	);
	quickPick.matchOnLabel = false;
	quickPick.matchOnDescription = false;
	quickPick.matchOnDetail = false;
	quickPick.sortByLabel = false;
	quickPick.contextKey = options.contextKey;
	quickPick.hideInput = options.hideInput ?? false;
	quickPick.quickNavigate = options.quickNavigate;
	const setItems = (query: string): void => {
		const filteredPicks = filterSwitchWorktreePicks(picks, query);
		quickPick.items = withSwitchWorktreeSeparators(filteredPicks);
		const activePick = query.trim()
			? filteredPicks[0]
			: getDefaultSwitchWorktreeActivePick(filteredPicks);
		quickPick.activeItems = activePick ? [activePick] : [];
	};
	setItems('');

	return new Promise((resolve, reject) => {
		let didResolve = false;
		let acceptedPick: SwitchWorktreeQuickPick | undefined;
		const finish = (pick: SwitchWorktreeQuickPick | undefined): void => {
			if (didResolve) {
				return;
			}
			didResolve = true;
			disposables.dispose();
			resolve(pick);
		};
		disposables.add(quickPick.onDidAccept(() => {
			acceptedPick = quickPick.selectedItems[0] ?? quickPick.activeItems[0];
			quickPick.hide();
		}));
		disposables.add(quickPick.onDidHide(() => finish(acceptedPick)));
		disposables.add(quickPick.onDidChangeValue(value => setItems(value)));
		if (options.cancelOn) {
			disposables.add(options.cancelOn(() => {
				acceptedPick = undefined;
				quickPick.hide();
				finish(undefined);
			}));
		}

		void (async () => {
			if (options.validateBeforeShow &&
				!await options.validateBeforeShow()) {
				finish(undefined);
				return;
			}
			if (didResolve) {
				return;
			}

			quickPick.show();
			if (!options.hideInput) {
				quickPick.focusOnInput();
				mainWindow.requestAnimationFrame(() => quickPick.focusOnInput());
				mainWindow.setTimeout(() => quickPick.focusOnInput(), 0);
			}
		})().catch(error => {
			if (!didResolve) {
				didResolve = true;
				disposables.dispose();
				reject(error);
			}
		});
	});
}

async function tryForwardShellSwitchCommand(
	commandId: string,
	environmentService: IWorkbenchEnvironmentService,
	shellService: IHucodeShellControllerService | undefined
): Promise<boolean> {
	if (!environmentService.isOmniShellWindow) {
		return false;
	}
	if (!shellService) {
		throw new Error(omniShellControllerUnavailable);
	}

	return shellService.runActionInWorkspace({
		id: commandId,
		from: 'keybinding',
	});
}

async function switchAdjacentProjectWorktree(
	accessor: ServicesAccessor,
	direction: -1 | 1,
	commandId: string,
	loadedOnly = false
): Promise<void> {
	const projectManagerService = accessor.get(IProjectManagerService);
	const notificationService = accessor.get(INotificationService);
	const environmentService = accessor.get(IWorkbenchEnvironmentService);
	const pathsEqual = createFolderPathComparer(environmentService);
	const workspaceContextService = accessor.get(IWorkspaceContextService);
	const shellService = environmentService.isOmniShellWindow
		? accessor.get(IHucodeShellControllerService)
		: undefined;
	const hostService = accessor.get(IHostService);
	const hostedShellService = environmentService.isHostedOmniWorkspace
		? accessor.get(IHucodeHostedShellService)
		: undefined;

	try {
		const forwarded = await tryForwardShellSwitchCommand(
			commandId,
			environmentService,
			shellService
		);
		if (forwarded) {
			return;
		}

		const navigationSnapshot = await getHostedNavigationSnapshot(
			environmentService,
			hostedShellService
		);
		const projects = await getProjectSwitcherProjects(
			projectManagerService,
			environmentService,
			navigationSnapshot
		);
		const omniState = await getOmniHostedWorkspaceState(
			environmentService,
			shellService,
			projects
		);
		const visualTargets = combineProjectSwitcherTargets(
			navigationSnapshot
				? navigationSnapshot.targets
					.filter(target => target.section === 'workbenches')
					.toSorted((a, b) => a.order - b.order)
					.map(target => ({
						worktreePath: getProjectFolderPath(URI.revive(target.folderUri)),
					}))
				: (omniState?.retainedWorkbenches ?? [])
					.toSorted((a, b) => a.order - b.order)
					.map(record => ({
						worktreePath: getProjectFolderPath(URI.revive(record.folderUri)),
					})),
			getVisualProjectWorktreeTargets(projects),
			pathsEqual,
			navigationSnapshot?.sectionOrder ??
			omniState?.projectSwitcherSectionOrder
		);
		const targets = loadedOnly
			? getLoadedProjectWorktreeTargets(
				visualTargets,
				await getLoadedWorkbenchWorktreePaths(
					environmentService,
					workspaceContextService,
					shellService,
					navigationSnapshot
				),
				pathsEqual
			)
			: visualTargets;
		const activeWorktreePath = await getActiveWorkbenchWorktreePath(
			environmentService,
			workspaceContextService,
			shellService
		);
		const target = getAdjacentProjectWorktreeTarget(
			targets,
			activeWorktreePath,
			direction,
			pathsEqual
		);
		if (
			!target ||
			(activeWorktreePath !== undefined &&
				pathsEqual(target.worktreePath, activeWorktreePath))
		) {
			return;
		}

		await openProjectSwitcherTarget(
			target,
			projectManagerService,
			environmentService,
			shellService,
			hostService,
			hostedShellService
		);
	} catch (error) {
		notificationService.error(getErrorMessage(error));
	}
}

async function switchLastActiveProjectWorktree(
	accessor: ServicesAccessor
): Promise<void> {
	const projectManagerService = accessor.get(IProjectManagerService);
	const labelService = accessor.get(ILabelService);
	const notificationService = accessor.get(INotificationService);
	const environmentService = accessor.get(IWorkbenchEnvironmentService);
	const pathsEqual = createFolderPathComparer(environmentService);
	const workspaceContextService = accessor.get(IWorkspaceContextService);
	const shellService = environmentService.isOmniShellWindow
		? accessor.get(IHucodeShellControllerService)
		: undefined;
	const hostService = accessor.get(IHostService);
	const hostedShellService = environmentService.isHostedOmniWorkspace
		? accessor.get(IHucodeHostedShellService)
		: undefined;

	try {
		const forwarded = await tryForwardShellSwitchCommand(
			SWITCH_LAST_ACTIVE_WORKTREE_COMMAND_ID,
			environmentService,
			shellService
		);
		if (forwarded) {
			return;
		}

		const navigationSnapshot = await getHostedNavigationSnapshot(
			environmentService,
			hostedShellService
		);
		const projects = await getProjectSwitcherProjects(
			projectManagerService,
			environmentService,
			navigationSnapshot
		);
		const activeWorktreePath = await getActiveWorkbenchWorktreePath(
			environmentService,
			workspaceContextService,
			shellService
		);
		const loadedWorktrees = await getLoadedWorkbenchWorktrees(
			environmentService,
			workspaceContextService,
			shellService,
			navigationSnapshot
		);
		const omniState = await getOmniHostedWorkspaceState(
			environmentService,
			shellService,
			projects
		);
		const picks = getCombinedSwitchWorkbenchPicks(
			projects,
			omniState,
			activeWorktreePath,
			loadedWorktrees,
			labelService,
			pathsEqual,
			navigationSnapshot?.sectionOrder ??
			omniState?.projectSwitcherSectionOrder,
			navigationSnapshot
		);
		const pick = getLastActiveSwitchWorkbenchPick(picks);
		if (
			!pick ||
			(activeWorktreePath !== undefined &&
				pathsEqual(pick.worktreePath, activeWorktreePath))
		) {
			return;
		}

		await openProjectSwitcherTarget(
			pick,
			projectManagerService,
			environmentService,
			shellService,
			hostService,
			hostedShellService
		);
	} catch (error) {
		notificationService.error(getErrorMessage(error));
	}
}

async function quickSwitchLoadedProjectWorktree(
	accessor: ServicesAccessor
): Promise<void> {
	const projectManagerService = accessor.get(IProjectManagerService);
	const quickInputService = accessor.get(IQuickInputService);
	const keybindingService = accessor.get(IKeybindingService);
	const labelService = accessor.get(ILabelService);
	const notificationService = accessor.get(INotificationService);
	const environmentService = accessor.get(IWorkbenchEnvironmentService);
	const pathsEqual = createFolderPathComparer(environmentService);
	const workspaceContextService = accessor.get(IWorkspaceContextService);
	const shellService = environmentService.isOmniShellWindow
		? accessor.get(IHucodeShellControllerService)
		: undefined;
	const hostService = accessor.get(IHostService);
	const hostedShellService = environmentService.isHostedOmniWorkspace
		? accessor.get(IHucodeHostedShellService)
		: undefined;

	try {
		if (environmentService.isOmniShellWindow) {
			if (!shellService) {
				throw new Error(omniShellControllerUnavailable);
			}
			const forwarded = await tryForwardShellSwitchCommand(
				QUICK_SWITCH_LOADED_WORKTREE_COMMAND_ID,
				environmentService,
				shellService
			);
			if (forwarded) {
				return;
			}

			await shellService.focusShell();
		}

		const navigationSnapshot = await getHostedNavigationSnapshot(
			environmentService,
			hostedShellService
		);
		const projects = await getProjectSwitcherProjects(
			projectManagerService,
			environmentService,
			navigationSnapshot
		);
		const activeWorktreePath = await getActiveWorkbenchWorktreePath(
			environmentService,
			workspaceContextService,
			shellService
		);
		const loadedWorktrees = await getLoadedWorkbenchWorktrees(
			environmentService,
			workspaceContextService,
			shellService,
			navigationSnapshot
		);
		const omniState = await getOmniHostedWorkspaceState(
			environmentService,
			shellService,
			projects
		);
		const picks = getLoadedSwitchWorktreePicks(getCombinedSwitchWorkbenchPicks(
			projects,
			omniState,
			activeWorktreePath,
			loadedWorktrees,
			labelService,
			pathsEqual,
			navigationSnapshot?.sectionOrder ??
			omniState?.projectSwitcherSectionOrder,
			navigationSnapshot
		));
		if (!picks.some(pick => !pick.isCurrent)) {
			return;
		}

		const pick = await pickSwitchWorktree(
			quickInputService,
			picks,
			{
				...getHostedSwitcherQuickPickOptions(
					environmentService,
					hostedShellService
				),
				contextKey: QUICK_SWITCH_LOADED_WORKTREE_CONTEXT_KEY,
				hideInput: true,
				quickNavigate: {
					keybindings: keybindingService.lookupKeybindings(
						QUICK_SWITCH_LOADED_WORKTREE_COMMAND_ID
					),
				},
			}
		);
		if (
			!pick ||
			(activeWorktreePath !== undefined &&
				pathsEqual(pick.worktreePath, activeWorktreePath))
		) {
			return;
		}

		await openProjectSwitcherTarget(
			pick,
			projectManagerService,
			environmentService,
			shellService,
			hostService,
			hostedShellService
		);
	} catch (error) {
		notificationService.error(getErrorMessage(error));
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchProjectWorktree',
				'Switch Workbench...'
			),
			icon: Codicon.search,
			menu: [
				{
					id: Menus.SidebarTitle,
					group: 'navigation',
					when: IsOmniWindowContext,
					order: 5,
				},
				{
					id: HucodeMenuId.TitleBarLeft,
					group: 'navigation',
					when: ContextKeyExpr.and(
						IsHostedOmniWorkspaceContext,
						ProjectsSidebarHiddenContext,
						ProjectsTitleBarControlsEnabledContext
					),
					order: 3,
				},
			],
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd | KeyMod.WinCtrl | KeyCode.KeyP,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const quickInputService = accessor.get(IQuickInputService);
		const labelService = accessor.get(ILabelService);
		const notificationService = accessor.get(INotificationService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		const workspaceContextService = accessor.get(IWorkspaceContextService);
		const shellService = environmentService.isOmniShellWindow
			? accessor.get(IHucodeShellControllerService)
			: undefined;
		const hostService = accessor.get(IHostService);
		const hostedShellService = environmentService.isHostedOmniWorkspace
			? accessor.get(IHucodeHostedShellService)
			: undefined;

		try {
			if (environmentService.isOmniShellWindow) {
				if (!shellService) {
					throw new Error(omniShellControllerUnavailable);
				}
				const forwarded = await tryForwardShellSwitchCommand(
					SWITCH_WORKTREE_COMMAND_ID,
					environmentService,
					shellService
				);
				if (forwarded) {
					return;
				}

				await shellService.focusShell();
			}

			const navigationSnapshot = await getHostedNavigationSnapshot(
				environmentService,
				hostedShellService
			);
			const projects = await getProjectSwitcherProjects(
				projectManagerService,
				environmentService,
				navigationSnapshot
			);
			const activeWorktreePath = await getActiveWorkbenchWorktreePath(
				environmentService,
				workspaceContextService,
				shellService
			);
			const loadedWorktrees = await getLoadedWorkbenchWorktrees(
				environmentService,
				workspaceContextService,
				shellService,
				navigationSnapshot
			);
			const omniState = await getOmniHostedWorkspaceState(
				environmentService,
				shellService,
				projects
			);
			const picks = getCombinedSwitchWorkbenchPicks(
				projects,
				omniState,
				activeWorktreePath,
				loadedWorktrees,
				labelService,
				pathsEqual,
				navigationSnapshot?.sectionOrder ??
				omniState?.projectSwitcherSectionOrder,
				navigationSnapshot
			);
			if (!picks.length) {
				notificationService.info(localize(
					'switchWorktreeNoProjects',
					'No workbenches are available.'
				));
				return;
			}

			const pick = await pickSwitchWorktree(
				quickInputService,
				picks,
				getHostedSwitcherQuickPickOptions(
					environmentService,
					hostedShellService
				)
			);
			if (!pick) {
				return;
			}

			await openProjectSwitcherTarget(
				pick,
				projectManagerService,
				environmentService,
				shellService,
				hostService,
				hostedShellService
			);
		} catch (error) {
			notificationService.error(getErrorMessage(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: QUICK_SWITCH_LOADED_WORKTREE_COMMAND_ID,
			title: localize2(
				'quickSwitchLoadedProjectWorktree',
				'Quick Switch Loaded Workbench'
			),
			icon: Codicon.history,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyCode.Tab,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await quickSwitchLoadedProjectWorktree(accessor);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_LAST_ACTIVE_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchLastActiveProjectWorktree',
				'Switch to Last Active Workbench'
			),
			icon: Codicon.history,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyMod.Alt |
						KeyCode.KeyP,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await switchLastActiveProjectWorktree(accessor);
	}
});

const quickSwitchLoadedWorktreeContext = ContextKeyExpr.and(
	inQuickPickContext,
	ContextKeyExpr.has(QUICK_SWITCH_LOADED_WORKTREE_CONTEXT_KEY)
);

KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_NEXT_COMMAND_ID,
	weight: KeybindingWeight.WorkbenchContrib + 50,
	handler: getQuickNavigateHandler(
		QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_NEXT_COMMAND_ID,
		true
	),
	when: quickSwitchLoadedWorktreeContext,
	primary: 0,
	mac: {
		primary: KeyMod.CtrlCmd | KeyMod.WinCtrl | KeyCode.Tab,
	},
});

KeybindingsRegistry.registerCommandAndKeybindingRule({
	id: QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_PREVIOUS_COMMAND_ID,
	weight: KeybindingWeight.WorkbenchContrib + 50,
	handler: getQuickNavigateHandler(
		QUICK_SWITCH_LOADED_WORKTREE_NAVIGATE_PREVIOUS_COMMAND_ID,
		false
	),
	when: quickSwitchLoadedWorktreeContext,
	primary: 0,
	mac: {
		primary: KeyMod.CtrlCmd |
			KeyMod.WinCtrl |
			KeyMod.Shift |
			KeyCode.Tab,
	},
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_PREVIOUS_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchPreviousProjectWorktree',
				'Switch to Previous Workbench'
			),
			icon: Codicon.arrowUp,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyMod.Alt |
						KeyCode.BracketLeft,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await switchAdjacentProjectWorktree(
			accessor,
			-1,
			SWITCH_PREVIOUS_WORKTREE_COMMAND_ID
		);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_PREVIOUS_LOADED_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchPreviousLoadedProjectWorktree',
				'Switch to Previous Loaded Workbench'
			),
			icon: Codicon.arrowUp,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyCode.BracketLeft,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await switchAdjacentProjectWorktree(
			accessor,
			-1,
			SWITCH_PREVIOUS_LOADED_WORKTREE_COMMAND_ID,
			true
		);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_NEXT_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchNextProjectWorktree',
				'Switch to Next Workbench'
			),
			icon: Codicon.arrowDown,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyMod.Alt |
						KeyCode.BracketRight,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await switchAdjacentProjectWorktree(
			accessor,
			1,
			SWITCH_NEXT_WORKTREE_COMMAND_ID
		);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SWITCH_NEXT_LOADED_WORKTREE_COMMAND_ID,
			title: localize2(
				'switchNextLoadedProjectWorktree',
				'Switch to Next Loaded Workbench'
			),
			icon: Codicon.arrowDown,
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib,
				primary: 0,
				mac: {
					primary: KeyMod.CtrlCmd |
						KeyMod.WinCtrl |
						KeyCode.BracketRight,
				},
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		await switchAdjacentProjectWorktree(
			accessor,
			1,
			SWITCH_NEXT_LOADED_WORKTREE_COMMAND_ID,
			true
		);
	}
});
