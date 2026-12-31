/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../base/common/lifecycle.js';
import {
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
} from '../../platform/window/common/hucodeHostedShellService.js';
import {
	IWorkbenchContribution,
	registerWorkbenchContribution2,
	WorkbenchPhase,
} from '../../workbench/common/contributions.js';
import { IWorkbenchEnvironmentService } from
	'../../workbench/services/environment/common/environmentService.js';
import { IFilesConfigurationService } from
	'../../workbench/services/filesConfiguration/common/filesConfigurationService.js';
import { IWorkingCopy, WorkingCopyCapabilities } from
	'../../workbench/services/workingCopy/common/workingCopy.js';
import { IWorkingCopyBackupService } from
	'../../workbench/services/workingCopy/common/workingCopyBackup.js';
import { IWorkingCopyService } from
	'../../workbench/services/workingCopy/common/workingCopyService.js';
import { observeHucodeHostedShellState } from './hostedShellStateObserver.js';

/**
 * Tells the Omni shell whether this hosted workbench has unsaved edits. It
 * ignores short-delay auto save in the same way as `DirtyFilesIndicator`.
 */
export class HostedWorkbenchUnsavedEditsContribution extends Disposable
	implements IWorkbenchContribution {

	static readonly ID = 'hucode.hostedWorkbenchUnsavedEdits';

	/** Undefined while backups exist that may not have been restored yet. */
	private unsaved: boolean | undefined;
	/** The value that the shell last accepted, if it still has it. */
	private published: boolean | undefined;
	private isPublishing = false;
	private publishRequested = false;

	constructor(
		@IWorkbenchEnvironmentService
		environmentService: IWorkbenchEnvironmentService,
		@IHucodeHostedShellService
		private readonly shellService: IHucodeHostedShellService,
		@IWorkingCopyService
		private readonly workingCopyService: IWorkingCopyService,
		@IFilesConfigurationService
		private readonly filesConfigurationService: IFilesConfigurationService,
		@IWorkingCopyBackupService
		private readonly workingCopyBackupService: IWorkingCopyBackupService,
	) {
		super();
		if (!environmentService.isHostedOmniWorkspace ||
			!environmentService.hostedInstanceId) {
			return;
		}

		this._register(workingCopyService.onDidChangeDirty(workingCopy => {
			if (workingCopy.isDirty() && this.isSavedShortly(workingCopy)) {
				return;
			}
			this.unsaved = workingCopyService.hasDirty;
			void this.publish();
		}));
		this._register(observeHucodeHostedShellState(shellService, state => {
			if (state.available) {
				void this.publish();
			} else {
				this.published = undefined;
			}
		}));
		void this.publishInitialValue();
	}

	private isSavedShortly(workingCopy: IWorkingCopy): boolean {
		return !(workingCopy.capabilities & WorkingCopyCapabilities.Untitled) &&
			this.filesConfigurationService.hasShortAutoSaveDelay(
				workingCopy.resource
			);
	}

	private async publishInitialValue(): Promise<void> {
		const unsaved = this.workingCopyService.dirtyWorkingCopies.some(
			workingCopy => !this.isSavedShortly(workingCopy)
		);
		if (!unsaved) {
			// The backup tracker restores backups after this contribution
			// starts. Until then, the shell looks them up itself.
			const hasBackups = await this.workingCopyBackupService.getBackups()
				.then(backups => backups.length > 0, () => true);
			if (hasBackups || this.unsaved !== undefined) {
				return;
			}
		}
		this.unsaved = unsaved;
		await this.publish();
	}

	private async publish(): Promise<void> {
		this.publishRequested = true;
		if (this.isPublishing) {
			return;
		}
		this.isPublishing = true;
		while (this.publishRequested && !this._store.isDisposed) {
			this.publishRequested = false;
			const unsaved = this.unsaved;
			if (unsaved === undefined || unsaved === this.published) {
				continue;
			}
			const accepted = await this.send(unsaved);
			this.published = accepted ? unsaved : undefined;
		}
		this.isPublishing = false;
	}

	private async send(unsaved: boolean): Promise<boolean> {
		try {
			return await this.shellService.publishUnsavedEdits?.(unsaved) ===
				HucodeHostedShellOperationOutcome.Accepted;
		} catch {
			return false;
		}
	}
}

registerWorkbenchContribution2(
	HostedWorkbenchUnsavedEditsContribution.ID,
	HostedWorkbenchUnsavedEditsContribution,
	WorkbenchPhase.AfterRestored
);
