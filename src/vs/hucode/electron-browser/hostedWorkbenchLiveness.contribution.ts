/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../base/common/event.js';
import { Disposable, toDisposable } from '../../base/common/lifecycle.js';
import { ipcRenderer } from
	'../../base/parts/sandbox/electron-browser/globals.js';
import { IDialogService } from '../../platform/dialogs/common/dialogs.js';
import {
	IWorkbenchContribution,
	registerWorkbenchContribution2,
	WorkbenchPhase,
} from '../../workbench/common/contributions.js';
import { IWorkbenchEnvironmentService } from
	'../../workbench/services/environment/common/environmentService.js';
import {
	HOSTED_WORKBENCH_PING_CHANNEL,
	IHostedWorkbenchPing,
	IHostedWorkbenchPingReply,
} from '../common/hostedWorkbenchLiveness.js';

/**
 * Answers the pings that the main process sends while it waits for this hosted
 * workbench to unload, so a prompt can stay open for as long as the user needs.
 * A dialog that opens or closes in between is reported right away.
 */
export class HostedWorkbenchLivenessContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.hostedWorkbenchLiveness';

	private replyChannel: string | undefined;

	constructor(
		@IWorkbenchEnvironmentService
		environmentService: IWorkbenchEnvironmentService,
		@IDialogService private readonly dialogService: IDialogService,
	) {
		super();

		if (!environmentService.isHostedOmniWorkspace) {
			return;
		}

		const onPing = (_event: unknown, ...args: unknown[]) => {
			this.replyChannel = (args[0] as IHostedWorkbenchPing).replyChannel;
			this.reply();
		};
		ipcRenderer.on(HOSTED_WORKBENCH_PING_CHANNEL, onPing);
		this._register(toDisposable(() => ipcRenderer.removeListener(
			HOSTED_WORKBENCH_PING_CHANNEL,
			onPing
		)));
		this._register(Event.any(
			dialogService.onWillShowDialog,
			dialogService.onDidShowDialog
		)(() => this.reply()));
	}

	private reply(): void {
		if (this.replyChannel) {
			ipcRenderer.send(this.replyChannel, {
				dialogOpen: this.dialogService.hasDialog,
			} satisfies IHostedWorkbenchPingReply);
		}
	}
}

registerWorkbenchContribution2(
	HostedWorkbenchLivenessContribution.ID,
	HostedWorkbenchLivenessContribution,
	WorkbenchPhase.BlockStartup
);
