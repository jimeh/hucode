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
		// As a browser on that system registers it.
		const registerBrowser = (isWindowsBrowser: boolean) =>
			store.add(labelService.registerFormatter({
				scheme: 'file',
				formatting: {
					label: '${authority}${path}',
					separator: isWindowsBrowser ? '\\' : '/',
					tildify: !isWindowsBrowser,
					normalizeDriveLetter: isWindowsBrowser,
				},
			}));
		// As any browser registers it for a server on that system.
		const registerServer = (isWindowsServer: boolean) =>
			store.add(labelService.registerFormatter({
				scheme: 'vscode-remote',
				formatting: {
					label: '${path}',
					separator: isWindowsServer ? '\\' : '/',
					tildify: !isWindowsServer,
					normalizeDriveLetter: isWindowsServer,
				},
			}));

		const label = (
			browserSystem: 'windows' | 'posix' | undefined,
			...paths: string[]
		) => paths.map(path =>
			getProjectFolderPathLabel(labelService, path, browserSystem));
		const posix = ['/home/me/src/repo', '/srv/repo'];
		const windows = ['c:\\src\\repo', 'c:/src/repo'];

		const windowsBrowser = registerBrowser(true);
		const posixServer = registerServer(false);
		const inWindowsBrowser = label('windows', ...posix);
		windowsBrowser.dispose();
		posixServer.dispose();

		registerBrowser(false);
		registerServer(true);
		assert.deepStrictEqual({
			inWindowsBrowser,
			inPosixBrowser: label('posix', ...windows),
			unc: label('windows', '//server/share/repo'),
			desktop: label(undefined, ...posix),
		}, {
			inWindowsBrowser: ['~/src/repo', '/srv/repo'],
			inPosixBrowser: ['C:\\src\\repo', 'C:\\src\\repo'],
			unc: ['server/share/repo'],
			desktop: ['~/src/repo', '/srv/repo'],
		});
	});
});
