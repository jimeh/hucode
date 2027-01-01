/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { unthemedButtonStyles } from '../../../../base/browser/ui/button/button.js';
import { unthemedCountStyles } from '../../../../base/browser/ui/countBadge/countBadge.js';
import { unthemedInboxStyles } from '../../../../base/browser/ui/inputbox/inputBox.js';
import { unthemedKeybindingLabelOptions } from '../../../../base/browser/ui/keybindingLabel/keybindingLabel.js';
import { unthemedListStyles } from '../../../../base/browser/ui/list/listWidget.js';
import { unthemedProgressBarOptions } from '../../../../base/browser/ui/progressbar/progressbar.js';
import { unthemedToggleStyles } from '../../../../base/browser/ui/toggle/toggle.js';
import { installHucodeWindowCenter, refreshHucodeWindowCenter } from '../../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter } from '../../../../base/common/event.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { IAccessibilityService } from '../../../accessibility/common/accessibility.js';
import { TestAccessibilityService } from '../../../accessibility/test/common/testAccessibilityService.js';
import { IConfigurationService } from '../../../configuration/common/configuration.js';
import { TestConfigurationService } from '../../../configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from '../../../contextkey/browser/contextKeyService.js';
import { IContextKeyService } from '../../../contextkey/common/contextkey.js';
import { IContextViewService } from '../../../contextview/browser/contextView.js';
import { ContextViewService } from '../../../contextview/browser/contextViewService.js';
import { TestInstantiationService } from '../../../instantiation/test/common/instantiationServiceMock.js';
import { IKeybindingService } from '../../../keybinding/common/keybinding.js';
import { NoMatchingKb } from '../../../keybinding/common/keybindingResolver.js';
import { ILayoutService } from '../../../layout/browser/layoutService.js';
import { IListService, ListService } from '../../../list/browser/listService.js';
import { InMemoryStorageService, IStorageService, StorageScope, StorageTarget } from '../../../storage/common/storage.js';
import { IThemeService } from '../../../theme/common/themeService.js';
import { TestThemeService } from '../../../theme/test/common/testThemeService.js';
import { QuickInputController } from '../../browser/quickInputController.js';

const VIEW_STATE_KEY = 'workbench.quickInput.viewState';
const HEIGHT = 800;
const TITLE_BAR_HEIGHT = 35;
/** The quick input is 600px wide in every container of these tests. */
const WIDGET_WIDTH = 600;
const AUXILIARY_WIDTH = 1200;

interface IViewState {
	readonly top?: number;
	readonly left?: number;
	readonly centered?: false;
}

suite('HucodeQuickInputCenter', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	/** Shows a quick pick with `viewState` restored, beside a 300px sidebar if hosted. */
	function create(hosted: boolean, viewState?: IViewState, width = 1600) {
		let inset = 300;
		const container = mainWindow.document.createElement('div');
		container.className = 'monaco-workbench';
		const size = () => {
			container.style.cssText = `position: fixed; left: 0; top: 0; width: ${width}px; height: ${HEIGHT}px;`;
		};
		size();
		mainWindow.document.body.appendChild(container);
		store.add(toDisposable(() => container.remove()));
		if (hosted) {
			store.add(installHucodeWindowCenter({ container, readLeftInset: () => inset }));
		}

		// The widget only moves between documents, so this needs its own.
		const auxiliaryFrame = mainWindow.document.createElement('iframe');
		mainWindow.document.body.appendChild(auxiliaryFrame);
		store.add(toDisposable(() => auxiliaryFrame.remove()));
		const auxiliaryContainer = auxiliaryFrame.contentDocument!.createElement('div');
		let auxiliaryWidth = AUXILIARY_WIDTH;
		const sizeAuxiliary = () => {
			auxiliaryFrame.style.cssText = `position: fixed; left: 0; top: 0; width: ${auxiliaryWidth}px; height: ${HEIGHT}px; border: 0;`;
			auxiliaryContainer.style.cssText = `position: fixed; left: 0; top: 0; width: ${auxiliaryWidth}px; height: ${HEIGHT}px;`;
		};
		sizeAuxiliary();
		auxiliaryFrame.contentDocument!.body.appendChild(auxiliaryContainer);
		let activeContainer = container;

		const onDidLayoutContainer = store.add(new Emitter<{ container: HTMLElement; dimension: { width: number; height: number } }>());
		const storageService = store.add(new InMemoryStorageService());
		if (viewState) {
			storageService.store(VIEW_STATE_KEY, JSON.stringify(viewState), StorageScope.APPLICATION, StorageTarget.MACHINE);
		}
		const instantiationService = store.add(new TestInstantiationService());
		instantiationService.stub(IThemeService, new TestThemeService());
		instantiationService.stub(IConfigurationService, new TestConfigurationService());
		instantiationService.stub(IAccessibilityService, new TestAccessibilityService());
		instantiationService.stub(IListService, store.add(new ListService()));
		instantiationService.stub(IStorageService, storageService);
		instantiationService.stub(ILayoutService, {
			_serviceBrand: undefined,
			mainContainer: container,
			get activeContainer() { return activeContainer; },
			get activeContainerDimension() { return { width: activeContainer === container ? width : auxiliaryWidth, height: HEIGHT }; },
			activeContainerOffset: { top: TITLE_BAR_HEIGHT, quickPickTop: TITLE_BAR_HEIGHT },
			onDidLayoutContainer: onDidLayoutContainer.event,
			getContainer: () => container,
		});
		instantiationService.stub(IContextViewService, store.add(instantiationService.createInstance(ContextViewService)));
		instantiationService.stub(IContextKeyService, store.add(instantiationService.createInstance(ContextKeyService)));
		instantiationService.stub(IKeybindingService, {
			mightProducePrintableCharacter() { return false; },
			softDispatch() { return NoMatchingKb; },
		});

		const controller = store.add(instantiationService.createInstance(QuickInputController, {
			container,
			idPrefix: 'hucodeQuickInputCenter',
			ignoreFocusOut: () => true,
			returnFocus: () => { },
			backKeybindingLabel: () => undefined,
			setContextKey: () => undefined,
			linkOpenerDelegate: () => { },
			hoverDelegate: { showHover: () => undefined, delay: 200 },
			styles: {
				button: unthemedButtonStyles,
				countBadge: unthemedCountStyles,
				inputBox: unthemedInboxStyles,
				toggle: unthemedToggleStyles,
				keybindingLabel: unthemedKeybindingLabelOptions,
				list: unthemedListStyles,
				progressBar: unthemedProgressBarOptions,
				widget: {
					quickInputBackground: undefined,
					quickInputForeground: undefined,
					quickInputTitleBackground: undefined,
					widgetBorder: undefined,
					widgetShadow: undefined,
				},
				pickerGroup: { pickerGroupBorder: undefined, pickerGroupForeground: undefined },
			},
		}));
		const layout = () => {
			refreshHucodeWindowCenter();
			controller.layout({ width, height: HEIGHT }, TITLE_BAR_HEIGHT);
			onDidLayoutContainer.fire({ container, dimension: { width, height: HEIGHT } });
		};
		layout();
		const show = () => {
			const picker = store.add(controller.createQuickPick());
			picker.title = 'Title';
			picker.show();
			return picker;
		};
		let picker = show();

		const widget = container.querySelector<HTMLElement>('.quick-input-widget')!;
		const title = container.querySelector<HTMLElement>('.quick-input-titlebar')!;
		widget.style.position = 'absolute';
		const fire = (target: EventTarget, type: string, x: number, y: number, detail = 1) =>
			target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, detail }));

		return {
			controller,
			left: () => parseFloat(widget.style.left),
			stored: (): IViewState | undefined => {
				const value = storageService.get(VIEW_STATE_KEY, StorageScope.APPLICATION);
				return value && JSON.parse(value);
			},
			resize: (newWidth: number, newInset: number) => {
				width = newWidth;
				inset = newInset;
				size();
				layout();
			},
			/** Shows the quick input again, in an auxiliary window or the main one. */
			showIn: (where: 'auxiliary' | 'main') => {
				picker.hide();
				activeContainer = where === 'main' ? container : auxiliaryContainer;
				picker = show();
			},
			resizeAuxiliary: (newWidth: number) => {
				auxiliaryWidth = newWidth;
				sizeAuxiliary();
				controller.layout({ width: newWidth, height: HEIGHT }, TITLE_BAR_HEIGHT);
				onDidLayoutContainer.fire({ container: auxiliaryContainer, dimension: { width: newWidth, height: HEIGHT } });
			},
			/** Drags the widget until its left edge is at `left`. */
			drag: (left: number, top = 200) => {
				const rect = widget.getBoundingClientRect();
				fire(title, 'mousedown', rect.left + 20, rect.top + 2);
				fire(mainWindow, 'mousemove', left + 20, top + 2);
				fire(mainWindow, 'mouseup', left + 20, top + 2);
			},
			doubleClick: () => {
				const rect = widget.getBoundingClientRect();
				fire(title, 'mouseup', rect.left + 20, rect.top + 2, 2);
			},
		};
	}

	/** Left edge that centers the widget in a window of `width` and `inset`. */
	const centered = (width: number, inset: number) => (width - inset - WIDGET_WIDTH) / 2;

	test('a centered quick input stays in the middle of the window', () => {
		const lefts = [undefined, { top: 0.1, left: 0.5 }, { top: 0.1, left: 0.4969 }].map(viewState => {
			const fixture = create(true, viewState);
			const atStart = fixture.left();
			fixture.resize(1900, 0);
			const hidden = fixture.left();
			fixture.resize(1500, 400);
			return [atStart, hidden, fixture.left()];
		});
		const expected = [centered(1600, 300), centered(1900, 0), centered(1500, 400)];
		assert.deepStrictEqual(lefts, [expected, expected, expected]);
	});

	test('presets and snapping store the center, not where it is now', () => {
		const fixture = create(true);
		fixture.controller.setAlignment('top');
		const top = [fixture.left(), fixture.stored()?.left];
		fixture.controller.setAlignment('center');
		const center = [fixture.left(), fixture.stored()?.left];
		fixture.drag(centered(1600, 300) + 15);
		const snapped = [fixture.left(), fixture.stored()?.left];
		fixture.resize(1900, 0);

		assert.deepStrictEqual({ top, center, snapped, hidden: fixture.left() }, {
			top: [350, 0.5],
			center: [350, 0.5],
			snapped: [350, 0.5],
			hidden: 650,
		});
	});

	test('the middle of the workbench is a place like any other', () => {
		const middle = centered(1600, 0);
		const dropped = create(true);
		dropped.drag(middle);
		const afterDrop = { left: dropped.left(), stored: dropped.stored() };
		dropped.resize(1900, 0);
		dropped.resize(1600, 300);
		const afterToggles = { left: dropped.left(), stored: dropped.stored() };
		// The mark must not outlive the place it was for.
		dropped.drag(centered(1600, 300));
		const afterSnap = dropped.stored();
		const afterRestore = create(true, afterDrop.stored).left();

		assert.deepStrictEqual({ afterDrop, afterToggles, afterRestore, afterSnap }, {
			afterDrop: { left: middle, stored: { top: 0.25, left: 0.5, centered: false } },
			afterToggles: { left: middle, stored: { top: 0.25, left: 0.5, centered: false } },
			afterRestore: middle,
			afterSnap: { top: 0.25, left: 0.5 },
		});
	});

	test('a layout neither centers a custom place nor saves anything', () => {
		// The middle of the widget is at 0.4 of the page, which is the middle of
		// the window at the second size.
		const fixture = create(true, { top: 0.25, left: 0.4 });
		const lefts = [fixture.left()];
		fixture.resize(1500, 300);
		lefts.push(fixture.left());
		fixture.resize(1600, 300);
		lefts.push(fixture.left());
		assert.deepStrictEqual({ lefts, stored: fixture.stored() }, {
			lefts: [340, 300, 340],
			stored: { top: 0.25, left: 0.4 },
		});
	});

	test('showing it in an auxiliary window keeps the place for the workbench', () => {
		const places = [
			{ top: 0.25, left: 0.5, centered: false as const },
			// Within the snap distance of the auxiliary window's center.
			{ top: 0.25, left: 0.49 },
			{ top: 0.25, left: 0.5 },
		].map(viewState => {
			const fixture = create(true, viewState);
			const before = fixture.left();
			fixture.showIn('auxiliary');
			const auxiliary = fixture.left();
			fixture.showIn('main');
			return { before, auxiliary, after: fixture.left() };
		});
		const moved = create(true, { top: 0.25, left: 0.5, centered: false });
		moved.showIn('auxiliary');
		moved.controller.setAlignment('center');
		moved.showIn('main');

		assert.deepStrictEqual({ places, moved: moved.left() }, {
			places: [
				{ before: 500, auxiliary: 300, after: 500 },
				{ before: 484, auxiliary: 300, after: 484 },
				{ before: 350, auxiliary: 300, after: 350 },
			],
			moved: 350,
		});
	});

	test('layouts in an auxiliary window build on each other as in VS Code', () => {
		const snapped = create(true, { top: 0.25, left: 0.49 });
		snapped.showIn('auxiliary');
		const snappedLefts = [snapped.left()];
		snapped.resizeAuxiliary(2200);
		snappedLefts.push(snapped.left());
		snapped.showIn('main');
		snappedLefts.push(snapped.left());

		const clamped = create(true, { top: 0.25, left: 0.8 });
		clamped.showIn('auxiliary');
		clamped.resizeAuxiliary(1000);
		const clampedLefts = [clamped.left()];
		clamped.resizeAuxiliary(1600);
		clampedLefts.push(clamped.left());
		clamped.showIn('main');
		clampedLefts.push(clamped.left());

		assert.deepStrictEqual({ snappedLefts, clampedLefts }, {
			snappedLefts: [300, 800, 484],
			clampedLefts: [400, 820, 980],
		});
	});

	test('a place that a narrow workbench clamps comes back when there is room', () => {
		const fixture = create(true, { top: 0.25, left: 0.8 });
		const before = fixture.left();
		fixture.resize(1000, 300);
		const clamped = fixture.left();
		fixture.resize(1600, 300);
		assert.deepStrictEqual(
			{ before, clamped, after: fixture.left() },
			{ before: 980, clamped: 400, after: 980 }
		);
	});

	test('a double click centers it again', () => {
		const fixture = create(true, { top: 0.25, left: 0.5, centered: false });
		const before = fixture.left();
		fixture.doubleClick();
		assert.deepStrictEqual(
			{ before, after: fixture.left(), stored: fixture.stored() },
			{ before: 500, after: 350, stored: undefined }
		);
	});

	test('other windows keep the placement and the stored values of VS Code', () => {
		const fixture = create(false);
		const atStart = fixture.left();
		fixture.controller.setAlignment('top');
		const preset = fixture.stored();
		fixture.drag(centered(1600, 0) + 15);
		const snapped = { left: fixture.left(), stored: fixture.stored() };
		fixture.drag(200);
		const custom = { left: fixture.left(), stored: fixture.stored() };
		assert.deepStrictEqual({ atStart, preset, snapped, custom }, {
			atStart: 500,
			preset: { top: TITLE_BAR_HEIGHT / HEIGHT, left: 0.5 },
			snapped: { left: 500, stored: { top: 0.25, left: 0.5 } },
			custom: { left: 200, stored: { top: 0.25, left: 0.3125 } },
		});
	});
});
