/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../../base/common/network.js';
import { URI } from '../../../base/common/uri.js';
import {
	getHucodeOmniWorkbenchRoute,
	isHucodeHostedOmniWebConfiguration,
	isHucodeOmniWebConfiguration,
} from '../../../platform/environment/common/hucodeWebConfiguration.js';
import type { IWorkbenchConstructionOptions } from
	'../../../workbench/browser/web.api.js';

/**
 * Returns the path of the page that opens a workspace.
 *
 * The Omni shell and the workbenches it hosts are served from routes that only
 * work as the shell and as its iframes, so a new window opened from either one
 * loads the regular workbench route instead of the route of the current page.
 */
export function getHucodeWebWorkspacePathname(
	config: IWorkbenchConstructionOptions,
	currentPathname: string,
	reuse: boolean | undefined
): string {
	const isOmniPage = isHucodeOmniWebConfiguration(config) ||
		isHucodeHostedOmniWebConfiguration(config);
	return !reuse && isOmniPage
		? getHucodeOmniWorkbenchRoute(config)
		: currentPathname;
}

/**
 * Returns the URI of a folder to open, as a folder on the connected server when
 * the Omni shell opens it from a server path.
 *
 * The Projects sidebar stores server paths, so the shell uses `file` for server
 * folders. For workspace files, and on every other page, `file` means the
 * browser's own file system.
 */
export function getHucodeWebFolderUri(
	config: IWorkbenchConstructionOptions,
	folderUri: URI
): URI {
	return config.remoteAuthority &&
		folderUri.scheme === Schemas.file &&
		isHucodeOmniWebConfiguration(config)
		? folderUri.with({ scheme: Schemas.vscodeRemote, authority: config.remoteAuthority })
		: folderUri;
}
