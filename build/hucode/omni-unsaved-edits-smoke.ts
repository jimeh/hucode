/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Page } from '@playwright/test';
import { promises as fs } from 'fs';
import path from 'path';
import {
	openHostedWorkbenchSmokeFile,
	replaceHostedWorkbenchSmokeEditorContents,
	waitForHostedWorkbenchSmokeEditorContents,
} from './omni-hosted-command-smoke.ts';

/** File each fixture folder holds for edits that are never saved. */
export const unsavedEditsSmokeFileName = 'unsaved-edits-smoke.txt';

/** Contents of that file on disk for the whole scenario. */
export const unsavedEditsSmokeSavedText = 'saved-on-disk';

/**
 * Suffix of a backup that is still being written. Restore ignores such files.
 * Mirrors `WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX` in
 * `src/vs/platform/backup/common/backup.ts`.
 */
const backupTempFileSuffix = '.vsctmp';

/** Types an edit into a hosted workbench and leaves it unsaved. */
export async function makeHostedWorkbenchSmokeEdit(
	page: Page,
	contents: string,
	timeoutMs: number
): Promise<void> {
	const editor = await openHostedWorkbenchSmokeFile(
		page,
		page,
		unsavedEditsSmokeFileName,
		timeoutMs
	);
	await replaceHostedWorkbenchSmokeEditorContents(
		page,
		editor,
		contents,
		timeoutMs
	);
}

/** Asserts that a workbench shows an unsaved edit and the file lacks it. */
export async function assertHostedWorkbenchSmokeEdit(
	page: Page,
	folderPath: string,
	contents: string,
	timeoutMs: number
): Promise<void> {
	const editor = await openHostedWorkbenchSmokeFile(
		page,
		page,
		unsavedEditsSmokeFileName,
		timeoutMs
	);
	await waitForHostedWorkbenchSmokeEditorContents(
		editor,
		contents,
		timeoutMs
	);
	const saved = await fs.readFile(
		path.join(folderPath, unsavedEditsSmokeFileName),
		'utf8'
	);
	if (saved !== unsavedEditsSmokeSavedText) {
		throw new Error(
			`Expected ${folderPath} to keep its saved text, observed ` +
				JSON.stringify(saved)
		);
	}
}

/** Discards the edit, so that closing its workbench has nothing to ask. */
export async function revertHostedWorkbenchSmokeEdit(
	page: Page,
	timeoutMs: number
): Promise<void> {
	const editor = await openHostedWorkbenchSmokeFile(
		page,
		page,
		unsavedEditsSmokeFileName,
		timeoutMs
	);
	await replaceHostedWorkbenchSmokeEditorContents(
		page,
		editor,
		unsavedEditsSmokeSavedText,
		timeoutMs
	);
	await page.keyboard.press('Control+S');
	await page.locator('.tab.dirty').first().waitFor({
		state: 'hidden',
		timeout: timeoutMs,
	});
}

/** Waits until a workbench has a finished backup of its edit to restore. */
export async function waitForHostedWorkbenchSmokeBackup(
	userDataDir: string,
	contents: string,
	timeoutMs: number
): Promise<void> {
	const backupsPath = path.join(userDataDir, 'Backups');
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await containsBackup(backupsPath, contents)) {
			return;
		}
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	throw new Error(
		`Timed out waiting for a backup of ${JSON.stringify(contents)}`
	);
}

async function containsBackup(
	directory: string,
	contents: string
): Promise<boolean> {
	try {
		for (const entry of await fs.readdir(directory, {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile() || entry.name.endsWith(backupTempFileSuffix)) {
				continue;
			}
			if ((await fs.readFile(
				path.join(entry.parentPath, entry.name),
				'utf8'
			)).includes(contents)) {
				return true;
			}
		}
	} catch {
		// A backup can be replaced while the folder is read.
	}
	return false;
}

/** Asserts that a workbench, shown or hidden, still marks its edit unsaved. */
export async function assertHostedWorkbenchSmokeEditIsUnsaved(
	page: Page,
	timeoutMs: number
): Promise<void> {
	await page.locator('.tab.dirty').filter({
		hasText: unsavedEditsSmokeFileName,
	}).first().waitFor({ state: 'attached', timeout: timeoutMs });
}

/** Waits for the unsaved changes prompt in a workbench and answers it. */
export async function answerHostedWorkbenchSmokePrompt(
	page: Page,
	answer: 'Cancel' | 'Don\'t Save',
	timeoutMs: number
): Promise<void> {
	const dialog = page.locator('.monaco-dialog-box').filter({
		hasText: unsavedEditsSmokeFileName,
	});
	await dialog.waitFor({ state: 'visible', timeout: timeoutMs });
	await dialog.locator('.dialog-buttons .monaco-button').filter({
		hasText: new RegExp(`^${answer}$`),
	}).click({ timeout: timeoutMs });
	await dialog.waitFor({ state: 'hidden', timeout: timeoutMs });
}
