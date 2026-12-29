/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { promises as fs } from 'fs';
import { dirname, join } from '../../base/common/path.js';
import { generateUuid } from '../../base/common/uuid.js';

/** The entries of the WebUser directory that hold user data. */
const USER_DATA_ENTRIES = ['User', 'State', 'profiles.json'] as const;
const BACKUPS_FOLDER = 'backups';

/** Awaited before each move, with a label that names it. */
export type SetupStepHook = (step: string) => Promise<void>;

/** Returns whether a WebUser directory holds any user data. */
export async function holdsUserData(webUserHome: string): Promise<boolean> {
	for (const entry of USER_DATA_ENTRIES) {
		if (await inspectEntry(join(webUserHome, entry)) === 'data') {
			return true;
		}
	}
	return false;
}

/**
 * Returns whether a stage holds every entry in the form that an upload gives
 * it. Only a complete stage may be installed, see {@link restorePreviousData}.
 */
export async function isStageComplete(stage: string): Promise<boolean> {
	for (const entry of USER_DATA_ENTRIES) {
		try {
			const stat = await fs.lstat(join(stage, entry));
			if (!(entry === 'profiles.json' ? stat.isFile() : stat.isDirectory())) {
				return false;
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return false;
			}
			throw error;
		}
	}
	return true;
}

/** Creates a new, empty backup folder named after the given time and returns its name. */
export async function reserveBackupFolder(webUserHome: string, now: number): Promise<string> {
	const backupsHome = join(webUserHome, BACKUPS_FOLDER);
	await fs.mkdir(backupsHome, { recursive: true, mode: 0o700 });
	const time = new Date(now).toISOString().replace(/[:.]/g, '-');
	for (let attempt = 1; ; attempt++) {
		const name = attempt === 1 ? time : `${time}-${attempt}`;
		try {
			await fs.mkdir(join(backupsHome, name), { mode: 0o700 });
			return name;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error;
			}
		}
	}
}

/** Returns the path that a WebUser entry has inside a backup folder. */
export function backupPath(webUserHome: string, backup: string, relativePath = ''): string {
	return join(webUserHome, BACKUPS_FOLDER, backup, relativePath);
}

/** Moves one path of the WebUser directory to the same relative path in a backup folder. */
export async function moveToBackup(webUserHome: string, backup: string, relativePath: string): Promise<void> {
	const target = backupPath(webUserHome, backup, relativePath);
	await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
	await moveEntry(join(webUserHome, relativePath), target);
}

/** Copies a link of the WebUser directory, not what it points to, to the same relative path in a backup folder. */
export async function copyLinkToBackup(webUserHome: string, backup: string, relativePath: string): Promise<void> {
	const target = backupPath(webUserHome, backup, relativePath);
	await fs.mkdir(dirname(target), { recursive: true, mode: 0o700 });
	await fs.symlink(await fs.readlink(join(webUserHome, relativePath)), target);
}

/** Moves a whole stage to a new backup folder, in one step, and returns the name of the folder. */
export async function moveStageToBackup(webUserHome: string, stage: string, now: number): Promise<string> {
	const backup = await reserveBackupFolder(webUserHome, now);
	const target = backupPath(webUserHome, backup);
	await fs.rmdir(target); // Not every platform can rename a folder over an empty one.
	await moveEntry(stage, target);
	return backup;
}

/**
 * Writes a file in one step, so that a failure leaves the previous one in
 * place. The temporary file is always a new one: a fixed name could belong to
 * a link that the user placed, and writing would then change its target.
 */
export async function replaceFile(
	path: string,
	contents: string,
	/** Awaited once the new contents are on disk, before they replace the file. */
	beforeReplace?: () => Promise<void>,
): Promise<void> {
	const temporaryPath = `${path}.${generateUuid()}.tmp`;
	try {
		await fs.writeFile(temporaryPath, contents, { mode: 0o600, flag: 'wx' });
		await beforeReplace?.();
		await fs.rename(temporaryPath, path);
	} catch (error) {
		await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
		throw error;
	}
}

/**
 * Moves each staged entry into place, after moving the live entry it replaces
 * to a backup folder. An entry whose staged copy is gone is already in place,
 * so running this again finishes an interrupted run.
 */
export async function installStagedData(
	webUserHome: string,
	stage: string,
	getBackupFolder: (entry: string) => Promise<string>,
	beforeStep: SetupStepHook,
): Promise<void> {
	for (const entry of USER_DATA_ENTRIES) {
		const staged = join(stage, entry);
		const live = join(webUserHome, entry);
		if (await inspectEntry(staged) === 'absent') {
			continue;
		}
		const current = await inspectEntry(live);
		if (current === 'empty') {
			await fs.rmdir(live);
		} else if (current === 'data') {
			const backup = await getBackupFolder(entry);
			await beforeStep(`back up ${entry}`);
			await moveToBackup(webUserHome, backup, entry);
		}
		await beforeStep(`install ${entry}`);
		await moveEntry(staged, live);
	}
}

/**
 * Reverses {@link installStagedData}. Stops at the first failure, which leaves
 * a layout that either direction can continue from.
 *
 * An entry whose staged copy is gone counts as installed, so its live entry
 * moves to the stage. That is only right because the stage was complete when
 * the replacement was recorded, see {@link isStageComplete}. Otherwise the live
 * entry could be the previous data.
 */
export async function restorePreviousData(
	webUserHome: string,
	stage: string,
	backup: string | undefined,
	beforeStep: SetupStepHook,
): Promise<void> {
	for (const entry of USER_DATA_ENTRIES) {
		const staged = join(stage, entry);
		const live = join(webUserHome, entry);
		if (await inspectEntry(staged) === 'absent') {
			await beforeStep(`uninstall ${entry}`);
			await moveEntry(live, staged);
		}
		if (backup && await isInBackup(webUserHome, backup, entry)) {
			await beforeStep(`restore ${entry}`);
			await moveEntry(backupPath(webUserHome, backup, entry), live);
		}
	}
}

/** Returns whether a backup folder already holds an entry. */
export async function isInBackup(webUserHome: string, backup: string, entry: string): Promise<boolean> {
	return await inspectEntry(backupPath(webUserHome, backup, entry)) !== 'absent';
}

/**
 * Classifies a path without following links. Only a missing path is absent and
 * only a real directory without children is empty. Everything else is data,
 * including a dangling link and a directory that cannot be listed.
 */
export async function inspectEntry(path: string): Promise<'absent' | 'empty' | 'data'> {
	let isDirectory: boolean;
	try {
		isDirectory = (await fs.lstat(path)).isDirectory();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return 'absent';
		}
		throw error;
	}
	if (!isDirectory) {
		return 'data';
	}
	try {
		return (await fs.readdir(path)).length === 0 ? 'empty' : 'data';
	} catch {
		return 'data';
	}
}

/** Renames an entry and refuses to replace an existing target, which a plain rename can overwrite. */
async function moveEntry(source: string, target: string): Promise<void> {
	if (await inspectEntry(target) !== 'absent') {
		throw Object.assign(new Error(`Refusing to overwrite ${target}.`), { code: 'EEXIST' });
	}
	await fs.rename(source, target);
}
