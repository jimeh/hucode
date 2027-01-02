/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, scheduleAtNextAnimationFrame } from
	'../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Event } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { isMacintosh, isNative } from '../../../../base/common/platform.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import {
	IMenuService,
	isIMenuItem,
	MenuId,
	MenuItemAction,
	MenuRegistry,
	SubmenuItemAction,
} from '../../../../platform/actions/common/actions.js';
import { MenuService } from
	'../../../../platform/actions/common/menuService.js';
import { ICommandService } from
	'../../../../platform/commands/common/commands.js';
import { ConfigurationTarget } from
	'../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from
	'../../../../platform/configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from
	'../../../../platform/contextkey/browser/contextKeyService.js';
import { IUpdateService, StateType } from
	'../../../../platform/update/common/update.js';
import { MenuSettings } from '../../../../platform/window/common/window.js';
import { PaneCompositeRegistry } from '../../../../workbench/browser/panecomposite.js';
import { ViewPaneContainer } from
	'../../../../workbench/browser/parts/views/viewPaneContainer.js';
import { SyncDescriptor } from
	'../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import {
	Extensions as ViewExtensions,
	IViewContainersRegistry,
	IViewDescriptorService,
	ViewContainerLocation,
} from '../../../../workbench/common/views.js';
import { IPaneCompositePartService } from
	'../../../../workbench/services/panecomposite/browser/panecomposite.js';
import { ViewDescriptorService } from
	'../../../../workbench/services/views/browser/viewDescriptorService.js';
import { ViewsService } from
	'../../../../workbench/services/views/browser/viewsService.js';
import '../../../../workbench/browser/actions/helpActions.js';
import '../../../../workbench/browser/actions/layoutActions.js';
import '../../../../workbench/browser/actions/workspaceActions.js';
import '../../../../workbench/browser/parts/titlebar/menubar.contribution.js';
import '../../../../workbench/browser/workbench.zenMode.contribution.js';
import '../../../../workbench/contrib/quickaccess/browser/quickAccess.contribution.js';
import '../../../../workbench/contrib/search/browser/searchActionsFind.js';
import { workbenchInstantiationService } from
	'../../../../workbench/test/browser/workbenchTestServices.js';
import { LandingVisibleContext } from
	'../../../browser/omniProjectsSidebarActions.js';
import {
	canShowOmniApplicationMenu,
	hasOmniNativeMenu,
	OmniLandingMenuService,
	workbenchEntries,
} from '../../../browser/parts/omniApplicationMenu.js';
import {
	AuxiliaryTitlebarPart,
	MainTitlebarPart,
} from '../../../browser/parts/titlebarPart.js';

// The menu exists only where the shell has no native menu of its own.
(isNative && !isMacintosh ? suite : suite.skip)('Omni application menu', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createServices(window: object = {}) {
		const configuration = new TestConfigurationService({
			window: { titleBarStyle: 'custom', ...window },
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		const contextKeys = store.add(new ContextKeyService(configuration));
		const instantiationService = workbenchInstantiationService({
			configurationService: () => configuration,
			contextKeyService: () => contextKeys,
		}, store);
		const executed: string[] = [];
		instantiationService.stub(ICommandService, {
			executeCommand: async (id: string) => { executed.push(id); },
		});
		instantiationService.stub(IUpdateService, new class extends mock<IUpdateService>() {
			override readonly onStateChange = Event.None;
			override get state() {
				return { type: StateType.Uninitialized as const };
			}
		}());
		instantiationService.stub(
			IMenuService,
			store.add(instantiationService.createInstance(MenuService))
		);
		return { configuration, contextKeys, executed, instantiationService };
	}

	function addMenuItem(menu: MenuId, group: string, id: string): void {
		store.add(MenuRegistry.appendMenuItem(menu, {
			group,
			command: { id, title: id },
		}));
	}

	function createTitlebar(window?: object) {
		addMenuItem(MenuId.MenubarFileMenu, '2_open', 'test.open');
		addMenuItem(MenuId.MenubarFileMenu, '3_workspace', 'test.addFolder');
		const services = createServices(window);
		const landing = LandingVisibleContext.bindTo(services.contextKeys);
		const part = store.add(
			services.instantiationService.createInstance(MainTitlebarPart)
		);
		const element = $('.part.titlebar');
		mainWindow.document.body.appendChild(element);
		store.add(toDisposable(() => element.remove()));
		part.create(element);

		return {
			...services,
			element,
			part,
			setLanding: (visible: boolean) => landing.set(visible),
			setMenuBarVisibility: async (visibility: string) => {
				await services.configuration.setUserConfiguration(
					MenuSettings.MenuBarVisibility,
					visibility
				);
				services.configuration.onDidChangeConfigurationEmitter.fire({
					affectsConfiguration: key =>
						key === MenuSettings.MenuBarVisibility,
					source: ConfigurationTarget.USER,
					affectedKeys: new Set([MenuSettings.MenuBarVisibility]),
					change: {
						keys: [MenuSettings.MenuBarVisibility],
						overrides: [],
					},
				});
			},
		};
	}

	function readStrip(element: HTMLElement): string[] {
		return [...element.querySelector('.titlebar-left')!.children]
			.filter(child =>
				!child.classList.contains('window-controls-container'))
			.map(child => child.querySelector('.menubar-menu-button')
				?.getAttribute('aria-label') ?? child.classList[0]);
	}

	function readOpenMenu(): { label: string | null; enabled: boolean }[] {
		return [...mainWindow.document.querySelectorAll(
			'.monaco-menu .action-menu-item'
		)].map(item => ({
			label: item.getAttribute('aria-label')
				?? item.querySelector('.action-label')!.textContent,
			enabled: !item.closest('.disabled'),
		})).filter(item => item.label?.startsWith('test.'));
	}

	/** The menu bar fills its one button in the animation frame after its creation. */
	function menuBarLayout(): Promise<void> {
		return new Promise(resolve => store.add(
			scheduleAtNextAnimationFrame(mainWindow, resolve, -1)
		));
	}

	function pressAlt(key: string, keyCode: number): void {
		mainWindow.dispatchEvent(
			new KeyboardEvent('keydown', { key, keyCode, altKey: true })
		);
	}

	const shown = ['window-appicon', 'Application Menu', 'left-toolbar-container'];
	const hidden = ['left-toolbar-container'];

	test('follows the landing view and window.menuBarVisibility live', async () => {
		const { element, setLanding, setMenuBarVisibility } = createTitlebar();

		const strips = [readStrip(element)];
		for (const visible of [true, false, true]) {
			setLanding(visible);
			strips.push(readStrip(element));
		}
		for (const visibility of ['hidden', 'toggle']) {
			await setMenuBarVisibility(visibility);
			strips.push(readStrip(element));
		}
		await setMenuBarVisibility('hidden');
		setLanding(false);
		strips.push(readStrip(element));

		const onlyIcon = ['window-appicon', 'left-toolbar-container'];
		assert.deepStrictEqual(
			strips,
			[hidden, shown, hidden, shown, onlyIcon, shown, hidden]
		);
	});

	test('opens with a mnemonic on the landing view only, and leaves nothing behind', async () => {
		const { setLanding } = createTitlebar();
		const openWithMnemonic = () => {
			pressAlt('f', 70);
			return readOpenMenu();
		};

		const beforeLanding = openWithMnemonic();
		setLanding(true);
		await menuBarLayout();
		const onLanding = openWithMnemonic();
		setLanding(false);
		const afterLanding = {
			menus: mainWindow.document.querySelectorAll('.monaco-menu').length,
			focusInBody: mainWindow.document.activeElement
				=== mainWindow.document.body,
		};
		const withWorkbench = openWithMnemonic();

		assert.deepStrictEqual(
			{ beforeLanding, onLanding, afterLanding, withWorkbench },
			{
				beforeLanding: [],
				onLanding: [
					{ label: 'test.open', enabled: true },
					{ label: 'test.addFolder', enabled: false },
				],
				afterLanding: { menus: 0, focusInBody: true },
				withWorkbench: [],
			}
		);
	});

	test('disables the entries that need a workbench, also in submenus', async () => {
		store.add(MenuRegistry.appendMenuItem(
			MenuId.MenubarViewMenu,
			{
				group: '2_appearance',
				title: 'test.appearance',
				submenu: MenuId.MenubarAppearanceMenu,
			}
		));
		const runSubmenu = new MenuId('test.runSubmenu');
		store.add(MenuRegistry.appendMenuItem(MenuId.MenubarDebugMenu, {
			group: '1_any',
			title: 'test.runSubmenu',
			submenu: runSubmenu,
		}));
		store.add(MenuRegistry.appendMenuItem(MenuId.MenubarGoMenu, {
			group: '2_editor_nav',
			title: 'test.switchGroup',
			submenu: MenuId.MenubarSwitchGroupMenu,
		}));
		addMenuItem(MenuId.MenubarGoMenu, '3_global_nav', 'test.goToFile');
		addMenuItem(MenuId.MenubarSwitchGroupMenu, '1_focus_index', 'test.group2');
		addMenuItem(MenuId.MenubarViewMenu, '1_open', 'test.palette');
		addMenuItem(MenuId.MenubarViewMenu, '3_sidebar', 'test.view');
		addMenuItem(MenuId.MenubarAppearanceMenu, '2_workbench_layout', 'test.panel');
		addMenuItem(MenuId.MenubarAppearanceMenu, '5_zoom', 'test.zoom');
		addMenuItem(MenuId.MenubarFileMenu, '6_close', 'workbench.action.closeFolder');
		addMenuItem(MenuId.MenubarFileMenu, '6_close', 'test.closeWindow');
		addMenuItem(
			MenuId.MenubarPreferencesMenu,
			'2_configuration',
			'workbench.profiles.actions.manageProfiles'
		);
		addMenuItem(MenuId.MenubarPreferencesMenu, '2_configuration', 'test.settings');
		addMenuItem(runSubmenu, 'any', 'test.newBreakpoint');
		const { contextKeys, executed, instantiationService } = createServices();
		const menuService = instantiationService.createInstance(
			OmniLandingMenuService
		);

		const entries: { [id: string]: boolean } = {};
		const actions: MenuItemAction[] = [];
		const read = (action: unknown) => {
			if (action instanceof SubmenuItemAction) {
				action.actions.forEach(read);
			} else if (action instanceof MenuItemAction) {
				entries[action.id] = action.enabled;
				actions.push(action);
			}
		};
		for (const id of [
			MenuId.MenubarFileMenu,
			MenuId.MenubarViewMenu,
			MenuId.MenubarPreferencesMenu,
			MenuId.MenubarGoMenu,
			MenuId.MenubarDebugMenu,
		]) {
			menuService.getMenuActions(id, contextKeys)
				.forEach(([, actions]) => actions.forEach(read));
		}
		await actions.find(action => action.id === 'test.zoom')!.run();

		const expected = {
			'test.palette': true,
			'test.view': false,
			'test.panel': false,
			'test.zoom': true,
			'workbench.action.closeFolder': false,
			'test.closeWindow': true,
			'workbench.profiles.actions.manageProfiles': false,
			'test.settings': true,
			'test.goToFile': true,
			'test.group2': false,
			'test.newBreakpoint': false,
		};
		assert.deepStrictEqual({
			entries: Object.fromEntries(
				Object.keys(expected).map(id => [id, entries[id]])
			),
			executed,
		}, { entries: expected, executed: ['test.zoom'] });
	});

	test('names only groups and commands that VS Code registers', () => {
		const { instantiationService } = createServices();
		const viewContainers = Registry.as<IViewContainersRegistry>(
			ViewExtensions.ViewContainersRegistry
		);
		// The views of each place get their menu entries from this service.
		for (const location of [
			ViewContainerLocation.Sidebar,
			ViewContainerLocation.AuxiliaryBar,
			ViewContainerLocation.Panel,
		]) {
			const id = `test.container${location}`;
			const container = viewContainers.registerViewContainer({
				id,
				title: { value: id, original: id },
				ctorDescriptor: new SyncDescriptor(
					ViewPaneContainer<object>,
					[id, { mergeViewWithContainerWhenSingleView: true }]
				),
				openCommandActionDescriptor: { id, mnemonicTitle: id },
			}, location);
			store.add(toDisposable(() =>
				viewContainers.deregisterViewContainer(container)));
		}
		instantiationService.stub(
			IViewDescriptorService,
			store.add(instantiationService.createInstance(ViewDescriptorService))
		);
		// The service does not remove these again, so they stay out of the way.
		const paneComposites = 'test.omniApplicationMenu.paneComposites';
		Registry.add(paneComposites, store.add(new PaneCompositeRegistry()));
		instantiationService.stub(
			IPaneCompositePartService,
			new class extends mock<IPaneCompositePartService>() {
				override readonly onDidPaneCompositeOpen = Event.None;
				override readonly onDidPaneCompositeClose = Event.None;
				override getRegistryId = () => paneComposites;
			}()
		);
		store.add(instantiationService.createInstance(ViewsService));

		const unknown: string[] = [];
		for (const [menu, { groups = [], commands = [] }] of workbenchEntries) {
			const items = MenuRegistry.getMenuItems(menu);
			unknown.push(
				...groups.filter(group =>
					!items.some(item => item.group === group)),
				...commands.filter(command => !items.some(item =>
					isIMenuItem(item) && item.command.id === command))
			);
		}

		// The desktop smoke covers these. Registering them here would change
		// other suites, which share this page.
		assert.deepStrictEqual(
			unknown,
			['workbench.view.extensions', '2_editor_nav']
		);
	});

	test('shows either its own menu or a native one, as the main process does', () => {
		// The shell defaults the menu style to `custom`.
		class ShellConfigurationService extends TestConfigurationService {
			constructor(
				titleBarStyle: string,
				private readonly userMenuStyle?: string
			) {
				super({
					window: {
						titleBarStyle,
						menuStyle: userMenuStyle ?? 'custom',
					},
				});
			}
			override inspect<T>(key: string) {
				const value = super.inspect<T>(key);
				return key === MenuSettings.MenuStyle
					? { ...value, userValue: this.userMenuStyle as T }
					: value;
			}
		}
		const read = (titleBarStyle: string, userMenuStyle?: string) => {
			const configuration =
				new ShellConfigurationService(titleBarStyle, userMenuStyle);
			return {
				button: canShowOmniApplicationMenu(configuration),
				native: hasOmniNativeMenu(configuration),
			};
		};

		const button = { button: true, native: false };
		const native = { button: false, native: true };
		assert.deepStrictEqual({
			custom: read('custom'),
			customWithNativeMenu: read('custom', 'native'),
			native: read('native'),
			nativeWithInheritedMenu: read('native', 'inherit'),
			nativeWithCustomMenu: read('native', 'custom'),
			nativeWithNativeMenu: read('native', 'native'),
		}, {
			custom: button,
			customWithNativeMenu: button,
			native,
			nativeWithInheritedMenu: native,
			nativeWithCustomMenu: button,
			nativeWithNativeMenu: native,
		});
	});

	test('shows no logo with a native title bar', () => {
		const { element, setLanding } = createTitlebar({
			titleBarStyle: 'native',
			menuStyle: 'custom',
		});

		setLanding(true);

		assert.deepStrictEqual(
			readStrip(element),
			['Application Menu', 'left-toolbar-container']
		);
	});

	test('never shows in an auxiliary window', () => {
		const { contextKeys, instantiationService } = createServices();
		const element = $('.part.titlebar');
		const part = store.add(instantiationService.createInstance(
			AuxiliaryTitlebarPart,
			element
		));
		part.create(element);
		LandingVisibleContext.bindTo(contextKeys).set(true);

		assert.deepStrictEqual(
			{ strip: readStrip(element), zoomable: part.hasZoomableElements },
			{ strip: hidden, zoomable: false }
		);
	});
});
