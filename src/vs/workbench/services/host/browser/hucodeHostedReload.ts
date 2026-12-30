/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { onUnexpectedError } from '../../../../base/common/errors.js';
import {
	hasHucodeHostedShellConnection,
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
} from '../../../../platform/window/common/hucodeHostedShellService.js';

/**
 * Lets the Omni shell reload this workbench, because the shell backs up unsaved
 * edits first and asks when it cannot. A reload of the page itself only has the
 * browser's prompt.
 *
 * Resolves to `false` if the caller has to reload the page. A stale or
 * superseded request returns `true`: this document is already being replaced or
 * removed, and a shell that is about to replace it can still find an edit that
 * it must not lose.
 */
export async function tryReloadThroughHucodeHostedShell(
	environmentService: { readonly isHostedOmniWorkspace?: boolean },
	hostedShellService: IHucodeHostedShellService
): Promise<boolean> {
	if (
		!environmentService.isHostedOmniWorkspace ||
		!hasHucodeHostedShellConnection(hostedShellService)
	) {
		return false;
	}

	try {
		switch (await hostedShellService.reloadSelf()) {
			case HucodeHostedShellOperationOutcome.Accepted:
			case HucodeHostedShellOperationOutcome.Stale:
			case HucodeHostedShellOperationOutcome.Superseded:
				return true;
			default:
				return false;
		}
	} catch (error) {
		onUnexpectedError(error);
		return false;
	}
}
