/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs } from 'fs';
import { suite, test } from 'node:test';
import { tmpdir } from 'os';
import path from 'path';
import { waitForHostedWorkbenchSmokeBackup } from '../../hucode/omni-unsaved-edits-smoke.ts';

suite('Hucode Omni unsaved edits smoke', () => {
	test('accepts a backup only after its temporary file is renamed', async t => {
		const userDataDir = await fs.mkdtemp(
			path.join(tmpdir(), 'hucode-unsaved-edits-smoke-')
		);
		t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
		const folder = path.join(userDataDir, 'Backups', 'workspace', 'file');
		await fs.mkdir(folder, { recursive: true });
		const backup = path.join(folder, 'backup');
		await fs.writeFile(`${backup}.vsctmp`, 'file:///a.txt {}\nedited');

		await assert.rejects(
			waitForHostedWorkbenchSmokeBackup(userDataDir, 'edited', 50),
			/Timed out waiting for a backup of "edited"/
		);

		await fs.rename(`${backup}.vsctmp`, backup);
		await waitForHostedWorkbenchSmokeBackup(userDataDir, 'edited', 5_000);
	});
});
