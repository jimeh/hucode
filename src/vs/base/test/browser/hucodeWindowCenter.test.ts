/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	getHucodeCenteredLeft,
	getHucodeWindowLeftInset,
	installHucodeWindowCenter,
	refreshHucodeWindowCenter,
} from '../../browser/hucodeWindowCenter.js';
import { mainWindow } from '../../browser/window.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../common/utils.js';

suite('HucodeWindowCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('centers in the window and stays inside the page', () => {
		const container = mainWindow.document.createElement('div');
		const other = mainWindow.document.createElement('div');
		const uninstalled = getHucodeCenteredLeft(container, 1600, 600);
		disposables.add(installHucodeWindowCenter({
			container,
			readLeftInset: () => 300,
		}));

		assert.deepStrictEqual({
			uninstalled,
			centered: getHucodeCenteredLeft(container, 1600, 600),
			clampedLeft: getHucodeCenteredLeft(container, 700, 600),
			oversized: getHucodeCenteredLeft(container, 500, 600),
			minLeft: getHucodeCenteredLeft(container, 1600, 600, { minLeft: 400 }),
			noRoom: getHucodeCenteredLeft(container, 1600, 600, { minLeft: 500, maxLeft: 450 }),
			otherContainer: getHucodeCenteredLeft(other, 1600, 600),
			noDimensions: getHucodeCenteredLeft(container, 0, 600),
			invalidItem: getHucodeCenteredLeft(container, 1600, NaN),
		}, {
			uninstalled: undefined,
			centered: 350,
			clampedLeft: 0,
			oversized: 0,
			minLeft: 400,
			noRoom: 450,
			otherContainer: undefined,
			noDimensions: undefined,
			invalidItem: undefined,
		});
	});

	test('marks the container only while it does not span the window', () => {
		const container = mainWindow.document.createElement('div');
		let inset = 300;
		const installed = disposables.add(installHucodeWindowCenter({
			container,
			readLeftInset: () => inset,
		}));
		const read = () => ({
			inset: getHucodeWindowLeftInset(),
			marked: container.hasAttribute('data-hucode-window-center'),
			offset: container.style.getPropertyValue('--hucode-window-center-offset'),
		});
		const states = [read()];
		for (const next of [0, 200, NaN, 100]) {
			inset = next;
			refreshHucodeWindowCenter();
			states.push(read());
		}
		installed.dispose();
		states.push(read());

		const none = { inset: 0, marked: false, offset: '' };
		assert.deepStrictEqual(states, [
			{ inset: 300, marked: true, offset: '-150px' },
			none,
			{ inset: 200, marked: true, offset: '-100px' },
			none,
			{ inset: 100, marked: true, offset: '-50px' },
			none,
		]);
	});
});
