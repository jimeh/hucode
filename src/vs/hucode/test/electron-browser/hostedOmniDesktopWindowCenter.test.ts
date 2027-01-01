/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import {
	getHucodeWindowLeftInset,
	refreshHucodeWindowCenter,
} from '../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../base/browser/window.js';
import { Emitter } from '../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { IHucodeHostedWindowGeometry } from
	'../../../platform/window/common/hucodeHostedWindowGeometry.js';
import {
	IHucodeHostedShellState,
	HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
} from '../../../platform/window/common/hucodeHostedShellService.js';
import { HostedOmniDesktopWindowCenter } from
	'../../electron-browser/hostedOmniDesktopWindowCenter.contribution.js';

suite('HostedOmniDesktopWindowCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	const shown: IHucodeHostedWindowGeometry =
	{ windowWidth: 1200, projectsWidth: 300, projectsVisible: true };

	function create(
		geometry: IHucodeHostedWindowGeometry | undefined,
		width: number
	) {
		const page = { width, zoomFactor: 1 };
		const onDidChangeState = disposables.add(
			new Emitter<IHucodeHostedShellState>()
		);
		const layouts: number[] = [];
		const layout = () => {
			refreshHucodeWindowCenter();
			layouts.push(getHucodeWindowLeftInset());
		};
		disposables.add(new HostedOmniDesktopWindowCenter(
			geometry,
			() => page,
			{
				onDidChangeState: onDidChangeState.event,
				getState: async () => HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
			},
			{ mainContainer: mainWindow.document.createElement('div'), layout }
		));
		return {
			layouts,
			publish: (windowGeometry?: IHucodeHostedWindowGeometry) =>
				onDidChangeState.fire({
					...HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
					windowGeometry,
				}),
			resize: (newWidth: number) => {
				page.width = newWidth;
				layout();
			},
		};
	}

	test('uses the configuration for the first render', () => {
		const { layouts } = create(shown, 900);
		assert.deepStrictEqual(
			{ inset: getHucodeWindowLeftInset(), layouts },
			{ inset: 300, layouts: [] }
		);
	});

	test('lays out once when only the geometry changes the inset', () => {
		// The width came first and could not tell a new window from a drag.
		const { layouts, publish, resize } = create(shown, 900);
		resize(800);
		publish({ ...shown, projectsWidth: 400 });
		publish({ ...shown, projectsWidth: 400 });
		assert.deepStrictEqual(layouts, [300, 400]);
	});

	test('waits for the width that a geometry announces', () => {
		const { layouts, publish, resize } = create(shown, 900);
		publish({ ...shown, projectsVisible: false });
		const beforeResize = getHucodeWindowLeftInset();
		resize(1200);
		assert.deepStrictEqual(
			{ beforeResize, layouts },
			{ beforeResize: 300, layouts: [0] }
		);
	});

	test('keeps the last geometry while disconnected', () => {
		const { layouts, publish, resize } = create(undefined, 900);
		publish(shown);
		publish(undefined);
		resize(1200);
		resize(900);
		assert.deepStrictEqual(layouts, [300, 0, 300]);
	});
});
