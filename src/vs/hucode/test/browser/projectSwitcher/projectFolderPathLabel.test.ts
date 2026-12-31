/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { isWindows } from '../../../../base/common/platform.js';
import { extUri } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { LabelService } from
	'../../../../workbench/services/label/common/labelService.js';
import {
	TestEnvironmentService,
	TestLifecycleService,
	TestPathService,
	TestRemoteAgentService,
} from '../../../../workbench/test/browser/workbenchTestServices.js';
import { TestContextService, TestStorageService } from
	'../../../../workbench/test/common/workbenchTestServices.js';
import { getProjectFolderPathLabel } from
	'../../../browser/projectSwitcher/projectSwitcherCommon.js';

suite('ProjectFolderPathLabel', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	// The label service only shortens the home folder on Linux and macOS.
	(isWindows ? test.skip : test)('labels server folders by the system of the server', () => {
		const labelService = store.add(new LabelService(
			TestEnvironmentService,
			new TestContextService(),
			new TestPathService(URI.file('/home/me')),
			new TestRemoteAgentService(),
			store.add(new TestStorageService()),
			store.add(new TestLifecycleService()),
			{
				_serviceBrand: undefined,
				extUri,
				asCanonicalUri: uri => uri,
			}
		));
		// As a browser on Windows registers it.
		store.add(labelService.registerFormatter({
			scheme: 'file',
			formatting: {
				label: '${authority}${path}',
				separator: '\\',
				tildify: false,
				normalizeDriveLetter: true,
			},
		}));
		// As any browser registers it for a server on Linux.
		store.add(labelService.registerFormatter({
			scheme: 'vscode-remote',
			formatting: {
				label: '${path}',
				separator: '/',
				tildify: true,
			},
		}));

		const paths = ['/home/me/src/repo', '/srv/repo'];
		assert.deepStrictEqual({
			windowsBrowser: paths.map(path =>
				getProjectFolderPathLabel(labelService, path, true)),
			elsewhere: paths.map(path =>
				getProjectFolderPathLabel(labelService, path, false)),
		}, {
			windowsBrowser: ['~/src/repo', '/srv/repo'],
			elsewhere: ['\\home\\me\\src\\repo', '\\srv\\repo'],
		});
	});
});
