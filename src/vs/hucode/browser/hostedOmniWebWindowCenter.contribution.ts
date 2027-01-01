/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener } from '../../base/browser/dom.js';
import { getHucodeWindowLeftInset } from
	'../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../base/browser/window.js';
import {
	Disposable,
	DisposableStore,
	toDisposable,
} from '../../base/common/lifecycle.js';
import {
	IWorkbenchContribution,
	registerWorkbenchContribution2,
	WorkbenchPhase,
} from '../../workbench/common/contributions.js';
import { IWorkbenchEnvironmentService } from
	'../../workbench/services/environment/common/environmentService.js';
import { IWorkbenchLayoutService } from
	'../../workbench/services/layout/browser/layoutService.js';
import {
	HostedOmniWindowCenter,
	HostedOmniWindowCenterLayout,
} from './hostedOmniWindowCenter.js';

/** The iframe that shows a hosted workbench, and the shell page around it. */
export interface IHostedOmniWebFrame {
	readonly element: Pick<Element, 'getBoundingClientRect'>;
	/** Calls back when the iframe changed its size or place in the page. */
	observe(onDidChange: () => void): { dispose(): void };
}

/** Returns this page's iframe, or `undefined` without one it may look at. */
function getHostedOmniWebFrame(): IHostedOmniWebFrame | undefined {
	let element: Element | null;
	let shellWindow: (Window & typeof globalThis) | null | undefined;
	try {
		element = mainWindow.frameElement;
		shellWindow = element?.ownerDocument.defaultView;
	} catch {
		return undefined;
	}
	if (!element || !shellWindow) {
		return undefined;
	}

	const frame = element;
	const frameWindow = shellWindow;
	return {
		element: frame,
		observe: onDidChange => {
			const store = new DisposableStore();
			const observer = new frameWindow.ResizeObserver(onDidChange);
			observer.observe(frame);
			store.add(toDisposable(() => observer.disconnect()));
			store.add(addDisposableListener(frameWindow, 'resize', onDidChange));
			return store;
		},
	};
}

/** Reads the left edge of a hosted workbench from its iframe. */
export class HostedOmniWebWindowCenter extends HostedOmniWindowCenter {
	constructor(
		private readonly frame: IHostedOmniWebFrame,
		layoutService: HostedOmniWindowCenterLayout,
		hostedWindow: Window = mainWindow
	) {
		super(layoutService);

		this.install();

		// A layout reads the iframe itself. This covers what leads to none: the
		// iframe shows again at its old size, or only its left edge moved. The
		// observer belongs to the shell page, so it must end with this one.
		const observation = this._register(new DisposableStore());
		observation.add(frame.observe(() => this.update()));
		observation.add(addDisposableListener(
			hostedWindow,
			'pagehide',
			() => observation.dispose()
		));
	}

	protected override readLeftInset(): number {
		const { left, width } = this.frame.element.getBoundingClientRect();
		// A hidden iframe has no place. Its page keeps its old width until it
		// shows again, so keep the inset that belongs to that width.
		return width > 0 ? Math.max(0, left) : getHucodeWindowLeftInset();
	}
}

class HostedOmniWebWindowCenterContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.hostedOmniWebWindowCenter';

	constructor(
		@IWorkbenchEnvironmentService
		environmentService: IWorkbenchEnvironmentService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
	) {
		super();

		const frame = environmentService.isHostedOmniWorkspace
			? getHostedOmniWebFrame()
			: undefined;
		if (frame) {
			this._register(new HostedOmniWebWindowCenter(frame, layoutService));
		}
	}
}

// The first render already needs the inset.
registerWorkbenchContribution2(
	HostedOmniWebWindowCenterContribution.ID,
	HostedOmniWebWindowCenterContribution,
	WorkbenchPhase.BlockStartup
);
