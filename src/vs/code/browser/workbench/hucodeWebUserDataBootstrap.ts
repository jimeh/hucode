/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../base/browser/window.js';
import { IDisposable, MutableDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { Schemas } from '../../../base/common/network.js';
import { URI, UriDto } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { readHucodeWebUserDataResponseError, readHucodeWebUserDataStore, runHucodeWebUserDataUploadWithLeaseRenewal } from '../../../platform/environment/browser/hucodeWebUserDataClient.js';
import { isAcceptedWebUserDataResponse, shouldMigrateWebUserDataFile, shouldMigrateWebUserDataState } from '../../../platform/environment/common/hucodeWebUserDataMigration.js';
import { IUserDataProfile } from '../../../platform/userDataProfile/common/userDataProfile.js';
import { IHucodeWebWorkbenchConfiguration } from '../../../platform/environment/common/hucodeWebConfiguration.js';
import { HucodeWebUserDataBootstrapResult, setHucodeWebUserDataBootstrapResult } from '../../../platform/environment/browser/hucodeWebUserDataBootstrapState.js';
import { getSingleFolderWorkspaceIdentifier, getWorkspaceIdentifier } from '../../../platform/workspaces/common/workspaceIdentifier.js';

const STATE_DATABASE_PREFIX = 'vscode-web-state-db-';
const STATE_STORE = 'ItemTable';
const USER_DATA_DATABASE = 'vscode-web-db';
const USER_DATA_STORE = 'vscode-userdata-store';
const DIALOG_TITLE_ID = 'hucode-web-user-data-dialog-title';
const DIALOG_MESSAGE_ID = 'hucode-web-user-data-dialog-message';

/**
 * Initializes or migrates the authoritative server namespace before normal workbench services start.
 */
export async function bootstrapHucodeWebUserData(
	config: IHucodeWebWorkbenchConfiguration,
): Promise<void> {
	const api = config.hucodeWebUserDataApi;
	const configuredUserHome = config.hucodeWebUserDataHome;
	if (!api || !configuredUserHome) {
		throw new Error('Server user-data configuration is incomplete.');
	}
	const userHome = URI.revive(configuredUserHome);
	if (!userHome.scheme || !userHome.authority) {
		throw new Error('Server user-data configuration is incomplete.');
	}

	setHucodeWebUserDataBootstrapResult(await setUpHucodeWebUserData(api, userHome, {
		fetch: (url, init) => mainWindow.fetch(url, init),
		collectMigration: () => collectBrowserMigration(config),
		waitToCheckAgain: () => new Promise(resolve => setTimeout(resolve, 750)),
		showPrompt: showHucodeWebUserDataPrompt,
		showStatus: showHucodeWebUserDataStatus,
		showAlreadySetUp: showHucodeWebUserDataAlreadySetUp,
		showError: showHucodeWebUserDataError,
		showCancelled: showHucodeWebUserDataCancelled,
	}));
}

/** What {@link setUpHucodeWebUserData} needs from the browser and the user. */
export interface HucodeWebUserDataSetupHost {
	fetch(url: string, init: RequestInit): Promise<Response>;
	collectMigration(): Promise<HucodeBrowserMigration>;
	/** Resolves when it is time to ask the server again whether another browser's setup has finished. */
	waitToCheckAgain(): Promise<void>;
	showPrompt(hasServerData: boolean, workspaceInventoryComplete: boolean): Promise<HucodeWebUserDataChoice>;
	/** Says what setup is doing, until the result is disposed. */
	showStatus(status: HucodeWebUserDataStatus): IDisposable;
	/**
	 * Says that the server is set up although the user's choice was refused, or
	 * failed so that its outcome is unknown. Resolves to whether to continue.
	 */
	showAlreadySetUp(outcome: 'refused' | 'failed'): Promise<boolean>;
	/** Resolves to whether the user wants to retry. */
	showError(error: unknown): Promise<boolean>;
	/** Says that the user cancelled. Resolves when the user wants to try again. */
	showCancelled(serverState: HucodeWebUserDataCancelledServerState): Promise<void>;
}

/**
 * What is known about the server when the user cancels. `unchanged` covers only
 * the cancel itself, because an earlier choice that failed, or another browser,
 * can have changed data there. After an error, setup may have finished there.
 */
export type HucodeWebUserDataCancelledServerState = 'unchanged' | 'alreadySetUp' | 'unknown';

/** The user data to start with, or `cancel` to leave the server as it is and not start for now. */
export type HucodeWebUserDataChoice = 'server' | 'migrate' | 'fresh' | 'cancel';

/** `saving` while the user's choice is carried out, `waiting` for the server or another browser's setup. */
export type HucodeWebUserDataStatus = 'saving' | 'waiting';

/**
 * Settles which user data the server uses, asking the user only when this
 * browser has data of its own. The server decides which browser wins: a refused
 * request reads the server's state again and starts from that, after telling the
 * user when they had made a choice. After a cancel, nothing happens until the
 * user tries again.
 */
export async function setUpHucodeWebUserData(
	api: string,
	userHome: URI,
	host: HucodeWebUserDataSetupHost,
): Promise<HucodeWebUserDataBootstrapResult> {
	const post = <T>(operation: string, body: object, allowConflict = false, signal?: AbortSignal) =>
		requestJson<T>(host, `${api}/${operation}`, { method: 'POST', body: JSON.stringify(body), signal }, allowConflict);

	const statusDisplay = new MutableDisposable<IDisposable>();
	let shownStatus: HucodeWebUserDataStatus | undefined;
	const showStatus = (status: HucodeWebUserDataStatus | undefined) => {
		if (shownStatus !== status) {
			shownStatus = status;
			statusDisplay.value = status && host.showStatus(status);
		}
	};
	const waitToTryAgain = async (serverState: HucodeWebUserDataCancelledServerState) => {
		showStatus(undefined);
		await host.showCancelled(serverState);
		showStatus('waiting');
	};
	/**
	 * What became of the user's latest choice while it has not succeeded. A
	 * failed one may still have taken effect: the reply can get lost, and the
	 * server can finish an interrupted replacement later. One that the user put
	 * off counts as refused if another browser sets the server up first.
	 */
	let choiceOutcome: 'refused' | 'failed' | undefined;
	try {
		for (; ;) {
			try {
				const status = await requestJson<BootstrapStatus>(host, `${api}/bootstrap`);
				if (status.state === 'ready') {
					if (!choiceOutcome) {
						return toBootstrapResult(status.profiles ?? [], userHome);
					}
					showStatus(undefined);
					if (!await host.showAlreadySetUp(choiceOutcome)) {
						// Keeps the outcome, so that trying again does not start without asking.
						await waitToTryAgain('alreadySetUp');
						continue;
					}
					// Another browser may have changed the profiles in the meantime.
					choiceOutcome = undefined;
					showStatus('waiting');
					continue;
				}
				if (status.state === 'staging') {
					showStatus('waiting');
					await host.waitToCheckAgain();
					continue;
				}

				const migration = await host.collectMigration();
				const askUser = hasMeaningfulData(migration);
				let choice: HucodeWebUserDataChoice = 'server';
				choiceOutcome = undefined;
				if (askUser) {
					showStatus(undefined);
					choice = await host.showPrompt(status.hasExistingData === true, migration.workspaceInventoryComplete);
					if (choice === 'cancel') {
						choiceOutcome = 'refused';
						await waitToTryAgain('unchanged');
						continue;
					}
					choiceOutcome = 'failed';
					showStatus('saving');
				}
				if (choice === 'server') {
					const initialized = await post<CommitResult>('initialize', {}, true);
					if (initialized.committed && initialized.profiles) {
						return toBootstrapResult(initialized.profiles, userHome);
					}
					choiceOutcome = askUser ? 'refused' : undefined;
					continue;
				}

				const claim = await post<ClaimResult>('claim', {}, true);
				if (!claim.claimed || !claim.owner) {
					choiceOutcome = askUser ? 'refused' : undefined;
					continue;
				}
				const lease = { owner: claim.owner, generation: claim.generation };
				await runHucodeWebUserDataUploadWithLeaseRenewal(
					signal => post('upload', { ...lease, migration: choice === 'fresh' ? EMPTY_MIGRATION : migration }, false, signal),
					() => post('renew', lease),
					(callback, delay) => mainWindow.setInterval(callback, delay),
					timer => mainWindow.clearInterval(timer),
				);
				const committed = await post<CommitResult>('commit', lease, true);
				if (committed.committed && committed.profiles) {
					return toBootstrapResult(committed.profiles, userHome);
				}
				choiceOutcome = askUser ? 'refused' : undefined;
			} catch (error) {
				showStatus(undefined);
				if (await host.showError(error)) {
					showStatus('waiting');
				} else {
					await waitToTryAgain('unknown');
				}
			}
		}
	} finally {
		statusDisplay.dispose();
	}
}

interface BootstrapStatus {
	readonly state?: 'uninitialized' | 'staging' | 'ready';
	readonly generation: number;
	readonly profiles?: readonly UriDto<IUserDataProfile>[];
	/** Whether an uninitialized server already holds user data. */
	readonly hasExistingData?: boolean;
}

/** The answer to `initialize` and `commit`. Without `committed`, any profiles are those of another browser's setup. */
interface CommitResult {
	readonly committed: boolean;
	readonly profiles?: readonly UriDto<IUserDataProfile>[];
}

interface ClaimResult {
	readonly claimed: boolean;
	readonly owner?: string;
	readonly generation: number;
}

/** The user data of this browser that can be copied to the server. */
export interface HucodeBrowserMigration {
	readonly files: readonly { readonly path: string; readonly contents: string }[];
	readonly profiles: readonly { readonly id: string; readonly name: string; readonly icon?: string; readonly useDefaultFlags?: object }[];
	readonly associations: object;
	readonly state: readonly { readonly id: string; readonly items: readonly [string, string][] }[];
	readonly workspaceInventoryComplete: boolean;
}

/** Uploaded when the user starts fresh, so that the server ends up without user data. */
const EMPTY_MIGRATION: HucodeBrowserMigration = { files: [], profiles: [], associations: {}, state: [], workspaceInventoryComplete: true };

async function collectBrowserMigration(config: IHucodeWebWorkbenchConfiguration): Promise<HucodeBrowserMigration> {
	const [files, stateResult] = await Promise.all([collectUserDataFiles(), collectStateDatabases(currentWorkspaceStorageId(config))]);
	const profiles = parseStoredProfiles();
	const associations = parseLocalStorageObject('profileAssociations');
	return { files, profiles, associations, state: stateResult.state, workspaceInventoryComplete: stateResult.workspaceInventoryComplete };
}

function hasMeaningfulData(migration: HucodeBrowserMigration): boolean {
	return migration.files.length > 0 || migration.profiles.length > 0 || migration.state.some(database => database.items.length > 0) || hasNestedValue(migration.associations);
}

function hasNestedValue(value: unknown): boolean {
	if (!value || typeof value !== 'object') {
		return false;
	}
	return Object.values(value).some(entry => typeof entry === 'object' ? hasNestedValue(entry) : entry !== undefined);
}

async function collectUserDataFiles(): Promise<{ path: string; contents: string }[]> {
	const names = await databaseNames();
	if (names && !names.includes(USER_DATA_DATABASE)) {
		return [];
	}
	const database = await openExistingDatabase(USER_DATA_DATABASE);
	if (!database) {
		return [];
	}
	try {
		if (!database.objectStoreNames.contains(USER_DATA_STORE)) {
			return [];
		}
		const transaction = database.transaction(USER_DATA_STORE, 'readonly');
		const store = transaction.objectStore(USER_DATA_STORE);
		const entries = await readHucodeWebUserDataStore(store);
		const files: { path: string; contents: string }[] = [];
		for (const [key, value] of entries) {
			const path = String(key);
			if (!shouldMigrateWebUserDataFile(path)) {
				continue;
			}
			const bytes = value instanceof Uint8Array ? value : typeof value === 'string' ? new TextEncoder().encode(value) : undefined;
			if (bytes) {
				files.push({ path, contents: bytesToBase64(bytes) });
			}
		}
		return files;
	} finally {
		database.close();
	}
}

async function collectStateDatabases(currentWorkspaceId: string | undefined): Promise<{
	state: { id: string; items: [string, string][] }[];
	workspaceInventoryComplete: boolean;
}> {
	const names = await databaseNames();
	const candidates = names?.filter(name => name.startsWith(STATE_DATABASE_PREFIX)) ?? [
		`${STATE_DATABASE_PREFIX}global`,
		`${STATE_DATABASE_PREFIX}global-shared`,
		...parseStoredProfiles().map(profile => `${STATE_DATABASE_PREFIX}global-${profile.id}`),
		...(currentWorkspaceId ? [`${STATE_DATABASE_PREFIX}${currentWorkspaceId}`] : []),
	];
	const result: { id: string; items: [string, string][] }[] = [];
	for (const name of candidates) {
		const database = await openExistingDatabase(name);
		if (!database) {
			continue;
		}
		try {
			if (!database.objectStoreNames.contains(STATE_STORE)) {
				continue;
			}
			const store = database.transaction(STATE_STORE, 'readonly').objectStore(STATE_STORE);
			const entries = await readHucodeWebUserDataStore(store);
			const items: [string, string][] = [];
			for (const [rawKey, value] of entries) {
				const key = String(rawKey);
				if (shouldMigrateWebUserDataState(key, value)) {
					items.push([key, value]);
				}
			}
			result.push({ id: name.slice(STATE_DATABASE_PREFIX.length), items });
		} finally {
			database.close();
		}
	}
	return { state: result, workspaceInventoryComplete: names !== undefined };
}

function currentWorkspaceStorageId(config: IHucodeWebWorkbenchConfiguration): string | undefined {
	const workbenchConfig = config as IHucodeWebWorkbenchConfiguration & {
		readonly folderUri?: UriDto<URI>;
		readonly workspaceUri?: UriDto<URI>;
	};
	if (workbenchConfig.folderUri) {
		return getSingleFolderWorkspaceIdentifier(URI.revive(workbenchConfig.folderUri)).id;
	}
	if (workbenchConfig.workspaceUri) {
		return getWorkspaceIdentifier(URI.revive(workbenchConfig.workspaceUri)).id;
	}
	return undefined;
}

function parseStoredProfiles(): { id: string; name: string; icon?: string; useDefaultFlags?: object }[] {
	const profiles = parseLocalStorageArray('userDataProfiles');
	return profiles.flatMap(profile => {
		try {
			const rawLocation = (profile as { location?: UriDto<URI> }).location;
			if (!rawLocation) {
				return [];
			}
			const location = URI.revive(rawLocation);
			const id = location.path.split('/').filter(Boolean).at(-1);
			const name = (profile as { name?: unknown }).name;
			return id && typeof name === 'string' ? [{
				id,
				name,
				icon: typeof (profile as { icon?: unknown }).icon === 'string' ? (profile as { icon: string }).icon : undefined,
				useDefaultFlags: (profile as { useDefaultFlags?: object }).useDefaultFlags,
			}] : [];
		} catch {
			return [];
		}
	});
}

function parseLocalStorageArray(key: string): unknown[] {
	try {
		const value = mainWindow.localStorage.getItem(key);
		const parsed = value ? JSON.parse(value) : [];
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function parseLocalStorageObject(key: string): Record<string, unknown> {
	try {
		const value = mainWindow.localStorage.getItem(key);
		const parsed = value ? JSON.parse(value) : {};
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

async function databaseNames(): Promise<string[] | undefined> {
	const factory = mainWindow.indexedDB as IDBFactory & { databases?: () => Promise<readonly { name?: string }[]> };
	return factory.databases ? (await factory.databases()).flatMap(database => database.name ? [database.name] : []) : undefined;
}

function openExistingDatabase(name: string): Promise<IDBDatabase | undefined> {
	return new Promise((resolve, reject) => {
		const request = mainWindow.indexedDB.open(name);
		let absent = false;
		request.onupgradeneeded = event => {
			if (event.oldVersion === 0) {
				absent = true;
				request.transaction?.abort();
			}
		};
		request.onerror = () => absent ? resolve(undefined) : reject(request.error);
		request.onsuccess = () => {
			if (absent) {
				request.result.close();
				resolve(undefined);
			} else {
				resolve(request.result);
			}
		};
	});
}

function bytesToBase64(value: Uint8Array): string {
	let binary = '';
	for (let offset = 0; offset < value.byteLength; offset += 0x8000) {
		binary += String.fromCharCode(...value.subarray(offset, offset + 0x8000));
	}
	return mainWindow.btoa(binary);
}

async function requestJson<T>(host: HucodeWebUserDataSetupHost, url: string, init?: RequestInit, allowConflict = false): Promise<T> {
	let response: Response;
	try {
		response = await host.fetch(url, {
			credentials: 'same-origin',
			headers: { 'Content-Type': 'application/json' },
			...init,
		});
	} catch (error) {
		// The server may have received the request, so this must not say that nothing changed.
		throw new Error(localize('hucode web user data unreachable error', "Unable to reach the server. Check that it is running, then retry."), { cause: error });
	}
	if (!isAcceptedWebUserDataResponse(response.ok, response.status, allowConflict)) {
		throw new Error(await readHucodeWebUserDataResponseError(response, localize('hucode web user data request error', "User-data server returned HTTP {0}.", response.status)));
	}
	return await response.json() as T;
}

function toBootstrapResult(profiles: readonly UriDto<IUserDataProfile>[], home: URI): HucodeWebUserDataBootstrapResult {
	return { profiles: profiles.map(profile => toHucodeRemoteUserDataProfile(profile, home)), profilesHome: home.with({ path: `${home.path}/profiles` }) };
}

export function toHucodeRemoteUserDataProfile(profile: UriDto<IUserDataProfile>, home: URI): UriDto<IUserDataProfile> {
	const remote = (value: unknown) => URI.revive(value as never).with({ scheme: home.scheme, authority: home.authority });
	return {
		...profile,
		location: remote(profile.location),
		globalStorageHome: remote(profile.globalStorageHome),
		settingsResource: remote(profile.settingsResource),
		keybindingsResource: remote(profile.keybindingsResource),
		tasksResource: remote(profile.tasksResource),
		snippetsHome: remote(profile.snippetsHome),
		promptsHome: remote(profile.promptsHome),
		extensionsResource: remote(profile.extensionsResource),
		mcpResource: remote(profile.mcpResource),
		languageModelsResource: remote(profile.languageModelsResource),
		cacheHome: remote(profile.cacheHome),
		agentPluginsHome: remote(profile.agentPluginsHome),
		// Folders on the server get its current address. That includes those that
		// a browser saved while the server had another one. An association can
		// also hold an address that cannot have an authority: Omni used to open
		// `c:\repo` as one with the scheme `c`.
		workspaces: profile.workspaces
			?.map(workspace => URI.revive(workspace))
			.map(workspace =>
				workspace.scheme === Schemas.file ||
					workspace.scheme === Schemas.vscodeRemote
					? remote(workspace)
					: workspace),
	};
}

/**
 * Asks which user data to use. When the server already holds data, using it is
 * offered first, and the text says what happens to it otherwise.
 */
export function showHucodeWebUserDataPrompt(hasServerData: boolean, workspaceInventoryComplete: boolean): Promise<HucodeWebUserDataChoice> {
	const browserChoices: readonly (readonly [string, HucodeWebUserDataChoice])[] = [
		[localize('hucode web user data migrate action', "Use Browser Data"), 'migrate'],
		[localize('hucode web user data fresh action', "Start Fresh on Server"), 'fresh'],
		[localize('hucode web user data cancel migration action', "Cancel"), 'cancel'],
	];
	if (hasServerData) {
		return showBootstrapDialog<HucodeWebUserDataChoice>(
			localize('hucode web user data existing title', "Which user data should Hucode use?"),
			[
				localize('hucode web user data existing message', "This server and this browser both have user data. If you use browser data or start fresh, Hucode first moves the server's data to a dated folder in data/WebUser/backups, in the server data directory. The choice applies to every browser that uses this server."),
				workspaceInventoryComplete
					? localize('hucode web user data existing browser message', "Your browser copy is kept, and secrets and sign-ins stay in this browser.")
					: localize('hucode web user data existing incomplete browser message', "Your browser copy is kept, and secrets and sign-ins stay in this browser. This browser cannot list older workspace databases, so inactive workspace state will remain only in this browser."),
			],
			[
				[localize('hucode web user data server action', "Use Server Data"), 'server'],
				...browserChoices,
			],
		);
	}
	return showBootstrapDialog(
		localize('hucode web user data migration title', "Move browser data to this Hucode server?"),
		[workspaceInventoryComplete
			? localize('hucode web user data migration message', "Your settings, keybindings, profiles, and workbench state can be copied to the server. Secrets and sign-ins stay in this browser, and the browser copy is kept.")
			: localize('hucode web user data incomplete migration message', "Your settings, keybindings, profiles, and workbench state can be copied to the server. Secrets and sign-ins stay in this browser, and the browser copy is kept. This browser cannot list older workspace databases, so inactive workspace state will remain only in this browser.")],
		browserChoices,
	);
}

/** Says what setup is doing. It has no buttons, so only disposing the result removes it. */
export function showHucodeWebUserDataStatus(status: HucodeWebUserDataStatus): IDisposable {
	const { overlay } = createBootstrapOverlay('status', [
		status === 'saving'
			? localize('hucode web user data saving status', "Setting up user data on the server. Keep this page open.")
			: localize('hucode web user data waiting status', "Waiting for user data on the server. This can take a minute."),
	]);
	// Focus reads the text out, and does not drop to the page when a dialog closes.
	overlay.tabIndex = -1;
	overlay.style.outline = 'none';
	mainWindow.document.body.append(overlay);
	overlay.focus();
	return toDisposable(() => overlay.remove());
}

/** Says that the server was set up, perhaps not with the user's choice. Resolves to whether to continue with its data. */
export function showHucodeWebUserDataAlreadySetUp(outcome: 'refused' | 'failed'): Promise<boolean> {
	return showBootstrapDialog(
		outcome === 'refused'
			? localize('hucode web user data lost race title', "Another browser or tab already set up this server")
			: localize('hucode web user data set up after failure title', "This server is already set up"),
		[outcome === 'refused'
			? localize('hucode web user data lost race message', "Setup finished there first, so Hucode will use the user data chosen there. If that choice replaced data on the server, the old data is in a dated folder in data/WebUser/backups, in the server data directory. The user data in this browser was not changed.")
			: localize('hucode web user data set up after failure message', "Setup has finished, with your choice or with one made in another browser or tab. Hucode will use the user data that is on the server now. If setup replaced data on the server, the old data is in a dated folder in data/WebUser/backups, in the server data directory. The user data in this browser was not changed.")],
		[
			[localize('hucode web user data continue action', "Continue"), true],
			[localize('hucode web user data cancel lost race action', "Cancel"), false],
		],
	);
}

/** Reports a failure. Resolves to whether to retry. */
export function showHucodeWebUserDataError(error: unknown): Promise<boolean> {
	const message = (error instanceof Error ? error.message : String(error)).trimEnd();
	return showBootstrapDialog(
		localize('hucode web user data error title', "Unable to open server user data"),
		[/[.!?]$/.test(message)
			? localize('hucode web user data error message', "{0} The user data in this browser was not changed.", message)
			: localize('hucode web user data unpunctuated error message', "{0}. The user data in this browser was not changed.", message)],
		[
			[localize('hucode web user data retry action', "Retry"), true],
			[localize('hucode web user data cancel error action', "Cancel"), false],
		],
	);
}

/** Says that Hucode did not start because the user cancelled. Resolves when the user wants to try again. */
export function showHucodeWebUserDataCancelled(serverState: HucodeWebUserDataCancelledServerState): Promise<void> {
	return showBootstrapDialog(
		serverState === 'alreadySetUp'
			? localize('hucode web user data not started title', "Hucode was not started")
			: localize('hucode web user data cancelled title', "Setup was cancelled"),
		[getCancelledMessage(serverState)],
		[[localize('hucode web user data try again action', "Try Again"), undefined]],
	);
}

function getCancelledMessage(serverState: HucodeWebUserDataCancelledServerState): string {
	switch (serverState) {
		case 'unchanged': return localize('hucode web user data cancelled message', "Hucode has not started. Cancelling did not change any user data, in this browser or on the server. To continue with setup, try again. You can also close this page and come back later.");
		case 'alreadySetUp': return localize('hucode web user data not started message', "This server is already set up. The user data in this browser was not changed. To use Hucode with the user data on the server, try again. You can also close this page and come back later.");
		case 'unknown': return localize('hucode web user data cancelled after error message', "Hucode has not started. The user data in this browser was not changed, but setup may already have finished on the server. To check and continue, try again. You can also close this page and come back later.");
	}
}

function showBootstrapDialog<T>(title: string, paragraphs: readonly string[], choices: readonly (readonly [string, T])[]): Promise<T> {
	return new Promise(resolve => {
		const { overlay, panel, message } = createBootstrapOverlay('dialog', paragraphs);
		overlay.setAttribute('aria-modal', 'true');
		overlay.setAttribute('aria-labelledby', DIALOG_TITLE_ID);
		overlay.setAttribute('aria-describedby', DIALOG_MESSAGE_ID);
		// A key held down in the previous dialog must not also answer this one.
		overlay.onkeydown = event => {
			if (event.repeat && event.key === 'Enter') {
				event.preventDefault();
			}
		};
		const heading = mainWindow.document.createElement('h1');
		heading.style.fontSize = '20px';
		heading.id = DIALOG_TITLE_ID;
		heading.textContent = title;
		message.id = DIALOG_MESSAGE_ID;
		panel.prepend(heading);
		let firstButton: HTMLButtonElement | undefined;
		for (const [label, value] of choices) {
			const button = mainWindow.document.createElement('button');
			firstButton ??= button;
			button.textContent = label;
			button.style.cssText = 'margin:12px 8px 0 0;padding:7px 12px';
			button.onclick = () => { overlay.remove(); resolve(value); };
			panel.append(button);
		}
		mainWindow.document.body.append(overlay);
		firstButton?.focus();
	});
}

/** Creates the page-filling overlay that setup uses while no workbench exists. */
function createBootstrapOverlay(role: 'dialog' | 'status', paragraphs: readonly string[]): { overlay: HTMLElement; panel: HTMLElement; message: HTMLElement } {
	const overlay = mainWindow.document.createElement('div');
	overlay.setAttribute('role', role);
	overlay.style.cssText = 'position:fixed;inset:0;display:flex;overflow:auto;background:#1e1e1e;color:#fff;font:13px sans-serif;z-index:2147483647';
	const panel = mainWindow.document.createElement('div');
	// Auto margins centre the panel, and unlike centred alignment they keep all of it in reach when it has to scroll.
	panel.style.cssText = 'max-width:560px;margin:auto;padding:24px;border:1px solid #555;background:#252526';
	const message = mainWindow.document.createElement('div');
	for (const text of paragraphs) {
		const paragraph = mainWindow.document.createElement('p');
		paragraph.textContent = text;
		message.append(paragraph);
	}
	panel.append(message);
	overlay.append(panel);
	return { overlay, panel, message };
}
