/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ipcRenderer } from
	'../../../../../base/parts/sandbox/electron-browser/globals.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { InternalBeforeShutdownEvent, ShutdownReason } from '../../common/lifecycle.js';
import { NativeLifecycleService } from '../../electron-browser/lifecycleService.js';
import { workbenchInstantiationService } from '../../../../test/electron-browser/workbenchTestServices.js';

suite('Hucode lifecycle preparation rollback', () => {
	let lifecycleService: TestLifecycleService;
	let willUnloadListener: IpcRendererListener | undefined;
	let beforeUnloadListener: IpcRendererListener | undefined;
	let sent: { readonly channel: string; readonly args: unknown[] }[];
	const disposables = new DisposableStore();

	class TestLifecycleService extends NativeLifecycleService {
		beginPreparation(preparationId: string): void {
			super.beginShutdownPreparation(preparationId);
		}

		abandonPreparation(preparationId: string): boolean {
			return super.handleShutdownPreparationAbandoned(preparationId);
		}
	}

	setup(() => {
		sent = [];
		sinon.stub(ipcRenderer, 'send').callsFake((channel, ...args) => {
			sent.push({ channel, args });
		});
		const originalOn = ipcRenderer.on;
		const ipcRendererSpy = ipcRenderer as unknown as {
			on(
				channel: string,
				listener: IpcRendererListener
			): typeof ipcRenderer;
		};
		ipcRendererSpy.on = (channel, listener) => {
			if (channel === 'vscode:onWillUnload') {
				willUnloadListener = listener;
			}
			if (channel === 'vscode:onBeforeUnload') {
				beforeUnloadListener = listener;
			}
			return originalOn.call(ipcRenderer, channel, listener);
		};
		try {
			const instantiationService =
				workbenchInstantiationService(undefined, disposables);
			lifecycleService = disposables.add(
				instantiationService.createInstance(TestLifecycleService)
			);
		} finally {
			ipcRendererSpy.on = originalOn;
		}
	});

	teardown(() => {
		willUnloadListener = undefined;
		beforeUnloadListener = undefined;
		disposables.clear();
		sinon.restore();
	});

	/** Delivers a before-unload request the way the main process sends it. */
	async function requestBeforeUnload(
		preparationId?: string,
		askedAt?: number
	): Promise<void> {
		assert.ok(beforeUnloadListener);
		await beforeUnloadListener({} as Parameters<IpcRendererListener>[0], {
			okChannel: 'vscode:testOk',
			cancelChannel: 'vscode:testCancel',
			preparationId,
			startChannel: preparationId && `vscode:start:${preparationId}`,
			askedAt,
			reason: ShutdownReason.CLOSE,
		});
	}

	/** Answers the workbench's latest question the way the main process does. */
	function grantStart(preparationId: string): Promise<void> {
		const question = sent.findLast(({ channel }) =>
			channel === `vscode:start:${preparationId}`);
		return requestBeforeUnload(
			preparationId,
			question?.args[0] as number | undefined
		);
	}

	/** Lets main commit, and resolves once the workbench has shut down. */
	async function commit(preparationId: string): Promise<void> {
		assert.ok(willUnloadListener);
		await willUnloadListener({} as Parameters<IpcRendererListener>[0], {
			replyChannel: 'vscode:testReply',
			preparationId,
			reason: ShutdownReason.CLOSE,
		});
	}

	const sentChannels = () => sent.map(({ channel }) => channel);

	test('a hosted workbench starts only after main answered', async () => {
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));

		// Main no longer answers this one: it gave up while the workbench hung.
		await requestBeforeUnload('preparation-1');
		const abandoned =
			lifecycleService.abandonPreparation('preparation-1');
		const askedWhenWithdrawn = asked;
		await requestBeforeUnload('preparation-2');
		await grantStart('preparation-2');

		assert.deepStrictEqual({
			abandoned,
			askedWhenWithdrawn,
			asked,
			channels: sentChannels(),
		}, {
			abandoned: false,
			askedWhenWithdrawn: 0,
			asked: 1,
			channels: [
				'vscode:start:preparation-1',
				'vscode:start:preparation-2',
				'vscode:testOk',
			],
		});
	});

	test('an answer that arrives late has to be renewed', async () => {
		const clock = sinon.useFakeTimers({ now: 1000, toFake: ['Date'] });
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));

		await requestBeforeUnload('preparation-1');
		clock.setSystemTime(4000);
		await grantStart('preparation-1');
		const askedAfterLateAnswer = asked;
		await grantStart('preparation-1');

		assert.deepStrictEqual({ askedAfterLateAnswer, asked, sent }, {
			askedAfterLateAnswer: 0,
			asked: 1,
			sent: [
				{ channel: 'vscode:start:preparation-1', args: [1000] },
				{ channel: 'vscode:start:preparation-1', args: [4000] },
				{ channel: 'vscode:testOk', args: sent.at(-1)?.args },
			],
		});
	});

	test('a repeated request never runs participants twice', async () => {
		for (const veto of [false, true]) {
			const id = `preparation-${veto}`;
			let asked = 0;
			const listener = lifecycleService.onBeforeShutdown(event => {
				asked++;
				event.veto(veto, 'test');
			});

			// Repeated while main has not answered, is preparing, and after.
			await requestBeforeUnload(id);
			await requestBeforeUnload(id);
			const preparing = grantStart(id);
			await grantStart(id);
			await requestBeforeUnload(id);
			await preparing;
			await grantStart(id);
			listener.dispose();

			assert.strictEqual(asked, 1, `veto: ${veto}`);
		}
	});

	test('deferred work runs before will-shutdown, even when it fails', async () => {
		const log: string[] = [];
		const gate = new DeferredPromise<void>();
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			const { runOnCommit } = event as InternalBeforeShutdownEvent;
			runOnCommit?.(async () => {
				log.push('failing work');
				throw new Error('expected');
			});
			runOnCommit?.(async () => {
				log.push('work started');
				await gate.p;
				log.push('work finished');
			});
		}));
		disposables.add(lifecycleService.onWillShutdown(() =>
			log.push('will-shutdown')));

		await requestBeforeUnload('preparation-1');
		await grantStart('preparation-1');
		const afterAgreeing = [...log];
		const committing = commit('preparation-1');
		await gate.complete();
		await committing;

		assert.deepStrictEqual({ afterAgreeing, log, last: sentChannels().at(-1) }, {
			afterAgreeing: [],
			log: ['failing work', 'work started', 'work finished', 'will-shutdown'],
			last: 'vscode:testReply',
		});
	});

	test('deferred work of a rolled back preparation never runs', async () => {
		const log: string[] = [];
		const deferred: NonNullable<InternalBeforeShutdownEvent['runOnCommit']>[] = [];
		let preparation = '';
		let veto = false;
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			const { runOnCommit } = event as InternalBeforeShutdownEvent;
			const name = preparation;
			assert.ok(runOnCommit);
			runOnCommit(async () => { log.push(name); });
			deferred.push(runOnCommit);
			event.veto(veto, 'test');
		}));
		const prepare = async (id: string) => {
			preparation = id;
			await requestBeforeUnload(id);
			await grantStart(id);
		};

		await prepare('abandoned');
		lifecycleService.abandonPreparation('abandoned');
		veto = true;
		await prepare('vetoed');
		veto = false;
		await prepare('committed');
		// A prompt of the abandoned preparation that is answered only now.
		deferred[0](async () => { log.push('late answer'); });
		await commit('committed');

		assert.deepStrictEqual(log, ['committed']);
	});

	test('a withdrawn request does not get to its final veto', async () => {
		const actual: Record<string, unknown> = {};
		for (const withdrawn of [false, true]) {
			const id = `preparation-${withdrawn}`;
			const firstVeto = new DeferredPromise<boolean>();
			let finalVetos = 0;
			let token: CancellationToken | undefined;
			const listener = lifecycleService.onBeforeShutdown(event => {
				token = (event as InternalBeforeShutdownEvent).token;
				event.veto(firstVeto.p, 'test');
				(event as InternalBeforeShutdownEvent).finalVeto(() => {
					finalVetos++;
					return false;
				}, 'test');
			});
			await requestBeforeUnload(id);
			const preparing = grantStart(id);
			if (withdrawn) {
				lifecycleService.abandonPreparation(id);
			}
			await firstVeto.complete(false);
			await preparing;
			listener.dispose();
			actual[`withdrawn: ${withdrawn}`] = {
				finalVetos,
				cancelled: token?.isCancellationRequested,
			};
		}

		assert.deepStrictEqual(actual, {
			'withdrawn: false': { finalVetos: 1, cancelled: false },
			'withdrawn: true': { finalVetos: 0, cancelled: true },
		});
	});

	test('a regular window defers nothing and withdraws nothing', async () => {
		let hosted: unknown = 'not asked';
		disposables.add(lifecycleService.onBeforeShutdown(event => {
			const { runOnCommit, token } = event as InternalBeforeShutdownEvent;
			hosted = { runOnCommit, token };
		}));
		await requestBeforeUnload();
		assert.deepStrictEqual(hosted, {
			runOnCommit: undefined,
			token: undefined,
		});
	});

	test('a regular window asks synchronously', () => {
		let asked = 0;
		disposables.add(lifecycleService.onBeforeShutdown(() => asked++));
		const pending = requestBeforeUnload();
		assert.strictEqual(asked, 1);
		return pending;
	});

	test('fires the shutdown rollback observable for current preparation', () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');

		const applied =
			lifecycleService.abandonPreparation('preparation-1');

		assert.strictEqual(applied, true);
		assert.strictEqual(vetoEvents, 1);
	});

	test('ignores abandonment from an older preparation', () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');
		lifecycleService.beginPreparation('preparation-2');

		const stale =
			lifecycleService.abandonPreparation('preparation-1');
		assert.strictEqual(stale, false);
		assert.strictEqual(vetoEvents, 0);

		const applied =
			lifecycleService.abandonPreparation('preparation-2');
		assert.strictEqual(applied, true);
		assert.strictEqual(vetoEvents, 1);
	});

	test('legacy will-unload commits the current preparation', async () => {
		let vetoEvents = 0;
		disposables.add(lifecycleService.onShutdownVeto(() => vetoEvents++));
		lifecycleService.beginPreparation('preparation-1');

		assert.ok(willUnloadListener);
		await willUnloadListener(
			{} as Parameters<IpcRendererListener>[0],
			{
				replyChannel: 'test:onWillUnloadReply',
				reason: ShutdownReason.CLOSE,
			}
		);
		const stale =
			lifecycleService.abandonPreparation('preparation-1');

		assert.strictEqual(stale, false);
		assert.strictEqual(vetoEvents, 0);
	});

	ensureNoDisposablesAreLeakedInTestSuite();
});

type IpcRendererListener = (
	event: Parameters<Parameters<typeof ipcRenderer.on>[1]>[0],
	...args: unknown[]
) => void | Promise<void>;
