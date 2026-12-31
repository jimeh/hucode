/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Codicon } from '../../../base/common/codicons.js';
import { isEqual } from '../../../base/common/extpath.js';
import { basename, dirname } from '../../../base/common/path.js';
import { isLinux } from '../../../base/common/platform.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import {
	GitWorktreeTargetObservation,
	ProjectRecord,
	WorktreeRecord,
} from '../../../platform/projectManager/common/projectManager.js';
import { getProjectFolderPath } from
	'../../../platform/projectManager/common/projectFolderPath.js';
import { projectManagerPathsEqual } from
	'../../../platform/projectManager/common/projectManagerState.js';
import {
	HucodeHostedWorkbenchLifecycleState,
	IHucodeDesktopWorkbenchOwnershipState,
	IHucodeHostedWorkbenchInstance,
	IHucodeHostedWorkspaceState,
} from '../omniWindow.js';
import { PathIndex } from './pathIndex.js';
import {
	DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
	ProjectSwitcherOmniSection,
} from './projectSwitcherViewState.js';
import {
	HucodeOmniWorktreeItemLayout,
	IHucodeRetainedWorkbench,
} from '../retainedWorkbench.js';

/**
 * Context value used by regular project rows in the Projects tree.
 */
export const PROJECT_CONTEXT_VALUE = 'hucode-project';
/**
 * Context value used by pinned project rows in the Projects tree.
 */
export const PINNED_PROJECT_CONTEXT_VALUE = 'hucode-project-pinned';
/**
 * Context value used by regular worktree rows in the Projects tree.
 */
export const WORKTREE_CONTEXT_VALUE = 'hucode-worktree';
/**
 * Context value used by the main worktree row in the Projects tree.
 */
export const MAIN_WORKTREE_CONTEXT_VALUE = 'hucode-worktree-main';
/**
 * Context value used by hosted workbench rows whose git worktree disappeared.
 */
export const MISSING_WORKTREE_CONTEXT_VALUE = 'hucode-worktree-missing';
/**
 * Context value used by pinned/unpinned separator rows.
 */
export const PROJECT_GROUP_SEPARATOR_CONTEXT_VALUE =
	'hucode-project-group-separator';
/**
 * Stable handle for the pinned section separator.
 */
export const PINNED_SEPARATOR_HANDLE = 'separator:pinned';
/**
 * Stable handle for the unpinned section separator.
 */
export const UNPINNED_SEPARATOR_HANDLE = 'separator:unpinned';
export const WORKBENCHES_SECTION_HANDLE = 'section:workbenches';
export const PROJECTS_SECTION_HANDLE = 'section:projects';
export const WORKBENCH_CONTEXT_VALUE = 'hucode-retained-workbench';
export const OMNI_SECTION_CONTEXT_VALUE = 'hucode-omni-section';

/**
 * Visual section a project or worktree row is rendered in.
 */
export type ProjectSwitcherSection = 'pinned' | 'unpinned';

/**
 * Project switcher section for pinned projects and pinned worktrees.
 */
export const PINNED_SECTION: ProjectSwitcherSection = 'pinned';
/**
 * Project switcher section for unpinned projects and worktrees.
 */
export const UNPINNED_SECTION: ProjectSwitcherSection = 'unpinned';

/**
 * Unsaved edits of a row: reported by a loaded workbench, or known only from
 * its backups.
 */
export type ProjectSwitcherUnsavedEdits = 'live' | 'backup';

/**
 * Common row contract for Project Switcher tree items.
 */
export interface ProjectSwitcherBaseItem {
	readonly id: string;
	readonly handle: string;
	readonly kind: 'project' | 'worktree' | 'separator' | 'section' | 'workbench';
	readonly label: string;
	readonly description?: string;
	readonly tooltip?: string;
	readonly contextValue: string;
	readonly themeIcon?: ThemeIcon;
	/** For a project or section, combined from the rows below it. */
	readonly unsavedEdits?: ProjectSwitcherUnsavedEdits;
}

/**
 * Project row rendered by the Project Switcher tree.
 */
export interface ProjectSwitcherProjectItem
	extends ProjectSwitcherBaseItem {
	readonly kind: 'project';
	readonly projectId: string;
	readonly pinned: boolean;
	readonly section: ProjectSwitcherSection;
	readonly rootPath: string;
	readonly hasCustomLabel: boolean;
}

/**
 * Worktree row rendered under a project in the Project Switcher tree.
 */
export interface ProjectSwitcherWorktreeItem
	extends ProjectSwitcherBaseItem {
	readonly kind: 'worktree';
	readonly projectId: string;
	readonly worktreePath: string;
	readonly isMain: boolean;
	readonly pinned: boolean;
	readonly section: ProjectSwitcherSection;
	readonly hostedWorkbenchInstanceId?: string;
	readonly hostedWorkbenchState?: HucodeHostedWorkbenchLifecycleState;
	readonly isActive: boolean;
	readonly desktopOwnershipLocation?:
	'this-omni' | 'another-omni' | 'regular';
	readonly hasCustomLabel: boolean;
	readonly missingGitWorktree: boolean;
	readonly name: string;
	readonly branch?: string;
	readonly path?: string;
}

/**
 * Separator row rendered between pinned and unpinned sections.
 */
export interface ProjectSwitcherSeparatorItem extends ProjectSwitcherBaseItem {
	readonly kind: 'separator';
}

/** Top-level Workbenches or Projects section row. */
export interface ProjectSwitcherSectionItem extends ProjectSwitcherBaseItem {
	readonly kind: 'section';
	readonly sectionKind: 'workbenches' | 'projects';
}

/** Arbitrary folder workbench row. */
export interface ProjectSwitcherWorkbenchItem extends ProjectSwitcherBaseItem {
	readonly kind: 'workbench';
	readonly retainedWorkbenchId: string;
	readonly worktreePath: string;
	readonly desiredState: 'loaded' | 'unloaded';
	readonly hostedWorkbenchInstanceId?: string;
	readonly hostedWorkbenchState: HucodeHostedWorkbenchLifecycleState;
	readonly isActive: boolean;
	readonly desktopOwnershipLocation?:
	'this-omni' | 'another-omni' | 'regular';
	readonly order: number;
	readonly hasCustomLabel: boolean;
	readonly isSessionOnly?: boolean;
	readonly name: string;
	readonly branch?: string;
	readonly path: string;
}

/**
 * Union of all rows that can appear in the Project Switcher tree.
 */
export type ProjectSwitcherItem =
	| ProjectSwitcherProjectItem
	| ProjectSwitcherWorktreeItem
	| ProjectSwitcherSeparatorItem
	| ProjectSwitcherSectionItem
	| ProjectSwitcherWorkbenchItem;

/**
 * Object-tree element used to populate the Project Switcher tree widget.
 */
export interface ProjectSwitcherTreeElement {
	readonly element: ProjectSwitcherItem;
	readonly collapsible?: boolean;
	readonly collapsed?: boolean;
	readonly children?: readonly ProjectSwitcherTreeElement[];
}

/**
 * Built Project Switcher tree roots and handle lookup table.
 */
export interface ProjectSwitcherTreeModel {
	readonly roots: readonly ProjectSwitcherTreeElement[];
	readonly itemsById: Map<string, ProjectSwitcherItem>;
}

/**
 * Applies a user-authored Omni section collapse change to persisted view state.
 * Tree model synchronization events are ignored because they can describe a
 * transient expansion state while roots are being replaced.
 *
 * @returns Whether persisted state changed.
 */
export function applyOmniSectionCollapseChange(
	collapsedSections: Set<string>,
	handle: string,
	collapsed: boolean,
	isSynchronizingTree: boolean
): boolean {
	if (isSynchronizingTree) {
		return false;
	}

	const wasCollapsed = collapsedSections.has(handle);
	if (collapsed) {
		collapsedSections.add(handle);
	} else {
		collapsedSections.delete(handle);
	}

	return wasCollapsed !== collapsed;
}

/**
 * Returns whether an Omni workbench target is intentionally hidden by its
 * collapsed top-level section.
 */
export function isItemInCollapsedOmniSection(
	item: ProjectSwitcherItem,
	collapsedSections: ReadonlySet<string>
): boolean {
	if (item.kind === 'workbench') {
		return collapsedSections.has(WORKBENCHES_SECTION_HANDLE);
	}
	if (item.kind === 'worktree') {
		return collapsedSections.has(PROJECTS_SECTION_HANDLE);
	}

	return false;
}

/**
 * Input state needed to build a Project Switcher tree model.
 */
export interface IProjectSwitcherTreeModelOptions {
	readonly projects: readonly ProjectRecord[];
	readonly collapsedProjectIds: ReadonlySet<string>;
	readonly getPathLabel: (path: string) => string;
	readonly isOmniWindow: boolean;
	readonly activeWorktreePath?: string;
	readonly hostedWorkspaceState: IHucodeHostedWorkspaceState;
	readonly collapsedOmniSections?: ReadonlySet<string>;
	readonly omniSectionOrder?: readonly ProjectSwitcherOmniSection[];
	readonly gitWorktreeObservations?: readonly GitWorktreeTargetObservation[];
	readonly showWorktreePaths?: boolean;
	/**
	 * Folders known to have backups. A folder with a hosted workbench is spelled
	 * like that workbench does, because its backups are stored under that path.
	 */
	readonly workbenchesWithBackups?: ReadonlySet<string>;
	/**
	 * Whether folders can differ only in the case of their paths. Defaults to
	 * what is usual on this system.
	 */
	readonly isPathCaseSensitive?: boolean;
}

/** The options, with the hosted state indexed once for all rows. */
interface IProjectSwitcherTreeModelInput
	extends IProjectSwitcherTreeModelOptions {
	readonly isPathCaseSensitive: boolean;
	readonly instancesByPath: PathIndex<IHucodeHostedWorkbenchInstance>;
	readonly ownershipsByPath: PathIndex<IHucodeDesktopWorkbenchOwnershipState>;
	/** Compares folder paths like the shell does. */
	readonly isSameFolder: (pathA: string, pathB: string) => boolean;
}

/**
 * Encodes a project row handle for a visual section.
 *
 * @param projectId Project manager record identifier.
 * @param section Visual section containing the project row.
 * @returns A stable tree handle in `project:<section>:<projectId>` format.
 */
export function encodeProjectHandle(
	projectId: string,
	section: ProjectSwitcherSection
): string {
	return `project:${section}:${projectId}`;
}

/**
 * Encodes a worktree row handle.
 *
 * @param projectId Project manager record identifier.
 * @param worktreePath Absolute worktree path.
 * @returns A stable tree handle with the worktree path URI-encoded.
 */
export function encodeWorktreeHandle(
	projectId: string,
	worktreePath: string
): string {
	return `worktree:${projectId}:${encodeURIComponent(worktreePath)}`;
}

/**
 * Builds the identity id for a worktree row.
 *
 * @param projectId Project manager record identifier.
 * @param worktreePath Absolute worktree path.
 * @returns A stable row id for the logical project worktree.
 */
export function getWorktreeItemId(
	projectId: string,
	worktreePath: string
): string {
	return encodeWorktreeHandle(projectId, worktreePath);
}

/**
 * Checks whether a hosted workbench is still starting.
 *
 * @param state Hosted workbench lifecycle state.
 * @returns `true` for restore-pending and loading states.
 */
export function isHostedWorkbenchInProgress(
	state: HucodeHostedWorkbenchLifecycleState | undefined
): boolean {
	return state === 'restore-pending' || state === 'loading';
}

/**
 * Type guard for project rows.
 *
 * @param item Candidate Project Switcher row.
 * @returns Whether the row is a project item.
 */
export function isProjectItem(
	item: ProjectSwitcherItem | undefined
): item is ProjectSwitcherProjectItem {
	return item?.kind === 'project';
}

/**
 * Type guard for worktree rows.
 *
 * @param item Candidate Project Switcher row.
 * @returns Whether the row is a worktree item.
 */
export function isWorktreeItem(
	item: ProjectSwitcherItem | undefined
): item is ProjectSwitcherWorktreeItem {
	return item?.kind === 'worktree';
}

/**
 * Type guard for separator rows.
 *
 * @param item Candidate Project Switcher row.
 * @returns Whether the row is a separator item.
 */
export function isSeparatorItem(
	item: ProjectSwitcherItem | undefined
): item is ProjectSwitcherSeparatorItem {
	return item?.kind === 'separator';
}

/** Type guard for top-level Omni section rows. */
export function isOmniSectionItem(
	item: ProjectSwitcherItem | undefined
): item is ProjectSwitcherSectionItem {
	return item?.kind === 'section';
}

/** Type guard for arbitrary workbench rows. */
export function isRetainedWorkbenchItem(
	item: ProjectSwitcherItem | undefined
): item is ProjectSwitcherWorkbenchItem {
	return item?.kind === 'workbench';
}

/**
 * Compares two file-system paths using platform-aware casing rules.
 *
 * @param pathA First path to compare.
 * @param pathB Second path to compare.
 * @returns Whether the paths refer to the same location.
 */
export function pathsEqual(pathA: string, pathB: string): boolean {
	return isEqual(pathA, pathB, !isLinux);
}

/**
 * Resolves the visible label for a worktree row.
 *
 * @param worktree Worktree record from the project manager.
 * @returns Custom label, `local` for the main worktree, or the path basename.
 */
export function getWorktreeDisplayLabel(worktree: WorktreeRecord): string {
	return worktree.customLabel ??
		(worktree.isMain
			? localize('localWorktree', 'local')
			: basename(worktree.path));
}

/** Resolves retained-workbench path and display labels for sidebar and picker. */
export function getRetainedWorkbenchPresentation(
	record: IHucodeRetainedWorkbench,
	getPathLabel: (path: string) => string,
): {
	readonly path: string;
	readonly label: string;
	readonly pathLabel: string;
} {
	const path = getProjectFolderPath(URI.revive(record.folderUri));
	return {
		path,
		label: record.label ?? basename(path),
		pathLabel: getPathLabel(path),
	};
}

/** Resolves secondary row text for compact and two-line layouts. */
export function getProjectSwitcherItemDescription(
	item: ProjectSwitcherItem,
	layout: HucodeOmniWorktreeItemLayout,
): string | undefined {
	if (layout === 'compact' && item.kind === 'worktree' &&
		item.description === item.label
	) {
		return undefined;
	}

	return item.description;
}

/**
 * Explicit text fields rendered for a worktree or workbench row. The name is
 * the primary text unless `primary` selects the branch, in which case the name
 * becomes the secondary text.
 */
export type ProjectSwitcherPresentationFields = {
	readonly primary?: 'name';
	readonly name: string;
	readonly branch?: string;
	readonly path?: string;
} | {
	readonly primary: 'branch';
	readonly name?: string;
	readonly branch: string;
	readonly path?: string;
};

/** Resolves independently truncatable name, branch/status, and path fields. */
export function getProjectSwitcherPresentationFields(
	item: ProjectSwitcherItem,
	layout: HucodeOmniWorktreeItemLayout,
): ProjectSwitcherPresentationFields {
	if (isWorktreeItem(item)) {
		if (layout === 'branchPriority' || layout === 'compactBranchPriority') {
			return getBranchPriorityWorktreeFields(
				item,
				layout === 'compactBranchPriority'
			);
		}
		return {
			name: item.name,
			branch: layout === 'compact' && item.branch === item.name
				? undefined
				: item.branch,
			path: layout === 'compact' ? undefined : item.path,
		};
	}
	if (isRetainedWorkbenchItem(item)) {
		return {
			name: item.name,
			branch: layout === 'default' ? item.branch : undefined,
			path: item.path,
		};
	}
	return {
		name: item.label,
		branch: getProjectSwitcherItemDescription(item, layout),
	};
}

/**
 * Leads with the branch unless the user gave the worktree a custom name, which
 * then leads in its place. The two-line layout shows the other text beside the
 * leading one, dropping it when it would repeat the leading text on the same
 * line, and the path below. The compact layout shows only the leading text and
 * the path.
 */
function getBranchPriorityWorktreeFields(
	item: ProjectSwitcherWorktreeItem,
	compact: boolean,
): ProjectSwitcherPresentationFields {
	const secondary = (other: string | undefined, leading: string) => {
		const repeatsLeading = !!item.path && other === leading;
		return compact || repeatsLeading ? undefined : other;
	};
	if (item.branch && !item.hasCustomLabel) {
		return {
			primary: 'branch',
			name: secondary(item.name, item.branch),
			branch: item.branch,
			path: item.path,
		};
	}
	return {
		name: item.name,
		branch: secondary(item.branch, item.name),
		path: item.path,
	};
}

/** Minimal live tree-node shape needed to place section drag feedback. */
export interface IProjectSwitcherVisibleTreeNode {
	readonly collapsed: boolean;
	readonly visible: boolean;
	readonly children: readonly IProjectSwitcherVisibleTreeNode[];
}

/** Returns the flat index of an expanded node's last visible descendant. */
export function getLastVisibleDescendantIndex(
	targetIndex: number,
	node: IProjectSwitcherVisibleTreeNode,
): number {
	if (node.collapsed) {
		return targetIndex;
	}

	let index = targetIndex;
	for (const child of node.children) {
		if (!child.visible) {
			continue;
		}
		index++;
		index = getLastVisibleDescendantIndex(index, child);
	}
	return index;
}

/**
 * Compares two project/worktree selection targets.
 *
 * @param a First selection target.
 * @param b Second selection target.
 * @returns Whether both targets point at the same project and worktree path.
 */
export function selectionTargetsEqual(
	a: { readonly projectId?: string; readonly worktreePath: string } | undefined,
	b: { readonly projectId?: string; readonly worktreePath: string } | undefined
): boolean {
	return a?.projectId === b?.projectId &&
		typeof a?.worktreePath === 'string' &&
		typeof b?.worktreePath === 'string' &&
		pathsEqual(a.worktreePath, b.worktreePath);
}

/**
 * Builds Project Switcher tree rows from project manager and Omni state.
 *
 * @param modelOptions Project, collapse, label, and hosted-workspace state.
 * @returns Root tree elements and a lookup table keyed by tree handle.
 */
export function buildProjectSwitcherTreeModel(
	modelOptions: IProjectSwitcherTreeModelOptions
): ProjectSwitcherTreeModel {
	const { instances, desktopOwnerships } = modelOptions.hostedWorkspaceState;
	const isPathCaseSensitive = modelOptions.isPathCaseSensitive ?? isLinux;
	const options: IProjectSwitcherTreeModelInput = {
		...modelOptions,
		isPathCaseSensitive,
		instancesByPath: new PathIndex(
			instances,
			instance => instance.worktreePath,
			isPathCaseSensitive
		),
		ownershipsByPath: new PathIndex(
			desktopOwnerships ?? [],
			ownership => ownership.worktreePath,
			isPathCaseSensitive
		),
		isSameFolder: (pathA, pathB) =>
			projectManagerPathsEqual(pathA, pathB, isPathCaseSensitive),
	};
	const itemsById = new Map<string, ProjectSwitcherItem>();
	const roots: ProjectSwitcherTreeElement[] = [];
	const pinnedProjectElements: ProjectSwitcherTreeElement[] = [];
	const unpinnedProjectElements: ProjectSwitcherTreeElement[] = [];

	for (const project of options.projects) {
		const missingHostedInstances = getMissingHostedWorkbenchInstances(
			project,
			options
		);
		const pinnedWorktrees = project.pinned
			? project.worktrees
			: project.worktrees.filter(worktree => worktree.pinned);
		const unpinnedWorktrees = project.pinned
			? []
			: project.worktrees.filter(worktree => !worktree.pinned);
		const pinnedMissingInstances = project.pinned
			? missingHostedInstances
			: [];
		const unpinnedMissingInstances = project.pinned
			? []
			: missingHostedInstances;

		if (pinnedWorktrees.length || pinnedMissingInstances.length ||
			project.pinned && project.worktreeState === 'unavailable') {
			pinnedProjectElements.push(toProjectElement(
				project,
				pinnedWorktrees,
				pinnedMissingInstances,
				PINNED_SECTION,
				options,
				itemsById
			));
		}
		if (unpinnedWorktrees.length || unpinnedMissingInstances.length ||
			!project.pinned && project.worktreeState === 'unavailable') {
			unpinnedProjectElements.push(toProjectElement(
				project,
				unpinnedWorktrees,
				unpinnedMissingInstances,
				UNPINNED_SECTION,
				options,
				itemsById
			));
		}
	}

	if (pinnedProjectElements.length) {
		const separator: ProjectSwitcherSeparatorItem = {
			id: PINNED_SEPARATOR_HANDLE,
			handle: PINNED_SEPARATOR_HANDLE,
			kind: 'separator',
			label: localize('pinnedProjects', 'Pinned'),
			contextValue: PROJECT_GROUP_SEPARATOR_CONTEXT_VALUE,
		};
		itemsById.set(separator.handle, separator);
		roots.push({ element: separator });
		roots.push(...pinnedProjectElements);
	}

	if (pinnedProjectElements.length && unpinnedProjectElements.length) {
		const separator: ProjectSwitcherSeparatorItem = {
			id: UNPINNED_SEPARATOR_HANDLE,
			handle: UNPINNED_SEPARATOR_HANDLE,
			kind: 'separator',
			label: localize('unpinnedProjects', 'Unpinned'),
			contextValue: PROJECT_GROUP_SEPARATOR_CONTEXT_VALUE,
		};
		itemsById.set(separator.handle, separator);
		roots.push({ element: separator });
	}

	roots.push(...unpinnedProjectElements);

	if (!options.isOmniWindow) {
		return { roots, itemsById };
	}

	const projectWorktrees = new PathIndex(
		options.projects.flatMap(project => project.worktrees),
		worktree => worktree.path,
		isPathCaseSensitive
	);
	const workbenchChildren = (options.hostedWorkspaceState
		.retainedWorkbenches ?? [])
		.filter(record =>
			!projectWorktrees.get(getProjectFolderPath(URI.revive(record.folderUri)))
		)
		.toSorted((a, b) => a.order - b.order)
		.map(record => toRetainedWorkbenchElement(record, options, itemsById));
	const workbenchesSection: ProjectSwitcherSectionItem = {
		id: WORKBENCHES_SECTION_HANDLE,
		handle: WORKBENCHES_SECTION_HANDLE,
		kind: 'section',
		sectionKind: 'workbenches',
		label: localize('workbenchesSection', 'Workbenches'),
		...(options.hostedWorkspaceState.workbenchCatalogHydrated === false
			? {
				description: localize(
					'workbenchCatalogUnavailableDescription',
					'Unavailable'
				),
				tooltip: localize(
					'workbenchCatalogUnavailableTooltip',
					'Workbench catalog is unavailable. Hucode will retry.'
				),
			}
			: {}),
		contextValue: OMNI_SECTION_CONTEXT_VALUE,
		unsavedEdits: combineUnsavedEdits(workbenchChildren),
	};
	const projectsSection: ProjectSwitcherSectionItem = {
		id: PROJECTS_SECTION_HANDLE,
		handle: PROJECTS_SECTION_HANDLE,
		kind: 'section',
		sectionKind: 'projects',
		label: localize('projectsSection', 'Projects'),
		contextValue: OMNI_SECTION_CONTEXT_VALUE,
		unsavedEdits: combineUnsavedEdits(roots),
	};
	itemsById.set(workbenchesSection.handle, workbenchesSection);
	itemsById.set(projectsSection.handle, projectsSection);
	const sectionRoots = new Map<ProjectSwitcherOmniSection,
		ProjectSwitcherTreeElement>([[
			'workbenches', {
				element: workbenchesSection,
				collapsible: true,
				collapsed: options.collapsedOmniSections?.has(
					WORKBENCHES_SECTION_HANDLE
				),
				children: workbenchChildren,
			}], [
			'projects', {
				element: projectsSection,
				collapsible: true,
				collapsed: options.collapsedOmniSections?.has(
					PROJECTS_SECTION_HANDLE
				),
				children: roots,
			}],
		]);
	const sectionOrder = options.omniSectionOrder ??
		DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER;
	return {
		roots: sectionOrder.map(section => sectionRoots.get(section)!),
		itemsById,
	};
}

function toRetainedWorkbenchElement(
	record: NonNullable<IHucodeHostedWorkspaceState['retainedWorkbenches']>[number],
	options: IProjectSwitcherTreeModelInput,
	itemsById: Map<string, ProjectSwitcherItem>
): ProjectSwitcherTreeElement {
	const presentation = getRetainedWorkbenchPresentation(
		record,
		options.getPathLabel
	);
	const worktreePath = presentation.path;
	const instance = options.instancesByPath.get(worktreePath);
	const desktopOwnership = options.ownershipsByPath.get(worktreePath);
	const state = instance?.state ?? (record.folderStatus === 'missing'
		? 'missing'
		: record.desiredState === 'loaded' ? 'dormant' : 'unloaded');
	const handle = `workbench:${record.id}`;
	const observation = options.gitWorktreeObservations?.find(candidate =>
		options.isSameFolder(candidate.targetPath, worktreePath)
	);
	const branch = state === 'missing'
		? undefined
		: observation?.worktree?.branch ??
		(observation?.worktree?.isDetached
			? localize('detachedWorkbench', 'Detached')
			: undefined);
	const item: ProjectSwitcherWorkbenchItem = {
		id: handle,
		handle,
		kind: 'workbench',
		retainedWorkbenchId: record.id,
		worktreePath,
		desiredState: record.desiredState,
		hostedWorkbenchInstanceId: instance?.instanceId,
		hostedWorkbenchState: state,
		isActive: !!instance && instance.instanceId ===
			options.hostedWorkspaceState.activeInstanceId,
		desktopOwnershipLocation: desktopOwnership?.location,
		order: record.order,
		hasCustomLabel: !!record.label,
		isSessionOnly: record.sessionOnly === true,
		name: presentation.label,
		branch,
		path: presentation.pathLabel,
		label: presentation.label,
		description: branch ?? presentation.pathLabel,
		tooltip: record.sessionOnly
			? localize(
				'sessionOnlyWorkbenchTooltip',
				'{0} (only open in this session)',
				presentation.pathLabel
			)
			: getOwnershipTooltip(
				presentation.pathLabel,
				desktopOwnership?.location
			),
		contextValue: WORKBENCH_CONTEXT_VALUE,
		themeIcon: state === 'missing' || state === 'crashed'
			? Codicon.warning
			: desktopOwnership?.location === 'another-omni' ||
				desktopOwnership?.location === 'regular'
				? Codicon.window
				: state === 'restore-pending' || state === 'loading'
					? ThemeIcon.modify(Codicon.loading, 'spin')
					: state === 'dormant' ? Codicon.debugPause
						: state === 'unloaded' ? Codicon.circleOutline
							: Codicon.window,
		unsavedEdits: getUnsavedEdits(
			worktreePath,
			instance,
			desktopOwnership?.location,
			options
		),
	};
	itemsById.set(item.handle, item);
	return { element: item };
}

function toProjectElement(
	project: ProjectRecord,
	worktrees: readonly WorktreeRecord[],
	missingHostedInstances: readonly IHucodeHostedWorkbenchInstance[],
	section: ProjectSwitcherSection,
	options: IProjectSwitcherTreeModelInput,
	itemsById: Map<string, ProjectSwitcherItem>
): ProjectSwitcherTreeElement {
	const rootUri = URI.revive(project.rootUri);
	const rootPath = getProjectFolderPath(rootUri);
	const rootBasename = basename(rootPath);
	const rootParentPath = dirname(rootPath);
	const rootPathLabel = options.getPathLabel(rootPath);
	const rootParentLabel = rootPathLabel.startsWith('~/') &&
		dirname(rootPathLabel) === '~'
		? '~/'
		: options.getPathLabel(rootParentPath);
	const handle = encodeProjectHandle(project.id, section);
	const unavailable = project.worktreeState === 'unavailable';
	const stale = project.worktreeState === 'stale';
	const stateDescription = unavailable
		? localize(
			'projectWorktreesUnavailable',
			'Worktrees unavailable · {0}',
			rootParentLabel
		)
		: stale
			? localize(
				'projectWorktreesOutOfDate',
				'Worktrees out of date · {0}',
				rootParentLabel
			)
			: undefined;
	const children = [
		...(unavailable ? [] : worktrees.map(worktree =>
			toWorktreeElement(project, worktree, section, options, itemsById)
		)),
		...missingHostedInstances.map(instance =>
			toMissingWorktreeElement(
				project,
				instance,
				section,
				options,
				itemsById
			)
		),
	];
	const item: ProjectSwitcherProjectItem = {
		id: handle,
		handle,
		kind: 'project',
		projectId: project.id,
		pinned: project.pinned,
		section,
		rootPath,
		hasCustomLabel: project.label !== rootBasename,
		label: project.label,
		description: stateDescription ?? rootParentLabel,
		tooltip: stateDescription ?? rootPathLabel,
		contextValue: project.pinned
			? PINNED_PROJECT_CONTEXT_VALUE
			: PROJECT_CONTEXT_VALUE,
		themeIcon: unavailable || stale ? Codicon.warning : Codicon.folder,
		unsavedEdits: combineUnsavedEdits(children),
	};
	itemsById.set(item.handle, item);

	return {
		element: item,
		collapsible: !unavailable || missingHostedInstances.length > 0,
		collapsed: options.collapsedProjectIds.has(item.id) ||
			options.collapsedProjectIds.has(project.id),
		children,
	};
}

function toWorktreeElement(
	project: ProjectRecord,
	worktree: WorktreeRecord,
	section: ProjectSwitcherSection,
	options: IProjectSwitcherTreeModelInput,
	itemsById: Map<string, ProjectSwitcherItem>
): ProjectSwitcherTreeElement {
	const hostedWorkbenchInstance = options.isOmniWindow
		? options.instancesByPath.get(worktree.path)
		: undefined;
	const desktopOwnership = options.ownershipsByPath.get(worktree.path);
	const isActive = typeof options.activeWorktreePath === 'string' &&
		options.isSameFolder(options.activeWorktreePath, worktree.path);
	const worktreeLabel = getWorktreeDisplayLabel(worktree);
	const worktreeDescription = worktree.branch ??
		(worktree.isDetached
			? localize('detachedWorktree', 'Detached')
			: undefined);
	const item: ProjectSwitcherWorktreeItem = {
		id: getWorktreeItemId(project.id, worktree.path),
		handle: encodeWorktreeHandle(project.id, worktree.path),
		kind: 'worktree',
		projectId: project.id,
		worktreePath: worktree.path,
		isMain: worktree.isMain,
		pinned: !!worktree.pinned,
		section,
		hostedWorkbenchInstanceId: hostedWorkbenchInstance?.instanceId,
		hostedWorkbenchState: hostedWorkbenchInstance?.state,
		isActive,
		desktopOwnershipLocation: desktopOwnership?.location,
		hasCustomLabel: !!worktree.customLabel,
		missingGitWorktree: false,
		name: worktreeLabel,
		branch: worktreeDescription,
		path: options.isOmniWindow && options.showWorktreePaths !== false
			? options.getPathLabel(worktree.path)
			: undefined,
		label: worktreeLabel,
		description: worktreeDescription,
		tooltip: getOwnershipTooltip(
			options.getPathLabel(worktree.path),
			desktopOwnership?.location
		),
		contextValue: worktree.isMain
			? MAIN_WORKTREE_CONTEXT_VALUE
			: WORKTREE_CONTEXT_VALUE,
		themeIcon: desktopOwnership?.location === 'another-omni' ||
			desktopOwnership?.location === 'regular'
			? Codicon.window
			: isHostedWorkbenchInProgress(hostedWorkbenchInstance?.state)
				? ThemeIcon.modify(Codicon.loading, 'spin')
				: hostedWorkbenchInstance?.state === 'dormant'
					? Codicon.debugPause
					: hostedWorkbenchInstance?.state === 'unloaded' ||
						options.isOmniWindow && !hostedWorkbenchInstance
						? Codicon.circleOutline
						: worktree.isMain ? Codicon.repo : Codicon.worktree,
		unsavedEdits: getUnsavedEdits(
			worktree.path,
			hostedWorkbenchInstance,
			desktopOwnership?.location,
			options
		),
	};
	itemsById.set(item.handle, item);
	return { element: item };
}

function toMissingWorktreeElement(
	project: ProjectRecord,
	hostedWorkbenchInstance: IHucodeHostedWorkbenchInstance,
	section: ProjectSwitcherSection,
	options: IProjectSwitcherTreeModelInput,
	itemsById: Map<string, ProjectSwitcherItem>
): ProjectSwitcherTreeElement {
	const isActive = typeof options.activeWorktreePath === 'string' &&
		options.isSameFolder(
			options.activeWorktreePath,
			hostedWorkbenchInstance.worktreePath
		);
	const item: ProjectSwitcherWorktreeItem = {
		id: getWorktreeItemId(project.id, hostedWorkbenchInstance.worktreePath),
		handle: encodeWorktreeHandle(
			project.id,
			hostedWorkbenchInstance.worktreePath
		),
		kind: 'worktree',
		projectId: project.id,
		worktreePath: hostedWorkbenchInstance.worktreePath,
		isMain: false,
		pinned: false,
		section,
		hostedWorkbenchInstanceId: hostedWorkbenchInstance.instanceId,
		hostedWorkbenchState: hostedWorkbenchInstance.state,
		isActive,
		hasCustomLabel: false,
		missingGitWorktree: true,
		name: basename(hostedWorkbenchInstance.worktreePath),
		branch: localize('missingGitWorktree', 'Missing'),
		path: options.isOmniWindow && options.showWorktreePaths !== false
			? options.getPathLabel(hostedWorkbenchInstance.worktreePath)
			: undefined,
		label: basename(hostedWorkbenchInstance.worktreePath),
		description: localize('missingGitWorktree', 'Missing'),
		tooltip: options.getPathLabel(hostedWorkbenchInstance.worktreePath),
		contextValue: MISSING_WORKTREE_CONTEXT_VALUE,
		themeIcon: Codicon.warning,
		unsavedEdits: getUnsavedEdits(
			hostedWorkbenchInstance.worktreePath,
			hostedWorkbenchInstance,
			options.ownershipsByPath.get(
				hostedWorkbenchInstance.worktreePath
			)?.location,
			options
		),
	};
	itemsById.set(item.handle, item);
	return { element: item };
}

function getUnsavedEdits(
	path: string,
	instance: IHucodeHostedWorkbenchInstance | undefined,
	ownership: 'this-omni' | 'another-omni' | 'regular' | undefined,
	options: IProjectSwitcherTreeModelInput
): ProjectSwitcherUnsavedEdits | undefined {
	if (!options.isOmniWindow || ownership === 'another-omni' ||
		ownership === 'regular') {
		return undefined;
	}
	if (instance?.hasUnsavedEdits !== undefined) {
		return instance.hasUnsavedEdits ? 'live' : undefined;
	}
	return options.workbenchesWithBackups?.has(instance?.worktreePath ?? path)
		? 'backup'
		: undefined;
}

function combineUnsavedEdits(
	children: readonly ProjectSwitcherTreeElement[]
): ProjectSwitcherUnsavedEdits | undefined {
	return children.some(child => child.element.unsavedEdits === 'live')
		? 'live'
		: children.find(child => child.element.unsavedEdits)
			?.element.unsavedEdits;
}

function getOwnershipTooltip(
	pathLabel: string,
	location: 'this-omni' | 'another-omni' | 'regular' | undefined
): string {
	if (location === 'another-omni') {
		return localize(
			'workbenchOpenInAnotherOmni',
			'{0}\nOpen in another Omni window',
			pathLabel
		);
	}
	if (location === 'regular') {
		return localize(
			'workbenchOpenInRegularWindow',
			'{0}\nOpen in a regular window',
			pathLabel
		);
	}
	return pathLabel;
}

function getMissingHostedWorkbenchInstances(
	project: ProjectRecord,
	options: IProjectSwitcherTreeModelInput
): readonly IHucodeHostedWorkbenchInstance[] {
	if (!options.isOmniWindow) {
		return [];
	}

	const worktrees = new PathIndex(
		project.worktrees,
		worktree => worktree.path,
		options.isPathCaseSensitive
	);
	return options.hostedWorkspaceState.instances.filter(instance =>
		instance.projectId === project.id &&
		instance.state !== 'crashed' &&
		instance.state !== 'unloaded' &&
		!worktrees.get(instance.worktreePath)
	);
}
