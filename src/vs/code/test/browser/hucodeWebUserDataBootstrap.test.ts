/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../base/browser/window.js';
import { toDisposable } from '../../../base/common/lifecycle.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { toUserDataProfile } from '../../../platform/userDataProfile/common/userDataProfile.js';
import { HucodeBrowserMigration, HucodeWebUserDataCancelledServerState, HucodeWebUserDataChoice, HucodeWebUserDataStatus, setUpHucodeWebUserData, showHucodeWebUserDataAlreadySetUp, showHucodeWebUserDataCancelled, showHucodeWebUserDataError, showHucodeWebUserDataPrompt, showHucodeWebUserDataStatus } from '../../browser/workbench/hucodeWebUserDataBootstrap.js';

suite('HucodeWebUserDataBootstrap', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const emptyMigration: HucodeBrowserMigration = { files: [], profiles: [], associations: {}, state: [], workspaceInventoryComplete: true };
	const browserMigration: HucodeBrowserMigration = { ...emptyMigration, files: [{ path: '/User/settings.json', contents: 'e30=' }] };
	const uninitialized = { body: { state: 'uninitialized', generation: 0, hasExistingData: true } };
	const claimed = { body: { claimed: true, owner: 'owner', generation: 1 } };
	const refused = { status: 409, body: { claimed: false, committed: false, generation: 1 } };

	/** A body that names the profile the server starts with, so that a test can tell where the result came from. */
	function ready(profileId: string, committed?: boolean): object {
		return { state: 'ready', committed, generation: 1, profiles: [toUserDataProfile(profileId, profileId, URI.file(`/user/profiles/${profileId}`), URI.file('/cache'))] };
	}

	/**
	 * Runs setup against scripted responses and returns everything the server and the user saw.
	 * After a cancel, the user always tries again.
	 */
	async function run(options: {
		readonly migration?: HucodeBrowserMigration;
		/** What the user picks, prompt by prompt. */
		readonly choices?: readonly HucodeWebUserDataChoice[];
		/** Whether the user cancels when first told that the server is already set up. */
		readonly cancelFirstNotice?: boolean;
		/** How often the user retries after an error. */
		readonly retries?: number;
		/** An error stands for a request that never got a response. */
		readonly responses: readonly (Error | { readonly status?: number; readonly body: object })[];
	}) {
		const log: unknown[] = [];
		const responses = [...options.responses];
		const choices = [...options.choices ?? []];
		let retries = options.retries ?? 0;
		let cancelNotice = options.cancelFirstNotice ?? false;
		let unexpectedRequest: string | undefined;
		const result = await setUpHucodeWebUserData('/api', URI.parse('vscode-remote://server/user'), {
			fetch: async (url, init) => {
				log.push(init.body ? [`${init.method} ${url}`, JSON.parse(String(init.body))] : url);
				const response = responses.shift();
				if (!response) {
					unexpectedRequest = url;
					throw new Error();
				}
				if (response instanceof Error) {
					throw response;
				}
				return new Response(JSON.stringify(response.body), { status: response.status });
			},
			collectMigration: async () => options.migration ?? browserMigration,
			waitToCheckAgain: async () => { log.push('wait'); },
			showPrompt: async (hasServerData, workspaceInventoryComplete) => {
				log.push({ prompt: { hasServerData, workspaceInventoryComplete } });
				return choices.shift() ?? 'cancel';
			},
			showStatus: status => {
				log.push(`show ${status}`);
				return toDisposable(() => log.push(`hide ${status}`));
			},
			showAlreadySetUp: async outcome => {
				log.push(`already set up, choice ${outcome}`);
				const continueWithServer = !cancelNotice;
				cancelNotice = false;
				return continueWithServer;
			},
			showError: async error => {
				// Setup reports a failed request here, and could retry it forever.
				assert.strictEqual(unexpectedRequest, undefined, 'Unexpected request');
				log.push({ error: (error as Error).message });
				return retries-- > 0;
			},
			showCancelled: async serverState => {
				log.push(`cancelled, server ${serverState}`);
				await Promise.resolve();
				log.push('try again');
			},
		});
		return { log, profiles: result.profiles.map(profile => profile.id), unusedResponses: responses.length };
	}

	const prompt = { prompt: { hasServerData: true, workspaceInventoryComplete: true } };
	/** What follows a cancel when the server is set up by the time the user tries again. */
	const tryAgain = (serverState: HucodeWebUserDataCancelledServerState) => [`cancelled, server ${serverState}`, 'try again', 'show waiting', '/api/bootstrap', 'hide waiting'];

	test('sends the requests that belong to each choice', async () => {
		const adopt = [uninitialized, { body: ready('adopted', true) }];
		const replace = [uninitialized, claimed, { body: { uploaded: true } }, { body: ready('committed', true) }];
		const lease = { owner: 'owner', generation: 1 };

		assert.deepStrictEqual({
			nothingToMigrate: await run({ migration: emptyMigration, responses: adopt }),
			server: await run({ choices: ['server'], responses: adopt }),
			migrate: await run({ choices: ['migrate'], responses: replace }),
			fresh: await run({ choices: ['fresh'], responses: replace }),
			cancel: await run({ choices: ['cancel', 'server'], responses: [uninitialized, ...adopt] }),
		}, {
			nothingToMigrate: { log: ['/api/bootstrap', ['POST /api/initialize', {}]], profiles: ['adopted'], unusedResponses: 0 },
			server: { log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving'], profiles: ['adopted'], unusedResponses: 0 },
			migrate: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], ['POST /api/upload', { ...lease, migration: browserMigration }], ['POST /api/commit', lease], 'hide saving'],
				profiles: ['committed'],
				unusedResponses: 0,
			},
			fresh: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], ['POST /api/upload', { ...lease, migration: emptyMigration }], ['POST /api/commit', lease], 'hide saving'],
				profiles: ['committed'],
				unusedResponses: 0,
			},
			cancel: {
				log: ['/api/bootstrap', prompt, ...tryAgain('unchanged'), prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving'],
				profiles: ['adopted'],
				unusedResponses: 0,
			},
		});
	});

	test('tells a user whose choice lost to another browser before it starts', async () => {
		const winner = { body: ready('winner') };
		const latest = { body: ready('latest') };
		const refusedByReadyServer = { status: 409, body: ready('winner', false) };
		const lost = (...requests: unknown[]) => ['/api/bootstrap', prompt, 'show saving', ...requests, '/api/bootstrap', 'hide saving', 'already set up, choice refused'];
		const reread = ['show waiting', '/api/bootstrap', 'hide waiting'];
		const initialize = ['POST /api/initialize', {}];
		const claim = ['POST /api/claim', {}];
		const lease = { owner: 'owner', generation: 1 };

		assert.deepStrictEqual({
			server: await run({ choices: ['server'], responses: [uninitialized, refusedByReadyServer, winner, latest] }),
			serverWhileStaging: await run({ choices: ['server'], responses: [uninitialized, refused, winner, latest] }),
			migrate: await run({ choices: ['migrate'], responses: [uninitialized, refused, winner, latest] }),
			freshAtCommit: await run({ choices: ['fresh'], responses: [uninitialized, claimed, { body: { uploaded: true } }, refusedByReadyServer, winner, latest] }),
			putOff: await run({ choices: ['cancel'], responses: [uninitialized, winner, latest] }),
			cancel: await run({ choices: ['migrate'], cancelFirstNotice: true, responses: [uninitialized, refused, winner, winner, latest] }),
		}, {
			server: { log: [...lost(initialize), ...reread], profiles: ['latest'], unusedResponses: 0 },
			serverWhileStaging: { log: [...lost(initialize), ...reread], profiles: ['latest'], unusedResponses: 0 },
			migrate: { log: [...lost(claim), ...reread], profiles: ['latest'], unusedResponses: 0 },
			freshAtCommit: {
				log: [...lost(claim, ['POST /api/upload', { ...lease, migration: emptyMigration }], ['POST /api/commit', lease]), ...reread],
				profiles: ['latest'],
				unusedResponses: 0,
			},
			putOff: { log: ['/api/bootstrap', prompt, ...tryAgain('unchanged'), 'already set up, choice refused', ...reread], profiles: ['latest'], unusedResponses: 0 },
			cancel: { log: [...lost(claim), ...tryAgain('alreadySetUp'), 'already set up, choice refused', ...reread], profiles: ['latest'], unusedResponses: 0 },
		});
	});

	test('reports a lost race only to a user who was asked for a choice', async () => {
		const winner = { body: ready('winner') };
		const initialize = ['POST /api/initialize', {}];

		assert.deepStrictEqual({
			arrivesAtReadyServer: await run({ responses: [winner] }),
			nothingToMigrate: await run({ migration: emptyMigration, responses: [uninitialized, { status: 409, body: ready('winner', false) }, winner] }),
			promptedAgain: await run({ choices: ['migrate', 'server'], responses: [uninitialized, refused, uninitialized, { body: ready('adopted', true) }] }),
			failsBeforeAnyChoice: await run({ retries: 1, responses: [{ status: 500, body: { error: 'Failed.' } }, winner] }),
		}, {
			arrivesAtReadyServer: { log: ['/api/bootstrap'], profiles: ['winner'], unusedResponses: 0 },
			nothingToMigrate: { log: ['/api/bootstrap', initialize, '/api/bootstrap'], profiles: ['winner'], unusedResponses: 0 },
			promptedAgain: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], '/api/bootstrap', 'hide saving', prompt, 'show saving', initialize, 'hide saving'],
				profiles: ['adopted'],
				unusedResponses: 0,
			},
			failsBeforeAnyChoice: { log: ['/api/bootstrap', { error: 'Failed.' }, 'show waiting', '/api/bootstrap', 'hide waiting'], profiles: ['winner'], unusedResponses: 0 },
		});
	});

	test('waits for the setup of another browser and starts with its result', async () => {
		const staging = { body: { state: 'staging', generation: 1 } };

		assert.deepStrictEqual(await run({ responses: [staging, staging, { body: ready('winner') }] }), {
			log: ['/api/bootstrap', 'show waiting', 'wait', '/api/bootstrap', 'wait', '/api/bootstrap', 'hide waiting'],
			profiles: ['winner'],
			unusedResponses: 0,
		});
	});

	test('reports a failed request in place of the status', async () => {
		const noResponse = new TypeError('Failed to fetch');
		const winner = { body: ready('winner') };
		const unreachable = { error: 'Unable to reach the server. Check that it is running, then retry.' };

		assert.deepStrictEqual({
			atStart: await run({ responses: [noResponse, winner] }),
			whileSaving: await run({ choices: ['migrate'], responses: [uninitialized, claimed, noResponse, winner, winner] }),
			whileWaiting: await run({ choices: ['migrate'], retries: 1, responses: [uninitialized, refused, noResponse, winner, winner] }),
			cancelAfterRetry: await run({ choices: ['server', 'cancel', 'server'], retries: 1, responses: [uninitialized, { status: 500, body: { error: 'Reported by the server.' } }, uninitialized, uninitialized, { body: ready('adopted', true) }] }),
			replacement: await run({ choices: ['server', 'server'], responses: [uninitialized, { status: 500, body: { error: 'Reported by the server.' } }, uninitialized, { body: ready('adopted', true) }] }),
		}, {
			atStart: { log: ['/api/bootstrap', unreachable, ...tryAgain('unknown')], profiles: ['winner'], unusedResponses: 0 },
			whileSaving: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], ['POST /api/upload', { owner: 'owner', generation: 1, migration: browserMigration }], 'hide saving', unreachable, ...tryAgain('unknown'), 'already set up, choice failed', 'show waiting', '/api/bootstrap', 'hide waiting'],
				profiles: ['winner'],
				unusedResponses: 0,
			},
			whileWaiting: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], '/api/bootstrap', 'hide saving', unreachable, 'show waiting', '/api/bootstrap', 'hide waiting', 'already set up, choice refused', 'show waiting', '/api/bootstrap', 'hide waiting'],
				profiles: ['winner'],
				unusedResponses: 0,
			},
			cancelAfterRetry: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving', { error: 'Reported by the server.' }, 'show waiting', '/api/bootstrap', 'hide waiting', prompt, ...tryAgain('unchanged'), prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving'],
				profiles: ['adopted'],
				unusedResponses: 0,
			},
			replacement: {
				log: ['/api/bootstrap', prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving', { error: 'Reported by the server.' }, ...tryAgain('unknown'), prompt, 'show saving', ['POST /api/initialize', {}], 'hide saving'],
				profiles: ['adopted'],
				unusedResponses: 0,
			},
		});
	});

	test('does not blame another browser when the outcome of a failed choice is unknown', async () => {
		const lease = { owner: 'owner', generation: 1 };
		const failed = { status: 500, body: { error: 'Failed.' } };

		assert.deepStrictEqual(await run({ choices: ['migrate'], retries: 1, responses: [uninitialized, claimed, { body: { uploaded: true } }, failed, { body: ready('current') }, { body: ready('latest') }] }), {
			log: [
				'/api/bootstrap', prompt, 'show saving', ['POST /api/claim', {}], ['POST /api/upload', { ...lease, migration: browserMigration }], ['POST /api/commit', lease], 'hide saving',
				{ error: 'Failed.' }, 'show waiting', '/api/bootstrap', 'hide waiting', 'already set up, choice failed', 'show waiting', '/api/bootstrap', 'hide waiting',
			],
			profiles: ['latest'],
			unusedResponses: 0,
		});
	});

	/** Describes the dialog that is open and picks the button at the given index. */
	async function describeDialog<T>(choice: Promise<T>, pick: number) {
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
		const existing = 'This server and this browser both have user data. If you use browser data or start fresh, Hucode first moves the server\'s data to a dated folder in data/WebUser/backups, in the server data directory. The choice applies to every browser that uses this server.';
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
			await describeDialog(showHucodeWebUserDataPrompt(true, true), 0),
			await describeDialog(showHucodeWebUserDataPrompt(true, true), 1),
			await describeDialog(showHucodeWebUserDataPrompt(true, true), 2),
			await describeDialog(showHucodeWebUserDataPrompt(true, false), 3),
			await describeDialog(showHucodeWebUserDataPrompt(false, true), 0),
			await describeDialog(showHucodeWebUserDataPrompt(false, true), 1),
			await describeDialog(showHucodeWebUserDataPrompt(false, false), 2),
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

	test('explains why the server is already set up and offers to continue or cancel', async () => {
		const outcome = 'the old data is in a dated folder in data/WebUser/backups, in the server data directory. The user data in this browser was not changed.';
		const expected = { buttons: ['Continue', 'Cancel'], focused: 'Continue', closed: true };

		assert.deepStrictEqual([
			await describeDialog(showHucodeWebUserDataAlreadySetUp('refused'), 0),
			await describeDialog(showHucodeWebUserDataAlreadySetUp('failed'), 1),
		], [
			{
				...expected,
				label: 'Another browser or tab already set up this server',
				description: [`Setup finished there first, so Hucode will use the user data chosen there. If that choice replaced data on the server, ${outcome}`],
				choice: true,
			},
			{
				...expected,
				label: 'This server is already set up',
				description: [`Setup has finished, with your choice or with one made in another browser or tab. Hucode will use the user data that is on the server now. If setup replaced data on the server, ${outcome}`],
				choice: false,
			},
		]);
	});

	test('separates an error from the sentence that follows it', async () => {
		const expected = {
			label: 'Unable to open server user data',
			buttons: ['Retry', 'Cancel'],
			focused: 'Retry',
			closed: true,
		};

		assert.deepStrictEqual([
			await describeDialog(showHucodeWebUserDataError(new Error('The server failed.')), 0),
			await describeDialog(showHucodeWebUserDataError('Out of space'), 1),
		], [
			{ ...expected, description: ['The server failed. The user data in this browser was not changed.'], choice: true },
			{ ...expected, description: ['Out of space. The user data in this browser was not changed.'], choice: false },
		]);
	});

	test('says after a cancel what is known about the server and offers to try again', async () => {
		const expected = { label: 'Setup was cancelled', buttons: ['Try Again'], focused: 'Try Again', choice: undefined, closed: true };

		assert.deepStrictEqual([
			await describeDialog(showHucodeWebUserDataCancelled('unchanged'), 0),
			await describeDialog(showHucodeWebUserDataCancelled('alreadySetUp'), 0),
			await describeDialog(showHucodeWebUserDataCancelled('unknown'), 0),
		], [
			{ ...expected, description: ['Hucode has not started. Cancelling did not change any user data, in this browser or on the server. To continue with setup, try again. You can also close this page and come back later.'] },
			{ ...expected, label: 'Hucode was not started', description: ['This server is already set up. The user data in this browser was not changed. To use Hucode with the user data on the server, try again. You can also close this page and come back later.'] },
			{ ...expected, description: ['Hucode has not started. The user data in this browser was not changed, but setup may already have finished on the server. To check and continue, try again. You can also close this page and come back later.'] },
		]);
	});

	test('ignores Enter while it is still held down from the previous dialog', async () => {
		const cancelled = showHucodeWebUserDataCancelled('unchanged');
		const button = mainWindow.document.querySelector<HTMLButtonElement>('[role="dialog"] button')!;
		const isIgnored = (init: KeyboardEventInit) => !button.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
		const ignored = {
			heldEnter: isIgnored({ key: 'Enter', repeat: true }),
			enter: isIgnored({ key: 'Enter' }),
			heldTab: isIgnored({ key: 'Tab', repeat: true }),
		};
		button.click();
		await cancelled;

		assert.deepStrictEqual(ignored, { heldEnter: true, enter: false, heldTab: false });
	});

	test('shows a focused status without buttons until it is disposed', () => {
		const describeStatus = (kind: HucodeWebUserDataStatus) => {
			const status = showHucodeWebUserDataStatus(kind);
			const element = mainWindow.document.querySelector('[role="status"]')!;
			const shown = { text: element.textContent, buttons: element.querySelectorAll('button').length, focused: mainWindow.document.activeElement === element };
			status.dispose();
			return { ...shown, removed: !element.isConnected };
		};

		assert.deepStrictEqual([describeStatus('saving'), describeStatus('waiting')], [
			{ text: 'Setting up user data on the server. Keep this page open.', buttons: 0, focused: true, removed: true },
			{ text: 'Waiting for user data on the server. This can take a minute.', buttons: 0, focused: true, removed: true },
		]);
	});
});
