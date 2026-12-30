/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { errorHandler } from '../../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../../base/test/common/utils.js';
import {
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
	withHucodeHostedShellCachedAvailability,
} from '../../../../../platform/window/common/hucodeHostedShellService.js';
import { tryReloadThroughHucodeHostedShell } from
	'../../browser/hucodeHostedReload.js';

suite('HucodeHostedReload', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	/** A shell whose connection is up or down and that answers a reload. */
	function createShell(
		connected: boolean,
		reloadSelf: IHucodeHostedShellService['reloadSelf']
	): IHucodeHostedShellService {
		return withHucodeHostedShellCachedAvailability(
			{ reloadSelf } as Partial<IHucodeHostedShellService> as
			IHucodeHostedShellService,
			() => connected
		);
	}

	test('leaves the reload to the shell only while the shell takes it',
		async () => {
			const handled: Record<string, boolean> = {};
			for (const outcome of Object.values(
				HucodeHostedShellOperationOutcome
			)) {
				handled[outcome] = await tryReloadThroughHucodeHostedShell(
					{ isHostedOmniWorkspace: true },
					createShell(true, async () => outcome)
				);
			}

			assert.deepStrictEqual(handled, {
				accepted: true,
				stale: true,
				superseded: true,
				rejected: false,
				unavailable: false,
				unsupported: false,
			});
		});

	test('reloads the page after a failed call', async () => {
		const originalErrorHandler = errorHandler.getUnexpectedErrorHandler();
		const failure = new Error('connection lost');
		const errors: unknown[] = [];
		errorHandler.setUnexpectedErrorHandler(error => errors.push(error));
		try {
			const handled = await tryReloadThroughHucodeHostedShell(
				{ isHostedOmniWorkspace: true },
				createShell(true, async () => { throw failure; })
			);

			assert.deepStrictEqual(
				{ handled, errors },
				{ handled: false, errors: [failure] }
			);
		} finally {
			errorHandler.setUnexpectedErrorHandler(originalErrorHandler);
		}
	});

	test('does not ask a shell that is missing or not connected', async () => {
		const results = [];
		for (const [isHostedOmniWorkspace, connected] of [
			[true, false],
			[false, true],
		]) {
			let reloadCalls = 0;
			const handled = await tryReloadThroughHucodeHostedShell(
				{ isHostedOmniWorkspace },
				createShell(connected, async () => {
					reloadCalls++;
					return HucodeHostedShellOperationOutcome.Accepted;
				})
			);
			results.push({ handled, reloadCalls });
		}

		assert.deepStrictEqual(results, [
			{ handled: false, reloadCalls: 0 },
			{ handled: false, reloadCalls: 0 },
		]);
	});
});
