/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getProjectManagerPathComparisonKey } from
	'../../../platform/projectManager/common/projectManagerState.js';

/**
 * Finds the entry of a folder path. It compares paths like the shell does, which
 * therefore never hosts two folders that this index takes for the same one.
 * Among equals, the first entry wins.
 */
export class PathIndex<T> {

	private readonly entries = new Map<string, T>();

	constructor(
		entries: Iterable<T>,
		getPath: (entry: T) => string,
		private readonly isCaseSensitive: boolean
	) {
		for (const entry of entries) {
			const key = this.toKey(getPath(entry));
			if (!this.entries.has(key)) {
				this.entries.set(key, entry);
			}
		}
	}

	/** Returns the entry of the folder at `path`. */
	get(path: string): T | undefined {
		return this.entries.get(this.toKey(path));
	}

	private toKey(path: string): string {
		return getProjectManagerPathComparisonKey(path, this.isCaseSensitive);
	}
}
