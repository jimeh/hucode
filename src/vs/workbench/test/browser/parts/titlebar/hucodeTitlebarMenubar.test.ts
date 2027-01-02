/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { $, append, scheduleAtNextAnimationFrame } from '../../../../../base/browser/dom.js';
import { installHucodeWindowCenter } from '../../../../../base/browser/hucodeWindowCenter.js';
import { unthemedMenuStyles } from '../../../../../base/browser/ui/menu/menu.js';
import { MenuBar } from '../../../../../base/browser/ui/menu/menubar.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { toAction } from '../../../../../base/common/actions.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IMenu, IMenuService, MenuId, MenuItemAction } from '../../../../../platform/actions/common/actions.js';
import { HucodeMenuId } from '../../../../../platform/actions/common/hucodeMenuIds.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { CustomMenubarControl } from '../../../../browser/parts/titlebar/menubarControl.js';
import { BrowserTitlebarPart } from '../../../../browser/parts/titlebar/titlebarPart.js';
import { WindowTitle } from '../../../../browser/parts/titlebar/windowTitle.js';
import { IEditorPartOptions } from '../../../../common/editor.js';
import { IEditorGroupsContainer } from '../../../../services/editor/common/editorGroupsService.js';
import { EditorActionsLocation, EditorTabsMode, IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { TestContextMenuService, TestLayoutService, TestMenuService, workbenchInstantiationService } from '../../workbenchTestServices.js';

(isMacintosh ? suite.skip : suite)('Hucode title bar menu bar', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	const MENUS = ['File', 'Edit', 'Selection', 'View', 'Go', 'Run', 'Terminal', 'Help'];
	const MENU_WIDTH = 50;
	const HEIGHT = 35;

	let frames: FrameRequestCallback[];
	let observers: Set<TestResizeObserver>;

	/** Reports sizes at the end of a frame, as the browser does. */
	class TestResizeObserver implements ResizeObserver {
		private readonly sizes = new Map<Element, string>();
		constructor(private readonly callback: ResizeObserverCallback) { observers.add(this); }
		observe(target: Element): void { this.sizes.set(target, ''); }
		unobserve(target: Element): void { this.sizes.delete(target); }
		disconnect(): void { observers.delete(this); }
		deliver(): boolean {
			let resized = false;
			for (const [target, previous] of this.sizes) {
				const { width, height } = target.getBoundingClientRect();
				const size = `${width}x${height}`;
				if (size !== previous) {
					this.sizes.set(target, size);
					resized = true;
				}
			}
			if (resized) {
				this.callback([], this);
			}
			return resized;
		}
	}

	setup(async () => {
		// `scheduleAtNextAnimationFrame` requests no new frame while one is
		// pending, so a frame that an earlier suite left behind has to come first.
		await new Promise<void>(resolve => scheduleAtNextAnimationFrame(mainWindow, resolve, Number.MIN_SAFE_INTEGER));

		// The hidden window of the test runner renders about one frame per second.
		frames = [];
		observers = new Set();
		sinon.stub(mainWindow, 'requestAnimationFrame').callsFake(callback => frames.push(callback));
		sinon.stub(mainWindow, 'ResizeObserver').value(TestResizeObserver);
	});

	teardown(() => {
		sinon.restore();
		// Later suites get no frame while one of these is pending.
		frames.forEach(callback => callback(0));
	});

	/** Renders until nothing changes anymore, which has to happen soon. */
	function settle(): void {
		for (let i = 0; i < 6; i++) {
			const callbacks = frames;
			frames = [];
			callbacks.forEach(callback => callback(0));
			const resized = [...observers].map(observer => observer.deliver()).includes(true);
			if (!resized && frames.length === 0) {
				return;
			}
		}
		assert.fail('The title bar does not settle');
	}

	/** The title bar of a hosted workbench, with the menu bar widget itself. */
	function createTitlebar() {
		const workbench = append(mainWindow.document.body, $('.monaco-workbench.linux'));
		workbench.style.cssText = 'position: fixed; left: 0; top: 0;';
		disposables.add(toDisposable(() => workbench.remove()));
		disposables.add(installHucodeWindowCenter({ container: workbench, readLeftInset: () => 0 }));
		const container = append(workbench, $('.part.titlebar'));
		container.style.height = `${HEIGHT}px`;

		const projectsButtonsEmitter = disposables.add(new Emitter<void>());
		let projectsButtons: MenuItemAction[] = [];
		const instantiationService = workbenchInstantiationService(undefined, disposables);
		instantiationService.stub(IConfigurationService, new TestConfigurationService({
			window: { menuBarVisibility: 'classic', titleBarStyle: 'custom', commandCenter: true },
			workbench: { layoutControl: { enabled: false } },
		}));
		instantiationService.stub(IContextMenuService, new TestContextMenuService());
		instantiationService.stub(IWorkbenchLayoutService, new class extends TestLayoutService {
			override mainContainer = workbench;
			override getContainer(): HTMLElement { return workbench; }
		}());
		const createAction = (id: string) => instantiationService.createInstance(
			MenuItemAction, { id, title: id, icon: Codicon.add }, undefined, undefined, undefined, undefined
		);
		instantiationService.stub(IMenuService, new class extends TestMenuService {
			override createMenu(id: MenuId): IMenu {
				switch (id) {
					case HucodeMenuId.TitleBarLeft:
						return { onDidChange: projectsButtonsEmitter.event as Event<never>, dispose: () => undefined, getActions: () => [['navigation', projectsButtons]] };
					case MenuId.TitleBarAdjacentCenter:
						return { onDidChange: Event.None, dispose: () => undefined, getActions: () => [['navigation', [createAction('agents')]]] };
					default:
						return { onDidChange: Event.None, dispose: () => undefined, getActions: () => [] };
				}
			}
		}());
		instantiationService.stubInstance(WindowTitle, { dispose() { } });
		let menubar: MenuBar;
		instantiationService.stubInstance(CustomMenubarControl, {
			onVisibilityChange: Event.None,
			onFocusStateChange: Event.None,
			create(parent) {
				menubar = disposables.add(new MenuBar(parent, { enableMnemonics: false, visibility: 'classic' }, unthemedMenuStyles));
				menubar.push(MENUS.map(label => ({ label, actions: [toAction({ id: label, label, run: () => { } })] })));
				return parent;
			},
			layout() { menubar.update(); },
			dispose() { },
		});
		const groups = new class extends mock<IEditorGroupsContainer>() {
			override onDidChangeEditorPartOptions = Event.None;
			override partOptions = { editorActionsLocation: EditorActionsLocation.DEFAULT, showTabs: EditorTabsMode.MULTIPLE } as IEditorPartOptions;
		}();
		const part = disposables.add(instantiationService.createInstance(BrowserTitlebarPart, Parts.TITLEBAR_PART, mainWindow, groups));
		part.create(container);

		// Known sizes, whatever the fonts of this system.
		const query = (selector: string) => container.querySelector<HTMLElement>(selector)!;
		for (const button of container.querySelectorAll<HTMLElement>('.menubar-menu-button[aria-label]')) {
			if (MENUS.includes(button.getAttribute('aria-label')!)) {
				button.style.cssText += `flex: none; width: ${MENU_WIDTH}px;`;
			}
		}
		query('.window-title').replaceChildren(Object.assign($('div'), { style: 'width: 350px' }));
		const controls = append(query('.titlebar-right'), $('div'));
		controls.style.cssText = 'flex: none; width: 126px; height: 20px;';
		const optionalToolbar = query('.center-adjacent-toolbar-container');
		const optionalAction = query('.center-adjacent-toolbar-container .action-item');
		optionalAction.style.cssText = 'flex: none; width: 24px;';

		return {
			layout(width: number): void {
				workbench.style.width = `${width}px`;
				part.layout(width, HEIGHT);
				settle();
			},
			setControlsWidth(width: number): void {
				controls.style.width = `${width}px`;
				settle();
			},
			/** Some actions show a label while the mouse or the focus is on them. */
			setOptionalActionWidth(width: number): void {
				optionalAction.style.width = `${width}px`;
				settle();
			},
			setProjectsButtons(count: number): void {
				projectsButtons = Array.from({ length: count }, (_, index) => createAction(`projects${index}`));
				projectsButtonsEmitter.fire();
				settle();
			},
			read() {
				const buttons = [...container.querySelectorAll<HTMLElement>('.menubar > .menubar-menu-button')].filter(button => button.style.visibility !== 'hidden');
				const bounds = buttons.map(button => button.getBoundingClientRect());
				return {
					shown: buttons.map(button => button.getAttribute('aria-label')).join(' '),
					clear: Math.max(...bounds.map(rect => rect.right)) <= Math.min(
						query('.menubar').getBoundingClientRect().right,
						query('.titlebar-center').getBoundingClientRect().left
					) + 0.5,
					optionalAction: optionalToolbar.offsetWidth > 0,
					projectsButtons: query('.hucode-titlebar-left-action-toolbar-container').offsetWidth > 0,
					controlsInWindow: controls.getBoundingClientRect().right <= workbench.getBoundingClientRect().right + 0.5,
				};
			},
		};
	}

	test('moves menus into the overflow menu when other controls take their room', () => {
		const titlebar = createTitlebar();
		titlebar.layout(1300);
		const alone = titlebar.read();
		titlebar.setProjectsButtons(4);
		const besideButtons = titlebar.read();
		titlebar.setProjectsButtons(0);
		const aloneAgain = titlebar.read();
		titlebar.setControlsWidth(600);
		const besideWideControls = titlebar.read();
		assert.deepStrictEqual({ alone, besideButtons, aloneAgain, besideWideControls }, {
			alone: { shown: MENUS.join(' '), clear: true, optionalAction: true, projectsButtons: false, controlsInWindow: true },
			besideButtons: { shown: 'File Edit Selection View Go More', clear: true, optionalAction: true, projectsButtons: true, controlsInWindow: true },
			aloneAgain: { shown: MENUS.join(' '), clear: true, optionalAction: true, projectsButtons: false, controlsInWindow: true },
			besideWideControls: { shown: 'File Edit Selection More', clear: true, optionalAction: true, projectsButtons: false, controlsInWindow: true },
		});
	});

	test('keeps the overflow menu and the window controls reachable in a narrow title bar', () => {
		const titlebar = createTitlebar();
		titlebar.setProjectsButtons(4);
		const states = [800, 400, 800].map(width => {
			titlebar.layout(width);
			return titlebar.read();
		});
		assert.deepStrictEqual(states, [
			{ shown: 'More', clear: true, optionalAction: true, projectsButtons: true, controlsInWindow: true },
			// There is no room for everything, so the Projects buttons give way.
			{ shown: 'More', clear: true, optionalAction: false, projectsButtons: false, controlsInWindow: true },
			{ shown: 'More', clear: true, optionalAction: true, projectsButtons: true, controlsInWindow: true },
		]);
	});

	test('keeps an action that grows while the mouse or the focus is on it', () => {
		const titlebar = createTitlebar();
		titlebar.setProjectsButtons(4);
		titlebar.layout(560);
		const states = [24, 130, 24].map(width => {
			titlebar.setOptionalActionWidth(width);
			return titlebar.read();
		});
		assert.deepStrictEqual(states, [
			{ shown: 'More', clear: true, optionalAction: true, projectsButtons: true, controlsInWindow: true },
			// Hiding the action would end what made it grow, so it would come back.
			{ shown: 'More', clear: true, optionalAction: true, projectsButtons: false, controlsInWindow: true },
			{ shown: 'More', clear: true, optionalAction: true, projectsButtons: true, controlsInWindow: true },
		]);
	});
});
