/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { coalesce } from '../../base/common/arrays.js';
import { Limiter, Promises } from '../../base/common/async.js';
import { Schemas } from '../../base/common/network.js';
import { joinPath } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX } from
	'../../platform/backup/common/backup.js';
import {
	FileOperationResult,
	IFileService,
	IFileStat,
	toFileOperationResult,
} from '../../platform/files/common/files.js';
import { getSingleFolderWorkspaceIdentifier } from
	'../../platform/workspaces/common/workspaceIdentifier.js';

const MAX_PARALLEL_LOOKUPS = 5;

/**
 * Returns the given folders that have backed-up unsaved edits.
 *
 * `BrowserWorkingCopyBackupService` stores a backup as
 * `Backups/<workspace id>/<scheme>/<file>` and leaves empty folders behind when
 * it discards one.
 */
export async function getWebFoldersWithBackups(
	fileService: Pick<IFileService, 'resolve'>,
	userRoamingDataHome: URI,
	folderPaths: readonly string[],
	remoteAuthority: string | undefined
): Promise<readonly string[]> {
	const readFolder = async (
		resource: URI
	): Promise<readonly IFileStat[]> => {
		try {
			return (await fileService.resolve(resource)).children ?? [];
		} catch (error) {
			if (toFileOperationResult(error) ===
				FileOperationResult.FILE_NOT_FOUND) {
				return [];
			}
			throw error;
		}
	};

	const backupsHome = joinPath(userRoamingDataHome, 'Backups');
	const listed = new Set(
		(await readFolder(backupsHome)).map(entry => entry.name)
	);
	const limiter = new Limiter<string | undefined>(MAX_PARALLEL_LOOKUPS);
	try {
		// After a failure, wait for the other reads too. Otherwise they would
		// overlap with those of the next lookup.
		return coalesce(await Promises.settled(folderPaths.map(async folderPath => {
			const { id } = getSingleFolderWorkspaceIdentifier(
				toFolderUri(folderPath, remoteAuthority)
			);
			return listed.has(id)
				? limiter.queue(async () => {
					for (const scheme of
						await readFolder(joinPath(backupsHome, id))) {
						if (scheme.isDirectory &&
							(await readFolder(scheme.resource)).some(isBackup)) {
							return folderPath;
						}
					}
					return undefined;
				})
				: undefined;
		})));
	} finally {
		limiter.dispose();
	}
}

/**
 * Builds the URI that `WorkspaceProvider.create()` in `workbench.ts` makes of a
 * `?folder=` path. The workspace id is a hash of it, so both have to match.
 */
function toFolderUri(
	folderPath: string,
	remoteAuthority: string | undefined
): URI {
	return remoteAuthority && folderPath.startsWith('/')
		? URI.from({
			scheme: Schemas.vscodeRemote,
			authority: remoteAuthority,
			path: folderPath,
		})
		: URI.parse(folderPath);
}

function isBackup(entry: IFileStat): boolean {
	return entry.isFile &&
		!entry.name.endsWith(WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX);
}
