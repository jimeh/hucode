/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	getHucodeCenteredLeft,
	isHucodeWindowCenterContainer,
	isHucodeWindowCenterInstalled,
} from '../../../base/browser/hucodeWindowCenter.js';

/** Horizontal place of the quick input, as stored with its view state. */
export interface IHucodeQuickInputPlace {
	/** Middle of the widget as a fraction of its container's width. */
	readonly left?: number;
	/**
	 * `false` for a place that the user chose although its fraction reads as
	 * the center. Beside the Projects sidebar the middle of the workbench is
	 * such a place, because the center is that of the window.
	 */
	readonly centered?: false;
}

/** Whether `left` is within the rounding that upstream stores a center with. */
function readsAsCenter(left: number): boolean {
	return Math.round(left * 100) === 50;
}

function isCentered(place: IHucodeQuickInputPlace | undefined): boolean {
	return place?.left === undefined ||
		place.centered !== false && readsAsCenter(place.left);
}

/**
 * Returns the left edge of a quick input that is centered in the whole window.
 * `undefined` leaves the placement to the caller.
 */
export function getHucodeQuickInputLeft(
	container: HTMLElement,
	containerWidth: number,
	widgetWidth: number,
	place?: IHucodeQuickInputPlace
): number | undefined {
	const left = isCentered(place)
		? getHucodeCenteredLeft(container, containerWidth, widgetWidth)
		: undefined;
	return left === undefined ? undefined : Math.round(left);
}

/**
 * Whether a layout must keep the stored place centered (`true`) or custom
 * (`false`), however close to the center the new size brings it. `undefined`
 * outside a hosted workbench, where a layout snaps like a drag does.
 */
export function isHucodeQuickInputKeptCentered(
	container: HTMLElement,
	place: IHucodeQuickInputPlace
): boolean | undefined {
	return isHucodeWindowCenterContainer(container)
		? isCentered(place)
		: undefined;
}

/**
 * Remembers the place that the user chose in a hosted workbench while layouts
 * show the quick input elsewhere. The workbench and its auxiliary windows share
 * one widget and one place. Without this, a layout in an auxiliary window,
 * which snaps and clamps like upstream does, would replace the place for the
 * workbench as well.
 */
export class HucodeQuickInputPlaceMemory<T extends IHucodeQuickInputPlace> {
	private memory: {
		readonly chosen: IHucodeQuickInputPlace;
		readonly laidOut: T;
	} | undefined;

	/** Returns the state to lay out in `container`, where `state` is current. */
	restore(container: HTMLElement, state: T): T {
		const chosen = this.getChosen(state);
		return chosen && isHucodeWindowCenterContainer(container)
			? { ...state, ...chosen }
			: state;
	}

	/** Notes that a layout turned `state` into `laidOut`. */
	remember(state: T, laidOut: T): void {
		const { left, centered } = state;
		const chosen = this.getChosen(state) ?? { left, centered };
		this.memory = isHucodeWindowCenterInstalled()
			? { chosen, laidOut }
			: undefined;
	}

	/** A state that no layout made comes from a drag, preset, or reset. */
	private getChosen(state: T): IHucodeQuickInputPlace | undefined {
		return this.memory?.laidOut === state ? this.memory.chosen : undefined;
	}
}

/** Returns the place to store for a quick input with its middle at `left`. */
export function toHucodeQuickInputPlace(
	container: HTMLElement,
	left: number,
	centered: boolean
): IHucodeQuickInputPlace {
	if (!isHucodeWindowCenterContainer(container)) {
		return { left };
	}
	if (centered) {
		return { left: 0.5 };
	}
	return readsAsCenter(left) ? { left, centered: false } : { left };
}
