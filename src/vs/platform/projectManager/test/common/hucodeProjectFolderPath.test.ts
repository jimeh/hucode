/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { deepStrictEqual } from 'assert';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { getProjectFolderPath, toServerFolderUriPath } from '../../common/projectFolderPath.js';

suite('ProjectFolderPath', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const posixFolders = [
		URI.from({ scheme: 'file', path: '/home/me/repo' }),
		URI.from({ scheme: 'vscode-remote', authority: 'localhost:8000', path: '/home/me/repo' }),
		URI.from({ scheme: 'file', path: '/' }),
	];
	const windowsFolders = [
		URI.from({ scheme: 'file', path: '/c:/Users/me/repo' }),
		URI.from({ scheme: 'vscode-remote', authority: 'localhost:8000', path: '/C:/Users/me/repo' }),
		URI.from({ scheme: 'file', authority: 'server', path: '/share/repo' }),
	];

	test('keeps the path of a POSIX server folder in a Windows browser', () => {
		// Carries the fsPath that Windows computes, because on Linux and macOS
		// fsPath equals the path and could not show that the rule is gone.
		const folderFromWindows = {
			scheme: 'file',
			path: '/home/me/repo',
			fsPath: '\\home\\me\\repo',
		};
		const folder = URI.revive(folderFromWindows);
		deepStrictEqual(
			[folder.fsPath, ...[folder, ...posixFolders]
				.map(uri => getProjectFolderPath(uri, true))],
			[
				'\\home\\me\\repo',
				'/home/me/repo', '/home/me/repo', '/home/me/repo', '/',
			]
		);
	});

	test('uses the file system path of a Windows server folder in a Windows browser', () => {
		deepStrictEqual(
			windowsFolders.map(uri => getProjectFolderPath(uri, true)),
			windowsFolders.map(uri => uri.fsPath)
		);
	});

	test('uses the file system path outside a Windows browser', () => {
		const folders = [...posixFolders, ...windowsFolders];
		deepStrictEqual(
			[
				folders.map(uri => getProjectFolderPath(uri, false)),
				folders.map(uri => getProjectFolderPath(uri)),
			],
			[
				folders.map(uri => uri.fsPath),
				folders.map(uri => uri.fsPath),
			]
		);
	});

	test('gives every form of a Windows server folder the path of its URI', () => {
		deepStrictEqual(
			[
				'c:\\Users\\me\\repo', 'C:/Users/me/repo', '/c:/Users/me/repo',
				'\\\\server\\share\\repo', '//server/share/repo',
			].map(toServerFolderUriPath),
			[
				'/c:/Users/me/repo', '/C:/Users/me/repo', '/c:/Users/me/repo',
				'//server/share/repo', '//server/share/repo',
			]
		);
	});

	test('keeps the path of a POSIX server folder, also with a backslash or a colon', () => {
		const paths = [
			'/home/me/repo', '/home/me/a\\b', '/home/me/c:\\repo', '/\\repo', '/',
		];
		deepStrictEqual(paths.map(toServerFolderUriPath), paths);
	});
});
