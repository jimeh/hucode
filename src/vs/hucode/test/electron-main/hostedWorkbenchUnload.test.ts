/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { EventEmitter } from 'events';
import * as sinon from 'sinon';
import { DeferredPromise } from '../../../base/common/async.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { UnloadReason } from '../../../platform/window/electron-main/window.js';
import { HOSTED_WORKBENCH_PING_CHANNEL } from
	'../../common/hostedWorkbenchLiveness.js';
import {
	HostedLifecycleQueue,
	HostedWorkbenchUnloadHandshake,
	IHostedBeforeUnloadResult,
	IHostedUnloadRenderer,
	IHostedWorkspaceIpcMain,
} from '../../electron-main/hostedWorkbenchUnload.js';

interface IBeforeUnloadRequest {
	readonly okChannel: string;
	readonly cancelChannel: string;
	readonly preparationId: string;
	readonly startChannel: string;
	readonly askedAt?: number;
}

class TestIpcMain extends EventEmitter implements IHostedWorkspaceIpcMain {
	reply(channel: string, ...args: unknown[]): void {
		this.emit(channel, undefined, ...args);
	}
}

/** A hosted renderer whose answers the test controls. */
class TestRenderer extends EventEmitter {
	readonly preparations: IBeforeUnloadRequest[] = [];
	pings = 0;
	answersPings = true;
	dialogOpen = false;
	failSends = false;
	crashes = 0;
	processId = 0;

	constructor(private readonly ipc: TestIpcMain) {
		super();
	}

	send(channel: string, request: unknown): void {
		if (this.failSends) {
			throw new Error('send failed');
		}
		if (channel === 'vscode:onBeforeUnload') {
			this.preparations.push(request as IBeforeUnloadRequest);
		} else if (channel === HOSTED_WORKBENCH_PING_CHANNEL) {
			this.pings++;
			if (this.answersPings) {
				this.ipc.reply(
					(request as { replyChannel: string }).replyChannel,
					{ dialogOpen: this.dialogOpen }
				);
			}
		}
	}

	isDestroyed(): boolean {
		return false;
	}

	getOSProcessId(): number {
		return this.processId;
	}

	forcefullyCrashRenderer(): void {
		this.crashes++;
	}
}

suite('HostedWorkbenchUnloadHandshake', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	let clock: sinon.SinonFakeTimers;
	let ipc: TestIpcMain;
	let contents: TestRenderer;
	let killed: number[];
	let handshake: HostedWorkbenchUnloadHandshake;
	let renderer: IHostedUnloadRenderer;

	setup(() => {
		clock = sinon.useFakeTimers({
			toFake: [
				'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
			],
		});
		ipc = new TestIpcMain();
		contents = new TestRenderer(ipc);
		killed = [];
		handshake = new HostedWorkbenchUnloadHandshake({
			windowId: 1,
			ipc,
			logService: new NullLogService(),
			willRestart: () => false,
			silenceTimeoutMs: 5000,
			willUnloadTimeoutMs: 5000,
			killProcess: processId => {
				killed.push(processId);
				contents.emit('render-process-gone');
			},
		});
		renderer = {
			instanceId: 'instance',
			worktreePath: '/worktree',
			webContents: contents as unknown as Electron.WebContents,
		};
	});

	teardown(() => clock.restore());

	/** Starts a request and records when it settles. */
	function start(onDialog: (open: boolean) => void = () => { }) {
		const run: { result?: IHostedBeforeUnloadResult } = {};
		const settled = handshake.beforeUnload(
			renderer,
			UnloadReason.CLOSE,
			onDialog
		).then(result => { run.result = result; });
		return { run, settled };
	}

	/** Everything a settled request must have cleaned up. */
	function leftovers() {
		return {
			ipc: ipc.eventNames().length,
			contents: contents.eventNames().length,
			timers: clock.countTimers(),
		};
	}
	const nothing = { ipc: 0, contents: 0, timers: 0 };

	test('a renderer that answers pings may take as long as it needs', async () => {
		const dialogs: boolean[] = [];
		const { run, settled } = start(open => dialogs.push(open));
		contents.dialogOpen = true;
		await clock.tickAsync(60_000);
		const whilePrompting = run.result;
		ipc.reply(contents.preparations[0].okChannel);
		await settled;

		assert.deepStrictEqual({
			whilePrompting,
			outcome: run.result?.outcome,
			requests: contents.preparations.length,
			firstDialogs: dialogs.slice(0, 2),
			leftovers: leftovers(),
		}, {
			whilePrompting: undefined,
			outcome: 'ready',
			requests: 1,
			firstDialogs: [false, true],
			leftovers: nothing,
		});
	});

	test('a silent renderer is unresponsive after five unanswered pings', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(4999);
		const beforeBudget = run.result;
		await clock.tickAsync(1);
		await settled;

		assert.deepStrictEqual({
			beforeBudget,
			outcome: run.result?.outcome,
			answered: run.result?.answered,
			pings: contents.pings,
			leftovers: leftovers(),
		}, {
			beforeBudget: undefined,
			outcome: 'unresponsive',
			answered: false,
			pings: 5,
			leftovers: nothing,
		});
	});

	test('one answer starts the silence budget again', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(3500);
		contents.answersPings = true;
		await clock.tickAsync(1000);
		contents.answersPings = false;
		await clock.tickAsync(4000);
		const afterAnswer = run.result;
		await clock.tickAsync(1000);
		await settled;

		assert.deepStrictEqual([
			afterAnswer,
			run.result?.outcome,
			run.result?.answered,
		], [undefined, 'unresponsive', true]);
	});

	test('a renderer may start only while its request is pending', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		const [request] = contents.preparations;
		await clock.tickAsync(4500);
		ipc.reply(request.startChannel, 4711);
		await clock.tickAsync(3999);
		const withinBudget = run.result;
		await clock.tickAsync(501);
		await settled;
		// A renderer that wakes up now must not get an answer.
		ipc.reply(request.startChannel, 4712);

		assert.deepStrictEqual({
			withinBudget,
			result: run.result,
			requests: contents.preparations,
			leftovers: leftovers(),
		}, {
			withinBudget: undefined,
			result: {
				preparationId: request.preparationId,
				outcome: 'unresponsive',
				answered: true,
			},
			requests: [request, { ...request, askedAt: 4711 }],
			leftovers: nothing,
		});
	});

	test('one more ping tells whether a renderer recovered', async () => {
		contents.answersPings = false;
		const silent = handshake.isResponsive(renderer);
		await clock.tickAsync(1000);
		const gone = handshake.isResponsive(renderer);
		contents.emit('render-process-gone');
		contents.answersPings = true;
		const recovered = handshake.isResponsive(renderer);
		contents.failSends = true;
		const unreachable = handshake.isResponsive(renderer);

		assert.deepStrictEqual({
			answers: await Promise.all([silent, gone, recovered, unreachable]),
			leftovers: leftovers(),
		}, { answers: [false, false, true, false], leftovers: nothing });
	});

	test('losing the process settles at once', async () => {
		for (const event of ['render-process-gone', 'destroyed']) {
			const { run, settled } = start();
			contents.emit(event);
			await settled;
			assert.deepStrictEqual(
				[run.result?.outcome, leftovers()],
				['gone', nothing],
				event
			);
		}
	});

	test('a renderer that cannot be asked is unresponsive at once', async () => {
		contents.failSends = true;
		const { run, settled } = start();
		await settled;
		assert.deepStrictEqual(
			[run.result?.outcome, leftovers()],
			['unresponsive', nothing]
		);
	});

	test('becoming ready repeats an unanswered request once', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(4500);
		handshake.notifyReady('other');
		handshake.notifyReady('instance');
		await clock.tickAsync(4000);
		const afterReady = run.result;
		ipc.reply(contents.preparations[1].cancelChannel);
		await settled;
		handshake.notifyReady('instance');

		assert.deepStrictEqual({
			afterReady,
			outcome: run.result?.outcome,
			requests: contents.preparations.length,
			samePreparation: contents.preparations[0].preparationId ===
				contents.preparations[1].preparationId,
			leftovers: leftovers(),
		}, {
			afterReady: undefined,
			outcome: 'vetoed',
			requests: 2,
			samePreparation: true,
			leftovers: nothing,
		});
	});

	test('termination kills a process that does not crash itself', async () => {
		contents.processId = 4711;
		const terminated = handshake.terminate(renderer);
		await clock.tickAsync(999);
		const beforeKill = [...killed];
		await clock.tickAsync(1);
		await terminated;

		assert.deepStrictEqual({
			crashes: contents.crashes,
			beforeKill,
			killed,
			leftovers: leftovers(),
		}, { crashes: 1, beforeKill: [], killed: [4711], leftovers: nothing });
	});
});

suite('HostedLifecycleQueue', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('runs operations one at a time and joins a repeated one', async () => {
		const queue = new HostedLifecycleQueue();
		const log: string[] = [];
		const gate = new DeferredPromise<void>();
		const operation = (name: string, held?: Promise<void>) =>
			queue.run(name, 'skipped', async () => {
				log.push(`start ${name}`);
				await held;
				log.push(`end ${name}`);
				return name;
			});

		const results = [
			operation('a', gate.p),
			operation('b'),
			operation('a'),
			operation('b'),
		];
		await Promise.resolve();
		const whileHeld = [...log];
		gate.complete();

		assert.deepStrictEqual({
			results: await Promise.all(results),
			whileHeld,
			log,
		}, {
			results: ['a', 'b', 'a', 'b'],
			whileHeld: ['start a'],
			log: ['start a', 'end a', 'start b', 'end b'],
		});
	});

	test('a failed operation does not block the next one', async () => {
		const queue = new HostedLifecycleQueue();
		const failing = queue.run('a', undefined, async () => {
			throw new Error('failed');
		});
		const next = queue.run('b', undefined, async () => 'done');
		await assert.rejects(failing, /failed/);
		assert.strictEqual(await next, 'done');
	});

	test('draining skips what has not started and reports a veto', async () => {
		for (const vetoed of [true, false]) {
			const queue = new HostedLifecycleQueue();
			const gate = new DeferredPromise<void>();
			const running = queue.run('a', 'skipped', async context => {
				await gate.p;
				context.vetoed = vetoed;
				return 'performed';
			});
			const waiting = queue.run('b', 'skipped', async () => 'performed');
			const drained = queue.drain();
			const waitingResult = await waiting;
			gate.complete();

			assert.deepStrictEqual(
				[await running, waitingResult, await drained, await queue.drain()],
				['performed', 'skipped', vetoed, false]
			);
		}
	});
});
