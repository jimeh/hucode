/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { CodeWindow, mainWindow } from '../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { mock } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { ContextKeyService } from '../../../../platform/contextkey/browser/contextKeyService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../platform/configuration/test/common/testConfigurationService.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { TestInstantiationService } from '../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { TestColorTheme, TestThemeService } from '../../../../platform/theme/test/common/testThemeService.js';
import { IUpdateService, StateType } from '../../../../platform/update/common/update.js';
import { HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE, IHucodeHostedShellState } from '../../../../platform/window/common/hucodeHostedShellService.js';
import { ActivitybarPart } from '../../../browser/parts/activitybar/activitybarPart.js';
import { IPaneCompositePart } from '../../../browser/parts/paneCompositePart.js';
import { MainStatusbarPart } from '../../../browser/parts/statusbar/statusbarPart.js';
import { BrowserTitlebarPart } from '../../../browser/parts/titlebar/titlebarPart.js';
import { WindowTitle } from '../../../browser/parts/titlebar/windowTitle.js';
import { ViewContainerLocation } from '../../../common/views.js';
import { MODERN_ACTIVITY_BAR_BACKGROUND, MODERN_ACTIVITY_BAR_INACTIVE_BACKGROUND, STATUS_BAR_BACKGROUND, STATUS_BAR_INACTIVE_BACKGROUND, TITLE_BAR_ACTIVE_BACKGROUND, TITLE_BAR_INACTIVE_BACKGROUND } from '../../../common/theme.js';
import { IActivityService } from '../../../services/activity/common/activity.js';
import { IEditorGroupsContainer } from '../../../services/editor/common/editorGroupsService.js';
import { IHostService } from '../../../services/host/browser/host.js';
import { HucodeHostedWindowActivity, isHucodeHostedWindowInactive } from '../../../services/host/browser/hucodeHostedWindowActivity.js';
import { IWorkbenchLayoutService, LayoutSettings, Parts } from '../../../services/layout/browser/layoutService.js';
import { TestActivityService, TestContextService, TestStorageService } from '../../common/workbenchTestServices.js';
import { TestContextMenuService, TestHostService, TestLayoutService, workbenchInstantiationService } from '../workbenchTestServices.js';

suite('HucodeHostedWindowActivity', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const shellState = (ownerWindowFocused: boolean, active = true): IHucodeHostedShellState => ({
		...HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
		available: true,
		active,
		visible: active,
		ownerWindowFocused,
	});

	function createActivity(initialState: Promise<IHucodeHostedShellState> = new DeferredPromise<IHucodeHostedShellState>().p) {
		const stateEmitter = store.add(new Emitter<IHucodeHostedShellState>());
		const activity = store.add(new HucodeHostedWindowActivity({
			onDidChangeState: stateEmitter.event,
			getState: () => initialState,
		}));
		return { activity, setState: (state: IHucodeHostedShellState) => stateEmitter.fire(state) };
	}

	test('follows the owner window rather than the instance or its connection', () => {
		const { activity, setState } = createActivity();
		const states = [activity.isActive];
		store.add(activity.onDidChange(() => states.push(activity.isActive)));

		setState(shellState(true, true));
		setState(shellState(true, false));
		setState(shellState(false, false));
		setState(HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE);
		setState(shellState(false, true));
		setState(shellState(true, true));

		assert.deepStrictEqual(states, [true, false, true]);
	});

	test('applies the initial state unless a newer one arrived first', async () => {
		const snapshot = new DeferredPromise<IHucodeHostedShellState>();
		const initial = createActivity(snapshot.p);
		const superseded = createActivity(snapshot.p);
		superseded.setState(shellState(true));

		await snapshot.complete(shellState(false));
		await snapshot.p;

		assert.deepStrictEqual(
			[initial.activity.isActive, superseded.activity.isActive],
			[false, true]
		);
	});

	test('leaves regular workbenches and auxiliary windows to the regular rules', () => {
		const { activity } = createActivity();
		const hosted = new class extends TestHostService {
			readonly hucodeHostedWindowActivity = activity;
		}();

		assert.deepStrictEqual([
			isHucodeHostedWindowInactive(new TestHostService(), mainWindow),
			isHucodeHostedWindowInactive(hosted, { vscodeWindowId: mainWindow.vscodeWindowId + 1 }),
			isHucodeHostedWindowInactive(hosted, mainWindow),
		], [undefined, undefined, false]);
	});

	test('window chrome ignores workbench switches and follows the owner window', () => {
		const { activity, setState } = createActivity();
		const hostService = new class extends TestHostService {
			readonly hucodeHostedWindowActivity = activity;
		}();
		// The keyboard is in the shell, so neither the host nor the document of
		// this workbench has focus while the chrome is first painted.
		hostService.setFocus(false);

		const active = '#111111', inactive = '#222222';
		const themeService = new TestThemeService(new TestColorTheme({
			[TITLE_BAR_ACTIVE_BACKGROUND]: active,
			[TITLE_BAR_INACTIVE_BACKGROUND]: inactive,
			[STATUS_BAR_BACKGROUND]: active,
			[STATUS_BAR_INACTIVE_BACKGROUND]: inactive,
			[MODERN_ACTIVITY_BAR_BACKGROUND]: active,
			[MODERN_ACTIVITY_BAR_INACTIVE_BACKGROUND]: inactive,
		}));
		const configurationService = new TestConfigurationService({ [LayoutSettings.MODERN_UI]: true });
		const parts = [
			createTitlebar(hostService, themeService),
			createStatusbar(hostService, themeService, configurationService),
			createActivitybar(hostService, themeService, configurationService),
		];
		const containers = parts.map(part => {
			const container = document.createElement('div');
			part.create(container);
			return container;
		});
		const colors = () => containers.map(container => container.style.backgroundColor);

		const initially = colors();
		setState(shellState(true, true));
		hostService.setFocus(true);
		setState(shellState(true, false));
		hostService.setFocus(false);
		const hidden = colors();
		setState(shellState(false, false));
		const windowBlurred = colors();
		setState(shellState(true, false));
		const windowFocused = colors();

		const allActive = Array(3).fill('rgb(17, 17, 17)');
		assert.deepStrictEqual({ initially, hidden, windowBlurred, windowFocused }, {
			initially: allActive,
			hidden: allActive,
			windowBlurred: Array(3).fill('rgb(34, 34, 34)'),
			windowFocused: allActive,
		});
	});

	function createTitlebar(hostService: IHostService, themeService: IThemeService) {
		class TestTitlebarPart extends BrowserTitlebarPart {
			protected override createContentArea(parent: HTMLElement): HTMLElement {
				this.element = parent;
				return parent;
			}
		}
		const root = document.createElement('div');
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(IHostService, hostService);
		instantiationService.stub(IThemeService, themeService);
		instantiationService.stub(IContextMenuService, new TestContextMenuService());
		instantiationService.stub(IWorkbenchLayoutService, new class extends TestLayoutService {
			override getContainer(): HTMLElement { return root; }
		}());
		instantiationService.stub(IUpdateService, new class extends mock<IUpdateService>() {
			override readonly onStateChange = Event.None;
			override get state() { return { type: StateType.Uninitialized as const }; }
		}());
		instantiationService.stub(IActivityService, new TestActivityService());
		instantiationService.stubInstance(WindowTitle, { dispose() { } });
		const groups = new class extends mock<IEditorGroupsContainer>() {
			override onDidChangeEditorPartOptions = Event.None;
		}();
		const targetWindow = new class extends mock<CodeWindow>() {
			override vscodeWindowId = mainWindow.vscodeWindowId;
			override document = new class extends mock<Document>() {
				override hasFocus(): boolean { return false; }
			}();
		}();
		return store.add(instantiationService.createInstance(TestTitlebarPart, Parts.TITLEBAR_PART, targetWindow, groups));
	}

	function createStatusbar(hostService: IHostService, themeService: IThemeService, configurationService: TestConfigurationService) {
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(IConfigurationService, configurationService);
		instantiationService.stub(IHoverService, new class extends mock<IHoverService>() { });
		return store.add(new class extends MainStatusbarPart {
			protected override hasWindowFocus(): boolean { return false; }
		}(
			instantiationService,
			themeService,
			new TestContextService(),
			store.add(new TestStorageService()),
			new TestLayoutService(),
			new TestContextMenuService(),
			store.add(new ContextKeyService(configurationService)),
			configurationService,
			hostService,
		));
	}

	function createActivitybar(hostService: IHostService, themeService: IThemeService, configurationService: TestConfigurationService) {
		const layoutService = new TestLayoutService();
		// A hidden part does not create its composite bar, which needs more services.
		layoutService.isVisible = () => false;
		return store.add(new ActivitybarPart(
			ViewContainerLocation.Sidebar,
			new class extends mock<IPaneCompositePart>() { },
			new class extends mock<IInstantiationService>() { },
			layoutService,
			themeService,
			store.add(new TestStorageService()),
			configurationService,
			hostService,
		));
	}
});
