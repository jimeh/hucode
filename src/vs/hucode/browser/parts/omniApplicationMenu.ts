/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $ } from '../../../base/browser/dom.js';
import {
	HorizontalDirection,
	IMenuDirection,
	VerticalDirection,
} from '../../../base/browser/ui/menu/menu.js';
import { Separator } from '../../../base/common/actions.js';
import { Disposable, toDisposable } from '../../../base/common/lifecycle.js';
import { autorun } from '../../../base/common/observable.js';
import { isMacintosh, isNative } from '../../../base/common/platform.js';
import {
	IMenu,
	IMenuActionOptions,
	IMenuCreateOptions,
	IMenuService,
	MenuId,
	MenuItemAction,
	SubmenuItemAction,
} from '../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import { IConfigurationService } from
	'../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, IContextKeyService } from
	'../../../platform/contextkey/common/contextkey.js';
import { IInstantiationService } from
	'../../../platform/instantiation/common/instantiation.js';
import { ServiceCollection } from
	'../../../platform/instantiation/common/serviceCollection.js';
import {
	observableConfigValue,
	observableContextKey,
} from '../../../platform/observable/common/platformObservableUtils.js';
import { isHucodeHostedWorkbenchAction } from
	'../../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	hasNativeTitlebar,
	MenuBarVisibility,
	MenuSettings,
	MenuStyleConfiguration,
} from '../../../platform/window/common/window.js';
import { CustomMenubarControl } from
	'../../../workbench/browser/parts/titlebar/menubarControl.js';
import { LandingVisibleContext } from '../omniProjectsSidebarActions.js';

/**
 * Whether the main process gives the window a native application menu, which
 * the shell then has to fill. On Windows and Linux it does so with a native
 * title bar and does not know that the shell defaults `window.menuStyle` to
 * `custom`, so only the user's own value counts.
 */
export function hasOmniNativeMenu(
	configurationService: IConfigurationService
): boolean {
	if (!isNative) {
		return false;
	}
	return isMacintosh || (
		hasNativeTitlebar(configurationService)
		&& configurationService.inspect(MenuSettings.MenuStyle).userValue
		!== MenuStyleConfiguration.CUSTOM
	);
}

/**
 * Whether the shell has to show the application menu itself, which is wherever
 * a desktop window has no native one.
 */
export function canShowOmniApplicationMenu(
	configurationService: IConfigurationService
): boolean {
	return isNative && !hasOmniNativeMenu(configurationService);
}

/** The entries of one menu that need a workbench. */
interface IWorkbenchEntries {
	/** The whole menu with its submenus. */
	readonly all?: boolean;
	readonly groups?: readonly string[];
	readonly commands?: readonly string[];
}

/**
 * The entries of the application menu that do nothing, or harm, without a
 * workbench. Rules by menu and group also cover the entries that VS Code adds
 * to them later. Exported for its test.
 */
export const workbenchEntries: ReadonlyMap<MenuId, IWorkbenchEntries> = new Map([
	[MenuId.MenubarFileMenu, {
		groups: ['3_workspace'],
	}],
	[MenuId.MenubarPreferencesMenu, {
		commands: ['workbench.view.extensions'],
	}],
	[MenuId.MenubarEditMenu, { groups: ['4_find_global'] }],
	[MenuId.MenubarGoMenu, { groups: ['2_editor_nav'] }],
	[MenuId.MenubarViewMenu, {
		// Views, and the browser, which would open in the hidden editor part.
		groups: ['3_sidebar', '4_auxbar', '5_panel'],
		commands: ['workbench.action.openView'],
	}],
	[MenuId.MenubarAppearanceMenu, {
		groups: ['2_workbench_layout', '3_workbench_layout_move'],
		commands: [
			'workbench.action.toggleZenMode',
			'workbench.action.toggleCenteredLayout',
		],
	}],
	// The shell shows editors only in a modal, which has no layout.
	[MenuId.MenubarLayoutMenu, { all: true }],
	[MenuId.MenubarDebugMenu, { all: true }],
	[MenuId.MenubarTerminalMenu, { all: true }],
	[MenuId.MenubarHelpMenu, { commands: ['workbench.action.askVScode'] }],
]);

type MenuActionGroups = ReturnType<IMenu['getActions']>;

/**
 * Creates the menus of the application menu with the entries that need a
 * workbench disabled. The shell always reports a workspace of its own, so the
 * conditions of these entries cannot tell that no workbench is open.
 */
export class OmniLandingMenuService implements IMenuService {

	declare readonly _serviceBrand: undefined;

	constructor(
		@IMenuService private readonly menuService: IMenuService,
		@ICommandService private readonly commandService: ICommandService,
	) { }

	createMenu(
		id: MenuId,
		contextKeyService: IContextKeyService,
		options?: IMenuCreateOptions
	): IMenu {
		const menu = this.menuService.createMenu(id, contextKeyService, options);
		return {
			onDidChange: menu.onDidChange,
			getActions: actionOptions => this.disableWorkbenchEntries(
				id,
				menu.getActions(actionOptions),
				contextKeyService,
				actionOptions
			),
			dispose: () => menu.dispose(),
		};
	}

	getMenuActions(
		id: MenuId,
		contextKeyService: IContextKeyService,
		options?: IMenuActionOptions
	): MenuActionGroups {
		return this.disableWorkbenchEntries(
			id,
			this.menuService.getMenuActions(id, contextKeyService, options),
			contextKeyService,
			options
		);
	}

	getMenuContexts(id: MenuId): ReadonlySet<string> {
		return this.menuService.getMenuContexts(id);
	}

	resetHiddenStates(menuIds?: readonly MenuId[]): void {
		this.menuService.resetHiddenStates(menuIds);
	}

	private disableWorkbenchEntries(
		id: MenuId,
		groups: MenuActionGroups,
		contextKeyService: IContextKeyService,
		options: IMenuActionOptions | undefined,
		disableAll = false
	): MenuActionGroups {
		const entries = workbenchEntries.get(id);
		return groups.map(([group, actions]) => {
			const disableGroup = disableAll
				|| !!entries?.all
				|| !!entries?.groups?.includes(group);
			return [group, actions.map(action => {
				if (action instanceof SubmenuItemAction) {
					// The action has lost the groups of its submenu.
					const submenu = action.item.submenu;
					const submenuGroups = this.disableWorkbenchEntries(
						submenu,
						this.menuService.getMenuActions(
							submenu,
							contextKeyService,
							options
						),
						contextKeyService,
						options,
						disableGroup
					);
					return new SubmenuItemAction(
						action.item,
						action.hideActions,
						Separator.join(...submenuGroups.map(([, actions]) => actions)),
						action.checked,
						action.groupTitle
					);
				}
				if (!disableGroup
					&& !entries?.commands?.includes(action.id)
					// The shell only ever sends these to a hosted workbench.
					&& !isHucodeHostedWorkbenchAction(action.id)) {
					return action;
				}
				return new MenuItemAction(
					{ ...action.item, precondition: ContextKeyExpr.false() },
					undefined,
					{ ...options, groupTitle: action.groupTitle },
					action.hideActions,
					action.menuKeybinding,
					contextKeyService,
					this.commandService
				);
			})];
		});
	}
}

/**
 * The application menu as one button. Its submenus open beside each other, and
 * `omniHost.css` places the menu itself below the button.
 */
class OmniMenubarControl extends CustomMenubarControl {

	protected override get currentMenubarVisibility(): MenuBarVisibility {
		return 'compact';
	}

	protected override get currentCompactMenuMode(): IMenuDirection {
		return {
			horizontal: HorizontalDirection.Right,
			vertical: VerticalDirection.Below,
		};
	}
}

/**
 * Shows the app icon and the application menu before `before` in `container`
 * while the landing view is showing, where a hosted workbench shows its own.
 * Create it only where {@link canShowOmniApplicationMenu} allows.
 */
export class OmniApplicationMenu extends Disposable {

	constructor(
		container: HTMLElement,
		before: HTMLElement,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IInstantiationService instantiationService: IInstantiationService,
	) {
		super();

		const landingVisible = observableContextKey<boolean>(
			LandingVisibleContext.key,
			contextKeyService
		);
		const visibility = observableConfigValue<MenuBarVisibility>(
			MenuSettings.MenuBarVisibility,
			'classic',
			configurationService
		);

		if (!hasNativeTitlebar(configurationService)) {
			this._register(autorun(reader => {
				if (!landingVisible.read(reader)) {
					return;
				}
				const appIcon = container.insertBefore(
					$('div.window-appicon', { 'aria-hidden': true }),
					before
				);
				reader.store.add(toDisposable(() => appIcon.remove()));
			}));
		}

		// The control listens on the window for Alt and mnemonics, so hiding it
		// would let it open behind a hosted workbench.
		this._register(autorun(reader => {
			if (!landingVisible.read(reader)
				|| visibility.read(reader) === 'hidden') {
				return;
			}

			const landingInstantiationService = reader.store.add(
				instantiationService.createChild(new ServiceCollection([
					IMenuService,
					instantiationService.createInstance(OmniLandingMenuService),
				]))
			);
			// Disposed before its element, so that it can close an open menu.
			const control = reader.store.add(
				landingInstantiationService.createInstance(OmniMenubarControl)
			);

			const element = container.insertBefore($('div.menubar'), before);
			reader.store.add(toDisposable(() => element.remove()));
			control.create(element);
		}));
	}
}
