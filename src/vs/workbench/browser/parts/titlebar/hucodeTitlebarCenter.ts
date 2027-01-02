/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	DisposableResizeObserver,
	getDomNodeZoomLevel,
} from '../../../../base/browser/dom.js';
import {
	getHucodeCenteredLeft,
	getHucodeWindowLeftInset,
	isHucodeWindowCenterContainer,
} from '../../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableMap } from '../../../../base/common/lifecycle.js';
import { IWorkbenchLayoutService } from
	'../../../services/layout/browser/layoutService.js';

/** The title bar elements that window centering measures and moves. */
export interface IHucodeTitlebarElements {
	readonly left: HTMLElement;
	readonly center: HTMLElement;
	readonly right: HTMLElement;
	/** Toolbar in {@link right} that belongs to the center group. */
	readonly centerAdjacentToolbar?: HTMLElement;
}

/**
 * Moves the center group of a hosted workbench's title bar to the middle of
 * the whole Omni window, as far as the controls on its left leave room.
 *
 * The flex layout stays as it is, so that no menu or toolbar item is hidden
 * that would fit otherwise. The group only ever moves left of its own place,
 * so it cannot reach the controls on its right.
 */
export class HucodeTitlebarCenter extends Disposable {

	/** Whether the group is moved, and by how much in its own units. */
	private shift = 0;
	private readonly observed = this._register(new DisposableMap<Element>());
	private readonly resizeObserver: DisposableResizeObserver | undefined;

	private readonly _onDidResizeControls = this._register(new Emitter<void>());
	/**
	 * A control or a whole part of the title bar has a new size. That can leave
	 * the menu bar with other room than it measured when it was laid out, such
	 * as when the Projects buttons appear beside it. Only fires in a page that
	 * can show them: a hosted workbench.
	 */
	readonly onDidResizeControls = this._onDidResizeControls.event;

	constructor(
		private readonly elements: IHucodeTitlebarElements,
		private readonly layoutService: Pick<
			IWorkbenchLayoutService,
			'mainContainer' | 'mainContainerDimension' | 'onDidLayoutMainContainer'
		>,
		resizeObserverCtor?: typeof ResizeObserver
	) {
		super();

		if (!isHucodeWindowCenterContainer(layoutService.mainContainer)) {
			return;
		}

		// The main container's layout also follows a change of the inset alone,
		// for which the grid does not lay out the title bar.
		this._register(layoutService.onDidLayoutMainContainer(() => this.layout()));
		this.resizeObserver = this._register(new DisposableResizeObserver(
			'HucodeTitlebarCenter',
			() => {
				this.layout();
				this._onDidResizeControls.fire();
			},
			mainWindow,
			{ resizeObserverCtor }
		));
	}

	/** Places the group for the current controls, sizes, and inset. */
	layout(): void {
		if (!this.resizeObserver) {
			return;
		}
		this.observeControls(this.resizeObserver);
		const shift = getHucodeWindowLeftInset() > 0 ? this.computeShift() : 0;
		if (shift === this.shift) {
			return;
		}
		this.shift = shift;
		for (const element of [
			this.elements.center,
			this.elements.centerAdjacentToolbar,
		]) {
			if (element) {
				element.style.position = shift > 0 ? 'relative' : '';
				element.style.left = shift > 0 ? `${-shift}px` : '';
			}
		}
	}

	private computeShift(): number {
		const { left, center } = this.elements;
		const zoom = getDomNodeZoomLevel(center);
		const centerRect = center.getBoundingClientRect();
		// Measure from the group's own place, or repeated layouts would drift.
		const ownLeft = centerRect.left + this.shift * zoom;
		const gap = Math.max(0, ownLeft - left.getBoundingClientRect().right);
		let occupied = 0;
		for (const control of left.children) {
			const rect = control.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0) {
				occupied = Math.max(occupied, rect.right);
			}
		}

		const target = centerRect.width > 0
			? getHucodeCenteredLeft(
				this.layoutService.mainContainer,
				this.layoutService.mainContainerDimension.width,
				centerRect.width,
				{ minLeft: occupied + gap, maxLeft: ownLeft }
			)
			: undefined;
		if (target === undefined) {
			return 0;
		}
		// Subpixel noise must not lead to another write.
		return Math.round((ownLeft - target) / zoom * 100) / 100;
	}

	/**
	 * Follows the size of everything that decides the place of the group. The
	 * menu bar and toolbars come and go, and each change lays out the title bar.
	 */
	private observeControls(resizeObserver: DisposableResizeObserver): void {
		const { left, center, right } = this.elements;
		const controls = new Set<Element>([left, ...left.children, center, right]);
		for (const element of [...this.observed.keys()]) {
			if (!controls.has(element)) {
				this.observed.deleteAndDispose(element);
			}
		}
		for (const element of controls) {
			if (!this.observed.has(element)) {
				this.observed.set(element, resizeObserver.observe(element));
			}
		}
	}
}
