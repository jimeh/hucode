/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasDriveLetter, toSlashes } from '../../../base/common/extpath.js';
import { Schemas } from '../../../base/common/network.js';
import { isWeb, isWindows } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';

/**
 * Returns whether the path of a folder is one of Windows, which has a drive
 * letter or a UNC host. A Windows server reports the same folder with `\\` or
 * with `/`, as Git does.
 */
export function isWindowsFolderPath(path: string): boolean {
	return hasDriveLetter(path, true) || /^(?:\\\\|\/\/)/.test(path);
}

/**
 * Returns the path that the URI of a server folder has: `/c:/repo` for both
 * `c:\repo` and `c:/repo`. `URI.file()` follows the browser's system instead, and
 * `URI.parse()` takes the drive letter for a scheme.
 */
export function toServerFolderUriPath(path: string): string {
	if (!isWindowsFolderPath(path)) {
		return path;
	}
	const uriPath = toSlashes(path);
	return uriPath.startsWith('/') ? uriPath : `/${uriPath}`;
}

/**
 * Returns the path of a project, worktree or workbench folder on the system
 * that holds it.
 *
 * `URI.fsPath` follows the system the code runs on. On the web that is the
 * browser's system, but these folders belong to the server: a browser on
 * Windows would turn `/home/me/repo` into `\home\me\repo`, which neither
 * matches the paths the server reports nor exists there.
 */
export function getProjectFolderPath(
	uri: URI,
	isWindowsBrowser = isWeb && isWindows
): string {
	if (!isWindowsBrowser) {
		return uri.fsPath;
	}
	const isWindowsServerFolder = hasDriveLetter(uri.path.slice(1), true) ||
		(uri.scheme === Schemas.file && !!uri.authority);
	return isWindowsServerFolder ? uri.fsPath : uri.path;
}
