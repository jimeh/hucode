/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceTimeout } from '../../base/common/async.js';
import { BrowserWorkingCopyBackupTracker } from
	'../../workbench/services/workingCopy/browser/workingCopyBackupTracker.js';
import { TextFileEditorModelState } from
	'../../workbench/services/textfile/common/textfiles.js';

/** The part of the backup tracker that protects edits before an unload. */
export type HucodePendingEditsTracker = Pick<
	BrowserWorkingCopyBackupTracker,
	'hasUnprotectedChanges' | 'hasPendingDiscards' | 'backUpPendingChanges'
>;

/** The part of a text file model that tells whether it is being saved. */
export interface IHucodePendingSaveModel {
	hasState(state: TextFileEditorModelState): boolean;
	joinState(state: TextFileEditorModelState.PENDING_SAVE): Promise<void>;
}

/**
 * Finishes running saves and backs up every other unsaved edit. Resolves to
 * true only if a synchronous check, made last, finds no edit that an unload
 * would lose and no outdated backup that it would leave behind, and to false if a backup is not possible or `deadline` passes.
 *
 * Giving up cancels nothing: a backup that is still being written stays a
 * regular backup of the tracker.
 */
export async function settleHucodePendingEdits(
	tracker: HucodePendingEditsTracker,
	getTextFileModels: () => readonly IHucodePendingSaveModel[],
	deadline: number
): Promise<boolean> {
	const beforeDeadline = (work: Promise<boolean>) => raceTimeout(
		work,
		Math.max(0, deadline - Date.now())
	);

	while (Date.now() < deadline) {
		const saving = getTextFileModels().filter(
			model => model.hasState(TextFileEditorModelState.PENDING_SAVE)
		);
		if (saving.length > 0) {
			await beforeDeadline(Promise.allSettled(saving.map(
				model => model.joinState(TextFileEditorModelState.PENDING_SAVE)
			)).then(() => true));
			continue;
		}

		// Also waits for backups that are being discarded, so ask even when
		// nothing is unprotected.
		if (!await beforeDeadline(tracker.backUpPendingChanges())) {
			return false;
		}

		if (
			!tracker.hasUnprotectedChanges() &&
			!tracker.hasPendingDiscards() &&
			!getTextFileModels().some(
				model => model.hasState(TextFileEditorModelState.PENDING_SAVE)
			)
		) {
			return true;
		}
	}

	return false;
}
