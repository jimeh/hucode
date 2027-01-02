/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { spawn } from 'child_process';
import { once } from 'events';
import { suite, test, type TestContext } from 'node:test';
import {
	describeDesktopOmniProcesses,
	getDesktopOmniSmokePlatform,
	runProcess,
	terminateProcessGroup,
} from '../../hucode/desktop-omni-smoke-platform.ts';
import {
	assertDesktopOmniLifecycleObservation,
	buildDesktopOmniSmokeArguments,
	classifyDesktopOmniTargets,
	crashWorkbenchThroughSmokeDriver,
	createDesktopOmniLifecycleExpectations,
	createDesktopOmniLaunchEnvironment,
	createDesktopOmniSmokeFixture,
	formatDesktopOmniUnexpectedExit,
	fromSmokeUriPath,
	getDesktopOmniLaunchAttemptDeadline,
	desktopOmniLifecyclePhases,
	normalizeSmokePath,
	parseDesktopOmniSmokeOptions,
	removeDesktopOmniTemporaryRoot,
	resolveDesktopOmniExecutable,
	runDesktopOmniBoundedProbe,
	summarizeDesktopOmniRenderers,
} from '../../hucode/desktop-omni-smoke.ts';
import {
	hostedWorkbenchSmokeCommands,
	waitForHostedWorkbenchSmokeCommandCompletion,
} from
	'../../hucode/omni-hosted-command-smoke.ts';

/**
 * Starts a detached shell that dies on SIGTERM and one descendant running the
 * command, and resolves once the command has printed its first output.
 */
async function startProcessGroup(t: TestContext, ...descendant: string[]) {
	const leader = spawn(
		'/bin/sh',
		['-c', '"$@" & wait', 'sh', ...descendant],
		{ detached: true, stdio: ['ignore', 'pipe', 'ignore'] }
	);
	t.after(() => {
		try {
			process.kill(-leader.pid!, 'SIGKILL');
		} catch {
			// The group is gone, as expected.
		}
	});
	let output = '';
	leader.stdout.on('data', chunk => output += chunk);
	const stdoutClosed = once(leader.stdout, 'close');
	await once(leader.stdout, 'data');
	return { leader, stdoutClosed, getOutput: () => output };
}

suite('Hucode desktop Omni lifecycle smoke', () => {
	test('shares the hosted command contract with the serve-web smoke', () => {
		assert.deepStrictEqual(hostedWorkbenchSmokeCommands, {
			switchWorkbench: 'Switch Workbench...',
			previousLoaded: 'Switch to Previous Loaded Workbench',
			nextLoaded: 'Switch to Next Loaded Workbench',
			lastActive: 'Switch to Last Active Workbench',
			quickSwitchLoaded: 'Quick Switch Loaded Workbench',
			unloadCurrent: 'Omni-Window: Unload Current Worktree',
			toggleProjectsSidebar: 'Omni-Window: Toggle Projects Sidebar',
			webHostedFocusProjects: 'Omni-Window: Focus Projects',
			webHostedFocusWorkbench: 'Omni-Window: Focus Workbench',
			reloadDesktop: 'Reload Hosted Workbench',
			reloadWindow: 'Reload Window',
			newOmniWindow: 'New Omni Window',
			closeWorkspace: 'Close Workspace',
			reopenInRegularWindow:
				'Omni-Window: Re-open Current Worktree In New Window',
			reloadWeb: 'Omni-Window: Reload Workbench',
		});
	});

	test('accepts expected hosted surface closure after command dispatch',
		async () => {
			const closedError = new Error(
				'locator.waitFor: Target page, context or browser has been closed'
			);
			const widget = {
				async waitFor(options: { readonly state: string }): Promise<void> {
					assert.strictEqual(options.state, 'hidden');
					throw closedError;
				},
			};
			const surface = {
				isClosed: () => true,
			};

			await assert.doesNotReject(
				waitForHostedWorkbenchSmokeCommandCompletion(
					widget as never,
					surface as never,
					1_000,
					true
				)
			);
		}
	);

	test('accepts expected hosted frame detachment after command dispatch',
		async () => {
			const widget = {
				async waitFor(): Promise<void> {
					throw new Error('locator.waitFor: Frame was detached');
				},
			};
			const surface = {
				isDetached: () => true,
			};

			await assert.doesNotReject(
				waitForHostedWorkbenchSmokeCommandCompletion(
					widget as never,
					surface as never,
					1_000,
					true
				)
			);
		}
	);

	test('rejects command completion errors while the hosted surface remains',
		async () => {
			const completionError = new Error('Quick Input did not hide');
			const widget = {
				async waitFor(): Promise<void> {
					throw completionError;
				},
			};
			const surface = {
				isClosed: () => false,
			};

			await assert.rejects(
				waitForHostedWorkbenchSmokeCommandCompletion(
					widget as never,
					surface as never,
					1_000,
					true
				),
				completionError
			);
		}
	);

	test('rejects unexpected hosted surface closure after command dispatch',
		async () => {
			const closedError = new Error('Target page has been closed');
			const widget = {
				async waitFor(): Promise<void> {
					throw closedError;
				},
			};
			const surface = {
				isClosed: () => true,
			};

			await assert.rejects(
				waitForHostedWorkbenchSmokeCommandCompletion(
					widget as never,
					surface as never,
					1_000,
					false
				),
				closedError
			);
		}
	);

	test('ignores exhausted ENOTEMPTY while removing the temporary profile',
		async () => {
			let observedOptions: unknown;
			const cleanupError = Object.assign(new Error('directory not empty'), {
				code: 'ENOTEMPTY',
			});

			await assert.doesNotReject(
				removeDesktopOmniTemporaryRoot('/tmp/hucode-smoke',
					async (_temporaryRoot, options) => {
						observedOptions = options;
						throw cleanupError;
					}
				)
			);
			assert.deepStrictEqual(observedOptions, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 200,
			});
		}
	);

	test('propagates other temporary profile cleanup errors', async () => {
		const cleanupError = Object.assign(new Error('permission denied'), {
			code: 'EACCES',
		});

		await assert.rejects(
			removeDesktopOmniTemporaryRoot('/tmp/hucode-smoke', async () => {
				throw cleanupError;
			}),
			cleanupError
		);
	});

	test('parses a caller-supplied packaged application path', () => {
		assert.deepStrictEqual(
			parseDesktopOmniSmokeOptions([
				'--app',
				'/tmp/VSCode-linux-x64',
				'--timeout-ms',
				'30000',
			]),
			{
				executablePath: '/tmp/VSCode-linux-x64',
				timeoutMs: 30_000,
			}
		);
		assert.deepStrictEqual(
			parseDesktopOmniSmokeOptions(['--executable', '/tmp/hucode']),
			{
				executablePath: '/tmp/hucode',
				timeoutMs: 300_000,
			}
		);
	});

	test('rejects missing and malformed command-line options', () => {
		assert.throws(
			() => parseDesktopOmniSmokeOptions([]),
			/Pass --executable/
		);
		assert.throws(
			() => parseDesktopOmniSmokeOptions(['--app']),
			/--app requires a path/
		);
		assert.throws(
			() => parseDesktopOmniSmokeOptions(['--app', '/tmp/app', '--timeout-ms', '0']),
			/Invalid --timeout-ms value: 0/
		);
		assert.throws(
			() => parseDesktopOmniSmokeOptions(['--app', '/tmp/app', '--timeout-ms', 'soon']),
			/Invalid --timeout-ms value: soon/
		);
		assert.throws(
			() => parseDesktopOmniSmokeOptions(['--wat']),
			/Unknown argument: --wat/
		);
	});

	test('reports a missing packaged executable', async () => {
		await assert.rejects(
			resolveDesktopOmniExecutable('/definitely/missing/hucode'),
			/ENOENT/
		);
	});

	test('builds an isolated profile launch with CDP enabled', () => {
		assert.deepStrictEqual(
			buildDesktopOmniSmokeArguments('/tmp/user-data', '/tmp/extensions', 9222),
			[
				'--user-data-dir=/tmp/user-data',
				'--shared-data-dir=/tmp/user-data/shared',
				'--extensions-dir=/tmp/extensions',
				'--remote-debugging-port=9222',
				'--disable-extensions',
				'--disable-workspace-trust',
				'--skip-release-notes',
				'--skip-welcome',
				'--password-store=basic',
				'--enable-smoke-test-driver',
			]
		);
	});

	test('sanitizes inherited launch state without rerunning prelaunch', () => {
		assert.deepStrictEqual(createDesktopOmniLaunchEnvironment({
			ELECTRON_LOG_FILE: '/tmp/electron.log',
			ELECTRON_RUN_AS_NODE: '1',
			PATH: '/usr/bin',
			VSCODE_ESM_ENTRYPOINT: 'out/main.js',
			VSCODE_SKIP_PRELAUNCH: '0',
		}), {
			PATH: '/usr/bin',
			VSCODE_SKIP_PRELAUNCH: '1',
		});
	});

	test('kills a descendant that outlives its process group leader',
		{ skip: process.platform === 'win32', timeout: 20_000 },
		async t => {
			// The descendant ignores SIGTERM and holds the leader's stdout, so
			// stdout can close early only when the descendant is killed.
			const { leader, stdoutClosed } = await startProcessGroup(
				t,
				'/bin/sh',
				'-c',
				'trap "" TERM; echo ready; exec sleep 60'
			);

			await terminateProcessGroup(leader, 500);
			await stdoutClosed;

			assert.strictEqual(leader.signalCode, 'SIGTERM');
		}
	);

	test('lets a descendant finish its cleanup after the leader exits',
		{ skip: process.platform === 'win32', timeout: 20_000 },
		async t => {
			// Node handles SIGTERM whenever it arrives. A shell that gets it just
			// before starting `sleep` runs its trap only once `sleep` exits.
			// The cleanup takes a while so that it outlasts the leader.
			const { leader, stdoutClosed, getOutput } = await startProcessGroup(
				t,
				process.execPath,
				'-e',
				`process.on('SIGTERM', () => setTimeout(() => {
					console.log('restored');
					process.exit();
				}, 500));
				setTimeout(() => { }, 60_000);
				console.log('ready');`
			);

			await terminateProcessGroup(leader);
			await stdoutClosed;

			assert.deepStrictEqual(
				{ signal: leader.signalCode, output: getOutput() },
				{ signal: 'SIGTERM', output: 'ready\nrestored\n' }
			);
		}
	);

	test('formats the deterministic two-workbench lifecycle fixture', () => {
		const fixture = createDesktopOmniSmokeFixture(
			'/tmp/smoke/Alpha',
			'/tmp/smoke/Bravo',
			'/tmp/smoke/Charlie'
		);

		assert.deepStrictEqual(fixture.settings, {
			'window.restoreWindows': 'one',
			'window.confirmBeforeClose': 'never',
			'window.dialogStyle': 'custom',
			'hucode.omni.restoreHostedWorkbenches': 'active',
		});
		assert.deepStrictEqual(fixture.storage, {
			windowsState: {
				lastActiveWindow: {
					windowKind: 'omni',
					omniActiveWorktreePath: '/tmp/smoke/Alpha',
					omniRetainedWorkbenches: [
						{
							id: 'smoke-alpha',
							folderUri: {
								scheme: 'file',
								path: '/tmp/smoke/Alpha',
							},
							label: 'Alpha',
							desiredState: 'loaded',
							order: 0,
							lastActiveAt: 2,
						},
						{
							id: 'smoke-bravo',
							folderUri: {
								scheme: 'file',
								path: '/tmp/smoke/Bravo',
							},
							label: 'Bravo',
							desiredState: 'loaded',
							order: 1,
							lastActiveAt: 1,
						},
					],
					uiState: {
						width: 1200,
						height: 800,
						mode: 0,
					},
				},
				openedWindows: [],
			},
			'hucode.projectManager.projects': {
				version: 1,
				projects: [{
					id: 'smoke-charlie',
					label: 'Charlie',
					rootPath: '/tmp/smoke/Charlie',
					pinned: false,
					order: 0,
				}],
			},
		});
	});

	test('runs only where it has a platform part', () => {
		assert.deepStrictEqual(
			(['linux', 'win32'] as const).map(platform =>
				getDesktopOmniSmokePlatform(platform).executableName),
			['hucode', 'Hucode.exe']
		);
		assert.throws(
			() => getDesktopOmniSmokePlatform('darwin'),
			/requires Linux or Windows, not darwin/
		);
	});

	test('ends a stuck helper program and gives its reason on one line', async () => {
		const run = (script: string, timeoutMs: number) =>
			runProcess(process.execPath, ['-e', script], undefined, timeoutMs);
		await assert.rejects(
			run('setInterval(() => { }, 1000)', 200),
			{ message: `${process.execPath} was stopped after 200ms:` }
		);
		await assert.rejects(
			run('console.error("No window\\nframe"); process.exit(3)', 30_000),
			{ message: `${process.execPath} failed with 3: No window frame` }
		);
	});

	test('recognizes every spelling of a Windows folder', () => {
		const folder = 'c:\\Users\\me\\Alpha';
		assert.deepStrictEqual([
			'c:\\Users\\me\\Alpha',
			'C:\\Users\\me\\Alpha',
		].map(normalizeSmokePath), Array(2).fill(folder));
		assert.deepStrictEqual([
			'/c:/Users/me/Alpha',
			'/C:/Users/me/Alpha',
		].map(fromSmokeUriPath), Array(2).fill(folder));
		// The path of a URI is wrong where the application shows a folder, and
		// a percent sign is part of a folder's name.
		const otherPaths = [
			'/c:/Users/me/Alpha',
			'C:/Users/me/Alpha',
			'/tmp/a%20b/Alpha',
		];
		assert.deepStrictEqual(otherPaths.map(normalizeSmokePath), otherPaths);

		const { storage } = createDesktopOmniSmokeFixture(
			folder,
			'c:\\Users\\me\\Bravo',
			'c:\\Users\\me\\Charlie'
		);
		const { omniActiveWorktreePath, omniRetainedWorkbenches } = (
			storage.windowsState as {
				readonly lastActiveWindow: {
					readonly omniActiveWorktreePath: string;
					readonly omniRetainedWorkbenches: readonly {
						readonly folderUri: object;
					}[];
				};
			}
		).lastActiveWindow;
		assert.deepStrictEqual(
			[
				omniActiveWorktreePath,
				...omniRetainedWorkbenches.map(({ folderUri }) => folderUri),
			],
			[
				folder,
				{ scheme: 'file', path: '/c:/Users/me/Alpha' },
				{ scheme: 'file', path: '/c:/Users/me/Bravo' },
			]
		);
	});

	test('classifies shell and hosted targets by resolved configuration', () => {
		assert.deepStrictEqual(
			classifyDesktopOmniTargets([
				{
					url: 'devtools://devtools/bundled/inspector.html',
				},
				{
					url: 'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
					configuration: {
						isOmniWindow: true,
					},
				},
				{
					url: 'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
					configuration: {
						isOmniWindow: true,
						isHostedOmniWorkspace: true,
						hostedInstanceId: 'alpha-instance',
						workspace: {
							uri: {
								scheme: 'file',
								path: '/tmp/smoke/Alpha',
							},
						},
					},
				},
			], ['/tmp/smoke/Alpha', '/tmp/smoke/Bravo']),
			{
				shellUrl:
					'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
				workbenches: [{
					url: 'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
					worktreePath: '/tmp/smoke/Alpha',
					hostedInstanceId: 'alpha-instance',
				}],
				crashedRendererUrls: [],
			}
		);
	});

	test('rejects ambiguous, invalid, and unclassified application targets', () => {
		const shell = {
			url: 'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
			configuration: { isOmniWindow: true },
		};
		const alpha = {
			url: 'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
			configuration: {
				isOmniWindow: true,
				isHostedOmniWorkspace: true,
				hostedInstanceId: 'alpha-instance',
				workspace: {
					uri: { scheme: 'file', path: '/tmp/smoke/Alpha' },
				},
			},
		};

		assert.throws(
			() => classifyDesktopOmniTargets(
				[shell, { ...shell, url: `${shell.url}?duplicate` }],
				['/tmp/smoke/Alpha']
			),
			/Expected exactly one Omni shell target, observed 2/
		);
		assert.throws(
			() => classifyDesktopOmniTargets(
				[
					shell,
					alpha,
					{
						...alpha,
						url: `${alpha.url}?duplicate`,
						configuration: {
							...alpha.configuration,
							hostedInstanceId: 'alpha-instance-2',
						},
					},
				],
				['/tmp/smoke/Alpha']
			),
			/Expected at most one live hosted target/
		);
		assert.throws(
			() => classifyDesktopOmniTargets(
				[alpha, {
					...alpha,
					url: `${alpha.url}?duplicate`,
					configuration: {
						...alpha.configuration,
						hostedInstanceId: 'alpha-instance-2',
					},
				}],
				['/tmp/smoke/Alpha']
			),
			/Expected exactly one Omni shell target, observed 0/
		);
		assert.throws(
			() => classifyDesktopOmniTargets([
				shell,
				{
					url: alpha.url,
					configuration: {
						...alpha.configuration,
						hostedInstanceId: '',
					},
				},
			], ['/tmp/smoke/Alpha']),
			/invalid hosted target/
		);
		assert.throws(
			() => classifyDesktopOmniTargets([
				shell,
				{
					url: 'about:blank',
					configurationError: 'execution context unavailable',
				},
			], ['/tmp/smoke/Alpha']),
			/Unclassified application target/
		);
	});

	test('tolerates a previously crashed target without counting it twice', () => {
		const shell = {
			url: 'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
			configuration: { isOmniWindow: true },
		};
		const result = classifyDesktopOmniTargets([
			shell,
			{
				url: 'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
				crashed: true,
			},
			{
				url: 'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
				configuration: {
					isOmniWindow: true,
					isHostedOmniWorkspace: true,
					hostedInstanceId: 'replacement',
					workspace: {
						uri: { scheme: 'file', path: '/tmp/smoke/Bravo' },
					},
				},
			},
		], ['/tmp/smoke/Bravo']);

		assert.deepStrictEqual(result.crashedRendererUrls, [
			'vscode-file://vscode-app/vs/code/electron-browser/workbench/workbench.html',
		]);
		assert.strictEqual(result.workbenches[0].hostedInstanceId, 'replacement');
	});

	test('validates every named lifecycle phase with exact rows and targets', () => {
		assert.deepStrictEqual(desktopOmniLifecyclePhases, [
			'initial restore',
			'switch to Bravo',
			'switch to Alpha',
			'hosted reload Alpha',
			'hosted full picker to Bravo',
			'hosted previous loaded to Alpha',
			'hosted next loaded to Bravo',
			'hosted last active to Alpha',
			'hosted quick switch to Bravo',
			'hosted full picker to Charlie',
			'hosted last active from Charlie',
			'hosted quick switch to Charlie',
			'reopen Charlie in regular window',
			'close regular Charlie window',
			'close workspace in Bravo',
			'open second Omni window',
			'close second Omni window',
			'hosted unload Bravo',
			'last unload',
			'restore Alpha after last unload',
			'reload window with Alpha',
			'restore Bravo after hosted unload',
			'suspend Bravo',
			'restore Bravo',
			'crash Bravo',
			'recover Bravo',
			'quit',
			'relaunch restore',
			'restore Alpha after relaunch',
			'cancel hosted reload Alpha',
			'cancel window reload with Alpha',
			'cancel quit from Alpha',
			'cancel quit from hidden Bravo',
		]);
		const expectations = createDesktopOmniLifecycleExpectations(
			'/tmp/smoke/Alpha',
			'/tmp/smoke/Bravo',
			'/tmp/smoke/Charlie'
		);
		assert.deepStrictEqual(expectations['hosted reload Alpha'], {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: '/tmp/smoke/Alpha',
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'loaded',
					active: false,
					ariaDescription: '/tmp/smoke/Bravo',
				},
			],
			targetPaths: ['/tmp/smoke/Alpha', '/tmp/smoke/Bravo'],
			crashedRendererCount: 0,
		});
		assert.deepStrictEqual(expectations['hosted unload Bravo'], {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: '/tmp/smoke/Alpha',
				},
				{
					label: 'Bravo',
					state: 'unloaded',
					active: false,
					ariaDescription: '/tmp/smoke/Bravo',
				},
			],
			targetPaths: ['/tmp/smoke/Alpha'],
			crashedRendererCount: 0,
		});
		assert.deepStrictEqual(expectations['last unload'], {
			rows: [
				{
					label: 'Alpha',
					state: 'unloaded',
					active: false,
					ariaDescription: '/tmp/smoke/Alpha',
				},
				{
					label: 'Bravo',
					state: 'unloaded',
					active: false,
					ariaDescription: '/tmp/smoke/Bravo',
				},
			],
			targetPaths: [],
			crashedRendererCount: 0,
		});
		assert.deepStrictEqual(
			expectations['restore Alpha after last unload'],
			{
				rows: [
					{
						label: 'Alpha',
						state: 'active',
						active: true,
						ariaDescription: '/tmp/smoke/Alpha',
					},
					{
						label: 'Bravo',
						state: 'unloaded',
						active: false,
						ariaDescription: '/tmp/smoke/Bravo',
					},
				],
				targetPaths: ['/tmp/smoke/Alpha'],
				crashedRendererCount: 0,
			}
		);
		assert.deepStrictEqual(
			expectations['cancel window reload with Alpha'],
			expectations['cancel hosted reload Alpha']
		);
		// Which rows hold an edit, from the steps of the scenario.
		assert.deepStrictEqual(Object.fromEntries(
			Object.entries(expectations).map(([phase, expectation]) => [
				phase,
				expectation.rows.map(row => row.unsavedEdits ?? 'none').join(),
			])
		), {
			'initial restore': 'none,none',
			'switch to Bravo': 'none,none',
			'switch to Alpha': 'none,none',
			'hosted reload Alpha': 'reported,none',
			'hosted full picker to Bravo': 'none,none',
			'hosted previous loaded to Alpha': 'none,none',
			'hosted next loaded to Bravo': 'none,none',
			'hosted last active to Alpha': 'none,none',
			'hosted quick switch to Bravo': 'none,none',
			'hosted full picker to Charlie': 'none,none',
			'hosted last active from Charlie': 'none,none',
			'hosted quick switch to Charlie': 'none,none',
			'close regular Charlie window': 'none,none',
			'close workspace in Bravo': 'none,none',
			'close second Omni window': 'none,none',
			'hosted unload Bravo': 'none,none',
			'last unload': 'none,none',
			'restore Alpha after last unload': 'none,none',
			'reload window with Alpha': 'reported,none',
			'restore Bravo after hosted unload': 'reported,none',
			'suspend Bravo': 'reported,none',
			'restore Bravo': 'reported,none',
			'crash Bravo': 'reported,backup',
			'recover Bravo': 'reported,reported',
			'relaunch restore': 'backup,reported',
			'restore Alpha after relaunch': 'reported,reported',
			'cancel hosted reload Alpha': 'reported,reported',
			'cancel window reload with Alpha': 'reported,reported',
			'cancel quit from Alpha': 'reported,reported',
			'cancel quit from hidden Bravo': 'reported,reported',
		});
		assert.deepStrictEqual(expectations['crash Bravo'], {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: '/tmp/smoke/Alpha',
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'crashed',
					active: true,
					ariaDescription: '/tmp/smoke/Bravo',
					unsavedEdits: 'backup',
				},
			],
			targetPaths: ['/tmp/smoke/Alpha'],
			crashedRendererCount: 1,
		});
		assert.strictEqual(
			expectations['recover Bravo']?.crashedRendererCount,
			0
		);
		assert.deepStrictEqual(expectations['relaunch restore'], {
			rows: [
				{
					label: 'Alpha',
					state: 'dormant',
					active: false,
					ariaDescription: '/tmp/smoke/Alpha',
					unsavedEdits: 'backup',
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: '/tmp/smoke/Bravo',
					unsavedEdits: 'reported',
				},
			],
			targetPaths: ['/tmp/smoke/Bravo'],
			crashedRendererCount: 0,
		});

		const expected = {
			rows: [
				{
					label: 'Alpha',
					state: 'active' as const,
					active: true,
					ariaDescription: '/tmp/smoke/Alpha',
				},
				{
					label: 'Bravo',
					state: 'dormant' as const,
					active: false,
					ariaDescription: '/tmp/smoke/Bravo',
				},
			],
			targetPaths: ['/tmp/smoke/Alpha'],
			crashedRendererCount: 0,
		};
		const valid = {
			rows: [
				{
					label: 'Alpha',
					state: 'active' as const,
					active: true,
					ariaLabel: 'Alpha, /tmp/smoke/Alpha, Active',
				},
				{
					label: 'Bravo',
					state: 'dormant' as const,
					active: false,
					ariaLabel: 'Bravo, /tmp/smoke/Bravo, Dormant',
				},
			],
			targetPaths: ['/tmp/smoke/Alpha'],
			shellResponsive: true,
			crashedRendererCount: 0,
		};

		assert.doesNotThrow(() => assertDesktopOmniLifecycleObservation(
			'initial restore',
			valid,
			expected
		));

		for (const [name, observation] of [
			['wrong active flag', {
				...valid,
				rows: valid.rows.map(row => row.label === 'Alpha'
					? { ...row, active: false }
					: row),
			}],
			['unresponsive shell', {
				...valid,
				shellResponsive: false,
			}],
			['missing ARIA', {
				...valid,
				rows: valid.rows.map(row => row.label === 'Alpha'
					? { ...row, ariaLabel: undefined }
					: row),
			}],
			['malformed ARIA', {
				...valid,
				rows: valid.rows.map(row => row.label === 'Alpha'
					? { ...row, ariaLabel: 'Alpha, Active' }
					: row),
			}],
			['wrong ARIA description', {
				...valid,
				rows: valid.rows.map(row => row.label === 'Alpha'
					? {
						...row,
						ariaLabel:
							'Alpha, /tmp/smoke/Wrong, Active',
					}
					: row),
			}],
			['wrong state', {
				...valid,
				rows: valid.rows.map(row => row.label === 'Bravo'
					? { ...row, state: 'loaded' as const }
					: row),
			}],
			['wrong target', {
				...valid,
				targetPaths: ['/tmp/smoke/Bravo'],
			}],
			['wrong crashed renderer count', {
				...valid,
				crashedRendererCount: 1,
			}],
		] as const) {
			assert.throws(
				() => assertDesktopOmniLifecycleObservation(
					'initial restore',
					observation,
					expected
				),
				new RegExp(`initial restore.*observed`),
				name
			);
		}
	});

	test('requires exactly the expected unsaved edits in a row name', () => {
		const accepts = (
			unsavedEdits: 'reported' | 'backup' | undefined,
			ending: string
		) => {
			const row = {
				label: 'Alpha',
				state: 'active' as const,
				active: true,
			};
			try {
				assertDesktopOmniLifecycleObservation('initial restore', {
					rows: [{
						...row,
						ariaLabel: `Alpha, /tmp/smoke/Alpha, Active${ending}`,
					}],
					targetPaths: [],
					shellResponsive: true,
					crashedRendererCount: 0,
				}, {
					rows: [{
						...row,
						ariaDescription: '/tmp/smoke/Alpha',
						unsavedEdits,
					}],
					targetPaths: [],
					crashedRendererCount: 0,
				});
				return true;
			} catch {
				return false;
			}
		};
		const endings = [
			'',
			', unsaved edits',
			', unsaved edits, backed up',
			', something else',
			', ',
		];

		assert.deepStrictEqual(
			([undefined, 'reported', 'backup'] as const).map(unsavedEdits =>
				endings.filter(ending => accepts(unsavedEdits, ending))
			),
			[[endings[0]], [endings[1]], [endings[2]]]
		);
	});

	test('bounds a never-resolving renderer probe by the phase deadline',
		async () => {
			await assert.rejects(
				runDesktopOmniBoundedProbe(
					Date.now() + 10,
					'initial restore configuration probe',
					() => new Promise<never>(() => undefined)
				),
				/Timed out during initial restore configuration probe/
			);
		}
	);

	test('observes a started probe that misses the deadline before racing',
		async t => {
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown): void => {
				unhandled.push(reason);
			};
			process.on('unhandledRejection', onUnhandled);
			t.after(() => process.off('unhandledRejection', onUnhandled));

			// The probe is scheduled after the first clock read and the race
			// checks the deadline on the second.
			const deadline = Date.now() + 1_000;
			let clockReads = 0;
			const now = t.mock.method(
				Date,
				'now',
				() => clockReads++ === 0 ? deadline - 1 : deadline
			);
			let probeSettled!: Promise<never>;
			const result = runDesktopOmniBoundedProbe(
				deadline,
				'late probe',
				() => probeSettled = Promise.reject(new Error('probe failed'))
			);
			now.mock.restore();

			await assert.rejects(result, /Timed out during late probe/);
			await assert.rejects(probeSettled, /probe failed/);
			// Unhandled rejections are reported after the current macrotask.
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.deepStrictEqual(unhandled, []);
		}
	);

	test('targets the exact hosted instance through the smoke driver',
		async () => {
			const calls: string[] = [];
			const page = {
				async evaluate(
					callback: (instanceId: string) => Promise<void>,
					instanceId: string
				): Promise<void> {
					const targetGlobal = globalThis as unknown as {
						__hucodeOmniSmokeTestDriver?: {
							crashWorkspace(id: string): Promise<void>;
						};
					};
					targetGlobal.__hucodeOmniSmokeTestDriver = {
						async crashWorkspace(id): Promise<void> {
							calls.push(id);
						},
					};
					try {
						await callback(instanceId);
					} finally {
						delete targetGlobal.__hucodeOmniSmokeTestDriver;
					}
				},
			};

			await crashWorkbenchThroughSmokeDriver(
				page as never,
				'bravo-instance',
				Date.now() + 500
			);
			assert.deepStrictEqual(calls, ['bravo-instance']);
		}
	);

	test('reports a timed-out smoke-driver call with diagnostics',
		{ timeout: 500 },
		async () => {
			const page = {
				evaluate(): Promise<never> {
					return new Promise(() => undefined);
				},
			};

			await assert.rejects(
				crashWorkbenchThroughSmokeDriver(
					page as never,
					'bravo-instance',
					Date.now() + 50,
					async () => 'Projects rows: [{"label":"Bravo","state":"loaded"}]'
				),
				error => {
					const message = (error as Error).message;
					assert.match(
						message,
						/Timed out during crash Bravo smoke-driver call/
					);
					assert.match(message, /Projects rows: .*"state":"loaded"/);
					return true;
				}
			);
		}
	);

	test('reports failed smoke-driver diagnostics', async () => {
		const page = {
			evaluate(): Promise<never> {
				return new Promise(() => undefined);
			},
		};

		await assert.rejects(
			crashWorkbenchThroughSmokeDriver(
				page as never,
				'bravo-instance',
				Date.now() + 20,
				async () => {
					throw new Error('ps unavailable');
				}
			),
			error => {
				const message = (error as Error).message;
				assert.match(
					message,
					/Timed out during crash Bravo smoke-driver call/
				);
				assert.match(message, /crash diagnostics failed: Error: ps unavailable/);
				return true;
			}
		);
	});

	test('lists only the packaged application processes', async () => {
		const listing = await describeDesktopOmniProcesses(
			'/opt/VSCode-linux-x64/hucode',
			async (file, args) => {
				assert.strictEqual(file, 'ps');
				assert.deepStrictEqual(args, ['-eo', 'pid,ppid,stat,etimes,args']);
				return [
					'    PID    PPID STAT ELAPSED COMMAND',
					'      1       0 Ss       900 /sbin/init',
					'   4242    4200 Sl        30 /opt/VSCode-linux-x64/hucode --type=zygote',
					'   4300    4242 D         12 /opt/VSCode-linux-x64/hucode --type=renderer',
					'',
				].join('\n');
			}
		);
		assert.strictEqual(
			listing,
			[
				'Application processes:',
				'4242    4200 Sl        30 /opt/VSCode-linux-x64/hucode --type=zygote',
				'4300    4242 D         12 /opt/VSCode-linux-x64/hucode --type=renderer',
			].join('\n')
		);
		assert.strictEqual(
			await describeDesktopOmniProcesses('/opt/other', async () => 'PID\n'),
			'Application processes:\n<none>'
		);
	});

	test('formats phase-specific unexpected-exit diagnostics', () => {
		assert.strictEqual(
			formatDesktopOmniUnexpectedExit('relaunch restore', 7, null),
			'Packaged application exited during relaunch restore ' +
				'(code=7, signal=null)'
		);
		assert.strictEqual(
			formatDesktopOmniUnexpectedExit('quit', 0, null),
			'Packaged application exited during quit (code=0, signal=null)'
		);
	});

	test('distinguishes Omni from regular application renderers', () => {
		assert.deepStrictEqual(
			summarizeDesktopOmniRenderers([
				'devtools://devtools/bundled/inspector.html',
				'chrome-devtools://devtools/bundled/inspector.html',
				'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
				'vscode-file://vscode-app/vs/code/electron-browser/' +
					'workbench/workbench.html',
			]),
			{
				rendererUrls: [
					'devtools://devtools/bundled/inspector.html',
					'chrome-devtools://devtools/bundled/inspector.html',
					'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
					'vscode-file://vscode-app/vs/code/electron-browser/' +
						'workbench/workbench.html',
				],
				applicationRendererCount: 2,
				omniRendererCount: 1,
			}
		);
	});

	test('counts blank and error pages as fallback renderers', () => {
		assert.deepStrictEqual(
			summarizeDesktopOmniRenderers([
				'devtools://devtools/bundled/inspector.html',
				'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
				'about:blank',
				'chrome-error://chromewebdata/',
			]),
			{
				rendererUrls: [
					'devtools://devtools/bundled/inspector.html',
					'vscode-file://vscode-app/vs/hucode/electron-browser/omni.html',
					'about:blank',
					'chrome-error://chromewebdata/',
				],
				applicationRendererCount: 3,
				omniRendererCount: 1,
			}
		);
	});

	test('shares the remaining timeout across CDP launch attempts', () => {
		assert.strictEqual(
			getDesktopOmniLaunchAttemptDeadline(46_000, 1_000, 3),
			16_000
		);
		assert.strictEqual(
			getDesktopOmniLaunchAttemptDeadline(46_000, 31_000, 1),
			46_000
		);
	});

});
