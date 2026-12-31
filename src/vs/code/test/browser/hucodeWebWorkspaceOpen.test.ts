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
	getHucodeWebWorkspacePathname,
	isHucodeWebServerWorkspace,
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

	test('treats file resources as server folders only on Omni pages', () => {
		const resources = [
			URI.file('/repo'),
			URI.parse('vscode-remote://server:8080/repo'),
			URI.parse('vscode-vfs://github/owner/repo'),
		];
		const schemesOnServer = (config: HucodeWebConstructionOptions) => {
			const onServer = resources.filter(resource => isHucodeWebServerWorkspace(config, resource));
			return onServer.map(resource => resource.scheme);
		};

		assert.deepStrictEqual({
			regular: schemesOnServer(regular),
			shell: schemesOnServer(shell),
			hosted: schemesOnServer(hosted),
			withoutServer: schemesOnServer({ ...shell, remoteAuthority: undefined }),
		}, {
			regular: ['vscode-remote'],
			shell: ['file', 'vscode-remote'],
			hosted: ['file', 'vscode-remote'],
			withoutServer: [],
		});
	});
});
