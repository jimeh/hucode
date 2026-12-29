/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../base/browser/window.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { toUserDataProfile } from '../../../platform/userDataProfile/common/userDataProfile.js';
import { HucodeBrowserMigration, HucodeWebUserDataChoice, setUpHucodeWebUserData, showHucodeWebUserDataPrompt } from '../../browser/workbench/hucodeWebUserDataBootstrap.js';

suite('HucodeWebUserDataBootstrap', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const emptyMigration: HucodeBrowserMigration = { files: [], profiles: [], associations: {}, state: [], workspaceInventoryComplete: true };
	const browserMigration: HucodeBrowserMigration = { ...emptyMigration, files: [{ path: '/User/settings.json', contents: 'e30=' }] };
	const uninitialized = { body: { state: 'uninitialized', generation: 0, hasExistingData: true } };
	const claimed = { body: { claimed: true, owner: 'owner', generation: 1 } };
	const refused = { status: 409, body: { claimed: false, committed: false, generation: 1 } };

	/** A body that names the profile the server starts with, so that a test can tell where the result came from. */
	function ready(profileId: string): object {
		return { state: 'ready', generation: 1, profiles: [toUserDataProfile(profileId, profileId, URI.file(`/user/profiles/${profileId}`), URI.file('/cache'))] };
	}

	/** Runs setup against scripted responses and returns everything the server and the user saw. */
	async function run(options: {
		readonly migration?: HucodeBrowserMigration;
		readonly choice?: HucodeWebUserDataChoice;
		readonly responses: readonly { readonly status?: number; readonly body: object }[];
	}) {
		const log: unknown[] = [];
		const responses = [...options.responses];
		const result = await setUpHucodeWebUserData('/api', URI.parse('vscode-remote://server/user'), {
			fetch: async (url, init) => {
				log.push(init.body ? [`${init.method} ${url}`, JSON.parse(String(init.body))] : url);
				const response = responses.shift();
				assert.ok(response, `Unexpected request to ${url}`);
				return new Response(JSON.stringify(response.body), { status: response.status });
			},
			collectMigration: async () => options.migration ?? browserMigration,
			showPrompt: async (hasServerData, workspaceInventoryComplete) => {
				log.push({ prompt: { hasServerData, workspaceInventoryComplete } });
				return options.choice ?? 'cancel';
			},
			showError: async error => {
				log.push({ error: (error as Error).message });
				return false;
			},
		});
		return { log, profiles: result?.profiles.map(profile => profile.id), unusedResponses: responses.length };
	}

	const prompt = { prompt: { hasServerData: true, workspaceInventoryComplete: true } };

	test('sends the requests that belong to each choice', async () => {
		const replace = [uninitialized, claimed, { body: { uploaded: true } }, { body: ready('committed') }];
		const lease = { owner: 'owner', generation: 1 };

		assert.deepStrictEqual({
			nothingToMigrate: await run({ migration: emptyMigration, responses: [uninitialized, { body: ready('adopted') }] }),
			server: await run({ choice: 'server', responses: [uninitialized, { body: ready('adopted') }] }),
			migrate: await run({ choice: 'migrate', responses: replace }),
			fresh: await run({ choice: 'fresh', responses: replace }),
			cancel: await run({ choice: 'cancel', responses: [uninitialized] }),
		}, {
			nothingToMigrate: { log: ['/api/bootstrap', ['POST /api/initialize', {}]], profiles: ['adopted'], unusedResponses: 0 },
			server: { log: ['/api/bootstrap', prompt, ['POST /api/initialize', {}]], profiles: ['adopted'], unusedResponses: 0 },
			migrate: {
				log: ['/api/bootstrap', prompt, ['POST /api/claim', {}], ['POST /api/upload', { ...lease, migration: browserMigration }], ['POST /api/commit', lease]],
				profiles: ['committed'],
				unusedResponses: 0,
			},
			fresh: {
				log: ['/api/bootstrap', prompt, ['POST /api/claim', {}], ['POST /api/upload', { ...lease, migration: emptyMigration }], ['POST /api/commit', lease]],
				profiles: ['committed'],
				unusedResponses: 0,
			},
			cancel: { log: ['/api/bootstrap', prompt], profiles: undefined, unusedResponses: 0 },
		});
	});

	test('starts from the server when another browser made the choice first', async () => {
		const responses = [uninitialized, refused, { body: ready('winner') }];

		assert.deepStrictEqual({
			server: await run({ choice: 'server', responses }),
			migrate: await run({ choice: 'migrate', responses }),
			fresh: await run({ choice: 'fresh', responses }),
		}, {
			server: { log: ['/api/bootstrap', prompt, ['POST /api/initialize', {}], '/api/bootstrap'], profiles: ['winner'], unusedResponses: 0 },
			migrate: { log: ['/api/bootstrap', prompt, ['POST /api/claim', {}], '/api/bootstrap'], profiles: ['winner'], unusedResponses: 0 },
			fresh: { log: ['/api/bootstrap', prompt, ['POST /api/claim', {}], '/api/bootstrap'], profiles: ['winner'], unusedResponses: 0 },
		});
	});

	/** Shows the prompt, describes what the user gets, and picks the button at the given index. */
	async function describePrompt(hasServerData: boolean, workspaceInventoryComplete: boolean, pick: number) {
		const choice = showHucodeWebUserDataPrompt(hasServerData, workspaceInventoryComplete);
		const document = mainWindow.document;
		const dialog = document.querySelector('[role="dialog"]')!;
		const buttons = [...dialog.querySelectorAll('button')];
		const described = {
			label: document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent,
			description: [...document.getElementById(dialog.getAttribute('aria-describedby')!)?.children ?? []].map(paragraph => paragraph.textContent),
			buttons: buttons.map(button => button.textContent),
			focused: document.activeElement?.textContent,
		};
		buttons[pick].click();
		return { ...described, choice: await choice, closed: !dialog.isConnected };
	}

	test('offers the server data first when there is some', async () => {
		const existing = 'This server already has user data. If you use browser data or start fresh, Hucode first moves the server\'s data to a dated folder in data/WebUser/backups. The choice applies to every browser that uses this server.';
		const inactiveWorkspaces = 'This browser cannot list older workspace databases, so inactive workspace state will remain only in this browser.';
		const withServerData = {
			label: 'Which user data should Hucode use?',
			description: [existing, 'Your browser copy is kept, and secrets and sign-ins stay in this browser.'],
			buttons: ['Use Server Data', 'Use Browser Data', 'Start Fresh on Server', 'Cancel'],
			focused: 'Use Server Data',
			closed: true,
		};
		const withoutServerData = {
			label: 'Move browser data to this Hucode server?',
			description: ['Your settings, keybindings, profiles, and workbench state can be copied to the server. Secrets and sign-ins stay in this browser, and the browser copy is kept.'],
			buttons: ['Use Browser Data', 'Start Fresh on Server', 'Cancel'],
			focused: 'Use Browser Data',
			closed: true,
		};

		assert.deepStrictEqual([
			await describePrompt(true, true, 0),
			await describePrompt(true, true, 1),
			await describePrompt(true, true, 2),
			await describePrompt(true, false, 3),
			await describePrompt(false, true, 0),
			await describePrompt(false, true, 1),
			await describePrompt(false, false, 2),
		], [
			{ ...withServerData, choice: 'server' },
			{ ...withServerData, choice: 'migrate' },
			{ ...withServerData, choice: 'fresh' },
			{ ...withServerData, description: [existing, `${withServerData.description[1]} ${inactiveWorkspaces}`], choice: 'cancel' },
			{ ...withoutServerData, choice: 'migrate' },
			{ ...withoutServerData, choice: 'fresh' },
			{ ...withoutServerData, description: [`${withoutServerData.description[0]} ${inactiveWorkspaces}`], choice: 'cancel' },
		]);
	});
});
