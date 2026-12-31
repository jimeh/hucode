/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { IHucodeWebWorkbenchConfiguration } from
	'../../../platform/environment/common/hucodeWebConfiguration.js';
import type { IWorkbenchConstructionOptions } from
	'../../../workbench/browser/web.api.js';
import {
	getHucodeWebFolderUri,
	getHucodeWebWorkspacePathname,
} from '../../browser/workbench/hucodeWebWorkspaceOpen.js';

type HucodeWebConstructionOptions =
	IWorkbenchConstructionOptions & IHucodeWebWorkbenchConfiguration;

suite('HucodeWebWorkspaceOpen', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	// The server sends the regular workbench route to every page.
	const regular: HucodeWebConstructionOptions = {
		remoteAuthority: 'server:8080',
		hucodeOmniWorkbenchRoute: '/base/stable-abc/workbench',
	};
	const shell: HucodeWebConstructionOptions = { ...regular, hucodeOmniShell: true };
	const hosted: HucodeWebConstructionOptions = { ...regular, hucodeHostedOmniWorkbench: true };

	test('opens new windows from Omni pages on the regular workbench route', () => {
		assert.deepStrictEqual({
			shell: getHucodeWebWorkspacePathname(shell, '/base/omni', false),
			shellAtRoot: getHucodeWebWorkspacePathname(shell, '/base/', undefined),
			hosted: getHucodeWebWorkspacePathname(hosted, '/base/omni/workbench', false),
			shellReuse: getHucodeWebWorkspacePathname(shell, '/base/omni', true),
			hostedReuse: getHucodeWebWorkspacePathname(hosted, '/base/omni/workbench', true),
			regular: getHucodeWebWorkspacePathname(regular, '/base/workbench', false),
			withoutOmni: getHucodeWebWorkspacePathname(regular, '/base/', false),
		}, {
			shell: '/base/stable-abc/workbench',
			shellAtRoot: '/base/stable-abc/workbench',
			hosted: '/base/stable-abc/workbench',
			shellReuse: '/base/omni',
			hostedReuse: '/base/omni/workbench',
			regular: '/base/workbench',
			withoutOmni: '/base/',
		});
	});

	test('reads file folders as server folders only in the Omni shell', () => {
		const folder = URI.file('/repo');
		const open = (config: HucodeWebConstructionOptions, uri: URI) =>
			getHucodeWebFolderUri(config, uri).toString(true);

		assert.deepStrictEqual({
			shell: open(shell, folder),
			hosted: open(hosted, folder),
			regular: open(regular, folder),
			withoutServer: open({ ...shell, remoteAuthority: undefined }, folder),
			remoteInShell: open(shell, URI.parse('vscode-remote://server:8080/repo')),
			virtualInShell: open(shell, URI.parse('vscode-vfs://github/owner/repo')),
		}, {
			shell: 'vscode-remote://server:8080/repo',
			hosted: 'file:///repo',
			regular: 'file:///repo',
			withoutServer: 'file:///repo',
			remoteInShell: 'vscode-remote://server:8080/repo',
			virtualInShell: 'vscode-vfs://github/owner/repo',
		});
	});
});
