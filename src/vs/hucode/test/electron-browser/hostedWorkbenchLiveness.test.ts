/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import sinon from 'sinon';
import { Emitter } from '../../../base/common/event.js';
import { ipcRenderer } from
	'../../../base/parts/sandbox/electron-browser/globals.js';
import { upcastPartial } from '../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { IDialogService } from '../../../platform/dialogs/common/dialogs.js';
import { IWorkbenchEnvironmentService } from
	'../../../workbench/services/environment/common/environmentService.js';
import { HOSTED_WORKBENCH_PING_CHANNEL } from
	'../../common/hostedWorkbenchLiveness.js';
import { HostedWorkbenchLivenessContribution } from
	'../../electron-browser/hostedWorkbenchLiveness.contribution.js';

type PingListener = (event: unknown, ...args: unknown[]) => void;

suite('HostedWorkbenchLivenessContribution', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	teardown(() => sinon.restore());

	function create(isHostedOmniWorkspace: boolean) {
		const listeners = new Set<PingListener>();
		sinon.stub(ipcRenderer, 'on').callsFake((channel, listener) => {
			assert.strictEqual(channel, HOSTED_WORKBENCH_PING_CHANNEL);
			listeners.add(listener as PingListener);
			return ipcRenderer;
		});
		sinon.stub(ipcRenderer, 'removeListener').callsFake(
			(_channel, listener) => {
				listeners.delete(listener as PingListener);
				return ipcRenderer;
			}
		);
		const replies: unknown[][] = [];
		sinon.stub(ipcRenderer, 'send').callsFake((...args) => {
			replies.push(args);
		});
		const onWillShowDialog = disposables.add(new Emitter<void>());
		const onDidShowDialog = disposables.add(new Emitter<void>());
		let dialogOpen = false;
		const contribution = disposables.add(
			new HostedWorkbenchLivenessContribution(
				upcastPartial<IWorkbenchEnvironmentService>({
					isHostedOmniWorkspace,
				}),
				upcastPartial<IDialogService>({
					get hasDialog() { return dialogOpen; },
					onWillShowDialog: onWillShowDialog.event,
					onDidShowDialog: onDidShowDialog.event,
				})
			)
		);
		return {
			contribution,
			listeners,
			replies,
			ping: (replyChannel: string) => {
				for (const listener of listeners) {
					listener(undefined, { replyChannel });
				}
			},
			setDialogOpen: (open: boolean) => {
				dialogOpen = open;
				(open ? onWillShowDialog : onDidShowDialog).fire();
			},
		};
	}

	test('answers pings and reports dialog changes in between', () => {
		const harness = create(true);
		harness.setDialogOpen(true);
		harness.setDialogOpen(false);
		const beforePing = harness.replies.length;
		harness.ping('vscode:reply1');
		harness.setDialogOpen(true);
		harness.ping('vscode:reply2');
		harness.setDialogOpen(false);
		harness.contribution.dispose();
		harness.ping('vscode:reply3');

		assert.deepStrictEqual({ beforePing, replies: harness.replies }, {
			beforePing: 0,
			replies: [
				['vscode:reply1', { dialogOpen: false }],
				['vscode:reply1', { dialogOpen: true }],
				['vscode:reply2', { dialogOpen: true }],
				['vscode:reply2', { dialogOpen: false }],
			],
		});
	});

	test('does nothing outside hosted workbenches', () => {
		assert.strictEqual(create(false).listeners.size, 0);
	});
});
