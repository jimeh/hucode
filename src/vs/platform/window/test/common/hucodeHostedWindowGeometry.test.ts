/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import {
	areHucodeHostedWindowGeometriesEqual,
	IHucodeHostedWindowGeometry,
	resolveHucodeHostedLeftInset,
} from '../../common/hucodeHostedWindowGeometry.js';

suite('HucodeHostedWindowGeometry', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const shown: IHucodeHostedWindowGeometry =
	{ windowWidth: 1900, projectsWidth: 300, projectsVisible: true };
	const hidden: IHucodeHostedWindowGeometry =
	{ ...shown, projectsVisible: false };

	/**
	 * Replays what reaches a hosted page that starts beside a 300 DIP sidebar:
	 * a number is its new width, which lays it out, anything else a geometry.
	 * Returns the inset after each step.
	 */
	function replay(
		steps: readonly (number | IHucodeHostedWindowGeometry)[],
		zoomFactor = 1,
		start = { geometry: shown, width: 1600 / zoomFactor }
	): number[] {
		let { geometry, width } = start;
		let leftInset = resolveHucodeHostedLeftInset(geometry,
			{ width, zoomFactor, leftInset: 0, isLayout: true });
		return steps.map(step => {
			const isLayout = typeof step === 'number';
			if (isLayout) {
				width = step;
			} else {
				geometry = step;
			}
			leftInset = resolveHucodeHostedLeftInset(geometry,
				{ width, zoomFactor, leftInset, isLayout });
			return leftInset;
		});
	}

	test('hiding and showing the sidebar is right in both arrival orders', () => {
		const start = { geometry: hidden, width: 1900 };
		assert.deepStrictEqual({
			hideGeometryFirst: replay([hidden, 1900]),
			hideWidthFirst: replay([1900, hidden]),
			showGeometryFirst: replay([shown, 1600], 1, start),
			showWidthFirst: replay([1600, shown], 1, start),
		}, {
			// The inset always belongs to the width that the page has.
			hideGeometryFirst: [300, 0],
			hideWidthFirst: [0, 0],
			showGeometryFirst: [0, 300],
			showWidthFirst: [300, 300],
		});
	});

	test('a sash drag and a window resize settle in both arrival orders', () => {
		const wider = { ...shown, projectsWidth: 400 };
		const smallerWindow = { ...shown, windowWidth: 1200 };
		const smallerHidden = { ...hidden, windowWidth: 1200 };
		const start = { geometry: hidden, width: 1900 };
		assert.deepStrictEqual({
			sashGeometryFirst: replay([wider, 1500]),
			sashWidthFirst: replay([1500, wider]),
			resizeGeometryFirst: replay([smallerWindow, 900]),
			resizeWidthFirst: replay([900, smallerWindow]),
			hiddenResizeGeometryFirst: replay([smallerHidden, 1200], 1, start),
			hiddenResizeWidthFirst: replay([1200, smallerHidden], 1, start),
		}, {
			sashGeometryFirst: [300, 400],
			sashWidthFirst: [300, 400],
			resizeGeometryFirst: [300, 300],
			resizeWidthFirst: [300, 300],
			hiddenResizeGeometryFirst: [0, 0],
			hiddenResizeWidthFirst: [0, 0],
		});
	});

	test('the inset is in CSS pixels of a zoomed page', () => {
		// 1600 and 1900 DIPs, rounded to the page's own pixels.
		assert.deepStrictEqual({
			zoomedIn: replay([shown, 1583, hidden], 1.2).map(Math.round),
			zoomedOut: replay([shown, 2375, hidden], 0.8).map(Math.round),
			zoomChanges: [1, 1.2, 1.44].map(zoomFactor =>
				Math.round(resolveHucodeHostedLeftInset(shown, {
					width: Math.floor(1600 / zoomFactor),
					zoomFactor,
					leftInset: 300,
					isLayout: true,
				}))),
		}, {
			zoomedIn: [250, 0, 0],
			zoomedOut: [375, 0, 0],
			zoomChanges: [300, 250, 208],
		});
	});

	test('an unmeasured sidebar leaves what the view does not cover', () => {
		const resolve = (width: number, projectsVisible: boolean) =>
			resolveHucodeHostedLeftInset({ windowWidth: 1200, projectsVisible },
				{ width, zoomFactor: 1, leftInset: 0, isLayout: true });
		assert.deepStrictEqual(
			[resolve(900, true), resolve(1200, true), resolve(1200, false), resolve(1300, true)],
			[300, 0, 0, 0]
		);
	});

	test('missing or empty measurements keep the inset', () => {
		const resolve = (
			geometry: IHucodeHostedWindowGeometry | undefined,
			width: number
		) => resolveHucodeHostedLeftInset(geometry,
			{ width, zoomFactor: 1, leftInset: 120, isLayout: true });
		assert.deepStrictEqual([
			resolve(undefined, 900),
			resolve(shown, 0),
			resolve(shown, NaN),
			resolve({ windowWidth: 0, projectsVisible: true }, 900),
		], [120, 120, 120, 120]);
	});

	test('equality covers every field', () => {
		assert.deepStrictEqual([
			areHucodeHostedWindowGeometriesEqual(shown, { ...shown }),
			areHucodeHostedWindowGeometriesEqual(undefined, undefined),
			areHucodeHostedWindowGeometriesEqual(shown, undefined),
			areHucodeHostedWindowGeometriesEqual(shown, hidden),
			areHucodeHostedWindowGeometriesEqual(shown, { ...shown, windowWidth: 1 }),
			areHucodeHostedWindowGeometriesEqual(shown, { ...shown, projectsWidth: 1 }),
		], [true, true, false, false, false, false]);
	});
});
