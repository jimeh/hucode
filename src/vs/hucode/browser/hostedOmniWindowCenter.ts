/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	getHucodeWindowLeftInset,
	installHucodeWindowCenter,
} from '../../base/browser/hucodeWindowCenter.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { IWorkbenchLayoutService } from
	'../../workbench/services/layout/browser/layoutService.js';
import './media/hostedOmniWindowCenter.css';

/** The part of the layout service that window centering needs. */
export type HostedOmniWindowCenterLayout = Pick<
	IWorkbenchLayoutService,
	'mainContainer' | 'layout'
>;

/**
 * Centers the window-wide surfaces of a hosted workbench in its whole Omni
 * window. Each platform says how to find the left edge of the workbench.
 */
export abstract class HostedOmniWindowCenter extends Disposable {
	constructor(private readonly layoutService: HostedOmniWindowCenterLayout) {
		super();
	}

	/** Returns the left inset for a layout, or for news between layouts. */
	protected abstract readLeftInset(isLayout: boolean): number;

	/** Starts centering. Call it once {@link readLeftInset} can be called. */
	protected install(): void {
		this._register(installHucodeWindowCenter({
			container: this.layoutService.mainContainer,
			readLeftInset: () => this.readLeftInset(true),
		}));
	}

	/**
	 * Lays out the workbench if the inset changed without it. A layout notifies
	 * every centered surface even if the workbench has the same size as before.
	 */
	protected update(): void {
		if (this.readLeftInset(false) !== getHucodeWindowLeftInset()) {
			this.layoutService.layout();
		}
	}
}
