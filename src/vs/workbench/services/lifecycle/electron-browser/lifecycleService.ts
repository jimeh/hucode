/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { handleVetos } from '../../../../platform/lifecycle/common/lifecycle.js';
import { ShutdownReason, ILifecycleService, IWillShutdownEventJoiner, InternalBeforeShutdownEvent, WillShutdownJoinerOrder } from '../common/lifecycle.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ipcRenderer } from '../../../../base/parts/sandbox/electron-browser/globals.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { AbstractLifecycleService } from '../common/lifecycleService.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { Promises, disposableTimeout, raceCancellation } from '../../../../base/common/async.js';
import { toErrorMessage } from '../../../../base/common/errorMessage.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';

/** Hucode: an answered before-shutdown phase that main can still roll back. */
interface IShutdownPreparation {
	readonly id: string;

	/** Work to run once main commits. Rolling back drops it with the preparation. */
	readonly commitWork: (() => Promise<void>)[];

	/** Cancelled when main rolls back. */
	readonly withdrawal: CancellationTokenSource;
}

/** Hucode: what main adds to a before-unload request for a hosted workbench. */
interface IHostedBeforeUnloadRequest {
	readonly preparationId?: string;

	/** Channel that main answers for as long as it waits for this request. */
	readonly startChannel?: string;

	/** Set in the answer: when this workbench asked whether it may start. */
	readonly askedAt?: number;
}

export class NativeLifecycleService extends AbstractLifecycleService {

	private static readonly BEFORE_SHUTDOWN_WARNING_DELAY = 5000;
	private static readonly WILL_SHUTDOWN_WARNING_DELAY = 800;

	// Hucode: main never gives up on a request within this time after answering
	// that it still waits, so an answer that arrives later has to be renewed
	private static readonly HOSTED_START_ANSWER_LIFETIME = 2000;

	private shutdownPreparation: IShutdownPreparation | undefined;
	private startedHostedPreparationId: string | undefined;

	constructor(
		@INativeHostService private readonly nativeHostService: INativeHostService,
		@IStorageService storageService: IStorageService,
		@ILogService logService: ILogService
	) {
		super(logService, storageService);

		this.registerListeners();
	}

	private registerListeners(): void {
		const windowId = this.nativeHostService.windowId;

		// Main side indicates that window is about to unload, check for vetos
		ipcRenderer.on('vscode:onBeforeUnload', async (event: unknown, ...args: unknown[]) => {
			const reply = args[0] as {
				okChannel: string;
				cancelChannel: string;
				reason: ShutdownReason;
				willRestart?: boolean;
			} & IHostedBeforeUnloadRequest;
			if (!this.mayStartShutdownPreparation(reply)) {
				return;
			}
			const preparation = this.beginShutdownPreparation(reply.preparationId ?? reply.okChannel);
			this.logService.trace(`[lifecycle] onBeforeUnload (reason: ${reply.reason}, willRestart: ${!!reply.willRestart})`);

			// trigger onBeforeShutdown events and veto collecting
			const veto = await this.handleBeforeShutdown(reply.reason, !!reply.willRestart, reply.preparationId ? {
				runOnCommit: work => preparation.commitWork.push(work),
				token: preparation.withdrawal.token
			} : undefined);

			// veto: cancel unload
			if (veto) {
				this.logService.trace('[lifecycle] onBeforeUnload prevented via veto');

				if (this.shutdownPreparation === preparation) {
					this.shutdownPreparation = undefined;
					this._onShutdownVeto.fire();
				}

				ipcRenderer.send(reply.cancelChannel, windowId);
			}

			// no veto: allow unload
			else {
				this.logService.trace('[lifecycle] onBeforeUnload continues without veto');

				if (this.shutdownPreparation === preparation) {
					this.shutdownReason = reply.reason;
				}
				ipcRenderer.send(reply.okChannel, windowId);
			}
		});

		ipcRenderer.on('vscode:onShutdownPreparationAbandoned', (_event, ...args: unknown[]) => {
			const reply = args[0] as {
				preparationId: string;
				replyChannel?: string;
			};
			const applied =
				this.handleShutdownPreparationAbandoned(reply.preparationId);
			if (reply.replyChannel) {
				ipcRenderer.send(reply.replyChannel, {
					preparationId: reply.preparationId,
					disposition: applied ? 'applied' : 'stale',
				});
			}
		});

		// Main side indicates that we will indeed shutdown
		ipcRenderer.on('vscode:onWillUnload', async (event: unknown, ...args: unknown[]) => {
			const reply = args[0] as {
				replyChannel: string;
				preparationId?: string;
				reason: ShutdownReason;
			};
			this.logService.trace(`[lifecycle] onWillUnload (reason: ${reply.reason})`);
			for (const work of this.commitShutdownPreparation(reply.preparationId)) {
				try {
					await work();
				} catch (error) {
					this.logService.error(`[lifecycle]: Error in work deferred until the shutdown is certain (error: ${toErrorMessage(error)})`);
				}
			}

			// trigger onWillShutdown events and joining
			await this.handleWillShutdown(reply.reason);

			// trigger onDidShutdown event now that we know we will quit
			this._onDidShutdown.fire();

			// acknowledge to main side
			ipcRenderer.send(reply.replyChannel, windowId);
		});
	}

	/**
	 * Hucode: a hosted workbench that was stuck can receive a request that main has
	 * given up on. It therefore asks main first, and starts when main sends the
	 * request again in return. A request that is no longer pending gets no answer.
	 */
	private mayStartShutdownPreparation({ preparationId, startChannel, askedAt }: IHostedBeforeUnloadRequest): boolean {
		if (!startChannel) {
			return true; // regular window
		}
		if (this.startedHostedPreparationId === preparationId) {
			return false; // main repeats the request to a workbench that was still loading
		}
		if (askedAt === undefined || Date.now() - askedAt > NativeLifecycleService.HOSTED_START_ANSWER_LIFETIME) {
			ipcRenderer.send(startChannel, Date.now());
			return false;
		}
		this.startedHostedPreparationId = preparationId;
		return true;
	}

	protected beginShutdownPreparation(id: string): IShutdownPreparation {
		return this.shutdownPreparation = { id, commitWork: [], withdrawal: new CancellationTokenSource() };
	}

	private commitShutdownPreparation(id: string | undefined): IShutdownPreparation['commitWork'] {
		const preparation = this.shutdownPreparation;
		this.shutdownPreparation = undefined;
		return preparation && preparation.id === id ? preparation.commitWork : [];
	}

	protected handleShutdownPreparationAbandoned(
		preparationId: string
	): boolean {
		if (this.shutdownPreparation?.id !== preparationId) {
			return false;
		}

		this.logService.trace('[lifecycle] shutdown preparation abandoned');
		this.shutdownPreparation.withdrawal.dispose(true);
		this.shutdownPreparation = undefined;
		this.shutdownReason = undefined;
		this._onShutdownVeto.fire();
		return true;
	}

	protected async handleBeforeShutdown(reason: ShutdownReason, willRestart = false, hosted?: Pick<InternalBeforeShutdownEvent, 'runOnCommit' | 'token'>): Promise<boolean> {
		const logService = this.logService;

		const vetos: (boolean | Promise<boolean>)[] = [];
		const pendingVetos = new Set<string>();

		let finalVeto: (() => boolean | Promise<boolean>) | undefined = undefined;
		let finalVetoId: string | undefined = undefined;

		// before-shutdown event with veto support
		this._onBeforeShutdown.fire({
			reason,
			willRestart,
			...hosted,
			veto(value, id) {
				vetos.push(value);

				// Log any veto instantly
				if (value === true) {
					logService.info(`[lifecycle]: Shutdown was prevented (id: ${id})`);
				}

				// Track promise completion
				else if (value instanceof Promise) {
					pendingVetos.add(id);
					value.then(veto => {
						if (veto === true) {
							logService.info(`[lifecycle]: Shutdown was prevented (id: ${id})`);
						}
					}).finally(() => pendingVetos.delete(id));
				}
			},
			finalVeto(value, id) {
				if (!finalVeto) {
					finalVeto = value;
					finalVetoId = id;
				} else {
					throw new Error(`[lifecycle]: Final veto is already defined (id: ${id})`);
				}
			}
		});

		const longRunningBeforeShutdownWarning = disposableTimeout(() => {
			logService.warn(`[lifecycle] onBeforeShutdown is taking a long time, pending operations: ${Array.from(pendingVetos).join(', ')}`);
		}, NativeLifecycleService.BEFORE_SHUTDOWN_WARNING_DELAY);

		try {

			// First: run list of vetos in parallel
			let veto = await handleVetos(vetos, error => this.handleBeforeShutdownError(error, reason));
			if (veto) {
				return veto;
			}

			if (hosted?.token?.isCancellationRequested) {
				return true; // Hucode: main gave up, so nothing may ask or discard any more
			}

			// Second: run the final veto if defined
			if (finalVeto) {
				try {
					pendingVetos.add(finalVetoId as unknown as string);
					veto = await (finalVeto as () => Promise<boolean>)();
					if (veto) {
						logService.info(`[lifecycle]: Shutdown was prevented by final veto (id: ${finalVetoId})`);
					}
				} catch (error) {
					veto = true; // treat error as veto

					this.handleBeforeShutdownError(error, reason);
				}
			}

			return veto;
		} finally {
			longRunningBeforeShutdownWarning.dispose();
		}
	}

	private handleBeforeShutdownError(error: Error, reason: ShutdownReason): void {
		this.logService.error(`[lifecycle]: Error during before-shutdown phase (error: ${toErrorMessage(error)})`);

		this._onBeforeShutdownError.fire({ reason, error });
	}

	protected async handleWillShutdown(reason: ShutdownReason): Promise<void> {
		this._willShutdown = true;

		const joiners: Promise<void>[] = [];
		const lastJoiners: (() => Promise<void>)[] = [];
		const pendingJoiners = new Set<IWillShutdownEventJoiner>();
		const cts = new CancellationTokenSource();
		this._onWillShutdown.fire({
			reason,
			token: cts.token,
			joiners: () => Array.from(pendingJoiners.values()),
			join(promiseOrPromiseFn, joiner) {
				pendingJoiners.add(joiner);

				if (joiner.order === WillShutdownJoinerOrder.Last) {
					const promiseFn = typeof promiseOrPromiseFn === 'function' ? promiseOrPromiseFn : () => promiseOrPromiseFn;
					lastJoiners.push(() => promiseFn().finally(() => pendingJoiners.delete(joiner)));
				} else {
					const promise = typeof promiseOrPromiseFn === 'function' ? promiseOrPromiseFn() : promiseOrPromiseFn;
					promise.finally(() => pendingJoiners.delete(joiner));
					joiners.push(promise);
				}
			},
			force: () => {
				cts.dispose(true);
			}
		});

		const longRunningWillShutdownWarning = disposableTimeout(() => {
			this.logService.warn(`[lifecycle] onWillShutdown is taking a long time, pending operations: ${Array.from(pendingJoiners).map(joiner => joiner.id).join(', ')}`);
		}, NativeLifecycleService.WILL_SHUTDOWN_WARNING_DELAY);

		try {
			await raceCancellation(Promises.settled(joiners), cts.token);
		} catch (error) {
			this.logService.error(`[lifecycle]: Error during will-shutdown phase in default joiners (error: ${toErrorMessage(error)})`);
		}

		try {
			await raceCancellation(Promises.settled(lastJoiners.map(lastJoiner => lastJoiner())), cts.token);
		} catch (error) {
			this.logService.error(`[lifecycle]: Error during will-shutdown phase in last joiners (error: ${toErrorMessage(error)})`);
		}

		longRunningWillShutdownWarning.dispose();
	}

	shutdown(): Promise<void> {
		return this.nativeHostService.closeWindow();
	}
}

registerSingleton(ILifecycleService, NativeLifecycleService, InstantiationType.Eager);
