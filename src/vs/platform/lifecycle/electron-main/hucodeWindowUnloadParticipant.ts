/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ILogService } from '../../log/common/log.js';
import { ICodeWindow, UnloadReason } from '../../window/electron-main/window.js';

/** One window unload that the window's own renderer already agreed to. */
export interface IHucodeWindowUnloadRequest {
	readonly window: ICodeWindow;
	/** The reason sent to the window, which is `QUIT` while the app quits. */
	readonly reason: UnloadReason;
	/** Identifies the window's own preparation, so a veto can roll it back. */
	readonly preparationId: string;
}

/**
 * Takes part in unloading a window after its renderer passed the before-unload
 * phase and before it runs its will-unload phase.
 */
export interface IHucodeWindowUnloadParticipant {
	/** Resolves to `true` to veto the unload. */
	unloadWindow(request: IHucodeWindowUnloadRequest): Promise<boolean>;
}

/**
 * Asks the participant about one window unload. A participant that throws counts
 * as a veto: the lifecycle service has no rejection path for a closing window,
 * so an error would otherwise leave a pending quit unresolved forever.
 */
export async function runHucodeWindowUnloadParticipant(
	participant: IHucodeWindowUnloadParticipant | undefined,
	request: IHucodeWindowUnloadRequest,
	logService: ILogService
): Promise<boolean> {
	if (!participant) {
		return false;
	}
	try {
		return await participant.unloadWindow(request);
	} catch (error) {
		logService.error('[lifecycle] Hosted workbenches failed to unload', error);
		return true;
	}
}
