/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	getHucodeWindowLeftInset,
	installHucodeWindowCenter,
	refreshHucodeWindowCenter,
} from '../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../base/browser/window.js';
import { toDisposable } from '../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { HostedOmniWebWindowCenter } from
	'../../browser/hostedOmniWebWindowCenter.contribution.js';

suite('HostedOmniWindowCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('the web reads its iframe and lays out only when its left edge moved alone', () => {
		let rect = new DOMRect(300, 0, 900, 800);
		let onDidChange = () => { };
		let observing = false;
		const layouts: number[] = [];
		const hostedWindow = disposables.add(new class extends EventTarget {
			dispose() { }
		}());
		const center = disposables.add(new HostedOmniWebWindowCenter({
			element: { getBoundingClientRect: () => rect },
			observe: callback => {
				observing = true;
				onDidChange = callback;
				return toDisposable(() => observing = false);
			},
		}, {
			mainContainer: mainWindow.document.createElement('div'),
			layout: () => {
				refreshHucodeWindowCenter();
				layouts.push(getHucodeWindowLeftInset());
			},
		}, hostedWindow as unknown as Window));
		const atStart = getHucodeWindowLeftInset();

		// The observer of the shell page reports the first size right away.
		onDidChange();
		// A toggle: the layout for the new width has read the iframe already.
		rect = new DOMRect(0, 0, 1200, 800);
		refreshHucodeWindowCenter();
		onDidChange();
		const afterToggle = { inset: getHucodeWindowLeftInset(), layouts: [...layouts] };
		// Hidden behind another workbench, then shown at another place without a
		// new size.
		rect = new DOMRect(0, 0, 0, 0);
		onDidChange();
		rect = new DOMRect(250, 0, 1200, 800);
		onDidChange();
		rect = new DOMRect(0, 0, 0, 0);
		refreshHucodeWindowCenter();
		const whileHidden = getHucodeWindowLeftInset();
		hostedWindow.dispatchEvent(new Event('pagehide'));
		const observingAfterPageHide = observing;
		center.dispose();

		assert.deepStrictEqual({
			atStart, afterToggle, layouts, whileHidden, observingAfterPageHide,
			afterDispose: getHucodeWindowLeftInset(),
		}, {
			atStart: 300,
			afterToggle: { inset: 0, layouts: [] },
			layouts: [250],
			whileHidden: 250,
			observingAfterPageHide: false,
			afterDispose: 0,
		});
	});

	test('moves CSS-centered boxes but not their scrim, and never past the left edge', () => {
		const workbench = mainWindow.document.createElement('div');
		workbench.className = 'monaco-workbench';
		mainWindow.document.body.appendChild(workbench);
		disposables.add(toDisposable(() => workbench.remove()));
		const append = (parent: HTMLElement, className: string) => {
			const element = mainWindow.document.createElement('div');
			element.className = className;
			parent.appendChild(element);
			return element;
		};
		const scrim = append(workbench, 'monaco-dialog-modal-block');
		scrim.style.cssText = 'position: fixed; left: 0; top: 0; width: 100vw; height: 100px; display: flex; justify-content: center;';
		const box = append(scrim, 'dialog-shadow');
		box.style.cssText = 'flex: none; margin: 0; height: 50px;';
		let inset = 0;
		disposables.add(installHucodeWindowCenter({
			container: workbench,
			readLeftInset: () => inset,
		}));
		const viewportWidth = mainWindow.innerWidth;
		const place = (width: number, leftInset: number) => {
			box.style.width = `${width}px`;
			inset = leftInset;
			refreshHucodeWindowCenter();
			const rect = box.getBoundingClientRect();
			return {
				left: Math.round(rect.left * 2) / 2,
				scrimLeft: scrim.getBoundingClientRect().left,
			};
		};
		const centered = (width: number) => (viewportWidth - width) / 2;

		assert.deepStrictEqual({
			hidden: place(200, 0),
			shown: place(200, 100),
			noRoom: place(viewportWidth - 40, 100),
			oversized: place(viewportWidth + 40, 100),
		}, {
			hidden: { left: centered(200), scrimLeft: 0 },
			shown: { left: centered(200) - 50, scrimLeft: 0 },
			noRoom: { left: 8, scrimLeft: 0 },
			oversized: { left: -20, scrimLeft: 0 },
		});
	});
});
