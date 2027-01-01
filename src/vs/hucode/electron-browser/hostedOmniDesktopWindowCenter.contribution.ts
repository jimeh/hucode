/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getZoomFactor } from '../../base/browser/browser.js';
import { getHucodeWindowLeftInset } from
	'../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../base/browser/window.js';
import { Disposable } from '../../base/common/lifecycle.js';
import {
	IHucodeHostedWindowGeometry,
	resolveHucodeHostedLeftInset,
} from '../../platform/window/common/hucodeHostedWindowGeometry.js';
import { IHucodeHostedShellService } from
	'../../platform/window/common/hucodeHostedShellService.js';
import {
	IWorkbenchContribution,
	registerWorkbenchContribution2,
	WorkbenchPhase,
} from '../../workbench/common/contributions.js';
import { INativeWorkbenchEnvironmentService } from
	'../../workbench/services/environment/electron-browser/environmentService.js';
import { IWorkbenchLayoutService } from
	'../../workbench/services/layout/browser/layoutService.js';
import {
	HostedOmniWindowCenter,
	HostedOmniWindowCenterLayout,
} from '../browser/hostedOmniWindowCenter.js';
import { observeHucodeHostedShellState } from
	'../browser/hostedShellStateObserver.js';

/** Width and zoom of the hosted page. */
export interface IHostedOmniDesktopPage {
	readonly width: number;
	readonly zoomFactor: number;
}

/**
 * Finds the left edge of a hosted workbench from the geometry that main
 * publishes, because its page cannot see the view that shows it.
 */
export class HostedOmniDesktopWindowCenter extends HostedOmniWindowCenter {
	constructor(
		private geometry: IHucodeHostedWindowGeometry | undefined,
		private readonly readPage: () => IHostedOmniDesktopPage,
		shellService: Pick<
			IHucodeHostedShellService,
			'getState' | 'onDidChangeState'
		>,
		layoutService: HostedOmniWindowCenterLayout
	) {
		super(layoutService);

		this.install();
		this._register(observeHucodeHostedShellState(shellService, state => {
			// A lost connection says nothing about the window, so keep the last
			// geometry until a new connection reports one.
			if (state.windowGeometry) {
				this.geometry = state.windowGeometry;
				this.update();
			}
		}));
	}

	protected override readLeftInset(isLayout: boolean): number {
		return resolveHucodeHostedLeftInset(this.geometry, {
			...this.readPage(),
			leftInset: getHucodeWindowLeftInset(),
			isLayout,
		});
	}
}

class HostedOmniDesktopWindowCenterContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.hostedOmniDesktopWindowCenter';

	constructor(
		@INativeWorkbenchEnvironmentService
		environmentService: INativeWorkbenchEnvironmentService,
		@IHucodeHostedShellService shellService: IHucodeHostedShellService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
	) {
		super();

		if (environmentService.isHostedOmniWorkspace) {
			this._register(new HostedOmniDesktopWindowCenter(
				environmentService.hostedWindowGeometry,
				() => ({
					width: mainWindow.innerWidth,
					zoomFactor: getZoomFactor(mainWindow),
				}),
				shellService,
				layoutService
			));
		}
	}
}

// The first render already needs the inset.
registerWorkbenchContribution2(
	HostedOmniDesktopWindowCenterContribution.ID,
	HostedOmniDesktopWindowCenterContribution,
	WorkbenchPhase.BlockStartup
);
