/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { getHucodeFoldersWithBackups } from
	'../../electron-main/workbenchBackups.js';

suite('getHucodeFoldersWithBackups', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('matches only local folders with backups', async () => {
		const found = await getHucodeFoldersWithBackups({
			getDirtyWorkspaces: async () => [
				{ folderUri: URI.file('/dirty') },
				{ folderUri: URI.file('/not-in-the-sidebar') },
				{
					folderUri: URI.parse('vscode-remote://ssh-remote+host/remote'),
					remoteAuthority: 'ssh-remote+host',
				},
				{
					workspace: {
						id: 'multi-root',
						configPath: URI.file('/clean/test.code-workspace'),
					},
				},
			],
		}, ['/clean', '/dirty', '/remote']);

		assert.deepStrictEqual(found, ['/dirty']);
	});
});
