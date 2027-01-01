/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Limiter } from '../../base/common/async.js';
import { Schemas } from '../../base/common/network.js';
import { joinPath } from '../../base/common/resources.js';
import { URI } from '../../base/common/uri.js';
import { WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX } from
	'../../platform/backup/common/backup.js';
import {
	FileOperationResult,
	FileType,
	IFileService,
	toFileOperationResult,
} from '../../platform/files/common/files.js';
import { toServerFolderUriPath } from
	'../../platform/projectManager/common/projectFolderPath.js';
import { getSingleFolderWorkspaceIdentifier } from
	'../../platform/workspaces/common/workspaceIdentifier.js';

const MAX_PARALLEL_LOOKUPS = 5;

/** Which folders have backed-up unsaved edits. */
export interface IWebFolderBackups {
	readonly found: ReadonlySet<string>;
	/** Folders whose backups could not be read, with the reason. */
	readonly unreadable: ReadonlyMap<string, unknown>;
}

/**
 * Looks up which of the given folders have backed-up unsaved edits. Rejects
 * when the list of all backups cannot be read.
 *
 * `BrowserWorkingCopyBackupService` stores a backup as
 * `Backups/<workspace id>/<scheme>/<file>` and leaves empty folders behind when
 * it discards one.
 */
export async function getWebFoldersWithBackups(
	fileService: Pick<IFileService, 'getProvider'>,
	userRoamingDataHome: URI,
	folderPaths: readonly string[],
	remoteAuthority: string | undefined
): Promise<IWebFolderBackups> {
	const provider = fileService.getProvider(userRoamingDataHome.scheme);
	if (!provider) {
		throw new Error(`No file system for ${userRoamingDataHome}`);
	}
	// `IFileService.resolve()` returns a folder that it cannot read as empty,
	// which would hide the unsaved edits in it.
	const readFolder = async (
		resource: URI
	): Promise<readonly [string, FileType][]> => {
		try {
			return await provider.readdir(resource);
		} catch (error) {
			if (toFileOperationResult(error) ===
				FileOperationResult.FILE_NOT_FOUND) {
				return [];
			}
			throw error;
		}
	};

	const backupsHome = joinPath(userRoamingDataHome, 'Backups');
	const listed = new Set((await readFolder(backupsHome))
		.filter(([, type]) => type & FileType.Directory)
		.map(([name]) => name));
	const found = new Set<string>();
	const unreadable = new Map<string, unknown>();
	const limiter = new Limiter<void>(MAX_PARALLEL_LOOKUPS);
	try {
		await Promise.all(folderPaths.map(async folderPath => {
			try {
				const { id } = getSingleFolderWorkspaceIdentifier(
					toFolderUri(folderPath, remoteAuthority)
				);
				if (!listed.has(id)) {
					return;
				}
				await limiter.queue(async () => {
					const backupHome = joinPath(backupsHome, id);
					for (const [scheme, type] of await readFolder(backupHome)) {
						if (type & FileType.Directory &&
							(await readFolder(joinPath(backupHome, scheme)))
								.some(isBackup)) {
							found.add(folderPath);
							return;
						}
					}
				});
			} catch (error) {
				unreadable.set(folderPath, error);
			}
		}));
	} finally {
		limiter.dispose();
	}
	return { found, unreadable };
}

/**
 * Builds the URI that `WorkspaceProvider.create()` in `workbench.ts` makes of a
 * `?folder=` path. The workspace id is a hash of it, so both have to match.
 */
function toFolderUri(
	folderPath: string,
	remoteAuthority: string | undefined
): URI {
	const path = toServerFolderUriPath(folderPath);
	return remoteAuthority && path.startsWith('/')
		? URI.from({
			scheme: Schemas.vscodeRemote,
			authority: remoteAuthority,
			path,
		})
		: URI.parse(path);
}

function isBackup([name, type]: [string, FileType]): boolean {
	return (type & FileType.File) !== 0 &&
		!name.endsWith(WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX);
}
