/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	DeferredPromise,
	disposableTimeout,
	IntervalTimer,
	raceTimeout,
} from '../../base/common/async.js';
import { DisposableStore, toDisposable } from '../../base/common/lifecycle.js';
import { isMacintosh } from '../../base/common/platform.js';
import { ILogService } from '../../platform/log/common/log.js';
import { UnloadReason } from '../../platform/window/electron-main/window.js';
import {
	HOSTED_WORKBENCH_PING_CHANNEL,
	IHostedWorkbenchPing,
	IHostedWorkbenchPingReply,
} from '../common/hostedWorkbenchLiveness.js';

/**
 * The part of `ipcMain` that the unload handshake uses. It has no `once`,
 * because the validating wrapper cannot remove a listener added that way.
 */
export interface IHostedWorkspaceIpcMain {
	on(
		channel: string,
		listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void
	): this;
	removeListener(
		channel: string,
		listener: (event: Electron.IpcMainEvent, ...args: unknown[]) => void
	): this;
}

/** A live hosted renderer taking part in an unload handshake. */
export interface IHostedUnloadRenderer {
	readonly instanceId: string;
	readonly worktreePath: string;
	readonly webContents: Electron.WebContents;
}

/**
 * - `ready`: the workbench agreed and waits for will-unload.
 * - `vetoed`: the workbench refused and rolled itself back, or the user kept an
 *   unresponsive one and the request was withdrawn.
 * - `gone`: the renderer process no longer exists.
 * - `unresponsive`: the user goes on without the workbench, and it still gives
 *   no sign of life. Its process has to be ended.
 */
export type HostedBeforeUnloadOutcome =
	'ready' | 'vetoed' | 'gone' | 'unresponsive';

/** Result of one before-unload request. */
export interface IHostedBeforeUnloadResult {
	readonly preparationId: string;
	readonly outcome: HostedBeforeUnloadOutcome;
}

/** What a before-unload request reports, and asks, while it is pending. */
export interface IHostedBeforeUnloadDelegate {
	/**
	 * The renderer opened a dialog, or it keeps answering pings without a
	 * decision. The latter covers what no dialog report tells about, such as
	 * the progress of a slow backup, and is reported once at most.
	 */
	onWaitingOnUser(): void;
	/** The renderer answered, or its process ended. The last call counts. */
	onDidAnswer(): void;
	/**
	 * Decides whether to go on without a renderer that stopped responding.
	 * `answered` tells whether it gave any sign of life before. Called again
	 * when a renderer that recovered goes silent once more.
	 */
	onUnresponsive(answered: boolean): Promise<boolean>;
}

/** Collaborators and limits of {@link HostedWorkbenchUnloadHandshake}. */
export interface IHostedWorkbenchUnloadHandshakeOptions {
	readonly windowId: number;
	readonly ipc: IHostedWorkspaceIpcMain;
	readonly logService: ILogService;
	readonly willRestart: () => boolean;
	/** How long a renderer may stay silent before it counts as unresponsive. */
	readonly silenceTimeoutMs: number;
	readonly willUnloadTimeoutMs: number;
	/** Ends a process that no longer reacts to anything. */
	readonly killProcess?: (processId: number) => void;
}

/**
 * Speaks the workbench unload protocol with one hosted renderer at a time. It
 * knows nothing about views, ownership or which workbench unloads next.
 */
export class HostedWorkbenchUnloadHandshake {
	/** Unanswered pings that make up the silence budget. */
	private static readonly MAX_MISSED_PINGS = 5;
	/** Answered pings after which an undecided renderer waits on the user. */
	private static readonly MAX_UNDECIDED_PINGS = 3;
	private static readonly TERMINATION_TIMEOUT_MS = 1000;

	private tokenGenerator = 0;
	private readonly pendingResends = new Map<string, () => void>();

	constructor(
		private readonly options: IHostedWorkbenchUnloadHandshakeOptions
	) { }

	/**
	 * Asks a renderer whether it can unload. The answer may take as long as the
	 * user needs, provided the renderer keeps answering pings. Unanswered pings
	 * are counted rather than timed, so waking from sleep is not a hang.
	 *
	 * A renderer that was stuck can receive a request that has been given up on.
	 * It therefore asks on `startChannel` before it starts, and only an answer
	 * from here lets it start. Nobody answers while `onUnresponsive` decides, or
	 * once the request has settled.
	 *
	 * The request stays pending during that decision. A refusal withdraws it,
	 * whatever the renderer answered meanwhile. Otherwise that answer counts,
	 * and a renderer that recovered without one continues the same request.
	 */
	async beforeUnload(
		renderer: IHostedUnloadRenderer,
		reason: UnloadReason,
		delegate: IHostedBeforeUnloadDelegate
	): Promise<IHostedBeforeUnloadResult> {
		const token = this.createToken(renderer);
		const okChannel = `vscode:ok${token}`;
		const cancelChannel = `vscode:cancel${token}`;
		const startChannel = `vscode:start${token}`;
		const pingReplyChannel = `vscode:reply${token}`;
		const outcome = new DeferredPromise<HostedBeforeUnloadOutcome>();
		const disposables = new DisposableStore();
		const pingTimer = disposables.add(new IntervalTimer());
		/**
		 * - `waiting`: the renderer may start, and pings watch over it.
		 * - `deciding`: `onUnresponsive` is pending.
		 * - `checking`: one more ping tells whether the renderer recovered.
		 */
		let phase: 'waiting' | 'deciding' | 'checking' = 'waiting';
		let answer: 'ready' | 'vetoed' | 'gone' | undefined;
		let missedPings = 0;
		let undecidedPings = 0;
		let answered = false;
		let dialogOpen = false;
		let reportedWaiting = false;

		const settle = (newAnswer: 'ready' | 'vetoed' | 'gone') => {
			answer = newAnswer;
			delegate.onDidAnswer();
			if (phase !== 'deciding') {
				void outcome.complete(newAnswer);
			}
		};
		const sendRequest = (askedAt?: number) => this.send(renderer, 'vscode:onBeforeUnload', {
			okChannel,
			cancelChannel,
			preparationId: token,
			startChannel,
			askedAt,
			reason,
			willRestart: reason === UnloadReason.QUIT &&
				this.options.willRestart(),
		});
		const reportWaiting = () => {
			reportedWaiting = true;
			delegate.onWaitingOnUser();
		};
		const startPinging = (): boolean => {
			pingTimer.cancelAndSet(() => {
				if (missedPings === 0 && ++undecidedPings ===
					HostedWorkbenchUnloadHandshake.MAX_UNDECIDED_PINGS &&
					!reportedWaiting) {
					reportWaiting();
				}
				if (++missedPings <
					HostedWorkbenchUnloadHandshake.MAX_MISSED_PINGS) {
					this.sendPing(renderer, pingReplyChannel);
				} else {
					void handleSilence();
				}
			}, this.pingIntervalMs);
			return this.sendPing(renderer, pingReplyChannel);
		};
		const handleSignOfLife = () => {
			missedPings = 0;
			answered = true;
			if (phase === 'checking') {
				// A renderer that already started ignores the repeat, and one
				// that was refused asks again.
				phase = 'waiting';
				sendRequest();
			}
		};
		const handleSilence = async () => {
			if (phase === 'checking') {
				void outcome.complete('unresponsive');
				return;
			}
			phase = 'deciding';
			pingTimer.cancel();
			this.options.logService.warn(
				'[HucodeShellMainService] Hosted workspace stopped ' +
				`responding before unload for ${renderer.worktreePath}.`
			);
			let goOn = false;
			try {
				goOn = await delegate.onUnresponsive(answered);
			} catch (error) {
				this.options.logService.error(
					'[HucodeShellMainService] Failed to ask about the ' +
					`unresponsive workspace ${renderer.worktreePath}: ${error}`
				);
			}
			if (!goOn) {
				if (answer !== 'gone') {
					this.sendAbandoned(renderer, token);
				}
				void outcome.complete('vetoed');
			} else if (answer) {
				void outcome.complete(answer);
			} else {
				phase = 'checking';
				missedPings =
					HostedWorkbenchUnloadHandshake.MAX_MISSED_PINGS - 1;
				if (!startPinging()) {
					void outcome.complete('unresponsive');
				}
			}
		};

		try {
			this.onReply(disposables, okChannel, () => settle('ready'));
			this.onReply(disposables, cancelChannel, () => settle('vetoed'));
			this.onProcessGone(disposables, renderer.webContents, () =>
				settle('gone'));
			this.onReply(disposables, pingReplyChannel, reply => {
				handleSignOfLife();
				const wasOpen = dialogOpen;
				dialogOpen =
					!!(reply as IHostedWorkbenchPingReply | undefined)?.dialogOpen;
				// Report each dialog once, so the user can still look at
				// another workbench before answering it.
				if (dialogOpen && !wasOpen) {
					reportWaiting();
				}
			});
			// Asking is a sign of life. The full silence budget that starts here
			// outlasts the time for which the renderer trusts this answer.
			this.onReply(disposables, startChannel, askedAt => {
				const mayStart = phase === 'waiting';
				handleSignOfLife();
				if (mayStart) {
					sendRequest(askedAt as number);
				}
			});
			// A workbench that was still loading can have missed the request.
			this.pendingResends.set(renderer.instanceId, () => {
				const repeat = phase === 'waiting';
				handleSignOfLife();
				if (repeat) {
					sendRequest();
				}
			});
			disposables.add(toDisposable(() =>
				this.pendingResends.delete(renderer.instanceId)));

			if (sendRequest()) {
				startPinging();
			} else {
				void handleSilence();
			}
			return { preparationId: token, outcome: await outcome.p };
		} finally {
			disposables.dispose();
		}
	}

	/**
	 * Tells a pending request that its workbench has just connected or become
	 * ready, and repeats the request in case the workbench missed it. The
	 * renderer ignores a repeat of a request that it already started.
	 */
	notifyAlive(instanceId: string): void {
		this.pendingResends.get(instanceId)?.();
	}

	/** Whether a renderer that was silent answers one ping again. */
	async isResponsive(renderer: IHostedUnloadRenderer): Promise<boolean> {
		const replyChannel = `vscode:reply${this.createToken(renderer)}`;
		const responsive = new DeferredPromise<boolean>();
		const disposables = new DisposableStore();
		try {
			this.onReply(disposables, replyChannel, () =>
				void responsive.complete(true));
			this.onProcessGone(disposables, renderer.webContents, () =>
				void responsive.complete(false));
			disposables.add(disposableTimeout(() =>
				void responsive.complete(false), this.pingIntervalMs));
			return this.sendPing(renderer, replyChannel) && await responsive.p;
		} finally {
			disposables.dispose();
		}
	}

	/**
	 * Rolls back a preparation. Resolves to `undefined` when the renderer does
	 * not acknowledge it in time.
	 */
	async abandon(
		renderer: IHostedUnloadRenderer,
		preparationId: string
	): Promise<'applied' | 'stale' | undefined> {
		if (renderer.webContents.isDestroyed()) {
			return undefined;
		}
		const replyChannel = `vscode:reply${this.createToken(renderer)}`;
		const disposition =
			new DeferredPromise<'applied' | 'stale' | undefined>();
		const disposables = new DisposableStore();
		try {
			this.onReply(disposables, replyChannel, reply => {
				const { preparationId: repliedId, disposition: replied } =
					(reply ?? {}) as {
						preparationId?: string;
						disposition?: string;
					};
				void disposition.complete(
					repliedId === preparationId &&
						(replied === 'applied' || replied === 'stale')
						? replied
						: undefined
				);
			});
			this.onProcessGone(disposables, renderer.webContents, () =>
				void disposition.complete(undefined));
			disposables.add(disposableTimeout(() => {
				this.options.logService.warn(
					'[HucodeShellMainService] Timed out waiting for hosted ' +
					'workspace shutdown preparation rollback reply for ' +
					`${renderer.worktreePath}.`
				);
				void disposition.complete(undefined);
			}, this.options.silenceTimeoutMs));
			if (!this.sendAbandoned(renderer, preparationId, replyChannel)) {
				return undefined;
			}
			return await disposition.p;
		} finally {
			disposables.dispose();
		}
	}

	/** Rolls back a preparation of a renderer that may never answer. */
	private sendAbandoned(
		renderer: IHostedUnloadRenderer,
		preparationId: string,
		replyChannel?: string
	): boolean {
		return this.send(renderer, 'vscode:onShutdownPreparationAbandoned', {
			preparationId,
			replyChannel,
		});
	}

	/** Lets a prepared renderer shut down. The renderer cannot veto any more. */
	async willUnload(
		renderer: IHostedUnloadRenderer,
		reason: UnloadReason,
		preparationId: string
	): Promise<void> {
		const replyChannel = `vscode:reply${this.createToken(renderer)}`;
		const settled = new DeferredPromise<void>();
		const disposables = new DisposableStore();
		try {
			this.onReply(disposables, replyChannel, () =>
				void settled.complete());
			this.onProcessGone(disposables, renderer.webContents, () =>
				void settled.complete());
			disposables.add(disposableTimeout(() => {
				this.options.logService.warn(
					'[HucodeShellMainService] Timed out waiting for hosted ' +
					'workspace will-unload reply for ' +
					`${renderer.worktreePath}.`
				);
				void settled.complete();
			}, this.options.willUnloadTimeoutMs));
			if (this.send(renderer, 'vscode:onWillUnload', {
				replyChannel,
				preparationId,
				reason,
			})) {
				await settled.p;
			}
		} finally {
			disposables.dispose();
		}
	}

	/** Ends a stuck renderer process and waits until it is gone. */
	async terminate(renderer: IHostedUnloadRenderer): Promise<void> {
		const { webContents } = renderer;
		if (webContents.isDestroyed()) {
			return;
		}
		const gone = new DeferredPromise<true>();
		const disposables = new DisposableStore();
		try {
			this.onProcessGone(disposables, webContents, () =>
				void gone.complete(true));
			const processId = webContents.getOSProcessId();
			webContents.forcefullyCrashRenderer();
			const timeoutMs =
				HostedWorkbenchUnloadHandshake.TERMINATION_TIMEOUT_MS;
			if (await raceTimeout(gone.p, timeoutMs)) {
				return;
			}
			// On Linux and macOS Electron only asks the process to crash
			// itself, which a stopped process never gets to do.
			if (processId > 0) {
				(this.options.killProcess ?? killProcess)(processId);
				await raceTimeout(gone.p, timeoutMs);
			}
		} catch (error) {
			this.options.logService.warn(
				'[HucodeShellMainService] Failed to end the hosted workspace ' +
				`process for ${renderer.worktreePath}: ${error}`
			);
		} finally {
			disposables.dispose();
		}
	}

	private get pingIntervalMs(): number {
		return this.options.silenceTimeoutMs /
			HostedWorkbenchUnloadHandshake.MAX_MISSED_PINGS;
	}

	private sendPing(
		renderer: IHostedUnloadRenderer,
		replyChannel: string
	): boolean {
		return this.send(
			renderer,
			HOSTED_WORKBENCH_PING_CHANNEL,
			{ replyChannel } satisfies IHostedWorkbenchPing
		);
	}

	private createToken(renderer: IHostedUnloadRenderer): string {
		return `:${this.options.windowId}:${renderer.instanceId}:` +
			`${this.tokenGenerator++}`;
	}

	private send(
		renderer: IHostedUnloadRenderer,
		channel: string,
		request: object
	): boolean {
		try {
			renderer.webContents.send(channel, request);
			return true;
		} catch (error) {
			this.options.logService.warn(
				`[HucodeShellMainService] Failed to send ${channel} to hosted ` +
				`workspace ${renderer.worktreePath}: ${error}`
			);
			return false;
		}
	}

	private onReply(
		disposables: DisposableStore,
		channel: string,
		listener: (reply: unknown) => void
	): void {
		const handler = (_event: Electron.IpcMainEvent, ...args: unknown[]) =>
			listener(args[0]);
		this.options.ipc.on(channel, handler);
		disposables.add(toDisposable(() =>
			this.options.ipc.removeListener(channel, handler)));
	}

	private onProcessGone(
		disposables: DisposableStore,
		webContents: Electron.WebContents,
		listener: () => void
	): void {
		webContents.once('destroyed', listener);
		webContents.once('render-process-gone', listener);
		disposables.add(toDisposable(() => {
			webContents.removeListener('destroyed', listener);
			webContents.removeListener('render-process-gone', listener);
		}));
	}
}

function killProcess(processId: number): void {
	process.kill(processId, 'SIGKILL');
}

/**
 * Why the workbenches of a window unload. Closing the last window ends the
 * application, except on macOS.
 */
export function getHostedUnloadReason(
	windowReason: UnloadReason,
	windowCount: number,
	runsWithoutWindows = isMacintosh
): UnloadReason {
	return windowReason === UnloadReason.CLOSE && windowCount === 1 &&
		!runsWithoutWindows ? UnloadReason.QUIT : windowReason;
}

/** Lets a queued operation report how it ended. */
export interface IHostedLifecycleOperationContext {
	/** Set when the user chose to keep the workbench. */
	vetoed: boolean;
}

interface IHostedLifecycleOperation {
	readonly context: IHostedLifecycleOperationContext;
	readonly settled: Promise<unknown>;
	start(): Promise<void>;
	/** Settles an operation that has not started as not performed. */
	skip(): void;
}

/**
 * Runs the operations that can prompt the user one at a time, so that prompts
 * of different workbenches never compete.
 */
export class HostedLifecycleQueue {
	private readonly operations = new Map<string, IHostedLifecycleOperation>();
	private waiting: IHostedLifecycleOperation[] = [];
	private running: IHostedLifecycleOperation | undefined;

	/**
	 * Queues an operation. A key that is already waiting or running joins that
	 * operation, so every caller must use one result type per key.
	 */
	run<T>(
		key: string,
		notPerformed: T,
		perform: (context: IHostedLifecycleOperationContext) => Promise<T>
	): Promise<T> {
		const existing = this.operations.get(key);
		if (existing) {
			return existing.settled as Promise<T>;
		}

		const result = new DeferredPromise<T>();
		const context: IHostedLifecycleOperationContext = { vetoed: false };
		const operation: IHostedLifecycleOperation = {
			context,
			settled: result.p,
			start: async () => {
				try {
					const value = await perform(context);
					this.operations.delete(key);
					void result.complete(value);
				} catch (error) {
					this.operations.delete(key);
					void result.error(error);
				}
			},
			skip: () => {
				this.operations.delete(key);
				void result.complete(notPerformed);
			},
		};
		this.operations.set(key, operation);
		this.waiting.push(operation);
		void this.runNext();
		return result.p;
	}

	/**
	 * Skips everything that has not started and waits for the running
	 * operation. Resolves to whether the user vetoed that operation.
	 */
	async drain(): Promise<boolean> {
		const waiting = this.waiting;
		this.waiting = [];
		for (const operation of waiting) {
			operation.skip();
		}
		const running = this.running;
		await running?.settled.catch(() => undefined);
		return running?.context.vetoed ?? false;
	}

	private async runNext(): Promise<void> {
		if (this.running) {
			return;
		}
		const operation = this.waiting.shift();
		if (!operation) {
			return;
		}
		this.running = operation;
		await operation.start();
		this.running = undefined;
		void this.runNext();
	}
}
