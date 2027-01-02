/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getActiveDocument } from '../../../../base/browser/dom.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { IMainProcessService } from '../../../../platform/ipc/common/mainProcessService.js';
import { FocusMode, INativeHostService } from '../../../../platform/native/common/native.js';
import { NativeHostService } from '../../../../platform/native/common/nativeHostService.js';
import { IRectangle } from '../../../../platform/window/common/window.js';
import {
	IHucodeHostedShellService,
	IHucodeHostedShellState,
} from '../../../../platform/window/common/hucodeHostedShellService.js';
import { INativeWorkbenchEnvironmentService } from '../../environment/electron-browser/environmentService.js';
import { IWorkbenchEnvironmentService } from '../../environment/common/environmentService.js';

/**
 * Creates the workbench native-host service with Hucode hosted-workspace
 * adjustments when the current renderer is embedded in an Omni shell.
 */
export function createHucodeWorkbenchNativeHostService(
	environmentService: INativeWorkbenchEnvironmentService,
	mainProcessService: IMainProcessService,
	hostedShellService: IHucodeHostedShellService
): INativeHostService {
	const service = new NativeHostService(
		environmentService.window.id,
		mainProcessService
	) as unknown as INativeHostService;

	if (!environmentService.isHostedOmniWorkspace) {
		return service;
	}

	// Lives as long as the renderer, like the service it adjusts.
	const windowControls = new HucodeHostedWindowControls(
		hostedShellService,
		options => service.updateWindowControls(options)
	);
	const updateWindowControls = (options: WindowControlsOptions) =>
		options.targetWindowId === undefined ||
			options.targetWindowId === environmentService.window.id
			? windowControls.update(options)
			: service.updateWindowControls(options);

	return new Proxy(service, {
		get(target, property, receiver) {
			if (property === 'updateWindowControls') {
				return updateWindowControls;
			}
			if (
				property === 'setRepresentedFilename' ||
				property === 'setDocumentEdited'
			) {
				return async () => { };
			}

			return Reflect.get(target, property, receiver);
		}
	}) as INativeHostService;
}

type WindowControlsOptions =
	Parameters<INativeHostService['updateWindowControls']>[0];

/**
 * Sends a hosted workbench's window control colors and height only while it is
 * shown.
 *
 * All workbenches of an Omni window share its native window controls with the
 * shell, and hidden ones repaint and lay out their chrome too. Their values
 * wait here and apply when they are shown next. Dimming comes from dialogs, so
 * it passes through.
 */
export class HucodeHostedWindowControls extends Disposable {

	private isShown = false;
	private latestAppearance: WindowControlsOptions | undefined;

	constructor(
		hostedShellService: Pick<
			IHucodeHostedShellService,
			'getState' | 'onDidChangeState'
		>,
		private readonly send: (options: WindowControlsOptions) => Promise<void>
	) {
		super();

		let didReceiveStateChange = false;
		this._register(hostedShellService.onDidChangeState(state => {
			didReceiveStateChange = true;
			this.updateState(state);
		}));
		void hostedShellService.getState().then(state => {
			if (!didReceiveStateChange && !this._store.isDisposed) {
				this.updateState(state);
			}
		}, onUnexpectedError);
	}

	async update(options: WindowControlsOptions): Promise<void> {
		if (
			options.backgroundColor === undefined &&
			options.foregroundColor === undefined &&
			options.height === undefined
		) {
			return this.send(options);
		}
		this.latestAppearance = { ...this.latestAppearance, ...options };
		if (this.isShown) {
			await this.send(options);
		}
	}

	private updateState(state: IHucodeHostedShellState): void {
		if (!state.available) {
			return; // a lost connection does not hide the workbench
		}
		const wasShown = this.isShown;
		this.isShown = state.active && state.visible;
		if (this.isShown && !wasShown && this.latestAppearance) {
			void this.send(this.latestAppearance).catch(onUnexpectedError);
		}
	}
}

/**
 * Tracks whether a hosted Omni workbench should report host focus based on
 * both the owning shell window and the active hosted workspace instance.
 */
export class HucodeHostedOmniFocusTracker extends Disposable {

	private readonly _onDidChangeFocus = this._register(new Emitter<void>());
	readonly onDidChangeFocus = this._onDidChangeFocus.event;

	private ownerWindowFocused: boolean;
	private instanceActiveAndVisible = false;
	private ownerWindowFocusGeneration = 0;
	private instanceStateGeneration = 0;

	constructor(
		private readonly nativeHostService: INativeHostService,
		private readonly environmentService: IWorkbenchEnvironmentService,
		private readonly hostedShellService: IHucodeHostedShellService,
		private readonly hasDocumentFocus = () => getActiveDocument().hasFocus()
	) {
		super();

		this.ownerWindowFocused = this.hasDocumentFocus();
		this.registerListeners();
	}

	get hasFocus(): boolean | undefined {
		if (!this.environmentService.isHostedOmniWorkspace) {
			return undefined;
		}

		return this.instanceActiveAndVisible &&
			(this.hasDocumentFocus() || this.ownerWindowFocused);
	}

	async hadLastFocus(): Promise<boolean | undefined> {
		if (!this.environmentService.isHostedOmniWorkspace) {
			return undefined;
		}

		await this.updateOwnerWindowFocusFromSnapshot();
		if (!this.ownerWindowFocused) {
			return false;
		}

		await this.updateWorkspaceState();
		return this.hasFocus ?? false;
	}

	private registerListeners(): void {
		if (!this.environmentService.isHostedOmniWorkspace) {
			return;
		}

		this._register(Event.filter(
			this.nativeHostService.onDidFocusMainOrAuxiliaryWindow,
			id => id === this.nativeHostService.windowId,
			this._store
		)(() => {
			this.ownerWindowFocusGeneration++;
			this.updateOwnerWindowFocus(true);
		}));

		this._register(Event.filter(
			this.nativeHostService.onDidBlurMainOrAuxiliaryWindow,
			id => id === this.nativeHostService.windowId,
			this._store
		)(() => {
			this.ownerWindowFocusGeneration++;
			this.updateOwnerWindowFocus(false);
		}));

		this._register(this.hostedShellService.onDidChangeState(state => {
			this.instanceStateGeneration++;
			this.updateInstanceState(state);
		}));

		void this.updateOwnerWindowFocusFromSnapshot().catch(onUnexpectedError);

		void this.updateWorkspaceState().catch(onUnexpectedError);
	}

	private async updateOwnerWindowFocusFromSnapshot(): Promise<void> {
		const generation = ++this.ownerWindowFocusGeneration;
		const activeWindowId = await this.nativeHostService.getActiveWindowId();
		if (generation !== this.ownerWindowFocusGeneration) {
			return;
		}
		this.updateOwnerWindowFocus(
			activeWindowId === this.nativeHostService.windowId
		);
	}

	private async updateWorkspaceState(): Promise<void> {
		if (!this.environmentService.isHostedOmniWorkspace) {
			return;
		}

		const generation = ++this.instanceStateGeneration;
		const state = await this.hostedShellService.getState();
		if (generation !== this.instanceStateGeneration) {
			return;
		}
		this.updateInstanceState(state);
	}

	private updateOwnerWindowFocus(focused: boolean): void {
		if (this.ownerWindowFocused === focused) {
			return;
		}

		const hadFocus = this.hasFocus;
		this.ownerWindowFocused = focused;
		this.fireFocusChangeIfNeeded(hadFocus);
	}

	private updateInstanceState(state: IHucodeHostedShellState): void {
		const activeAndVisible = state.available && state.active &&
			state.visible && state.lifecycleState === 'active';

		if (this.instanceActiveAndVisible === activeAndVisible) {
			return;
		}

		const hadFocus = this.hasFocus;
		this.instanceActiveAndVisible = activeAndVisible;
		this.fireFocusChangeIfNeeded(hadFocus);
	}

	private fireFocusChangeIfNeeded(hadFocus: boolean | undefined): void {
		if (this.hasFocus !== hadFocus) {
			this._onDidChangeFocus.fire();
		}
	}
}

/**
 * Focuses the calling hosted Omni workbench in place of its owning window.
 *
 * Focusing that window natively hands the keyboard to the Omni shell, which
 * is the window's own workbench. Returns `undefined` when the native window
 * focus applies unchanged: outside a hosted workbench, for another window such
 * as an auxiliary one, and for {@link FocusMode.Notify}, which moves no focus.
 */
export function focusHucodeHostedOmniWorkbench(
	environmentService: IWorkbenchEnvironmentService,
	hostedShellService: IHucodeHostedShellService,
	targetsOwnerWindow: boolean,
	mode: FocusMode | undefined
): Promise<void> | undefined {
	if (
		!environmentService.isHostedOmniWorkspace ||
		!targetsOwnerWindow ||
		mode === FocusMode.Notify
	) {
		return undefined;
	}

	// Focus is best effort for the callers, which go on to run their action.
	return hostedShellService.focusSelf({ force: mode === FocusMode.Force })
		.then(() => undefined, onUnexpectedError);
}

/**
 * Captures the hosted workspace view when screenshots are requested from an
 * embedded Omni workbench.
 */
export function getHucodeHostedOmniScreenshot(
	environmentService: IWorkbenchEnvironmentService,
	hostedShellService: IHucodeHostedShellService,
	rect?: IRectangle
): Promise<VSBuffer | undefined> | undefined {
	if (!environmentService.isHostedOmniWorkspace) {
		return undefined;
	}

	return hostedShellService.captureSelfScreenshot(rect);
}
