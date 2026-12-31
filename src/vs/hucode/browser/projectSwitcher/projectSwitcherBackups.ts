/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Disposable } from '../../../base/common/lifecycle.js';
import { equals } from '../../../base/common/objects.js';
import { ILogService } from '../../../platform/log/common/log.js';
import {
	HucodeHostedWorkbenchLifecycleState,
	IHucodeHostedWorkbenchInstance,
} from '../../common/omniWindow.js';
import {
	isRetainedWorkbenchItem,
	isWorktreeItem,
	ProjectSwitcherItem,
} from '../../common/projectSwitcher/projectSwitcherTreeModel.js';

/** One workbench row that is not open in another desktop window. */
export interface IProjectSwitcherBackupRow {
	/** The folder as its hosted workbench spells it, if it has one. */
	readonly path: string;
	readonly instanceId: string | undefined;
	readonly state: HucodeHostedWorkbenchLifecycleState | undefined;
	/** What the loaded workbench reports, or undefined without a report. */
	readonly hasUnsavedEdits: boolean | undefined;
}

/** Returns the rows of workbenches that are not open in another window. */
export function getBackupRows(
	items: Iterable<ProjectSwitcherItem>,
	instances: readonly IHucodeHostedWorkbenchInstance[]
): readonly IProjectSwitcherBackupRow[] {
	const instancesById = new Map(instances.map(
		instance => [instance.instanceId, instance]
	));
	const rows: IProjectSwitcherBackupRow[] = [];
	for (const item of items) {
		if (!(isWorktreeItem(item) || isRetainedWorkbenchItem(item)) ||
			item.desktopOwnershipLocation === 'another-omni' ||
			item.desktopOwnershipLocation === 'regular') {
			continue;
		}
		const instanceId = item.hostedWorkbenchInstanceId;
		const instance = instanceId === undefined
			? undefined
			: instancesById.get(instanceId);
		rows.push({
			path: instance?.worktreePath ?? item.worktreePath,
			instanceId,
			state: item.hostedWorkbenchState,
			hasUnsavedEdits: instance?.hasUnsavedEdits,
		});
	}
	return rows;
}

/**
 * Tracks which workbench rows without a report of their own have backups.
 */
export class ProjectSwitcherBackups extends Disposable {

	private _workbenchesWithBackups: ReadonlySet<string> = new Set();
	private candidates = new Map<string, readonly [
		instanceId: string | undefined,
		state: HucodeHostedWorkbenchLifecycleState | undefined,
	]>();
	private reportedUnsaved: ReadonlySet<string> = new Set();
	/** Changes with every trigger, which voids the lookup in progress. */
	private version = 0;
	private isLookingUp = false;

	constructor(
		private readonly lookup: (
			paths: readonly string[]
		) => Promise<readonly string[]>,
		private readonly onDidChange: () => void,
		private readonly logService: ILogService,
	) {
		super();
	}

	/** The `path` of each row that is known to have backups. */
	get workbenchesWithBackups(): ReadonlySet<string> {
		return this._workbenchesWithBackups;
	}

	/**
	 * Takes the current rows and looks them up again when they changed.
	 *
	 * @returns Whether `workbenchesWithBackups` changed right away.
	 */
	update(rows: readonly IProjectSwitcherBackupRow[]): boolean {
		const candidates = new Map(rows
			.filter(row => row.hasUnsavedEdits === undefined)
			.map(row => [row.path, [row.instanceId, row.state] as const]));
		// A workbench that reported unsaved edits until now most likely left
		// a backup. Assume so until the lookup answers, or the dot blinks.
		const known = new Set([...candidates.keys()].filter(path =>
			this._workbenchesWithBackups.has(path) ||
			this.reportedUnsaved.has(path)
		));
		this.reportedUnsaved = new Set(rows
			.filter(row => row.hasUnsavedEdits)
			.map(row => row.path));

		const candidatesChanged = candidates.size !== this.candidates.size ||
			[...candidates].some(([path, candidate]) =>
				!equals(candidate, this.candidates.get(path)));
		this.candidates = candidates;
		if (candidatesChanged) {
			this.refresh();
		}
		return this.setKnown(known);
	}

	/** Looks up the current rows again. */
	refresh(): void {
		this.version++;
		void this.runLookups();
	}

	private async runLookups(): Promise<void> {
		if (this.isLookingUp) {
			return;
		}
		this.isLookingUp = true;
		let found: readonly string[] = [];
		let version: number | undefined;
		while (version !== this.version && !this._store.isDisposed) {
			version = this.version;
			found = await this.lookUpCandidates();
		}
		this.isLookingUp = false;
		if (!this._store.isDisposed && this.setKnown(new Set(found))) {
			this.onDidChange();
		}
	}

	private async lookUpCandidates(): Promise<readonly string[]> {
		const paths = [...this.candidates.keys()];
		if (!paths.length) {
			return [];
		}
		try {
			return await this.lookup(paths);
		} catch (error) {
			this.logService.warn(
				`[ProjectSwitcher] Failed to look up workbench backups: ${error}`
			);
			return [];
		}
	}

	private setKnown(known: ReadonlySet<string>): boolean {
		if (known.size === this._workbenchesWithBackups.size &&
			[...known].every(path => this._workbenchesWithBackups.has(path))) {
			return false;
		}
		this._workbenchesWithBackups = known;
		return true;
	}
}
