/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IWorkingCopyBackupService } from '../common/workingCopyBackup.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IFilesConfigurationService } from '../../filesConfiguration/common/filesConfigurationService.js';
import { IWorkingCopy } from '../common/workingCopy.js';
import { IWorkingCopyService } from '../common/workingCopyService.js';
import { ILifecycleService, ShutdownReason } from '../../lifecycle/common/lifecycle.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { WorkingCopyBackupTracker } from '../common/workingCopyBackupTracker.js';
import { IWorkingCopyEditorService } from '../common/workingCopyEditorService.js';
import { IEditorService } from '../../editor/common/editorService.js';

export class BrowserWorkingCopyBackupTracker extends WorkingCopyBackupTracker implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.browserWorkingCopyBackupTracker';

	constructor(
		@IWorkingCopyBackupService workingCopyBackupService: IWorkingCopyBackupService,
		@IFilesConfigurationService filesConfigurationService: IFilesConfigurationService,
		@IWorkingCopyService workingCopyService: IWorkingCopyService,
		@ILifecycleService lifecycleService: ILifecycleService,
		@ILogService logService: ILogService,
		@IWorkingCopyEditorService workingCopyEditorService: IWorkingCopyEditorService,
		@IEditorService editorService: IEditorService,
	) {
		super(workingCopyBackupService, workingCopyService, logService, lifecycleService, filesConfigurationService, workingCopyEditorService, editorService);
	}

	protected onFinalBeforeShutdown(reason: ShutdownReason): boolean {

		// Web: we cannot perform long running in the shutdown phase
		// As such we need to check sync if there are any modified working
		// copies that have not been backed up yet and then prevent the
		// shutdown if that is the case.

		if (!this.hasUnprotectedChanges()) {
			return false; // nothing modified, or modified and backed up: no veto
		}

		if (this.filesConfigurationService.isHotExitEnabled) {
			this.logService.warn('Unload veto: pending backups');
		}

		return true; // modified without backup: veto
	}

	/**
	 * Hucode: whether a shutdown right now would lose changes. With hot exit
	 * disabled that is any modified working copy, otherwise any without a backup
	 * of its current content.
	 */
	hasUnprotectedChanges(): boolean {
		return this.getUnprotectedWorkingCopies().length > 0;
	}

	/**
	 * Hucode: whether a backup is still being discarded. A shutdown would cancel
	 * that and leave the backup behind.
	 */
	hasPendingDiscards(): boolean {
		return [...this.pendingBackupOperations.values()].some(operation => !!operation.discarded);
	}

	/**
	 * Hucode: backs up unprotected changes at once instead of after the usual
	 * delay, and waits for backups that are being discarded. Resolves to `false`
	 * when a change cannot be protected. After `true`, check
	 * `hasUnprotectedChanges()` and `hasPendingDiscards()` again: a working copy
	 * can have changed meanwhile.
	 */
	async backUpPendingChanges(): Promise<boolean> {
		let failed = false;

		if (this.filesConfigurationService.isHotExitEnabled) {
			await Promise.all(this.getUnprotectedWorkingCopies().map(async workingCopy => {
				const contentVersion = this.getContentVersion(workingCopy);
				if (await this.scheduleBackup(workingCopy, 0) && contentVersion === this.getContentVersion(workingCopy) && this.isUnprotected(workingCopy)) {
					failed = true;
				}
			}));
		} else {
			failed = this.hasUnprotectedChanges();
		}

		await Promise.all([...this.pendingBackupOperations.values()].map(operation => operation.discarded));

		return !failed;
	}

	private getUnprotectedWorkingCopies(): IWorkingCopy[] {
		return this.workingCopyService.modifiedWorkingCopies.filter(workingCopy => this.isUnprotected(workingCopy));
	}

	private isUnprotected(workingCopy: IWorkingCopy): boolean {
		return workingCopy.isModified() && (
			!this.filesConfigurationService.isHotExitEnabled ||
			!this.workingCopyBackupService.hasBackupSync(workingCopy, this.getContentVersion(workingCopy))
		);
	}
}
