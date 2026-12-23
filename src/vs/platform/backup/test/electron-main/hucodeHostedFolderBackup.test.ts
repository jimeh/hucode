/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import { Schemas } from '../../../../base/common/network.js';
import * as path from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { upcastPartial } from '../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { getRandomTestPath } from '../../../../base/test/node/testUtils.js';
import { TestConfigurationService } from
	'../../../configuration/test/common/testConfigurationService.js';
import { IEnvironmentMainService } from
	'../../../environment/electron-main/environmentMainService.js';
import { NullLogService } from '../../../log/common/log.js';
import { InMemoryTestStateMainService } from
	'../../../test/electron-main/workbenchTestServices.js';
import { BackupMainService } from '../../electron-main/backupMainService.js';

suite('Hucode hosted folder backup', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('a folder registered for a hosted workbench keeps its backups', async () => {
		const root = getRandomTestPath(os.tmpdir(), 'vsctests', 'hucodehostedbackup');
		const folderUri = URI.file(path.join(root, 'worktree'));
		const backupHome = path.join(root, 'Backups');
		await fs.promises.mkdir(folderUri.fsPath, { recursive: true });
		await fs.promises.mkdir(backupHome, { recursive: true });
		const state = new InMemoryTestStateMainService();
		const createService = async () => {
			const service = new BackupMainService(
				upcastPartial<IEnvironmentMainService>({ backupHome }),
				new TestConfigurationService(),
				new NullLogService(),
				state
			);
			await service.initialize();
			return service;
		};

		try {
			const backupPath =
				(await createService()).registerFolderBackup({ folderUri });
			const backup = path.join(backupPath, Schemas.file, 'backup');
			await fs.promises.mkdir(path.dirname(backup), { recursive: true });
			await fs.promises.writeFile(backup, 'unsaved');

			const relaunched = await createService();

			assert.deepStrictEqual({
				backup: await fs.promises.readFile(backup, 'utf8'),
				samePath: relaunched.registerFolderBackup({ folderUri }) ===
					backupPath,
				emptyWindows: relaunched.getEmptyWindowBackups(),
			}, { backup: 'unsaved', samePath: true, emptyWindows: [] });
		} finally {
			await fs.promises.rm(root, { recursive: true, force: true });
		}
	});
});
