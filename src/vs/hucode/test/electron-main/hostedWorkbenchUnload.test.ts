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
	getHostedUnloadReason,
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

const START_ANSWER_LIFETIME = 2000;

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

/**
 * A renderer that follows the protocol of a hosted workbench. While it hangs,
 * messages wait, and it handles them in order once it recovers.
 */
class HostedRenderer extends EventEmitter {
	readonly sent: string[] = [];
	/** How often shutdown participants, and so prompts, could start. */
	starts = 0;
	private readonly queue: { channel: string; request: unknown }[] = [];
	private hanging = false;
	private pending: IBeforeUnloadRequest | undefined;

	constructor(
		private readonly ipc: TestIpcMain,
		private readonly now: () => number
	) {
		super();
	}

	send(channel: string, request: unknown): void {
		this.sent.push(channel);
		if (this.hanging) {
			this.queue.push({ channel, request });
		} else {
			this.handle(channel, request);
		}
	}

	hang(): void {
		this.hanging = true;
	}

	recover(): void {
		this.hanging = false;
		for (const { channel, request } of this.queue.splice(0)) {
			this.handle(channel, request);
		}
	}

	answer(agree: boolean): void {
		assert.ok(this.pending);
		this.ipc.reply(agree
			? this.pending.okChannel
			: this.pending.cancelChannel);
	}

	count(channel: string): number {
		return this.sent.filter(sent => sent === channel).length;
	}

	isDestroyed(): boolean {
		return false;
	}

	private handle(channel: string, payload: unknown): void {
		if (channel === HOSTED_WORKBENCH_PING_CHANNEL) {
			this.ipc.reply(
				(payload as { replyChannel: string }).replyChannel,
				{ dialogOpen: this.starts > 0 }
			);
		} else if (channel === 'vscode:onBeforeUnload') {
			const request = payload as IBeforeUnloadRequest;
			if (this.pending?.preparationId === request.preparationId) {
				return;
			}
			if (request.askedAt === undefined ||
				this.now() - request.askedAt > START_ANSWER_LIFETIME) {
				this.ipc.reply(request.startChannel, this.now());
				return;
			}
			this.pending = request;
			this.starts++;
		}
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

	/** Starts a request and records when it settles and what it asks. */
	function start(webContents: EventEmitter = contents) {
		const run: {
			result?: IHostedBeforeUnloadResult;
			readonly warnings: {
				readonly answered: boolean;
				readonly decision: DeferredPromise<boolean>;
			}[];
			/** When the renderer was reported as waiting on the user. */
			readonly waits: number[];
		} = { warnings: [], waits: [] };
		const startedAt = clock.now;
		const settled = handshake.beforeUnload(
			{
				...renderer,
				webContents: webContents as unknown as Electron.WebContents,
			},
			UnloadReason.CLOSE,
			{
				onWaitingOnUser: () => run.waits.push(clock.now - startedAt),
				onDidAnswer: () => { },
				onUnresponsive: answered => {
					const decision = new DeferredPromise<boolean>();
					run.warnings.push({ answered, decision });
					return decision.p;
				},
			}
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
		const { run, settled } = start();
		await clock.tickAsync(60_000);
		const whilePrompting = run.result;
		ipc.reply(contents.preparations[0].okChannel);
		await settled;

		assert.deepStrictEqual({
			whilePrompting,
			outcome: run.result?.outcome,
			requests: contents.preparations.length,
			leftovers: leftovers(),
		}, {
			whilePrompting: undefined,
			outcome: 'ready',
			requests: 1,
			leftovers: nothing,
		});
	});

	test('a renderer that waits on the user is reported', async () => {
		// What each ping, from the start on and once a second, finds.
		const cases: Record<string, {
			readonly pings: readonly ('idle' | 'dialog' | 'silent')[];
			readonly waits: readonly number[];
		}> = {
			'no dialog at all': {
				pings: ['idle', 'idle', 'idle', 'idle', 'idle', 'idle'],
				waits: [3000],
			},
			'a dialog after the report': {
				pings: ['idle', 'idle', 'idle', 'idle', 'dialog', 'dialog'],
				waits: [3000, 4000],
			},
			'two dialogs': {
				pings: ['dialog', 'dialog', 'idle', 'idle', 'idle', 'dialog'],
				waits: [0, 5000],
			},
			'answers with gaps': {
				pings: ['idle', 'silent', 'silent', 'idle', 'idle', 'idle'],
				waits: [5000],
			},
			'no answers': {
				pings: ['silent', 'silent', 'silent', 'silent'],
				waits: [],
			},
		};
		const actual: Record<string, readonly number[]> = {};
		const expected: Record<string, readonly number[]> = {};
		for (const [name, { pings, waits }] of Object.entries(cases)) {
			const prepare = (index: number) => {
				contents.answersPings = pings[index] !== 'silent';
				contents.dialogOpen = pings[index] === 'dialog';
			};
			prepare(0);
			const { run, settled } = start();
			for (let index = 1; index < pings.length; index++) {
				prepare(index);
				await clock.tickAsync(1000);
			}
			ipc.reply(contents.preparations.at(-1)!.okChannel);
			await settled;
			actual[name] = run.waits;
			expected[name] = waits;
		}
		assert.deepStrictEqual(actual, expected);
	});

	test('one ping tells whether a silent renderer came back', async () => {
		const cases: Record<string, {
			readonly prepare: () => void;
			readonly expected: { responsive: boolean; after: number };
		}> = {
			answers: {
				prepare: () => { },
				expected: { responsive: true, after: 0 },
			},
			silent: {
				prepare: () => { contents.answersPings = false; },
				expected: { responsive: false, after: 1000 },
			},
			'cannot be reached': {
				prepare: () => { contents.failSends = true; },
				expected: { responsive: false, after: 0 },
			},
			ends: {
				prepare: () => {
					contents.answersPings = false;
					setTimeout(() => contents.emit('render-process-gone'), 500);
				},
				expected: { responsive: false, after: 500 },
			},
		};
		const actual: Record<string, unknown> = {};
		const expected: Record<string, unknown> = {};
		for (const [name, testCase] of Object.entries(cases)) {
			contents.answersPings = true;
			contents.failSends = false;
			testCase.prepare();
			const startedAt = clock.now;
			let after: number | undefined;
			const probe = handshake.isResponsive(renderer).finally(() => {
				after = clock.now - startedAt;
			});
			await clock.runAllAsync();
			actual[name] = {
				responsive: await probe,
				after,
				leftovers: leftovers(),
			};
			expected[name] = { ...testCase.expected, leftovers: nothing };
		}
		assert.deepStrictEqual(actual, expected);
	});

	test('five unanswered pings in a row ask what to do', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(4999);
		const beforeBudget = run.warnings.length;
		await clock.tickAsync(1);
		const { answered, decision } = run.warnings[0];
		await clock.tickAsync(60_000);
		const pingsWhileDeciding = contents.pings;
		await decision.complete(true);
		await clock.tickAsync(999);
		const whileChecking = run.result;
		await clock.tickAsync(1);
		await settled;

		assert.deepStrictEqual({
			beforeBudget,
			answered,
			pingsWhileDeciding,
			whileChecking,
			outcome: run.result?.outcome,
			warnings: run.warnings.length,
			pings: contents.pings,
			leftovers: leftovers(),
		}, {
			beforeBudget: 0,
			answered: false,
			pingsWhileDeciding: 5,
			whileChecking: undefined,
			outcome: 'unresponsive',
			warnings: 1,
			pings: 6,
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
		const afterAnswer = run.warnings.length;
		await clock.tickAsync(1000);
		await run.warnings[0].decision.complete(false);
		await settled;

		assert.deepStrictEqual([
			afterAnswer,
			run.warnings.length,
			run.warnings[0].answered,
		], [0, 1, true]);
	});

	test('a renderer may start only while its request waits for it', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		const [request] = contents.preparations;
		const ask = (askedAt: number) =>
			ipc.reply(request.startChannel, askedAt);
		await clock.tickAsync(4500);
		ask(1);
		await clock.tickAsync(3999);
		const withinBudget = run.warnings.length;
		await clock.tickAsync(501);
		// Nobody answers while the warning is open.
		ask(2);
		const underWarning = contents.preparations.length;
		await run.warnings[0].decision.complete(true);
		await clock.tickAsync(0);
		// Asking now shows that the renderer recovered.
		ask(3);
		ask(4);
		ipc.reply(request.cancelChannel);
		await settled;
		ask(5);

		assert.deepStrictEqual({
			withinBudget,
			underWarning,
			result: run.result,
			requests: contents.preparations,
			leftovers: leftovers(),
		}, {
			withinBudget: 0,
			underWarning: 2,
			result: {
				preparationId: request.preparationId,
				outcome: 'vetoed',
			},
			requests: [
				request,
				{ ...request, askedAt: 1 },
				request,
				{ ...request, askedAt: 4 },
			],
			leftovers: nothing,
		});
	});

	/** What the renderer was doing when it went silent, or did meanwhile. */
	const states = ['not started', 'prompt open', 'agreed', 'refused'] as const;
	const fates = ['recovered', 'silent', 'gone'] as const;
	const cancelled = { outcome: 'vetoed', rollbacks: 1, requests: 2 };
	const expectations = {
		'not started': {
			cancel: {
				// Recovering under the warning asks once more, in vain.
				recovered: { ...cancelled, starts: 0, requests: 1 },
				silent: { ...cancelled, starts: 0, requests: 1 },
				gone: { outcome: 'vetoed', rollbacks: 0, starts: 0, requests: 1 },
			},
			goOn: {
				recovered: { outcome: 'ready', rollbacks: 0, starts: 1, requests: 3 },
				silent: { outcome: 'unresponsive', rollbacks: 0, starts: 0, requests: 1 },
				gone: { outcome: 'gone', rollbacks: 0, starts: 0, requests: 1 },
			},
		},
		'prompt open': {
			cancel: {
				recovered: { ...cancelled, starts: 1 },
				silent: { ...cancelled, starts: 1 },
				gone: { ...cancelled, rollbacks: 0, starts: 1 },
			},
			goOn: {
				recovered: { outcome: 'ready', rollbacks: 0, starts: 1, requests: 3 },
				silent: { outcome: 'unresponsive', rollbacks: 0, starts: 1, requests: 2 },
				gone: { outcome: 'gone', rollbacks: 0, starts: 1, requests: 2 },
			},
		},
		'agreed': {
			cancel: {
				recovered: { ...cancelled, starts: 1 },
				silent: { ...cancelled, starts: 1 },
				gone: { ...cancelled, rollbacks: 0, starts: 1 },
			},
			goOn: {
				recovered: { outcome: 'ready', rollbacks: 0, starts: 1, requests: 2 },
				silent: { outcome: 'ready', rollbacks: 0, starts: 1, requests: 2 },
				gone: { outcome: 'gone', rollbacks: 0, starts: 1, requests: 2 },
			},
		},
		'refused': {
			cancel: {
				recovered: { ...cancelled, starts: 1 },
				silent: { ...cancelled, starts: 1 },
				gone: { ...cancelled, rollbacks: 0, starts: 1 },
			},
			goOn: {
				recovered: { outcome: 'vetoed', rollbacks: 0, starts: 1, requests: 2 },
				silent: { outcome: 'vetoed', rollbacks: 0, starts: 1, requests: 2 },
				gone: { outcome: 'gone', rollbacks: 0, starts: 1, requests: 2 },
			},
		},
	};
	for (const state of states) {
		for (const decision of ['cancel', 'goOn'] as const) {
			for (const fate of fates) {
				test(`warning: ${state}, ${decision}, ${fate}`, async () => {
					const hosted = new HostedRenderer(ipc, () => clock.now);
					if (state === 'not started') {
						hosted.hang();
					}
					const { run, settled } = start(hosted);
					hosted.hang();
					await clock.tickAsync(5000);
					const startsBefore = hosted.starts;

					if (state === 'agreed' || state === 'refused') {
						hosted.recover();
						hosted.answer(state === 'agreed');
						hosted.hang();
					}
					if (fate === 'recovered') {
						hosted.recover();
					} else if (fate === 'gone') {
						hosted.emit('render-process-gone');
					}
					const underWarning = {
						result: run.result,
						starts: hosted.starts - startsBefore,
					};
					await run.warnings[0].decision.complete(decision === 'goOn');
					await clock.tickAsync(1000);
					if (!run.result) {
						hosted.answer(true);
					}
					await settled;
					// Whatever is still queued must not start anything.
					const { starts } = hosted;
					hosted.recover();

					assert.deepStrictEqual({
						underWarning,
						outcome: run.result?.outcome,
						rollbacks: hosted.count(
							'vscode:onShutdownPreparationAbandoned'
						),
						starts,
						startsLater: hosted.starts - starts,
						requests: hosted.count('vscode:onBeforeUnload'),
						warnings: run.warnings.length,
						leftovers: {
							...leftovers(),
							contents: hosted.eventNames().length,
						},
					}, {
						underWarning: { result: undefined, starts: 0 },
						...expectations[state][decision][fate],
						startsLater: 0,
						warnings: 1,
						leftovers: nothing,
					});
				});
			}
		}
	}

	test('the warning returns when a recovered renderer hangs again', async () => {
		const hosted = new HostedRenderer(ipc, () => clock.now);
		const { run, settled } = start(hosted);
		for (let round = 0; round < 2; round++) {
			hosted.hang();
			await clock.tickAsync(5000);
			hosted.recover();
			await run.warnings[round].decision.complete(true);
			await clock.tickAsync(0);
		}
		hosted.hang();
		await clock.tickAsync(4999);
		const beforeBudget = run.warnings.length;
		await clock.tickAsync(1);
		await run.warnings[2].decision.complete(false);
		await settled;

		assert.deepStrictEqual({
			beforeBudget,
			warnings: run.warnings.length,
			outcome: run.result?.outcome,
			starts: hosted.starts,
			rollbacks: hosted.count('vscode:onShutdownPreparationAbandoned'),
		}, {
			beforeBudget: 2,
			warnings: 3,
			outcome: 'vetoed',
			starts: 1,
			rollbacks: 1,
		});
	});

	test('losing the process during the last check settles at once', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(5000);
		await run.warnings[0].decision.complete(true);
		await clock.tickAsync(0);
		contents.emit('render-process-gone');
		await settled;
		assert.deepStrictEqual(
			[run.result?.outcome, leftovers()],
			['gone', nothing]
		);
	});

	test('a warning that cannot be shown keeps the workbench', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(5000);
		await run.warnings[0].decision.error(new Error('failed'));
		await settled;
		assert.deepStrictEqual(
			[run.result?.outcome, leftovers()],
			['vetoed', nothing]
		);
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

	test('a renderer that cannot be reached is asked about at once', async () => {
		contents.failSends = true;
		const { run, settled } = start();
		await run.warnings[0].decision.complete(true);
		await settled;
		assert.deepStrictEqual(
			[run.result?.outcome, leftovers()],
			['unresponsive', nothing]
		);
	});

	test('a workbench that connects or becomes ready is asked again', async () => {
		contents.answersPings = false;
		const { run, settled } = start();
		await clock.tickAsync(4500);
		handshake.notifyAlive('other');
		handshake.notifyAlive('instance');
		await clock.tickAsync(4000);
		const afterBudget = run.warnings.length;
		await clock.tickAsync(1000);
		handshake.notifyAlive('instance');
		const underWarning = contents.preparations.length;
		await run.warnings[0].decision.complete(true);
		await clock.tickAsync(0);
		handshake.notifyAlive('instance');
		ipc.reply(contents.preparations[2].cancelChannel);
		await settled;
		handshake.notifyAlive('instance');

		assert.deepStrictEqual({
			afterBudget,
			answered: run.warnings[0].answered,
			underWarning,
			outcome: run.result?.outcome,
			requests: contents.preparations,
			leftovers: leftovers(),
		}, {
			afterBudget: 0,
			answered: true,
			underWarning: 2,
			outcome: 'vetoed',
			requests: Array(3).fill(contents.preparations[0]),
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

suite('Hosted unload reason', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('closing the last window counts as quitting, except on macOS', () => {
		const cases = [
			{
				reason: UnloadReason.CLOSE, windows: 1, macOS: false,
				expected: UnloadReason.QUIT,
			},
			{
				reason: UnloadReason.CLOSE, windows: 2, macOS: false,
				expected: UnloadReason.CLOSE,
			},
			{
				reason: UnloadReason.CLOSE, windows: 1, macOS: true,
				expected: UnloadReason.CLOSE,
			},
			{
				reason: UnloadReason.RELOAD, windows: 1, macOS: false,
				expected: UnloadReason.RELOAD,
			},
			{
				reason: UnloadReason.QUIT, windows: 2, macOS: false,
				expected: UnloadReason.QUIT,
			},
		];
		assert.deepStrictEqual(
			cases.map(({ reason, windows, macOS }) =>
				getHostedUnloadReason(reason, windows, macOS)),
			cases.map(({ expected }) => expected)
		);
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
