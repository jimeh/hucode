/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../base/common/network.js';
import { extUriBiasedIgnorePathCase } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { isFolderBackupInfo } from '../../platform/backup/common/backup.js';
import { IBackupMainService } from
	'../../platform/backup/electron-main/backup.js';

/** Returns the given local folders that have backed-up unsaved edits. */
export async function getHucodeFoldersWithBackups(
	backupMainService: Pick<IBackupMainService, 'getDirtyWorkspaces'>,
	folderPaths: readonly string[]
): Promise<readonly string[]> {
	const dirtyFolders = new Set<string>();
	for (const backup of await backupMainService.getDirtyWorkspaces()) {
		if (isFolderBackupInfo(backup) &&
			backup.folderUri.scheme === Schemas.file) {
			dirtyFolders.add(
				extUriBiasedIgnorePathCase.getComparisonKey(backup.folderUri)
			);
		}
	}
	return folderPaths.filter(folderPath => dirtyFolders.has(
		extUriBiasedIgnorePathCase.getComparisonKey(URI.file(folderPath))
	));
}
