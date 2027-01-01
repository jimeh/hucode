/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	getHucodeWindowLeftInset,
	isHucodeWindowCenterContainer,
} from '../../../../base/browser/hucodeWindowCenter.js';

/** The stored position that upstream uses for a centered toolbar. */
const CENTERED_POSITION = 0.5;

/**
 * Returns the CSS length that moves a toolbar at `position` from the middle of
 * its page to the middle of the window. It follows the Projects sidebar by
 * itself and is 0 for custom positions and in other windows.
 */
export function getHucodeDebugToolBarOffset(position: number): string {
	return position === CENTERED_POSITION
		? 'var(--hucode-window-center-offset, 0px)'
		: '0px';
}

/**
 * Returns the position for a toolbar that is being dragged to `position` in
 * `container`. Beside the Projects sidebar the middle of the page is a place
 * like any other, so the toolbar must not jump to the window's center there.
 */
export function toHucodeDraggedDebugToolBarPosition(
	container: HTMLElement,
	position: number
): number {
	return position === CENTERED_POSITION &&
		isHucodeWindowCenterContainer(container) &&
		getHucodeWindowLeftInset() > 0
		? CENTERED_POSITION + 1e-6
		: position;
}
