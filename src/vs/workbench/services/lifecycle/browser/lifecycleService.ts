/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ShutdownReason, ILifecycleService, StartupKind } from '../common/lifecycle.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { AbstractLifecycleService } from '../common/lifecycleService.js';
import { localize } from '../../../../nls.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IDisposable } from '../../../../base/common/lifecycle.js';
import { addDisposableListener, EventType } from '../../../../base/browser/dom.js';
import { IStorageService, WillSaveStateReason } from '../../../../platform/storage/common/storage.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { mainWindow } from '../../../../base/browser/window.js';

export class BrowserLifecycleService extends AbstractLifecycleService {

	private beforeUnloadListener: IDisposable | undefined = undefined;
	private unloadListener: IDisposable | undefined = undefined;

	private ignoreBeforeUnload = false;

	private didUnload = false;

	constructor(
		@ILogService logService: ILogService,
		@IStorageService storageService: IStorageService
	) {
		super(logService, storageService);

		this.registerListeners();
	}

	private registerListeners(): void {

		// Listen to `beforeUnload` to support to veto
		this.beforeUnloadListener = addDisposableListener(mainWindow, EventType.BEFORE_UNLOAD, (e: BeforeUnloadEvent) => this.onBeforeUnload(e));

		// Listen to `pagehide` to support orderly shutdown
		// We explicitly do not listen to `unload` event
		// which would disable certain browser caching.
		// We currently do not handle the `persisted` property
		// (https://github.com/microsoft/vscode/issues/136216)
		this.unloadListener = addDisposableListener(mainWindow, EventType.PAGE_HIDE, () => this.onUnload());
	}

	private onBeforeUnload(event: BeforeUnloadEvent): void {

		// Before unload ignored (once)
		if (this.ignoreBeforeUnload) {
			this.logService.info('[lifecycle] onBeforeUnload triggered but ignored once');

			this.ignoreBeforeUnload = false;
		}

		// Before unload with veto support
		else {
			this.logService.info('[lifecycle] onBeforeUnload triggered and handled with veto support');

			this.doShutdown(() => this.vetoBeforeUnload(event));
		}
	}

	private vetoBeforeUnload(event: BeforeUnloadEvent): void {
		event.preventDefault();
		event.returnValue = localize('lifecycleVeto', "Changes that you made may not be saved. Please check press 'Cancel' and try again.");
	}

	withExpectedShutdown(reason: ShutdownReason): Promise<void>;
	withExpectedShutdown(reason: { disableShutdownHandling: true }, callback: Function): void;
	withExpectedShutdown(reason: ShutdownReason | { disableShutdownHandling: true }, callback?: Function): Promise<void> | void {

		// Standard shutdown
		if (typeof reason === 'number') {
			this.shutdownReason = reason;

			// Ensure UI state is persisted
			return this.storageService.flush(WillSaveStateReason.SHUTDOWN);
		}

		// Before unload handling ignored for duration of callback
		else {
			this.ignoreBeforeUnload = true;
			try {
				callback?.();
			} finally {
				this.ignoreBeforeUnload = false;
			}
		}
	}

	async shutdown(): Promise<void> {
		this.logService.info('[lifecycle] shutdown triggered');

		// An explicit shutdown renders our unload
		// event handlers disabled, so dispose them.
		this.beforeUnloadListener?.dispose();
		this.unloadListener?.dispose();

		// Ensure UI state is persisted
		await this.storageService.flush(WillSaveStateReason.SHUTDOWN);

		// Handle shutdown without veto support
		this.doShutdown();
	}

	/**
	 * Hucode: runs the veto-capable half of a shutdown on its own and reports
	 * the collected veto. No lifecycle-service state changes, so an attempt
	 * that is vetoed or abandoned leaves the workbench usable and this service
	 * able to shut down later. `onBeforeShutdown` fires exactly once per call;
	 * a caller that decides to go ahead continues with {@link commitShutdown},
	 * which never fires it again.
	 *
	 * Its listeners do run, however, and not all of them are idempotent or
	 * conditional on the shutdown actually happening — the same is true of the
	 * `beforeunload` path this shares, but an abandoned preparation is not a
	 * no-op for the workbench as a whole.
	 *
	 * Hosted Omni workbenches are unloaded by a shell that only knows whether
	 * the workbench is really going away after it has seen the veto answer, so
	 * the two halves of {@link doShutdown} have to be callable separately.
	 *
	 * `settle` gets the chance to protect pending edits before the veto is
	 * collected. It also waits for the storage flush, so that a caller with a
	 * deadline can give up on both. If it resolves to `false`, that is a veto in
	 * itself and `onBeforeShutdown` does not fire.
	 */
	async prepareShutdown(settle?: (flushed: Promise<void>) => Promise<boolean>): Promise<boolean> {
		this.logService.info('[lifecycle] prepareShutdown triggered');

		// Ensure UI state is persisted
		const flushed = this.storageService.flush(WillSaveStateReason.SHUTDOWN);

		if (settle) {
			if (!await settle(flushed)) {
				return true;
			}
		} else {
			await flushed;
		}

		return this.fireBeforeShutdown(true);
	}

	/**
	 * Hucode: completes an unload that {@link prepareShutdown} reported no
	 * veto for. This is the irreversible half: it fires `onWillShutdown` and
	 * then `onDidShutdown` and cannot be undone.
	 *
	 * The workbench stays editable until then, so `settle` runs again, before
	 * the flush and once it finished. If it resolves to `false`, nothing is shut
	 * down and this resolves to `false`. `reason` is what the next startup sees as the reason
	 * of this shutdown.
	 */
	async commitShutdown(settle?: (flushed?: Promise<void>) => Promise<boolean>, reason?: ShutdownReason): Promise<boolean> {
		this.logService.info('[lifecycle] commitShutdown triggered');

		if (settle && !await settle()) {
			return false;
		}

		const previousReason = this.shutdownReason;
		this.shutdownReason = reason ?? previousReason;

		// Ensure UI state is persisted
		const flushed = this.storageService.flush(WillSaveStateReason.SHUTDOWN);

		if (settle) {
			if (!await settle(flushed)) {
				this.shutdownReason = previousReason;
				return false;
			}
		} else {
			await flushed;
		}

		// A committed shutdown renders our unload
		// event handlers disabled, so dispose them.
		this.beforeUnloadListener?.dispose();
		this.unloadListener?.dispose();

		this.onUnload();
		return true;
	}

	private doShutdown(vetoShutdown?: () => void): void {
		const veto = this.fireBeforeShutdown(typeof vetoShutdown === 'function');

		// Veto: handle if provided
		if (veto && typeof vetoShutdown === 'function') {
			return vetoShutdown();
		}

		// No veto, continue to shutdown
		return this.onUnload();
	}

	/**
	 * Hucode: split out of {@link doShutdown} so the veto-capable half can run
	 * without the `onUnload` commit that used to follow it unconditionally.
	 * `collectVeto` keeps the "veto handling disabled" behaviour callers of
	 * {@link shutdown} rely on: their vetoes are computed and dropped.
	 */
	private fireBeforeShutdown(collectVeto: boolean): boolean {
		const logService = this.logService;

		// Optimistically trigger a UI state flush
		// without waiting for it. The browser does
		// not guarantee that this is being executed
		// but if a dialog opens, we have a chance
		// to succeed.
		this.storageService.flush(WillSaveStateReason.SHUTDOWN);

		let veto = false;

		function handleVeto(vetoResult: boolean | Promise<boolean>, id: string) {
			if (!collectVeto) {
				return; // veto handling disabled
			}

			if (vetoResult instanceof Promise) {
				logService.error(`[lifecycle] Long running operations before shutdown are unsupported in the web (id: ${id})`);

				veto = true; // implicitly vetos since we cannot handle promises in web
			}

			if (vetoResult === true) {
				logService.info(`[lifecycle]: Unload was prevented (id: ${id})`);

				veto = true;
			}
		}

		// Before Shutdown
		this._onBeforeShutdown.fire({
			reason: ShutdownReason.QUIT,
			veto(value, id) {
				handleVeto(value, id);
			},
			finalVeto(valueFn, id) {
				handleVeto(valueFn(), id); // in browser, trigger instantly because we do not support async anyway
			}
		});

		return veto;
	}

	private onUnload(): void {
		if (this.didUnload) {
			return; // only once
		}

		this.didUnload = true;
		this._willShutdown = true;

		// Register a late `pageshow` listener specifically on unload
		this._register(addDisposableListener(mainWindow, EventType.PAGE_SHOW, (e: PageTransitionEvent) => this.onLoadAfterUnload(e)));

		// First indicate will-shutdown
		const logService = this.logService;
		this._onWillShutdown.fire({
			reason: ShutdownReason.QUIT,
			joiners: () => [], 				// Unsupported in web
			token: CancellationToken.None, 	// Unsupported in web
			join(promise, joiner) {
				if (typeof promise === 'function') {
					promise();
				}
				logService.error(`[lifecycle] Long running operations during shutdown are unsupported in the web (id: ${joiner.id})`);
			},
			force: () => { /* No-Op in web */ },
		});

		// Finally end with did-shutdown
		this._onDidShutdown.fire();
	}

	private onLoadAfterUnload(event: PageTransitionEvent): void {

		// We only really care about page-show events
		// where the browser indicates to us that the
		// page was restored from cache and not freshly
		// loaded.
		const wasRestoredFromCache = event.persisted;
		if (!wasRestoredFromCache) {
			return;
		}

		// At this point, we know that the page was restored from
		// cache even though it was unloaded before,
		// so in order to get back to a functional workbench, we
		// currently can only reload the window
		// Docs: https://web.dev/bfcache/#optimize-your-pages-for-bfcache
		// Refs: https://github.com/microsoft/vscode/issues/136035
		this.withExpectedShutdown({ disableShutdownHandling: true }, () => mainWindow.location.reload());
	}

	protected override doResolveStartupKind(): StartupKind | undefined {
		let startupKind = super.doResolveStartupKind();
		if (typeof startupKind !== 'number') {
			const timing = performance.getEntriesByType('navigation').at(0) as PerformanceNavigationTiming | undefined;
			if (timing?.type === 'reload') {
				// MDN: https://developer.mozilla.org/en-US/docs/Web/API/PerformanceNavigationTiming/type#value
				startupKind = StartupKind.ReloadedWindow;
			}
		}

		return startupKind;
	}
}

registerSingleton(ILifecycleService, BrowserLifecycleService, InstantiationType.Eager);
