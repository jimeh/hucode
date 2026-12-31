/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/projectSwitcher.css';
import { pickProjectSwitcherFolder } from './projectSwitcherOperations.js';
import '../omniItemLayoutConfigurationMigration.js';
import * as dom from '../../../base/browser/dom.js';
import { mainWindow } from '../../../base/browser/window.js';
import { IAction, Separator, toAction } from
	'../../../base/common/actions.js';
import {
	IListVirtualDelegate,
	ListDragOverEffectPosition,
	ListDragOverEffectType,
} from '../../../base/browser/ui/list/list.js';
import {
	ElementsDragAndDropData,
	ListViewTargetSector,
} from '../../../base/browser/ui/list/listView.js';
import { IListAccessibilityProvider } from
	'../../../base/browser/ui/list/listWidget.js';
import {
	ITreeContextMenuEvent,
	ITreeDragAndDrop,
	ITreeDragOverReaction,
	ITreeNode,
	ITreeRenderer,
} from '../../../base/browser/ui/tree/tree.js';
import { Codicon } from '../../../base/common/codicons.js';
import { getErrorMessage } from '../../../base/common/errors.js';
import { Disposable, toDisposable } from '../../../base/common/lifecycle.js';
import { basename } from '../../../base/common/path.js';
import { isWeb } from '../../../base/common/platform.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { hasKey } from '../../../base/common/types.js';
import { URI } from '../../../base/common/uri.js';
import { localize, localize2 } from '../../../nls.js';
import { Action2, registerAction2 } from
	'../../../platform/actions/common/actions.js';
import { IContextKey, IContextKeyService } from
	'../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from
	'../../../platform/contextview/browser/contextView.js';
import { IFileDialogService, IDialogService } from
	'../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService, ServicesAccessor } from
	'../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from
	'../../../platform/label/common/label.js';
import { WorkbenchObjectTree } from
	'../../../platform/list/browser/listService.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { IQuickInputService } from
	'../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from
	'../../../platform/storage/common/storage.js';
import { asCssVariable } from
	'../../../platform/theme/common/colorUtils.js';
import { sessionsSidebarBackground } from
	'../../common/theme.js';
import {
	TreeViewItemHandleArg,
	TreeViewPaneHandleArg,
} from '../../../workbench/common/views.js';
import { Menus } from '../menus.js';
import { IHostService } from '../../../workbench/services/host/browser/host.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import { FLOATING_PANEL_MARGIN, LayoutSettings } from
	'../../../workbench/services/layout/browser/layoutService.js';
import { IsOmniWindowContext } from
	'../../../workbench/common/contextkeys.js';
import { IWorkspaceContextService, WorkbenchState } from
	'../../../platform/workspace/common/workspace.js';
import { ICommandService } from
	'../../../platform/commands/common/commands.js';
import { IConfigurationService } from
	'../../../platform/configuration/common/configuration.js';
import {
	getProjectSwitcherGitConsumerId,
	IProjectManagerService,
	GitWorktreeTargetObservation,
	PROJECT_MANAGER_GIT_TARGET_LIMIT,
	ProjectRecord,
} from '../../../platform/projectManager/common/projectManager.js';
import { getProjectFolderPath } from
	'../../../platform/projectManager/common/projectFolderPath.js';
import { OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID } from
	'../../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	IHucodeHostedWorkbenchInstance,
	IHucodeHostedWorkspaceState,
	isHucodeWorkspaceUnavailableError,
} from '../../common/omniWindow.js';
import {
	HucodeShellControllerTimeoutError,
	IHucodeShellControllerService,
} from '../../../platform/window/common/hucodeShellControllerService.js';
import {
	createFolderPathComparer,
	CREATE_WORKTREE_COMMAND_ID,
	ADD_WORKBENCH_COMMAND_ID,
	GO_BACK_WORKTREE_COMMAND_ID,
	GO_FORWARD_WORKTREE_COMMAND_ID,
	ADD_PROJECT_COMMAND_ID,
	COLLAPSE_ALL_PROJECTS_COMMAND_ID,
	FolderPathComparer,
	getProjectFolderPathLabel,
	getWorktreeDisplayLabel,
	isFolderPathCaseSensitive,
	ProjectSwitcherCanGoBackContext,
	ProjectSwitcherCanGoForwardContext,
	RENAME_PROJECT_COMMAND_ID,
	RENAME_WORKTREE_COMMAND_ID,
	REFRESH_PROJECTS_COMMAND_ID,
} from './projectSwitcherCommon.js';
import {
	getBackupRows,
	ProjectSwitcherBackups,
} from './projectSwitcherBackups.js';
import { toggleProjectTreeItemCollapsed } from
	'./projectSwitcherCollapse.js';
import {
	focusNormalWindowByPathBestEffort,
	focusWorkspaceBestEffort,
} from './openProjectSwitcherTarget.js';
import {
	getOmniHostedWorkspaceState,
	openProjectSwitcherTarget,
	setLastActiveWorktreeBestEffort,
	type IProjectSwitcherSelectionTarget,
} from './switchProjectWorktree.contribution.js';
import {
	openSelectionInStandaloneWindow,
	openTargetInOmniWindow,
} from '../omniSelectionOpen.js';
import {
	canonicalizeProjectSwitcherTarget,
	sortProjectSwitcherNavigationHistory,
} from
	'../../common/projectSwitcher/switchProjectWorktreeModel.js';
import { equalHostedWorkspaceStates } from
	'../../common/hostedWorkspaceState.js';
import { PathIndex } from '../../common/projectSwitcher/pathIndex.js';
import {
	applyOmniSectionCollapseChange,
	buildProjectSwitcherTreeModel,
	encodeProjectHandle,
	getLastVisibleDescendantIndex,
	getProjectSwitcherPresentationFields,
	isHostedWorkbenchInProgress,
	isItemInCollapsedOmniSection,
	isProjectItem,
	isOmniSectionItem,
	isRetainedWorkbenchItem,
	isSeparatorItem,
	isWorktreeItem,
	PINNED_SECTION,
	ProjectSwitcherItem,
	ProjectSwitcherProjectItem,
	ProjectSwitcherSectionItem,
	ProjectSwitcherTreeElement,
	ProjectSwitcherUnsavedEdits,
	ProjectSwitcherWorkbenchItem,
	ProjectSwitcherWorktreeItem,
	selectionTargetsEqual,
	UNPINNED_SECTION,
} from '../../common/projectSwitcher/projectSwitcherTreeModel.js';
import {
	HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING,
	HUCODE_OMNI_SECTION_INDENT_SETTING,
	HUCODE_OMNI_SHOW_INLINE_ICONS_SETTING,
	HUCODE_OMNI_SHOW_WORKTREE_PATHS_SETTING,
	HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING,
	HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING,
	HucodeHostedWorkbenchRestorePolicy,
	HucodeOmniWorktreeItemLayout,
	isSingleLineHucodeOmniItemLayout,
	normalizeHucodeOmniItemLayout,
	normalizeHucodeOmniWorktreeItemLayout,
} from '../../common/retainedWorkbench.js';
import {
	DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
	IProjectSwitcherViewState,
	parseProjectSwitcherViewState,
	ProjectSwitcherOmniSection,
	PROJECT_SWITCHER_VIEW_STATE_VERSION,
	reorderProjectSwitcherOmniSections,
} from '../../common/projectSwitcher/projectSwitcherViewState.js';
import {
	getProjectSwitcherSectionIndentAdjustment,
	getProjectSwitcherTreeIndent,
	onDidChangeProjectSwitcherTreeIndent,
	PROJECT_SWITCHER_DEFAULT_INDENT,
} from './projectSwitcherTreeIndent.js';
import {
	canSuspendHostedWorkbench,
	shouldUnloadHostedWorkbench,
} from './hostedWorkbenchActions.js';
import { removeProjectWithHostedWorkbenchCleanup } from './removeProject.js';
import {
	deleteWorktreeWithPreview,
	hasUnsavedWorktreeEdits,
	isCurrentWorktreePath,
} from './removeWorktree.js';

export const PROJECT_SWITCHER_VIEW_ID = 'workbench.hucode.projectSwitcher.view';

const OPEN_PROJECT_COMMAND_ID = 'hucode.projectSwitcher.openProject';
const OPEN_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.openWorktree';
const RESET_PROJECT_LABEL_COMMAND_ID =
	'hucode.projectSwitcher.resetProjectLabel';
const RESET_WORKTREE_LABEL_COMMAND_ID =
	'hucode.projectSwitcher.resetWorktreeLabel';
const PIN_PROJECT_COMMAND_ID = 'hucode.projectSwitcher.pinProject';
const UNPIN_PROJECT_COMMAND_ID = 'hucode.projectSwitcher.unpinProject';
const PIN_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.pinWorktree';
const UNPIN_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.unpinWorktree';
const REMOVE_PROJECT_COMMAND_ID = 'hucode.projectSwitcher.removeProject';
const REMOVE_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.removeWorktree';
const SUSPEND_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.suspendWorktree';
const UNLOAD_WORKTREE_COMMAND_ID = 'hucode.projectSwitcher.unloadWorktree';
const OPEN_WORKBENCH_COMMAND_ID = 'hucode.projectSwitcher.openWorkbench';
const RENAME_WORKBENCH_COMMAND_ID = 'hucode.projectSwitcher.renameWorkbench';
const RESET_WORKBENCH_LABEL_COMMAND_ID =
	'hucode.projectSwitcher.resetWorkbenchLabel';
const SUSPEND_WORKBENCH_COMMAND_ID =
	'hucode.projectSwitcher.suspendWorkbench';
const UNLOAD_WORKBENCH_COMMAND_ID = 'hucode.projectSwitcher.unloadWorkbench';
const DISMISS_WORKBENCH_COMMAND_ID = 'hucode.projectSwitcher.dismissWorkbench';

const PROJECT_SWITCHER_STALE_REFRESH_INTERVAL = 60 * 1000;

const PROJECT_SWITCHER_ITEM_HEIGHT = 22;
const MODERN_PROJECT_SWITCHER_SECTION_HEIGHT = 28;
const PROJECT_SWITCHER_SECTION_INDENT_ADJUSTMENT_CSS_VARIABLE =
	'--hucode-omni-section-indent-adjustment';
const PROJECT_SWITCHER_VIEW_STATE_STORAGE_KEY =
	'hucode.projectSwitcher.viewState';
const PROJECT_SWITCHER_HISTORY_LIMIT = 100;

let currentProjectSwitcherWidget: ProjectSwitcherWidget | undefined;

/** Returns the row height for the current Omni item layout and workbench style. */
export function getProjectSwitcherItemHeight(
	item: ProjectSwitcherItem,
	layout: HucodeOmniWorktreeItemLayout,
	modernUI: boolean
): number {
	if (modernUI && isOmniSectionItem(item)) {
		return MODERN_PROJECT_SWITCHER_SECTION_HEIGHT;
	}

	return isSingleLineHucodeOmniItemLayout(layout)
		? PROJECT_SWITCHER_ITEM_HEIGHT
		: PROJECT_SWITCHER_ITEM_HEIGHT * 2;
}

/** Returns the outer top inset for the synthetic Omni sections. */
export function getProjectSwitcherTreePaddingTop(
	isOmniWindow: boolean,
	modernUI: boolean
): number {
	return isOmniWindow && modernUI ? FLOATING_PANEL_MARGIN : 0;
}

function parseWorkbenchHandle(handle: string | undefined): string | undefined {
	return handle?.startsWith('workbench:')
		? handle.slice('workbench:'.length)
		: undefined;
}

function getTreeItemHandle(
	arg?: TreeViewItemHandleArg | TreeViewPaneHandleArg
): string | undefined {
	if (!arg || !hasKey(arg, { $treeItemHandle: true })) {
		return undefined;
	}

	return arg.$treeItemHandle;
}

function parseProjectHandle(handle: string | undefined): string | undefined {
	if (!handle?.startsWith('project:')) {
		return undefined;
	}

	const [, section, projectId] = handle.split(':', 3);
	if ((section === PINNED_SECTION || section === UNPINNED_SECTION) &&
		projectId
	) {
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

function isBeforeDropPosition(
	targetSector: ListViewTargetSector | undefined
): boolean {
	return targetSector === ListViewTargetSector.TOP ||
		targetSector === ListViewTargetSector.CENTER_TOP;
}

function getDropPosition(
	targetSector: ListViewTargetSector | undefined
): ListDragOverEffectPosition {
	return isBeforeDropPosition(targetSector)
		? ListDragOverEffectPosition.Before
		: ListDragOverEffectPosition.After;
}

function getItemSelectionTarget(
	item: ProjectSwitcherItem | undefined
): IProjectSwitcherSelectionTarget | undefined {
	if (isWorktreeItem(item)) {
		return {
			projectId: item.projectId,
			worktreePath: item.worktreePath,
		};
	}
	return isRetainedWorkbenchItem(item)
		? { worktreePath: item.worktreePath }
		: undefined;
}

function notifyOpenFailed(
	notificationService: INotificationService,
	label: string,
	error: unknown
): void {
	// The shell can still complete an open whose reply timed out.
	if (error instanceof HucodeShellControllerTimeoutError) {
		notificationService.warn(localize(
			'openProjectSwitcherItemSlow',
			"Opening '{0}' is taking longer than expected.",
			label
		));
		return;
	}
	notificationService.error(localize(
		'openProjectSwitcherItemFailed',
		"Could not open '{0}': {1}",
		label,
		getErrorMessage(error)
	));
}

function toHandleArg(item: ProjectSwitcherItem): TreeViewItemHandleArg {
	return {
		$treeViewId: PROJECT_SWITCHER_VIEW_ID,
		$treeItemHandle: item.handle,
	};
}

async function runRetainedWorkbenchQuickInput<T>(
	quickInputService: IQuickInputService,
	shellService: IHucodeShellControllerService,
	callback: () => Promise<T>
): Promise<T> {
	await shellService.focusShell();
	try {
		await shellService.setWorkspaceOverlayOcclusion(true);
		const result = callback();
		mainWindow.requestAnimationFrame(() => quickInputService.focus());
		mainWindow.setTimeout(() => quickInputService.focus(), 0);
		return await result;
	} finally {
		await shellService.setWorkspaceOverlayOcclusion(false);
	}
}

/**
 * Returns the unsaved edits that a row shows. A project or section shows those
 * of the rows below it only while it is collapsed and hides them.
 */
function getShownUnsavedEdits(
	item: ProjectSwitcherItem,
	isCollapsed: boolean
): ProjectSwitcherUnsavedEdits | undefined {
	return isCollapsed || !(isProjectItem(item) || isOmniSectionItem(item))
		? item.unsavedEdits
		: undefined;
}

/**
 * Supplies accessible labels for Project Switcher rows.
 */
export class ProjectSwitcherAccessibilityProvider
	implements IListAccessibilityProvider<ProjectSwitcherItem> {

	constructor(
		private readonly isCollapsed: (item: ProjectSwitcherItem) => boolean =
			() => false,
	) { }

	getWidgetAriaLabel(): string {
		return localize(
			'projectSwitcherAriaLabel',
			'Workbenches and Projects'
		);
	}

	getAriaLabel(item: ProjectSwitcherItem): string | null {
		const label = this.getRowLabel(item);
		switch (getShownUnsavedEdits(item, this.isCollapsed(item))) {
			case 'live':
				return localize(
					'unsavedEditsAriaLabel',
					'{0}, unsaved edits',
					label
				);
			case 'backup':
				return localize(
					'backedUpEditsAriaLabel',
					'{0}, unsaved edits, backed up',
					label
				);
			default:
				return label;
		}
	}

	private getRowLabel(item: ProjectSwitcherItem): string {
		if (isOmniSectionItem(item)) {
			return localize('omniSectionAriaLabel', '{0} section', item.label);
		}
		if (isSeparatorItem(item)) {
			return localize(
				'projectGroupAriaLabel',
				'{0} projects',
				item.label
			);
		}
		if (isRetainedWorkbenchItem(item)) {
			const stateLabel = (() => {
				switch (item.hostedWorkbenchState) {
					case 'restore-pending':
					case 'loading':
						return localize('workbenchStateLoading', 'Loading');
					case 'active':
						return localize('workbenchStateActive', 'Active');
					case 'loaded':
						return localize('workbenchStateLoaded', 'Loaded');
					case 'dormant':
						return localize('workbenchStateDormant', 'Dormant');
					case 'crashed':
						return localize('workbenchStateCrashed', 'Crashed');
					case 'missing':
						return localize('workbenchStateMissing', 'Folder missing');
					default:
						return localize('workbenchStateUnloaded', 'Unloaded');
				}
			})();
			const branch = item.branch === item.name ? undefined : item.branch;
			return [item.name, branch, item.path, stateLabel]
				.filter(Boolean)
				.join(', ');
		}
		if (isWorktreeItem(item)) {
			const branch = item.branch === item.name ? undefined : item.branch;
			return [item.name, branch, item.path]
				.filter(Boolean)
				.join(', ');
		}

		return item.description
			? `${item.label}, ${item.description}`
			: item.label;
	}
}

class ProjectSwitcherDelegate
	implements IListVirtualDelegate<ProjectSwitcherItem> {
	constructor(
		private readonly getItemLayout: (
			item: ProjectSwitcherItem
		) => HucodeOmniWorktreeItemLayout,
		private readonly isModernUIEnabled: () => boolean,
	) { }

	getHeight(item: ProjectSwitcherItem): number {
		return getProjectSwitcherItemHeight(
			item,
			this.getItemLayout(item),
			this.isModernUIEnabled()
		);
	}

	getTemplateId(): string {
		return ProjectSwitcherRenderer.ID;
	}
}

interface ProjectSwitcherTemplate {
	readonly container: HTMLElement;
	readonly icon: HTMLElement;
	readonly text: HTMLElement;
	readonly label: HTMLSpanElement;
	readonly labelIcon: HTMLSpanElement;
	readonly labelText: HTMLSpanElement;
	readonly description: HTMLSpanElement;
	readonly descriptionIcon: HTMLSpanElement;
	readonly descriptionText: HTMLSpanElement;
	readonly path: HTMLSpanElement;
	readonly pathIcon: HTMLSpanElement;
	readonly pathText: HTMLSpanElement;
	readonly actions: HTMLElement;
	readonly leadingAction: ProjectSwitcherActionTemplate;
	readonly trailingAction: ProjectSwitcherActionTemplate;
	readonly unsavedDot: HTMLSpanElement;
	readonly disposables: readonly (() => void)[];
}

interface ProjectSwitcherActionTemplate {
	readonly button: HTMLButtonElement;
	currentAction?: () => void;
}

interface PendingSidebarUnload {
	readonly itemId: string;
	readonly instanceId: string;
	observedRemoval: boolean;
}

/**
 * Renders reusable Project Switcher tree rows and their inline actions.
 */
export class ProjectSwitcherRenderer
	implements ITreeRenderer<ProjectSwitcherItem, void, ProjectSwitcherTemplate> {

	static readonly ID = 'hucodeProjectSwitcherItem';
	readonly templateId = ProjectSwitcherRenderer.ID;

	constructor(
		private readonly getItemLayout: (
			item: ProjectSwitcherItem
		) => HucodeOmniWorktreeItemLayout,
		private readonly showInlineIcons: () => boolean,
		private readonly unloadFromSidebar: (
			item: ProjectSwitcherWorktreeItem | ProjectSwitcherWorkbenchItem
		) => Promise<void>,
		@ICommandService
		private readonly commandService: ICommandService,
	) {
	}

	renderTemplate(container: HTMLElement): ProjectSwitcherTemplate {
		const item = dom.append(container, dom.$('.hucode-project-switcher-item'));
		const icon = dom.append(item, dom.$('.hucode-project-switcher-icon'));
		const text = dom.append(item, dom.$('.hucode-project-switcher-text'));
		const label = dom.append(
			text,
			dom.$('span.hucode-project-switcher-label')
		) as HTMLSpanElement;
		const labelIcon = dom.append(
			label,
			dom.$('span.hucode-project-switcher-inline-icon')
		) as HTMLSpanElement;
		labelIcon.setAttribute('aria-hidden', 'true');
		const labelText = dom.append(
			label,
			dom.$('span.hucode-project-switcher-field-text')
		) as HTMLSpanElement;
		const description = dom.append(
			text,
			dom.$('span.hucode-project-switcher-description')
		) as HTMLSpanElement;
		const descriptionIcon = dom.append(
			description,
			dom.$('span.hucode-project-switcher-inline-icon')
		) as HTMLSpanElement;
		descriptionIcon.setAttribute('aria-hidden', 'true');
		const descriptionText = dom.append(
			description,
			dom.$('span.hucode-project-switcher-field-text')
		) as HTMLSpanElement;
		const path = dom.append(
			text,
			dom.$('span.hucode-project-switcher-path')
		) as HTMLSpanElement;
		const pathIcon = dom.append(
			path,
			dom.$('span.hucode-project-switcher-inline-icon')
		) as HTMLSpanElement;
		pathIcon.setAttribute('aria-hidden', 'true');
		const pathText = dom.append(
			path,
			dom.$('span.hucode-project-switcher-field-text')
		) as HTMLSpanElement;
		const actions = dom.append(
			item,
			dom.$('.hucode-project-switcher-actions')
		);
		const disposables: (() => void)[] = [];
		const createAction = (): ProjectSwitcherActionTemplate => {
			const button = dom.append(
				actions,
				dom.$('button.hucode-project-switcher-action-button')
			) as HTMLButtonElement;
			button.type = 'button';
			button.hidden = true;
			button.tabIndex = -1;
			const action: ProjectSwitcherActionTemplate = { button };

			const stopPropagation = (event: Event) => {
				event.preventDefault();
				event.stopPropagation();
			};
			const onClick = (event: MouseEvent) => {
				stopPropagation(event);
				action.currentAction?.();
			};
			// The tree binds these keys, which would open the row instead of
			// activating the focused button.
			const onKeyDown = (event: KeyboardEvent) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.stopPropagation();
				}
			};
			button.addEventListener('keydown', onKeyDown);
			button.addEventListener('mousedown', stopPropagation);
			button.addEventListener('dblclick', stopPropagation);
			button.addEventListener('click', onClick);
			disposables.push(
				() => button.removeEventListener('keydown', onKeyDown),
				() => button.removeEventListener('mousedown', stopPropagation),
				() => button.removeEventListener('dblclick', stopPropagation),
				() => button.removeEventListener('click', onClick)
			);

			return action;
		};
		const leadingAction = createAction();
		const trailingAction = createAction();
		const unsavedDot = dom.append(
			item,
			dom.$('span.hucode-project-switcher-unsaved-dot')
		) as HTMLSpanElement;
		unsavedDot.setAttribute('aria-hidden', 'true');

		const template: ProjectSwitcherTemplate = {
			container: item,
			icon,
			text,
			label,
			labelIcon,
			labelText,
			description,
			descriptionIcon,
			descriptionText,
			path,
			pathIcon,
			pathText,
			actions,
			leadingAction,
			trailingAction,
			unsavedDot,
			disposables,
		};

		return template;
	}

	renderElement(
		node: ITreeNode<ProjectSwitcherItem, void>,
		_index: number,
		templateData: ProjectSwitcherTemplate
	): void {
		const item = node.element;
		const row = templateData.container.closest('.monaco-list-row');

		row?.classList.remove('hucode-project-switcher-active-row');
		row?.removeAttribute('aria-current');
		templateData.container.className = 'hucode-project-switcher-item';
		templateData.icon.className = 'hucode-project-switcher-icon';
		templateData.text.className = 'hucode-project-switcher-text';
		templateData.labelIcon.className =
			'hucode-project-switcher-inline-icon';
		templateData.descriptionIcon.className =
			'hucode-project-switcher-inline-icon';
		templateData.pathIcon.className =
			'hucode-project-switcher-inline-icon';
		const layout = this.getItemLayout(item);
		if (!isSingleLineHucodeOmniItemLayout(layout)) {
			templateData.container.classList.add(
				'hucode-project-switcher-two-line'
			);
		}
		const fields = getProjectSwitcherPresentationFields(item, layout);
		const leadsWithBranch = fields.primary === 'branch';
		const primaryText = leadsWithBranch ? fields.branch : fields.name;
		const secondaryText = leadsWithBranch ? fields.name : fields.branch;
		templateData.container.classList.toggle(
			'hucode-project-switcher-branch-priority',
			layout === 'branchPriority'
		);
		templateData.labelText.textContent = primaryText;
		templateData.descriptionText.textContent = secondaryText ?? '';
		templateData.description.style.display = secondaryText ? '' : 'none';
		templateData.pathText.textContent = fields.path ?? '';
		templateData.path.style.display = fields.path ? '' : 'none';
		const showMetadataIcons = this.showInlineIcons() &&
			(isWorktreeItem(item) || isRetainedWorkbenchItem(item));
		const branchIcon = leadsWithBranch
			? templateData.labelIcon
			: templateData.descriptionIcon;
		templateData.labelIcon.style.display = 'none';
		templateData.descriptionIcon.style.display = 'none';
		templateData.pathIcon.style.display =
			showMetadataIcons && fields.path ? '' : 'none';
		if (showMetadataIcons && fields.branch) {
			branchIcon.style.display = '';
			branchIcon.classList.add(
				...ThemeIcon.asClassNameArray(Codicon.gitBranchCompact)
			);
		}
		if (showMetadataIcons && fields.path) {
			templateData.pathIcon.classList.add(
				...ThemeIcon.asClassNameArray(Codicon.folderCompact)
			);
		}
		templateData.container.classList.toggle(
			'hucode-project-switcher-has-description',
			!!secondaryText
		);
		templateData.container.classList.toggle(
			'hucode-project-switcher-has-branch',
			!!fields.branch
		);
		templateData.container.classList.toggle(
			'hucode-project-switcher-has-path',
			!!fields.path
		);
		const unsavedEdits = getShownUnsavedEdits(item, node.collapsed);
		templateData.unsavedDot.hidden = !unsavedEdits;
		// Other rows are dimmed as a whole while their workbench is not loaded.
		templateData.unsavedDot.classList.toggle(
			'hucode-project-switcher-unsaved-dot-dimmed',
			unsavedEdits === 'backup' &&
			(isProjectItem(item) || isOmniSectionItem(item))
		);
		templateData.container.title = [
			item.tooltip,
			unsavedEdits === 'live'
				? localize('unsavedEditsTooltip', 'Unsaved edits')
				: unsavedEdits === 'backup'
					? localize(
						'backedUpEditsTooltip',
						'Unsaved edits, backed up'
					)
					: undefined,
		].filter(Boolean).join('\n');
		templateData.actions.className = 'hucode-project-switcher-actions';
		templateData.actions.style.display = 'none';
		this.resetAction(templateData.leadingAction);
		this.resetAction(templateData.trailingAction);
		templateData.icon.style.display = '';
		if (item.themeIcon) {
			templateData.icon.classList.add(
				...ThemeIcon.asClassNameArray(item.themeIcon)
			);
		}

		if (isSeparatorItem(item)) {
			templateData.container.classList.add(
				'hucode-project-switcher-separator'
			);
			templateData.icon.style.display = 'none';
			templateData.description.style.display = 'none';
			templateData.path.style.display = 'none';
			return;
		}

		if (isOmniSectionItem(item)) {
			templateData.container.classList.add(
				'hucode-project-switcher-section'
			);
			templateData.icon.style.display = 'none';
			this.setAction(
				templateData,
				templateData.trailingAction,
				item.sectionKind === 'workbenches'
					? localize('addWorkbenchButton', 'Add Workbench')
					: localize('addProjectButton', 'Add Project'),
				Codicon.add,
				() => {
					void this.commandService.executeCommand(
						item.sectionKind === 'workbenches'
							? ADD_WORKBENCH_COMMAND_ID
							: ADD_PROJECT_COMMAND_ID
					);
				}
			);
			templateData.actions.classList.add(
				'hucode-project-switcher-section-actions'
			);
			return;
		}

		if (isRetainedWorkbenchItem(item)) {
			this.renderWorkbenchItem(item, templateData, row);
			return;
		}

		if (isProjectItem(item)) {
			const label = item.pinned
				? localize('unpinProjectButton', 'Unpin Project')
				: localize('pinProjectButton', 'Pin Project');
			const icon = item.pinned ? Codicon.pinned : Codicon.pin;
			const createLabel = localize(
				'createWorktreeButton',
				'Create Worktree'
			);
			templateData.container.classList.add(
				'hucode-project-switcher-project'
			);
			this.setAction(
				templateData,
				templateData.leadingAction,
				label,
				icon,
				() => {
					void this.commandService.executeCommand(
						item.pinned
							? UNPIN_PROJECT_COMMAND_ID
							: PIN_PROJECT_COMMAND_ID,
						toHandleArg(item)
					);
				}
			);
			this.setAction(
				templateData,
				templateData.trailingAction,
				createLabel,
				Codicon.add,
				() => {
					void this.commandService.executeCommand(
						CREATE_WORKTREE_COMMAND_ID,
						toHandleArg(item)
					);
				}
			);
		}

		if (isWorktreeItem(item)) {
			if (item.isActive) {
				row?.classList.add('hucode-project-switcher-active-row');
				row?.setAttribute('aria-current', 'true');
			}

			if (!item.missingGitWorktree) {
				const pinLabel = item.pinned
					? localize('unpinWorktreeButton', 'Unpin Worktree')
					: localize('pinWorktreeButton', 'Pin Worktree');
				const pinIcon = item.pinned ? Codicon.pinned : Codicon.pin;
				this.setAction(
					templateData,
					templateData.leadingAction,
					pinLabel,
					pinIcon,
					() => {
						void this.commandService.executeCommand(
							item.pinned
								? UNPIN_WORKTREE_COMMAND_ID
								: PIN_WORKTREE_COMMAND_ID,
							toHandleArg(item)
						);
					}
				);
			}

			const shouldUnload = shouldUnloadHostedWorkbench(
				item.hostedWorkbenchState
			);
			if (item.missingGitWorktree) {
				templateData.container.classList.add(
					'hucode-project-switcher-worktree-missing'
				);
			}
			if (shouldUnload) {
				templateData.container.classList.add(
					item.hostedWorkbenchState === 'dormant'
						? 'hucode-project-switcher-worktree-dormant'
						: isHostedWorkbenchInProgress(item.hostedWorkbenchState)
							? 'hucode-project-switcher-worktree-loading'
							: item.hostedWorkbenchState === 'active' ||
								item.hostedWorkbenchState === 'loaded'
								? 'hucode-project-switcher-worktree-loaded'
								: 'hucode-project-switcher-worktree-unloaded'
				);
				const label = localize('unloadWorkbenchButton', 'Unload');
				this.setAction(
					templateData,
					templateData.trailingAction,
					label,
					Codicon.chromeMinimize,
					() => {
						void this.unloadFromSidebar(item);
					}
				);
			} else {
				templateData.container.classList.add(
					'hucode-project-switcher-worktree-unloaded'
				);
				if (!item.isMain && !item.missingGitWorktree) {
					const label = localize(
						'removeWorktreeButton',
						'Remove Worktree'
					);
					this.setAction(
						templateData,
						templateData.trailingAction,
						label,
						Codicon.close,
						() => {
							void this.commandService.executeCommand(
								REMOVE_WORKTREE_COMMAND_ID,
								toHandleArg(item)
							);
						}
					);
				}
			}
		} else {
			templateData.container.removeAttribute('aria-current');
		}

	}

	private resetAction(action: ProjectSwitcherActionTemplate): void {
		action.button.className = 'hucode-project-switcher-action-button';
		action.button.hidden = true;
		action.button.tabIndex = -1;
		action.button.title = '';
		action.button.setAttribute('aria-label', '');
		action.currentAction = undefined;
	}

	private setAction(
		templateData: ProjectSwitcherTemplate,
		action: ProjectSwitcherActionTemplate,
		label: string,
		icon: ThemeIcon,
		run: () => void
	): void {
		templateData.actions.style.display = '';
		action.button.hidden = false;
		action.button.tabIndex = 0;
		action.button.title = label;
		action.button.setAttribute('aria-label', label);
		action.button.classList.add(...ThemeIcon.asClassNameArray(icon));
		action.currentAction = run;
	}

	disposeTemplate(templateData: ProjectSwitcherTemplate): void {
		for (const dispose of templateData.disposables) {
			dispose();
		}
	}

	private renderWorkbenchItem(
		item: ProjectSwitcherWorkbenchItem,
		templateData: ProjectSwitcherTemplate,
		row: Element | null
	): void {
		templateData.container.classList.add(
			'hucode-project-switcher-workbench'
		);
		if (item.isActive) {
			row?.classList.add('hucode-project-switcher-active-row');
			row?.setAttribute('aria-current', 'true');
		}
		templateData.container.classList.add(
			`hucode-project-switcher-workbench-${item.hostedWorkbenchState}`
		);
		const shouldUnload = shouldUnloadHostedWorkbench(
			item.hostedWorkbenchState
		);
		this.setAction(
			templateData,
			templateData.trailingAction,
			shouldUnload
				? localize('unloadRetainedWorkbenchButton', 'Unload Workbench')
				: localize('dismissWorkbenchButton', 'Dismiss Workbench'),
			shouldUnload ? Codicon.chromeMinimize : Codicon.close,
			() => {
				if (shouldUnload) {
					void this.unloadFromSidebar(item);
					return;
				}
				void this.commandService.executeCommand(
					DISMISS_WORKBENCH_COMMAND_ID,
					toHandleArg(item)
				);
			}
		);
	}
}

/**
 * Applies Project Switcher drag-and-drop validation and ordering.
 */
export class ProjectSwitcherDragAndDrop
	implements ITreeDragAndDrop<ProjectSwitcherItem> {

	constructor(
		private readonly reorderOmniSections: (
			source: ProjectSwitcherOmniSection,
			target: ProjectSwitcherOmniSection
		) => void,
		private readonly getSectionAfterFeedbackIndex: (
			target: ProjectSwitcherSectionItem,
			targetIndex: number
		) => number,
		private readonly pathsEqual: FolderPathComparer,
		@IProjectManagerService
		private readonly projectManagerService: IProjectManagerService,
		@INotificationService
		private readonly notificationService: INotificationService,
		@IHucodeShellControllerService
		private readonly shellService: IHucodeShellControllerService,
	) {
	}

	getDragURI(item: ProjectSwitcherItem): string | null {
		if (isProjectItem(item)) {
			return item.rootPath;
		}
		if (isWorktreeItem(item)) {
			return item.worktreePath;
		}
		if (isRetainedWorkbenchItem(item)) {
			return item.isSessionOnly ? null : item.worktreePath;
		}
		if (isOmniSectionItem(item)) {
			return `hucode-omni-section:///${item.sectionKind}`;
		}

		return null;
	}

	getDragLabel(
		elems: ProjectSwitcherItem[]
	): string | undefined {
		return elems[0]?.label;
	}

	onDragOver(
		data: unknown,
		target: ProjectSwitcherItem | undefined,
		targetIndex: number | undefined,
		targetSector: ListViewTargetSector | undefined,
		_originalEvent: DragEvent,
	): boolean | ITreeDragOverReaction {
		if (!(data instanceof ElementsDragAndDropData) || data.elements.length !== 1) {
			return false;
		}

		const source = data.elements[0] as ProjectSwitcherItem | undefined;
		if (!source || isSeparatorItem(source)) {
			return false;
		}
		if (isOmniSectionItem(source)) {
			if (!target || !isOmniSectionItem(target) ||
				target.sectionKind === source.sectionKind
			) {
				return false;
			}
			const position = getDropPosition(targetSector);
			return this.createReaction(
				position === ListDragOverEffectPosition.After &&
					targetIndex !== undefined
					? this.getSectionAfterFeedbackIndex(target, targetIndex)
					: targetIndex,
				position
			);
		}

		if (isProjectItem(source)) {
			return this.getProjectDragReaction(
				source,
				target,
				targetIndex,
				targetSector
			);
		}
		if (isRetainedWorkbenchItem(source)) {
			if (source.isSessionOnly || !target || !isRetainedWorkbenchItem(target) ||
				target.isSessionOnly ||
				target.retainedWorkbenchId === source.retainedWorkbenchId
			) {
				return false;
			}
			return this.createReaction(
				targetIndex,
				getDropPosition(targetSector)
			);
		}

		return this.getWorktreeDragReaction(
			source,
			target,
			targetIndex,
			targetSector
		);
	}

	async drop(
		data: unknown,
		target: ProjectSwitcherItem | undefined,
		_targetIndex: number | undefined,
		targetSector: ListViewTargetSector | undefined,
		_originalEvent: DragEvent,
	): Promise<void> {
		if (!(data instanceof ElementsDragAndDropData) || data.elements.length !== 1) {
			return;
		}

		const source = data.elements[0] as ProjectSwitcherItem | undefined;
		if (!source || isSeparatorItem(source)) {
			return;
		}
		if (isOmniSectionItem(source)) {
			if (target && isOmniSectionItem(target)) {
				this.reorderOmniSections(
					source.sectionKind,
					target.sectionKind
				);
			}
			return;
		}

		try {
			if (isProjectItem(source)) {
				await this.dropProject(source, target, targetSector);
				return;
			}
			if (isRetainedWorkbenchItem(source)) {
				await this.dropRetainedWorkbench(
					source,
					target,
					targetSector
				);
				return;
			}

			await this.dropWorktree(source, target, targetSector);
		} catch (error) {
			this.notificationService.error(String(error));
		}
	}

	dispose(): void {
	}

	private getProjectDragReaction(
		source: ProjectSwitcherProjectItem,
		target: ProjectSwitcherItem | undefined,
		targetIndex: number | undefined,
		targetSector: ListViewTargetSector | undefined
	): boolean | ITreeDragOverReaction {
		if (!target) {
			return this.createReaction(
				targetIndex,
				ListDragOverEffectPosition.After
			);
		}

		if (!isProjectItem(target) ||
			target.projectId === source.projectId ||
			target.section !== source.section
		) {
			return false;
		}

		if (!isBeforeDropPosition(targetSector)) {
			return false;
		}

		return this.createReaction(targetIndex, getDropPosition(targetSector));
	}

	private getWorktreeDragReaction(
		source: ProjectSwitcherWorktreeItem,
		target: ProjectSwitcherItem | undefined,
		targetIndex: number | undefined,
		targetSector: ListViewTargetSector | undefined
	): boolean | ITreeDragOverReaction {
		if (source.isMain || !target || !isWorktreeItem(target)) {
			return false;
		}

		if (target.projectId !== source.projectId ||
			target.section !== source.section ||
			this.pathsEqual(target.worktreePath, source.worktreePath)
		) {
			return false;
		}

		if (target.isMain) {
			return this.createReaction(
				targetIndex,
				ListDragOverEffectPosition.After
			);
		}

		return this.createReaction(targetIndex, getDropPosition(targetSector));
	}

	private createReaction(
		targetIndex: number | undefined,
		position: ListDragOverEffectPosition
	): ITreeDragOverReaction {
		return {
			accept: true,
			effect: { type: ListDragOverEffectType.Move, position },
			feedback: [targetIndex ?? -1],
		};
	}

	private async dropProject(
		source: ProjectSwitcherProjectItem,
		target: ProjectSwitcherItem | undefined,
		targetSector: ListViewTargetSector | undefined
	): Promise<void> {
		if (!target) {
			await this.projectManagerService.moveProject(source.projectId);
			return;
		}

		if (!isProjectItem(target) || target.section !== source.section) {
			return;
		}

		await this.projectManagerService.moveProject(
			source.projectId,
			target.projectId
		);
	}

	private async dropWorktree(
		source: ProjectSwitcherWorktreeItem,
		target: ProjectSwitcherItem | undefined,
		targetSector: ListViewTargetSector | undefined
	): Promise<void> {
		if (source.isMain || !target || !isWorktreeItem(target)) {
			return;
		}

		if (target.projectId !== source.projectId ||
			target.section !== source.section ||
			this.pathsEqual(target.worktreePath, source.worktreePath)
		) {
			return;
		}

		if (target.isMain) {
			await this.projectManagerService.moveWorktree(
				source.projectId,
				source.worktreePath,
				target.worktreePath
			);
			return;
		}

		const projects = await this.projectManagerService.getProjects();
		const project = projects.find(entry => entry.id === source.projectId);
		if (!project) {
			return;
		}

		const siblings = project.worktrees.filter(worktree =>
			!worktree.isMain && !this.pathsEqual(worktree.path, source.worktreePath)
		);
		const targetIndex = siblings.findIndex(worktree =>
			this.pathsEqual(worktree.path, target.worktreePath)
		);
		if (targetIndex < 0) {
			return;
		}
		const beforeWorktreePath = isBeforeDropPosition(targetSector)
			? target.worktreePath
			: siblings[targetIndex + 1]?.path;
		await this.projectManagerService.moveWorktree(
			source.projectId,
			source.worktreePath,
			beforeWorktreePath
		);
	}

	private async dropRetainedWorkbench(
		source: ProjectSwitcherWorkbenchItem,
		target: ProjectSwitcherItem | undefined,
		targetSector: ListViewTargetSector | undefined
	): Promise<void> {
		if (source.isSessionOnly || !target || !isRetainedWorkbenchItem(target) ||
			target.isSessionOnly ||
			target.retainedWorkbenchId === source.retainedWorkbenchId
		) {
			return;
		}
		const state = await this.shellService.getState();
		const orderedIds = (state.retainedWorkbenches ?? [])
			.filter(record => !record.sessionOnly)
			.toSorted((a, b) => a.order - b.order)
			.map(record => record.id)
			.filter(id => id !== source.retainedWorkbenchId);
		const targetIndex = orderedIds.indexOf(target.retainedWorkbenchId);
		if (targetIndex < 0 || !state.retainedWorkbenches?.some(record =>
			record.id === source.retainedWorkbenchId && !record.sessionOnly
		)) {
			return;
		}
		const insertionIndex = targetIndex +
			(isBeforeDropPosition(targetSector) ? 0 : 1);
		await this.shellService.moveRetainedWorkbench(
			source.retainedWorkbenchId,
			orderedIds[insertionIndex]
		);
	}
}

export class ProjectSwitcherWidget extends Disposable {
	private tree: WorkbenchObjectTree<ProjectSwitcherItem, void> | undefined;
	private viewItemContext:
		| IContextKey<string>
		| undefined;
	private itemsById = new Map<string, ProjectSwitcherItem>();
	private projects: readonly ProjectRecord[] = [];
	private hasProjects = false;
	private treeContainer: HTMLElement | undefined;
	private emptyContainer: HTMLElement | undefined;
	private height = 0;
	private width = 0;
	private lastProjectsRefreshAt = 0;
	private collapsedProjectIds = new Set<string>();
	private collapsedOmniSections = new Set<string>();
	private omniSectionOrder = [
		...DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
	];
	private isSynchronizingTree = false;
	private worktreeNavigationHistory: IProjectSwitcherSelectionTarget[] = [];
	private worktreeNavigationIndex = -1;
	private isNavigatingWorktreeHistory = false;
	private hasSeededNavigationHistory = false;
	private readonly gitMonitorConsumerId =
		getProjectSwitcherGitConsumerId(this.windowId);
	private gitWorktreeObservations: readonly GitWorktreeTargetObservation[] = [];
	private gitMonitorGeneration = 0;
	private readonly canGoBackContext: IContextKey<boolean>;
	private readonly canGoForwardContext: IContextKey<boolean>;
	private omniHostedWorkspaceState: IHucodeHostedWorkspaceState = {
		projectsSidebarVisible: true,
		projectSwitcherCanGoBack: false,
		projectSwitcherCanGoForward: false,
		instances: [],
	};
	private didReceiveOmniHostedWorkspaceStateChange = false;
	private didSynchronizeCurrentWorktreeItem = false;
	private lastSynchronizedCurrentWorktreeItemId: string | undefined;
	private isPrimaryPointerInteraction = false;
	private primaryPointerId: number | undefined;
	private primaryPointerStartCurrentWorktreeItemId: string | undefined;
	private pendingProjectsRender: readonly ProjectRecord[] | undefined;
	private pendingCurrentWorktreeSelection = false;
	private pointerInteractionReleaseHandle: number | undefined;
	private pointerInteractionWindow: Window | undefined;
	private pendingSidebarUnload: PendingSidebarUnload | undefined;
	private pendingSidebarUnloadRevealInstanceId: string | undefined;
	private readonly backups: ProjectSwitcherBackups | undefined;
	private readonly pathsEqual: FolderPathComparer;
	/** On the web, another browser tab can host the same folders. */
	private readonly canShareFoldersWithOtherShells = isWeb;

	constructor(
		@IInstantiationService
		private readonly instantiationService: IInstantiationService,
		@IContextMenuService
		private readonly contextMenuService: IContextMenuService,
		@IContextKeyService
		private readonly contextKeyService: IContextKeyService,
		@IProjectManagerService
		private readonly projectManagerService: IProjectManagerService,
		@IWorkspaceContextService
		private readonly workspaceContextService: IWorkspaceContextService,
		@INotificationService
		private readonly notificationService: INotificationService,
		@ICommandService
		private readonly commandService: ICommandService,
		@IStorageService
		private readonly storageService: IStorageService,
		@IWorkbenchEnvironmentService
		private readonly environmentService: IWorkbenchEnvironmentService,
		@IHucodeShellControllerService
		private readonly shellService: IHucodeShellControllerService,
		@IHostService
		private readonly hostService: IHostService,
		@ILabelService
		private readonly labelService: ILabelService,
		@IConfigurationService
		private readonly configurationService: IConfigurationService,
		@ILogService
		private readonly logService: ILogService,
	) {
		super();
		currentProjectSwitcherWidget = this;
		this.pathsEqual = createFolderPathComparer(this.environmentService);
		this.canGoBackContext =
			ProjectSwitcherCanGoBackContext.bindTo(this.contextKeyService);
		this.canGoForwardContext =
			ProjectSwitcherCanGoForwardContext.bindTo(this.contextKeyService);
		this.loadViewState();
		this._register(toDisposable(() => {
			this.clearPrimaryPointerInteractionRelease();
			this.isPrimaryPointerInteraction = false;
			this.primaryPointerId = undefined;
			this.primaryPointerStartCurrentWorktreeItemId = undefined;
			this.pendingProjectsRender = undefined;
			this.pendingCurrentWorktreeSelection = false;
			this.pendingSidebarUnload = undefined;
			this.pendingSidebarUnloadRevealInstanceId = undefined;
			this.saveState();
			this.canGoBackContext.set(false);
			this.canGoForwardContext.set(false);
			if (this.environmentService.isOmniWindow) {
				void this.shellService.setProjectSwitcherNavigationState(
					false,
					false
				);
			}
			if (currentProjectSwitcherWidget === this) {
				currentProjectSwitcherWidget = undefined;
			}
		}));

		this._register(this.projectManagerService.onDidChangeProjects(projects => {
			void this.handleProjectsChanged(projects);
		}));
		this._register(this.workspaceContextService.onDidChangeWorkspaceFolders(() => {
			void this.handleWorkspaceContextChange();
		}));
		this._register(this.workspaceContextService.onDidChangeWorkbenchState(() => {
			void this.handleWorkspaceContextChange();
		}));
		if (this.environmentService.isOmniWindow) {
			this.backups = this._register(new ProjectSwitcherBackups(
				paths => this.shellService.getWorkbenchesWithBackups(paths),
				() => this.renderProjects(this.projects),
				this.logService
			));
			this._register(this.projectManagerService
				.onDidChangeGitWorktreeTargets(change => {
					if (change.consumerId !== this.gitMonitorConsumerId) {
						return;
					}
					this.gitWorktreeObservations = change.observations;
					this.renderProjects(this.projects);
				}));
			this._register(toDisposable(() => {
				void this.projectManagerService.clearGitWorktreeTargets(
					this.gitMonitorConsumerId
				).catch(error => this.logService.warn(
					`[ProjectSwitcher] Failed to clear decorative Git ` +
					`metadata: ${error}`
				));
			}));
			this._register(onDidChangeProjectSwitcherTreeIndent(
				this.environmentService.isOmniWindow,
				this.configurationService
			)(indent => {
				this.tree?.updateOptions({ indent });
				this.updateSectionIndentAdjustment();
			}));
			this._register(this.hostService.onDidChangeFocus(focused => {
				if (focused) {
					if (this.canShareFoldersWithOtherShells) {
						this.backups?.refresh();
					}
					void this.refreshProjectsIfStale();
				}
			}));
			this._register(this.shellService.onDidChangeState(state => {
				this.didReceiveOmniHostedWorkspaceStateChange = true;
				this.updateOmniHostedWorkspaceState(state);
			}));
			this._register(this.configurationService.onDidChangeConfiguration(
				event => {
					const modernUIChanged = event.affectsConfiguration(
						LayoutSettings.MODERN_UI
					);
					if (modernUIChanged) {
						this.tree?.updateOptions({
							paddingTop: getProjectSwitcherTreePaddingTop(
								this.environmentService.isOmniWindow,
								this.configurationService.getValue<boolean>(
									LayoutSettings.MODERN_UI
								) === true
							),
						});
					}
					if (event.affectsConfiguration(
						HUCODE_OMNI_SECTION_INDENT_SETTING
					)) {
						this.updateSectionIndentAdjustment();
					}
					if (modernUIChanged || event.affectsConfiguration(
						HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING
					) || event.affectsConfiguration(
						HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING
					) || event.affectsConfiguration(
						HUCODE_OMNI_SHOW_WORKTREE_PATHS_SETTING
					) || event.affectsConfiguration(
						HUCODE_OMNI_SHOW_INLINE_ICONS_SETTING
					)) {
						this.renderProjects(this.projects);
					}
				}
			));
		}
	}

	private get windowId(): number {
		return dom.getWindowId(mainWindow);
	}

	private get viewStateStorageScope(): StorageScope {
		return this.environmentService.isOmniWindow
			? StorageScope.WORKSPACE
			: StorageScope.PROFILE;
	}

	private getPathLabel(path: string): string {
		return getProjectFolderPathLabel(this.labelService, path);
	}

	private getItemLayout(
		item: ProjectSwitcherItem
	): HucodeOmniWorktreeItemLayout {
		if (!this.environmentService.isOmniWindow) {
			return 'compact';
		}
		if (isRetainedWorkbenchItem(item)) {
			return normalizeHucodeOmniItemLayout(
				this.configurationService.getValue<unknown>(
					HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING
				)
			);
		}
		if (isWorktreeItem(item)) {
			return normalizeHucodeOmniWorktreeItemLayout(
				this.configurationService.getValue<unknown>(
					HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING
				)
			);
		}
		return 'compact';
	}

	private reorderOmniSections(
		source: ProjectSwitcherOmniSection,
		target: ProjectSwitcherOmniSection
	): void {
		this.omniSectionOrder = reorderProjectSwitcherOmniSections(
			this.omniSectionOrder,
			source,
			target
		);
		void this.shellService.setProjectSwitcherSectionOrder(
			this.omniSectionOrder
		);
		this.saveState();
		this.renderProjects(this.projects);
	}

	render(container: HTMLElement): void {
		container.classList.add('hucode-project-switcher-view');
		this.treeContainer = dom.append(
			container,
			dom.$('.hucode-project-switcher-tree.file-icon-themable-tree')
		);
		this.updateSectionIndentAdjustment();
		this.pointerInteractionWindow = dom.getWindow(this.treeContainer);
		this._register(dom.addDisposableListener(
			this.treeContainer,
			dom.EventType.POINTER_DOWN,
			(event: PointerEvent) => this.beginPrimaryPointerInteraction(event),
			true
		));
		this._register(dom.addDisposableListener(
			this.treeContainer,
			dom.EventType.CLICK,
			() => this.schedulePrimaryPointerInteractionRelease()
		));
		this._register(dom.addDisposableListener(
			this.treeContainer,
			'lostpointercapture',
			(event: PointerEvent) =>
				this.schedulePrimaryPointerInteractionRelease(event)
		));
		this._register(dom.addDisposableListener(
			this.pointerInteractionWindow,
			dom.EventType.POINTER_UP,
			(event: PointerEvent) =>
				this.schedulePrimaryPointerInteractionRelease(event)
		));
		this._register(dom.addDisposableListener(
			this.pointerInteractionWindow,
			'pointercancel',
			(event: PointerEvent) =>
				this.schedulePrimaryPointerInteractionRelease(event)
		));
		this._register(dom.addDisposableListener(
			this.pointerInteractionWindow,
			'blur',
			() => this.schedulePrimaryPointerInteractionRelease()
		));
		this.emptyContainer = dom.append(
			container,
			dom.$('.hucode-project-switcher-empty')
		);
		const emptyMessage = dom.append(
			this.emptyContainer,
			dom.$('div.hucode-project-switcher-empty-message')
		);
		emptyMessage.textContent = localize(
			'projectSwitcherEmpty',
			'No projects have been added yet.'
		);
		const addButton = dom.append(
			this.emptyContainer,
			dom.$('button.hucode-project-switcher-empty-button')
		) as HTMLButtonElement;
		addButton.type = 'button';
		addButton.textContent = localize('addProjectLink', 'Add Project');
		this._register(dom.addDisposableListener(addButton, 'click', () => {
			void this.commandService.executeCommand(ADD_PROJECT_COMMAND_ID);
		}));

		this.tree = this._register(this.instantiationService.createInstance(
			WorkbenchObjectTree<ProjectSwitcherItem, void>,
			PROJECT_SWITCHER_VIEW_ID,
			this.treeContainer,
			new ProjectSwitcherDelegate(
				item => this.getItemLayout(item),
				() => this.configurationService.getValue<boolean>(
					LayoutSettings.MODERN_UI
				) === true
			),
			[this.instantiationService.createInstance(
				ProjectSwitcherRenderer,
				(item: ProjectSwitcherItem) => this.getItemLayout(item),
				() => this.configurationService.getValue<boolean>(
					HUCODE_OMNI_SHOW_INLINE_ICONS_SETTING
				) ?? true,
				(item: ProjectSwitcherWorktreeItem |
					ProjectSwitcherWorkbenchItem) =>
					this.unloadFromSidebar(item)
			)],
			{
				accessibilityProvider: new ProjectSwitcherAccessibilityProvider(
					item => !!this.tree?.hasElement(item) &&
						this.tree.isCollapsed(item)
				),
				defaultIndent: PROJECT_SWITCHER_DEFAULT_INDENT,
				paddingTop: getProjectSwitcherTreePaddingTop(
					this.environmentService.isOmniWindow,
					this.configurationService.getValue<boolean>(
						LayoutSettings.MODERN_UI
					) === true
				),
				identityProvider: { getId: item => item.id },
				indent: getProjectSwitcherTreeIndent(
					this.environmentService.isOmniWindow,
					this.configurationService
				),
				keyboardNavigationLabelProvider: {
					getKeyboardNavigationLabel: item => item.label,
				},
				expandOnlyOnTwistieClick: true,
				multipleSelectionSupport: false,
				overrideWorkbenchTreeIndent:
					this.environmentService.isOmniWindow,
				dnd: this.instantiationService.createInstance(
					ProjectSwitcherDragAndDrop,
					(
						source: ProjectSwitcherOmniSection,
						target: ProjectSwitcherOmniSection
					) => this.reorderOmniSections(source, target),
					(target: ProjectSwitcherSectionItem, targetIndex: number) =>
						this.tree
							? getLastVisibleDescendantIndex(
								targetIndex,
								this.tree.getNode(target)
							)
							: targetIndex,
					this.pathsEqual
				),
				overrideStyles: {
					listBackground: asCssVariable(sessionsSidebarBackground),
				},
			}
		));
		this.viewItemContext = this.tree.contextKeyService.createKey(
			'viewItem',
			''
		);

		this._register(this.tree.onDidChangeSelection(() => {
			this.updateItemContext();
		}));
		this._register(this.tree.onDidChangeFocus(() => {
			this.updateItemContext();
		}));
		this._register(this.tree.onDidChangeCollapseState(event => {
			const item = event.node.element ?? undefined;
			if (isOmniSectionItem(item)) {
				if (applyOmniSectionCollapseChange(
					this.collapsedOmniSections,
					item.handle,
					event.node.collapsed,
					this.isSynchronizingTree
				)) {
					this.saveState();
				}
			} else if (isProjectItem(item)) {
				this.handleProjectCollapseChange(item, event.node.collapsed);
			}
			if (item?.unsavedEdits && !this.isSynchronizingTree) {
				// The row marks hidden edits only while it is collapsed.
				this.tree?.rerender(item);
			}
		}));
		this._register(this.tree.onContextMenu(event => this.onContextMenu(event)));
		this._register(this.tree.onDidOpen(event => {
			const item = event.element;
			this.onDidOpenItem(item).catch(error =>
				this.reportOpenItemFailed(item, error)
			);
		}));
		this.updateEmptyState();

		void this.loadCachedProjects();
		if (this.environmentService.isOmniWindow) {
			void this.initializeOmniHostedWorkspaceState();
		}
	}

	private updateSectionIndentAdjustment(): void {
		this.treeContainer?.style.setProperty(
			PROJECT_SWITCHER_SECTION_INDENT_ADJUSTMENT_CSS_VARIABLE,
			`${getProjectSwitcherSectionIndentAdjustment(
				this.environmentService.isOmniWindow,
				this.configurationService
			)}px`
		);
	}

	layout(width: number, height: number): void {
		this.height = height;
		this.width = width;
		this.tree?.layout(height, width);
	}

	focus(): void {
		this.tree?.domFocus();
	}

	getSelectionTarget(): IProjectSwitcherSelectionTarget | undefined {
		const item = this.tree?.getFocus()[0] ?? this.tree?.getSelection()[0] ?? undefined;
		const target = getItemSelectionTarget(item);
		if (target || this.environmentService.isOmniWindow) {
			return target;
		}

		if (isProjectItem(item)) {
			return this.getProjectSelectionTarget(item.projectId);
		}

		return this.projects[0]
			? this.getProjectSelectionTarget(this.projects[0].id)
			: undefined;
	}

	collapseAll(): void {
		this.tree?.collapseAll();
	}

	async goBack(): Promise<void> {
		await this.navigateWorktreeHistory(-1);
	}

	async goForward(): Promise<void> {
		await this.navigateWorktreeHistory(1);
	}

	private reportOpenItemFailed(
		item: ProjectSwitcherItem | undefined,
		error: unknown
	): void {
		notifyOpenFailed(this.notificationService, item?.label ?? '', error);
	}

	private async navigateWorktreeHistory(delta: -1 | 1): Promise<void> {
		const nextIndex = this.worktreeNavigationIndex + delta;
		const historyTarget = this.worktreeNavigationHistory[nextIndex];
		const target = historyTarget && canonicalizeProjectSwitcherTarget(
			historyTarget,
			this.projects,
			this.pathsEqual
		);
		if (!target) {
			return;
		}

		this.isNavigatingWorktreeHistory = true;
		try {
			await openProjectSwitcherTarget(
				target,
				this.projectManagerService,
				this.environmentService,
				this.shellService,
				this.hostService
			);
			this.worktreeNavigationIndex = nextIndex;
		} catch (error) {
			// A missing folder must not block the entries beyond it.
			if (isHucodeWorkspaceUnavailableError(error)) {
				this.removeFromNavigationHistory(historyTarget);
			}
			this.notificationService.error(getErrorMessage(error));
		} finally {
			this.isNavigatingWorktreeHistory = false;
			this.updateNavigationContexts();
		}
	}

	/**
	 * Removes a target from the history and joins equal neighbors. The current
	 * position stays on the entry of the active workbench, because recording
	 * that workbench again would otherwise truncate the history.
	 */
	private removeFromNavigationHistory(
		removed: IProjectSwitcherSelectionTarget
	): void {
		const history: IProjectSwitcherSelectionTarget[] = [];
		let index = -1;
		this.worktreeNavigationHistory.forEach((target, position) => {
			if (!this.targetsEqual(target, removed) &&
				!this.targetsEqual(target, history.at(-1))) {
				history.push(target);
			}
			if (position === this.worktreeNavigationIndex) {
				index = history.length - 1;
			}
		});
		this.worktreeNavigationHistory = history;
		this.worktreeNavigationIndex = index;
	}

	private async loadCachedProjects(): Promise<void> {
		try {
			await this.handleProjectsChanged(
				await this.projectManagerService.getProjects()
			);
		} catch (error) {
			this.notificationService.error(String(error));
		}
	}

	private async handleProjectsChanged(
		projects: readonly ProjectRecord[]
	): Promise<void> {
		const previousCurrentWorktreeItemId =
			this.getCurrentWorktreeItem()?.id;
		this.lastProjectsRefreshAt = Date.now();
		this.projects = projects;
		const reconciledHostedWorkspaceState =
			await getOmniHostedWorkspaceState(
				this.environmentService,
				this.shellService,
				projects
			);
		if (this.projects !== projects) {
			return;
		}
		if (reconciledHostedWorkspaceState) {
			this.omniHostedWorkspaceState = reconciledHostedWorkspaceState;
		}
		this.renderProjects(projects);
		await this.syncCurrentWorkspace(projects);
		await this.updateCurrentWorktreeSelection({
			reveal: this.shouldRevealCurrentWorktree(
				previousCurrentWorktreeItemId
			),
		});
		this.recordActiveWorktree(projects);
	}

	private async refreshProjectsIfStale(): Promise<void> {
		if (Date.now() - this.lastProjectsRefreshAt <
			PROJECT_SWITCHER_STALE_REFRESH_INTERVAL) {
			return;
		}

		try {
			await this.projectManagerService.refresh();
		} catch (error) {
			this.notificationService.error(String(error));
		}
	}

	private async handleWorkspaceContextChange(): Promise<void> {
		this.renderProjects(this.projects);
		await this.syncCurrentWorkspace(this.projects);
		await this.updateCurrentWorktreeSelection({
			reveal: this.shouldRevealCurrentWorktree(),
		});
		this.recordActiveWorktree(this.projects);
	}

	private renderProjects(projects: readonly ProjectRecord[]): void {
		if (this.isPrimaryPointerInteraction) {
			this.pendingProjectsRender = projects;
			return;
		}

		this.renderProjectsNow(projects);
	}

	private renderProjectsNow(projects: readonly ProjectRecord[]): void {
		this.captureTreeExpansionState();
		let model = this.buildRoots(projects);
		if (this.backups?.update(getBackupRows(
			model.itemsById.values(),
			this.omniHostedWorkspaceState.instances
		))) {
			model = this.buildRoots(projects);
		}
		const { roots, itemsById } = model;
		this.hasProjects = roots.length > 0;
		this.itemsById = itemsById;
		this.isSynchronizingTree = true;
		try {
			this.tree?.setChildren(null, roots);
			this.tree?.rerender();
		} finally {
			this.isSynchronizingTree = false;
		}
		this.updateEmptyState();
		this.layout(this.width, this.height);
	}

	private beginPrimaryPointerInteraction(event: PointerEvent): void {
		if (event.button !== 0 || !event.isPrimary) {
			return;
		}

		this.clearPrimaryPointerInteractionRelease();
		this.isPrimaryPointerInteraction = true;
		this.primaryPointerId = event.pointerId;
		this.primaryPointerStartCurrentWorktreeItemId =
			this.getCurrentWorktreeItem()?.id;
	}

	private schedulePrimaryPointerInteractionRelease(
		event?: PointerEvent
	): void {
		if (
			!this.isPrimaryPointerInteraction ||
			(event !== undefined && event.pointerId !== this.primaryPointerId)
		) {
			return;
		}

		this.clearPrimaryPointerInteractionRelease();
		const targetWindow = this.pointerInteractionWindow ?? mainWindow;
		this.pointerInteractionReleaseHandle = targetWindow.setTimeout(() => {
			this.pointerInteractionReleaseHandle = undefined;
			this.endPrimaryPointerInteraction();
		}, 0);
	}

	private clearPrimaryPointerInteractionRelease(): void {
		if (this.pointerInteractionReleaseHandle === undefined) {
			return;
		}

		(this.pointerInteractionWindow ?? mainWindow).clearTimeout(
			this.pointerInteractionReleaseHandle
		);
		this.pointerInteractionReleaseHandle = undefined;
	}

	private endPrimaryPointerInteraction(): void {
		this.clearPrimaryPointerInteractionRelease();
		if (!this.isPrimaryPointerInteraction) {
			return;
		}

		this.isPrimaryPointerInteraction = false;
		this.primaryPointerId = undefined;
		const initialCurrentWorktreeItemId =
			this.primaryPointerStartCurrentWorktreeItemId;
		this.primaryPointerStartCurrentWorktreeItemId = undefined;
		const projects = this.pendingProjectsRender;
		const updateSelection = this.pendingCurrentWorktreeSelection;
		this.pendingProjectsRender = undefined;
		this.pendingCurrentWorktreeSelection = false;

		if (projects) {
			this.renderProjectsNow(projects);
		}
		if (updateSelection) {
			const currentWorktreeItemId = this.getCurrentWorktreeItem()?.id;
			this.didSynchronizeCurrentWorktreeItem = true;
			this.lastSynchronizedCurrentWorktreeItemId =
				currentWorktreeItemId;
			void this.updateCurrentWorktreeSelectionNow({
				reveal: !this.consumeSidebarUnloadRevealSuppression() &&
					currentWorktreeItemId !== undefined &&
					currentWorktreeItemId !== initialCurrentWorktreeItemId,
			}).catch(error => this.notificationService.error(String(error)));
		}
	}

	private updateEmptyState(): void {
		if (!this.treeContainer || !this.emptyContainer) {
			return;
		}

		this.treeContainer.classList.toggle('hidden', !this.hasProjects);
		this.emptyContainer.classList.toggle('hidden', this.hasProjects);
	}

	private buildRoots(projects: readonly ProjectRecord[]): {
		roots: readonly ProjectSwitcherTreeElement[];
		itemsById: Map<string, ProjectSwitcherItem>;
	} {
		return buildProjectSwitcherTreeModel({
			projects,
			collapsedProjectIds: this.collapsedProjectIds,
			getPathLabel: path => this.getPathLabel(path),
			isOmniWindow: this.environmentService.isOmniWindow,
			activeWorktreePath: this.getActiveWorktreePath(),
			hostedWorkspaceState: this.omniHostedWorkspaceState,
			workbenchesWithBackups: this.backups?.workbenchesWithBackups,
			isPathCaseSensitive:
				isFolderPathCaseSensitive(this.environmentService),
			collapsedOmniSections: this.collapsedOmniSections,
			omniSectionOrder: this.omniSectionOrder,
			gitWorktreeObservations: this.gitWorktreeObservations,
			showWorktreePaths: this.configurationService.getValue<boolean>(
				HUCODE_OMNI_SHOW_WORKTREE_PATHS_SETTING
			) ?? true,
		});
	}

	private getProjectSelectionTarget(
		projectId: string
	): IProjectSwitcherSelectionTarget | undefined {
		const project = this.projects.find(entry => entry.id === projectId);
		if (!project) {
			return undefined;
		}

		const worktree = project.worktrees.find(entry =>
			project.lastActiveWorktreePath !== undefined &&
			this.pathsEqual(entry.path, project.lastActiveWorktreePath)
		) ?? project.worktrees.find(entry => entry.isMain) ?? project.worktrees[0];
		if (!worktree) {
			return undefined;
		}

		return {
			projectId,
			worktreePath: worktree.path,
		};
	}

	private updateItemContext(): void {
		const item = this.tree?.getFocus()[0] ?? this.tree?.getSelection()[0];
		this.viewItemContext?.set(item?.contextValue ?? '');
	}

	private async onDidOpenItem(
		item: ProjectSwitcherItem | undefined
	): Promise<void> {
		if (this.environmentService.isOmniWindow) {
			if (isOmniSectionItem(item)) {
				this.toggleOmniSectionCollapsed(item);
				return;
			}
			if (isProjectItem(item)) {
				this.toggleProjectCollapsed(item);
				return;
			}

			// Use the opened item: passive reconciliation can move the tree's
			// focus back to the active workbench at any time.
			const target = getItemSelectionTarget(item);
			if (target) {
				await openTargetInOmniWindow(
					target,
					this.shellService,
					this.projectManagerService
				);
			}
			return;
		}

		if (isProjectItem(item)) {
			await this.commandService.executeCommand(
				OPEN_PROJECT_COMMAND_ID,
				item.projectId
			);
			return;
		}

		if (isWorktreeItem(item)) {
			await this.commandService.executeCommand(
				OPEN_WORKTREE_COMMAND_ID,
				item.worktreePath
			);
		}
	}

	private async initializeOmniHostedWorkspaceState(): Promise<void> {
		try {
			await this.shellService.setProjectSwitcherSectionOrder(
				this.omniSectionOrder
			);
			await this.shellService.setHostedWorkbenchRestorePolicy(
				this.configurationService.getValue<
					HucodeHostedWorkbenchRestorePolicy
				>(HUCODE_OMNI_RESTORE_HOSTED_WORKBENCHES_SETTING) ?? 'active'
			);
			const initialState = await this.shellService.getState();
			if (!this.didReceiveOmniHostedWorkspaceStateChange) {
				this.updateOmniHostedWorkspaceState(initialState);
			}
		} catch (error) {
			this.notificationService.error(String(error));
		}
	}

	private updateOmniHostedWorkspaceState(
		state: IHucodeHostedWorkspaceState
	): void {
		const previousState = this.omniHostedWorkspaceState;
		const previousCurrentWorktreeItemId =
			this.getCurrentWorktreeItem()?.id;
		this.omniHostedWorkspaceState = state;
		// ProjectSwitcher does not render hosted focus. If it starts doing so,
		// stop ignoring `focused` here.
		if (equalHostedWorkspaceStates(previousState, state, ['focused'])) {
			return;
		}
		if (equalHostedWorkspaceStates(
			previousState,
			state,
			['focused', 'hasUnsavedEdits']
		)) {
			// Edits and saves must not query Git or move the selection.
			this.renderProjects(this.projects);
			return;
		}
		const preserveSidebarScroll =
			this.shouldPreserveSidebarScrollAfterUnload(
				state,
				previousCurrentWorktreeItemId
			);
		if (preserveSidebarScroll) {
			this.pendingSidebarUnloadRevealInstanceId = state.activeInstanceId;
		}
		void this.updateGitWorktreeTargets(state);
		if (!this.tree) {
			return;
		}

		this.renderProjects(this.projects);
		this.updateItemContext();
		void this.updateCurrentWorktreeSelection({
			reveal: this.shouldRevealCurrentWorktree(
				previousCurrentWorktreeItemId
			) && !preserveSidebarScroll,
		}).catch(error => {
			this.notificationService.error(String(error));
		});
		void this.syncOmniActiveWorktree(this.projects).catch(error => {
			this.notificationService.error(String(error));
		});
		this.recordActiveWorktree(this.projects);
	}

	private async updateGitWorktreeTargets(
		state: IHucodeHostedWorkspaceState
	): Promise<void> {
		const generation = ++this.gitMonitorGeneration;
		const retainedWorkbenches = state.retainedWorkbenches ?? [];
		if (retainedWorkbenches.length > PROJECT_MANAGER_GIT_TARGET_LIMIT) {
			this.logService.warn(
				`[ProjectSwitcher] Monitoring the first ` +
				`${PROJECT_MANAGER_GIT_TARGET_LIMIT} of ` +
				`${retainedWorkbenches.length} arbitrary workbenches for Git ` +
				`metadata.`
			);
		}
		try {
			const observations = await this.projectManagerService
				.setGitWorktreeTargets(
					this.gitMonitorConsumerId,
					retainedWorkbenches
						.slice(0, PROJECT_MANAGER_GIT_TARGET_LIMIT)
						.map(record => getProjectFolderPath(URI.revive(record.folderUri)))
				);
			if (generation !== this.gitMonitorGeneration) {
				return;
			}
			this.gitWorktreeObservations = observations;
			this.renderProjects(this.projects);
		} catch (error) {
			if (generation === this.gitMonitorGeneration) {
				this.logService.warn(
					`[ProjectSwitcher] Failed to refresh decorative Git ` +
					`metadata: ${error}`
				);
			}
		}
	}

	private getHostedWorkbenchInstance(
		worktreePath: string
	): IHucodeHostedWorkbenchInstance | undefined {
		if (!this.environmentService.isOmniWindow) {
			return undefined;
		}

		return new PathIndex(
			this.omniHostedWorkspaceState.instances,
			instance => instance.worktreePath,
			isFolderPathCaseSensitive(this.environmentService)
		).get(worktreePath);
	}

	private async unloadFromSidebar(
		item: ProjectSwitcherWorktreeItem | ProjectSwitcherWorkbenchItem
	): Promise<void> {
		const hostedWorkbench = this.getHostedWorkbenchInstance(
			item.worktreePath
		);
		const hostedWorkbenchInstanceId = hostedWorkbench?.instanceId;
		const currentItem = this.getCurrentWorktreeItem();
		let pendingUnload: PendingSidebarUnload | undefined;
		if (
			hostedWorkbenchInstanceId !== undefined &&
			hostedWorkbenchInstanceId ===
			this.omniHostedWorkspaceState.activeInstanceId &&
			currentItem?.id === item.id
		) {
			pendingUnload = {
				itemId: item.id,
				instanceId: hostedWorkbenchInstanceId,
				observedRemoval: false,
			};
			this.pendingSidebarUnload = pendingUnload;
		}

		try {
			await this.commandService.executeCommand(
				isRetainedWorkbenchItem(item)
					? UNLOAD_WORKBENCH_COMMAND_ID
					: UNLOAD_WORKTREE_COMMAND_ID,
				toHandleArg(item)
			);
		} finally {
			if (pendingUnload && this.pendingSidebarUnload === pendingUnload) {
				this.pendingSidebarUnload = undefined;
			}
		}
	}

	private shouldPreserveSidebarScrollAfterUnload(
		state: IHucodeHostedWorkspaceState,
		previousCurrentWorktreeItemId: string | undefined
	): boolean {
		const pendingUnload = this.pendingSidebarUnload;
		if (!pendingUnload) {
			return false;
		}
		if (
			!pendingUnload.observedRemoval &&
			previousCurrentWorktreeItemId !== pendingUnload.itemId
		) {
			this.pendingSidebarUnload = undefined;
			return false;
		}

		const pendingInstanceStillExists = state.instances.some(instance =>
			instance.instanceId === pendingUnload.instanceId
		);
		if (pendingInstanceStillExists) {
			if (
				state.activeInstanceId !== undefined &&
				state.activeInstanceId !== pendingUnload.instanceId
			) {
				this.pendingSidebarUnload = undefined;
			}
			return false;
		}

		pendingUnload.observedRemoval = true;
		if (!state.activeInstanceId) {
			return false;
		}

		this.pendingSidebarUnload = undefined;
		return true;
	}

	private consumeSidebarUnloadRevealSuppression(): boolean {
		const instanceId = this.pendingSidebarUnloadRevealInstanceId;
		this.pendingSidebarUnloadRevealInstanceId = undefined;
		return instanceId !== undefined &&
			instanceId === this.omniHostedWorkspaceState.activeInstanceId;
	}

	private getActiveWorktreePath(): string | undefined {
		if (this.environmentService.isOmniWindow) {
			const activeInstanceId = this.omniHostedWorkspaceState.activeInstanceId;
			if (!activeInstanceId) {
				return undefined;
			}

			return this.omniHostedWorkspaceState.instances.find(instance =>
				instance.instanceId === activeInstanceId
			)?.worktreePath;
		}

		if (this.workspaceContextService.getWorkbenchState() !== WorkbenchState.FOLDER) {
			return undefined;
		}

		const folderUri = this.workspaceContextService.getWorkspace().folders[0]?.uri;
		return folderUri?.scheme === 'file' ? folderUri.fsPath : undefined;
	}

	private toggleProjectCollapsed(item: ProjectSwitcherProjectItem): void {
		if (!this.tree) {
			return;
		}

		toggleProjectTreeItemCollapsed(
			this.tree,
			item,
			collapsed => this.handleProjectCollapseChange(item, collapsed)
		);
	}

	private toggleOmniSectionCollapsed(
		item: Extract<ProjectSwitcherItem, { kind: 'section' }>
	): void {
		if (!this.tree) {
			return;
		}
		if (this.tree.isCollapsed(item)) {
			this.tree.expand(item);
		} else {
			this.tree.collapse(item);
		}
	}

	private onContextMenu(
		event: ITreeContextMenuEvent<ProjectSwitcherItem | null>
	): void {
		const item = event.element;
		if (!item || isSeparatorItem(item) || !this.tree) {
			return;
		}

		event.browserEvent.preventDefault();
		event.browserEvent.stopPropagation();

		this.tree.setFocus([item]);
		this.tree.setSelection([item]);
		this.viewItemContext?.set(item.contextValue);

		const actions = this.getContextActions(item);
		if (!actions.length) {
			return;
		}

		this.contextMenuService.showContextMenu({
			getAnchor: () => event.anchor,
			getActions: () => actions,
			forceNative: this.environmentService.isOmniWindow,
			onHide: (wasCancelled?: boolean) => {
				if (wasCancelled) {
					this.tree?.domFocus();
				}
			},
		});
	}

	private createReloadAction(instanceId: string, label: string): IAction {
		return toAction({
			id: 'hucode.projectSwitcher.reloadHostedWorkbench',
			label,
			run: async () => {
				try {
					await this.shellService.reloadWorkspace(instanceId);
				} catch (error) {
					this.notificationService.error(getErrorMessage(error));
				}
			},
		});
	}

	private getContextActions(item: ProjectSwitcherItem): IAction[] {
		if (isRetainedWorkbenchItem(item)) {
			const handle = toHandleArg(item);
			const canSuspend = canSuspendHostedWorkbench(
				item.hostedWorkbenchState
			);
			const shouldUnload = shouldUnloadHostedWorkbench(
				item.hostedWorkbenchState
			);
			return [
				...(!item.isSessionOnly ? [toAction({
					id: RENAME_WORKBENCH_COMMAND_ID,
					label: localize('renameWorkbench', 'Rename Workbench'),
					run: () => this.commandService.executeCommand(
						RENAME_WORKBENCH_COMMAND_ID,
						handle
					),
				})] : []),
				...(!item.isSessionOnly && item.hasCustomLabel
					? [toAction({
						id: RESET_WORKBENCH_LABEL_COMMAND_ID,
						label: localize(
							'resetWorkbenchLabel',
							'Reset Workbench Name'
						),
						run: () => this.commandService.executeCommand(
							RESET_WORKBENCH_LABEL_COMMAND_ID,
							handle
						),
					})]
					: []),
				new Separator(),
				toAction({
					id: OPEN_WORKBENCH_COMMAND_ID,
					label: localize(
						'openOrActivateRetainedWorkbench',
						'Open or Activate Workbench'
					),
					run: () => this.commandService.executeCommand(
						OPEN_WORKBENCH_COMMAND_ID,
						handle
					),
				}),
				toAction({
					id: OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
					label: localize(
						'openRetainedWorkbenchNewWindow',
						'Open in New Window'
					),
					run: () => openSelectionInStandaloneWindow(
						{ worktreePath: item.worktreePath },
						this.hostService,
						this.shellService,
						this.projectManagerService,
						this.notificationService,
						this.pathsEqual,
						localize(
							'openRetainedWorkbenchSelectionMissing',
							'Select a workbench first.'
						),
						{
							id: item.retainedWorkbenchId,
						}
					),
				}),
				...(canSuspend && item.hostedWorkbenchInstanceId
					? [this.createReloadAction(
						item.hostedWorkbenchInstanceId,
						localize('reloadRetainedWorkbench', 'Reload Workbench')
					)]
					: []),
				...(canSuspend ? [toAction({
					id: SUSPEND_WORKBENCH_COMMAND_ID,
					label: localize(
						'suspendRetainedWorkbench',
						'Suspend Workbench'
					),
					run: () => this.commandService.executeCommand(
						SUSPEND_WORKBENCH_COMMAND_ID,
						handle
					),
				})] : []),
				...(shouldUnload ? [toAction({
					id: UNLOAD_WORKBENCH_COMMAND_ID,
					label: localize(
						'unloadRetainedWorkbench',
						'Unload Workbench'
					),
					run: () => this.unloadFromSidebar(item),
				})] : []),
				new Separator(),
				toAction({
					id: DISMISS_WORKBENCH_COMMAND_ID,
					label: localize(
						'dismissRetainedWorkbench',
						'Dismiss Workbench'
					),
					run: () => this.commandService.executeCommand(
						DISMISS_WORKBENCH_COMMAND_ID,
						handle
					),
				}),
			];
		}

		if (isProjectItem(item)) {
			const projectHandle = toHandleArg(item);
			return [
				toAction({
					id: RENAME_PROJECT_COMMAND_ID,
					label: localize('renameProject', 'Rename Project'),
					run: () => this.commandService.executeCommand(
						RENAME_PROJECT_COMMAND_ID,
						projectHandle
					),
				}),
				...(item.hasCustomLabel
					? [toAction({
						id: RESET_PROJECT_LABEL_COMMAND_ID,
						label: localize(
							'resetProjectLabel',
							'Reset Project Name'
						),
						run: () => this.commandService.executeCommand(
							RESET_PROJECT_LABEL_COMMAND_ID,
							projectHandle
						),
					})]
					: []),
				toAction({
					id: item.pinned ? UNPIN_PROJECT_COMMAND_ID : PIN_PROJECT_COMMAND_ID,
					label: item.pinned
						? localize('unpinProject', 'Unpin Project')
						: localize('pinProject', 'Pin Project'),
					run: () => this.commandService.executeCommand(
						item.pinned ? UNPIN_PROJECT_COMMAND_ID : PIN_PROJECT_COMMAND_ID,
						projectHandle
					),
				}),
				new Separator(),
				toAction({
					id: CREATE_WORKTREE_COMMAND_ID,
					label: localize('createWorktree', 'Create Worktree'),
					run: () => this.commandService.executeCommand(
						CREATE_WORKTREE_COMMAND_ID,
						projectHandle
					),
				}),
				toAction({
					id: REFRESH_PROJECTS_COMMAND_ID,
					label: localize('refreshProject', 'Refresh Project'),
					run: () => this.commandService.executeCommand(
						REFRESH_PROJECTS_COMMAND_ID,
						projectHandle
					),
				}),
				new Separator(),
				toAction({
					id: REMOVE_PROJECT_COMMAND_ID,
					label: localize('removeProject', 'Remove Project'),
					run: () => this.commandService.executeCommand(
						REMOVE_PROJECT_COMMAND_ID,
						projectHandle
					),
				}),
			];
		}

		if (isWorktreeItem(item)) {
			const worktreeHandle = toHandleArg(item);
			const hostedWorkbench =
				this.getHostedWorkbenchInstance(item.worktreePath);
			const hostedWorkbenchInstanceId = hostedWorkbench?.instanceId;
			if (item.missingGitWorktree) {
				return hostedWorkbenchInstanceId
					? [toAction({
						id: UNLOAD_WORKTREE_COMMAND_ID,
						label: localize('unloadWorkbench', 'Unload'),
						run: () => this.unloadFromSidebar(item),
					})]
					: [];
			}

			const actions: IAction[] = [
				toAction({
					id: RENAME_WORKTREE_COMMAND_ID,
					label: localize('renameWorktree', 'Rename Worktree'),
					run: () => this.commandService.executeCommand(
						RENAME_WORKTREE_COMMAND_ID,
						worktreeHandle
					),
				}),
				...(item.hasCustomLabel
					? [toAction({
						id: RESET_WORKTREE_LABEL_COMMAND_ID,
						label: localize(
							'resetWorktreeLabel',
							'Reset Worktree Name'
						),
						run: () => this.commandService.executeCommand(
							RESET_WORKTREE_LABEL_COMMAND_ID,
							worktreeHandle
						),
					})]
					: []),
				toAction({
					id: item.pinned
						? UNPIN_WORKTREE_COMMAND_ID
						: PIN_WORKTREE_COMMAND_ID,
					label: item.pinned
						? localize('unpinWorktree', 'Unpin Worktree')
						: localize('pinWorktree', 'Pin Worktree'),
					run: () => this.commandService.executeCommand(
						item.pinned
							? UNPIN_WORKTREE_COMMAND_ID
							: PIN_WORKTREE_COMMAND_ID,
						worktreeHandle
					),
				}),
				toAction({
					id: REFRESH_PROJECTS_COMMAND_ID,
					label: localize('refreshProject', 'Refresh Project'),
					run: () => this.commandService.executeCommand(
						REFRESH_PROJECTS_COMMAND_ID,
						worktreeHandle
					),
				}),
				new Separator(),
				toAction({
					id: OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
					label: hostedWorkbenchInstanceId
						? localize(
							'reopenWorktreeInNewWindow',
							'Re-open in New Window'
						)
						: localize(
							'openWorktreeInNewWindow',
							'Open in New Window'
						),
					run: () => openSelectionInStandaloneWindow(
						getItemSelectionTarget(item),
						this.hostService,
						this.shellService,
						this.projectManagerService,
						this.notificationService,
						this.pathsEqual,
						localize(
							'openWorktreeSelectionMissing',
							'Select a worktree first.'
						)
					),
				}),
			];
			if (hostedWorkbenchInstanceId) {
				if (canSuspendHostedWorkbench(hostedWorkbench.state)) {
					actions.push(this.createReloadAction(
						hostedWorkbenchInstanceId,
						localize('reloadWorktree', 'Reload')
					));
					actions.push(toAction({
						id: SUSPEND_WORKTREE_COMMAND_ID,
						label: localize(
							'suspendWorktree',
							'Suspend Worktree'
						),
						run: () => this.commandService.executeCommand(
							SUSPEND_WORKTREE_COMMAND_ID,
							worktreeHandle
						),
					}));
				}
				actions.push(toAction({
					id: UNLOAD_WORKTREE_COMMAND_ID,
					label: localize('unloadWorkbench', 'Unload'),
					run: () => this.unloadFromSidebar(item),
				}));
			}
			if (!item.isMain) {
				actions.push(new Separator());
				actions.push(toAction({
					id: REMOVE_WORKTREE_COMMAND_ID,
					label: localize('removeWorktree', 'Remove Worktree'),
					run: () => this.commandService.executeCommand(
						REMOVE_WORKTREE_COMMAND_ID,
						worktreeHandle
					),
				}));
			}
			return actions;
		}

		return [];
	}

	private async syncCurrentWorkspace(
		projects: readonly ProjectRecord[]
	): Promise<void> {
		if (this.workspaceContextService.getWorkbenchState() !== WorkbenchState.FOLDER) {
			return;
		}

		const folderUri = this.workspaceContextService.getWorkspace().folders[0]?.uri;
		if (!folderUri || folderUri.scheme !== 'file') {
			return;
		}

		for (const project of projects) {
			const worktree = project.worktrees.find(entry =>
				this.pathsEqual(entry.path, folderUri.fsPath)
			);
			if (
				worktree &&
				(project.lastActiveWorktreePath === undefined ||
					!this.pathsEqual(project.lastActiveWorktreePath, worktree.path))
			) {
				await this.projectManagerService.setLastActiveWorktree(
					project.id,
					worktree.path
				);
			}
		}
	}

	private async syncOmniActiveWorktree(
		projects: readonly ProjectRecord[]
	): Promise<void> {
		if (!this.environmentService.isOmniWindow) {
			return;
		}

		const activeWorktreePath = this.getActiveWorktreePath();
		if (!activeWorktreePath) {
			return;
		}

		for (const project of projects) {
			const worktree = project.worktrees.find(entry =>
				this.pathsEqual(entry.path, activeWorktreePath)
			);
			if (
				worktree &&
				(project.lastActiveWorktreePath === undefined ||
					!this.pathsEqual(project.lastActiveWorktreePath, worktree.path))
			) {
				await this.projectManagerService.setLastActiveWorktree(
					project.id,
					worktree.path
				);
				return;
			}
		}
	}

	private async updateCurrentWorktreeSelection(
		options: { readonly reveal: boolean }
	): Promise<void> {
		if (this.isPrimaryPointerInteraction) {
			this.pendingCurrentWorktreeSelection = true;
			return;
		}

		const suppressReveal = this.consumeSidebarUnloadRevealSuppression();
		await this.updateCurrentWorktreeSelectionNow({
			reveal: options.reveal && !suppressReveal,
		});
	}

	private async updateCurrentWorktreeSelectionNow(
		options: { readonly reveal: boolean }
	): Promise<void> {
		const tree = this.tree;
		if (!tree) {
			return;
		}

		// A refresh that leaves the active workbench unchanged must not take
		// the row that keyboard navigation has reached.
		const keepFocus = () => !options.reveal &&
			this.treeContainer !== undefined &&
			dom.isAncestorOfActiveElement(this.treeContainer) &&
			tree.getFocus().length > 0;

		// Shell state changes can rebuild the tree while a previous selection
		// update is still in flight, replacing every item instance. Only apply
		// selection when this update still owns the rendered items, and only
		// with instances the tree currently knows.
		const renderedItems = this.itemsById;
		const currentWorktree = this.getCurrentWorktreeItem();
		if (!currentWorktree) {
			tree.setSelection([]);
			if (!keepFocus()) {
				tree.setFocus([]);
			}
			return;
		}

		const isHiddenByCollapsedOmniSection =
			this.environmentService.isOmniWindow &&
			isItemInCollapsedOmniSection(
				currentWorktree,
				this.collapsedOmniSections
			);

		let isHiddenByCollapsedProject = false;
		if (isWorktreeItem(currentWorktree)) {
			const projectItem = this.itemsById.get(
				encodeProjectHandle(
					currentWorktree.projectId,
					currentWorktree.section
				)
			);
			if (isProjectItem(projectItem) && tree.hasElement(projectItem)) {
				if (this.environmentService.isOmniWindow) {
					isHiddenByCollapsedProject = tree.isCollapsed(projectItem);
				} else {
					tree.expand(projectItem);
					this.setProjectCollapsed(projectItem, false);
				}
			}
		}

		if (!tree.hasElement(currentWorktree)) {
			return;
		}

		if (
			options.reveal &&
			!isHiddenByCollapsedOmniSection &&
			!isHiddenByCollapsedProject
		) {
			await tree.reveal(currentWorktree);
		}
		if (
			this.itemsById !== renderedItems ||
			!tree.hasElement(currentWorktree)
		) {
			return;
		}

		tree.setSelection([currentWorktree]);
		if (keepFocus()) {
			return;
		}
		tree.setFocus([currentWorktree]);
		this.viewItemContext?.set(currentWorktree.contextValue);
	}

	private shouldRevealCurrentWorktree(
		previousCurrentWorktreeItemId?: string
	): boolean {
		const currentWorktreeItemId = this.getCurrentWorktreeItem()?.id;
		const comparisonItemId = this.didSynchronizeCurrentWorktreeItem
			? this.lastSynchronizedCurrentWorktreeItemId
			: previousCurrentWorktreeItemId;
		this.didSynchronizeCurrentWorktreeItem = true;
		this.lastSynchronizedCurrentWorktreeItemId = currentWorktreeItemId;
		return currentWorktreeItemId !== undefined &&
			currentWorktreeItemId !== comparisonItemId;
	}

	private getCurrentWorktreeItem():
		| ProjectSwitcherWorktreeItem
		| ProjectSwitcherWorkbenchItem
		| undefined {
		const activeWorktreePath = this.getActiveWorktreePath();
		if (!activeWorktreePath) {
			return undefined;
		}

		for (const item of this.itemsById.values()) {
			if (
				(isWorktreeItem(item) || isRetainedWorkbenchItem(item)) &&
				this.pathsEqual(item.worktreePath, activeWorktreePath)
			) {
				return item;
			}
		}

		return undefined;
	}

	private recordActiveWorktree(projects: readonly ProjectRecord[]): void {
		if (this.isNavigatingWorktreeHistory) {
			return;
		}

		const activeTarget = this.getActiveSelectionTarget();
		if (!activeTarget) {
			this.updateNavigationContexts();
			return;
		}

		if (!this.hasSeededNavigationHistory) {
			this.seedNavigationHistory(projects, activeTarget);
			return;
		}
		this.worktreeNavigationHistory = this.worktreeNavigationHistory.map(
			target => canonicalizeProjectSwitcherTarget(
				target,
				projects,
				this.pathsEqual
			)
		);

		const currentTarget =
			this.worktreeNavigationHistory[this.worktreeNavigationIndex];
		if (this.targetsEqual(currentTarget, activeTarget)) {
			this.updateNavigationContexts();
			return;
		}

		this.worktreeNavigationHistory = [
			...this.worktreeNavigationHistory.slice(
				0,
				this.worktreeNavigationIndex + 1
			),
			activeTarget,
		].slice(-PROJECT_SWITCHER_HISTORY_LIMIT);
		this.worktreeNavigationIndex =
			this.worktreeNavigationHistory.length - 1;
		this.updateNavigationContexts();
	}

	private seedNavigationHistory(
		projects: readonly ProjectRecord[],
		activeTarget: IProjectSwitcherSelectionTarget
	): void {
		this.hasSeededNavigationHistory = true;
		const visitedTargets = projects
			.flatMap(project => project.worktrees
				.filter(worktree => worktree.lastVisitedAt !== undefined)
				.map(worktree => ({
					projectId: project.id,
					worktreePath: worktree.path,
					lastVisitedAt: worktree.lastVisitedAt ?? 0,
				}))
			)
			.filter(target => !this.targetsEqual(target, activeTarget));
		const retainedTargets = (this.omniHostedWorkspaceState
			.retainedWorkbenches ?? [])
			.filter(record => record.lastActiveAt !== undefined)
			.map(record => ({
				worktreePath: getProjectFolderPath(URI.revive(record.folderUri)),
				lastVisitedAt: record.lastActiveAt ?? 0,
			}))
			.map(target => ({
				...canonicalizeProjectSwitcherTarget(
					target,
					projects,
					this.pathsEqual
				),
				lastVisitedAt: target.lastVisitedAt,
			}))
			.filter(target => !this.targetsEqual(target, activeTarget));

		this.worktreeNavigationHistory = [
			...sortProjectSwitcherNavigationHistory([
				...visitedTargets,
				...retainedTargets,
			], (a, b) => this.targetsEqual(a, b)),
			activeTarget,
		].slice(-PROJECT_SWITCHER_HISTORY_LIMIT);
		this.worktreeNavigationIndex =
			this.worktreeNavigationHistory.length - 1;
		this.updateNavigationContexts();
	}

	private targetsEqual(
		a: IProjectSwitcherSelectionTarget | undefined,
		b: IProjectSwitcherSelectionTarget | undefined
	): boolean {
		return selectionTargetsEqual(a, b, this.pathsEqual);
	}

	private getActiveSelectionTarget(): IProjectSwitcherSelectionTarget | undefined {
		const activeWorktreePath = this.getActiveWorktreePath();
		if (!activeWorktreePath) {
			return undefined;
		}

		for (const item of this.itemsById.values()) {
			if (
				isWorktreeItem(item) &&
				this.pathsEqual(item.worktreePath, activeWorktreePath)
			) {
				return {
					projectId: item.projectId,
					worktreePath: activeWorktreePath,
				};
			}
			if (isRetainedWorkbenchItem(item) &&
				this.pathsEqual(item.worktreePath, activeWorktreePath)
			) {
				return { worktreePath: activeWorktreePath };
			}
		}

		return undefined;
	}

	private updateNavigationContexts(): void {
		const canGoBack = this.worktreeNavigationIndex > 0;
		const canGoForward =
			this.worktreeNavigationIndex >= 0 &&
			this.worktreeNavigationIndex <
			this.worktreeNavigationHistory.length - 1;

		this.canGoBackContext.set(canGoBack);
		this.canGoForwardContext.set(canGoForward);
		if (this.environmentService.isOmniWindow) {
			void this.shellService.setProjectSwitcherNavigationState(
				canGoBack,
				canGoForward
			);
		}
	}

	saveState(): void {
		this.captureTreeExpansionState();
		const state: IProjectSwitcherViewState = {
			version: PROJECT_SWITCHER_VIEW_STATE_VERSION,
			collapsedProjectIds: [...this.collapsedProjectIds].sort(),
			collapsedOmniSections: [...this.collapsedOmniSections].sort(),
			omniSectionOrder: [...this.omniSectionOrder],
		};
		this.storageService.store(
			PROJECT_SWITCHER_VIEW_STATE_STORAGE_KEY,
			JSON.stringify(state),
			this.viewStateStorageScope,
			StorageTarget.MACHINE
		);
	}

	private loadViewState(): void {
		let rawState = this.storageService.get(
			PROJECT_SWITCHER_VIEW_STATE_STORAGE_KEY,
			this.viewStateStorageScope
		);
		let migratedScope = false;
		if (!rawState && this.environmentService.isOmniWindow) {
			rawState = this.storageService.get(
				PROJECT_SWITCHER_VIEW_STATE_STORAGE_KEY,
				StorageScope.PROFILE
			);
			migratedScope = !!rawState;
		}
		const parsed = parseProjectSwitcherViewState(rawState);
		if (!parsed) {
			this.collapsedProjectIds.clear();
			this.collapsedOmniSections.clear();
			this.omniSectionOrder = [
				...DEFAULT_PROJECT_SWITCHER_OMNI_SECTION_ORDER,
			];
			return;
		}
		this.collapsedProjectIds = new Set(parsed.state.collapsedProjectIds);
		this.collapsedOmniSections = new Set(
			parsed.state.collapsedOmniSections
		);
		this.omniSectionOrder = [...parsed.state.omniSectionOrder];
		if (migratedScope || parsed.migrated) {
			this.saveState();
		}
	}

	private captureTreeExpansionState(): void {
		if (!this.tree) {
			return;
		}

		for (const item of this.itemsById.values()) {
			if (isOmniSectionItem(item)) {
				continue;
			}
			if (!isProjectItem(item)) {
				continue;
			}

			this.setProjectCollapsed(item, this.tree.isCollapsed(item));
		}
	}

	/** Persists user-authored collapse changes while ignoring tree synchronization. */
	private handleProjectCollapseChange(
		item: ProjectSwitcherProjectItem,
		collapsed: boolean
	): void {
		if (this.isSynchronizingTree) {
			return;
		}

		if (this.setProjectCollapsed(item, collapsed)) {
			this.saveState();
		}
	}

	/** Updates the persisted project collapse set and reports whether it changed. */
	private setProjectCollapsed(
		item: ProjectSwitcherProjectItem,
		collapsed: boolean
	): boolean {
		const wasCollapsed = this.collapsedProjectIds.has(item.id) ||
			this.collapsedProjectIds.has(item.projectId);
		if (collapsed) {
			this.collapsedProjectIds.delete(item.projectId);
			this.collapsedProjectIds.add(item.id);
			return !wasCollapsed;
		}

		this.collapsedProjectIds.delete(item.id);
		this.collapsedProjectIds.delete(item.projectId);
		return wasCollapsed;
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: ADD_PROJECT_COMMAND_ID,
			title: localize2('addProject', 'Add Project'),
			icon: Codicon.add,
			menu: {
				id: Menus.SidebarTitle,
				group: 'navigation',
				when: IsOmniWindowContext.toNegated(),
			},
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const notificationService = accessor.get(INotificationService);
		const result = await pickProjectSwitcherFolder('project', accessor.get(IFileDialogService), accessor.get(IProjectManagerService), accessor.get(IHucodeShellControllerService), accessor.get(IWorkbenchEnvironmentService).isOmniShellWindow);
		if (result.kind === 'failed') { notificationService.error(String(result.error)); }
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RENAME_WORKBENCH_COMMAND_ID,
			title: localize2('renameRetainedWorkbench', 'Rename Workbench'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const workbenchId = parseWorkbenchHandle(handle.$treeItemHandle);
		if (!workbenchId) {
			return;
		}
		const shellService = accessor.get(IHucodeShellControllerService);
		const quickInputService = accessor.get(IQuickInputService);
		const notificationService = accessor.get(INotificationService);
		try {
			const record = (await shellService.getState())
				.retainedWorkbenches?.find(candidate =>
					candidate.id === workbenchId
				);
			if (!record || record.sessionOnly) {
				return;
			}

			const label = await runRetainedWorkbenchQuickInput(
				quickInputService,
				shellService,
				() => quickInputService.input({
					prompt: localize(
						'renameWorkbenchPrompt',
						'Workbench label'
					),
					value: record.label ?? basename(
						getProjectFolderPath(URI.revive(record.folderUri))
					),
					validateInput: async value => value.trim()
						? undefined
						: localize(
							'renameWorkbenchValidate',
							'Workbench label is required.'
						),
				})
			);
			if (!label) {
				return;
			}

			await shellService.setRetainedWorkbenchLabel(
				workbenchId,
				label
			);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RESET_WORKBENCH_LABEL_COMMAND_ID,
			title: localize2(
				'resetRetainedWorkbenchLabel',
				'Reset Workbench Name'
			),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const id = parseWorkbenchHandle(handle.$treeItemHandle);
		if (!id) {
			return;
		}
		const shellService = accessor.get(IHucodeShellControllerService);
		const record = (await shellService.getState()).retainedWorkbenches?.find(
			candidate => candidate.id === id
		);
		if (!record?.sessionOnly) {
			await shellService.setRetainedWorkbenchLabel(id, undefined);
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: ADD_WORKBENCH_COMMAND_ID,
			title: localize2('addWorkbench', 'Add Workbench'),
			icon: Codicon.add,
			precondition: IsOmniWindowContext,
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor): Promise<void> {
		const fileDialogService = accessor.get(IFileDialogService);
		const shellService = accessor.get(IHucodeShellControllerService);
		const projectManagerService = accessor.get(IProjectManagerService);
		const notificationService = accessor.get(INotificationService);
		const pathsEqual = createFolderPathComparer(
			accessor.get(IWorkbenchEnvironmentService)
		);
		let folderName: string | undefined;
		try {
			const result = await pickProjectSwitcherFolder('workbench', fileDialogService, projectManagerService, shellService, true);
			if (result.kind === 'failed') { throw result.error; }
			if (result.kind === 'cancelled') { return; }
			const uri = result.folder;
			folderName = basename(getProjectFolderPath(uri));
			const target = canonicalizeProjectSwitcherTarget(
				{ worktreePath: getProjectFolderPath(uri) },
				await projectManagerService.getProjects(),
				pathsEqual
			);
			await setLastActiveWorktreeBestEffort(
				projectManagerService,
				target.projectId,
				target.worktreePath
			);
			if (await shellService.focusHostedWorkspaceByPath(
				target.worktreePath,
				target.projectId
			) || await focusNormalWindowByPathBestEffort(shellService, target.worktreePath)
			) {
				return;
			}
			if (target.projectId) {
				await shellService.openWorkspace(
					target.worktreePath,
					target.projectId
				);
			} else {
				await shellService.retainAndOpenWorkbench(uri.toJSON());
			}
			await focusWorkspaceBestEffort(shellService);
		} catch (error) {
			if (folderName) {
				notifyOpenFailed(notificationService, folderName, error);
			} else {
				notificationService.error(getErrorMessage(error));
			}
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: OPEN_WORKBENCH_COMMAND_ID,
			title: localize2('openRetainedWorkbench', 'Open Workbench'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const workbenchId = parseWorkbenchHandle(handle.$treeItemHandle);
		if (!workbenchId) {
			return;
		}
		const shellService = accessor.get(IHucodeShellControllerService);
		const projectManagerService = accessor.get(IProjectManagerService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const hostService = accessor.get(IHostService);
		const notificationService = accessor.get(INotificationService);
		try {
			const state = await shellService.getState();
			const record = state.retainedWorkbenches?.find(candidate =>
				candidate.id === workbenchId
			);
			if (record) {
				await openProjectSwitcherTarget(
					{ worktreePath: getProjectFolderPath(URI.revive(record.folderUri)) },
					projectManagerService,
					environmentService,
					shellService,
					hostService
				);
			}
		} catch (error) {
			notificationService.error(getErrorMessage(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SUSPEND_WORKBENCH_COMMAND_ID,
			title: localize2(
				'suspendRetainedWorkbench',
				'Suspend Workbench'
			),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const workbenchId = parseWorkbenchHandle(handle.$treeItemHandle);
		if (!workbenchId) {
			return;
		}
		const shellService = accessor.get(IHucodeShellControllerService);
		const notificationService = accessor.get(INotificationService);
		const pathsEqual = createFolderPathComparer(
			accessor.get(IWorkbenchEnvironmentService)
		);
		try {
			const state = await shellService.getState();
			const record = state.retainedWorkbenches?.find(candidate =>
				candidate.id === workbenchId
			);
			if (!record) {
				return;
			}
			const worktreePath = getProjectFolderPath(URI.revive(record.folderUri));
			const instance = state.instances.find(candidate =>
				pathsEqual(candidate.worktreePath, worktreePath)
			);
			if (instance && canSuspendHostedWorkbench(instance.state)) {
				await shellService.suspendWorkspace(instance.instanceId);
			}
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: UNLOAD_WORKBENCH_COMMAND_ID,
			title: localize2('unloadRetainedWorkbench', 'Unload Workbench'),
		});
	}

	run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<unknown> {
		const id = parseWorkbenchHandle(handle.$treeItemHandle);
		return id
			? accessor.get(IHucodeShellControllerService)
				.unloadRetainedWorkbench(id)
			: Promise.resolve();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: DISMISS_WORKBENCH_COMMAND_ID,
			title: localize2('dismissRetainedWorkbench', 'Dismiss Workbench'),
		});
	}

	run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<unknown> {
		const id = parseWorkbenchHandle(handle.$treeItemHandle);
		return id
			? accessor.get(IHucodeShellControllerService)
				.dismissRetainedWorkbench(id)
			: Promise.resolve();
	}
});

export function getSelectedProjectSwitcherTarget():
	| IProjectSwitcherSelectionTarget
	| undefined {
	return currentProjectSwitcherWidget?.getSelectionTarget();
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: GO_BACK_WORKTREE_COMMAND_ID,
			title: localize2('goBackWorktree', 'Go Back Workbench'),
			icon: Codicon.arrowLeft,
			precondition: ProjectSwitcherCanGoBackContext,
			menu: {
				id: Menus.SidebarTitleNavigation,
				group: 'navigation',
				order: 1,
			},
			f1: true,
		});
	}

	async run(): Promise<void> {
		await currentProjectSwitcherWidget?.goBack();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: GO_FORWARD_WORKTREE_COMMAND_ID,
			title: localize2('goForwardWorktree', 'Go Forward Workbench'),
			icon: Codicon.arrowRight,
			precondition: ProjectSwitcherCanGoForwardContext,
			menu: {
				id: Menus.SidebarTitleNavigation,
				group: 'navigation',
				order: 2,
			},
			f1: true,
		});
	}

	async run(): Promise<void> {
		await currentProjectSwitcherWidget?.goForward();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: REFRESH_PROJECTS_COMMAND_ID,
			title: localize2('refreshProjects', 'Refresh Projects'),
			icon: Codicon.refresh,
			menu: {
				id: Menus.SidebarTitle,
				group: 'navigation',
				order: 10,
			},
			f1: true,
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle?: TreeViewItemHandleArg | TreeViewPaneHandleArg
	): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const notificationService = accessor.get(INotificationService);

		try {
			const handleId = getTreeItemHandle(handle);
			const projectId = parseProjectHandle(handleId) ??
				parseWorktreeHandle(handleId)?.projectId;
			await projectManagerService.refresh(projectId);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: COLLAPSE_ALL_PROJECTS_COMMAND_ID,
			title: localize2('collapseAllProjects', 'Collapse All'),
			icon: Codicon.collapseAll,
			menu: {
				id: Menus.SidebarTitle,
				group: 'navigation',
				order: 20,
			},
			f1: true,
		});
	}

	async run(): Promise<void> {
		currentProjectSwitcherWidget?.collapseAll();
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: OPEN_PROJECT_COMMAND_ID,
			title: localize2('openProject', 'Open Project'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		projectId: string | TreeViewItemHandleArg
	): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		const shellService = accessor.get(IHucodeShellControllerService);
		const hostService = accessor.get(IHostService);
		const notificationService = accessor.get(INotificationService);

		try {
			const resolvedProjectId = typeof projectId === 'string'
				? projectId
				: parseProjectHandle(projectId.$treeItemHandle);
			if (!resolvedProjectId) {
				return;
			}

			const projects = await projectManagerService.getProjects();
			const project = projects.find(entry => entry.id === resolvedProjectId);
			if (!project) {
				return;
			}

			const worktree = project.worktrees.find(entry =>
				project.lastActiveWorktreePath !== undefined &&
				pathsEqual(entry.path, project.lastActiveWorktreePath)
			) ?? project.worktrees.find(entry => entry.isMain) ?? project.worktrees[0];
			if (!worktree) {
				return;
			}

			await openProjectSwitcherTarget(
				{ projectId: project.id, worktreePath: worktree.path },
				projectManagerService,
				environmentService,
				shellService,
				hostService
			);
		} catch (error) {
			notificationService.error(getErrorMessage(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: OPEN_WORKTREE_COMMAND_ID,
			title: localize2('openWorktree', 'Open Worktree'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		worktreePath: string | TreeViewItemHandleArg
	): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		const shellService = accessor.get(IHucodeShellControllerService);
		const hostService = accessor.get(IHostService);
		const notificationService = accessor.get(INotificationService);

		try {
			const resolvedWorktreePath = typeof worktreePath === 'string'
				? worktreePath
				: parseWorktreeHandle(worktreePath.$treeItemHandle)?.worktreePath;
			if (!resolvedWorktreePath) {
				return;
			}

			const projects = await projectManagerService.getProjects();
			const project = projects.find(project =>
				project.worktrees.some(worktree =>
					pathsEqual(worktree.path, resolvedWorktreePath)
				)
			);
			const worktree = project?.worktrees.find(worktree =>
				pathsEqual(worktree.path, resolvedWorktreePath)
			);
			if (!project || !worktree) {
				await hostService.openWindow(
					[{ folderUri: URI.file(resolvedWorktreePath) }],
					{ forceNewWindow: true }
				);
				return;
			}

			await openProjectSwitcherTarget(
				{ projectId: project.id, worktreePath: worktree.path },
				projectManagerService,
				environmentService,
				shellService,
				hostService
			);
		} catch (error) {
			notificationService.error(getErrorMessage(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RESET_PROJECT_LABEL_COMMAND_ID,
			title: localize2('resetProjectLabel', 'Reset Project Name'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const notificationService = accessor.get(INotificationService);

		try {
			const projectId = parseProjectHandle(handle.$treeItemHandle);
			if (!projectId) {
				return;
			}

			await projectManagerService.resetProjectLabel(projectId);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: RESET_WORKTREE_LABEL_COMMAND_ID,
			title: localize2('resetWorktreeLabel', 'Reset Worktree Name'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const notificationService = accessor.get(INotificationService);

		try {
			const parsed = parseWorktreeHandle(handle.$treeItemHandle);
			if (!parsed) {
				return;
			}

			await projectManagerService.resetWorktreeLabel(
				parsed.projectId,
				parsed.worktreePath
			);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: PIN_PROJECT_COMMAND_ID,
			title: localize2('pinProject', 'Pin Project'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectId = parseProjectHandle(handle.$treeItemHandle);
		if (!projectId) {
			return;
		}

		await accessor.get(IProjectManagerService).setPinned(projectId, true);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: UNPIN_PROJECT_COMMAND_ID,
			title: localize2('unpinProject', 'Unpin Project'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectId = parseProjectHandle(handle.$treeItemHandle);
		if (!projectId) {
			return;
		}

		await accessor.get(IProjectManagerService).setPinned(projectId, false);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: PIN_WORKTREE_COMMAND_ID,
			title: localize2('pinWorktree', 'Pin Worktree'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const parsed = parseWorktreeHandle(handle.$treeItemHandle);
		if (!parsed) {
			return;
		}

		await accessor.get(IProjectManagerService).setWorktreePinned(
			parsed.projectId,
			parsed.worktreePath,
			true
		);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: UNPIN_WORKTREE_COMMAND_ID,
			title: localize2('unpinWorktree', 'Unpin Worktree'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const parsed = parseWorktreeHandle(handle.$treeItemHandle);
		if (!parsed) {
			return;
		}

		await accessor.get(IProjectManagerService).setWorktreePinned(
			parsed.projectId,
			parsed.worktreePath,
			false
		);
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: REMOVE_PROJECT_COMMAND_ID,
			title: localize2('removeProject', 'Remove Project'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const dialogService = accessor.get(IDialogService);
		const notificationService = accessor.get(INotificationService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const shellService = accessor.get(IHucodeShellControllerService);

		try {
			const projectId = parseProjectHandle(handle.$treeItemHandle);
			if (!projectId) {
				return;
			}

			await removeProjectWithHostedWorkbenchCleanup(
				projectId,
				{
					isOmniWindow: environmentService.isOmniWindow,
				},
				projectManagerService,
				shellService,
				async project => (await dialogService.confirm({
					type: 'warning',
					message: localize(
						'removeProjectConfirm',
						'Remove project "{0}" from Hucode?',
						project.label
					),
					detail: localize(
						'removeProjectDetail',
						'Matching workbenches are unloaded where possible. Repository files are left untouched.'
					),
				})).confirmed
			);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: REMOVE_WORKTREE_COMMAND_ID,
			title: localize2('removeWorktree', 'Remove Worktree'),
		});
	}

	async run(accessor: ServicesAccessor, handle: TreeViewItemHandleArg): Promise<void> {
		const projectManagerService = accessor.get(IProjectManagerService);
		const dialogService = accessor.get(IDialogService);
		const notificationService = accessor.get(INotificationService);
		const workspaceContextService = accessor.get(IWorkspaceContextService);
		const logService = accessor.get(ILogService);
		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		const shellService = environmentService.isOmniWindow
			? accessor.get(IHucodeShellControllerService)
			: undefined;

		try {
			const parsed = parseWorktreeHandle(handle.$treeItemHandle);
			if (!parsed) {
				return;
			}

			if (workspaceContextService.getWorkbenchState() === WorkbenchState.FOLDER) {
				const currentFolder = workspaceContextService.getWorkspace().folders[0]?.uri;
				if (currentFolder?.scheme === 'file' &&
					isCurrentWorktreePath(
						parsed.worktreePath,
						currentFolder.fsPath,
						pathsEqual
					)
				) {
					notificationService.error(localize(
						'removeCurrentWorktreeBlocked',
						'The current worktree cannot be removed from this window.'
					));
					return;
				}
			}

			const worktree = (await projectManagerService.getProjects())
				.find(project => project.id === parsed.projectId)
				?.worktrees.find(candidate =>
					pathsEqual(candidate.path, parsed.worktreePath)
				);
			await deleteWorktreeWithPreview(
				parsed.projectId,
				parsed.worktreePath,
				worktree
					? getWorktreeDisplayLabel(worktree)
					: basename(parsed.worktreePath),
				projectManagerService,
				dialogService,
				shellService && (() => hasUnsavedWorktreeEdits(
					parsed.worktreePath,
					shellService,
					logService,
					isFolderPathCaseSensitive(environmentService)
				))
			);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: SUSPEND_WORKTREE_COMMAND_ID,
			title: localize2('suspendWorktree', 'Suspend Worktree'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const parsed = parseWorktreeHandle(handle.$treeItemHandle);
		if (!parsed) {
			return;
		}

		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		if (!environmentService.isOmniWindow) {
			return;
		}

		const shellService = accessor.get(IHucodeShellControllerService);
		const notificationService = accessor.get(INotificationService);
		try {
			const state = await shellService.getState();
			const instance = state.instances.find(candidate =>
				pathsEqual(candidate.worktreePath, parsed.worktreePath)
			);
			if (instance && canSuspendHostedWorkbench(instance.state)) {
				await shellService.suspendWorkspace(instance.instanceId);
			}
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: UNLOAD_WORKTREE_COMMAND_ID,
			title: localize2('unloadWorkbench', 'Unload'),
		});
	}

	async run(
		accessor: ServicesAccessor,
		handle: TreeViewItemHandleArg
	): Promise<void> {
		const parsed = parseWorktreeHandle(handle.$treeItemHandle);
		if (!parsed) {
			return;
		}

		const environmentService = accessor.get(IWorkbenchEnvironmentService);
		const pathsEqual = createFolderPathComparer(environmentService);
		if (!environmentService.isOmniWindow) {
			return;
		}

		const shellService = accessor.get(IHucodeShellControllerService);
		const notificationService = accessor.get(INotificationService);

		try {
			const state = await shellService.getState();
			const instance = state.instances.find(entry =>
				pathsEqual(entry.worktreePath, parsed.worktreePath)
			);
			if (!instance) {
				return;
			}

			await shellService.closeWorkspace(instance.instanceId);
		} catch (error) {
			notificationService.error(String(error));
		}
	}
});
