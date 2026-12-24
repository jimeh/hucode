/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceTimeout } from '../../base/common/async.js';
import { ILogService } from '../../platform/log/common/log.js';
import { ILifecycleService, ShutdownReason } from
	'../../workbench/services/lifecycle/common/lifecycle.js';

/**
 * Lifecycle services that can run the two halves of a shutdown separately: a
 * veto-capable preparation that changes no lifecycle state, and the
 * irreversible commit that follows it. `BrowserLifecycleService` implements
 * both; `ILifecycleService` itself only offers the combined `shutdown()`.
 */
export interface IHucodeTwoPhaseShutdown {

	/**
	 * Fires `onBeforeShutdown` and resolves the collected veto. A `settle` that
	 * resolves to false is a veto too, and then the event does not fire. It is
	 * given the storage flush to wait for.
	 */
	prepareShutdown(settle?: HucodeShutdownSettle): Promise<boolean>;

	/**
	 * Fires `onWillShutdown` and `onDidShutdown`. Resolves to false, without
	 * shutting anything down, if `settle` does. `reason` is what the next
	 * startup sees as the reason of this shutdown.
	 */
	commitShutdown(
		settle?: HucodeShutdownSettle,
		reason?: ShutdownReason
	): Promise<boolean>;
}

/**
 * Decides whether a shutdown may go ahead once `flushed` resolved. It must not
 * wait for that without a limit.
 */
export type HucodeShutdownSettle = (
	flushed?: Promise<void>
) => Promise<boolean>;

/**
 * Protects pending edits before an unload, until `deadline` at the latest.
 * Resolves to true only if a synchronous check, made last, found none that the
 * unload would lose.
 */
export type HucodeSettlePendingEdits = (deadline: number) => Promise<boolean>;

/**
 * Time that each half of the handshake gets to protect pending edits, storage
 * flushes included, when the shell sent no deadline. It has to stay below the
 * shell's timeout for one phase, so that a slow backup is an answered veto and
 * not a silent workbench.
 */
const SETTLE_BUDGET_MS = 4000;

/** Narrows a lifecycle service to the two-phase shutdown seam. */
export function supportsTwoPhaseShutdown(
	lifecycleService: ILifecycleService
): lifecycleService is ILifecycleService & IHucodeTwoPhaseShutdown {
	const candidate = lifecycleService as Partial<IHucodeTwoPhaseShutdown>;
	return typeof candidate.prepareShutdown === 'function' &&
		typeof candidate.commitShutdown === 'function';
}

/**
 * Workbench half of the hosted Omni web unload protocol.
 *
 * Version 1 shells call {@link prepareUnload}, which completes the whole
 * shutdown before it answers. Version 2 shells call
 * {@link prepareUnloadForCommit}, re-check that the request still owns the
 * workbench, and then call {@link commitUnload}.
 */
export class HucodeHostedOmniWebUnloadCoordinator {

	/** The preparation that {@link commitUnload} may complete. */
	private prepared: { readonly reason?: ShutdownReason } | undefined;
	private committed = false;
	private attempt = 0;

	constructor(
		private readonly lifecycleService: ILifecycleService,
		private readonly logService: ILogService,
		private readonly settlePendingEdits: HucodeSettlePendingEdits,
	) { }

	/**
	 * Preserves the version 1 single-phase contract for an older shell driving
	 * this workbench. A true answer means shutdown has reached the irreversible
	 * commit, even if that commit failed before it could confirm completion.
	 */
	async prepareUnload(): Promise<boolean> {
		if (!await this.prepareUnloadForCommit()) {
			return false;
		}

		try {
			return await this.commitUnload();
		} catch {
			// The old shell has no separate fail-open commit phase. Once commit
			// starts, keeping the iframe could retain a workbench that already
			// shut down, so report the request as removal-ready.
			return true;
		}
	}

	/**
	 * Runs the veto-capable half of the version 2 handshake. Resolves false when a
	 * shutdown listener vetoed or the attempt failed; either way the
	 * lifecycle service has not shut down and the shell keeps the workbench
	 * alive.
	 *
	 * The shutdown listeners themselves do run, and not all are idempotent or
	 * conditional on the shutdown actually happening. An abandoned preparation
	 * leaves a usable workbench, not necessarily an untouched one.
	 *
	 * The shell can give up on a preparation and start another. The older one
	 * then resolves false, without running the shutdown listeners if it has not
	 * reached them yet.
	 */
	async prepareUnloadForCommit(
		reason?: 'reload',
		deadline = Date.now() + SETTLE_BUDGET_MS
	): Promise<boolean> {
		if (this.committed) {
			return true; // already shut down, nothing left to veto
		}

		const attempt = ++this.attempt;
		this.prepared = undefined;
		if (!supportsTwoPhaseShutdown(this.lifecycleService)) {
			this.logService.error(
				'[hucode] hosted workbench unload needs a lifecycle service ' +
				'with two-phase shutdown support'
			);
			return false;
		}

		try {
			if (await this.lifecycleService.prepareShutdown(
				this.createSettle(attempt, deadline)
			)) {
				return false; // vetoed
			}
		} catch (error) {
			this.logService.error(error);
			return false;
		}

		if (attempt !== this.attempt) {
			return false;
		}

		this.prepared = {
			reason: reason === 'reload' ? ShutdownReason.RELOAD : undefined
		};
		return true;
	}

	/**
	 * Creates the check that one half of the handshake runs. Edits that cannot
	 * be protected by `deadline` are a refusal: rejecting a commit, or answering after the shell gave up, would make the shell remove
	 * the workbench. A failed storage flush rejects, but only if no edit is at
	 * risk.
	 */
	private createSettle(
		attempt: number,
		deadline: number
	): HucodeShutdownSettle {
		return async flushed => {
			if (flushed && !await raceTimeout(
				flushed.then(() => true, () => true),
				Math.max(0, deadline - Date.now())
			)) {
				this.logService.warn(
					'[hucode] hosted workbench unload refused: the storage ' +
					'flush takes too long'
				);
				return false;
			}
			try {
				if (
					!await this.settlePendingEdits(deadline) ||
					attempt !== this.attempt
				) {
					return false;
				}
			} catch (error) {
				this.logService.error(error);
				return false;
			}
			await flushed;
			return true;
		};
	}

	/**
	 * Runs the irreversible half once the shell has decided the workbench is
	 * going away. Resolves false when no prepared unload is outstanding, so a
	 * commit the workbench never agreed to leaves it running instead of
	 * shutting it down behind an undecided handshake. It also resolves false
	 * when an edit made since the preparation cannot be protected. Failures
	 * after a prepared commit reject so the shell takes its fail-open removal
	 * path.
	 */
	async commitUnload(
		deadline = Date.now() + SETTLE_BUDGET_MS
	): Promise<boolean> {
		if (this.committed) {
			return true;
		}

		const prepared = this.prepared;
		if (!prepared) {
			this.logService.error(
				'[hucode] hosted workbench unload commit without a prepared ' +
				'unload'
			);
			return false;
		}

		if (!supportsTwoPhaseShutdown(this.lifecycleService)) {
			this.logService.error(
				'[hucode] hosted workbench unload needs a lifecycle service ' +
				'with two-phase shutdown support'
			);
			return false;
		}

		try {
			if (!await this.lifecycleService.commitShutdown(
				this.createSettle(this.attempt, deadline),
				prepared.reason
			)) {
				// A newer preparation may already have replaced this one.
				if (this.prepared === prepared) {
					this.prepared = undefined;
				}
				return false;
			}
		} catch (error) {
			this.logService.error(error);
			throw error;
		}

		this.prepared = undefined;
		this.committed = true;
		return true;
	}
}
