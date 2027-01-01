/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append, IDimension } from '../../../../../base/browser/dom.js';
import { installHucodeWindowCenter, refreshHucodeWindowCenter } from '../../../../../base/browser/hucodeWindowCenter.js';
import { Emitter } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { HucodeTitlebarCenter } from '../../../../browser/parts/titlebar/hucodeTitlebarCenter.js';
import '../../../../browser/parts/titlebar/media/titlebarpart.css';

suite('HucodeTitlebarCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	const CENTER_WIDTH = 400;

	/** Title bar with VS Code's own flex layout and an adjacent toolbar. */
	function create(options: { width: number; menuWidth: number; inset: number; zoomFactor?: number; hosted?: boolean }) {
		let { width, inset } = options;
		const workbench = append(document.body, $('.monaco-workbench.linux'));
		workbench.style.cssText = `position: fixed; left: 0; top: 0; width: ${width}px;`;
		disposables.add(toDisposable(() => workbench.remove()));
		const titlebar = append(workbench, $('.part.titlebar'));
		titlebar.style.height = '35px';
		const container = append(titlebar, $('.titlebar-container.has-center'));
		if (options.zoomFactor) {
			titlebar.style.setProperty('--zoom-factor', `${options.zoomFactor}`);
			container.classList.add('counter-zoom');
		}
		const left = append(container, $('.titlebar-left'));
		const menu = append(left, $('.menu'));
		menu.style.cssText = `flex: none; width: ${options.menuWidth}px; height: 20px;`;
		const center = append(container, $('.titlebar-center'));
		append(center, $('.content')).style.cssText = `flex: none; width: ${CENTER_WIDTH}px; height: 20px;`;
		const right = append(container, $('.titlebar-right'));
		const centerAdjacentToolbar = append(right, $('.center-adjacent-toolbar-container'));
		centerAdjacentToolbar.style.cssText = 'width: 24px; height: 20px; margin-right: auto;';

		if (options.hosted !== false) {
			disposables.add(installHucodeWindowCenter({ container: workbench, readLeftInset: () => inset }));
		}
		const onDidLayoutMainContainer = disposables.add(new Emitter<IDimension>());
		let notifyResize = () => { };
		const observed = new Set<Element>();
		class TestResizeObserver implements ResizeObserver {
			constructor(callback: ResizeObserverCallback) { notifyResize = () => callback([], this); }
			observe(target: Element): void { observed.add(target); }
			unobserve(target: Element): void { observed.delete(target); }
			disconnect(): void { observed.clear(); }
		}
		const titlebarCenter = disposables.add(new HucodeTitlebarCenter(
			{ left, center, right, centerAdjacentToolbar },
			{
				mainContainer: workbench,
				get mainContainerDimension() { return { width, height: 800 }; },
				onDidLayoutMainContainer: onDidLayoutMainContainer.event,
			},
			TestResizeObserver
		));
		titlebarCenter.layout();
		return {
			titlebarCenter, left, center, menu, centerAdjacentToolbar, observed,
			notifyResize: () => notifyResize(),
			/** The title bar's own layout only runs when `width` changes. */
			layout: (newWidth: number, newInset: number) => {
				width = newWidth;
				inset = newInset;
				workbench.style.width = `${width}px`;
				refreshHucodeWindowCenter();
				onDidLayoutMainContainer.fire({ width, height: 800 });
			},
			middle: () => {
				const rect = center.getBoundingClientRect();
				return rect.left + rect.width / 2;
			},
			gapToToolbar: () => Math.round(centerAdjacentToolbar.getBoundingClientRect().left - center.getBoundingClientRect().right),
			inline: () => [center.style.position, center.style.left, centerAdjacentToolbar.style.position, centerAdjacentToolbar.style.left],
		};
	}

	const round = (value: number) => Math.round(value * 10) / 10;

	test('centers the group in the window and restores it with the sidebar hidden', () => {
		const titlebar = create({ width: 1600, menuWidth: 100, inset: 300 });
		const gap = titlebar.gapToToolbar();
		const beside = titlebar.middle();
		titlebar.layout(1900, 0);
		const hidden = { middle: titlebar.middle(), inline: titlebar.inline(), gap: titlebar.gapToToolbar() };
		// Only the inset changes: the grid does not lay out the title bar then.
		titlebar.layout(1900, 200);
		const insetOnly = titlebar.middle();
		assert.deepStrictEqual({ beside: round(beside), hidden, insetOnly: round(insetOnly), gap }, {
			beside: 650,
			hidden: { middle: 950, inline: ['', '', '', ''], gap },
			insetOnly: 850,
			gap,
		});
	});

	test('repeated layouts do not move the group again', () => {
		const titlebar = create({ width: 1601, menuWidth: 100, inset: 301 });
		const first = titlebar.inline();
		for (let i = 0; i < 5; i++) {
			titlebar.titlebarCenter.layout();
			titlebar.notifyResize();
		}
		assert.deepStrictEqual(titlebar.inline(), first);
	});

	test('the controls on the left keep their place', () => {
		const titlebar = create({ width: 1000, menuWidth: 150, inset: 300 });
		const clearOfMenu = () => round(titlebar.center.getBoundingClientRect().left - titlebar.menu.getBoundingClientRect().right);
		const someRoom = { gap: clearOfMenu(), menuWidth: titlebar.menu.offsetWidth };
		// The menu bar grows into the room that the group had.
		titlebar.menu.style.width = '280px';
		titlebar.notifyResize();
		const lessRoom = clearOfMenu();
		// It fills the left part, as a menu bar does before it collapses.
		titlebar.menu.style.width = '100%';
		titlebar.layout(700, 300);
		const noRoom = { gap: clearOfMenu(), inline: titlebar.inline() };
		titlebar.menu.style.display = 'none';
		titlebar.layout(1600, 300);

		assert.deepStrictEqual({ someRoom, lessRoom, noRoom, withoutMenu: round(titlebar.middle()) }, {
			someRoom: { gap: 10, menuWidth: 150 },
			lessRoom: 10,
			noRoom: { gap: 10, inline: ['', '', '', ''] },
			withoutMenu: 650,
		});
	});

	test('converts to the units of a counter-zoomed title bar', () => {
		const titlebar = create({ width: 1600, menuWidth: 50, inset: 300, zoomFactor: 0.8 });
		assert.deepStrictEqual(
			{ middle: round(titlebar.middle()), width: round(titlebar.center.getBoundingClientRect().width) },
			{ middle: 650, width: CENTER_WIDTH / 0.8 }
		);
	});

	test('follows controls that come and go', () => {
		const titlebar = create({ width: 1600, menuWidth: 100, inset: 300 });
		const toolbar = append(titlebar.left, $('.toolbar'));
		titlebar.titlebarCenter.layout();
		const added = titlebar.observed.has(toolbar);
		titlebar.menu.remove();
		titlebar.titlebarCenter.layout();
		assert.deepStrictEqual(
			{ added, removed: titlebar.observed.has(titlebar.menu) },
			{ added: true, removed: false }
		);
	});

	test('does nothing in other windows', () => {
		const titlebar = create({ width: 1600, menuWidth: 100, inset: 300, hosted: false });
		titlebar.layout(1600, 300);
		assert.deepStrictEqual(
			{ inline: titlebar.inline(), middle: titlebar.middle(), observed: titlebar.observed.size },
			{ inline: ['', '', '', ''], middle: 800, observed: 0 }
		);
	});
});
