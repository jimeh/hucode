/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	IListVirtualDelegate,
	ListDragOverEffectPosition,
	ListDragOverEffectType,
} from '../../../../base/browser/ui/list/list.js';
import { addDisposableListener, getWindowId } from
	'../../../../base/browser/dom.js';
import { ElementsDragAndDropData, ListViewTargetSector } from
	'../../../../base/browser/ui/list/listView.js';
import { IObjectTreeOptions, ObjectTree } from
	'../../../../base/browser/ui/tree/objectTree.js';
import { ITreeNode } from '../../../../base/browser/ui/tree/tree.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { DeferredPromise, timeout } from '../../../../base/common/async.js';
import { errorHandler } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { URI, UriComponents } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from
	'../../../../platform/commands/common/commands.js';
import { isIMenuItem, MenuId, MenuRegistry } from
	'../../../../platform/actions/common/actions.js';
import { IConfigurationChangeEvent, IConfigurationService } from
	'../../../../platform/configuration/common/configuration.js';
import { IContext, IContextKeyService } from
	'../../../../platform/contextkey/common/contextkey.js';
import { IDialogService, IFileDialogService, IPrompt } from
	'../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from
	'../../../../platform/instantiation/common/instantiation.js';
import { TestInstantiationService } from
	'../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { INotificationService } from
	'../../../../platform/notification/common/notification.js';
import { ILabelService } from
	'../../../../platform/label/common/label.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IQuickInputService } from
	'../../../../platform/quickinput/common/quickInput.js';
import { WorkbenchObjectTree } from
	'../../../../platform/list/browser/listService.js';
import {
	GitWorktreeTargetChange,
	IProjectManagerService,
	ProjectRecord,
	WorktreeRecord,
} from '../../../../platform/projectManager/common/projectManager.js';
import { IStorageService } from
	'../../../../platform/storage/common/storage.js';
import { IWorkspaceContextService, WorkbenchState } from
	'../../../../platform/workspace/common/workspace.js';
import { IHostService } from
	'../../../../workbench/services/host/browser/host.js';
import { IWorkbenchEnvironmentService } from
	'../../../../workbench/services/environment/common/environmentService.js';
import { LayoutSettings } from
	'../../../../workbench/services/layout/browser/layoutService.js';
import {
	createHucodeWorkspaceUnavailableError,
	IHucodeHostedWorkspaceState,
} from '../../../common/omniWindow.js';
import {
	HucodeShellControllerTimeoutError,
	IHucodeShellControllerService,
} from '../../../../platform/window/common/hucodeShellControllerService.js';
import {
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
} from '../../../../platform/window/common/hucodeHostedShellService.js';
import {
	CLOSE_WORKSPACE_COMMAND_ID,
	OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
	UNLOAD_CURRENT_WORKTREE_COMMAND_ID,
} from
	'../../../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	HUCODE_OMNI_SECTION_INDENT_SETTING,
	HUCODE_OMNI_TREE_INDENT_SETTING,
	HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING,
	HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING,
	HucodeOmniWorktreeItemLayout,
	IHucodeRetainedWorkbench,
} from '../../../common/retainedWorkbench.js';
import {
	createHucodeHostedNavigationSnapshot,
	filterSwitchWorktreePicks,
	SwitchWorktreeQuickPick,
} from '../../../common/projectSwitcher/switchProjectWorktreeModel.js';
import {
	encodeWorktreeHandle,
	PROJECTS_SECTION_HANDLE,
	ProjectSwitcherItem,
	ProjectSwitcherProjectItem,
	ProjectSwitcherSectionItem,
	ProjectSwitcherWorkbenchItem,
	ProjectSwitcherWorktreeItem,
} from '../../../common/projectSwitcher/projectSwitcherTreeModel.js';
import {
	ProjectSwitcherAccessibilityProvider,
	ProjectSwitcherDragAndDrop,
	getProjectSwitcherItemHeight,
	getProjectSwitcherTreePaddingTop,
	ProjectSwitcherRenderer,
	ProjectSwitcherWidget,
} from
	'../../../browser/projectSwitcher/projectSwitcher.contribution.js';
import {
	ADD_WORKBENCH_COMMAND_ID,
	createFolderPathComparer,
	FolderPathComparer,
} from
	'../../../browser/projectSwitcher/projectSwitcherCommon.js';
import {
	getActiveWorkbenchWorktreePath,
	getCombinedSwitchWorkbenchPicks,
	getOmniHostedWorkspaceState,
	getProjectSwitcherProjects,
	pickSwitchWorktree,
} from
	'../../../browser/projectSwitcher/switchProjectWorktree.contribution.js';
import {
	HasLoadedWorkbenchContext,
	notifyHucodeHostedOperationOutcome,
} from '../../../browser/omniProjectsSidebarActions.js';

suite('ProjectSwitcherContribution', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('uses Modern UI pane-header height only for Omni sections', () => {
		const section: ProjectSwitcherSectionItem = {
			id: PROJECTS_SECTION_HANDLE,
			handle: PROJECTS_SECTION_HANDLE,
			kind: 'section',
			sectionKind: 'projects',
			label: 'Projects',
			contextValue: 'hucode-omni-section',
		};
		const workbench = retainedWorkbenchItem();

		assert.deepStrictEqual({
			classicSection: getProjectSwitcherItemHeight(
				section,
				'compact',
				false
			),
			modernSection: getProjectSwitcherItemHeight(
				section,
				'compact',
				true
			),
			modernCompactItem: getProjectSwitcherItemHeight(
				workbench,
				'compact',
				true
			),
			modernDefaultItem: getProjectSwitcherItemHeight(
				workbench,
				'default',
				true
			),
			branchPriorityItem: getProjectSwitcherItemHeight(
				worktreeItem(),
				'branchPriority',
				true
			),
			compactBranchPriorityItem: getProjectSwitcherItemHeight(
				worktreeItem(),
				'compactBranchPriority',
				true
			),
		}, {
			classicSection: 22,
			modernSection: 28,
			modernCompactItem: 22,
			modernDefaultItem: 44,
			branchPriorityItem: 44,
			compactBranchPriorityItem: 22,
		});
	});

	test('uses a top inset only for the Modern UI Omni tree', () => {
		assert.deepStrictEqual({
			classicOmni: getProjectSwitcherTreePaddingTop(true, false),
			modernOmni: getProjectSwitcherTreePaddingTop(true, true),
			modernStandalone: getProjectSwitcherTreePaddingTop(false, true),
		}, {
			classicOmni: 0,
			modernOmni: 4,
			modernStandalone: 0,
		});
	});

	test('keeps workbench and worktree item layouts independent', () => {
		const values = new Map<string, unknown>([
			[HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING, 'compact'],
			[HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING, 'default'],
		]);
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			environmentService: { isOmniWindow: true },
			configurationService: {
				getValue: (key: string) => values.get(key),
			},
		});
		const getItemLayout = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'getItemLayout'
		) as (
			this: object,
			item: ProjectSwitcherItem
		) => HucodeOmniWorktreeItemLayout;

		assert.deepStrictEqual({
			workbench: getItemLayout.call(host, retainedWorkbenchItem()),
			worktree: getItemLayout.call(host, worktreeItem()),
		}, {
			workbench: 'compact',
			worktree: 'default',
		});

		values.set(HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING, 'default');
		values.set(HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING, 'compact');
		assert.deepStrictEqual({
			workbench: getItemLayout.call(host, retainedWorkbenchItem()),
			worktree: getItemLayout.call(host, worktreeItem()),
		}, {
			workbench: 'default',
			worktree: 'compact',
		});

		values.set(HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING, 'compact');
		values.set(HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING, 'twoLine');
		assert.deepStrictEqual({
			workbench: getItemLayout.call(host, retainedWorkbenchItem()),
			worktree: getItemLayout.call(host, worktreeItem()),
		}, {
			workbench: 'compact',
			worktree: 'default',
		});

		values.set(HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING, 'branchPriority');
		values.set(HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING, 'branchPriority');
		assert.deepStrictEqual({
			workbench: getItemLayout.call(host, retainedWorkbenchItem()),
			worktree: getItemLayout.call(host, worktreeItem()),
		}, {
			workbench: 'default',
			worktree: 'branchPriority',
		});

		values.set(
			HUCODE_OMNI_WORKBENCH_ITEM_LAYOUT_SETTING,
			'compactBranchPriority'
		);
		values.set(
			HUCODE_OMNI_WORKTREE_ITEM_LAYOUT_SETTING,
			'compactBranchPriority'
		);
		assert.deepStrictEqual({
			workbench: getItemLayout.call(host, retainedWorkbenchItem()),
			worktree: getItemLayout.call(host, worktreeItem()),
		}, {
			workbench: 'default',
			worktree: 'compactBranchPriority',
		});
	});

	test('styles section descendants and Modern UI sticky headers', () => {
		const append = (parent: HTMLElement, className: string) => {
			const element = mainWindow.document.createElement('div');
			element.className = className;
			parent.appendChild(element);
			return element;
		};
		const root = mainWindow.document.createElement('div');
		root.className = 'style-override hucode-omni-workbench ' +
			'modern-ui-uppercase-view-headers';
		root.style.setProperty(
			'--hucode-omni-section-indent-adjustment',
			'-16px'
		);
		const view = append(root, 'hucode-project-switcher-view');
		const list = append(view, 'monaco-list');
		const scrollable = append(list, 'monaco-scrollable-element');
		scrollable.style.position = 'relative';
		scrollable.style.width = '200px';
		scrollable.style.height = '100px';
		const stickyContainer = append(
			scrollable,
			'monaco-tree-sticky-container'
		);
		const stickyRow = append(
			stickyContainer,
			'monaco-tree-sticky-row monaco-list-row'
		);
		stickyRow.dataset.index = '4';
		stickyRow.style.height = '28px';
		const stickyTreeRow = append(stickyRow, 'monaco-tl-row');
		append(stickyTreeRow, 'monaco-tl-indent');
		append(stickyTreeRow, 'monaco-tl-twistie');
		const stickyContents = append(stickyTreeRow, 'monaco-tl-contents');
		const section = append(
			stickyContents,
			'hucode-project-switcher-section'
		);

		const normalSectionRow = append(list, 'monaco-list-row');
		normalSectionRow.dataset.index = '5';
		append(normalSectionRow, 'hucode-project-switcher-section');

		const contentRow = append(list, 'monaco-list-row');
		const contentTreeRow = append(contentRow, 'monaco-tl-row');
		const contentIndent = append(contentTreeRow, 'monaco-tl-indent');
		const contentTwistie = append(contentTreeRow, 'monaco-tl-twistie');
		contentTwistie.style.paddingLeft = '16px';
		const contentContents = append(contentTreeRow, 'monaco-tl-contents');
		append(contentContents, 'hucode-project-switcher-project');

		const classicRoot = mainWindow.document.createElement('div');
		classicRoot.className = 'hucode-omni-workbench';
		classicRoot.style.setProperty(
			'--hucode-omni-section-indent-adjustment',
			'-16px'
		);
		const classicView = append(
			classicRoot,
			'hucode-project-switcher-view'
		);
		const classicList = append(classicView, 'monaco-list');
		const classicRow = append(classicList, 'monaco-list-row');
		const classicTreeRow = append(classicRow, 'monaco-tl-row');
		const classicIndent = append(classicTreeRow, 'monaco-tl-indent');
		const classicTwistie = append(classicTreeRow, 'monaco-tl-twistie');
		classicTwistie.style.paddingLeft = '16px';
		const classicContents = append(classicTreeRow, 'monaco-tl-contents');
		append(classicContents, 'hucode-project-switcher-project');

		mainWindow.document.body.appendChild(root);
		mainWindow.document.body.appendChild(classicRoot);
		disposables.add(toDisposable(() => root.remove()));
		disposables.add(toDisposable(() => classicRoot.remove()));

		assert.deepStrictEqual({
			sticky: {
				left: mainWindow.getComputedStyle(stickyRow).left,
				right: mainWindow.getComputedStyle(stickyRow).right,
				width: stickyRow.getBoundingClientRect().width,
				separator: mainWindow.getComputedStyle(
					stickyRow,
					'::before'
				).content,
			},
			normalSeparator: mainWindow.getComputedStyle(
				normalSectionRow,
				'::before'
			).content,
			sectionTransform: mainWindow.getComputedStyle(section).textTransform,
			content: {
				indentLeft: mainWindow.getComputedStyle(contentIndent).left,
				twistieMarginLeft: mainWindow.getComputedStyle(
					contentTwistie
				).marginLeft,
				netSyntheticIndent: parseFloat(mainWindow.getComputedStyle(
					contentTwistie
				).paddingLeft) + parseFloat(mainWindow.getComputedStyle(
					contentTwistie
				).marginLeft),
			},
			classicContent: {
				indentLeft: mainWindow.getComputedStyle(classicIndent).left,
				twistieMarginLeft: mainWindow.getComputedStyle(
					classicTwistie
				).marginLeft,
				netSyntheticIndent: parseFloat(mainWindow.getComputedStyle(
					classicTwistie
				).paddingLeft) + parseFloat(mainWindow.getComputedStyle(
					classicTwistie
				).marginLeft),
			},
		}, {
			sticky: {
				left: '4px',
				right: '4px',
				width: 192,
				separator: 'none',
			},
			normalSeparator: '""',
			sectionTransform: 'uppercase',
			content: {
				indentLeft: '2px',
				twistieMarginLeft: '-14px',
				netSyntheticIndent: 2,
			},
			classicContent: {
				indentLeft: '8px',
				twistieMarginLeft: '-8px',
				netSyntheticIndent: 8,
			},
		});
	});

	test('registers one F1-visible role-aware unload command', async () => {
		assert.ok(CommandsRegistry.getCommand(
			UNLOAD_CURRENT_WORKTREE_COMMAND_ID
		));
		const paletteItems = MenuRegistry.getMenuItems(MenuId.CommandPalette)
			.filter(item => isIMenuItem(item) && item.command.id ===
				UNLOAD_CURRENT_WORKTREE_COMMAND_ID);
		assert.strictEqual(paletteItems.length, 1);
		const paletteItem = paletteItems[0];
		assert.ok(isIMenuItem(paletteItem));
		const isPaletteVisible = (values: Record<string, boolean>) =>
			paletteItem.when?.evaluate({
				getValue: key => values[key],
			} as IContext) ?? true;
		assert.strictEqual(isPaletteVisible({
			isHostedOmniWorkspace: true,
			isOmniWindow: false,
			[HasLoadedWorkbenchContext.key]: false,
		}), true);
		assert.strictEqual(isPaletteVisible({
			isHostedOmniWorkspace: false,
			isOmniWindow: true,
			[HasLoadedWorkbenchContext.key]: false,
		}), true);
		assert.strictEqual(isPaletteVisible({
			isHostedOmniWorkspace: false,
			isOmniWindow: false,
			[HasLoadedWorkbenchContext.key]: true,
		}), false);

		const registered = CommandsRegistry.getCommand(
			UNLOAD_CURRENT_WORKTREE_COMMAND_ID
		)!;
		const notifications = { error: () => undefined } as unknown as
			INotificationService;
		let hostedCloseCalls = 0;
		const hostedShellService = {
			async closeSelf() {
				hostedCloseCalls++;
				return HucodeHostedShellOperationOutcome.Accepted;
			},
		} as Partial<IHucodeHostedShellService> as IHucodeHostedShellService;
		const shellCommands: string[] = [];
		const commandService = {
			async executeCommand(id: string) { shellCommands.push(id); },
		} as Partial<ICommandService> as ICommandService;
		const loadedContextKeys = {
			getContextKeyValue: (key: string) =>
				key === HasLoadedWorkbenchContext.key ? true : undefined,
		} as Partial<IContextKeyService> as IContextKeyService;
		const createAccessor = (
			environmentService: Partial<IWorkbenchEnvironmentService>
		) => ({
			get(service: unknown) {
				if (service === IWorkbenchEnvironmentService) {
					return environmentService;
				}
				if (service === IContextKeyService) {
					return loadedContextKeys;
				}
				if (service === INotificationService) {
					return notifications;
				}
				if (service === IHucodeHostedShellService) {
					return hostedShellService;
				}
				if (service === ICommandService) {
					return commandService;
				}
				throw new Error('Unexpected service');
			},
		}) as ServicesAccessor;

		await registered.handler(createAccessor({
			isHostedOmniWorkspace: true,
			isOmniWindow: false,
		}));
		assert.strictEqual(hostedCloseCalls, 1);
		assert.deepStrictEqual(shellCommands, []);

		await registered.handler(createAccessor({
			isHostedOmniWorkspace: false,
			isOmniWindow: true,
		}));
		assert.strictEqual(hostedCloseCalls, 1);
		assert.deepStrictEqual(shellCommands, [CLOSE_WORKSPACE_COMMAND_ID]);
	});

	test('reports every unsuccessful hosted operation outcome', () => {
		const errors: unknown[] = [];
		const notificationService = {
			error: (error: unknown) => { errors.push(error); },
		} as Partial<INotificationService> as INotificationService;

		for (const outcome of [
			HucodeHostedShellOperationOutcome.Accepted,
			HucodeHostedShellOperationOutcome.Superseded,
		]) {
			notifyHucodeHostedOperationOutcome(
				'Test operation', outcome, notificationService);
		}
		assert.deepStrictEqual(errors, []);

		for (const outcome of [
			HucodeHostedShellOperationOutcome.Rejected,
			HucodeHostedShellOperationOutcome.Stale,
			HucodeHostedShellOperationOutcome.Unavailable,
			HucodeHostedShellOperationOutcome.Unsupported,
		]) {
			notifyHucodeHostedOperationOutcome(
				'Test operation', outcome, notificationService);
		}
		notifyHucodeHostedOperationOutcome(
			'Test operation',
			'future-outcome' as HucodeHostedShellOperationOutcome,
			notificationService
		);
		assert.deepStrictEqual(errors, [
			'Test operation was rejected by the Omni shell.',
			'Test operation could not run because this workbench is no longer connected to the current Omni shell.',
			'Test operation could not run because the Omni shell connection is unavailable.',
			'Test operation is not supported by this Omni shell.',
			'Test operation could not be completed.',
		]);
	});

	test('reads shell state without renderer catalog reconciliation',
		async () => {
			const calls: string[] = [];
			const shellState = hostedState('shell-state');
			const shellService = {
				async getState() {
					calls.push('getState');
					return shellState;
				},
			} as unknown as IHucodeShellControllerService;

			const fromHosted = await getOmniHostedWorkspaceState(
				{
					isOmniWindow: true,
					isHostedOmniWorkspace: true,
					isOmniShellWindow: true,
				} as IWorkbenchEnvironmentService,
				shellService,
				[projectRecord()]
			);
			const fromShell = await getOmniHostedWorkspaceState(
				{
					isOmniWindow: true,
					isHostedOmniWorkspace: false,
					isOmniShellWindow: true,
				} as IWorkbenchEnvironmentService,
				shellService,
				[projectRecord()]
			);
			const fromUntrustedWindow = await getOmniHostedWorkspaceState(
				{
					isOmniWindow: true,
					isHostedOmniWorkspace: false,
					isOmniShellWindow: false,
				} as IWorkbenchEnvironmentService,
				shellService,
				[projectRecord()]
			);

			assert.deepStrictEqual({
				calls,
				fromHosted: fromHosted?.activeInstanceId,
				fromShell: fromShell?.activeInstanceId,
				fromUntrustedWindow,
			}, {
				calls: ['getState'],
				fromHosted: undefined,
				fromShell: 'shell-state',
				fromUntrustedWindow: undefined,
			});
		});

	test('resolves the active hosted web workbench from workspace context',
		async () => {
			const activePath = await getActiveWorkbenchWorktreePath(
				{
					isOmniWindow: true,
					isHostedOmniWorkspace: true,
					isOmniShellWindow: false,
				} as IWorkbenchEnvironmentService,
				{
					getWorkbenchState: () => WorkbenchState.FOLDER,
					getWorkspace: () => ({
						id: 'hosted',
						folders: [{
							uri: URI.parse('vscode-remote://host/repo'),
						}],
					}),
				} as unknown as IWorkspaceContextService,
				{
					async getState() {
						return {
							activeInstanceId: 'active',
							instances: [{
								instanceId: 'active',
								worktreePath: '/shell-repo',
								state: 'active',
							}],
						};
					},
				} as unknown as IHucodeShellControllerService
			);

			assert.strictEqual(activePath, '/repo');
		});

	test('ignores an untrusted Omni flag in a standalone web workbench',
		async () => {
			const activePath = await getActiveWorkbenchWorktreePath(
				{
					isOmniWindow: true,
					isHostedOmniWorkspace: false,
					isOmniShellWindow: false,
				} as IWorkbenchEnvironmentService,
				{
					getWorkbenchState: () => WorkbenchState.FOLDER,
					getWorkspace: () => ({
						id: 'standalone',
						folders: [{ uri: URI.file('/standalone') }],
					}),
				} as unknown as IWorkspaceContextService,
				undefined
			);

			assert.strictEqual(activePath, '/standalone');
		});

	test('recycled rows clear active ARIA and actions before rendering a section', () => {
		const commands: Array<{ id: string; args: readonly unknown[] }> = [];
		const sidebarUnloads: ProjectSwitcherItem[] = [];
		const renderer = new ProjectSwitcherRenderer(
			() => 'compact',
			() => true,
			async item => { sidebarUnloads.push(item); },
			{
				executeCommand: async (id: string, ...args: unknown[]) => {
					commands.push({ id, args });
				},
			} as unknown as ICommandService
		);
		const row = mainWindow.document.createElement('div');
		row.className = 'monaco-list-row';
		const container = mainWindow.document.createElement('div');
		row.appendChild(container);
		const template = renderer.renderTemplate(container);

		renderer.renderElement(treeNode(worktreeItem({
			isActive: true,
			hostedWorkbenchState: 'loaded',
		})), 0, template);
		template.trailingAction.button.click();
		const loaded = {
			active: row.classList.contains('hucode-project-switcher-active-row'),
			ariaCurrent: row.getAttribute('aria-current'),
			trailingLabel: template.trailingAction.button.getAttribute('aria-label'),
			sidebarUnloadIds: sidebarUnloads.map(item => item.id),
			commands: [...commands],
		};

		renderer.renderElement(treeNode({
			id: PROJECTS_SECTION_HANDLE,
			handle: PROJECTS_SECTION_HANDLE,
			kind: 'section',
			sectionKind: 'projects',
			label: 'Projects',
			contextValue: 'hucode-omni-section',
		}), 1, template);

		assert.deepStrictEqual({
			loaded,
			recycled: {
				active: row.classList.contains(
					'hucode-project-switcher-active-row'
				),
				ariaCurrent: row.getAttribute('aria-current'),
				leadingHidden: template.leadingAction.button.hidden,
				trailingLabel: template.trailingAction.button
					.getAttribute('aria-label'),
				actionsClass: template.actions.className,
			},
		}, {
			loaded: {
				active: true,
				ariaCurrent: 'true',
				trailingLabel: 'Unload',
				sidebarUnloadIds: [
					'worktree:project-1:%2Frepo%2Ffeature',
				],
				commands: [],
			},
			recycled: {
				active: false,
				ariaCurrent: null,
				leadingHidden: true,
				trailingLabel: 'Add Project',
				actionsClass:
					'hucode-project-switcher-actions ' +
					'hucode-project-switcher-section-actions',
			},
		});

		renderer.disposeTemplate(template);
	});

	test('routes both inline unload actions through the sidebar handler', () => {
		const unloadedItems: ProjectSwitcherItem[] = [];
		const renderer = new ProjectSwitcherRenderer(
			() => 'compact',
			() => true,
			async item => { unloadedItems.push(item); },
			{
				executeCommand: async () => {
					assert.fail('inline unload bypassed the sidebar handler');
				},
			} as unknown as ICommandService
		);
		const container = mainWindow.document.createElement('div');
		const template = renderer.renderTemplate(container);
		const worktree = worktreeItem({ hostedWorkbenchState: 'loaded' });
		const workbench = retainedWorkbenchItem({
			desiredState: 'loaded',
			hostedWorkbenchState: 'loaded',
		});

		for (const item of [worktree, workbench]) {
			renderer.renderElement(treeNode(item), 0, template);
			template.trailingAction.button.click();
		}

		assert.deepStrictEqual(unloadedItems, [worktree, workbench]);
		renderer.disposeTemplate(template);
	});

	test('builds hosted switcher picks from the sanitized navigation snapshot',
		() => {
			const projects = [projectRecord()];
			const snapshot = {
				sectionOrder: ['workbenches', 'projects'] as const,
				targets: [{
					folderUri: URI.file('/arbitrary').toJSON(),
					lifecycleState: 'loaded' as const,
					lastActiveAt: 30,
					section: 'workbenches' as const,
					order: 0,
					label: 'Arbitrary',
				}, {
					folderUri: URI.file('/repo/previous').toJSON(),
					lifecycleState: 'loaded' as const,
					lastActiveAt: 20,
					section: 'projects' as const,
					order: 0,
				}, {
					folderUri: URI.file('/repo/current').toJSON(),
					lifecycleState: 'active' as const,
					lastActiveAt: 40,
					section: 'projects' as const,
					order: 1,
				}],
			};
			const picks = getCombinedSwitchWorkbenchPicks(
				projects,
				undefined,
				'/repo/current',
				snapshot.targets.map(target => ({
					path: URI.revive(target.folderUri).fsPath,
					lastActiveAt: target.lastActiveAt,
				})),
				{
					getUriLabel: resource => resource.fsPath === '/arbitrary'
						? 'Formatted arbitrary path'
						: resource.fsPath,
				} as ILabelService,
				(a, b) => a === b,
				snapshot.sectionOrder,
				snapshot
			);

			assert.deepStrictEqual(picks.map(pick => ({
				path: pick.worktreePath,
				current: pick.isCurrent,
				loaded: pick.isLoaded,
				lastVisitedAt: pick.lastVisitedAt,
			})), [{
				path: '/repo/current', current: true, loaded: true,
				lastVisitedAt: 40,
			}, {
				path: '/arbitrary', current: false, loaded: true,
				lastVisitedAt: 30,
			}, {
				path: '/repo/previous', current: false, loaded: true,
				lastVisitedAt: 20,
			}]);
			const arbitrary = picks.find(pick =>
				pick.worktreePath === '/arbitrary')!;
			assert.deepStrictEqual({
				detail: arbitrary.detail,
				tooltip: arbitrary.tooltip,
			}, {
				detail: 'Formatted arbitrary path',
				tooltip: '/arbitrary',
			});
			assert.deepStrictEqual(
				filterSwitchWorktreePicks(picks, '/arbitrary')
					.map(pick => pick.worktreePath),
				['/arbitrary']
			);
		});

	test('uses the hosted catalog without consulting Project Manager',
		async () => {
			let projectManagerCalls = 0;
			const snapshot = createHucodeHostedNavigationSnapshot(hostedState(), true, [
				projectRecord(),
			]);
			const projects = await getProjectSwitcherProjects({
				async getProjects() {
					projectManagerCalls++;
					throw new Error('must not be called');
				},
			} as unknown as IProjectManagerService, {
				isHostedOmniWorkspace: true,
			} as IWorkbenchEnvironmentService, snapshot);

			assert.deepStrictEqual({
				projectManagerCalls,
				projects: projects.map(project => ({
					label: project.label,
					rootPath: project.rootUri.fsPath,
					worktreePaths: project.worktrees.map(worktree => worktree.path),
				})),
			}, {
				projectManagerCalls: 0,
				projects: [{
					label: 'repo',
					rootPath: '/repo',
					worktreePaths: ['/repo/previous', '/repo/current'],
				}],
			});
		}
	);

	test('falls back to local projects for an old hosted snapshot without a catalog',
		async () => {
			let projectManagerCalls = 0;
			const expectedProjects = [projectRecord()];
			const projects = await getProjectSwitcherProjects({
				async getProjects() {
					projectManagerCalls++;
					return expectedProjects;
				},
			} as unknown as IProjectManagerService, {
				isHostedOmniWorkspace: true,
			} as IWorkbenchEnvironmentService,
				createHucodeHostedNavigationSnapshot(hostedState(), true));

			assert.strictEqual(projectManagerCalls, 1);
			assert.strictEqual(projects, expectedProjects);
		}
	);

	test('cancels hosted switchers before show and after deactivation',
		async () => {
			const cancellation = disposables.add(new Emitter<void>());
			const validation = new DeferredPromise<boolean>();
			const beforeShow = new TestSwitchQuickPick();
			const beforeShowResult = pickSwitchWorktree({
				createQuickPick: () => beforeShow,
			} as unknown as IQuickInputService, [switchQuickPick()], {
				cancelOn: cancellation.event,
				hideInput: true,
				validateBeforeShow: () => validation.p,
			});

			cancellation.fire();
			validation.complete(true);
			assert.strictEqual(await beforeShowResult, undefined);
			assert.strictEqual(beforeShow.showCalls, 0);

			const immediatelyInactive = new TestSwitchQuickPick();
			assert.strictEqual(await pickSwitchWorktree({
				createQuickPick: () => immediatelyInactive,
			} as unknown as IQuickInputService, [switchQuickPick()], {
				hideInput: true,
				validateBeforeShow: async () => false,
			}), undefined);
			assert.strictEqual(immediatelyInactive.showCalls, 0);

			const afterShowCancellation = disposables.add(new Emitter<void>());
			const afterShow = new TestSwitchQuickPick();
			const afterShowResult = pickSwitchWorktree({
				createQuickPick: () => afterShow,
			} as unknown as IQuickInputService, [switchQuickPick()], {
				cancelOn: afterShowCancellation.event,
				hideInput: true,
				validateBeforeShow: async () => true,
			});
			await Promise.resolve();
			assert.strictEqual(afterShow.showCalls, 1);
			afterShowCancellation.fire();
			assert.strictEqual(await afterShowResult, undefined);
			assert.strictEqual(afterShow.disposed, true);
		}
	);

	test('renders independent name branch and path fields in source order', () => {
		let layout: 'compact' | 'default' = 'compact';
		const renderer = new ProjectSwitcherRenderer(
			() => layout,
			() => true,
			async () => undefined,
			{ executeCommand: async () => undefined } as unknown as ICommandService
		);
		const container = mainWindow.document.createElement('div');
		const template = renderer.renderTemplate(container);
		const item = worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		});

		renderer.renderElement(treeNode(item), 0, template);
		const compact = Array.from(template.text.children).map(element => ({
			className: element.className,
			text: element.textContent,
			display: (element as HTMLElement).style.display,
		}));
		layout = 'default';
		renderer.renderElement(treeNode(item), 0, template);
		const defaultLayout = {
			branch: template.description.textContent,
			branchDisplay: template.description.style.display,
			path: template.path.textContent,
			pathDisplay: template.path.style.display,
		};

		assert.deepStrictEqual({
			compact,
			defaultLayout,
			twoLineClass: template.container.classList.contains(
				'hucode-project-switcher-two-line'
			),
			hasBranch: template.container.classList.contains(
				'hucode-project-switcher-has-branch'
			),
			hasPath: template.container.classList.contains(
				'hucode-project-switcher-has-path'
			),
		}, {
			compact: [{
				className: 'hucode-project-switcher-label',
				text: 'Feature',
				display: '',
			}, {
				className: 'hucode-project-switcher-description',
				text: 'feature/topic',
				display: '',
			}, {
				className: 'hucode-project-switcher-path',
				text: '',
				display: 'none',
			}],
			defaultLayout: {
				branch: 'feature/topic',
				branchDisplay: '',
				path: '/repo.worktrees/feature',
				pathDisplay: '',
			},
			twoLineClass: true,
			hasBranch: true,
			hasPath: true,
		});
		renderer.disposeTemplate(template);
	});

	test('arranges branch-priority row text and the branch icon', () => {
		let layout: HucodeOmniWorktreeItemLayout = 'branchPriority';
		const renderer = new ProjectSwitcherRenderer(
			() => layout,
			() => true,
			async () => undefined,
			{ executeCommand: async () => undefined } as unknown as ICommandService
		);
		const container = mainWindow.document.createElement('div');
		container.style.width = '300px';
		mainWindow.document.body.appendChild(container);
		disposables.add(toDisposable(() => container.remove()));
		const template = renderer.renderTemplate(container);
		const snapshot = () => {
			const place = (element: HTMLElement) => {
				const style = mainWindow.getComputedStyle(element);
				return element.style.display === 'none'
					? 'hidden'
					: `${style.gridRowStart}/${style.gridColumnStart}/` +
					style.gridColumnEnd;
			};
			const hasBranchIcon = (icon: HTMLElement) =>
				icon.style.display !== 'none' &&
				icon.classList.contains('codicon-git-branch-compact');
			return {
				label: template.label.textContent,
				description: template.descriptionText.textContent,
				twoLine: template.container.classList.contains(
					'hucode-project-switcher-two-line'
				),
				branchIcon: hasBranchIcon(template.labelIcon)
					? 'label'
					: hasBranchIcon(template.descriptionIcon)
						? 'description'
						: 'none',
				placement: {
					label: place(template.label),
					description: place(template.description),
					path: place(template.path),
				},
			};
		};

		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const withPath = snapshot();
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: undefined,
		})), 0, template);
		const withoutPath = snapshot();
		renderer.renderElement(treeNode(worktreeItem({
			name: 'feature',
			branch: 'feature',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const sameName = snapshot();
		renderer.renderElement(treeNode(worktreeItem({
			name: 'feature',
			branch: 'feature',
			path: undefined,
		})), 0, template);
		const sameNameWithoutPath = snapshot();
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Login work',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
			hasCustomLabel: true,
		})), 0, template);
		const customName = snapshot();
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Login work',
			branch: 'feature/topic',
			path: undefined,
			hasCustomLabel: true,
		})), 0, template);
		const customNameWithoutPath = snapshot();
		layout = 'compactBranchPriority';
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const compact = snapshot();
		layout = 'default';
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const recycledDefault = snapshot();

		assert.deepStrictEqual({
			withPath,
			withoutPath,
			sameName,
			sameNameWithoutPath,
			customName,
			customNameWithoutPath,
			compact,
			recycledDefault,
		}, {
			withPath: {
				label: 'feature/topic',
				description: 'Feature',
				twoLine: true,
				branchIcon: 'label',
				placement: {
					label: '1/1/auto',
					description: '1/2/auto',
					path: '2/1/-1',
				},
			},
			withoutPath: {
				label: 'feature/topic',
				description: 'Feature',
				twoLine: true,
				branchIcon: 'label',
				placement: {
					label: '1/1/-1',
					description: '2/1/-1',
					path: 'hidden',
				},
			},
			sameName: {
				label: 'feature',
				description: '',
				twoLine: true,
				branchIcon: 'label',
				placement: {
					label: '1/1/-1',
					description: 'hidden',
					path: '2/1/-1',
				},
			},
			sameNameWithoutPath: {
				label: 'feature',
				description: 'feature',
				twoLine: true,
				branchIcon: 'label',
				placement: {
					label: '1/1/-1',
					description: '2/1/-1',
					path: 'hidden',
				},
			},
			customName: {
				label: 'Login work',
				description: 'feature/topic',
				twoLine: true,
				branchIcon: 'description',
				placement: {
					label: '1/1/auto',
					description: '1/2/auto',
					path: '2/1/-1',
				},
			},
			customNameWithoutPath: {
				label: 'Login work',
				description: 'feature/topic',
				twoLine: true,
				branchIcon: 'description',
				placement: {
					label: '1/1/-1',
					description: '2/1/-1',
					path: 'hidden',
				},
			},
			compact: {
				label: 'feature/topic',
				description: '',
				twoLine: false,
				branchIcon: 'label',
				placement: {
					label: 'auto/auto/auto',
					description: 'hidden',
					path: 'auto/auto/auto',
				},
			},
			recycledDefault: {
				label: 'Feature',
				description: 'feature/topic',
				twoLine: true,
				branchIcon: 'description',
				placement: {
					label: '1/1/auto',
					description: '2/1/-1',
					path: '1/2/auto',
				},
			},
		});
		renderer.disposeTemplate(template);
	});

	test('toggles inline metadata icons without decorating project paths', () => {
		let showInlineIcons = true;
		const renderer = new ProjectSwitcherRenderer(
			() => 'default',
			() => showInlineIcons,
			async () => undefined,
			{ executeCommand: async () => undefined } as unknown as ICommandService
		);
		const container = mainWindow.document.createElement('div');
		const template = renderer.renderTemplate(container);

		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const worktree = {
			branch: template.description.textContent,
			path: template.path.textContent,
			branchIcon: !!template.description.querySelector(
				'.codicon-git-branch-compact'
			),
			pathIcon: !!template.path.querySelector('.codicon-folder-compact'),
		};

		renderer.renderElement(treeNode(retainedWorkbenchItem({
			name: 'Scratch',
			branch: 'topic',
			path: '/scratch/repo',
		})), 0, template);
		const workbench = {
			name: template.label.textContent,
			branch: template.description.textContent,
			path: template.path.textContent,
			branchIcon: !!template.description.querySelector(
				'.codicon-git-branch-compact'
			),
			pathIcon: !!template.path.querySelector('.codicon-folder-compact'),
			workbenchClass: template.container.classList.contains(
				'hucode-project-switcher-workbench'
			),
		};

		showInlineIcons = false;
		renderer.renderElement(treeNode(worktreeItem({
			name: 'Feature',
			branch: 'feature/topic',
			path: '/repo.worktrees/feature',
		})), 0, template);
		const hiddenIcons = {
			branch: template.descriptionIcon.style.display,
			path: template.pathIcon.style.display,
		};

		renderer.renderElement(treeNode(projectItem({
			description: '/projects',
		})), 0, template);

		assert.deepStrictEqual({
			worktree,
			workbench,
			hiddenIcons,
			projectDescription: template.description.textContent,
			projectDescriptionIcon: !!template.description.querySelector(
				'.codicon-folder'
			),
		}, {
			worktree: {
				branch: 'feature/topic',
				path: '/repo.worktrees/feature',
				branchIcon: true,
				pathIcon: true,
			},
			workbench: {
				name: 'Scratch',
				branch: 'topic',
				path: '/scratch/repo',
				branchIcon: true,
				pathIcon: true,
				workbenchClass: true,
			},
			hiddenIcons: {
				branch: 'none',
				path: 'none',
			},
			projectDescription: '/projects',
			projectDescriptionIcon: false,
		});
		renderer.disposeTemplate(template);
	});

	test('renders retained lifecycle states in accessible labels', () => {
		const provider = new ProjectSwitcherAccessibilityProvider();
		const labels = ([
			'restore-pending',
			'loading',
			'active',
			'loaded',
			'dormant',
			'crashed',
			'missing',
			'unloaded',
		] as const).map(state => provider.getAriaLabel(
			retainedWorkbenchItem({ hostedWorkbenchState: state })
		));

		assert.deepStrictEqual(labels, [
			'Scratch, /scratch, Loading',
			'Scratch, /scratch, Loading',
			'Scratch, /scratch, Active',
			'Scratch, /scratch, Loaded',
			'Scratch, /scratch, Dormant',
			'Scratch, /scratch, Crashed',
			'Scratch, /scratch, Folder missing',
			'Scratch, /scratch, Unloaded',
		]);
	});

	test('omits redundant branches from accessible row labels', () => {
		const provider = new ProjectSwitcherAccessibilityProvider();

		assert.deepStrictEqual({
			workbench: provider.getAriaLabel(retainedWorkbenchItem({
				name: 'topic',
				branch: 'topic',
				path: '/workbenches/topic',
			})),
			worktree: provider.getAriaLabel(worktreeItem({
				name: 'topic',
				branch: 'topic',
				path: '/repo.worktrees/topic',
			})),
			distinctBranch: provider.getAriaLabel(worktreeItem({
				name: 'Topic label',
				branch: 'topic',
				path: '/repo.worktrees/topic',
			})),
		}, {
			workbench: 'topic, /workbenches/topic, Unloaded',
			worktree: 'topic, /repo.worktrees/topic',
			distinctBranch: 'Topic label, topic, /repo.worktrees/topic',
		});
	});

	test('keeps configured worktree paths out of non-Omni rows', () => {
		const linkedPath = '/repo.worktrees/feature';
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			collapsedProjectIds: new Set<string>(),
			collapsedOmniSections: new Set<string>(),
			omniSectionOrder: ['workbenches', 'projects'],
			gitWorktreeObservations: [],
			environmentService: { isOmniWindow: false },
			omniHostedWorkspaceState: hostedState(),
			configurationService: { getValue: () => true },
			getPathLabel: (path: string) => path,
			getActiveWorktreePath: () => undefined,
		});
		const buildRoots = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'buildRoots'
		) as (this: object, projects: readonly ProjectRecord[]) => {
			readonly itemsById: Map<string, ProjectSwitcherItem>;
		};
		const model = buildRoots.call(host, [{
			id: 'project-1',
			label: 'repo',
			rootUri: URI.file('/repo'),
			pinned: false,
			order: 1,
			worktreeState: 'current',
			worktrees: [{
				path: linkedPath,
				label: 'feature',
				branch: 'feature',
				isMain: false,
				isDetached: false,
			}],
		}] as readonly ProjectRecord[]);
		const worktree = [...model.itemsById.values()].find(item =>
			item.kind === 'worktree'
		) as ProjectSwitcherWorktreeItem;

		assert.strictEqual(worktree.path, undefined);
	});

	test('logs decorative Git monitor failures without a user toast',
		async () => {
			const warnings: unknown[] = [];
			const errors: unknown[] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				gitMonitorGeneration: 0,
				gitMonitorConsumerId: 'project-switcher:window:1',
				projectManagerService: {
					setGitWorktreeTargets: async () => {
						throw new Error('monitor unavailable');
					},
				},
				logService: { warn: (error: unknown) => warnings.push(error) },
				notificationService: {
					error: (error: unknown) => errors.push(error),
				},
				gitWorktreeObservations: [],
				projects: [],
				renderProjects: () => undefined,
			});
			const updateTargets = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateGitWorktreeTargets'
			) as (this: object, state: IHucodeHostedWorkspaceState) => Promise<void>;

			await updateTargets.call(host, {
				...hostedState(),
				retainedWorkbenches: [retainedRecord('scratch', '/scratch', 0)],
			});

			assert.strictEqual(errors.length, 0);
			assert.strictEqual(warnings.length, 1);
			assert.match(String(warnings[0]), /monitor unavailable/);
		});

	test('bounds decorative Git monitoring without dropping the request',
		async () => {
			const warnings: unknown[] = [];
			let targetPaths: readonly string[] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				gitMonitorGeneration: 0,
				gitMonitorConsumerId: 'project-switcher:window:1',
				projectManagerService: {
					setGitWorktreeTargets: async (
						_consumerId: string,
						paths: readonly string[]
					) => {
						targetPaths = paths;
						return [];
					},
				},
				logService: { warn: (warning: unknown) => warnings.push(warning) },
				gitWorktreeObservations: [],
				projects: [],
				renderProjects: () => undefined,
			});
			const updateTargets = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateGitWorktreeTargets'
			) as (
				this: object,
				state: IHucodeHostedWorkspaceState
			) => Promise<void>;

			await updateTargets.call(host, {
				...hostedState(),
				retainedWorkbenches: Array.from(
					{ length: 129 },
					(_, index) => retainedRecord(
						`workbench-${index}`,
						`/workbench-${index}`,
						index
					)
				),
			});

			assert.strictEqual(targetPaths.length, 128);
			assert.deepStrictEqual(warnings, [
				'[ProjectSwitcher] Monitoring the first 128 of 129 arbitrary ' +
				'workbenches for Git metadata.',
			]);
		});

	test('render defers passive tree updates through click', async () => {
		const projectChanges = disposables.add(
			new Emitter<readonly ProjectRecord[]>()
		);
		const gitChanges = disposables.add(new Emitter<{
			readonly consumerId: string;
			readonly observations: readonly [];
		}>());
		const workspaceFolderChanges = disposables.add(new Emitter<void>());
		const workspaceStateChanges = disposables.add(new Emitter<void>());
		const hostFocusChanges = disposables.add(new Emitter<boolean>());
		const shellStateChanges = disposables.add(
			new Emitter<IHucodeHostedWorkspaceState>()
		);
		const configurationChanges = disposables.add(
			new Emitter<IConfigurationChangeEvent>()
		);
		const commands: string[] = [];
		const clearedGitConsumers: string[] = [];
		const clearError = new Error('clear failed');
		const warnings: unknown[] = [];
		const unhandledRejections: unknown[] = [];
		const onUnhandledRejection = (event: PromiseRejectionEvent) => {
			unhandledRejections.push(event.reason);
			event.preventDefault();
		};
		mainWindow.addEventListener('unhandledrejection', onUnhandledRejection);
		disposables.add(toDisposable(() => mainWindow.removeEventListener(
			'unhandledrejection',
			onUnhandledRejection
		)));
		const subscriptions: string[] = [];
		const treeLayouts: Array<{ height: number; width: number }> = [];
		const treeOptionUpdates: Array<{
			readonly indent?: number;
			readonly paddingTop?: number;
		}> = [];
		let treeOptions: {
			readonly accessibilityProvider: {
				getWidgetAriaLabel(): string;
			};
			readonly dnd: ProjectSwitcherDragAndDrop;
			readonly defaultIndent: number;
			readonly paddingTop: number;
		} | undefined;
		let treeDelegate: {
			getHeight(item: ProjectSwitcherItem): number;
		} | undefined;
		let showInlineIcons: (() => boolean) | undefined;
		let renderers: readonly ProjectSwitcherRenderer[] = [];
		let treeSetChildrenCalls = 0;
		let modernUI = false;
		const configuredIndents: {
			section?: number;
			tree?: number;
		} = {};
		const tree = {
			contextKeyService: {
				createKey: () => ({ set: () => undefined }),
			},
			onDidChangeSelection: Event.None,
			onDidChangeFocus: Event.None,
			onDidChangeCollapseState: Event.None,
			onContextMenu: Event.None,
			onDidOpen: Event.None,
			setChildren: () => { treeSetChildrenCalls++; },
			rerender: () => undefined,
			isCollapsed: () => false,
			layout: (height: number, width: number) =>
				treeLayouts.push({ height, width }),
			updateOptions: (options: {
				readonly indent?: number;
				readonly paddingTop?: number;
			}) =>
				treeOptionUpdates.push(options),
			getFocus: () => [],
			getSelection: () => [],
			dispose: () => undefined,
		};
		const commandService = {
			executeCommand: async (id: string) => {
				commands.push(id);
			},
		} as unknown as ICommandService;
		const instantiationService = {
			createInstance: (ctor: unknown, ...args: unknown[]) => {
				if (ctor === ProjectSwitcherRenderer) {
					showInlineIcons = args[1] as () => boolean;
					return new ProjectSwitcherRenderer(
						args[0] as (item: ProjectSwitcherItem) => 'compact',
						args[1] as () => boolean,
						args[2] as (
							item: ProjectSwitcherWorktreeItem |
								ProjectSwitcherWorkbenchItem
						) => Promise<void>,
						commandService
					);
				}
				if (ctor === ProjectSwitcherDragAndDrop) {
					return new ProjectSwitcherDragAndDrop(
						args[0] as (
							source: 'workbenches' | 'projects',
							target: 'workbenches' | 'projects'
						) => void,
						args[1] as (
							target: ProjectSwitcherSectionItem,
							index: number
						) => number,
						args[2] as FolderPathComparer,
						{
							onDidChangeProjects: Event.None,
						} as unknown as IProjectManagerService,
						{} as unknown as INotificationService,
						{} as unknown as IHucodeShellControllerService
					);
				}
				if (ctor === WorkbenchObjectTree) {
					treeDelegate = args[2] as typeof treeDelegate;
					renderers = args[3] as readonly ProjectSwitcherRenderer[];
					treeOptions = args[4] as typeof treeOptions;
					return tree;
				}
				throw new Error('Unexpected render service');
			},
		};
		const container = mainWindow.document.createElement('div');
		const widget = disposables.add(new ProjectSwitcherWidget(
			instantiationService as never,
			{} as never,
			{
				createKey: () => ({ set: () => undefined }),
			} as unknown as IContextKeyService,
			{
				onDidChangeProjects: (
					listener: (projects: readonly ProjectRecord[]) => void
				) => {
					subscriptions.push('projects');
					return projectChanges.event(listener);
				},
				getProjects: () => new Promise<readonly ProjectRecord[]>(
					() => undefined
				),
				onDidChangeGitWorktreeTargets: (
					listener: (change: GitWorktreeTargetChange) => void
				) => {
					subscriptions.push('git-monitor');
					return gitChanges.event(listener);
				},
				setGitWorktreeTargets: async () => [],
				clearGitWorktreeTargets: async (consumerId: string) => {
					clearedGitConsumers.push(consumerId);
					throw clearError;
				},
			} as unknown as IProjectManagerService,
			{
				onDidChangeWorkspaceFolders: (listener: () => void) => {
					subscriptions.push('folders');
					return workspaceFolderChanges.event(listener);
				},
				onDidChangeWorkbenchState: (listener: () => void) => {
					subscriptions.push('workspace-state');
					return workspaceStateChanges.event(listener);
				},
				getWorkbenchState: () => WorkbenchState.EMPTY,
			} as unknown as IWorkspaceContextService,
			{} as unknown as INotificationService,
			commandService,
			{
				get: () => undefined,
				store: () => undefined,
			} as unknown as IStorageService,
			{ isOmniWindow: true } as IWorkbenchEnvironmentService,
			{
				onDidChangeState: (
					listener: (state: IHucodeHostedWorkspaceState) => void
				) => {
					subscriptions.push('shell-state');
					return shellStateChanges.event(listener);
				},
				setProjectSwitcherNavigationState: async () => undefined,
				setProjectSwitcherSectionOrder: async () => undefined,
				setHostedWorkbenchRestorePolicy: async () => undefined,
				getState: () =>
					new Promise<IHucodeHostedWorkspaceState>(() => undefined),
				getWorkbenchesWithBackups: async () => [],
			} as unknown as IHucodeShellControllerService,
			{
				onDidChangeFocus: (listener: (focused: boolean) => void) => {
					subscriptions.push('focus');
					return hostFocusChanges.event(listener);
				},
			} as unknown as IHostService,
			{ getUriLabel: () => '' } as never,
			{
				onDidChangeConfiguration: (
					listener: (event: IConfigurationChangeEvent) => void
				) => {
					subscriptions.push('configuration');
					return configurationChanges.event(listener);
				},
				getValue: (key: string) => {
					switch (key) {
						case LayoutSettings.MODERN_UI:
							return modernUI;
						case HUCODE_OMNI_SECTION_INDENT_SETTING:
							return configuredIndents.section;
						case HUCODE_OMNI_TREE_INDENT_SETTING:
							return configuredIndents.tree;
						default:
							return undefined;
					}
				},
			} as unknown as IConfigurationService,
			{ warn: (value: unknown) => warnings.push(value) } as never,
		));

		widget.render(container);
		widget.layout(420, 260);
		(container.querySelector(
			'.hucode-project-switcher-empty-button'
		) as HTMLButtonElement).click();

		assert.deepStrictEqual({
			containerClass: container.className,
			emptyMessage: container.querySelector(
				'.hucode-project-switcher-empty-message'
			)?.textContent,
			treeHidden: container.querySelector(
				'.hucode-project-switcher-tree'
			)?.classList.contains('hidden'),
			emptyHidden: container.querySelector(
				'.hucode-project-switcher-empty'
			)?.classList.contains('hidden'),
			treeRenderer: renderers[0] instanceof ProjectSwitcherRenderer,
			defaultWorkbenchHeight: treeDelegate?.getHeight(
				retainedWorkbenchItem()
			),
			defaultWorktreeHeight: treeDelegate?.getHeight(worktreeItem()),
			showInlineIcons: showInlineIcons?.(),
			treeDnd: treeOptions?.dnd instanceof ProjectSwitcherDragAndDrop,
			defaultIndent: treeOptions?.defaultIndent,
			paddingTop: treeOptions?.paddingTop,
			ariaLabel: treeOptions?.accessibilityProvider
				.getWidgetAriaLabel(),
			treeLayouts,
			commands,
		}, {
			containerClass: 'hucode-project-switcher-view',
			emptyMessage: 'No projects have been added yet.',
			treeHidden: true,
			emptyHidden: false,
			treeRenderer: true,
			defaultWorkbenchHeight: 44,
			defaultWorktreeHeight: 44,
			showInlineIcons: true,
			treeDnd: true,
			defaultIndent: 8,
			paddingTop: 0,
			ariaLabel: 'Workbenches and Projects',
			treeLayouts: [{ height: 260, width: 420 }],
			commands: ['hucode.projectSwitcher.addProject'],
		});
		assert.deepStrictEqual(subscriptions.toSorted(), [
			'configuration',
			'configuration',
			'focus',
			'folders',
			'git-monitor',
			'projects',
			'shell-state',
			'workspace-state',
		]);
		const gitConsumerId = Reflect.get(widget, 'gitMonitorConsumerId');
		assert.strictEqual(
			gitConsumerId,
			`project-switcher:window:${getWindowId(mainWindow)}`
		);

		const scheduledTimers = new Map<number, TimerHandler>();
		const scheduledTimerIds: number[] = [];
		const clearedTimerIds: number[] = [];
		let nextTimerId = 1;
		Reflect.set(widget, 'pointerInteractionWindow', {
			setTimeout: (handler: TimerHandler) => {
				const id = nextTimerId++;
				scheduledTimerIds.push(id);
				scheduledTimers.set(id, handler);
				return id;
			},
			clearTimeout: (id: number) => {
				clearedTimerIds.push(id);
				scheduledTimers.delete(id);
			},
		} as unknown as Window);
		const firstProjects = [projectRecord({ label: 'first' })];
		const latestProjects = [projectRecord({ label: 'latest' })];
		const flushedProjectLabels: Array<string | undefined> = [];
		const renderProjectsNow = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'renderProjectsNow'
		) as (this: object, projects: readonly ProjectRecord[]) => void;
		Reflect.set(widget, 'renderProjectsNow', (
			projects: readonly ProjectRecord[]
		) => {
			flushedProjectLabels.push(projects[0]?.label);
			renderProjectsNow.call(widget, projects);
		});
		const treeContainer = container.querySelector(
			'.hucode-project-switcher-tree'
		) as HTMLElement;
		assert.strictEqual(
			treeContainer.style.getPropertyValue(
				'--hucode-omni-section-indent-adjustment'
			),
			'-16px'
		);
		const row = mainWindow.document.createElement('button');
		treeContainer.appendChild(row);
		disposables.add(addDisposableListener(row, 'pointerdown', () => {
			Reflect.set(widget, 'projects', firstProjects);
			gitChanges.fire({ consumerId: gitConsumerId, observations: [] });
			Reflect.set(widget, 'projects', latestProjects);
			gitChanges.fire({ consumerId: gitConsumerId, observations: [] });
		}));
		const runScheduledTimer = () => {
			assert.strictEqual(scheduledTimers.size, 1);
			const [id, handler] = [...scheduledTimers][0];
			scheduledTimers.delete(id);
			assert.strictEqual(typeof handler, 'function');
			(handler as () => void)();
		};

		row.dispatchEvent(new PointerEvent('pointerdown', {
			bubbles: true,
			button: 0,
			isPrimary: true,
			pointerId: 7,
		}));
		assert.deepStrictEqual({
			treeSetChildrenCalls,
			flushedProjectLabels,
		}, {
			treeSetChildrenCalls: 0,
			flushedProjectLabels: [],
		});
		mainWindow.dispatchEvent(new PointerEvent('pointerup', {
			isPrimary: true,
			pointerId: 7,
		}));
		assert.deepStrictEqual({
			treeSetChildrenCalls,
			scheduledTimerIds,
			clearedTimerIds,
		}, {
			treeSetChildrenCalls: 0,
			scheduledTimerIds: [1],
			clearedTimerIds: [],
		});
		row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		assert.deepStrictEqual({
			treeSetChildrenCalls,
			scheduledTimerIds,
			clearedTimerIds,
			pendingTimerIds: [...scheduledTimers.keys()],
		}, {
			treeSetChildrenCalls: 0,
			scheduledTimerIds: [1, 2],
			clearedTimerIds: [1],
			pendingTimerIds: [2],
		});
		runScheduledTimer();
		assert.deepStrictEqual({
			treeSetChildrenCalls,
			flushedProjectLabels,
		}, {
			treeSetChildrenCalls: 1,
			flushedProjectLabels: ['latest'],
		});

		row.dispatchEvent(new PointerEvent('pointerdown', {
			bubbles: true,
			button: 0,
			isPrimary: true,
			pointerId: 8,
		}));
		mainWindow.dispatchEvent(new PointerEvent('pointercancel', {
			isPrimary: true,
			pointerId: 8,
		}));
		assert.strictEqual(treeSetChildrenCalls, 1);
		runScheduledTimer();
		assert.deepStrictEqual({
			treeSetChildrenCalls,
			flushedProjectLabels,
		}, {
			treeSetChildrenCalls: 2,
			flushedProjectLabels: ['latest', 'latest'],
		});

		modernUI = true;
		configurationChanges.fire({
			affectsConfiguration: (key: string) =>
				key === LayoutSettings.MODERN_UI,
		} as unknown as IConfigurationChangeEvent);
		assert.deepStrictEqual({
			treeOptionUpdates,
			sectionIndentAdjustment: treeContainer.style.getPropertyValue(
				'--hucode-omni-section-indent-adjustment'
			),
		}, {
			treeOptionUpdates: [{ paddingTop: 4 }],
			sectionIndentAdjustment: '-16px',
		});

		configuredIndents.section = 4;
		configurationChanges.fire({
			affectsConfiguration: (key: string) =>
				key === HUCODE_OMNI_SECTION_INDENT_SETTING,
		} as unknown as IConfigurationChangeEvent);
		assert.strictEqual(
			treeContainer.style.getPropertyValue(
				'--hucode-omni-section-indent-adjustment'
			),
			'-12px'
		);

		configuredIndents.tree = 16;
		configurationChanges.fire({
			affectsConfiguration: (key: string) =>
				key === HUCODE_OMNI_TREE_INDENT_SETTING,
		} as unknown as IConfigurationChangeEvent);
		assert.deepStrictEqual({
			treeOptionUpdates,
			sectionIndentAdjustment: treeContainer.style.getPropertyValue(
				'--hucode-omni-section-indent-adjustment'
			),
		}, {
			treeOptionUpdates: [{ paddingTop: 4 }, { indent: 16 }],
			sectionIndentAdjustment: '-20px',
		});

		widget.dispose();
		await timeout(0);
		assert.deepStrictEqual(clearedGitConsumers, [gitConsumerId]);
		assert.deepStrictEqual(unhandledRejections, []);
		assert.strictEqual(warnings.length, 1);
		assert.match(String(warnings[0]), /clear failed/);
	});

	test('accepts only valid project and worktree reorder boundaries', () => {
		const dragAndDrop = createDragAndDrop();
		const project = projectItem();
		const otherProject = projectItem({
			id: 'project:unpinned:project-2',
			handle: 'project:unpinned:project-2',
			projectId: 'project-2',
			rootPath: '/repo-2',
		});
		const main = worktreeItem({
			id: 'worktree:project-1:%2Frepo',
			handle: 'worktree:project-1:%2Frepo',
			worktreePath: '/repo',
			isMain: true,
		});
		const feature = worktreeItem();
		const sibling = worktreeItem({
			id: 'worktree:project-1:%2Frepo%2Fsibling',
			handle: 'worktree:project-1:%2Frepo%2Fsibling',
			worktreePath: '/repo/sibling',
			label: 'sibling',
		});

		assert.deepStrictEqual({
			projectBefore: dragAndDrop.onDragOver(
				new ElementsDragAndDropData([project]),
				otherProject,
				4,
				ListViewTargetSector.TOP,
				new DragEvent('dragover')
			),
			projectAfter: dragAndDrop.onDragOver(
				new ElementsDragAndDropData([project]),
				otherProject,
				4,
				ListViewTargetSector.BOTTOM,
				new DragEvent('dragover')
			),
			mainSource: dragAndDrop.onDragOver(
				new ElementsDragAndDropData([main]),
				feature,
				5,
				ListViewTargetSector.TOP,
				new DragEvent('dragover')
			),
			featureAfterMain: dragAndDrop.onDragOver(
				new ElementsDragAndDropData([feature]),
				main,
				5,
				ListViewTargetSector.TOP,
				new DragEvent('dragover')
			),
			featureAfterSibling: dragAndDrop.onDragOver(
				new ElementsDragAndDropData([feature]),
				sibling,
				6,
				ListViewTargetSector.BOTTOM,
				new DragEvent('dragover')
			),
		}, {
			projectBefore: {
				accept: true,
				effect: {
					type: ListDragOverEffectType.Move,
					position: ListDragOverEffectPosition.Before,
				},
				feedback: [4],
			},
			projectAfter: false,
			mainSource: false,
			featureAfterMain: {
				accept: true,
				effect: {
					type: ListDragOverEffectType.Move,
					position: ListDragOverEffectPosition.After,
				},
				feedback: [5],
			},
			featureAfterSibling: {
				accept: true,
				effect: {
					type: ListDragOverEffectType.Move,
					position: ListDragOverEffectPosition.After,
				},
				feedback: [6],
			},
		});
	});

	test('reports reorder failures without leaking a rejected drop', async () => {
		const errors: string[] = [];
		const dragAndDrop = createDragAndDrop({
			moveProject: async () => {
				throw new Error('move failed');
			},
			error: value => errors.push(String(value)),
		});

		await dragAndDrop.drop(
			new ElementsDragAndDropData([projectItem()]),
			undefined,
			undefined,
			ListViewTargetSector.BOTTOM,
			new DragEvent('drop')
		);

		assert.deepStrictEqual(errors, ['Error: move failed']);
	});

	test('moves a worktree before its drop target', async () => {
		const moves: Array<{
			projectId: string;
			source: string;
			before: string | undefined;
		}> = [];
		const source = worktreeItem();
		const target = worktreeItem({
			id: 'worktree:project-1:%2Frepo%2Fsibling',
			handle: 'worktree:project-1:%2Frepo%2Fsibling',
			worktreePath: '/repo/sibling',
			label: 'sibling',
		});
		const dragAndDrop = createDragAndDrop({
			projects: [projectRecord({
				worktrees: [
					worktreeRecord('/repo', 'repo', true),
					worktreeRecord(source.worktreePath, source.label),
					worktreeRecord(target.worktreePath, target.label),
				],
			})],
			moveWorktree: async (projectId, sourcePath, beforePath) => {
				moves.push({
					projectId,
					source: sourcePath,
					before: beforePath,
				});
			},
		});

		await dragAndDrop.drop(
			new ElementsDragAndDropData([source]),
			target,
			undefined,
			ListViewTargetSector.TOP,
			new DragEvent('drop')
		);

		assert.deepStrictEqual(moves, [{
			projectId: 'project-1',
			source: '/repo/feature',
			before: '/repo/sibling',
		}]);
	});

	test('moves a worktree after a middle drop target', async () => {
		const moves: Array<{
			projectId: string;
			source: string;
			before: string | undefined;
		}> = [];
		const source = worktreeItem();
		const target = worktreeItem({
			id: 'worktree:project-1:%2Frepo%2Fmiddle',
			handle: 'worktree:project-1:%2Frepo%2Fmiddle',
			worktreePath: '/repo/middle',
			label: 'middle',
		});
		const dragAndDrop = createDragAndDrop({
			projects: [projectRecord({
				worktrees: [
					worktreeRecord('/repo', 'repo', true),
					worktreeRecord(source.worktreePath, source.label),
					worktreeRecord(target.worktreePath, target.label),
					worktreeRecord('/repo/next', 'next'),
					worktreeRecord('/repo/last', 'last'),
				],
			})],
			moveWorktree: async (projectId, sourcePath, beforePath) => {
				moves.push({
					projectId,
					source: sourcePath,
					before: beforePath,
				});
			},
		});

		await dragAndDrop.drop(
			new ElementsDragAndDropData([source]),
			target,
			undefined,
			ListViewTargetSector.BOTTOM,
			new DragEvent('drop')
		);

		assert.deepStrictEqual(moves, [{
			projectId: 'project-1',
			source: '/repo/feature',
			before: '/repo/next',
		}]);
	});

	test('moves a worktree after the final drop target', async () => {
		const moves: Array<{
			projectId: string;
			source: string;
			before: string | undefined;
		}> = [];
		const source = worktreeItem();
		const target = worktreeItem({
			id: 'worktree:project-1:%2Frepo%2Flast',
			handle: 'worktree:project-1:%2Frepo%2Flast',
			worktreePath: '/repo/last',
			label: 'last',
		});
		const dragAndDrop = createDragAndDrop({
			projects: [projectRecord({
				worktrees: [
					worktreeRecord('/repo', 'repo', true),
					worktreeRecord(source.worktreePath, source.label),
					worktreeRecord('/repo/middle', 'middle'),
					worktreeRecord('/repo/next', 'next'),
					worktreeRecord(target.worktreePath, target.label),
				],
			})],
			moveWorktree: async (projectId, sourcePath, beforePath) => {
				moves.push({
					projectId,
					source: sourcePath,
					before: beforePath,
				});
			},
		});

		await dragAndDrop.drop(
			new ElementsDragAndDropData([source]),
			target,
			undefined,
			ListViewTargetSector.BOTTOM,
			new DragEvent('drop')
		);

		assert.deepStrictEqual(moves, [{
			projectId: 'project-1',
			source: '/repo/feature',
			before: undefined,
		}]);
	});

	test('reorders worktrees by the letter-case rule of the server', async () => {
		const drop = async (
			serverPathCaseSensitive: boolean,
			sourcePath: string,
			targetPath: string
		) => {
			const moves: (string | undefined)[][] = [];
			await createDragAndDrop({
				pathsEqual: createFolderPathComparer(
					webEnvironment(serverPathCaseSensitive)
				),
				projects: [projectRecord({
					worktrees: ['/repo/foo', '/repo/Foo', '/repo/bar'].map(
						path => worktreeRecord(path, path)
					),
				})],
				moveWorktree: async (_projectId, ...paths) => {
					moves.push(paths);
				},
			}).drop(
				new ElementsDragAndDropData([
					worktreeItem({ worktreePath: sourcePath }),
				]),
				worktreeItem({ worktreePath: targetPath }),
				undefined,
				ListViewTargetSector.BOTTOM,
				new DragEvent('drop')
			);
			return moves;
		};

		assert.deepStrictEqual({
			ontoCaseVariant: await drop(true, '/repo/foo', '/repo/Foo'),
			ontoSameFolder: await drop(false, '/repo/foo', '/repo/Foo'),
			ontoOtherSpelling: await drop(false, '/repo/foo', '/repo/BAR'),
		}, {
			ontoCaseVariant: [['/repo/foo', '/repo/bar']],
			ontoSameFolder: [],
			ontoOtherSpelling: [['/repo/foo', undefined]],
		});
	});

	test('splices a retained workbench around its target ordering', async () => {
		const moves: { id: string; beforeId: string | undefined }[] = [];
		const source = retainedWorkbenchItem({
			id: 'workbench:c',
			handle: 'workbench:c',
			retainedWorkbenchId: 'c',
			worktreePath: '/c',
			label: 'C',
			order: 2,
		});
		const target = retainedWorkbenchItem({
			id: 'workbench:a',
			handle: 'workbench:a',
			retainedWorkbenchId: 'a',
			worktreePath: '/a',
			label: 'A',
		});
		const dragAndDrop = createDragAndDrop({
			windowState: {
				...hostedState(),
				retainedWorkbenches: [
					retainedRecord('a', '/a', 0),
					{ ...retainedRecord('session', '/session', 1), sessionOnly: true },
					retainedRecord('b', '/b', 2),
					retainedRecord('c', '/c', 3),
				],
			},
			moveRetainedWorkbench: async (id, beforeId) => {
				moves.push({ id, beforeId });
			},
		});

		await dragAndDrop.drop(
			new ElementsDragAndDropData([source]),
			target,
			undefined,
			ListViewTargetSector.TOP,
			new DragEvent('drop')
		);

		await dragAndDrop.drop(
			new ElementsDragAndDropData([source]),
			target,
			undefined,
			ListViewTargetSector.BOTTOM,
			new DragEvent('drop')
		);

		assert.deepStrictEqual(moves, [
			{ id: 'c', beforeId: 'a' },
			{ id: 'c', beforeId: 'b' },
		]);
		const session = retainedWorkbenchItem({ isSessionOnly: true });
		assert.strictEqual(dragAndDrop.getDragURI(session), null);
		for (const [dragged, dropped] of [[session, target], [source, session]]) {
			assert.strictEqual(dragAndDrop.onDragOver(
				new ElementsDragAndDropData([dragged]), dropped, 0,
				ListViewTargetSector.BOTTOM, new DragEvent('dragover')
			), false);
			await dragAndDrop.drop(new ElementsDragAndDropData([dragged]),
				dropped, 0, ListViewTargetSector.BOTTOM, new DragEvent('drop'));
		}
		assert.strictEqual(moves.length, 2);
	});

	test('prefers keyboard focus over stale tree selection', () => {
		const focused = worktreeItem();
		const selected = retainedWorkbenchItem();
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			tree: {
				getFocus: () => [focused],
				getSelection: () => [selected],
			},
			environmentService: { isOmniWindow: true },
		});

		assert.deepStrictEqual(
			ProjectSwitcherWidget.prototype.getSelectionTarget.call(host),
			{ projectId: 'project-1', worktreePath: '/repo/feature' }
		);
	});

	/** Renders an Omni widget over a stub tree and returns its open emitter. */
	function renderOmniRowOpenWidget(options: {
		readonly focused: ProjectSwitcherItem;
		readonly calls: string[];
		readonly openError?: Error;
		readonly onOpened?: () => void;
		readonly onError?: INotificationService['error'];
		readonly onWarning?: INotificationService['warn'];
	}): Emitter<{ readonly element: ProjectSwitcherItem }> {
		const didOpen = disposables.add(new Emitter<{
			readonly element: ProjectSwitcherItem;
		}>());
		const services = disposables.add(new TestInstantiationService());
		services.stubInstance(ProjectSwitcherRenderer, {});
		services.stubInstance(ProjectSwitcherDragAndDrop, {});
		services.stubInstance(WorkbenchObjectTree, {
			contextKeyService: {
				createKey: () => ({ set: () => undefined }),
			},
			onDidChangeSelection: Event.None,
			onDidChangeFocus: Event.None,
			onDidChangeCollapseState: Event.None,
			onContextMenu: Event.None,
			onDidOpen: didOpen.event,
			getFocus: () => [options.focused],
			getSelection: () => [options.focused],
			dispose: () => undefined,
		} as unknown as WorkbenchObjectTree<unknown, void>);
		const widget = disposables.add(new ProjectSwitcherWidget(
			services,
			{} as never,
			{
				createKey: () => ({ set: () => undefined }),
			} as unknown as IContextKeyService,
			{
				onDidChangeProjects: Event.None,
				onDidChangeGitWorktreeTargets: Event.None,
				clearGitWorktreeTargets: async () => undefined,
				getProjects: () => new Promise<readonly ProjectRecord[]>(
					() => undefined
				),
				setLastActiveWorktree: async (
					projectId: string,
					worktreePath: string
				) => {
					options.calls.push(
						`setLastActive:${projectId}:${worktreePath}`
					);
				},
			} as unknown as IProjectManagerService,
			{
				onDidChangeWorkspaceFolders: Event.None,
				onDidChangeWorkbenchState: Event.None,
				getWorkbenchState: () => WorkbenchState.EMPTY,
			} as unknown as IWorkspaceContextService,
			{
				error: options.onError ?? (error => assert.fail(String(error))),
				warn: options.onWarning,
			} as Partial<INotificationService> as INotificationService,
			{
				executeCommand: async (id: string) => {
					options.calls.push(`command:${id}`);
				},
			} as unknown as ICommandService,
			{
				get: () => undefined,
				store: () => undefined,
			} as unknown as IStorageService,
			{ isOmniWindow: true } as IWorkbenchEnvironmentService,
			{
				onDidChangeState: Event.None,
				setProjectSwitcherNavigationState: async () => undefined,
				setProjectSwitcherSectionOrder: async () => undefined,
				setHostedWorkbenchRestorePolicy: async () => undefined,
				getState: () => new Promise<IHucodeHostedWorkspaceState>(
					() => undefined
				),
				focusNormalWindowByPath: async () => false,
				openWorkspace: async (path: string, projectId?: string) => {
					options.calls.push(`openWorkspace:${path}:${projectId}`);
					if (options.openError) {
						throw options.openError;
					}
					return hostedState();
				},
				focusWorkspace: async () => {
					options.calls.push('focusWorkspace');
					options.onOpened?.();
				},
			} as unknown as IHucodeShellControllerService,
			{ onDidChangeFocus: Event.None } as unknown as IHostService,
			{} as never,
			{
				onDidChangeConfiguration: Event.None,
				getValue: () => undefined,
			} as unknown as IConfigurationService,
			{ warn: () => undefined } as never,
		));
		widget.render(mainWindow.document.createElement('div'));
		return didOpen;
	}

	test('opens the clicked row while the tree focus is on another row',
		async () => {
			const alpha = worktreeItem({ worktreePath: '/repo/alpha' });
			const bravo = worktreeItem({ worktreePath: '/repo/bravo' });
			const separator: ProjectSwitcherItem = {
				id: 'separator',
				handle: 'separator',
				kind: 'separator',
				label: '',
				contextValue: '',
			};
			const calls: string[] = [];
			const finished = new DeferredPromise<void>();
			const didOpen = renderOmniRowOpenWidget({
				focused: alpha,
				calls,
				onOpened: () => finished.complete(),
			});

			didOpen.fire({ element: separator });
			didOpen.fire({ element: bravo });
			await finished.p;

			assert.deepStrictEqual(calls, [
				'openWorkspace:/repo/bravo:project-1',
				'setLastActive:project-1:/repo/bravo',
				'focusWorkspace',
			]);
		});

	test('shows an error when a row cannot be opened', async () => {
		const bravo = worktreeItem({
			label: 'Bravo',
			worktreePath: '/repo/bravo',
		});
		const calls: string[] = [];
		const notified = new DeferredPromise<unknown>();
		const didOpen = renderOmniRowOpenWidget({
			focused: bravo,
			calls,
			openError: new Error('The folder is missing.'),
			onError: message => { notified.complete(message); },
		});

		didOpen.fire({ element: bravo });

		assert.strictEqual(
			await notified.p,
			`Could not open 'Bravo': The folder is missing.`
		);
		assert.deepStrictEqual(calls, ['openWorkspace:/repo/bravo:project-1']);
	});

	test('names a folder that cannot be added as a workbench', async () => {
		const errors: unknown[] = [];
		const calls: string[] = [];
		const services = new Map<unknown, unknown>([
			[IFileDialogService, {
				showOpenDialog: async () => [URI.file('/tmp/gone')],
			}],
			[IWorkbenchEnvironmentService, {}],
			[IProjectManagerService, {
				getProjects: async () => [],
				setLastActiveWorktree: async () => undefined,
			}],
			[IHucodeShellControllerService, {
				focusHostedWorkspaceByPath: async () => false,
				focusNormalWindowByPath: async () => false,
				retainAndOpenWorkbench: async (folder: UriComponents) => {
					calls.push(`retainAndOpenWorkbench:${folder.path}`);
					throw new Error('The folder is missing.');
				},
				focusWorkspace: async () => { calls.push('focusWorkspace'); },
			}],
			[INotificationService, {
				error: (message: unknown) => { errors.push(message); },
			}],
		]);

		await CommandsRegistry.getCommand(ADD_WORKBENCH_COMMAND_ID)!.handler({
			get: (service: unknown) => services.get(service),
		} as ServicesAccessor);

		assert.deepStrictEqual({ calls, errors }, {
			calls: ['retainAndOpenWorkbench:/tmp/gone'],
			errors: [`Could not open 'gone': The folder is missing.`],
		});
	});

	test('does not report an added workbench that cannot be focused as failed', async () => {
		const notifications: unknown[] = [];
		const calls: string[] = [];
		const services = new Map<unknown, unknown>([
			[IFileDialogService, {
				showOpenDialog: async () => [URI.file('/repo/scratch')],
			}],
			[IWorkbenchEnvironmentService, {}],
			[IProjectManagerService, {
				getProjects: async () => [],
				setLastActiveWorktree: async () => undefined,
			}],
			[IHucodeShellControllerService, {
				focusHostedWorkspaceByPath: async () => false,
				focusNormalWindowByPath: async () => { throw new Error('No reply.'); },
				retainAndOpenWorkbench: async (folder: UriComponents) => {
					calls.push(`retainAndOpenWorkbench:${folder.path}`);
				},
				focusWorkspace: async () => { throw new Error('No reply.'); },
			}],
			[INotificationService, {
				error: (message: unknown) => { notifications.push(message); },
				warn: (message: unknown) => { notifications.push(message); },
			}],
		]);
		const logged: string[] = [];
		const originalHandler = errorHandler.getUnexpectedErrorHandler();
		errorHandler.setUnexpectedErrorHandler(error => logged.push(error.message));
		try {
			await CommandsRegistry.getCommand(ADD_WORKBENCH_COMMAND_ID)!.handler({
				get: (service: unknown) => services.get(service),
			} as ServicesAccessor);
		} finally {
			errorHandler.setUnexpectedErrorHandler(originalHandler);
		}

		assert.deepStrictEqual({ calls, notifications, logged }, {
			calls: ['retainAndOpenWorkbench:/repo/scratch'],
			notifications: [],
			logged: ['No reply.', 'No reply.'],
		});
	});

	test('warns about unsaved edits before removing a worktree in Omni only',
		async () => {
			const warned: Record<string, boolean> = {};
			for (const isOmniWindow of [true, false]) {
				const services = new Map<unknown, unknown>([
					[IProjectManagerService, {
						getProjects: async () => [projectRecord()],
						getWorktreeStatus: async () => ({
							fingerprint: 'clean',
							totalCount: 0,
							entries: [],
							omittedCount: 0,
						}),
					}],
					[IDialogService, {
						prompt: async (prompt: IPrompt<unknown>) => {
							assert.ok(typeof prompt.custom === 'object');
							warned[isOmniWindow ? 'omni' : 'regular'] =
								/unsaved edits/.test(prompt.custom
									.markdownDetails![0].markdown.value);
							return {};
						},
					}],
					[INotificationService, {
						error: (message: unknown) => assert.fail(String(message)),
					}],
					[IWorkspaceContextService, {
						getWorkbenchState: () => WorkbenchState.EMPTY,
					}],
					[ILogService, {}],
					[IWorkbenchEnvironmentService, { isOmniWindow }],
					[IHucodeShellControllerService, {
						getState: async () => hostedStateWithInstance({
							worktreePath: '/repo/previous',
							hasUnsavedEdits: true,
						}),
					}],
				]);
				await CommandsRegistry.getCommand(
					'hucode.projectSwitcher.removeWorktree'
				)!.handler({
					get: (service: unknown) => services.get(service),
				} as ServicesAccessor, {
					$treeItemHandle:
						encodeWorktreeHandle('project-1', '/repo/previous'),
				});
			}

			assert.deepStrictEqual(warned, { omni: true, regular: false });
		});

	test('does not report an open whose reply timed out as failed', async () => {
		const bravo = worktreeItem({
			label: 'Bravo',
			worktreePath: '/repo/bravo',
		});
		const notified = new DeferredPromise<unknown>();
		const didOpen = renderOmniRowOpenWidget({
			focused: bravo,
			calls: [],
			openError: new HucodeShellControllerTimeoutError(),
			onWarning: message => { notified.complete(message); },
		});

		didOpen.fire({ element: bravo });

		assert.strictEqual(
			await notified.p,
			`Opening 'Bravo' is taking longer than expected.`
		);
	});

	test('keeps Enter and Space on an inline action away from the tree', () => {
		const renderer = new ProjectSwitcherRenderer(
			() => 'compact',
			() => true,
			async () => undefined,
			{ executeCommand: async () => undefined } as unknown as ICommandService
		);
		const container = mainWindow.document.createElement('div');
		const template = renderer.renderTemplate(container);
		const events: string[] = [];
		container.addEventListener('keydown', event =>
			events.push(`tree:${event.key}`));
		const prevented = ['Enter', ' ', 'ArrowDown'].map(key => {
			const event = new KeyboardEvent('keydown', {
				key, bubbles: true, cancelable: true,
			});
			template.trailingAction.button.dispatchEvent(event);
			return event.defaultPrevented;
		});

		// The browser activates the button from an unprevented Enter or Space.
		assert.deepStrictEqual({ events, prevented }, {
			events: ['tree:ArrowDown'],
			prevented: [false, false, false],
		});
		renderer.disposeTemplate(template);
	});

	test('routes both context-menu unload actions through the sidebar handler',
		async () => {
			const unloadedItems: ProjectSwitcherItem[] = [];
			const worktree = worktreeItem({ hostedWorkbenchState: 'loaded' });
			const workbench = retainedWorkbenchItem({
				desiredState: 'loaded',
				hostedWorkbenchState: 'loaded',
			});
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				getHostedWorkbenchInstance: (path: string) => ({
					instanceId: path === worktree.worktreePath
						? 'worktree-instance'
						: 'workbench-instance',
					worktreePath: path,
					state: 'loaded',
					visible: false,
					focused: false,
				}),
				unloadFromSidebar: async (item: ProjectSwitcherItem) => {
					unloadedItems.push(item);
				},
				commandService: {
					executeCommand: async () => {
						assert.fail('context unload bypassed the sidebar handler');
					},
				},
				hostService: {},
				shellService: {},
				projectManagerService: {},
				notificationService: {},
			});
			const getContextActions = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'getContextActions'
			) as (this: object, item: ProjectSwitcherItem) => readonly {
				readonly id: string;
				run(): Promise<void>;
			}[];

			for (const [item, actionId] of [
				[worktree, 'hucode.projectSwitcher.unloadWorktree'],
				[workbench, 'hucode.projectSwitcher.unloadWorkbench'],
			] as const) {
				const action = getContextActions.call(host, item).find(candidate =>
					candidate.id === actionId
				);
				assert.ok(action, `missing ${actionId} context action`);
				await action.run();
			}

			assert.deepStrictEqual(unloadedItems, [worktree, workbench]);
		});

	test('offers Reload above Suspend for loaded rows and targets that workbench',
		async () => {
			const calls: string[] = [];
			const errors: unknown[] = [];
			const states = [
				'active', 'loaded', 'loading', 'dormant', 'crashed', undefined,
			] as const;
			const getContextActions = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'getContextActions'
			) as (this: object, item: ProjectSwitcherItem) => readonly {
				readonly label: string;
				run(): Promise<void>;
			}[];
			const offered: Record<string, string[]> = {};
			for (const state of states) {
				const instanceId = state && `instance-${state}`;
				const host = prototypeHost(ProjectSwitcherWidget.prototype, {
					getHostedWorkbenchInstance: () => state && {
						instanceId,
						worktreePath: '/repo/feature',
						state,
						visible: false,
						focused: false,
					},
					shellService: {
						reloadWorkspace: async (id?: string) => {
							calls.push(`${state}:${id}`);
							throw new Error('shell is gone');
						},
					},
					notificationService: {
						error: (error: unknown) => errors.push(error),
					},
				});
				for (const [name, item] of Object.entries({
					worktree: worktreeItem(),
					missing: worktreeItem({ missingGitWorktree: true }),
					workbench: retainedWorkbenchItem({
						hostedWorkbenchInstanceId: instanceId,
						hostedWorkbenchState: state ?? 'unloaded',
					}),
				})) {
					const actions = getContextActions.call(host, item);
					const index = actions.findIndex(
						action => action.label.startsWith('Reload'));
					if (index < 0) {
						continue;
					}
					offered[`${name} ${state}`] = actions
						.slice(index, index + 2).map(action => action.label);
					await actions[index].run();
				}
			}

			assert.deepStrictEqual({ offered, calls, errors }, {
				offered: {
					'worktree active': ['Reload', 'Suspend Worktree'],
					'workbench active': ['Reload Workbench', 'Suspend Workbench'],
					'worktree loaded': ['Reload', 'Suspend Worktree'],
					'workbench loaded': ['Reload Workbench', 'Suspend Workbench'],
				},
				calls: [
					'active:instance-active',
					'active:instance-active',
					'loaded:instance-loaded',
					'loaded:instance-loaded',
				],
				errors: new Array(4).fill('shell is gone'),
			});
		});

	test('opens the context-menu worktree in a new window, not the focused row',
		async () => {
			const alpha = worktreeItem({ worktreePath: '/repo/alpha' });
			const bravo = worktreeItem({ worktreePath: '/repo/bravo' });
			const calls: string[] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				tree: { getFocus: () => [alpha], getSelection: () => [alpha] },
				getHostedWorkbenchInstance: () => undefined,
				commandService: {
					executeCommand: async (id: string) => {
						calls.push(`command:${id}`);
					},
				},
				hostService: {},
				shellService: {
					getFolderPathToOpen: async (path: string) => path,
					prepareWorkspaceForStandaloneOpen: async (
						request: { readonly folderUri: UriComponents }
					) => {
						calls.push(`prepare:${request.folderUri.path}`);
						return 'opened';
					},
				},
				projectManagerService: {
					setLastActiveWorktree: async (
						projectId: string,
						worktreePath: string
					) => {
						calls.push(`setLastActive:${projectId}:${worktreePath}`);
					},
				},
				notificationService: {},
			});
			const getContextActions = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'getContextActions'
			) as (this: object, item: ProjectSwitcherItem) => readonly {
				readonly id: string;
				run(): Promise<void>;
			}[];

			const action = getContextActions.call(host, bravo).find(candidate =>
				candidate.id === OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID
			);
			assert.ok(action);
			await action.run();

			assert.deepStrictEqual(calls, [
				'prepare:/repo/bravo',
				'setLastActive:project-1:/repo/bravo',
			]);
		});

	test('persists user project collapse changes outside tree synchronization', () => {
		const collapsedProjectIds = new Set<string>();
		const savedStates: string[][] = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			collapsedProjectIds,
			isSynchronizingTree: true,
			saveState: () => savedStates.push([...collapsedProjectIds]),
		}) as unknown as {
			isSynchronizingTree: boolean;
			handleProjectCollapseChange(
				item: ProjectSwitcherProjectItem,
				collapsed: boolean
			): void;
		};
		const project = projectItem();

		host.handleProjectCollapseChange(project, true);
		host.isSynchronizingTree = false;
		host.handleProjectCollapseChange(project, true);
		host.handleProjectCollapseChange(project, true);
		host.handleProjectCollapseChange(project, false);

		assert.deepStrictEqual(savedStates, [
			[project.id],
			[],
		]);
	});

	test('keeps the active worktree hidden under a collapsed project', async () => {
		const selected: ProjectSwitcherItem[][] = [];
		const focused: ProjectSwitcherItem[][] = [];
		let reveals = 0;
		const project = projectItem();
		const current = worktreeItem({ isActive: true });
		const itemsById = new Map<string, ProjectSwitcherItem>([
			[project.id, project],
			[current.id, current],
		]);
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			itemsById,
			collapsedOmniSections: new Set<string>(),
			environmentService: { isOmniWindow: true },
			omniHostedWorkspaceState: {
				activeInstanceId: 'instance-1',
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				instances: [{
					instanceId: 'instance-1',
					worktreePath: current.worktreePath,
				}],
			},
			tree: {
				hasElement: () => true,
				isCollapsed: (item: ProjectSwitcherItem) => item === project,
				reveal: async () => { reveals++; },
				setSelection: (items: ProjectSwitcherItem[]) =>
					selected.push(items),
				setFocus: (items: ProjectSwitcherItem[]) => focused.push(items),
			},
			viewItemContext: { set: () => undefined },
		}) as unknown as {
			updateCurrentWorktreeSelection(
				options: { reveal: boolean }
			): Promise<void>;
		};

		await host.updateCurrentWorktreeSelection({ reveal: true });

		assert.deepStrictEqual({ reveals, selected, focused }, {
			reveals: 0,
			selected: [[current]],
			focused: [[current]],
		});
	});

	test('reveals the active worktree outside the Omni shell', async () => {
		const expanded: ProjectSwitcherItem[] = [];
		const revealed: ProjectSwitcherItem[] = [];
		const project = projectItem();
		const current = worktreeItem({ isActive: true });
		const collapsedProjectIds = new Set([project.id]);
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			itemsById: new Map<string, ProjectSwitcherItem>([
				[project.id, project],
				[current.id, current],
			]),
			collapsedProjectIds,
			collapsedOmniSections: new Set<string>(),
			environmentService: { isOmniWindow: false },
			getActiveWorktreePath: () => current.worktreePath,
			tree: {
				hasElement: () => true,
				expand: (item: ProjectSwitcherItem) => expanded.push(item),
				reveal: async (item: ProjectSwitcherItem) => {
					revealed.push(item);
				},
				setSelection: () => undefined,
				setFocus: () => undefined,
			},
			viewItemContext: { set: () => undefined },
		}) as unknown as {
			updateCurrentWorktreeSelection(
				options: { reveal: boolean }
			): Promise<void>;
		};

		await host.updateCurrentWorktreeSelection({ reveal: true });

		assert.deepStrictEqual({
			expanded,
			revealed,
			collapsedProjectIds: [...collapsedProjectIds],
		}, {
			expanded: [project],
			revealed: [current],
			collapsedProjectIds: [],
		});
	});

	test('moves tree focus off a keyboard user only when the active row changes',
		async () => {
			const current = worktreeItem({ isActive: true });
			const navigated = worktreeItem({ worktreePath: '/repo/other' });
			const treeContainer = mainWindow.document.createElement('div');
			treeContainer.tabIndex = 0;
			mainWindow.document.body.append(treeContainer);
			disposables.add(toDisposable(() => treeContainer.remove()));
			const update = async (options: {
				readonly reveal: boolean;
				readonly domFocused: boolean;
				readonly focus: ProjectSwitcherItem[];
				readonly hasActive?: boolean;
			}) => {
				if (options.domFocused) {
					treeContainer.focus();
				} else {
					treeContainer.blur();
				}
				let focus = options.focus;
				let selection: ProjectSwitcherItem[] = [navigated];
				const host = prototypeHost(ProjectSwitcherWidget.prototype, {
					itemsById: new Map([[current.id, current]]),
					collapsedOmniSections: new Set<string>(),
					environmentService: { isOmniWindow: true },
					treeContainer,
					getActiveWorktreePath: () => options.hasActive === false
						? undefined
						: current.worktreePath,
					tree: {
						hasElement: () => true,
						reveal: async () => undefined,
						getFocus: () => focus,
						setSelection: (items: ProjectSwitcherItem[]) => {
							selection = items;
						},
						setFocus: (items: ProjectSwitcherItem[]) => {
							focus = items;
						},
					},
					viewItemContext: { set: () => undefined },
				}) as unknown as {
					updateCurrentWorktreeSelection(
						options: { reveal: boolean }
					): Promise<void>;
				};
				await host.updateCurrentWorktreeSelection(options);
				return { focus, selection };
			};
			const focus = [navigated];

			assert.deepStrictEqual({
				refresh: await update({ reveal: false, domFocused: true, focus }),
				refreshWithoutActive: await update({
					reveal: false, domFocused: true, focus, hasActive: false,
				}),
				refreshWithoutTreeFocus: await update({
					reveal: false, domFocused: true, focus: [],
				}),
				refreshWhileUnfocused: await update({
					reveal: false, domFocused: false, focus,
				}),
				activeRowChanged: await update({
					reveal: true, domFocused: true, focus,
				}),
			}, {
				refresh: { focus, selection: [current] },
				refreshWithoutActive: { focus, selection: [] },
				refreshWithoutTreeFocus: {
					focus: [current], selection: [current],
				},
				refreshWhileUnfocused: {
					focus: [current], selection: [current],
				},
				activeRowChanged: { focus: [current], selection: [current] },
			});
		}
	);

	test('does not select an item after an asynchronous reveal is superseded', async () => {
		const selected: ProjectSwitcherItem[][] = [];
		const focused: ProjectSwitcherItem[][] = [];
		const current = worktreeItem({ isActive: true });
		const replacement = worktreeItem({
			id: current.id,
			handle: current.handle,
			isActive: true,
		});
		const initialItems = new Map([[current.id, current]]);
		const replacementItems = new Map([[replacement.id, replacement]]);
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			itemsById: initialItems,
			collapsedOmniSections: new Set<string>(),
			environmentService: { isOmniWindow: true },
			omniHostedWorkspaceState: {
				activeInstanceId: 'instance-1',
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				instances: [{
					instanceId: 'instance-1',
					worktreePath: current.worktreePath,
				}],
			},
			tree: {
				hasElement: () => true,
				reveal: async () => {
					host.itemsById = replacementItems;
				},
				setSelection: (items: ProjectSwitcherItem[]) =>
					selected.push(items),
				setFocus: (items: ProjectSwitcherItem[]) => focused.push(items),
			},
			viewItemContext: { set: () => undefined },
		}) as {
			itemsById: Map<string, ProjectSwitcherItem>;
		};
		const updateSelection = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'updateCurrentWorktreeSelection'
		) as (
			this: object,
			options: { reveal: boolean }
		) => Promise<void>;

		await updateSelection.call(host, { reveal: true });

		assert.deepStrictEqual({ selected, focused }, {
			selected: [],
			focused: [],
		});
	});

	test('drops a history entry whose folder is missing', async () => {
		const errors: unknown[] = [];
		const opened: string[] = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			worktreeNavigationHistory: [
				'/repo/a', '/repo/c', '/repo/missing', '/repo/c', '/repo/d',
			].map(worktreePath => ({ projectId: 'project-1', worktreePath })),
			worktreeNavigationIndex: 3,
			hasSeededNavigationHistory: true,
			getActiveSelectionTarget: () => ({
				projectId: 'project-1',
				worktreePath: '/repo/c',
			}),
			projects: [projectRecord()],
			isNavigatingWorktreeHistory: false,
			projectManagerService: {
				getProjects: async () => [projectRecord()],
				setLastActiveWorktree: async () => undefined,
			},
			environmentService: { isOmniWindow: true },
			shellService: {
				focusHostedWorkspaceByPath: async () => false,
				focusNormalWindowByPath: async () => false,
				setProjectSwitcherNavigationState: async () => undefined,
				focusWorkspace: async () => undefined,
				openWorkspace: async (path: string) => {
					opened.push(path);
					if (path === '/repo/missing') {
						// As it arrives over IPC, without its class.
						const { name, message } =
							createHucodeWorkspaceUnavailableError(path);
						throw Object.assign(new Error(message), { name });
					}
				},
			},
			hostService: {},
			notificationService: { error: (value: unknown) => errors.push(value) },
			canGoBackContext: { set: () => undefined },
			canGoForwardContext: { set: () => undefined },
		}) as unknown as {
			goBack(): Promise<void>;
			recordActiveWorktree(projects: readonly ProjectRecord[]): void;
		};

		await host.goBack();
		// Publishing the navigation state makes the shell emit a state change,
		// which records the workbench that is still active.
		host.recordActiveWorktree([projectRecord()]);
		await host.goBack();

		assert.deepStrictEqual({
			opened,
			errors,
			history: (Reflect.get(host, 'worktreeNavigationHistory') as
				{ worktreePath: string }[]).map(target => target.worktreePath),
			index: Reflect.get(host, 'worktreeNavigationIndex'),
		}, {
			opened: ['/repo/missing', '/repo/a'],
			errors: [`The folder is missing or unavailable: '/repo/missing'`],
			history: ['/repo/a', '/repo/c', '/repo/d'],
			index: 0,
		});
	});

	test('keeps history position and reports a failed navigation', async () => {
		const errors: string[] = [];
		const contexts: Array<{
			readonly key: 'back' | 'forward';
			readonly value: boolean;
		}> = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			worktreeNavigationHistory: [
				{ projectId: 'project-1', worktreePath: '/repo/previous' },
				{ projectId: 'project-1', worktreePath: '/repo/current' },
			],
			worktreeNavigationIndex: 1,
			projects: [projectRecord()],
			isNavigatingWorktreeHistory: false,
			projectManagerService: {
				getProjects: async () => [projectRecord()],
				setLastActiveWorktree: async () => undefined,
			},
			environmentService: {
				isOmniWindow: false,
				isHostedOmniWorkspace: false,
			},
			shellService: {},
			hostService: {
				openWindow: async () => {
					throw new Error('open failed');
				},
			},
			notificationService: {
				error: (value: unknown) => errors.push(String(value)),
			},
			canGoBackContext: {
				set: (back: boolean) => {
					contexts.push({ key: 'back', value: back });
				},
			},
			canGoForwardContext: {
				set: (forward: boolean) => {
					contexts.push({ key: 'forward', value: forward });
				},
			},
		});
		const navigate = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'navigateWorktreeHistory'
		) as (this: object, delta: -1 | 1) => Promise<void>;

		await navigate.call(host, -1);

		assert.deepStrictEqual({
			index: Reflect.get(host, 'worktreeNavigationIndex'),
			navigating: Reflect.get(host, 'isNavigatingWorktreeHistory'),
			errors,
			contexts,
		}, {
			index: 1,
			navigating: false,
			errors: ['open failed'],
			contexts: [
				{ key: 'back', value: true },
				{ key: 'forward', value: false },
			],
		});
	});

	test('advances history after a successful navigation', async () => {
		const opens: string[] = [];
		const contexts: Array<{
			readonly key: 'back' | 'forward';
			readonly value: boolean;
		}> = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			worktreeNavigationHistory: [
				{ projectId: 'project-1', worktreePath: '/repo/previous' },
				{ projectId: 'project-1', worktreePath: '/repo/current' },
			],
			worktreeNavigationIndex: 1,
			projects: [projectRecord()],
			isNavigatingWorktreeHistory: false,
			projectManagerService: {
				getProjects: async () => [projectRecord()],
				setLastActiveWorktree: async () => undefined,
			},
			environmentService: {
				isOmniWindow: false,
				isHostedOmniWorkspace: false,
			},
			shellService: {},
			hostService: {
				openWindow: async (
					openables: readonly { folderUri?: URI }[]
				) => {
					opens.push(openables[0].folderUri?.fsPath ?? '');
				},
			},
			notificationService: {
				error: () => {
					throw new Error('unexpected navigation error');
				},
			},
			canGoBackContext: {
				set: (back: boolean) => {
					contexts.push({ key: 'back', value: back });
				},
			},
			canGoForwardContext: {
				set: (forward: boolean) => {
					contexts.push({ key: 'forward', value: forward });
				},
			},
		});
		const navigate = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'navigateWorktreeHistory'
		) as (this: object, delta: -1 | 1) => Promise<void>;

		await navigate.call(host, -1);

		assert.deepStrictEqual({
			index: Reflect.get(host, 'worktreeNavigationIndex'),
			navigating: Reflect.get(host, 'isNavigatingWorktreeHistory'),
			opens,
			contexts,
		}, {
			index: 0,
			navigating: false,
			opens: ['/repo/previous'],
			contexts: [
				{ key: 'back', value: false },
				{ key: 'forward', value: true },
			],
		});
	});

	test('seeds deduplicated history by recency before the active target', () => {
		const project = projectRecord({
			worktrees: [
				worktreeRecord('/repo/previous', 'previous', false, 10),
				worktreeRecord('/repo/current', 'current', true, 20),
			],
		});
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			hasSeededNavigationHistory: false,
			worktreeNavigationHistory: [],
			worktreeNavigationIndex: -1,
			omniHostedWorkspaceState: {
				...hostedState(),
				retainedWorkbenches: [
					retainedRecord('scratch', '/scratch', 0, 12),
					retainedRecord('duplicate', '/repo/previous', 1, 15),
				],
			},
			canGoBackContext: { set: () => undefined },
			canGoForwardContext: { set: () => undefined },
			environmentService: { isOmniWindow: false },
		});
		const seedHistory = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'seedNavigationHistory'
		) as (
			this: object,
			projects: readonly ProjectRecord[],
			activeTarget: { projectId?: string; worktreePath: string }
		) => void;

		seedHistory.call(host, [project], {
			projectId: 'project-1',
			worktreePath: '/repo/current',
		});

		assert.deepStrictEqual({
			seeded: Reflect.get(host, 'hasSeededNavigationHistory'),
			history: Reflect.get(host, 'worktreeNavigationHistory'),
			index: Reflect.get(host, 'worktreeNavigationIndex'),
		}, {
			seeded: true,
			history: [
				{ projectId: undefined, worktreePath: '/scratch' },
				{
					projectId: 'project-1',
					worktreePath: '/repo/previous',
				},
				{
					projectId: 'project-1',
					worktreePath: '/repo/current',
				},
			],
			index: 2,
		});
	});

	test('deduplicates active history entries while enforcing its limit', () => {
		const history = Array.from({ length: 100 }, (_value, index) => ({
			worktreePath: `/old-${index}`,
		}));
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			isNavigatingWorktreeHistory: false,
			hasSeededNavigationHistory: true,
			worktreeNavigationHistory: history,
			worktreeNavigationIndex: history.length - 1,
			getActiveSelectionTarget: () => ({ worktreePath: '/new' }),
			canGoBackContext: { set: () => undefined },
			canGoForwardContext: { set: () => undefined },
			environmentService: { isOmniWindow: false },
		});
		const recordHistory = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'recordActiveWorktree'
		) as (this: object, projects: readonly ProjectRecord[]) => void;

		recordHistory.call(host, []);
		recordHistory.call(host, []);
		const recorded = Reflect.get(
			host,
			'worktreeNavigationHistory'
		) as Array<{ worktreePath: string }>;

		assert.deepStrictEqual({
			length: recorded.length,
			first: recorded[0],
			last: recorded.at(-1),
			index: Reflect.get(host, 'worktreeNavigationIndex'),
			newCount: recorded.filter(entry =>
				entry.worktreePath === '/new'
			).length,
		}, {
			length: 100,
			first: { worktreePath: '/old-1' },
			last: { worktreePath: '/new' },
			index: 99,
			newCount: 1,
		});
	});

	/** Renders an Omni widget with a real tree over the given shell state. */
	async function renderOmniTreeWidget(options: {
		readonly projects: readonly ProjectRecord[];
		readonly state: IHucodeHostedWorkspaceState;
		readonly backups: readonly string[];
		readonly environment?: IWorkbenchEnvironmentService;
	}) {
		const calls: string[] = [];
		const stateChanges = disposables.add(
			new Emitter<IHucodeHostedWorkspaceState>()
		);
		const focusChanges = disposables.add(new Emitter<boolean>());
		const commandService = {} as ICommandService;
		let tree: ObjectTree<ProjectSwitcherItem, void> | undefined;
		const instantiationService = {
			createInstance: (ctor: unknown, ...args: unknown[]) => {
				if (ctor === ProjectSwitcherRenderer) {
					return new ProjectSwitcherRenderer(
						args[0] as () => 'compact',
						args[1] as () => boolean,
						args[2] as () => Promise<void>,
						commandService
					);
				}
				if (ctor === WorkbenchObjectTree) {
					const created = new ObjectTree<ProjectSwitcherItem, void>(
						args[0] as string,
						args[1] as HTMLElement,
						args[2] as IListVirtualDelegate<ProjectSwitcherItem>,
						args[3] as ProjectSwitcherRenderer[],
						{
							...args[4] as IObjectTreeOptions<
								ProjectSwitcherItem, void>,
							dnd: undefined,
						}
					);
					for (const method of ['setSelection', 'reveal'] as const) {
						const original = created[method].bind(created) as
							(...values: unknown[]) => void;
						Reflect.set(created, method, (...values: unknown[]) => {
							calls.push(method);
							original(...values);
						});
					}
					tree = created;
					return Object.assign(created, {
						contextKeyService: {
							createKey: () => ({ set: () => undefined }),
						},
						onDidOpen: Event.None,
					});
				}
				return {};
			},
		};
		const widget = disposables.add(new ProjectSwitcherWidget(
			instantiationService as never,
			{} as never,
			{
				createKey: () => ({ set: () => undefined }),
			} as unknown as IContextKeyService,
			{
				onDidChangeProjects: Event.None,
				onDidChangeGitWorktreeTargets: Event.None,
				getProjects: async () => options.projects,
				setGitWorktreeTargets: async () => {
					calls.push('git');
					return [];
				},
				clearGitWorktreeTargets: async () => undefined,
				setLastActiveWorktree: async () => {
					calls.push('setLastActiveWorktree');
				},
			} as unknown as IProjectManagerService,
			{
				onDidChangeWorkspaceFolders: Event.None,
				onDidChangeWorkbenchState: Event.None,
				getWorkbenchState: () => WorkbenchState.EMPTY,
			} as unknown as IWorkspaceContextService,
			{
				error: (error: unknown) => assert.fail(String(error)),
			} as unknown as INotificationService,
			commandService,
			{
				get: () => undefined,
				store: () => undefined,
			} as unknown as IStorageService,
			options.environment ??
			{ isOmniWindow: true } as IWorkbenchEnvironmentService,
			{
				onDidChangeState: stateChanges.event,
				setProjectSwitcherNavigationState: async () => undefined,
				setProjectSwitcherSectionOrder: async () => undefined,
				setHostedWorkbenchRestorePolicy: async () => undefined,
				getState: async () => options.state,
				getWorkbenchesWithBackups: async (paths: readonly string[]) => {
					calls.push(`lookup:${paths.join()}`);
					return paths.filter(path => options.backups.includes(path));
				},
			} as unknown as IHucodeShellControllerService,
			{ onDidChangeFocus: focusChanges.event } as unknown as IHostService,
			{ getUriLabel: (uri: URI) => uri.path } as unknown as ILabelService,
			{
				onDidChangeConfiguration: Event.None,
				getValue: () => undefined,
			} as unknown as IConfigurationService,
			{ warn: (value: unknown) => assert.fail(String(value)) } as never,
		));
		const container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		disposables.add(toDisposable(() => container.remove()));
		widget.render(container);
		widget.layout(300, 600);
		await timeout(0); // the fake services answer without a delay
		assert.ok(tree);
		return {
			tree,
			container,
			calls,
			stateChanges,
			focusChanges,
			history: () => Reflect.get(widget, 'worktreeNavigationHistory') as
				readonly { projectId?: string; worktreePath: string }[],
			setCanShareFoldersWithOtherShells: (value: boolean) => Reflect.set(
				widget,
				'canShareFoldersWithOtherShells',
				value
			),
			item: (label: string) => {
				const items = Reflect.get(widget, 'itemsById') as
					ReadonlyMap<string, ProjectSwitcherItem>;
				const item = [...items.values()].find(
					candidate => candidate.label === label);
				assert.ok(item);
				return item;
			},
			/** Marked rows, with their tooltip and accessible name. */
			marks: () => Object.fromEntries([...container.querySelectorAll(
				'.monaco-list-row'
			)].flatMap(row => {
				const dot = row.querySelector<HTMLElement>(
					'.hucode-project-switcher-unsaved-dot')!;
				const item = row.querySelector<HTMLElement>(
					'.hucode-project-switcher-item')!;
				assert.strictEqual(dot, item.lastElementChild);
				const label = row.querySelector(
					'.hucode-project-switcher-label')!.textContent!;
				return dot.hidden && !/unsaved/i.test(
					item.title + row.getAttribute('aria-label'))
					? []
					: [[label, [
						dot.hidden,
						item.title,
						row.getAttribute('aria-label'),
					]]];
			})),
		};
	}

	test('records history by the letter-case rule of the server', async () => {
		const history: Record<string, unknown> = {};
		for (const serverPathCaseSensitive of [true, false]) {
			const widget = await renderOmniTreeWidget({
				projects: [projectRecord({
					worktrees: [
						worktreeRecord('/repo', 'repo', true, 10),
						worktreeRecord('/repo/Foo', 'Foo', false, 20),
					],
				})],
				state: {
					...hostedStateWithInstance({
						projectId: undefined,
						worktreePath: '/repo/foo',
					}),
					retainedWorkbenches: [
						retainedRecord('foo', '/repo/foo', 0, 30),
					],
				},
				backups: [],
				environment: webEnvironment(serverPathCaseSensitive),
			});
			history[String(serverPathCaseSensitive)] = widget.history()
				.map(target => [target.projectId, target.worktreePath]);
		}

		assert.deepStrictEqual(history, {
			true: [
				['project-1', '/repo'],
				['project-1', '/repo/Foo'],
				[undefined, '/repo/foo'],
			],
			false: [
				['project-1', '/repo'],
				['project-1', '/repo/Foo'],
			],
		});
	});

	test('marks rows with unsaved edits, and groups only while collapsed',
		async () => {
			const project = projectRecord({
				worktrees: [
					worktreeRecord('/repo/live', 'live'),
					worktreeRecord('/repo/backup', 'backup'),
					worktreeRecord('/repo/clean', 'clean'),
				],
			});
			const state = hostedStateWithInstance({
				worktreePath: '/repo/live',
				hasUnsavedEdits: true,
			});
			const { tree, marks, item } = await renderOmniTreeWidget({
				projects: [project],
				state,
				backups: ['/repo/backup'],
			});
			const expanded = marks();
			tree.setFocus([item('repo')]);
			tree.collapse(item('repo'));
			const projectCollapsed = marks();
			const focused = tree.getFocus().map(element => element?.label);
			tree.expand(item('repo'));
			const expandedAgain = marks();
			tree.collapse(item('Projects'));

			assert.deepStrictEqual({
				expanded,
				projectCollapsed,
				focused,
				expandedAgain,
				sectionCollapsed: marks(),
			}, {
				expanded: {
					live: [
						false,
						'/repo/live\nUnsaved edits',
						'live, /repo/live, unsaved edits',
					],
					backup: [
						false,
						'/repo/backup\nUnsaved edits, backed up',
						'backup, /repo/backup, unsaved edits, backed up',
					],
				},
				projectCollapsed: {
					repo: [
						false,
						'/repo\nUnsaved edits',
						'repo, /, unsaved edits',
					],
				},
				focused: ['repo'],
				expandedAgain: expanded,
				sectionCollapsed: {
					Projects: [
						false,
						'Unsaved edits',
						'Projects section, unsaved edits',
					],
				},
			});
		});

	test('dims the dot of a group whose unsaved edits are all backed up',
		async () => {
			const project = projectRecord({
				worktrees: [
					worktreeRecord('/repo/live', 'live'),
					worktreeRecord('/repo/backup', 'backup'),
				],
			});
			const state = (hasUnsavedEdits: boolean) => hostedStateWithInstance({
				worktreePath: '/repo/live',
				hasUnsavedEdits,
			});
			const { tree, container, item, stateChanges } =
				await renderOmniTreeWidget({
					projects: [project],
					state: state(true),
					backups: ['/repo/backup'],
				});
			container.classList.add('hucode-omni-workbench');
			const opacities = () => Object.fromEntries(
				[...container.querySelectorAll<HTMLElement>(
					'.hucode-project-switcher-unsaved-dot:not([hidden])'
				)].map(dot => [
					dot.parentElement!.querySelector(
						'.hucode-project-switcher-label')!.textContent,
					mainWindow.getComputedStyle(dot).opacity,
				])
			);
			const collapsed = async () => {
				tree.collapse(item('repo'));
				const repo = opacities();
				tree.collapse(item('Projects'));
				const section = opacities();
				tree.expand(item('Projects'));
				tree.expand(item('repo'));
				return { repo, section, expanded: opacities() };
			};
			const live = await collapsed();
			stateChanges.fire(state(false));
			await timeout(0); // the fake services answer without a delay

			assert.deepStrictEqual({ live, backedUp: await collapsed() }, {
				live: {
					repo: { repo: '1' },
					section: { Projects: '1' },
					expanded: { live: '1', backup: '1' },
				},
				backedUp: {
					repo: { repo: '0.72' },
					section: { Projects: '0.72' },
					expanded: { backup: '1' }, // dimmed with its row, if at all
				},
			});
		});

	test('an unsaved-edits report only renders', async () => {
		const project = projectRecord({
			worktrees: [
				worktreeRecord('/repo/live', 'live'),
				worktreeRecord('/repo/other', 'other'),
			],
		});
		const state = (hasUnsavedEdits: boolean) => hostedStateWithInstance({
			worktreePath: '/repo/live',
			hasUnsavedEdits,
		});
		const { calls, marks, stateChanges } = await renderOmniTreeWidget({
			projects: [project],
			state: state(false),
			backups: [],
		});
		const before = marks();
		calls.length = 0;
		stateChanges.fire(state(true));
		await timeout(0); // for the calls that must not come

		assert.deepStrictEqual({ before, calls, after: Object.keys(marks()) }, {
			before: {},
			calls: [],
			after: ['live'],
		});
	});

	test('looks up backups when a shell in the browser gets focus', async () => {
		const { calls, focusChanges, setCanShareFoldersWithOtherShells } =
			await renderOmniTreeWidget({
				projects: [projectRecord({
					worktrees: [worktreeRecord('/repo/feature', 'feature')],
				})],
				state: hostedStateWithInstance({ worktreePath: '/repo/feature' }),
				backups: [],
			});
		const seen: Record<string, string[]> = {};
		for (const isWeb of [true, false]) {
			setCanShareFoldersWithOtherShells(isWeb);
			for (const focused of [false, true]) {
				calls.length = 0;
				focusChanges.fire(focused);
				await timeout(0); // the fake services answer without a delay
				seen[`${isWeb ? 'web' : 'desktop'} ${focused}`] = [...calls];
			}
		}

		assert.deepStrictEqual(seen, {
			'web false': [],
			'web true': ['lookup:/repo/feature'],
			'desktop false': [],
			'desktop true': [],
		});
	});

	test('caches focus-only hosted state without refreshing the tree', async () => {
		const currentState = hostedStateWithInstance({ focused: false });
		const nextState = hostedStateWithInstance({ focused: true });
		const calls: string[] = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			omniHostedWorkspaceState: currentState,
			environmentService: { isOmniWindow: true },
			tree: {},
			projects: [],
			itemsById: new Map(),
			updateGitWorktreeTargets: () => calls.push('git'),
			renderProjects: () => calls.push('render'),
			updateItemContext: () => calls.push('context'),
			updateCurrentWorktreeSelection: async () => {
				calls.push('selection');
			},
			syncOmniActiveWorktree: async () => calls.push('sync'),
			recordActiveWorktree: () => calls.push('history'),
		});
		const updateState = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'updateOmniHostedWorkspaceState'
		) as (this: object, state: IHucodeHostedWorkspaceState) => void;

		updateState.call(host, nextState);
		await Promise.resolve();

		assert.strictEqual(host.omniHostedWorkspaceState, nextState);
		assert.deepStrictEqual(calls, []);
	});

	test('does not reveal the same active worktree after a lifecycle update',
		async () => {
			const currentState = hostedStateWithInstance({
				state: 'active',
				visible: true,
			});
			const nextState = hostedStateWithInstance({
				state: 'loaded',
				visible: false,
			});
			let renders = 0;
			let reveals = 0;
			let selections = 0;
			const current = worktreeItem({ isActive: true });
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: currentState,
				environmentService: { isOmniWindow: true },
				collapsedOmniSections: new Set<string>(),
				tree: {
					hasElement: () => true,
					reveal: async () => { reveals++; },
					setSelection: () => { selections++; },
					setFocus: () => undefined,
				},
				projects: [],
				itemsById: new Map([[current.id, current]]),
				updateGitWorktreeTargets: () => undefined,
				renderProjects: () => { renders++; },
				updateItemContext: () => undefined,
				viewItemContext: { set: () => undefined },
				syncOmniActiveWorktree: async () => undefined,
				recordActiveWorktree: () => undefined,
			});
			const updateState = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateOmniHostedWorkspaceState'
			) as (this: object, state: IHucodeHostedWorkspaceState) => void;

			updateState.call(host, nextState);
			await Promise.resolve();

			assert.deepStrictEqual({ renders, reveals, selections }, {
				renders: 1,
				reveals: 0,
				selections: 1,
			});
		});

	test('reveals a genuinely changed active worktree', async () => {
		const currentState = hostedStateWithInstance({
			instanceId: 'instance-1',
			worktreePath: '/repo/feature',
		});
		const nextState = hostedStateWithInstance({
			instanceId: 'instance-2',
			worktreePath: '/repo/other',
		});
		const selectionOptions: Array<{ reveal: boolean } | undefined> = [];
		const next = worktreeItem({
			id: 'worktree:project-1:%2Frepo%2Fother',
			handle: 'worktree:project-1:%2Frepo%2Fother',
			worktreePath: '/repo/other',
		});
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			omniHostedWorkspaceState: currentState,
			environmentService: { isOmniWindow: true },
			tree: {},
			projects: [],
			itemsById: new Map(),
			updateGitWorktreeTargets: () => undefined,
			renderProjects: () => {
				host.itemsById = new Map([[next.id, next]]);
			},
			updateItemContext: () => undefined,
			updateCurrentWorktreeSelection: async (
				options?: { reveal: boolean }
			) => { selectionOptions.push(options); },
			syncOmniActiveWorktree: async () => undefined,
			recordActiveWorktree: () => undefined,
		});
		const updateState = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'updateOmniHostedWorkspaceState'
		) as (this: object, state: IHucodeHostedWorkspaceState) => void;

		updateState.call(host, nextState);
		await Promise.resolve();

		assert.deepStrictEqual(selectionOptions, [{ reveal: true }]);
	});

	test('does not reveal a promoted workbench after a sidebar unload',
		async () => {
			const current = worktreeItem({
				isActive: true,
				hostedWorkbenchState: 'active',
			});
			const promoted = retainedWorkbenchItem({
				isActive: true,
				desiredState: 'loaded',
				hostedWorkbenchState: 'active',
			});
			const currentState: IHucodeHostedWorkspaceState = {
				...hostedState('instance-1'),
				instances: [{
					instanceId: 'instance-1',
					projectId: 'project-1',
					worktreePath: current.worktreePath,
					state: 'active',
					visible: true,
					focused: true,
				}, {
					instanceId: 'instance-2',
					worktreePath: promoted.worktreePath,
					state: 'loaded',
					visible: false,
					focused: false,
				}],
			};
			const nextState: IHucodeHostedWorkspaceState = {
				...hostedState('instance-2'),
				instances: [{
					instanceId: 'instance-2',
					worktreePath: promoted.worktreePath,
					state: 'active',
					visible: true,
					focused: true,
				}],
			};
			let reveals = 0;
			const selections: ProjectSwitcherItem[][] = [];
			const focus: ProjectSwitcherItem[][] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: currentState,
				pendingSidebarUnload: {
					itemId: current.id,
					instanceId: 'instance-1',
					observedRemoval: false,
				},
				didSynchronizeCurrentWorktreeItem: true,
				lastSynchronizedCurrentWorktreeItemId: current.id,
				environmentService: { isOmniWindow: true },
				collapsedOmniSections: new Set<string>(),
				tree: {
					hasElement: () => true,
					reveal: async () => { reveals++; },
					setSelection: (items: ProjectSwitcherItem[]) => {
						selections.push(items);
					},
					setFocus: (items: ProjectSwitcherItem[]) => {
						focus.push(items);
					},
				},
				projects: [],
				itemsById: new Map<string, ProjectSwitcherItem>([
					[current.id, current],
				]),
				updateGitWorktreeTargets: () => undefined,
				renderProjects: () => {
					host.itemsById = new Map<string, ProjectSwitcherItem>([
						[promoted.id, promoted],
					]);
				},
				updateItemContext: () => undefined,
				viewItemContext: { set: () => undefined },
				syncOmniActiveWorktree: async () => undefined,
				recordActiveWorktree: () => undefined,
			});
			const updateState = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateOmniHostedWorkspaceState'
			) as (this: object, state: IHucodeHostedWorkspaceState) => void;

			updateState.call(host, nextState);
			await Promise.resolve();

			assert.deepStrictEqual({ reveals, selections, focus }, {
				reveals: 0,
				selections: [[promoted]],
				focus: [[promoted]],
			});
			assert.strictEqual(host.pendingSidebarUnload, undefined);
			assert.strictEqual(
				Reflect.get(host, 'pendingSidebarUnloadRevealInstanceId'),
				undefined
			);
		});

	test('preserves sidebar scroll across split unload promotion state',
		async () => {
			const current = worktreeItem({
				isActive: true,
				hostedWorkbenchState: 'active',
			});
			const promoted = retainedWorkbenchItem({
				isActive: true,
				desiredState: 'loaded',
				hostedWorkbenchState: 'active',
			});
			const ordinary = worktreeItem({
				id: 'worktree:project-1:%2Frepo%2Fordinary',
				handle: 'worktree:project-1:%2Frepo%2Fordinary',
				worktreePath: '/repo/ordinary',
				isActive: true,
				hostedWorkbenchState: 'active',
			});
			const currentInstance = {
				instanceId: 'instance-1',
				projectId: 'project-1',
				worktreePath: current.worktreePath,
				state: 'active' as const,
				visible: true,
				focused: true,
			};
			const promotedInstance = {
				instanceId: 'instance-2',
				worktreePath: promoted.worktreePath,
				state: 'loaded' as const,
				visible: false,
				focused: false,
			};
			const ordinaryInstance = {
				instanceId: 'instance-3',
				projectId: 'project-1',
				worktreePath: ordinary.worktreePath,
				state: 'loaded' as const,
				visible: false,
				focused: false,
			};
			const reveals: ProjectSwitcherItem[] = [];
			const selections: ProjectSwitcherItem[][] = [];
			const focus: ProjectSwitcherItem[][] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: {
					...hostedState('instance-1'),
					instances: [
						currentInstance,
						promotedInstance,
						ordinaryInstance,
					],
				},
				pendingSidebarUnload: {
					itemId: current.id,
					instanceId: 'instance-1',
					observedRemoval: false,
				},
				didSynchronizeCurrentWorktreeItem: true,
				lastSynchronizedCurrentWorktreeItemId: current.id,
				environmentService: { isOmniWindow: true },
				collapsedOmniSections: new Set<string>(),
				tree: {
					hasElement: () => true,
					reveal: async (item: ProjectSwitcherItem) => {
						reveals.push(item);
					},
					setSelection: (items: ProjectSwitcherItem[]) => {
						selections.push(items);
					},
					setFocus: (items: ProjectSwitcherItem[]) => {
						focus.push(items);
					},
				},
				projects: [],
				itemsById: new Map<string, ProjectSwitcherItem>([
					[current.id, current],
				]),
				updateGitWorktreeTargets: () => undefined,
				renderProjects: () => {
					const activeInstanceId =
						host.omniHostedWorkspaceState.activeInstanceId;
					const activeItem = activeInstanceId === 'instance-2'
						? promoted
						: activeInstanceId === 'instance-3'
							? ordinary
							: undefined;
					host.itemsById = activeItem
						? new Map([[activeItem.id, activeItem]])
						: new Map();
				},
				updateItemContext: () => undefined,
				viewItemContext: { set: () => undefined },
				syncOmniActiveWorktree: async () => undefined,
				recordActiveWorktree: () => undefined,
			});
			const updateState = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateOmniHostedWorkspaceState'
			) as (this: object, state: IHucodeHostedWorkspaceState) => void;

			updateState.call(host, {
				...hostedState(),
				instances: [promotedInstance, ordinaryInstance],
			});
			await Promise.resolve();

			updateState.call(host, {
				...hostedState('instance-2'),
				instances: [{
					...promotedInstance,
					state: 'active',
					visible: true,
				}, ordinaryInstance],
			});
			await Promise.resolve();

			updateState.call(host, {
				...hostedState('instance-3'),
				instances: [{
					...promotedInstance,
					state: 'loaded',
					visible: false,
				}, {
					...ordinaryInstance,
					state: 'active',
					visible: true,
				}],
			});
			await Promise.resolve();
			await Promise.resolve();

			assert.deepStrictEqual({ reveals, selections, focus }, {
				reveals: [ordinary],
				selections: [[], [promoted], [ordinary]],
				focus: [[], [promoted], [ordinary]],
			});
			assert.strictEqual(host.pendingSidebarUnload, undefined);
			assert.strictEqual(
				Reflect.get(host, 'pendingSidebarUnloadRevealInstanceId'),
				undefined
			);
		});

	test('does not suppress an unrelated activation during a sidebar unload',
		async () => {
			const current = worktreeItem({
				isActive: true,
				hostedWorkbenchState: 'active',
			});
			const activated = retainedWorkbenchItem({
				isActive: true,
				desiredState: 'loaded',
				hostedWorkbenchState: 'active',
			});
			const currentInstance = {
				instanceId: 'instance-1',
				projectId: 'project-1',
				worktreePath: current.worktreePath,
				state: 'active' as const,
				visible: true,
				focused: true,
			};
			const activatedInstance = {
				instanceId: 'instance-2',
				worktreePath: activated.worktreePath,
				state: 'loaded' as const,
				visible: false,
				focused: false,
			};
			const currentState: IHucodeHostedWorkspaceState = {
				...hostedState('instance-1'),
				instances: [currentInstance, activatedInstance],
			};
			const selectionOptions: Array<{ reveal: boolean }> = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: currentState,
				pendingSidebarUnload: {
					itemId: current.id,
					instanceId: 'instance-1',
					observedRemoval: false,
				},
				didSynchronizeCurrentWorktreeItem: true,
				lastSynchronizedCurrentWorktreeItemId: current.id,
				environmentService: { isOmniWindow: true },
				tree: {},
				projects: [],
				itemsById: new Map<string, ProjectSwitcherItem>([
					[current.id, current],
				]),
				updateGitWorktreeTargets: () => undefined,
				renderProjects: () => {
					host.itemsById = new Map<string, ProjectSwitcherItem>([
						[activated.id, activated],
					]);
				},
				updateItemContext: () => undefined,
				updateCurrentWorktreeSelection: async (
					options: { reveal: boolean }
				) => { selectionOptions.push(options); },
				syncOmniActiveWorktree: async () => undefined,
				recordActiveWorktree: () => undefined,
			});
			const updateState = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateOmniHostedWorkspaceState'
			) as (this: object, state: IHucodeHostedWorkspaceState) => void;

			updateState.call(host, {
				...hostedState('instance-2'),
				instances: [
					{ ...currentInstance, state: 'loaded', visible: false },
					{ ...activatedInstance, state: 'active', visible: true },
				],
			});
			await Promise.resolve();

			assert.deepStrictEqual(selectionOptions, [{ reveal: true }]);
			assert.strictEqual(host.pendingSidebarUnload, undefined);
		});

	test('clears sidebar unload state after vetoes and failures', async () => {
		const current = worktreeItem({
			isActive: true,
			hostedWorkbenchState: 'active',
		});
		const state = hostedStateWithInstance();
		const veto = new DeferredPromise<void>();
		const commandError = new Error('unload failed');
		const commandRuns = [
			() => veto.p,
			async () => { throw commandError; },
		];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			omniHostedWorkspaceState: state,
			environmentService: { isOmniWindow: true },
			itemsById: new Map<string, ProjectSwitcherItem>([
				[current.id, current],
			]),
			commandService: {
				executeCommand: () => commandRuns.shift()!(),
			},
		});
		const unloadFromSidebar = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'unloadFromSidebar'
		) as (
			this: object,
			item: ProjectSwitcherWorktreeItem
		) => Promise<void>;

		const vetoedUnload = unloadFromSidebar.call(host, current);
		assert.deepStrictEqual(
			Reflect.get(host, 'pendingSidebarUnload'),
			{
				itemId: current.id,
				instanceId: 'instance-1',
				observedRemoval: false,
			}
		);
		veto.complete();
		await vetoedUnload;
		assert.strictEqual(
			Reflect.get(host, 'pendingSidebarUnload'),
			undefined
		);

		await assert.rejects(
			unloadFromSidebar.call(host, current),
			commandError
		);
		assert.strictEqual(
			Reflect.get(host, 'pendingSidebarUnload'),
			undefined
		);
	});

	test('does not arm scroll preservation when unloading an inactive item',
		async () => {
			const current = worktreeItem({
				isActive: true,
				hostedWorkbenchState: 'active',
			});
			const inactive = retainedWorkbenchItem({
				desiredState: 'loaded',
				hostedWorkbenchState: 'loaded',
			});
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: {
					...hostedState('instance-1'),
					instances: [{
						instanceId: 'instance-1',
						projectId: 'project-1',
						worktreePath: current.worktreePath,
						state: 'active',
						visible: true,
						focused: true,
					}, {
						instanceId: 'instance-2',
						worktreePath: inactive.worktreePath,
						state: 'loaded',
						visible: false,
						focused: false,
					}],
				},
				environmentService: { isOmniWindow: true },
				itemsById: new Map<string, ProjectSwitcherItem>([
					[current.id, current],
					[inactive.id, inactive],
				]),
				commandService: { executeCommand: async () => undefined },
			});
			const unloadFromSidebar = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'unloadFromSidebar'
			) as (
				this: object,
				item: ProjectSwitcherWorkbenchItem
			) => Promise<void>;

			await unloadFromSidebar.call(host, inactive);

			assert.strictEqual(
				Reflect.get(host, 'pendingSidebarUnload'),
				undefined
			);
		});

	test('reveals an active worktree when its item first becomes available',
		async () => {
			const state = hostedStateWithInstance();
			const selectionOptions: Array<{ reveal: boolean } | undefined> = [];
			const current = worktreeItem({ isActive: true });
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				omniHostedWorkspaceState: state,
				environmentService: { isOmniWindow: true },
				tree: {},
				projects: [],
				itemsById: new Map(),
				updateGitWorktreeTargets: () => undefined,
				renderProjects: () => {
					host.itemsById = new Map([[current.id, current]]);
				},
				updateItemContext: () => undefined,
				updateCurrentWorktreeSelection: async (
					options?: { reveal: boolean }
				) => { selectionOptions.push(options); },
				syncOmniActiveWorktree: async () => undefined,
				recordActiveWorktree: () => undefined,
			});
			const updateState = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateOmniHostedWorkspaceState'
			) as (this: object, state: IHucodeHostedWorkspaceState) => void;

			updateState.call(host, {
				...state,
				instances: state.instances.map(instance => ({
					...instance,
					lastActiveAt: 1,
				})),
			});
			await Promise.resolve();

			assert.deepStrictEqual(selectionOptions, [{ reveal: true }]);
		});

	test('defers and coalesces tree updates during a primary pointer click',
		async () => {
			const renders: Array<readonly ProjectRecord[]> = [];
			const selections: boolean[] = [];
			const firstProjects = [projectRecord({ label: 'first' })];
			const latestProjects = [projectRecord({ label: 'latest' })];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				isPrimaryPointerInteraction: true,
				primaryPointerStartCurrentWorktreeItemId: 'old',
				pendingProjectsRender: undefined,
				pendingCurrentWorktreeSelection: false,
				renderProjectsNow: (projects: readonly ProjectRecord[]) => {
					renders.push(projects);
				},
				captureTreeExpansionState: () => undefined,
				buildRoots: (projects: readonly ProjectRecord[]) => {
					renders.push(projects);
					return { roots: [], itemsById: new Map() };
				},
				updateEmptyState: () => undefined,
				layout: () => undefined,
				getCurrentWorktreeItem: () => ({ id: 'new' }),
				updateCurrentWorktreeSelectionNow: async (
					options: { reveal: boolean }
				) => { selections.push(options.reveal); },
				notificationService: {
					error: (error: unknown) => assert.fail(String(error)),
				},
			});
			const renderProjects = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'renderProjects'
			) as (this: object, projects: readonly ProjectRecord[]) => void;
			const updateSelection = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateCurrentWorktreeSelection'
			) as (
				this: object,
				options: { reveal: boolean }
			) => Promise<void>;
			const endPointerInteraction = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'endPrimaryPointerInteraction'
			) as (this: object) => void;

			renderProjects.call(host, firstProjects);
			renderProjects.call(host, latestProjects);
			await updateSelection.call(host, { reveal: false });
			await updateSelection.call(host, { reveal: true });

			assert.deepStrictEqual({ renders, selections }, {
				renders: [],
				selections: [],
			});

			endPointerInteraction.call(host);
			await Promise.resolve();

			assert.deepStrictEqual({ renders, selections }, {
				renders: [latestProjects],
				selections: [true],
			});
		});

	test('keeps unload reveal suppression through primary pointer release',
		async () => {
			const selections: boolean[] = [];
			const host = prototypeHost(ProjectSwitcherWidget.prototype, {
				isPrimaryPointerInteraction: true,
				primaryPointerStartCurrentWorktreeItemId: 'old',
				pendingProjectsRender: undefined,
				pendingCurrentWorktreeSelection: false,
				pendingSidebarUnloadRevealInstanceId: 'instance-2',
				omniHostedWorkspaceState: hostedState('instance-2'),
				getCurrentWorktreeItem: () => ({ id: 'new' }),
				updateCurrentWorktreeSelectionNow: async (
					options: { reveal: boolean }
				) => { selections.push(options.reveal); },
				notificationService: {
					error: (error: unknown) => assert.fail(String(error)),
				},
			});
			const updateSelection = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'updateCurrentWorktreeSelection'
			) as (
				this: object,
				options: { reveal: boolean }
			) => Promise<void>;
			const endPointerInteraction = Reflect.get(
				ProjectSwitcherWidget.prototype,
				'endPrimaryPointerInteraction'
			) as (this: object) => void;

			await updateSelection.call(host, { reveal: true });
			assert.deepStrictEqual(selections, []);

			endPointerInteraction.call(host);
			await Promise.resolve();

			assert.deepStrictEqual(selections, [false]);
			assert.strictEqual(
				Reflect.get(host, 'pendingSidebarUnloadRevealInstanceId'),
				undefined
			);
		});

	test('starts tree-update deferral only for the primary pointer button', () => {
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			isPrimaryPointerInteraction: false,
			primaryPointerId: undefined,
			clearPrimaryPointerInteractionRelease: () => undefined,
			getCurrentWorktreeItem: () => undefined,
		});
		const beginPointerInteraction = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'beginPrimaryPointerInteraction'
		) as (this: object, event: PointerEvent) => void;

		beginPointerInteraction.call(host, {
			button: 0,
			isPrimary: false,
			pointerId: 1,
		} as PointerEvent);
		beginPointerInteraction.call(host, {
			button: 2,
			isPrimary: true,
			pointerId: 2,
		} as PointerEvent);
		assert.deepStrictEqual({
			active: host.isPrimaryPointerInteraction,
			pointerId: host.primaryPointerId,
		}, {
			active: false,
			pointerId: undefined,
		});

		beginPointerInteraction.call(host, {
			button: 0,
			isPrimary: true,
			pointerId: 3,
		} as PointerEvent);
		assert.deepStrictEqual({
			active: host.isPrimaryPointerInteraction,
			pointerId: host.primaryPointerId,
		}, {
			active: true,
			pointerId: 3,
		});
	});

	test('applies state notifications from the bound shell controller', () => {
		let fireState:
			| ((state: IHucodeHostedWorkspaceState) => void)
			| undefined;
		const initialState = hostedState('initial');
		const widget = disposables.add(new ProjectSwitcherWidget(
			{
				createInstance: () => {
					throw new Error('not rendered');
				},
			} as never,
			{} as never,
			{
				createKey: () => ({ set: () => undefined }),
			} as unknown as IContextKeyService,
			{
				onDidChangeProjects: Event.None,
				onDidChangeGitWorktreeTargets: Event.None,
				setGitWorktreeTargets: async () => [],
				clearGitWorktreeTargets: async () => undefined,
			} as unknown as IProjectManagerService,
			{
				onDidChangeWorkspaceFolders: Event.None,
				onDidChangeWorkbenchState: Event.None,
				getWorkbenchState: () => WorkbenchState.EMPTY,
			} as unknown as IWorkspaceContextService,
			{ error: () => undefined } as unknown as INotificationService,
			{} as unknown as ICommandService,
			{
				get: () => undefined,
				store: () => undefined,
			} as unknown as IStorageService,
			{ isOmniWindow: true } as IWorkbenchEnvironmentService,
			{
				onDidChangeState: (
					listener: (state: IHucodeHostedWorkspaceState) => void
				) => {
					fireState = listener;
					return { dispose: () => undefined };
				},
				setProjectSwitcherNavigationState: async () => undefined,
			} as unknown as IHucodeShellControllerService,
			{ onDidChangeFocus: Event.None } as unknown as IHostService,
			{} as never,
			{
				onDidChangeConfiguration: Event.None,
				getValue: () => undefined,
			} as unknown as IConfigurationService,
			{ warn: () => undefined } as never,
		));
		Reflect.set(widget, 'omniHostedWorkspaceState', initialState);

		fireState?.(hostedState('same'));

		assert.deepStrictEqual({
			afterSameWindow: (Reflect.get(
				widget,
				'omniHostedWorkspaceState'
			) as IHucodeHostedWorkspaceState).activeInstanceId,
		}, {
			afterSameWindow: 'same',
		});
	});

	test('keeps live shell state over a late initial snapshot', async () => {
		const snapshotReady = new DeferredPromise<IHucodeHostedWorkspaceState>();
		const liveState = hostedState('live');
		const appliedStates: IHucodeHostedWorkspaceState[] = [];
		const host = prototypeHost(ProjectSwitcherWidget.prototype, {
			omniSectionOrder: [],
			didReceiveOmniHostedWorkspaceStateChange: false,
			shellService: {
				setProjectSwitcherSectionOrder: async () => undefined,
				setHostedWorkbenchRestorePolicy: async () => undefined,
				getState: () => snapshotReady.p,
			},
			configurationService: { getValue: () => 'active' },
			updateOmniHostedWorkspaceState: (
				state: IHucodeHostedWorkspaceState
			) => appliedStates.push(state),
			notificationService: {
				error: (error: unknown) => assert.fail(String(error)),
			},
		});
		const initialize = Reflect.get(
			ProjectSwitcherWidget.prototype,
			'initializeOmniHostedWorkspaceState'
		) as (this: object) => Promise<void>;

		const initialization = initialize.call(host);
		await Promise.resolve();
		Reflect.set(host, 'didReceiveOmniHostedWorkspaceStateChange', true);
		appliedStates.push(liveState);
		snapshotReady.complete(hostedState('snapshot'));
		await initialization;

		assert.deepStrictEqual(appliedStates, [liveState]);
	});
});

function treeNode(item: ProjectSwitcherItem): ITreeNode<ProjectSwitcherItem, void> {
	return { element: item } as ITreeNode<ProjectSwitcherItem, void>;
}

function projectItem(
	overrides: Partial<ProjectSwitcherProjectItem> = {}
): ProjectSwitcherProjectItem {
	return {
		id: 'project:unpinned:project-1',
		handle: 'project:unpinned:project-1',
		kind: 'project',
		label: 'repo',
		contextValue: 'hucode-project',
		projectId: 'project-1',
		pinned: false,
		section: 'unpinned',
		rootPath: '/repo',
		hasCustomLabel: false,
		...overrides,
	};
}

function worktreeItem(
	overrides: Partial<ProjectSwitcherWorktreeItem> = {}
): ProjectSwitcherWorktreeItem {
	return {
		id: 'worktree:project-1:%2Frepo%2Ffeature',
		handle: 'worktree:project-1:%2Frepo%2Ffeature',
		kind: 'worktree',
		label: 'feature',
		name: 'feature',
		path: '/repo/feature',
		description: '/repo/feature',
		contextValue: 'hucode-worktree',
		projectId: 'project-1',
		worktreePath: '/repo/feature',
		isMain: false,
		pinned: false,
		section: 'unpinned',
		isActive: false,
		hasCustomLabel: false,
		missingGitWorktree: false,
		...overrides,
	};
}

function retainedWorkbenchItem(
	overrides: Partial<ProjectSwitcherWorkbenchItem> = {}
): ProjectSwitcherWorkbenchItem {
	return {
		id: 'workbench:scratch',
		handle: 'workbench:scratch',
		kind: 'workbench',
		label: 'Scratch',
		name: 'Scratch',
		path: '/scratch',
		description: '/scratch',
		contextValue: 'hucode-retained-workbench',
		retainedWorkbenchId: 'scratch',
		worktreePath: '/scratch',
		desiredState: 'unloaded',
		hostedWorkbenchState: 'unloaded',
		isActive: false,
		order: 0,
		hasCustomLabel: false,
		...overrides,
	};
}

function createDragAndDrop(options: {
	readonly pathsEqual?: FolderPathComparer;
	readonly moveProject?: () => Promise<void>;
	readonly moveWorktree?: (
		projectId: string,
		sourcePath: string,
		beforePath: string | undefined
	) => Promise<void>;
	readonly error?: (value: unknown) => void;
	readonly projects?: readonly ProjectRecord[];
	readonly windowState?: IHucodeHostedWorkspaceState;
	readonly moveRetainedWorkbench?: (
		id: string,
		beforeId?: string
	) => Promise<void>;
} = {}): ProjectSwitcherDragAndDrop {
	return new ProjectSwitcherDragAndDrop(
		() => undefined,
		(_target, targetIndex) => targetIndex,
		options.pathsEqual ?? ((a, b) => a === b),
		{
			moveProject: options.moveProject ?? (async () => undefined),
			moveWorktree: options.moveWorktree ?? (async () => undefined),
			getProjects: async () =>
				options.projects ?? [projectRecord()],
		} as unknown as IProjectManagerService,
		{
			error: options.error ?? (() => undefined),
		} as unknown as INotificationService,
		{
			getState: async () =>
				options.windowState ?? hostedState(),
			moveRetainedWorkbench:
				options.moveRetainedWorkbench ??
				(async () => undefined),
		} as unknown as IHucodeShellControllerService
	);
}

function projectRecord(
	overrides: Partial<ProjectRecord> = {}
): ProjectRecord {
	return {
		id: 'project-1',
		label: 'repo',
		rootUri: URI.file('/repo'),
		pinned: false,
		order: 0,
		worktreeState: 'current',
		worktrees: [{
			path: '/repo/previous',
			label: 'previous',
			isMain: false,
			isDetached: false,
		}, {
			path: '/repo/current',
			label: 'current',
			isMain: true,
			isDetached: false,
		}],
		...overrides,
	};
}

function worktreeRecord(
	path: string,
	label: string,
	isMain = false,
	lastVisitedAt?: number
): WorktreeRecord {
	return {
		path,
		label,
		isMain,
		isDetached: false,
		lastVisitedAt,
	};
}

function retainedRecord(
	id: string,
	path: string,
	order: number,
	lastActiveAt?: number
): IHucodeRetainedWorkbench {
	return {
		id,
		folderUri: URI.file(path).toJSON(),
		desiredState: 'loaded',
		order,
		lastActiveAt,
	};
}

/** The environment of Omni in a browser, with the server's letter-case rule. */
function webEnvironment(
	hucodeServerPathCaseSensitive: boolean
): IWorkbenchEnvironmentService {
	return {
		isOmniWindow: true,
		isOmniShellWindow: true,
		options: { hucodeServerPathCaseSensitive },
	} as Partial<IWorkbenchEnvironmentService> as IWorkbenchEnvironmentService;
}

function hostedState(activeInstanceId?: string): IHucodeHostedWorkspaceState {
	return {
		activeInstanceId,
		projectsSidebarVisible: true,
		projectSwitcherCanGoBack: false,
		projectSwitcherCanGoForward: false,
		instances: [],
	};
}

function hostedStateWithInstance(overrides: Partial<
	IHucodeHostedWorkspaceState['instances'][number]
> = {}): IHucodeHostedWorkspaceState {
	const instance = {
		instanceId: 'instance-1',
		projectId: 'project-1',
		worktreePath: '/repo/feature',
		state: 'active' as const,
		visible: true,
		focused: false,
		...overrides,
	};
	return {
		...hostedState(instance.instanceId),
		instances: [instance],
	};
}

function switchQuickPick(): SwitchWorktreeQuickPick {
	return {
		projectId: 'project',
		worktreePath: '/repo',
		isCurrent: false,
		isLoaded: true,
		logicalOrder: 0,
		projectOrder: 0,
		worktreeOrder: 0,
		label: 'repo',
		searchFields: [],
	};
}

class TestSwitchQuickPick {
	private readonly acceptEmitter = new Emitter<void>();
	private readonly hideEmitter = new Emitter<void>();
	private readonly valueEmitter = new Emitter<string>();
	readonly onDidAccept = this.acceptEmitter.event;
	readonly onDidHide = this.hideEmitter.event;
	readonly onDidChangeValue = this.valueEmitter.event;
	placeholder: string | undefined;
	matchOnLabel = true;
	matchOnDescription = true;
	matchOnDetail = true;
	sortByLabel = true;
	contextKey: string | undefined;
	hideInput = false;
	quickNavigate: unknown;
	items: readonly unknown[] = [];
	activeItems: readonly SwitchWorktreeQuickPick[] = [];
	selectedItems: readonly SwitchWorktreeQuickPick[] = [];
	showCalls = 0;
	disposed = false;

	show(): void {
		this.showCalls++;
	}

	hide(): void {
		this.hideEmitter.fire();
	}

	focusOnInput(): void { }

	dispose(): void {
		this.disposed = true;
		this.acceptEmitter.dispose();
		this.hideEmitter.dispose();
		this.valueEmitter.dispose();
	}
}

function prototypeHost<T extends object>(
	prototype: object,
	fields: T
): T {
	return Object.assign(Object.create(prototype) as object, {
		pathsEqual: (a: string, b: string) => a === b,
	}, fields) as T;
}
