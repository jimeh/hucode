/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import {
	IHucodeHostedShellService,
	IHucodeHostedShellState,
} from '../../../../platform/window/common/hucodeHostedShellService.js';
import type { IHostService } from './host.js';

/**
 * Whether the window that shows a hosted Omni workbench is active, which
 * decides the colors of its window chrome.
 *
 * This differs from {@link IHostService.hasFocus}, which is `false` for every
 * hidden workbench. Chrome that followed it would turn inactive as another
 * workbench is activated and show those colors again on the way back.
 */
export interface IHucodeHostedWindowActivity {
	readonly isActive: boolean;
	readonly onDidChange: Event<void>;
}

/** Follows the owner window's focus as the shell reports it. */
export class HucodeHostedWindowActivity extends Disposable
	implements IHucodeHostedWindowActivity {

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange = this._onDidChange.event;

	// Active until the shell says otherwise: workbenches usually load because
	// the user just opened them, so inactive would flash on nearly every load.
	private _isActive = true;
	get isActive(): boolean { return this._isActive; }

	constructor(shellService: Pick<
		IHucodeHostedShellService,
		'getState' | 'onDidChangeState'
	>) {
		super();

		let didReceiveStateChange = false;
		this._register(shellService.onDidChangeState(state => {
			didReceiveStateChange = true;
			this.update(state);
		}));
		void shellService.getState().then(state => {
			if (!didReceiveStateChange && !this._store.isDisposed) {
				this.update(state);
			}
		}, () => {
			// The connection closed. A new one reports its state as an event.
		});
	}

	private update({ ownerWindowFocused }: IHucodeHostedShellState): void {
		// A lost connection says nothing about focus, so keep the last value.
		if (
			ownerWindowFocused !== undefined &&
			ownerWindowFocused !== this._isActive
		) {
			this._isActive = ownerWindowFocused;
			this._onDidChange.fire();
		}
	}
}

/**
 * Returns whether to paint the chrome of `targetWindow` as inactive, or
 * `undefined` where the regular focus rules apply: outside a hosted workbench
 * and in its auxiliary windows, which are native windows of their own.
 */
export function isHucodeHostedWindowInactive(
	hostService: IHostService,
	targetWindow: { readonly vscodeWindowId: number }
): boolean | undefined {
	const activity = hostService.hucodeHostedWindowActivity;
	return activity && targetWindow.vscodeWindowId === mainWindow.vscodeWindowId
		? !activity.isActive
		: undefined;
}

/** Fires when {@link isHucodeHostedWindowInactive} may have changed. */
export function onDidChangeHucodeHostedWindowActivity(
	hostService: IHostService
): Event<void> {
	return hostService.hucodeHostedWindowActivity?.onDidChange ?? Event.None;
}
