/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Where a hosted workbench sits in its Omni window, in DIPs. This is display
 * data only: it grants nothing and names no other workbench.
 */
export interface IHucodeHostedWindowGeometry {
	/** Right edge of the hosted view, which always ends at the window's edge. */
	readonly windowWidth: number;
	/**
	 * Left edge of the hosted views when the Projects sidebar was last visible.
	 * Absent while it has never been measured.
	 */
	readonly projectsWidth?: number;
	readonly projectsVisible: boolean;
}

/** Equality used to publish a geometry only when it changed. */
export function areHucodeHostedWindowGeometriesEqual(
	a: IHucodeHostedWindowGeometry | undefined,
	b: IHucodeHostedWindowGeometry | undefined
): boolean {
	return a === b || !!a && !!b &&
		a.windowWidth === b.windowWidth &&
		a.projectsWidth === b.projectsWidth &&
		a.projectsVisible === b.projectsVisible;
}

/** What the hosted page itself knows when it resolves its left inset. */
export interface IHucodeHostedViewport {
	/** `innerWidth` of the hosted page, in its CSS pixels. */
	readonly width: number;
	/** Zoom factor of the hosted page, which can differ from the shell's. */
	readonly zoomFactor: number;
	/** The inset in effect, in CSS pixels. */
	readonly leftInset: number;
	/** Whether the page lays out now, rather than only got a new geometry. */
	readonly isLayout: boolean;
}

/**
 * Returns the distance from the window's left edge to the hosted page, in the
 * page's CSS pixels.
 *
 * The geometry and the page's own width arrive through different channels, in
 * either order. The width tells which state of the window it belongs to, so a
 * geometry that is ahead of or behind it still gives the right inset.
 */
export function resolveHucodeHostedLeftInset(
	geometry: IHucodeHostedWindowGeometry | undefined,
	viewport: IHucodeHostedViewport
): number {
	const { zoomFactor, leftInset } = viewport;
	if (!geometry || !(viewport.width > 0) || !(geometry.windowWidth > 0)) {
		return leftInset;
	}

	const { windowWidth, projectsWidth, projectsVisible } = geometry;
	const width = viewport.width * zoomFactor;
	// The view bounds are rounded to a DIP and the page width to a CSS pixel.
	const tolerance = 1 + zoomFactor;
	if (Math.abs(width - windowWidth) <= tolerance) {
		return 0;
	}
	if (projectsWidth === undefined) {
		return Math.max(0, windowWidth - width) / zoomFactor;
	}
	if (Math.abs(width - (windowWidth - projectsWidth)) <= tolerance) {
		return projectsWidth / zoomFactor;
	}
	// A new geometry that does not fit the page yet announces a width change,
	// which leads to a layout.
	return viewport.isLayout
		? (projectsVisible ? projectsWidth : 0) / zoomFactor
		: leftInset;
}
