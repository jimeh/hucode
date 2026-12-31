/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Tells opens that wait for something whether the user closed the workbench's
 * row meanwhile, by dismissing, unloading, or suspending it. Such an open must
 * not bring the row back.
 */
export class ClosedWorkbenchRows {
	private readonly closeCounts = new Map<string, number>();

	constructor(private readonly toPathKey: (path: string) => string) { }

	/** Returns a check that is true until the row is closed the next time. */
	track(path: string): () => boolean {
		const key = this.toPathKey(path);
		const closeCount = this.closeCounts.get(key);
		return () => this.closeCounts.get(key) === closeCount;
	}

	/** Drops every open of the row that was requested before this call. */
	markClosed(path: string): void {
		const key = this.toPathKey(path);
		this.closeCounts.set(key, (this.closeCounts.get(key) ?? 0) + 1);
	}
}
