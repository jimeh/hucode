/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IDisposable, toDisposable } from '../common/lifecycle.js';

const CENTER_ATTRIBUTE = 'data-hucode-window-center';
const CENTER_OFFSET_VARIABLE = '--hucode-window-center-offset';

/**
 * A page that shows only the right part of a window, such as a hosted Omni
 * workbench beside the Projects sidebar.
 */
export interface IHucodeWindowCenterSource {
	/** The page's main container. Nothing else is centered in the window. */
	readonly container: HTMLElement;
	/** Distance from the window's left edge to the page, in CSS pixels. */
	readLeftInset(): number;
}

let source: IHucodeWindowCenterSource | undefined;
let leftInset = 0;

/**
 * Centers window-wide surfaces of `newSource.container` in the whole window
 * until disposed.
 */
export function installHucodeWindowCenter(
	newSource: IHucodeWindowCenterSource
): IDisposable {
	source = newSource;
	refreshHucodeWindowCenter();
	return toDisposable(() => {
		if (source === newSource) {
			setLeftInset(newSource.container, 0);
			source = undefined;
		}
	});
}

/**
 * Reads the inset again. The main container's layout calls this before it
 * sizes or notifies anything, so every surface is placed with the same inset.
 */
export function refreshHucodeWindowCenter(): void {
	if (source) {
		setLeftInset(source.container, source.readLeftInset());
	}
}

/** The inset in effect, which is 0 in every other page. */
export function getHucodeWindowLeftInset(): number {
	return leftInset;
}

/** Whether this page is such a page, whatever its inset is now. */
export function isHucodeWindowCenterInstalled(): boolean {
	return source !== undefined;
}

/** Whether `container` is the main container of such a page. */
export function isHucodeWindowCenterContainer(container: HTMLElement): boolean {
	return source?.container === container;
}

/**
 * Returns the left edge that centers an item of `itemWidth` in the whole
 * window, or as close to that as `bounds` allow. Returns `undefined` where the
 * caller's own centering applies: when the page spans the window, in another
 * window's container, and without dimensions.
 */
export function getHucodeCenteredLeft(
	container: HTMLElement,
	viewportWidth: number,
	itemWidth: number,
	bounds?: { readonly minLeft?: number; readonly maxLeft?: number }
): number | undefined {
	if (
		leftInset <= 0 ||
		!isHucodeWindowCenterContainer(container) ||
		!(viewportWidth > 0) ||
		!(itemWidth >= 0)
	) {
		return undefined;
	}
	const centered = (viewportWidth - leftInset - itemWidth) / 2;
	const minLeft = bounds?.minLeft ?? 0;
	const maxLeft = bounds?.maxLeft ?? Math.max(0, viewportWidth - itemWidth);
	return Math.min(Math.max(centered, minLeft), maxLeft);
}

function setLeftInset(container: HTMLElement, value: number): void {
	leftInset = Number.isFinite(value) && value > 0 ? value : 0;
	// Boxes that CSS centers follow these. They belong on this container only:
	// auxiliary windows copy its classes and the attributes of the body.
	if (leftInset > 0) {
		container.style.setProperty(CENTER_OFFSET_VARIABLE, `${-leftInset / 2}px`);
		container.setAttribute(CENTER_ATTRIBUTE, '');
	} else {
		container.style.removeProperty(CENTER_OFFSET_VARIABLE);
		container.removeAttribute(CENTER_ATTRIBUTE);
	}
}
