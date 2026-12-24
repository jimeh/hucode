/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Sent by the desktop main process while it waits for a hosted workbench to
 * answer a before-unload request, to tell a busy user from a hung renderer.
 */
export const HOSTED_WORKBENCH_PING_CHANNEL =
	'vscode:hucodeHostedWorkbenchPing';

/** Asks a hosted workbench for a sign of life on `replyChannel`. */
export interface IHostedWorkbenchPing {
	readonly replyChannel: string;
}

/** Sign of life of a hosted workbench. */
export interface IHostedWorkbenchPingReply {
	/** Whether the workbench is showing a modal dialog to the user. */
	readonly dialogOpen: boolean;
}
