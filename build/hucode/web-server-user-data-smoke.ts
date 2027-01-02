/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFile, spawn, type ChildProcess } from 'child_process';
import { promises as fs } from 'fs';
import { createServer } from 'net';
import os from 'os';
import path from 'path';
import { parseArgs, promisify } from 'util';
import {
	chromium,
	type Browser,
	type BrowserContext,
	type ConsoleMessage,
	type Dialog,
	type Frame,
	type Locator,
	type Page,
	type Request,
	type Response,
} from '@playwright/test';
import { fileURLToPath } from 'url';
import { stopWindowsProcessTree } from './desktop-omni-smoke-platform.ts';
import {
	assertHostedWorkbenchSmokeCommandVisible,
	hostedWorkbenchSmokeCommands,
	openHostedWorkbenchSmokeFile,
	readOmniWorkbenchSmokeRows,
	replaceHostedWorkbenchSmokeEditorContents,
	runHostedWorkbenchClipboardBridgeSmoke,
	runHostedWorkbenchSmokeCommand,
	waitForHostedWorkbenchSmokeEditorContents,
	waitForHostedWorkbenchSmokeSurfaceFocus,
	waitForOmniProjectsSmokeSurfaceFocus,
	waitForOmniProjectsSidebarVisibility,
} from './omni-hosted-command-smoke.ts';
import { assertOmniLandingSmokeState } from './omni-landing-smoke.ts';
import { waitForHostedWorkbenchSmokeBackup } from './omni-unsaved-edits-smoke.ts';
import {
	assertHostedSurfacesKeepWindowCenter,
	assertNoOffCenterWebFrame,
	toggleProjectsSidebarKeepingFocus,
} from './omni-window-center-smoke.ts';
import {
	findServiceRegistrationErrors,
	isServiceRegistrationError,
} from './service-registration-smoke.ts';

// A healthy run has taken close to 300 seconds on a slow CI runner. Leaves room
// for a slower one and a hosted load watchdog recovery, within the CI job limit.
const timeoutMs = 600_000;
// The shell replaces a hosted iframe that has not connected after 30 seconds,
// up to twice, so a state phase must outlast two deadlines plus a healthy load.
// Page loads share this limit, so that one that hangs fails long before the run.
const loadPhaseTimeoutMs = 100_000;
const pollIntervalMs = 100;
const maximumLogLength = 64 * 1024;
// The command palette takes longer than the delay of a regular backup, so a
// reload that has to protect an edit comes from a key.
const unsavedEditReloads = [
	{
		key: 'F8',
		command: 'workbench.action.omniWindow.reloadWorkspace',
		text: 'typed-right-before-the-omni-reload',
	},
	{
		key: 'F9',
		command: 'workbench.action.reloadWindow',
		text: 'typed-right-before-the-window-reload',
	},
] as const;
// How often to load a page whose scripts the browser aborts.
const maximumPageLoads = 3;
const pageReloadText = 'typed-before-the-page-reload';
const windowsUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
	'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const omniWorkbenchSelector = '.monaco-workbench.hucode-omni-workbench';
const smokeArtifactRoot = path.join(
	'.build',
	'hucode-smoke-artifacts'
);
const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..'
);

interface IServerLaunch {
	readonly child: ChildProcess;
	readonly url: string;
	readonly getOutput: () => string;
	readonly getSpawnError: () => Error | undefined;
}

interface IMixinTargetSnapshot {
	readonly targetPath: string;
	readonly contents: Buffer | undefined;
}

/**
 * Runs a browser smoke test for the server-authoritative user-data Omni shell.
 *
 * @param serverRoot - Directory of a packaged server to test. Without it, the
 * smoke starts the server from the compiled sources in this repository.
 */
export async function runWebServerUserDataSmoke(
	serverRoot?: string
): Promise<void> {
	// Only the wrapper that runs the sources stages the mixin.
	const mixinSnapshot = serverRoot ? [] : await snapshotMixinTargets();
	// Git reports the real path of a worktree, and rows are matched by path. The
	// shell writes a drive letter in lower case.
	const temporaryRoot = (await fs.realpath(await fs.mkdtemp(
		path.join(os.tmpdir(), 'hucode-web-server-user-data-smoke-')
	))).replace(/^[A-Z]:/, drive => drive.toLowerCase());
	const serverDataDir = path.join(temporaryRoot, 'server-data');
	const alphaPath = path.join(temporaryRoot, 'Alpha');
	const bravoPath = path.join(temporaryRoot, 'Bravo');
	const charliePath = path.join(temporaryRoot, 'Charlie');
	const deltaPath = path.join(temporaryRoot, 'Delta');
	const upperEchoPath = path.join(temporaryRoot, 'Echo');
	const lowerEchoPath = path.join(temporaryRoot, 'echo');
	const bridgeFileName = 'omni-bridge-smoke.txt';
	let launch: IServerLaunch | undefined;
	let browser: Browser | undefined;
	let page: Page | undefined;
	let failure: Error | undefined;
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	const failedRequests: string[] = [];
	const projectEventStreamUrls = new Set<string>();
	let targetInventory = '<not collected>';
	let screenshotPath: string | undefined;
	let phase = 'preparing the folders';
	const startedAt = Date.now();
	const elapsed = (): string =>
		`[${((Date.now() - startedAt) / 1000).toFixed(1)}s]`;
	const beginPhase = (name: string): void => {
		phase = name;
		console.log(`${elapsed()} ${name}`);
	};

	try {
		await Promise.all([
			fs.mkdir(alphaPath, { recursive: true }),
			fs.mkdir(bravoPath, { recursive: true }),
			fs.mkdir(charliePath, { recursive: true }),
			fs.mkdir(deltaPath, { recursive: true }),
			fs.mkdir(upperEchoPath, { recursive: true }),
			fs.mkdir(lowerEchoPath, { recursive: true }),
		]);
		await Promise.all([alphaPath, charliePath, deltaPath].map(folderPath =>
			fs.writeFile(
				path.join(folderPath, bridgeFileName),
				'omni bridge smoke fixture'
			)
		));
		await createGitRepository(deltaPath);
		await prepareUnsavedEditFixture(serverDataDir, alphaPath);
		beginPhase('starting the server');
		const port = await getAvailablePort();
		launch = launchServer(serverDataDir, port, serverRoot);
		const deadline = Date.now() + timeoutMs;
		// The server command compiles first when there is no output yet, so only
		// the overall deadline limits this wait.
		await waitForServer(launch, deadline);

		beginPhase('loading the shell');
		browser = await chromium.launch({
			executablePath: chromium.executablePath(),
			headless: true,
		});
		const context = await browser.newContext();
		// A page whose scripts the browser aborts logs nothing by itself.
		context.on('requestfailed', request => failedRequests.push(
			`${elapsed()} ${request.failure()?.errorText} ${request.url()}`
		));
		page = await context.newPage();
		await page.context().grantPermissions(
			['clipboard-read', 'clipboard-write'],
			{ origin: new URL(launch.url).origin }
		);
		page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
		page.on('console', message => recordConsoleError(message, consoleErrors));
		page.on('request', request => {
			const url = new URL(request.url());
			if (request.method() === 'GET' &&
				getVersionedHucodeEndpointPath(url.pathname)?.startsWith(
					'/_hucode/projects/events/'
				)) {
				projectEventStreamUrls.add(url.href);
			}
		});
		const bootstrapResponse = observeServerUserDataBootstrap(page, deadline);
		const readiness = Promise.all([
			bootstrapResponse,
			page.waitForSelector(omniWorkbenchSelector, {
				state: 'visible',
				timeout: loadTimeout(deadline),
			}),
		]);
		void readiness.catch(() => undefined);

		await page.goto(launch.url, {
			waitUntil: 'domcontentloaded',
			timeout: loadTimeout(deadline),
		});
		const [bootstrap] = await readiness;
		await waitForWebSmokeTestDriver(page, deadline);
		await assertOmniLandingSmokeState(
			page,
			'first-workbench',
			commandTimeout(deadline)
		);
		beginPhase('opening two folders');
		await openWorkspaceThroughSmokeDriver(page, alphaPath, deadline);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
		]);
		await assertOmniLandingSmokeState(
			page,
			'hidden',
			commandTimeout(deadline)
		);
		await openWorkspaceThroughSmokeDriver(page, bravoPath, deadline);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'loaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);

		beginPhase('switching and focusing workbenches');
		let hostedFrame = await waitForHostedFrame(page, bravoPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.switchWorkbench,
			commandTimeout(deadline),
			{ selectionLabel: 'Alpha' }
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);
		hostedFrame = await waitForHostedFrame(page, alphaPath, deadline);
		await assertHostedWorkbenchSmokeCommandVisible(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.webHostedFocusWorkbench,
			commandTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.webHostedFocusProjects,
			commandTimeout(deadline)
		);
		await waitForOmniProjectsSmokeSurfaceFocus(
			page,
			commandTimeout(deadline)
		);
		await focusWorkspaceThroughSmokeDriver(page, deadline);
		await waitForHostedWorkbenchSmokeSurfaceFocus(
			hostedFrame,
			commandTimeout(deadline)
		);
		beginPhase('using the clipboard between the shell and a file');
		await runHostedWorkbenchClipboardBridgeSmoke({
			keyboardPage: page,
			shellPage: page,
			surface: hostedFrame,
			fileName: bridgeFileName,
			timeoutMs: commandTimeout(deadline),
			readClipboardText: () => page!.evaluate(() => (
				globalThis as unknown as {
					readonly navigator: {
						readonly clipboard: { readText(): Promise<string> };
					};
				}
			).navigator.clipboard.readText()),
			writeClipboardText: text => page!.evaluate(value => (
				globalThis as unknown as {
					readonly navigator: {
						readonly clipboard: {
							writeText(text: string): Promise<void>;
						};
					};
				}
			).navigator.clipboard.writeText(value), text),
			readSavedFileText: () => fs.readFile(
				path.join(alphaPath, bridgeFileName),
				'utf8'
			),
		});
		beginPhase('toggling Projects and centering controls');
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			commandTimeout(deadline)
		);
		await waitForOmniProjectsSidebarVisibility(
			page,
			false,
			commandTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			commandTimeout(deadline)
		);
		await waitForOmniProjectsSidebarVisibility(
			page,
			true,
			commandTimeout(deadline)
		);
		await assertHostedWindowCenter(
			page,
			hostedFrame,
			alphaPath,
			bravoPath,
			deadline
		);

		beginPhase('navigating between loaded workbenches');
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.previousLoaded,
			commandTimeout(deadline)
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'loaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);

		hostedFrame = await waitForHostedFrame(page, bravoPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.nextLoaded,
			commandTimeout(deadline)
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);

		hostedFrame = await waitForHostedFrame(page, alphaPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.lastActive,
			commandTimeout(deadline)
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'loaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);

		hostedFrame = await waitForHostedFrame(page, bravoPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.quickSwitchLoaded,
			commandTimeout(deadline),
			{ selectionLabel: 'Alpha' }
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);

		beginPhase('unloading, reopening and reloading a workbench');
		hostedFrame = await waitForHostedFrame(page, alphaPath, deadline);
		await assertHostedWorkbenchSmokeCommandVisible(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			commandTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			commandTimeout(deadline),
			{ surfaceMayClose: true }
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'unloaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);

		await openWorkspaceThroughSmokeDriver(page, alphaPath, deadline);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);
		const beforeReload = await waitForHostedFrame(page, alphaPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			beforeReload,
			hostedWorkbenchSmokeCommands.reloadWeb,
			commandTimeout(deadline),
			{ surfaceMayClose: true }
		);
		// The rows already show this state before the reload, and the command
		// can return before the shell marks Alpha loading. The shell detaches
		// the old frame only after that, so wait for it before the state.
		await waitForFrameDetached(
			beforeReload,
			commandTimeout(deadline),
			'the pre-reload Alpha frame'
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);
		// Resolve the frame only once Alpha is ready: a load watchdog
		// replacement can discard the first frame created by the reload.
		const afterReload = await waitForHostedFrame(
			page,
			alphaPath,
			deadline,
			beforeReload
		);
		await runHostedWorkbenchSmokeCommand(
			page,
			afterReload,
			hostedWorkbenchSmokeCommands.webHostedFocusProjects,
			commandTimeout(deadline)
		);
		await waitForOmniProjectsSmokeSurfaceFocus(
			page,
			commandTimeout(deadline)
		);
		await focusWorkspaceThroughSmokeDriver(page, deadline);
		await waitForHostedWorkbenchSmokeSurfaceFocus(
			afterReload,
			commandTimeout(deadline)
		);
		const shellPage = page;
		let editedFrame = afterReload;
		for (const { key, command, text } of unsavedEditReloads) {
			beginPhase(`reloading an unsaved edit with ${command}`);
			editedFrame = await reloadWithUnsavedEdit(
				page,
				editedFrame,
				alphaPath,
				bridgeFileName,
				{
					text,
					bravoState: 'loaded',
					run: () => shellPage.keyboard.press(key),
				},
				deadline
			);
		}
		if (projectEventStreamUrls.size !== 1) {
			throw new Error(
				'Expected one shell-owned project event stream after hosted ' +
				`switching, observed ${projectEventStreamUrls.size}: ` +
				[...projectEventStreamUrls].join(', ')
			);
		}

		// Every page that the scenario opens after this one also shows that the
		// server still starts pages from the user data that the first one left.
		beginPhase('reloading the page with an unsaved edit');
		await reloadWithUnsavedEdit(
			page,
			editedFrame,
			alphaPath,
			bridgeFileName,
			{
				text: pageReloadText,
				bravoState: 'dormant',
				browserMayPrompt: true,
				run: async () => {
					// The browser does not wait for a backup, unlike the commands.
					// It can still ask, because the workbench hears later than
					// this that the backup is on disk. Accepting loses nothing.
					await waitForHostedWorkbenchSmokeBackup(
						getWebUserPath(serverDataDir),
						pageReloadText,
						commandTimeout(deadline)
					);
					await reloadOmniPage(shellPage, deadline);
				},
			},
			deadline
		);
		await openWorkspaceThroughSmokeDriver(page, bravoPath, deadline);
		await openWorkspaceThroughSmokeDriver(page, alphaPath, deadline);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'loaded', active: false },
		]);

		beginPhase('opening windows from a row and from a workbench');
		hostedFrame = await waitForHostedFrame(page, alphaPath, deadline);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			commandTimeout(deadline),
			{ surfaceMayClose: true }
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'unloaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);
		await openWorkbenchRowInNewWindow(
			page,
			getWorkbenchRow(page, 'Alpha'),
			alphaPath,
			bridgeFileName,
			pageErrors,
			consoleErrors,
			deadline
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'unloaded', active: false },
			{ label: 'Bravo', state: 'active', active: true },
		]);
		hostedFrame = await waitForHostedFrame(page, bravoPath, deadline);
		await openEmptyWindowFromHostedWorkbench(
			page,
			hostedFrame,
			pageErrors,
			consoleErrors,
			deadline
		);
		beginPhase('unloading the last workbench');
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			commandTimeout(deadline)
		);
		await waitForOmniProjectsSidebarVisibility(
			page,
			false,
			commandTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			page,
			hostedFrame,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			commandTimeout(deadline),
			{ surfaceMayClose: true }
		);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'unloaded', active: false },
			{ label: 'Bravo', state: 'unloaded', active: false },
		]);
		await waitForOmniProjectsSidebarVisibility(
			page,
			true,
			commandTimeout(deadline)
		);
		await assertOmniLandingSmokeState(
			page,
			'catalog',
			commandTimeout(deadline)
		);
		await openWorkspaceThroughSmokeDriver(page, alphaPath, deadline);
		await waitForWebWorkbenchState(page, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'unloaded', active: false },
		]);
		await assertOmniLandingSmokeState(
			page,
			'hidden',
			commandTimeout(deadline)
		);

		beginPhase('opening a folder in a second tab');
		const firstTabPage = page;
		const secondTabPage = await openOmniPage(
			firstTabPage.context(),
			launch.url,
			pageErrors,
			consoleErrors,
			deadline
		);

		await openWorkspaceThroughSmokeDriver(
			secondTabPage,
			alphaPath,
			deadline
		);
		await waitForWebWorkbenchState(secondTabPage, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
		]);
		await waitForHostedFrame(secondTabPage, alphaPath, deadline);
		await waitForWebWorkbenchState(firstTabPage, deadline, [
			{ label: 'Alpha', state: 'active', active: true },
			{ label: 'Bravo', state: 'unloaded', active: false },
		]);
		await waitForHostedFrame(firstTabPage, alphaPath, deadline);

		beginPhase('opening a folder and a project in a Windows browser');
		const windowsContext = await browser.newContext({
			userAgent: windowsUserAgent,
		});
		const projectRequests: string[] = [];
		windowsContext.on('request', request => {
			if (getVersionedHucodeEndpointPath(new URL(request.url()).pathname)
				?.startsWith('/_hucode/projects')) {
				projectRequests.push(
					`${request.method()} ${decodeURIComponent(request.url())} ` +
					(request.postData() ?? '')
				);
			}
		});
		page = await openOmniPage(
			windowsContext,
			launch.url,
			pageErrors,
			consoleErrors,
			deadline
		);
		await exerciseServerPathsInWindowsBrowser(
			page,
			charliePath,
			deltaPath,
			bridgeFileName,
			projectRequests,
			pageErrors,
			consoleErrors,
			deadline
		);
		// Elsewhere, both names are usually the same folder.
		const hasCaseVariants = process.platform === 'linux';
		if (hasCaseVariants) {
			beginPhase('telling folders apart by letter case');
			await suspendCaseVariantInWindowsBrowser(
				page,
				upperEchoPath,
				lowerEchoPath,
				deadline
			);
		}

		page = secondTabPage;
		await windowsContext.close();
		targetInventory = await formatWebTargetInventory(page);
		assertNoServiceRegistrationErrors(consoleErrors);

		console.log(
			`Hucode server user-data Omni smoke passed: observed GET ` +
			`${bootstrap.pathname} (${bootstrap.status}); exercised hosted ` +
			`navigation, clipboard/focus bridging, one shell-owned project ` +
			`event stream, a shell action, unload, and command-driven ` +
			`connection recovery across Alpha and Bravo; verified an unsaved ` +
			`edit across an immediate Omni and window reload, using keybindings ` +
			`that were on the server before setup, and across a page reload; ` +
			`opened a row and an empty ` +
			`window in regular workbenches; verified independent ` +
			`same-path workbenches in two browser tabs and tab-local lifecycle ` +
			`state; used server paths` +
			`${hasCaseVariants ? `, and the server's letter-case rule,` : ''} ` +
			`in a browser with a Windows user agent`
		);
	} catch (error) {
		if (page) {
			targetInventory = await formatWebTargetInventory(page).catch(
				inventoryError => `<inventory failed: ${formatError(inventoryError)}>`
			);
			screenshotPath = await captureWebSmokeScreenshot(page).catch(
				screenshotError => `<screenshot failed: ${formatError(screenshotError)}>`
			);
		}
		failure = new Error([
			`Hucode server user-data Omni smoke failed while ${phase}: ` +
			formatError(error),
			formatDiagnostics('Browser page errors', pageErrors),
			formatDiagnostics('Browser console errors', consoleErrors),
			formatDiagnostics('Failed browser requests', failedRequests),
			`Target inventory:\n${targetInventory}`,
			`Screenshot: ${screenshotPath ?? '<none>'}`,
			`Server output (last ${maximumLogLength} bytes):\n${launch?.getOutput() || '<none>'}`,
		].join('\n\n'));
	} finally {
		const cleanupErrors: unknown[] = [];
		if (browser) {
			try {
				await browser.close();
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (launch) {
			try {
				await (process.platform === 'win32'
					? stopWindowsProcessTree(launch.child)
					: terminateProcessGroup(launch.child));
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		try {
			await waitForMixinRestore(mixinSnapshot);
		} catch (error) {
			cleanupErrors.push(error);
		}
		try {
			// Windows can keep files of a process that has just ended in use.
			await fs.rm(temporaryRoot, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 200,
			});
		} catch (error) {
			cleanupErrors.push(error);
		}
		if (cleanupErrors.length) {
			const cleanupDetail = cleanupErrors.map(formatError).join('\n');
			failure = failure
				? new AggregateError(
					[failure, ...cleanupErrors],
					`${failure.message}\n\nCleanup failures:\n${cleanupDetail}`
				)
				: new AggregateError(
					cleanupErrors,
					`Hucode server user-data Omni smoke cleanup failed:\n${cleanupDetail}`
				);
		}
	}
	if (failure) {
		throw failure;
	}
}

/**
 * Checks where Alpha and Bravo show window-wide surfaces. Expects both loaded
 * with Alpha active beside the Projects sidebar, and leaves them that way.
 */
async function assertHostedWindowCenter(
	page: Page,
	alphaFrame: Frame,
	alphaPath: string,
	bravoPath: string,
	deadline: number
): Promise<void> {
	await assertHostedSurfacesKeepWindowCenter({
		shellPage: page,
		keyboardPage: page,
		surface: alphaFrame,
		timeoutMs: commandTimeout(deadline),
	});

	await page.keyboard.press('Control+Shift+P');
	await alphaFrame.locator('.quick-input-widget').last().waitFor({
		state: 'visible',
		timeout: commandTimeout(deadline),
	});
	await assertNoOffCenterWebFrame(page, 'quickInput', 'changes', commandTimeout(deadline), async waitForFrame => {
		await toggleProjectsSidebarKeepingFocus(
			page, false, commandTimeout(deadline));
		await waitForFrame({ besideProjects: false });
		await toggleProjectsSidebarKeepingFocus(
			page, true, commandTimeout(deadline));
		await waitForFrame({ besideProjects: true });
	});
	await page.keyboard.press('Escape');

	// Bravo was last laid out beside Projects, and shows again without it.
	await toggleProjectsSidebarKeepingFocus(
		page, false, commandTimeout(deadline));
	const switchTo = async (label: 'Alpha' | 'Bravo', worktreePath: string) =>
		assertNoOffCenterWebFrame(page, 'titleBar', 'stays', commandTimeout(deadline), async waitForFrame => {
			await openWorkspaceThroughSmokeDriver(page, worktreePath, deadline);
			await waitForWebWorkbenchState(page, deadline, [
				{
					label: 'Alpha',
					state: label === 'Alpha' ? 'active' : 'loaded',
					active: label === 'Alpha',
				},
				{
					label: 'Bravo',
					state: label === 'Bravo' ? 'active' : 'loaded',
					active: label === 'Bravo',
				},
			]);
			await waitForFrame({ worktreePath });
		});
	await switchTo('Bravo', bravoPath);
	await toggleProjectsSidebarKeepingFocus(
		page, true, commandTimeout(deadline));
	await switchTo('Alpha', alphaPath);
}

/**
 * Binds keys to the reload commands and turns off autosave in the folder. Call
 * it before the first browser connects: the keys then work only if the server
 * keeps user data that was in place before setup, and starts without a prompt.
 */
async function prepareUnsavedEditFixture(
	serverDataDir: string,
	folderPath: string
): Promise<void> {
	const userPath = getWebUserPath(serverDataDir);
	const settingsPath = path.join(folderPath, '.vscode');
	await Promise.all([
		fs.mkdir(userPath, { recursive: true }),
		fs.mkdir(settingsPath, { recursive: true }),
	]);
	await Promise.all([
		fs.writeFile(
			path.join(userPath, 'keybindings.json'),
			JSON.stringify(unsavedEditReloads.map(
				({ key, command }) => ({ key, command })
			))
		),
		fs.writeFile(
			path.join(settingsPath, 'settings.json'),
			JSON.stringify({ 'files.autoSave': 'off' })
		),
	]);
}

/** Returns where a server keeps the user data of its browsers. */
function getWebUserPath(serverDataDir: string): string {
	return path.join(serverDataDir, 'data', 'WebUser', 'User');
}

interface IUnsavedEditReload {
	/** What to type before the reload. */
	readonly text: string;
	/** State of Bravo, which was loaded, after the reload. */
	readonly bravoState: 'loaded' | 'dormant';
	/** Whether the browser can ask before it leaves the page. */
	readonly browserMayPrompt?: boolean;
	run(): Promise<void>;
}

/**
 * Reloads Alpha after typing and asserts that the edit comes back unsaved,
 * without a question from Hucode, or from the browser unless the reload allows
 * one. Returns the new frame.
 */
async function reloadWithUnsavedEdit(
	page: Page,
	frame: Frame,
	folderPath: string,
	fileName: string,
	reload: IUnsavedEditReload,
	deadline: number
): Promise<Frame> {
	// Accepting the browser's prompt loses an edit that has no backup yet, as it
	// does for a user.
	const browserPrompts: string[] = [];
	const onBrowserPrompt = (dialog: Dialog): void => {
		browserPrompts.push(dialog.type());
		void dialog.accept().catch(() => undefined);
	};
	page.on('dialog', onBrowserPrompt);
	const filePath = path.join(folderPath, fileName);
	const savedText = await fs.readFile(filePath, 'utf8');
	const editor = await openHostedWorkbenchSmokeFile(
		page,
		frame,
		fileName,
		commandTimeout(deadline)
	);
	await replaceHostedWorkbenchSmokeEditorContents(
		page,
		editor,
		reload.text,
		commandTimeout(deadline)
	);
	await reload.run();

	// A question in the shell or the workbench would keep the frame attached.
	await waitForFrameDetached(
		frame,
		commandTimeout(deadline),
		'the Alpha frame with an unsaved edit'
	);
	await waitForWebWorkbenchState(page, deadline, [
		{ label: 'Alpha', state: 'active', active: true },
		{ label: 'Bravo', state: reload.bravoState, active: false },
	]);
	const reloaded = await waitForHostedFrame(page, folderPath, deadline, frame);
	await waitForHostedWorkbenchSmokeEditorContents(
		await openHostedWorkbenchSmokeFile(
			page,
			reloaded,
			fileName,
			commandTimeout(deadline)
		),
		reload.text,
		commandTimeout(deadline)
	);
	await reloaded.locator('.tab.dirty').filter({ hasText: fileName }).first()
		.waitFor({ state: 'attached', timeout: commandTimeout(deadline) });
	const dialogs = await page.locator('.monaco-dialog-box').count() +
		await reloaded.locator('.monaco-dialog-box').count();
	const textOnDisk = await fs.readFile(filePath, 'utf8');
	page.off('dialog', onBrowserPrompt);
	const unexpectedPrompts = reload.browserMayPrompt ? [] : browserPrompts;
	if (dialogs || unexpectedPrompts.length || textOnDisk !== savedText) {
		throw new Error(
			`Expected no dialog and ${JSON.stringify(savedText)} on disk ` +
			`after the reload, observed ${dialogs} dialog(s), browser ` +
			`prompts [${unexpectedPrompts.join(', ')}] and ` +
			JSON.stringify(textOnDisk)
		);
	}
	return reloaded;
}

/** Opens another Omni shell page and waits until it accepts commands. */
async function openOmniPage(
	context: BrowserContext,
	url: string,
	pageErrors: string[],
	consoleErrors: string[],
	deadline: number
): Promise<Page> {
	const page = await context.newPage();
	page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
	page.on('console', message => recordConsoleError(message, consoleErrors));
	await waitForOmniPage(page, deadline, () => page.goto(url, {
		waitUntil: 'domcontentloaded',
		timeout: loadTimeout(deadline),
	}));
	return page;
}

/** Reloads an Omni shell page as the browser's button does. */
async function reloadOmniPage(page: Page, deadline: number): Promise<void> {
	await waitForOmniPage(page, deadline, () => page.reload({
		waitUntil: 'domcontentloaded',
		timeout: loadTimeout(deadline),
	}));
}

/**
 * Loads an Omni shell page and waits until it accepts commands. Chromium can
 * drop every connection of a page soon after an iframe is gone (#244). The shell
 * replaces a hosted iframe that loses its scripts to that, but only the user can
 * load the shell's own page again, so this does. It fails when that keeps
 * happening, and when a page does not start for another reason.
 */
async function waitForOmniPage(
	page: Page,
	deadline: number,
	load: () => Promise<unknown>
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		const bootstrap = observeServerUserDataBootstrap(page, deadline);
		void bootstrap.catch(() => undefined);
		const abortedScript = observeAbortedScript(page);
		try {
			await load();
			const ready = (async () => {
				await bootstrap;
				await page.waitForSelector(omniWorkbenchSelector, {
					state: 'visible',
					timeout: loadTimeout(deadline),
				});
				await waitForWebSmokeTestDriver(page, deadline);
			})();
			void ready.catch(() => undefined);
			const abortedUrl = await Promise.race([ready, abortedScript.url]);
			if (abortedUrl === undefined) {
				return;
			}
			if (attempt === maximumPageLoads) {
				throw new Error(
					`The browser aborted the scripts of ${attempt} page loads, ` +
					`the last time with ${abortedUrl}`
				);
			}
			console.log('The browser aborted the scripts of the page, loading it again');
		} finally {
			abortedScript.dispose();
		}
	}
}

/** Observes whether the browser aborts a script of the page's next document. */
function observeAbortedScript(
	page: Page
): { readonly url: Promise<string>; dispose(): void } {
	const { promise, resolve } = Promise.withResolvers<string>();
	let navigated = false;
	const onNavigated = (frame: Frame): void => {
		navigated ||= frame === page.mainFrame();
	};
	const onRequestFailed = (request: Request): void => {
		if (navigated && request.resourceType() === 'script' &&
			request.failure()?.errorText === 'net::ERR_ABORTED' &&
			request.frame() === page.mainFrame()) {
			resolve(request.url());
		}
	};
	page.on('framenavigated', onNavigated);
	page.on('requestfailed', onRequestFailed);
	return {
		url: promise,
		dispose: () => {
			page.off('framenavigated', onNavigated);
			page.off('requestfailed', onRequestFailed);
		},
	};
}

/**
 * Opens an arbitrary folder and a project worktree in a browser that reports
 * Windows, then opens each loaded row in a new window. That closes the hosted
 * workbench only if the shell matches the row's folder to the server path.
 */
async function exerciseServerPathsInWindowsBrowser(
	page: Page,
	folderPath: string,
	projectPath: string,
	fileName: string,
	projectRequests: readonly string[],
	pageErrors: string[],
	consoleErrors: string[],
	deadline: number
): Promise<void> {
	const label = path.basename(folderPath);
	await openWorkspaceThroughSmokeDriver(page, folderPath, deadline);
	await waitForWebWorkbenchState(page, deadline, [
		{ label, state: 'active', active: true },
	]);
	const folderFrame = await waitForHostedFrame(page, folderPath, deadline);
	await waitForWelcomePageFocus(folderFrame, deadline);
	await waitForExplorerFile(folderFrame, fileName, deadline);
	await openWorkbenchRowInNewWindow(
		page,
		getWorkbenchRow(page, label),
		folderPath,
		fileName,
		pageErrors,
		consoleErrors,
		deadline
	);
	await waitForFrameDetached(
		folderFrame,
		commandTimeout(deadline),
		`the ${label} frame opened in a new window`
	);
	await waitForWebWorkbenchState(page, deadline, [
		{ label, state: 'unloaded', active: false },
	]);

	await addProjectThroughDialog(page, projectPath, deadline);
	// The main worktree of the only project in this server.
	const worktreeRow = (state: string): Locator => page.locator(
		`.monaco-list-row:has(.hucode-project-switcher-worktree-${state})`
	);
	await openWorkspaceThroughSmokeDriver(page, projectPath, deadline);
	await worktreeRow('loaded').waitFor({
		state: 'visible',
		timeout: loadTimeout(deadline),
	});
	await assertNotListedAsWorkbench(page, projectPath);
	const projectFrame = await waitForHostedFrame(page, projectPath, deadline);
	await waitForWelcomePageFocus(projectFrame, deadline);
	await waitForExplorerFile(projectFrame, fileName, deadline);
	await openWorkbenchRowInNewWindow(
		page,
		worktreeRow('loaded'),
		projectPath,
		fileName,
		pageErrors,
		consoleErrors,
		deadline
	);
	await waitForFrameDetached(
		projectFrame,
		commandTimeout(deadline),
		'the project worktree frame opened in a new window'
	);
	await worktreeRow('unloaded').waitFor({
		state: 'visible',
		timeout: commandTimeout(deadline),
	});
	await assertNotListedAsWorkbench(page, projectPath);

	const rows = await page.locator('.hucode-omni-workbench .monaco-list-row')
		.filter({ hasText: path.dirname(folderPath) })
		.allTextContents();
	// Labels and folder names on Windows differ in the case of the drive letter.
	const toComparable = (value: string): string =>
		process.platform === 'win32' ? value.toLowerCase() : value;
	const shownPaths = [folderPath, projectPath].filter(shownPath =>
		rows.some(row => toComparable(row).includes(toComparable(shownPath))));
	if (shownPaths.length !== 2) {
		throw new Error(
			`Expected Projects rows with ${folderPath} and ${projectPath}, ` +
			`observed: ${JSON.stringify(rows)}`
		);
	}
	// A Windows server accepts either separator.
	if (process.platform !== 'win32' && (
		!projectRequests.some(request => request.includes(folderPath)) ||
		projectRequests.some(request => request.includes('\\'))
	)) {
		throw new Error(
			`Expected project requests with ${folderPath} and no backslash, ` +
			`observed:\n${projectRequests.join('\n')}`
		);
	}
}

/**
 * Loads two folders whose names differ only in letter case, in a browser that
 * reports Windows, and suspends the inactive one from its row. A shell that
 * follows the browser's letter-case rule takes both for the same folder and
 * suspends the active one.
 */
async function suspendCaseVariantInWindowsBrowser(
	page: Page,
	inactivePath: string,
	activePath: string,
	deadline: number
): Promise<void> {
	const inactive = path.basename(inactivePath);
	const active = path.basename(activePath);
	await openWorkspaceThroughSmokeDriver(page, inactivePath, deadline);
	await waitForWebWorkbenchState(page, deadline, [
		{ label: inactive, state: 'active', active: true },
	]);
	await openWorkspaceThroughSmokeDriver(page, activePath, deadline);
	await waitForWebWorkbenchState(page, deadline, [
		{ label: inactive, state: 'loaded', active: false },
		{ label: active, state: 'active', active: true },
	]);
	const inactiveFrame = await waitForHostedFrame(page, inactivePath, deadline);
	const activeFrame = await waitForHostedFrame(page, activePath, deadline);
	await waitForWelcomePageFocus(activeFrame, deadline);

	await runRowContextMenuAction(
		page,
		page.locator('.monaco-list-row:has(.hucode-project-switcher-workbench)')
			.filter({ has: page.getByText(inactive, { exact: true }) }),
		'Suspend Workbench',
		deadline
	);
	await waitForFrameDetached(
		inactiveFrame,
		commandTimeout(deadline),
		`the suspended ${inactive} frame`
	);
	await waitForWebWorkbenchState(page, deadline, [
		{ label: inactive, state: 'dormant', active: false },
		{ label: active, state: 'active', active: true },
	]);
	if (activeFrame.isDetached()) {
		throw new Error(`Expected the active ${active} frame to stay attached`);
	}
}

/** Adds a project with the landing's Add Project button and folder dialog. */
async function addProjectThroughDialog(
	page: Page,
	rootPath: string,
	deadline: number
): Promise<void> {
	await page.locator('.hucode-omni-host-empty-actions')
		.getByRole('button', { name: 'Add Project' })
		.click({ timeout: commandTimeout(deadline) });

	const quickInput = page.locator('.quick-input-widget');
	const input = quickInput.locator('input').first();
	const folderRow = (name: string): Locator => quickInput
		.locator('.monaco-list-row')
		.filter({ has: page.getByText(name, { exact: true }) });
	// The dialog replaces the input when it has loaded its start folder.
	await folderRow('..').waitFor({
		state: 'visible',
		timeout: commandTimeout(deadline),
	});
	await input.fill(
		`${path.dirname(rootPath)}${path.sep}`,
		{ timeout: commandTimeout(deadline) }
	);
	const targetRow = folderRow(path.basename(rootPath));
	await targetRow.click({ timeout: commandTimeout(deadline) });
	// The input changes before the list does. Until then, Enter would pick the
	// same row again instead of accepting the folder.
	await targetRow.waitFor({
		state: 'hidden',
		timeout: commandTimeout(deadline),
	});
	await input.press('Enter', { timeout: commandTimeout(deadline) });
	await quickInput.waitFor({
		state: 'hidden',
		timeout: commandTimeout(deadline),
	});
	await page.locator(
		'.monaco-list-row:has(.hucode-project-switcher-project)'
	).filter({ hasText: path.basename(rootPath) }).waitFor({
		state: 'visible',
		timeout: commandTimeout(deadline),
	});
}

async function createGitRepository(folderPath: string): Promise<void> {
	const runGit = (...args: string[]) =>
		promisify(execFile)('git', args, {
			cwd: folderPath,
			timeout: 30_000,
		});
	await runGit('init', '--quiet');
	await runGit(
		'-c', 'user.name=Hucode Smoke',
		'-c', 'user.email=smoke@example.invalid',
		'-c', 'commit.gpgSign=false',
		'commit', '--quiet', '--allow-empty', '--message', 'Initial commit'
	);
}

function getWorkbenchRow(page: Page, label: string): Locator {
	return page.locator(
		'.monaco-list-row:has(.hucode-project-switcher-workbench)'
	).filter({ hasText: label }).first();
}

/**
 * Opens a Projects row in a new tab from its context menu and asserts that the
 * tab is a regular workbench that shows the folder's files.
 */
async function openWorkbenchRowInNewWindow(
	page: Page,
	row: Locator,
	folderPath: string,
	fileName: string,
	pageErrors: string[],
	consoleErrors: string[],
	deadline: number
): Promise<void> {
	const popup = await openRegularWorkbenchWindow(
		page,
		() => runRowContextMenuAction(page, row, 'Open in New Window', deadline),
		'folder',
		toFolderUriPath(folderPath),
		pageErrors,
		consoleErrors,
		deadline
	);
	await waitForExplorerFile(popup, fileName, deadline);
	await popup.close();
}

/** Waits until a workbench lists a file, which it cannot without its folder. */
async function waitForExplorerFile(
	workbench: Page | Frame,
	fileName: string,
	deadline: number
): Promise<void> {
	await workbench.locator('.explorer-folders-view .monaco-list-row')
		.filter({ hasText: fileName })
		.first()
		.waitFor({ state: 'visible', timeout: commandTimeout(deadline) });
}

/**
 * Asserts that a project has no second row as a separate workbench. Git can
 * report it under another spelling than the one it was opened with.
 */
async function assertNotListedAsWorkbench(
	page: Page,
	projectPath: string
): Promise<void> {
	const rows = await readOmniWorkbenchSmokeRows(
		page,
		[path.basename(projectPath)]
	);
	if (rows.length) {
		throw new Error(
			`Expected only a worktree row for ${projectPath}, also observed ` +
			JSON.stringify(rows)
		);
	}
}

/**
 * Waits until the Welcome page of an active workbench that has just opened has
 * the focus. It takes the focus when it has loaded, which closes a menu that is
 * open in the shell. A workbench that was in the background does not give its
 * Welcome page the focus again.
 */
async function waitForWelcomePageFocus(
	frame: Frame,
	deadline: number
): Promise<void> {
	await frame.locator('.gettingStartedContainer:focus-within').waitFor({
		state: 'visible',
		timeout: commandTimeout(deadline),
	});
}

/** Runs an action from the context menu of a Projects row. */
async function runRowContextMenuAction(
	page: Page,
	row: Locator,
	name: string,
	deadline: number
): Promise<void> {
	await row.click({
		button: 'right',
		timeout: commandTimeout(deadline),
	});
	// Menus ignore the mouse for a moment after they open, so use the key.
	const item = page.getByRole('menuitem', { name });
	await item.hover({ timeout: commandTimeout(deadline) });
	await item.press('Enter', { timeout: commandTimeout(deadline) });
}

/** Runs New Window in a hosted workbench and asserts that it opens a regular one. */
async function openEmptyWindowFromHostedWorkbench(
	page: Page,
	frame: Frame,
	pageErrors: string[],
	consoleErrors: string[],
	deadline: number
): Promise<void> {
	const popup = await openRegularWorkbenchWindow(
		page,
		async () => {
			// Other commands contain "New Window" in their titles, so use the key.
			await frame.locator('.monaco-workbench').click({
				position: { x: 320, y: 180 },
				timeout: commandTimeout(deadline),
			});
			// The binding depends on the system that the browser reports.
			const keys = process.platform === 'win32'
				? ['Control+K', 'Shift+N']
				: ['Control+Alt+Shift+N'];
			for (const key of keys) {
				await page.keyboard.press(key);
			}
		},
		'ew',
		'true',
		pageErrors,
		consoleErrors,
		deadline
	);
	const openerPath = await popup.evaluate<string | undefined>(
		'opener?.location.pathname'
	);
	if (!openerPath?.endsWith('/omni/workbench')) {
		throw new Error(
			`Expected the hosted workbench to open the window, observed ${openerPath}`
		);
	}
	await popup.close();
}

async function openRegularWorkbenchWindow(
	page: Page,
	open: () => Promise<void>,
	parameter: string,
	expectedValue: string,
	pageErrors: string[],
	consoleErrors: string[],
	deadline: number
): Promise<Page> {
	const [popup] = await Promise.all([
		page.context().waitForEvent('page', {
			timeout: commandTimeout(deadline),
		}),
		open(),
	]);
	popup.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
	popup.on('console', message => recordConsoleError(message, consoleErrors));
	await popup.locator('.monaco-workbench').waitFor({
		state: 'visible',
		timeout: loadTimeout(deadline),
	});
	const url = new URL(popup.url());
	if (!url.pathname.endsWith('/workbench') ||
		url.pathname.endsWith('/omni/workbench') ||
		normalizeUriPath(url.searchParams.get(parameter)) !== expectedValue) {
		throw new Error(
			`Expected a regular workbench with ${parameter}=${expectedValue}, ` +
			`observed ${url.href}`
		);
	}
	return popup;
}

function launchServer(
	serverDataDir: string,
	port: number,
	serverRoot: string | undefined
): IServerLaunch {
	let output = '';
	let spawnError: Error | undefined;
	const appendOutput = (chunk: Buffer): void => {
		output = (output + chunk.toString()).slice(-maximumLogLength);
	};
	const serverArguments = [
		'--hucode-web-user-data-storage=server',
		`--server-data-dir=${serverDataDir}`,
		'--host=127.0.0.1',
		`--port=${port}`,
		'--enable-smoke-test-driver',
	];
	const isWindows = process.platform === 'win32';
	const [command, commandArguments] = serverRoot
		? [
			path.join(serverRoot, isWindows ? 'node.exe' : 'node'),
			[
				path.join(serverRoot, 'out', 'server-main.js'),
				'--accept-server-license-terms',
				'--without-connection-token',
				'--hucode-web-omni-root',
				...serverArguments,
			],
		]
		: [
			isWindows ? 'pnpm.cmd' : 'pnpm',
			['run', 'hucode:web', ...serverArguments],
		];
	const child = spawn(command, commandArguments, {
		cwd: repoRoot,
		detached: !isWindows,
		env: withoutInheritedWorkbenchEnvironment(process.env),
		shell: isWindows && !serverRoot,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	child.stdout?.on('data', appendOutput);
	child.stderr?.on('data', appendOutput);
	child.once('error', error => {
		spawnError = error;
		appendOutput(Buffer.from(`\nSpawn error: ${error.stack ?? error.message}\n`));
	});

	return {
		child,
		url: `http://127.0.0.1:${port}/`,
		getOutput: () => output,
		getSpawnError: () => spawnError,
	};
}

async function waitForServer(launch: IServerLaunch, deadline: number): Promise<void> {
	let lastError: unknown;
	while (Date.now() < deadline) {
		const spawnError = launch.getSpawnError();
		if (spawnError) {
			throw new Error(`Unable to start serve-web: ${spawnError.message}`);
		}
		if (launch.child.exitCode !== null || launch.child.signalCode !== null) {
			throw new Error(
				`Serve-web exited before accepting requests ` +
				`(code=${launch.child.exitCode}, signal=${launch.child.signalCode})`
			);
		}
		try {
			const response = await fetch(launch.url, {
				redirect: 'manual',
				signal: AbortSignal.timeout(remainingTime(deadline)),
			});
			await response.body?.cancel();
			return;
		} catch (error) {
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for serve-web response from ${launch.url}`);
			}
			lastError = error;
		}
		await delay(pollIntervalMs);
	}

	const detail = lastError === undefined
		? 'no response attempt completed before the deadline'
		: lastError instanceof Error ? lastError.message : String(lastError);
	throw new Error(`Timed out waiting for serve-web from ${launch.url}: ${detail}`);
}

async function snapshotMixinTargets(): Promise<readonly IMixinTargetSnapshot[]> {
	const mixinRoot = path.join(repoRoot, '.build', 'distro', 'mixin', 'stable');
	let relativePaths: readonly string[];
	try {
		relativePaths = await listFiles(mixinRoot);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			throw new Error(
				'Hucode stable mixin is missing; run `pnpm run hucode:prepare` first.'
			);
		}
		throw error;
	}
	return Promise.all(relativePaths.map(async relativePath => {
		const targetPath = path.join(repoRoot, relativePath);
		return {
			targetPath,
			contents: await readFileIfPresent(targetPath),
		};
	}));
}

async function observeServerUserDataBootstrap(
	page: Page,
	deadline: number
): Promise<{ readonly pathname: string; readonly status: number }> {
	const response = await page.waitForResponse(
		(response: Response): boolean => {
			const request = response.request();
			const url = new URL(response.url());
			return request.method() === 'GET' &&
				getVersionedHucodeEndpointPath(url.pathname) ===
				'/_hucode/user-data/bootstrap' &&
				response.ok();
		},
		{ timeout: loadTimeout(deadline) }
	);
	return {
		pathname: new URL(response.url()).pathname,
		status: response.status(),
	};
}

/**
 * Returns the document-relative endpoint for a versioned Hucode path, or
 * undefined when the path lacks one product segment or a Hucode endpoint.
 */
function getVersionedHucodeEndpointPath(
	pathname: string
): string | undefined {
	const productSegmentEnd = pathname.indexOf('/', 1);
	if (productSegmentEnd <= 1) {
		return undefined;
	}
	const productSegment = pathname.slice(1, productSegmentEnd);
	const separator = productSegment.indexOf('-');
	if (separator <= 0 || separator === productSegment.length - 1) {
		return undefined;
	}
	const endpointPath = pathname.slice(productSegmentEnd);
	return endpointPath.startsWith('/_hucode/') ? endpointPath : undefined;
}

interface IWebWorkbenchExpectation {
	readonly label: string;
	readonly state: string;
	readonly active: boolean;
}

async function waitForWebSmokeTestDriver(
	page: Page,
	deadline: number
): Promise<void> {
	const phaseDeadline = Date.now() + loadTimeout(deadline);
	while (Date.now() < phaseDeadline) {
		if (await page.evaluate(() =>
			typeof (globalThis as unknown as {
				readonly __hucodeOmniSmokeTestDriver?: unknown;
			}).__hucodeOmniSmokeTestDriver !== 'undefined')) {
			return;
		}
		await delay(pollIntervalMs);
	}
	throw new Error('Timed out waiting for the Omni smoke-test driver');
}

async function openWorkspaceThroughSmokeDriver(
	page: Page,
	worktreePath: string,
	deadline: number
): Promise<void> {
	const operationDeadline = Date.now() + commandTimeout(deadline);
	await withDeadline(page.evaluate(async pathValue => {
		const target = globalThis as unknown as {
			readonly __hucodeOmniSmokeTestDriver?: {
				openWorkspace(path: string): Promise<void>;
			};
		};
		if (!target.__hucodeOmniSmokeTestDriver) {
			throw new Error('Omni smoke-test driver is unavailable');
		}
		await target.__hucodeOmniSmokeTestDriver.openWorkspace(pathValue);
	}, worktreePath), operationDeadline, `open ${worktreePath}`);
}

async function focusWorkspaceThroughSmokeDriver(
	page: Page,
	deadline: number
): Promise<void> {
	const timeout = commandTimeout(deadline);
	await waitForOmniProjectsSmokeSurfaceFocus(page, timeout);
	await withDeadline(page.evaluate(async () => {
		const target = globalThis as unknown as {
			readonly __hucodeOmniSmokeTestDriver?: {
				focusActiveWorkspace(): Promise<void>;
			};
		};
		if (!target.__hucodeOmniSmokeTestDriver) {
			throw new Error('Omni smoke-test driver is unavailable');
		}
		await target.__hucodeOmniSmokeTestDriver.focusActiveWorkspace();
	}), Date.now() + timeout, 'focus active workspace');
}

async function waitForWebWorkbenchState(
	page: Page,
	deadline: number,
	expected: readonly IWebWorkbenchExpectation[]
): Promise<void> {
	let lastObserved = '<not observed>';
	const phaseDeadline = Date.now() + loadTimeout(deadline);
	while (Date.now() < phaseDeadline) {
		try {
			const rows = await readOmniWorkbenchSmokeRows(
				page,
				expected.map(row => row.label)
			);
			lastObserved = JSON.stringify(rows);
			if (expected.every(expectation => rows.some(row =>
				row.label === expectation.label &&
				row.state === expectation.state &&
				row.active === expectation.active &&
				!!row.ariaLabel
			)) && rows.length === expected.length) {
				return;
			}
		} catch (error) {
			lastObserved = formatError(error);
		}
		await delay(pollIntervalMs);
	}
	throw new Error(
		`Timed out waiting for workbench state ${JSON.stringify(expected)}; ` +
		`last observed ${lastObserved}`
	);
}

async function waitForFrameDetached(
	frame: Frame,
	timeout: number,
	description: string
): Promise<void> {
	const phaseDeadline = Date.now() + timeout;
	while (Date.now() < phaseDeadline) {
		if (frame.isDetached()) {
			return;
		}
		await delay(pollIntervalMs);
	}
	// The final poll interval can end past the deadline after a detach.
	if (frame.isDetached()) {
		return;
	}
	throw new Error(
		`Timed out waiting for ${description} to detach; it still has URL ` +
		frame.url()
	);
}

async function waitForHostedFrame(
	page: Page,
	worktreePath: string,
	deadline: number,
	excludedFrame?: Frame
): Promise<Frame> {
	let lastInventory = '<not observed>';
	const phaseDeadline = Date.now() + commandTimeout(deadline);
	while (Date.now() < phaseDeadline) {
		const matches: Frame[] = [];
		const inventory: unknown[] = [];
		for (const frame of page.frames()) {
			if (frame === excludedFrame) {
				continue;
			}
			try {
				const configuration = await readWebFrameConfiguration(frame);
				const frameWorktreePath = getWebFrameWorktreePath(frame);
				const hostedInstanceId = getWebFrameHostedInstanceId(frame);
				inventory.push({
					url: frame.url(),
					configuration,
					frameWorktreePath,
					hostedInstanceId,
				});
				if (
					(configuration?.isHostedOmniWorkspace === true ||
						frameWorktreePath !== undefined) &&
					normalizeUriPath(
						configuration?.workspacePath ?? frameWorktreePath
					) === toFolderUriPath(worktreePath)
				) {
					matches.push(frame);
				}
			} catch (error) {
				inventory.push({ url: frame.url(), error: formatError(error) });
			}
		}
		lastInventory = JSON.stringify(inventory);
		if (matches.length === 1) {
			return matches[0];
		}
		await delay(pollIntervalMs);
	}
	throw new Error(
		`Timed out waiting for hosted frame ${worktreePath}; ` +
		`last inventory ${lastInventory}`
	);
}

/**
 * Returns the path that the URI of a server folder has: `/c:/repo` for the
 * folder `C:\repo` of a Windows server.
 */
function toFolderUriPath(folderPath: string): string {
	return process.platform === 'win32'
		? normalizeUriPath(`/${folderPath.replaceAll('\\', '/')}`)!
		: folderPath;
}

/**
 * Brings the two cases of a drive letter together. It leaves a path that no URI
 * can have, such as `c:\repo`, for the comparison to find.
 */
function normalizeUriPath(
	uriPath: string | null | undefined
): string | undefined {
	return uriPath?.replace(/^\/[A-Z]:/, drive => drive.toLowerCase());
}

function getWebFrameHostedInstanceId(frame: Frame): string | undefined {
	try {
		const payload = new URL(frame.url()).searchParams.get('payload');
		const entries = payload ? JSON.parse(payload) as unknown : undefined;
		if (!Array.isArray(entries)) {
			return undefined;
		}
		for (const entry of entries) {
			if (
				Array.isArray(entry) &&
				entry[0] === 'hostedInstanceId' &&
				typeof entry[1] === 'string'
			) {
				return entry[1];
			}
		}
	} catch {
		// The target inventory will report the malformed URL separately.
	}
	return undefined;
}

function getWebFrameWorktreePath(frame: Frame): string | undefined {
	try {
		const url = new URL(frame.url());
		if (!url.pathname.endsWith('/omni/workbench')) {
			return undefined;
		}
		return url.searchParams.get('folder') ?? undefined;
	} catch {
		return undefined;
	}
}

interface IWebFrameConfiguration {
	readonly isOmniWindow?: boolean;
	readonly isHostedOmniWorkspace?: boolean;
	readonly hostedInstanceId?: string;
	readonly workspacePath?: string;
}

async function readWebFrameConfiguration(
	frame: Frame
): Promise<IWebFrameConfiguration | undefined> {
	return frame.evaluate(async () => {
		const target = globalThis as unknown as {
			readonly vscode?: {
				readonly context?: {
					resolveConfiguration?: () => Promise<{
						readonly isOmniWindow?: boolean;
						readonly isHostedOmniWorkspace?: boolean;
						readonly hostedInstanceId?: string;
						readonly workspace?: {
							readonly uri?: { readonly path?: string };
						};
					}>;
				};
			};
		};
		const resolveConfiguration =
			target.vscode?.context?.resolveConfiguration;
		if (!resolveConfiguration) {
			return undefined;
		}
		const configuration = await resolveConfiguration.call(
			target.vscode?.context
		);
		return {
			isOmniWindow: configuration.isOmniWindow,
			isHostedOmniWorkspace: configuration.isHostedOmniWorkspace,
			hostedInstanceId: configuration.hostedInstanceId,
			workspacePath: configuration.workspace?.uri?.path,
		};
	});
}

async function formatWebTargetInventory(page: Page): Promise<string> {
	const inventory: unknown[] = [];
	for (const frame of page.frames()) {
		try {
			inventory.push({
				url: frame.url(),
				configuration: await readWebFrameConfiguration(frame),
				routeConfiguration: await readWebFrameRouteConfiguration(frame),
			});
		} catch (error) {
			inventory.push({ url: frame.url(), error: formatError(error) });
		}
	}
	return JSON.stringify(inventory, undefined, 2);
}

async function readWebFrameRouteConfiguration(
	frame: Frame
): Promise<object | undefined> {
	return frame.evaluate(() => {
		const target = globalThis as unknown as {
			readonly document: {
				getElementById(id: string): {
					getAttribute(name: string): string | null;
				} | null;
			};
		};
		const encoded = target.document.getElementById(
			'vscode-workbench-web-configuration'
		)?.getAttribute('data-settings');
		if (!encoded) {
			return undefined;
		}
		const configuration = JSON.parse(encoded) as Record<string, unknown>;
		return {
			hucodeOmniShell: configuration.hucodeOmniShell,
			hucodeHostedOmniWorkbench:
				configuration.hucodeHostedOmniWorkbench,
			hucodeWebUserDataStorage:
				configuration.hucodeWebUserDataStorage,
			developmentOptions: configuration.developmentOptions,
		};
	});
}

async function captureWebSmokeScreenshot(page: Page): Promise<string> {
	const artifactRoot = path.join(repoRoot, smokeArtifactRoot);
	await fs.mkdir(artifactRoot, { recursive: true });
	const screenshotPath = path.join(
		artifactRoot,
		'serve-web-hosted-command-smoke.png'
	);
	await page.screenshot({ path: screenshotPath, fullPage: true });
	return screenshotPath;
}

async function listFiles(root: string): Promise<readonly string[]> {
	const result: string[] = [];

	async function walk(directory: string): Promise<void> {
		const entries = await fs.readdir(directory, { withFileTypes: true });
		for (const entry of entries) {
			const entryPath = path.join(directory, entry.name);
			if (entry.isDirectory()) {
				await walk(entryPath);
			} else {
				result.push(path.relative(root, entryPath));
			}
		}
	}

	await walk(root);
	return result;
}

async function readFileIfPresent(filePath: string): Promise<Buffer | undefined> {
	try {
		return await fs.readFile(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

async function waitForMixinRestore(
	snapshot: readonly IMixinTargetSnapshot[]
): Promise<void> {
	const deadline = Date.now() + 10_000;
	let changedTargets: string[] = [];
	while (Date.now() < deadline) {
		changedTargets = [];
		for (const target of snapshot) {
			const contents = await readFileIfPresent(target.targetPath);
			if (
				(contents === undefined) !== (target.contents === undefined) ||
				(contents && target.contents && !contents.equals(target.contents))
			) {
				changedTargets.push(path.relative(repoRoot, target.targetPath));
			}
		}
		if (!changedTargets.length) {
			return;
		}
		await delay(pollIntervalMs);
	}
	throw new Error(
		`Serve-web mixin wrapper did not restore: ${changedTargets.join(', ')}`
	);
}

async function getAvailablePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (!address || typeof address === 'string') {
				server.close();
				reject(new Error('Failed to allocate a serve-web port'));
				return;
			}
			server.close(error => error ? reject(error) : resolve(address.port));
		});
	});
}

function remainingTime(deadline: number): number {
	return Math.max(1, deadline - Date.now());
}

function loadTimeout(deadline: number): number {
	return Math.min(loadPhaseTimeoutMs, remainingTime(deadline));
}

function commandTimeout(deadline: number): number {
	return Math.min(30_000, remainingTime(deadline));
}

async function withDeadline<T>(
	promise: Promise<T>,
	deadline: number,
	operation: string
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new Error(`Timed out during ${operation}`)),
					remainingTime(deadline)
				);
			}),
		]);
	} finally {
		if (timer) {
			clearTimeout(timer);
		}
	}
}

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}

/**
 * Keeps console errors, and the instantiation service's warning about an
 * unregistered service. The warning can be the only trace, because the error
 * thrown after it reaches the console only when its catcher logs it.
 */
function recordConsoleError(
	message: ConsoleMessage,
	consoleErrors: string[]
): void {
	const text = message.text();
	if (message.type() === 'error' || isServiceRegistrationError(text)) {
		consoleErrors.push(text);
	}
}

/**
 * Fails when a page logged a dependency the instantiation service could not
 * resolve. The workbench catches these per contribution and keeps running, so
 * no lifecycle assertion notices the features that never started.
 */
function assertNoServiceRegistrationErrors(
	consoleErrors: readonly string[]
): void {
	const failures = findServiceRegistrationErrors(consoleErrors.join('\n'));
	if (failures.length) {
		throw new Error(
			`Expected every injected service to be registered, observed ` +
			`${failures.length} instantiation failure(s):\n` +
			failures.join('\n')
		);
	}
}

function formatDiagnostics(label: string, messages: readonly string[]): string {
	const detail = messages.join('\n').slice(-maximumLogLength) || '<none>';
	return `${label} (last ${maximumLogLength} characters):\n${detail}`;
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.stack ?? error.message : String(error);
}

function withoutInheritedWorkbenchEnvironment(
	environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
	const result = { ...environment };
	delete result.ELECTRON_RUN_AS_NODE;
	for (const key of Object.keys(result)) {
		if (key.startsWith('VSCODE_')) {
			delete result[key];
		}
	}
	return result;
}

async function terminateProcessGroup(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return;
	}

	signalProcessGroup(child, 'SIGTERM');
	if (await waitForExit(child, 10_000)) {
		return;
	}
	signalProcessGroup(child, 'SIGKILL');
	await waitForExit(child, 5_000);
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
	if (!child.pid) {
		return;
	}
	try {
		process.kill(-child.pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
			throw error;
		}
	}
}

async function waitForExit(child: ChildProcess, timeout: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return true;
	}
	return new Promise<boolean>(resolve => {
		let settled = false;
		function finish(result: boolean): void {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			child.off('exit', onExit);
			resolve(result);
		}
		const onExit = (): void => finish(true);
		const timer = setTimeout(() => finish(false), timeout);
		child.once('exit', onExit);
		if (child.exitCode !== null || child.signalCode !== null) {
			finish(true);
		}
	});
}

async function isMainModule(): Promise<boolean> {
	if (!process.argv[1]) {
		return false;
	}
	const entrypoint = fileURLToPath(import.meta.url);
	const [invokedPath, entrypointPath] = await Promise.all([
		fs.realpath(process.argv[1]).catch(() => path.resolve(process.argv[1])),
		fs.realpath(entrypoint),
	]);
	return invokedPath === entrypointPath;
}

if (await isMainModule()) {
	const { values } = parseArgs({
		options: { 'server-root': { type: 'string' } },
	});
	const serverRoot = values['server-root'];
	await runWebServerUserDataSmoke(
		serverRoot === undefined ? undefined : path.resolve(serverRoot)
	);
}
