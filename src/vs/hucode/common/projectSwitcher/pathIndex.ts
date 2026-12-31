/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isLinux } from '../../../base/common/platform.js';

/**
 * Finds the entry of a path. An entry with exactly that path wins. Only without
 * one does the path match like in `pathsEqual`, which ignores case unless this
 * runs on Linux: a browser on another system can show folders of a Linux server
 * that differ only in case. Among equals, the first entry wins.
 */
export class PathIndex<T> {

	private readonly byPath = new Map<string, T>();
	private readonly byComparisonKey = new Map<string, T>();

	constructor(
		entries: Iterable<T>,
		getPath: (entry: T) => string,
		ignoreCase = !isLinux
	) {
		for (const entry of entries) {
			const path = getPath(entry);
			if (!this.byPath.has(path)) {
				this.byPath.set(path, entry);
			}
			const key = this.toComparisonKey(path);
			if (ignoreCase && !this.byComparisonKey.has(key)) {
				this.byComparisonKey.set(key, entry);
			}
		}
	}

	/** Returns the entry whose path matches best. */
	get(path: string): T | undefined {
		return this.byPath.get(path) ??
			this.byComparisonKey.get(this.toComparisonKey(path));
	}

	private toComparisonKey(path: string): string {
		// `equalsIgnoreCase` also requires the same length, which lower-casing
		// can change.
		return `${path.length}:${path.toLowerCase()}`;
	}
}
