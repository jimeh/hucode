/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { equals } from '../../../base/common/objects.js';

/** What a surface wants the native window controls to look like. */
export interface IHucodeWindowControlsState {
	readonly height?: number;
	readonly backgroundColor?: string;
	readonly foregroundColor?: string;
	readonly dimmed?: boolean;
}

/**
 * Decides what the native window controls of an Omni window look like.
 *
 * The shell and every hosted workbench share these controls, and each of them
 * reports its own state at any time, over a connection of its own. Only the
 * state of the surface at the top right of the window may show. That is the
 * shown workbench, or the shell when there is none.
 *
 * A hosted workbench counts from the moment its document loads until its
 * renderer ends, so neither an unfinished dialog nor a late message of an
 * earlier renderer can affect the window.
 */
export class HucodeOmniWindowControls {

	private shell: IHucodeWindowControlsState = {};
	private readonly hosted = new Map<string, IHucodeWindowControlsState>();
	private shownInstanceId: string | undefined;
	private applied = this.getShownState();

	/** @param apply Receives the complete state whenever it changes. */
	constructor(
		private readonly apply: (state: IHucodeWindowControlsState) => void
	) { }

	/** Records what a hosted workbench reports, or the shell without an ID. */
	update(
		instanceId: string | undefined,
		{ height, backgroundColor, foregroundColor, dimmed }:
			IHucodeWindowControlsState
	): void {
		const previous = instanceId === undefined
			? this.shell
			: this.hosted.get(instanceId);
		if (previous) {
			this.setState(instanceId, {
				height: height ?? previous.height,
				backgroundColor: backgroundColor ?? previous.backgroundColor,
				foregroundColor: foregroundColor ?? previous.foregroundColor,
				dimmed: dimmed ?? previous.dimmed,
			});
		}
	}

	/** Forgets what a surface reported, because it loaded a new document. */
	reset(instanceId: string | undefined): void {
		this.setState(instanceId, {});
	}

	/** Ignores a hosted workbench from now on, because its renderer ended. */
	remove(instanceId: string): void {
		this.hosted.delete(instanceId);
		this.applyShown();
	}

	/** Sets which hosted workbench is shown, if any. */
	show(instanceId: string | undefined): void {
		this.shownInstanceId = instanceId;
		this.applyShown();
	}

	private setState(
		instanceId: string | undefined,
		state: IHucodeWindowControlsState
	): void {
		if (instanceId === undefined) {
			this.shell = state;
		} else {
			this.hosted.set(instanceId, state);
		}
		this.applyShown();
	}

	private getShownState(): IHucodeWindowControlsState {
		const { shell } = this;
		const shown = this.shownInstanceId === undefined
			? undefined
			: this.hosted.get(this.shownInstanceId);
		return {
			// The shell shows through a workbench that did not paint yet.
			height: shown?.height || shell.height,
			backgroundColor: shown?.backgroundColor || shell.backgroundColor,
			foregroundColor: shown?.foregroundColor || shell.foregroundColor,
			// A dialog of the shell covers the whole window.
			dimmed: !!shown?.dimmed || !!shell.dimmed,
		};
	}

	private applyShown(): void {
		const state = this.getShownState();
		if (!equals(state, this.applied)) {
			this.applied = state;
			this.apply(state);
		}
	}
}
