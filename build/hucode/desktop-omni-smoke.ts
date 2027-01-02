/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	type Browser,
	type BrowserContext,
	chromium,
	type Page,
} from '@playwright/test';
import { spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { constants, promises as fs } from 'fs';
import { createServer } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
	chooseApplicationMenuEntry,
	getApplicationMenuEntry,
	getDesktopOmniSmokePlatform,
	type IDesktopOmniSmokePlatform,
	runProcess,
} from './desktop-omni-smoke-platform.ts';
import {
	assertCurrentWorkbenchInSmokeSwitcher,
	assertHostedWorkbenchSmokeCommandVisible,
	hostedWorkbenchSmokeCommands,
	openHostedWorkbenchSmokeFile,
	readOmniWorkbenchSmokeRows,
	runHostedWorkbenchClipboardBridgeSmoke,
	runHostedWorkbenchSmokeCommand,
	waitForHostedWorkbenchSmokeEditorContents,
	waitForOmniProjectsSidebarVisibility,
	withHostedWorkbenchSmokeCommandPalette,
} from './omni-hosted-command-smoke.ts';
import {
	assertOmniLandingSmokeState,
	type OmniLandingSmokeState,
} from './omni-landing-smoke.ts';
import { assertHostedSurfacesKeepWindowCenter } from
	'./omni-window-center-smoke.ts';
import {
	ServiceRegistrationOutputScanner,
} from './service-registration-smoke.ts';
import {
	answerHostedWorkbenchSmokePrompt,
	assertHostedWorkbenchSmokeEdit,
	assertHostedWorkbenchSmokeEditIsUnsaved,
	makeHostedWorkbenchSmokeEdit,
	revertHostedWorkbenchSmokeEdit,
	unsavedEditsSmokeFileName,
	unsavedEditsSmokeSavedText,
	waitForHostedWorkbenchSmokeBackup,
} from './omni-unsaved-edits-smoke.ts';

/** Starts of the log lines that the release workflow reads its summary from. */
export const desktopOmniSmokeLogPrefixes = {
	starting: 'Omni lifecycle phase starting: ',
	completed: 'Omni lifecycle phase completed: ',
	windowNotSaved: 'Could not save the application window: ',
	failed: 'Packaged Omni lifecycle smoke failed: ',
};
const defaultTimeoutMs = 300_000;
const maximumCrashWaitMs = 30_000;
const maximumEditorContentsWaitMs = 30_000;
const commandPaletteWaitMs = 20_000;
const maximumLaunchAttempts = 3;
const maximumLogLength = 64 * 1024;
const pollIntervalMs = 100;
// Bounds one page, so that a hung one cannot use up the wait for a new window.
const windowProbeWaitMs = 5_000;
// Bounds the wait for stdio to close after the process group is gone; output
// that arrived before then is still checked.
const outputStreamEndWaitMs = 5_000;
const workbenchLabels = ['Alpha', 'Bravo'] as const;
const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'..',
	'..'
);
const smokeArtifactRoot = path.join(
	repoRoot,
	'.build',
	'hucode-smoke-artifacts'
);

type DesktopOmniTemporaryRootRemover = (
	temporaryRoot: string,
	options: {
		readonly recursive: true;
		readonly force: true;
		readonly maxRetries: number;
		readonly retryDelay: number;
	}
) => Promise<void>;

type DesktopOmniWorkbenchLabel = typeof workbenchLabels[number];
const desktopOmniWorkbenchStates = [
	'restore-pending',
	'loading',
	'active',
	'loaded',
	'dormant',
	'unloaded',
	'missing',
	'crashed',
] as const;
type DesktopOmniWorkbenchState = typeof desktopOmniWorkbenchStates[number];
const desktopOmniWorkbenchStateSet = new Set<string>(
	desktopOmniWorkbenchStates
);

function isDesktopOmniWorkbenchState(
	value: string
): value is DesktopOmniWorkbenchState {
	return desktopOmniWorkbenchStateSet.has(value);
}

interface IDesktopOmniResolvedConfiguration {
	readonly isOmniWindow?: boolean;
	readonly isHostedOmniWorkspace?: boolean;
	readonly hostedInstanceId?: string;
	readonly workspace?: {
		readonly uri?: {
			readonly scheme?: string;
			readonly path?: string;
		};
	};
}

/**
 * Serializable renderer information used to classify CDP targets.
 */
export interface IDesktopOmniTargetCandidate {
	readonly targetId?: string;
	readonly url: string;
	readonly configuration?: IDesktopOmniResolvedConfiguration;
	readonly configurationError?: string;
	readonly crashed?: boolean;
}

/**
 * One live hosted workbench found through its resolved renderer configuration.
 */
export interface IDesktopOmniWorkbenchTarget {
	readonly targetId?: string;
	readonly url: string;
	readonly worktreePath: string;
	readonly hostedInstanceId: string;
}

/**
 * Strictly classified Omni renderer inventory.
 */
export interface IDesktopOmniTargetInventory {
	readonly shellUrl: string;
	readonly shellTargetId?: string;
	readonly workbenches: readonly IDesktopOmniWorkbenchTarget[];
	readonly crashedRendererUrls: readonly string[];
}

/**
 * One Projects row observed during the lifecycle smoke test.
 */
export interface IDesktopOmniWorkbenchRow {
	readonly label: string;
	readonly state: DesktopOmniWorkbenchState;
	readonly active: boolean;
	readonly ariaLabel?: string;
}

/**
 * Observable shell and target state at one lifecycle phase.
 */
export interface IDesktopOmniLifecycleObservation {
	readonly rows: readonly IDesktopOmniWorkbenchRow[];
	readonly targetPaths: readonly string[];
	readonly shellResponsive: boolean;
	readonly crashedRendererCount: number;
}

/**
 * One Projects row expected during the lifecycle smoke test.
 */
export interface IDesktopOmniExpectedWorkbenchRow {
	readonly label: string;
	readonly state: DesktopOmniWorkbenchState;
	readonly active: boolean;
	readonly ariaDescription: string;
	/**
	 * Unsaved edits that the row names: those a loaded workbench reports, or
	 * those that only a backup holds. Without a value it must not name any.
	 */
	readonly unsavedEdits?: 'reported' | 'backup';
}

/**
 * Expected observable shell and target state at one lifecycle phase.
 */
export interface IDesktopOmniLifecycleExpectation {
	readonly rows: readonly IDesktopOmniExpectedWorkbenchRow[];
	readonly targetPaths: readonly string[];
	readonly crashedRendererCount: number;
}

/**
 * Deterministic persisted state and settings for the lifecycle scenario.
 */
export interface IDesktopOmniSmokeFixture {
	readonly storage: {
		readonly windowsState: object;
		readonly 'hucode.projectManager.projects': object;
	};
	readonly settings: Readonly<Record<string, string>>;
}

/**
 * Named phases emitted in diagnostics by the packaged lifecycle smoke.
 */
export const desktopOmniLifecyclePhases = [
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
] as const;

type DesktopOmniLifecyclePhase = typeof desktopOmniLifecyclePhases[number];

/**
 * Expected UI and renderer inventory for every observable lifecycle phase.
 */
export function createDesktopOmniLifecycleExpectations(
	alphaPath: string,
	bravoPath: string,
	charliePath: string
): Readonly<Partial<Record<
	DesktopOmniLifecyclePhase,
	IDesktopOmniLifecycleExpectation
>>> {
	const alphaActiveBravoLoaded: IDesktopOmniLifecycleExpectation = {
		rows: [
			{
				label: 'Alpha',
				state: 'active',
				active: true,
				ariaDescription: alphaPath,
				unsavedEdits: 'reported',
			},
			{
				label: 'Bravo',
				state: 'loaded',
				active: false,
				ariaDescription: bravoPath,
				unsavedEdits: 'reported',
			},
		],
		targetPaths: [alphaPath, bravoPath],
		crashedRendererCount: 0,
	};
	const createAlphaActiveBravoUnloaded = (
		alphaUnsavedEdits?: 'reported'
	): IDesktopOmniLifecycleExpectation => ({
		rows: [
			{
				label: 'Alpha', state: 'active', active: true,
				ariaDescription: alphaPath,
				...(alphaUnsavedEdits && { unsavedEdits: alphaUnsavedEdits }),
			},
			{
				label: 'Bravo', state: 'unloaded', active: false,
				ariaDescription: bravoPath,
			},
		],
		targetPaths: [alphaPath],
		crashedRendererCount: 0,
	});
	const createBravoActive = (
		targetPaths: readonly string[]
	): IDesktopOmniLifecycleExpectation => ({
		rows: [
			{
				label: 'Alpha', state: 'loaded', active: false,
				ariaDescription: alphaPath,
			},
			{
				label: 'Bravo', state: 'active', active: true,
				ariaDescription: bravoPath,
			},
		],
		targetPaths,
		crashedRendererCount: 0,
	});
	// Charlie is a project, so it has no row under Workbenches.
	const charlieActive: IDesktopOmniLifecycleExpectation = {
		rows: [
			{
				label: 'Alpha', state: 'loaded', active: false,
				ariaDescription: alphaPath,
			},
			{
				label: 'Bravo', state: 'loaded', active: false,
				ariaDescription: bravoPath,
			},
		],
		targetPaths: [alphaPath, bravoPath, charliePath],
		crashedRendererCount: 0,
	};
	return {
		'hosted full picker to Charlie': charlieActive,
		'hosted last active from Charlie':
			createBravoActive([alphaPath, bravoPath, charliePath]),
		'hosted quick switch to Charlie': charlieActive,
		'close regular Charlie window': createBravoActive([alphaPath, bravoPath]),
		'close workspace in Bravo': createBravoActive([alphaPath, bravoPath]),
		'close second Omni window': createBravoActive([alphaPath, bravoPath]),
		'initial restore': {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo',
					state: 'dormant',
					active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath],
			crashedRendererCount: 0,
		},
		'switch to Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'switch to Alpha': {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo',
					state: 'loaded',
					active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted reload Alpha': {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'loaded',
					active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted full picker to Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted previous loaded to Alpha': {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo',
					state: 'loaded',
					active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted next loaded to Bravo': {
			rows: [
				{
					label: 'Alpha', state: 'loaded', active: false,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo', state: 'active', active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted last active to Alpha': {
			rows: [
				{
					label: 'Alpha', state: 'active', active: true,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo', state: 'loaded', active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted quick switch to Bravo': {
			rows: [
				{
					label: 'Alpha', state: 'loaded', active: false,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo', state: 'active', active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'hosted unload Bravo': {
			rows: [
				{
					label: 'Alpha', state: 'active', active: true,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo', state: 'unloaded', active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath],
			crashedRendererCount: 0,
		},
		'last unload': {
			rows: [
				{
					label: 'Alpha', state: 'unloaded', active: false,
					ariaDescription: alphaPath,
				},
				{
					label: 'Bravo', state: 'unloaded', active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [],
			crashedRendererCount: 0,
		},
		'restore Alpha after last unload': createAlphaActiveBravoUnloaded(),
		'reload window with Alpha': createAlphaActiveBravoUnloaded('reported'),
		'restore Bravo after hosted unload': {
			rows: [
				{
					label: 'Alpha', state: 'loaded', active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo', state: 'active', active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'suspend Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'active',
					active: true,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'dormant',
					active: false,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath],
			crashedRendererCount: 0,
		},
		'restore Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'crash Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'crashed',
					active: true,
					ariaDescription: bravoPath,
					unsavedEdits: 'backup',
				},
			],
			targetPaths: [alphaPath],
			crashedRendererCount: 1,
		},
		'recover Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
					unsavedEdits: 'reported',
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
		'relaunch restore': {
			rows: [
				{
					label: 'Alpha',
					state: 'dormant',
					active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'backup',
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
					unsavedEdits: 'reported',
				},
			],
			targetPaths: [bravoPath],
			crashedRendererCount: 0,
		},
		'restore Alpha after relaunch': alphaActiveBravoLoaded,
		'cancel hosted reload Alpha': alphaActiveBravoLoaded,
		'cancel window reload with Alpha': alphaActiveBravoLoaded,
		'cancel quit from Alpha': alphaActiveBravoLoaded,
		'cancel quit from hidden Bravo': {
			rows: [
				{
					label: 'Alpha',
					state: 'loaded',
					active: false,
					ariaDescription: alphaPath,
					unsavedEdits: 'reported',
				},
				{
					label: 'Bravo',
					state: 'active',
					active: true,
					ariaDescription: bravoPath,
					unsavedEdits: 'reported',
				},
			],
			targetPaths: [alphaPath, bravoPath],
			crashedRendererCount: 0,
		},
	};
}

interface IDesktopOmniLaunch {
	readonly browser: Browser;
	readonly child: ChildProcess;
	readonly getSpawnError: () => Error | undefined;
}

interface IDesktopOmniRuntimeInventory {
	readonly inventory: IDesktopOmniTargetInventory;
	readonly pagesByTargetId: ReadonlyMap<string, Page>;
}

/**
 * Parsed command-line options for the packaged Omni lifecycle smoke.
 */
export interface IDesktopOmniSmokeOptions {
	readonly executablePath: string;
	readonly timeoutMs: number;
}

/**
 * Renderer counts observed through the packaged application's CDP endpoint.
 */
export interface IDesktopOmniRendererSummary {
	readonly rendererUrls: readonly string[];
	readonly applicationRendererCount: number;
	readonly omniRendererCount: number;
}

/**
 * Parses the packaged Omni lifecycle smoke command line.
 */
export function parseDesktopOmniSmokeOptions(
	args: readonly string[]
): IDesktopOmniSmokeOptions {
	let executablePath: string | undefined;
	let timeoutMs = defaultTimeoutMs;

	for (let index = 0; index < args.length; index++) {
		const argument = args[index];
		switch (argument) {
			case '--app':
			case '--executable': {
				executablePath = args[++index];
				if (!executablePath) {
					throw new Error(`${argument} requires a path`);
				}
				break;
			}
			case '--timeout-ms': {
				const value = args[++index];
				timeoutMs = Number(value);
				if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
					throw new Error(`Invalid --timeout-ms value: ${value}`);
				}
				break;
			}
			default:
				throw new Error(`Unknown argument: ${argument}`);
		}
	}

	if (!executablePath) {
		throw new Error(
			'Pass --executable <path> or --app <packaged-app-directory>'
		);
	}

	return { executablePath, timeoutMs };
}

/**
 * Builds arguments for an isolated packaged Hucode lifecycle with CDP enabled.
 */
export function buildDesktopOmniSmokeArguments(
	userDataDir: string,
	extensionsDir: string,
	remoteDebuggingPort: number
): string[] {
	return [
		`--user-data-dir=${userDataDir}`,
		`--shared-data-dir=${path.join(userDataDir, 'shared')}`,
		`--extensions-dir=${extensionsDir}`,
		`--remote-debugging-port=${remoteDebuggingPort}`,
		'--disable-extensions',
		'--disable-workspace-trust',
		'--skip-release-notes',
		'--skip-welcome',
		'--password-store=basic',
		'--enable-smoke-test-driver',
	];
}

/**
 * Creates the direct FileStorage payload and user settings for two retained
 * arbitrary-folder workbenches and one project.
 */
export function createDesktopOmniSmokeFixture(
	alphaPath: string,
	bravoPath: string,
	charliePath: string
): IDesktopOmniSmokeFixture {
	const createRetainedWorkbench = (
		id: string,
		label: DesktopOmniWorkbenchLabel,
		worktreePath: string,
		order: number,
		lastActiveAt: number
	) => ({
		id,
		folderUri: {
			scheme: 'file',
			path: toSmokeUriPath(worktreePath),
		},
		label,
		desiredState: 'loaded',
		order,
		lastActiveAt,
	});

	return {
		storage: {
			windowsState: {
				lastActiveWindow: {
					windowKind: 'omni',
					omniActiveWorktreePath: alphaPath,
					omniRetainedWorkbenches: [
						createRetainedWorkbench(
							'smoke-alpha',
							'Alpha',
							alphaPath,
							0,
							2
						),
						createRetainedWorkbench(
							'smoke-bravo',
							'Bravo',
							bravoPath,
							1,
							1
						),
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
					rootPath: charliePath,
					pinned: false,
					order: 0,
				}],
			},
		},
		settings: {
			'window.restoreWindows': 'one',
			'window.confirmBeforeClose': 'never',
			// Native dialogs are out of reach of the browser protocol.
			'window.dialogStyle': 'custom',
			'hucode.omni.restoreHostedWorkbenches': 'active',
		},
	};
}

/**
 * Classifies application targets by their resolved sandbox configuration.
 */
export function classifyDesktopOmniTargets(
	candidates: readonly IDesktopOmniTargetCandidate[],
	expectedWorktreePaths: readonly string[]
): IDesktopOmniTargetInventory {
	const expectedPaths = new Set(expectedWorktreePaths.map(normalizeSmokePath));
	const shellCandidates: IDesktopOmniTargetCandidate[] = [];
	const workbenches: IDesktopOmniWorkbenchTarget[] = [];
	const crashedRendererUrls: string[] = [];

	for (const candidate of candidates) {
		if (/^(?:chrome-)?devtools:\/\//.test(candidate.url)) {
			continue;
		}
		if (candidate.crashed) {
			crashedRendererUrls.push(candidate.url);
			continue;
		}

		const configuration = candidate.configuration;
		if (
			configuration?.isOmniWindow === true &&
			configuration.isHostedOmniWorkspace !== true
		) {
			shellCandidates.push(candidate);
			continue;
		}

		if (configuration?.isHostedOmniWorkspace === true) {
			const hostedInstanceId = configuration.hostedInstanceId;
			const workspaceUri = configuration.workspace?.uri;
			const worktreePath = workspaceUri?.scheme === 'file' &&
					typeof workspaceUri.path === 'string'
				? fromSmokeUriPath(workspaceUri.path)
				: undefined;
			if (
				!hostedInstanceId ||
				!worktreePath ||
				!expectedPaths.has(worktreePath)
			) {
				throw new Error(
					`Observed invalid hosted target ${JSON.stringify(candidate)}`
				);
			}

			workbenches.push({
				...(candidate.targetId === undefined
					? {}
					: { targetId: candidate.targetId }),
				url: candidate.url,
				worktreePath,
				hostedInstanceId,
			});
			continue;
		}

		throw new Error(
			'Unclassified application target ' +
				JSON.stringify(candidate)
		);
	}

	if (shellCandidates.length !== 1) {
		throw new Error(
			'Expected exactly one Omni shell target, observed ' +
				`${shellCandidates.length}: ${JSON.stringify(shellCandidates)}`
		);
	}

	for (const worktreePath of expectedPaths) {
		const matching = workbenches.filter(
			target => target.worktreePath === worktreePath
		);
		if (matching.length > 1) {
			throw new Error(
				`Expected at most one live hosted target for ${worktreePath}, ` +
					`observed ${matching.length}: ${JSON.stringify(matching)}`
			);
		}
	}

	const instanceIds = workbenches.map(target => target.hostedInstanceId);
	if (new Set(instanceIds).size !== instanceIds.length) {
		throw new Error(
			'Hosted target instance IDs are not unique: ' +
				JSON.stringify(workbenches)
		);
	}

	const shell = shellCandidates[0];
	return {
		shellUrl: shell.url,
		...(shell.targetId === undefined
			? {}
			: { shellTargetId: shell.targetId }),
		workbenches,
		crashedRendererUrls,
	};
}

/**
 * Verifies exact visible lifecycle state without depending on renderer order.
 */
export function assertDesktopOmniLifecycleObservation(
	phase: DesktopOmniLifecyclePhase,
	observation: IDesktopOmniLifecycleObservation,
	expectation: IDesktopOmniLifecycleExpectation
): void {
	const normalizeRows = (rows: readonly Pick<
		IDesktopOmniWorkbenchRow,
		'label' | 'state' | 'active'
	>[]) =>
		[...rows]
			.map(row => ({
				label: row.label,
				state: row.state,
				active: row.active,
			}))
			.sort((a, b) => a.label.localeCompare(b.label));
	const expectedRows = normalizeRows(expectation.rows);
	const observedRows = normalizeRows(observation.rows);
	const expectedTargets = expectation.targetPaths
		.map(normalizeSmokePath)
		.sort();
	const observedTargets = observation.targetPaths
		.map(normalizeSmokePath)
		.sort();
	const invalidAriaRows = observation.rows.filter(row => {
		const expectedRow = expectation.rows.find(
			candidate => candidate.label === row.label
		);
		const expectedStateLabel =
			row.state === 'restore-pending'
				? 'Loading'
				: row.state.charAt(0).toUpperCase() + row.state.slice(1);
		const ariaParts = row.ariaLabel?.split(', ');
		return (
			!ariaParts ||
			ariaParts[0] !== row.label ||
			!expectedRow ||
			normalizeSmokePath(ariaParts[1] ?? '') !==
				normalizeSmokePath(expectedRow.ariaDescription) ||
			ariaParts.slice(2).join(', ') !== expectedStateLabel +
				getUnsavedEditsEnding(expectedRow.unsavedEdits)
		);
	});

	if (
		!observation.shellResponsive ||
		JSON.stringify(observedRows) !== JSON.stringify(expectedRows) ||
		JSON.stringify(observedTargets) !== JSON.stringify(expectedTargets) ||
		observation.crashedRendererCount !==
			expectation.crashedRendererCount ||
		invalidAriaRows.length
	) {
		throw new Error(
			`${phase}: expected ${JSON.stringify({
				rows: expectation.rows,
				targetPaths: expectedTargets,
				shellResponsive: true,
				crashedRendererCount: expectation.crashedRendererCount,
			})}, observed ${JSON.stringify({
				rows: observedRows,
				targetPaths: observedTargets,
				shellResponsive: observation.shellResponsive,
				crashedRendererCount: observation.crashedRendererCount,
				invalidAriaRows,
			})}`
		);
	}
}

/** Returns how the accessible name of a row ends. */
function getUnsavedEditsEnding(
	unsavedEdits: IDesktopOmniExpectedWorkbenchRow['unsavedEdits']
): string {
	switch (unsavedEdits) {
		case 'reported': return ', unsaved edits';
		case 'backup': return ', unsaved edits, backed up';
		default: return '';
	}
}

/**
 * Formats an application exit with the lifecycle phase that observed it.
 */
export function formatDesktopOmniUnexpectedExit(
	phase: DesktopOmniLifecyclePhase,
	exitCode: number | null,
	signalCode: NodeJS.Signals | null
): string {
	return (
		`Packaged application exited during ${phase} ` +
		`(code=${exitCode}, signal=${signalCode})`
	);
}

/**
 * Summarizes Hucode application renderer URLs exposed through CDP.
 */
export function summarizeDesktopOmniRenderers(
	rendererUrls: readonly string[]
): IDesktopOmniRendererSummary {
	const relevantRendererUrls = rendererUrls.filter(url =>
		!/^(?:chrome-)?devtools:\/\//.test(url)
	);
	const omniRendererUrls = relevantRendererUrls.filter(url =>
		/\/vs\/hucode\/electron-browser\/omni(?:-dev)?\.html(?:[?#]|$)/
			.test(url)
	);

	return {
		rendererUrls: [...rendererUrls],
		applicationRendererCount: relevantRendererUrls.length,
		omniRendererCount: omniRendererUrls.length,
	};
}

/**
 * Allocates a fair portion of the remaining timeout to one CDP bind attempt.
 */
export function getDesktopOmniLaunchAttemptDeadline(
	deadline: number,
	now: number,
	attemptsRemaining: number
): number {
	return Math.min(
		deadline,
		now + Math.max(1, Math.floor((deadline - now) / attemptsRemaining))
	);
}

/**
 * Runs the packaged Omni hosted-workbench lifecycle scenario.
 */
export async function runDesktopOmniSmoke(
	options: IDesktopOmniSmokeOptions
): Promise<IDesktopOmniRendererSummary> {
	const platform = getDesktopOmniSmokePlatform(process.platform);
	const executablePath = await resolveDesktopOmniExecutable(
		options.executablePath,
		platform.executableName
	);
	// The temporary folder of Windows can have a short name, such as RUNNER~1,
	// that the application replaces with the real one.
	const temporaryRoot = normalizeSmokePath(await fs.realpath(
		await fs.mkdtemp(path.join(os.tmpdir(), 'hucode-desktop-omni-smoke-'))
	));
	const userDataDir = path.join(temporaryRoot, 'user-data');
	const extensionsDir = path.join(temporaryRoot, 'extensions');
	const alphaPath = path.join(temporaryRoot, 'Alpha');
	const bravoPath = path.join(temporaryRoot, 'Bravo');
	const bridgeFileName = 'omni-bridge-smoke.txt';
	const charliePath = path.join(temporaryRoot, 'Charlie');
	const fixture = createDesktopOmniSmokeFixture(
		alphaPath,
		bravoPath,
		charliePath
	);
	await Promise.all([
		fs.mkdir(path.join(userDataDir, 'User', 'globalStorage'), {
			recursive: true,
		}),
		fs.mkdir(extensionsDir, { recursive: true }),
		fs.mkdir(alphaPath, { recursive: true }),
		fs.mkdir(bravoPath, { recursive: true }),
		// Git reports the path of a project, and spells it differently from the
		// application on Windows.
		runProcess('git', ['init', '--quiet', charliePath]),
	]);
	await Promise.all([
		fs.writeFile(path.join(alphaPath, bridgeFileName), ''),
		...[alphaPath, bravoPath].map(folderPath => fs.writeFile(
			path.join(folderPath, unsavedEditsSmokeFileName),
			unsavedEditsSmokeSavedText
		)),
		fs.writeFile(
			path.join(userDataDir, 'User', 'globalStorage', 'storage.json'),
			JSON.stringify(fixture.storage, null, 4)
		),
		fs.writeFile(
			path.join(userDataDir, 'User', 'settings.json'),
			JSON.stringify(fixture.settings, null, 4)
		),
	]);

	const expectedPaths = [alphaPath, bravoPath, charliePath];
	const lifecycleExpectations = createDesktopOmniLifecycleExpectations(
		alphaPath,
		bravoPath,
		charliePath
	);
	const crashedPages = new Set<Page>();
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	const attachedPages = new WeakSet<Page>();
	let launch: IDesktopOmniLaunch | undefined;
	let output = '';
	const appendOutput = (chunk: Buffer): void => {
		output = (output + chunk.toString()).slice(-maximumLogLength);
	};
	const serviceRegistrationScanner = new ServiceRegistrationOutputScanner();
	// The pictures show how the application looks. They assert nothing, so a
	// failure to take one must not fail the smoke.
	const captureWindow = async (
		name: string,
		child = launch?.child
	): Promise<void> => {
		if (!child || !platform.captureWindow) {
			return;
		}
		const filePath = path.join(smokeArtifactRoot, `${name}.png`);
		try {
			await fs.mkdir(smokeArtifactRoot, { recursive: true });
			await platform.captureWindow(child, filePath);
			console.log(`Saved the application window to ${filePath}`);
		} catch (error) {
			warnWindowNotSaved(name, error);
		}
	};
	const captureFailedLaunch = (child: ChildProcess) =>
		captureWindow('launch-failure', child);
	let result:
		| { readonly kind: 'passed'; readonly summary: IDesktopOmniRendererSummary }
		| {
			readonly kind: 'failed';
			readonly failureDetail: string;
			readonly diagnostics: string[];
		};

	try {
		const deadline = Date.now() + options.timeoutMs;
		launch = await launchDesktopOmni(
			platform,
			executablePath,
			userDataDir,
			extensionsDir,
			deadline,
			'initial restore',
			appendOutput,
			serviceRegistrationScanner,
			captureFailedLaunch
		);
		captureDesktopPageDiagnostics(
			launch.browser,
			attachedPages,
			pageErrors,
			consoleErrors
		);

		let runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'initial restore',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'initial restore')
		);
		let shellPage = getShellPage(runtime);
		await assertDesktopOmniLanding(
			shellPage,
			'hidden',
			getRemainingTimeout(deadline)
		);
		const initialAlpha = getWorkbenchTarget(
			runtime,
			alphaPath
		);

		await clickWorkbenchRow(
			shellPage,
			'Bravo',
			deadline,
			'switch to Bravo'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'switch to Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'switch to Bravo')
		);
		const firstBravo = getWorkbenchTarget(runtime, bravoPath);

		await clickWorkbenchRow(
			shellPage,
			'Alpha',
			deadline,
			'switch to Alpha'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'switch to Alpha',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'switch to Alpha')
		);
		assertSameInstance('Alpha', initialAlpha, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		assertSameInstance('Bravo', firstBravo, getWorkbenchTarget(
			runtime,
			bravoPath
		));

		const alphaBeforeReload = getWorkbenchTarget(runtime, alphaPath);
		let hostedPage = getTargetPage(runtime, alphaBeforeReload);
		await getPageContext(shellPage).grantPermissions([
			'clipboard-read',
			'clipboard-write',
		]);
		await runHostedWorkbenchClipboardBridgeSmoke({
			keyboardPage: hostedPage,
			shellPage,
			surface: hostedPage,
			fileName: bridgeFileName,
			timeoutMs: getRemainingTimeout(deadline),
			readClipboardText: () => hostedPage.evaluate(() => (
				globalThis as unknown as {
					readonly navigator: {
						readonly clipboard: { readText(): Promise<string> };
					};
				}
			).navigator.clipboard.readText()),
			writeClipboardText: text => hostedPage.evaluate(value => (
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
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			getRemainingTimeout(deadline)
		);
		await waitForOmniProjectsSidebarVisibility(
			shellPage,
			false,
			getRemainingTimeout(deadline)
		);
		await waitForHostedWorkspaceSidebarLayout(
			shellPage,
			hostedPage,
			false,
			deadline
		);
		await captureWindow('two-workbenches-projects-hidden');
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			getRemainingTimeout(deadline)
		);
		await waitForOmniProjectsSidebarVisibility(
			shellPage,
			true,
			getRemainingTimeout(deadline)
		);
		await waitForHostedWorkspaceSidebarLayout(
			shellPage,
			hostedPage,
			true,
			deadline
		);
		await captureWindow('two-workbenches-projects-visible');
		if (platform.captureWindow) {
			await withHostedWorkbenchSmokeCommandPalette(
				hostedPage,
				hostedPage,
				Math.min(getRemainingTimeout(deadline), commandPaletteWaitMs),
				() => captureWindow('command-palette')
			).catch(error => warnWindowNotSaved('command-palette', error));
		}
		await assertHostedSurfacesKeepWindowCenter({
			shellPage,
			keyboardPage: hostedPage,
			surface: hostedPage,
			timeoutMs: getRemainingTimeout(deadline),
		});
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			hostedPage,
			deadline,
			'before hosted reload Alpha',
			alphaBeforeReload.hostedInstanceId
		);
		await makeHostedWorkbenchSmokeEdit(
			hostedPage,
			'alpha-edit-before-reload',
			getRemainingTimeout(deadline)
		);
		const reloadNavigation = hostedPage.waitForNavigation({
			waitUntil: 'domcontentloaded',
			timeout: getRemainingTimeout(deadline),
		});
		await Promise.all([
			runHostedWorkbenchSmokeCommand(
				hostedPage,
				hostedPage,
				hostedWorkbenchSmokeCommands.reloadDesktop,
				getRemainingTimeout(deadline),
				{ surfaceMayClose: true }
			),
			reloadNavigation,
		]);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted reload Alpha',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted reload Alpha'
			)
		);
		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		// A main-process connection left over from the previous document answers
		// each file read again, which repeats the text in the editor.
		await waitForHostedWorkbenchSmokeEditorContents(
			await openHostedWorkbenchSmokeFile(
				hostedPage,
				hostedPage,
				bridgeFileName,
				getRemainingTimeout(deadline)
			),
			await fs.readFile(path.join(alphaPath, bridgeFileName), 'utf8'),
			Math.min(getRemainingTimeout(deadline), maximumEditorContentsWaitMs)
		);
		await assertHostedWorkbenchSmokeEdit(
			hostedPage,
			alphaPath,
			'alpha-edit-before-reload',
			getUnsavedEditTimeout(deadline)
		);
		await revertHostedWorkbenchSmokeEdit(
			hostedPage,
			getUnsavedEditTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.switchWorkbench,
			getRemainingTimeout(deadline),
			{ selectionLabel: 'Bravo' }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted full picker to Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted full picker to Bravo'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.previousLoaded,
			getRemainingTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted previous loaded to Alpha',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted previous loaded to Alpha'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.nextLoaded,
			getRemainingTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted next loaded to Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted next loaded to Bravo'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.lastActive,
			getRemainingTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted last active to Alpha',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted last active to Alpha'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.quickSwitchLoaded,
			getRemainingTimeout(deadline),
			{ selectionLabel: 'Bravo' }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted quick switch to Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted quick switch to Bravo'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.switchWorkbench,
			getRemainingTimeout(deadline),
			{ selectionLabel: 'Charlie' }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted full picker to Charlie',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted full picker to Charlie'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			charliePath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.lastActive,
			getRemainingTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted last active from Charlie',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted last active from Charlie'
			)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.quickSwitchLoaded,
			getRemainingTimeout(deadline),
			{ selectionLabel: 'Charlie' }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted quick switch to Charlie',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted quick switch to Charlie'
			)
		);

		const charlieBeforeReopen = getWorkbenchTarget(runtime, charliePath);
		hostedPage = getTargetPage(runtime, charlieBeforeReopen);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			hostedPage,
			deadline,
			'before reopening Charlie in a regular window',
			charlieBeforeReopen.hostedInstanceId
		);
		reportDesktopOmniPhaseProgress(
			'reopen Charlie in regular window',
			'starting',
			deadline
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.reopenInRegularWindow,
			getRemainingTimeout(deadline),
			{ surfaceMayClose: true }
		);
		const regularCharliePage = await waitForDesktopWindow(
			launch,
			deadline,
			'reopen Charlie in regular window',
			({ isOmniWindow, isHostedOmniWorkspace, workspace }) =>
				!isOmniWindow && !isHostedOmniWorkspace &&
				workspace?.uri?.path !== undefined &&
				normalizeSmokePath(fromSmokeUriPath(workspace.uri.path)) ===
					normalizeSmokePath(charliePath)
		);
		await assertCurrentWorkbenchInSmokeSwitcher(
			regularCharliePage,
			'Charlie',
			getRemainingTimeout(deadline)
		);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			regularCharliePage,
			deadline,
			'regular Charlie window'
		);
		reportDesktopOmniPhaseProgress(
			'reopen Charlie in regular window',
			'completed',
			deadline
		);
		await closeDesktopWindow(
			regularCharliePage,
			deadline,
			'closing the regular Charlie window'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'close regular Charlie window',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'close regular Charlie window'
			)
		);

		// Opens an empty window and leaves the Omni window as it is.
		const alphaBeforeCloseWorkspace = getWorkbenchTarget(runtime, alphaPath);
		const bravoBeforeCloseWorkspace = getWorkbenchTarget(runtime, bravoPath);
		hostedPage = getTargetPage(runtime, bravoBeforeCloseWorkspace);
		reportDesktopOmniPhaseProgress(
			'close workspace in Bravo',
			'starting',
			deadline
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.closeWorkspace,
			getRemainingTimeout(deadline),
			{ surfaceMayClose: true }
		);
		const emptyWindowPage = await waitForDesktopWindow(
			launch,
			deadline,
			'close workspace in Bravo',
			({ isOmniWindow, isHostedOmniWorkspace, workspace }) =>
				!isOmniWindow && !isHostedOmniWorkspace && !workspace
		);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			emptyWindowPage,
			deadline,
			'empty window'
		);
		await closeDesktopWindow(
			emptyWindowPage,
			deadline,
			'closing the empty window'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'close workspace in Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'close workspace in Bravo'
			)
		);
		assertSameInstance(
			'Alpha',
			alphaBeforeCloseWorkspace,
			getWorkbenchTarget(runtime, alphaPath)
		);
		assertSameInstance(
			'Bravo',
			bravoBeforeCloseWorkspace,
			getWorkbenchTarget(runtime, bravoPath)
		);

		hostedPage = getTargetPage(runtime, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		reportDesktopOmniPhaseProgress(
			'open second Omni window',
			'starting',
			deadline
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.newOmniWindow,
			getRemainingTimeout(deadline)
		);
		const firstShellPage = getShellPage(runtime);
		const secondShellPage = await waitForDesktopWindow(
			launch,
			deadline,
			'open second Omni window',
			({ isOmniWindow, isHostedOmniWorkspace }, page) =>
				page !== firstShellPage &&
				!!isOmniWindow && !isHostedOmniWorkspace
		);
		await assertDesktopOmniLanding(
			secondShellPage,
			'catalog',
			getRemainingTimeout(deadline)
		);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			secondShellPage,
			deadline,
			'second Omni window'
		);
		reportDesktopOmniPhaseProgress(
			'open second Omni window',
			'completed',
			deadline
		);
		await captureWindow('second-omni-window');
		await chooseApplicationMenuEntry(
			secondShellPage,
			[/^File/],
			getRemainingTimeout(deadline)
		);
		await assertMenuBelowItsButton(secondShellPage);
		await assertLandingFileMenu(
			secondShellPage,
			getRemainingTimeout(deadline)
		);
		await captureWindow('application-menu');
		await closeApplicationMenu(
			secondShellPage,
			getRemainingTimeout(deadline)
		);
		await assertLandingSubmenus(
			secondShellPage,
			getRemainingTimeout(deadline)
		);
		await closeDesktopWindow(
			secondShellPage,
			deadline,
			'closing the second Omni window',
			() => chooseApplicationMenuEntry(
				secondShellPage,
				[/^File/, /^Close Window/],
				getRemainingTimeout(deadline)
			)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'close second Omni window',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'close second Omni window'
			)
		);

		const bravoBeforeUnload = getWorkbenchTarget(runtime, bravoPath);
		hostedPage = getTargetPage(runtime, bravoBeforeUnload);
		await assertHostedWorkbenchSmokeCommandVisible(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			getRemainingTimeout(deadline)
		);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			hostedPage,
			deadline,
			'before hosted unload Bravo',
			bravoBeforeUnload.hostedInstanceId
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			getRemainingTimeout(deadline),
			{ surfaceMayClose: true }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'hosted unload Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'hosted unload Bravo'
			)
		);
		const alphaBeforeLastUnload = getWorkbenchTarget(runtime, alphaPath);
		hostedPage = getTargetPage(runtime, alphaBeforeLastUnload);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.toggleProjectsSidebar,
			getRemainingTimeout(deadline)
		);
		shellPage = getShellPage(runtime);
		await waitForOmniProjectsSidebarVisibility(
			shellPage,
			false,
			getRemainingTimeout(deadline)
		);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			hostedPage,
			deadline,
			'before last unload',
			alphaBeforeLastUnload.hostedInstanceId
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			getRemainingTimeout(deadline),
			{ surfaceMayClose: true }
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'last unload',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'last unload')
		);
		shellPage = getShellPage(runtime);
		await waitForOmniProjectsSidebarVisibility(
			shellPage,
			true,
			getRemainingTimeout(deadline)
		);
		await assertDesktopOmniLanding(
			shellPage,
			'catalog',
			getRemainingTimeout(deadline)
		);
		await captureWindow('no-open-workbench');
		await clickWorkbenchRow(
			shellPage,
			'Alpha',
			deadline,
			'restore Alpha after last unload'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'restore Alpha after last unload',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'restore Alpha after last unload'
			)
		);
		shellPage = getShellPage(runtime);
		await assertDesktopOmniLanding(
			shellPage,
			'hidden',
			getRemainingTimeout(deadline)
		);

		const alphaBeforeWindowReload = getWorkbenchTarget(runtime, alphaPath);
		hostedPage = getTargetPage(runtime, alphaBeforeWindowReload);
		await settleDesktopOmniRuntimeServiceRegistrationOutput(
			serviceRegistrationScanner,
			runtime,
			deadline,
			'before window reload with Alpha'
		);
		// Alpha keeps this edit until the application quits, also when the
		// window reloads and while Alpha is hidden.
		await makeHostedWorkbenchSmokeEdit(
			hostedPage,
			'alpha-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);
		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.reloadWindow,
			getRemainingTimeout(deadline),
			{ surfaceMayClose: true }
		);
		// The old Alpha satisfies the phase until the window reloads.
		await waitForPageClose(hostedPage, deadline, 'the window reload');
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'reload window with Alpha',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'reload window with Alpha'
			)
		);
		const alphaAfterWindowReload = getWorkbenchTarget(runtime, alphaPath);
		assertNewInstance(
			'window reload with Alpha',
			alphaBeforeWindowReload,
			alphaAfterWindowReload
		);
		await assertHostedWorkbenchSmokeEdit(
			getTargetPage(runtime, alphaAfterWindowReload),
			alphaPath,
			'alpha-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);
		shellPage = getShellPage(runtime);

		await clickWorkbenchRow(
			shellPage,
			'Bravo',
			deadline,
			'restore Bravo after hosted unload'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'restore Bravo after hosted unload',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(
				lifecycleExpectations,
				'restore Bravo after hosted unload'
			)
		);
		const commandRestoredBravo = getWorkbenchTarget(runtime, bravoPath);
		assertNewInstance(
			'hosted unload and restore Bravo',
			firstBravo,
			commandRestoredBravo
		);

		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			getTargetPage(runtime, commandRestoredBravo),
			deadline,
			'before suspend Bravo',
			commandRestoredBravo.hostedInstanceId
		);
		shellPage = getShellPage(runtime);
		await suspendWorkbenchThroughSmokeDriver(
			shellPage,
			commandRestoredBravo.hostedInstanceId,
			deadline
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'suspend Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'suspend Bravo')
		);

		shellPage = getShellPage(runtime);
		await clickWorkbenchRow(
			shellPage,
			'Bravo',
			deadline,
			'restore Bravo'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'restore Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'restore Bravo')
		);
		const restoredBravo = getWorkbenchTarget(runtime, bravoPath);
		assertNewInstance(
			'suspend and restore Bravo',
			commandRestoredBravo,
			restoredBravo
		);

		const bravoPage = getTargetPage(runtime, restoredBravo);
		await settleDesktopOmniServiceRegistrationOutput(
			serviceRegistrationScanner,
			bravoPage,
			deadline,
			'before crash Bravo',
			restoredBravo.hostedInstanceId
		);
		await makeHostedWorkbenchSmokeEdit(
			bravoPage,
			'bravo-edit-before-crash',
			getUnsavedEditTimeout(deadline)
		);
		await waitForHostedWorkbenchSmokeBackup(
			userDataDir,
			'bravo-edit-before-crash',
			getUnsavedEditTimeout(deadline)
		);
		reportDesktopOmniPhaseProgress('crash Bravo', 'starting', deadline);
		const crashShellPage = shellPage;
		await crashWorkbenchThroughSmokeDriver(
			crashShellPage,
			restoredBravo.hostedInstanceId,
			deadline,
			async () => {
				const rows = await readWorkbenchRows(
					crashShellPage,
					deadline,
					'crash Bravo'
				).then(
					value => JSON.stringify(value),
					error => `<rows failed: ${formatError(error)}>`
				);
				const processes =
					await platform.describeProcesses(executablePath);
				return `Projects rows: ${rows}\n${processes}`;
			}
		);
		crashedPages.add(bravoPage);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'crash Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'crash Bravo')
		);
		shellPage = getShellPage(runtime);
		await assertDesktopOmniLanding(
			shellPage,
			'crashed',
			getRemainingTimeout(deadline)
		);

		await clickWorkbenchRow(
			shellPage,
			'Bravo',
			deadline,
			'recover Bravo'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'recover Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'recover Bravo')
		);
		const recoveredBravo = getWorkbenchTarget(runtime, bravoPath);
		assertNewInstance('crash recovery for Bravo', restoredBravo, recoveredBravo);
		await assertHostedWorkbenchSmokeEdit(
			getTargetPage(runtime, recoveredBravo),
			bravoPath,
			'bravo-edit-before-crash',
			getUnsavedEditTimeout(deadline)
		);
		// Quitting must save what the periodic backup has not reached yet.
		await makeHostedWorkbenchSmokeEdit(
			getTargetPage(runtime, recoveredBravo),
			'bravo-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		await settleDesktopOmniRuntimeServiceRegistrationOutput(
			serviceRegistrationScanner,
			runtime,
			deadline,
			'before quit'
		);
		const quitPage = getTargetPage(runtime, recoveredBravo);
		await quitDesktopOmni(
			platform,
			launch,
			quitPage,
			deadline,
			'hosted Bravo target'
		);
		await launch.browser.close().catch(() => undefined);
		launch = undefined;

		// Without hot exit, reloading and quitting must ask about the edits.
		await fs.writeFile(
			path.join(userDataDir, 'User', 'settings.json'),
			JSON.stringify({
				...fixture.settings,
				'files.hotExit': 'off',
			}, null, 4)
		);
		launch = await launchDesktopOmni(
			platform,
			executablePath,
			userDataDir,
			extensionsDir,
			deadline,
			'relaunch restore',
			appendOutput,
			serviceRegistrationScanner,
			captureFailedLaunch
		);
		captureDesktopPageDiagnostics(
			launch.browser,
			attachedPages,
			pageErrors,
			consoleErrors
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'relaunch restore',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(lifecycleExpectations, 'relaunch restore')
		);
		await settleDesktopOmniRuntimeServiceRegistrationOutput(
			serviceRegistrationScanner,
			runtime,
			deadline,
			'after relaunch restore'
		);
		await assertHostedWorkbenchSmokeEdit(
			getTargetPage(runtime, getWorkbenchTarget(runtime, bravoPath)),
			bravoPath,
			'bravo-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		await clickWorkbenchRow(
			getShellPage(runtime),
			'Alpha',
			deadline,
			'restore Alpha after relaunch'
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'restore Alpha after relaunch',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(
				lifecycleExpectations,
				'restore Alpha after relaunch'
			)
		);
		const relaunchedAlpha = getWorkbenchTarget(runtime, alphaPath);
		const relaunchedBravo = getWorkbenchTarget(runtime, bravoPath);
		hostedPage = getTargetPage(runtime, relaunchedAlpha);
		await assertHostedWorkbenchSmokeEdit(
			hostedPage,
			alphaPath,
			'alpha-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.reloadDesktop,
			getRemainingTimeout(deadline)
		);
		await answerHostedWorkbenchSmokePrompt(
			hostedPage,
			'Cancel',
			getUnsavedEditTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'cancel hosted reload Alpha',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(
				lifecycleExpectations,
				'cancel hosted reload Alpha'
			)
		);
		assertSameInstance('Alpha', relaunchedAlpha, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		await assertHostedWorkbenchSmokeEdit(
			hostedPage,
			alphaPath,
			'alpha-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		await runHostedWorkbenchSmokeCommand(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.reloadWindow,
			getRemainingTimeout(deadline)
		);
		await answerHostedWorkbenchSmokePrompt(
			hostedPage,
			'Cancel',
			getUnsavedEditTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'cancel window reload with Alpha',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(
				lifecycleExpectations,
				'cancel window reload with Alpha'
			)
		);
		assertSameInstance('Alpha', relaunchedAlpha, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		assertSameInstance('Bravo', relaunchedBravo, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await assertHostedWorkbenchSmokeEdit(
			hostedPage,
			alphaPath,
			'alpha-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		await platform.requestQuit(
			hostedPage,
			getUnsavedEditTimeout(deadline)
		);
		await answerHostedWorkbenchSmokePrompt(
			hostedPage,
			'Cancel',
			getUnsavedEditTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'cancel quit from Alpha',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(
				lifecycleExpectations,
				'cancel quit from Alpha'
			)
		);
		// Alpha agrees to lose its edit, and Bravo, which is hidden, then keeps
		// the application running. Alpha must not have lost anything.
		await platform.requestQuit(
			hostedPage,
			getUnsavedEditTimeout(deadline)
		);
		await answerHostedWorkbenchSmokePrompt(
			hostedPage,
			'Don\'t Save',
			getUnsavedEditTimeout(deadline)
		);
		const hiddenBravoPage = getTargetPage(runtime, relaunchedBravo);
		await answerHostedWorkbenchSmokePrompt(
			hiddenBravoPage,
			'Cancel',
			getUnsavedEditTimeout(deadline)
		);
		runtime = await waitForDesktopOmniPhase(
			launch,
			deadline,
			'cancel quit from hidden Bravo',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(
				lifecycleExpectations,
				'cancel quit from hidden Bravo'
			)
		);
		assertSameInstance('Alpha', relaunchedAlpha, getWorkbenchTarget(
			runtime,
			alphaPath
		));
		assertSameInstance('Bravo', relaunchedBravo, getWorkbenchTarget(
			runtime,
			bravoPath
		));
		await assertHostedWorkbenchSmokeEditIsUnsaved(
			hostedPage,
			getUnsavedEditTimeout(deadline)
		);
		await assertHostedWorkbenchSmokeEdit(
			hiddenBravoPage,
			bravoPath,
			'bravo-edit-before-quit',
			getUnsavedEditTimeout(deadline)
		);

		result = {
			kind: 'passed',
			summary: summarizeDesktopOmniRenderers(getRendererUrls(launch.browser)),
		};
	} catch (error) {
		await captureWindow('failure');
		// Collect what needs the live browser now; the failure is reported
		// once cleanup has drained the scanned output.
		const inventory = launch
			? await formatDesktopBrowserInventory(launch.browser).catch(
				inventoryError =>
					`<inventory failed: ${formatError(inventoryError)}>`
			)
			: '<application not running>';
		const screenshot = launch
			? await captureDesktopSmokeScreenshot(launch.browser).catch(
				screenshotError =>
					`<screenshot failed: ${formatError(screenshotError)}>`
			)
			: '<application not running>';
		result = {
			kind: 'failed',
			failureDetail: error instanceof Error ? error.message : String(error),
			diagnostics: [
				formatCappedDiagnostics('Browser page errors', pageErrors),
				formatCappedDiagnostics('Browser console errors', consoleErrors),
				`Target inventory:\n${inventory}`,
				`Screenshot: ${screenshot}`,
			],
		};
	}

	let registrationErrors: readonly string[] = [];
	let cleanupFailure: { readonly error: unknown } | undefined;
	try {
		try {
			try {
				await launch?.browser.close().catch(() => undefined);
				if (launch) {
					await platform.stop(launch.child);
				}
			} finally {
				registrationErrors = await finalizeDesktopOmniServiceRegistrationOutput(
					serviceRegistrationScanner
				);
			}
		} finally {
			await removeDesktopOmniTemporaryRoot(temporaryRoot);
		}
	} catch (error) {
		cleanupFailure = { error };
	}
	// A cleanup error is thrown only when there is no smoke failure to report.
	if (
		cleanupFailure &&
		(result.kind === 'failed' || registrationErrors.length > 0)
	) {
		console.error(
			`Omni smoke cleanup failed: ${formatError(cleanupFailure.error)}`
		);
	}

	if (result.kind === 'failed') {
		// A missing service usually breaks startup before any assertion runs,
		// so name it ahead of the symptom it caused.
		throw new Error(
			[
				result.failureDetail,
				`Service registration errors: ${registrationErrors.length > 0
					? `\n${registrationErrors.join('\n')}`
					: '<none>'}`,
				...result.diagnostics,
				`Packaged application output (last ${maximumLogLength} bytes):\n` +
					(output || '<none>'),
			].join('\n\n')
		);
	}
	// The workbench catches these per contribution and keeps running, so no
	// lifecycle assertion notices the features that never started.
	if (registrationErrors.length > 0) {
		throw new Error(
			'The application logged unregistered service dependencies:\n' +
				registrationErrors.join('\n')
		);
	}
	if (cleanupFailure) {
		throw cleanupFailure.error;
	}
	return result.summary;
}

/** Removes a smoke profile, ignoring only exhausted late Chromium cache writes. */
export async function removeDesktopOmniTemporaryRoot(
	temporaryRoot: string,
	remove: DesktopOmniTemporaryRootRemover = fs.rm
): Promise<void> {
	try {
		await remove(temporaryRoot, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 200,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== 'ENOTEMPTY') {
			throw error;
		}
	}
}

/**
 * Resolves a packaged app directory or executable and verifies executability.
 */
export async function resolveDesktopOmniExecutable(
	inputPath: string,
	executableName = 'hucode'
): Promise<string> {
	const resolvedPath = path.resolve(inputPath);
	const stat = await fs.stat(resolvedPath);
	const executablePath = stat.isDirectory()
		? path.join(resolvedPath, executableName)
		: resolvedPath;
	await fs.access(executablePath, constants.X_OK);
	return executablePath;
}

async function launchDesktopOmni(
	platform: IDesktopOmniSmokePlatform,
	executablePath: string,
	userDataDir: string,
	extensionsDir: string,
	deadline: number,
	phase: 'initial restore' | 'relaunch restore',
	appendOutput: (chunk: Buffer) => void,
	serviceRegistrationScanner: ServiceRegistrationOutputScanner,
	onFailedLaunch: (child: ChildProcess) => Promise<void>
): Promise<IDesktopOmniLaunch> {
	// Mirrors every renderer's console, the shell and each hosted workbench,
	// to stderr from the first line, before CDP can attach a listener.
	const environment: NodeJS.ProcessEnv = {
		...createDesktopOmniLaunchEnvironment(process.env),
		ELECTRON_ENABLE_LOGGING: '1',
	};
	let connectionError: Error | undefined;
	for (
		let attempt = 1;
		attempt <= maximumLaunchAttempts && Date.now() < deadline;
		attempt++
	) {
		const port = await getAvailablePort();
		const child = spawn(
			executablePath,
			buildDesktopOmniSmokeArguments(userDataDir, extensionsDir, port),
			{
				detached: platform.detached,
				env: environment,
				stdio: ['ignore', 'pipe', 'pipe'],
			}
		);
		let spawnError: Error | undefined;
		const getSpawnError = () => spawnError;
		child.stdout?.on('data', appendOutput);
		child.stderr?.on('data', appendOutput);
		for (const stream of [child.stdout, child.stderr]) {
			if (stream) {
				serviceRegistrationScanner.attach(stream);
			}
		}
		child.once('error', error => spawnError = error);

		const attemptDeadline = getDesktopOmniLaunchAttemptDeadline(
			deadline,
			Date.now(),
			maximumLaunchAttempts - attempt + 1
		);
		try {
			const browser = await connectToCdp(
				port,
				child,
				attemptDeadline,
				getSpawnError,
				phase
			);
			return { browser, child, getSpawnError };
		} catch (error) {
			connectionError = error instanceof Error
				? error
				: new Error(String(error));
			await onFailedLaunch(child);
			await platform.stop(child);
		}
	}

	throw connectionError ?? new Error('Timed out launching Hucode');
}

async function waitForDesktopOmniPhase(
	launch: IDesktopOmniLaunch,
	deadline: number,
	phase: DesktopOmniLifecyclePhase,
	expectedWorktreePaths: readonly string[],
	crashedPages: ReadonlySet<Page>,
	expectation: IDesktopOmniLifecycleExpectation
): Promise<IDesktopOmniRuntimeInventory> {
	let lastError: Error | undefined;
	while (Date.now() < deadline) {
		ensureChildIsRunning(
			launch.child,
			launch.getSpawnError(),
			phase
		);
		try {
			const runtime = await readDesktopOmniRuntimeInventory(
				launch.browser,
				expectedWorktreePaths,
				crashedPages,
				deadline,
				phase
			);
			const shellPage = getShellPage(runtime);
			const rows = await readWorkbenchRows(
				shellPage,
				deadline,
				phase
			);
			const shellResponsive = await runDesktopOmniBoundedProbe(
				deadline,
				`${phase} shell responsiveness probe`,
				() => shellPage.evaluate(() => {
					const targetGlobal = globalThis as unknown as {
						readonly document?: {
							readonly readyState?: string;
							readonly body?: unknown;
						};
					};
					return (
						targetGlobal.document?.readyState === 'complete' &&
						!!targetGlobal.document.body
					);
				})
			);
			assertDesktopOmniLifecycleObservation(
				phase,
				{
					rows,
					targetPaths: runtime.inventory.workbenches.map(
						target => target.worktreePath
					),
					shellResponsive,
					crashedRendererCount:
						runtime.inventory.crashedRendererUrls.length,
				},
				expectation
			);
			reportDesktopOmniPhaseProgress(phase, 'completed', deadline);
			return runtime;
		} catch (error) {
			lastError = error instanceof Error
				? error
				: new Error(String(error));
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			await delay(Math.min(pollIntervalMs, remaining));
		}
	}

	throw new Error(
		`Timed out during ${phase}: ${lastError?.message ?? 'no observation'}`
	);
}

async function readDesktopOmniRuntimeInventory(
	browser: Browser,
	expectedWorktreePaths: readonly string[],
	crashedPages: ReadonlySet<Page>,
	deadline: number,
	phase: DesktopOmniLifecyclePhase
): Promise<IDesktopOmniRuntimeInventory> {
	const pagesByTargetId = new Map<string, Page>();
	const candidates: IDesktopOmniTargetCandidate[] = [];
	let targetIndex = 0;

	for (const context of browser.contexts()) {
		for (const page of context.pages()) {
			const targetId = String(targetIndex++);
			pagesByTargetId.set(targetId, page);
			if (crashedPages.has(page)) {
				candidates.push({
					targetId,
					url: page.url(),
					crashed: true,
				});
				continue;
			}

			try {
				const configuration = await runDesktopOmniBoundedProbe(
					deadline,
					`${phase} target configuration probe`,
					() => resolveDesktopOmniConfiguration(page)
				);
				candidates.push({
					targetId,
					url: page.url(),
					configuration,
				});
			} catch (error) {
				candidates.push({
					targetId,
					url: page.url(),
					configurationError: error instanceof Error
						? error.message
						: String(error),
				});
			}
		}
	}

	return {
		inventory: classifyDesktopOmniTargets(
			candidates,
			expectedWorktreePaths
		),
		pagesByTargetId,
	};
}

/** Reads which kind of Hucode renderer a page is, from its configuration. */
function resolveDesktopOmniConfiguration(
	page: Page
): Promise<IDesktopOmniResolvedConfiguration> {
	return page.evaluate(async (): Promise<
		IDesktopOmniResolvedConfiguration
	> => {
		const targetWindow = globalThis as unknown as {
			vscode?: {
				context?: {
					resolveConfiguration?: () => Promise<unknown>;
				};
			};
		};
		const resolveConfiguration =
			targetWindow.vscode?.context?.resolveConfiguration;
		if (!resolveConfiguration) {
			throw new Error(
				'window.vscode.context.resolveConfiguration unavailable'
			);
		}
		const value = await resolveConfiguration.call(
			targetWindow.vscode?.context
		) as IDesktopOmniResolvedConfiguration;
		return {
			isOmniWindow: value.isOmniWindow,
			isHostedOmniWorkspace:
				value.isHostedOmniWorkspace,
			hostedInstanceId: value.hostedInstanceId,
			workspace: value.workspace?.uri
				? {
					uri: {
						scheme: value.workspace.uri.scheme,
						path: value.workspace.uri.path,
					},
				}
				: undefined,
		};
	});
}

/** Waits for the page of a window that the lifecycle phases do not expect. */
async function waitForDesktopWindow(
	launch: IDesktopOmniLaunch,
	deadline: number,
	phase: DesktopOmniLifecyclePhase,
	matches: (
		configuration: IDesktopOmniResolvedConfiguration,
		page: Page
	) => boolean
): Promise<Page> {
	let lastError: unknown = 'no matching window';
	while (Date.now() < deadline) {
		ensureChildIsRunning(launch.child, launch.getSpawnError(), phase);
		for (const page of launch.browser.contexts()
			.flatMap(context => context.pages())) {
			try {
				const configuration = await runDesktopOmniBoundedProbe(
					Math.min(deadline, Date.now() + windowProbeWaitMs),
					`${phase} configuration probe`,
					() => resolveDesktopOmniConfiguration(page)
				);
				if (matches(configuration, page)) {
					return page;
				}
			} catch (error) {
				// A page that still loads or already closes has no configuration.
				lastError = error;
			}
		}
		await delay(pollIntervalMs);
	}
	throw new Error(`Timed out during ${phase}: ${formatError(lastError)}`);
}

/**
 * Asserts the landing view, which has the application menu that a workbench
 * otherwise brings along.
 */
async function assertDesktopOmniLanding(
	shellPage: Page,
	state: OmniLandingSmokeState,
	timeoutMs: number
): Promise<void> {
	await assertOmniLandingSmokeState(shellPage, state, timeoutMs);
	await shellPage.locator('.part.titlebar')
		.getByRole('menuitem', { name: 'Application Menu', exact: true })
		.waitFor({
			state: state === 'hidden' ? 'detached' : 'visible',
			timeout: timeoutMs,
		});
}

/** Asserts that the open application menu starts where its button ends. */
async function assertMenuBelowItsButton(shellPage: Page): Promise<void> {
	const button = await shellPage.locator('.menubar .menubar-menu-title')
		.first().boundingBox();
	const menu = await shellPage.locator('.menubar .menubar-menu-items-holder')
		.first().boundingBox();
	if (
		!button || !menu
		|| Math.abs(menu.x - button.x) > 1
		|| Math.abs(menu.y - (button.y + button.height)) > 1
	) {
		throw new Error(
			'The application menu is not below its button: ' +
			JSON.stringify({ button, menu })
		);
	}
}

/** Asserts that only the entries that work without a workbench are enabled. */
async function assertLandingFileMenu(
	shellPage: Page,
	timeoutMs: number
): Promise<void> {
	const enabled: { [label: string]: boolean } = {};
	for (const label of ['Close Workspace', 'Close Window', 'Exit']) {
		enabled[label] = await isApplicationMenuEntryEnabled(
			shellPage,
			new RegExp(`^${label}`),
			timeoutMs
		);
	}
	if (
		enabled['Close Workspace']
		|| !enabled['Close Window']
		|| !enabled.Exit
	) {
		throw new Error(
			`Unexpected File menu without a workbench: ${JSON.stringify(enabled)}`
		);
	}
}

/**
 * Asserts that entries of submenus are disabled that would change the hidden
 * workbench of the shell. Unit tests cannot load what registers these.
 */
async function assertLandingSubmenus(
	shellPage: Page,
	timeoutMs: number
): Promise<void> {
	for (const [path, label] of [
		[[/^File/, /^Preferences/], /^Extensions/],
		[[/^Go/, /^Switch Group/], /^Group 2/],
	] as const) {
		await chooseApplicationMenuEntry(shellPage, path, timeoutMs);
		if (await isApplicationMenuEntryEnabled(shellPage, label, timeoutMs)) {
			throw new Error(
				`${path.join(' > ')} > ${label} is enabled without a workbench`
			);
		}
		await closeApplicationMenu(shellPage, timeoutMs);
	}
}

async function isApplicationMenuEntryEnabled(
	shellPage: Page,
	label: RegExp,
	timeoutMs: number
): Promise<boolean> {
	const entry = getApplicationMenuEntry(shellPage, label);
	await entry.waitFor({ state: 'visible', timeout: timeoutMs });
	return entry.evaluate(element => !element.classList.contains('disabled'));
}

/** Closes the menu, unless taking its picture already did. */
async function closeApplicationMenu(
	shellPage: Page,
	timeoutMs: number
): Promise<void> {
	const menus = shellPage.locator('.menubar .monaco-menu');
	const deadline = Date.now() + timeoutMs;
	// Each press closes one menu, and the pointer can open a submenu again.
	while (await menus.count()) {
		if (Date.now() >= deadline) {
			throw new Error('Timed out closing the application menu');
		}
		await shellPage.keyboard.press('Escape');
		await delay(pollIntervalMs);
	}
}

async function closeDesktopWindow(
	page: Page,
	deadline: number,
	reason: string,
	close = () => page.keyboard.press('Control+Shift+W')
): Promise<void> {
	await close().catch(error => {
		if (!page.isClosed()) {
			throw error;
		}
	});
	await waitForPageClose(page, deadline, reason);
}

async function readWorkbenchRows(
	shellPage: Page,
	deadline: number,
	phase: DesktopOmniLifecyclePhase
): Promise<IDesktopOmniWorkbenchRow[]> {
	return runDesktopOmniBoundedProbe(
		deadline,
		`${phase} Projects row probe`,
		async () => {
			// A project listed as a workbench too is a second entry for its folder.
			const rows = await readOmniWorkbenchSmokeRows(
				shellPage,
				[...workbenchLabels, 'Charlie']
			);
			return rows.map(row => {
				if (!isDesktopOmniWorkbenchState(row.state)) {
					throw new Error(
						`Unexpected Projects row state: ${row.state}`
					);
				}
				return {
					...row,
					state: row.state,
				};
			});
		}
	);
}

async function clickWorkbenchRow(
	shellPage: Page,
	label: DesktopOmniWorkbenchLabel,
	deadline: number,
	phase: DesktopOmniLifecyclePhase
): Promise<void> {
	const row = await getUniqueWorkbenchRow(
		shellPage,
		label,
		deadline,
		phase
	);
	await runDesktopOmniBoundedProbe(
		deadline,
		`${phase} ${label} row click`,
		() => row.click({ timeout: getRemainingTimeout(deadline) })
	);
}

async function suspendWorkbenchThroughSmokeDriver(
	shellPage: Page,
	instanceId: string,
	deadline: number
): Promise<void> {
	await runDesktopOmniBoundedProbe(
		deadline,
		'suspend Bravo smoke-driver call',
		() => shellPage.evaluate(async hostedInstanceId => {
			const targetGlobal = globalThis as unknown as {
				readonly __hucodeOmniSmokeTestDriver?: {
					suspendWorkspace(id: string): Promise<void>;
				};
			};
			const driver = targetGlobal.__hucodeOmniSmokeTestDriver;
			if (!driver) {
				throw new Error(
					'Omni smoke-test suspend driver is unavailable'
				);
			}
			await driver.suspendWorkspace(hostedInstanceId);
		}, instanceId)
	);
}

async function getUniqueWorkbenchRow(
	shellPage: Page,
	label: DesktopOmniWorkbenchLabel,
	deadline: number,
	phase: DesktopOmniLifecyclePhase
) {
	const exactLabel = shellPage.locator(
		'.hucode-project-switcher-workbench ' +
			'.hucode-project-switcher-label'
	).filter({
		hasText: new RegExp(`^${escapeRegExp(label)}$`),
	});
	const row = shellPage.locator(
		'.monaco-list-row:has(.hucode-project-switcher-workbench)'
	).filter({ has: exactLabel });
	const count = await runDesktopOmniBoundedProbe(
		deadline,
		`${phase} ${label} row lookup`,
		() => row.count()
	);
	if (count !== 1) {
		throw new Error(
			`Expected exactly one ${label} workbench row, observed ` +
				`${count}`
		);
	}
	return row;
}

function getShellPage(runtime: IDesktopOmniRuntimeInventory): Page {
	const targetId = runtime.inventory.shellTargetId;
	const page = targetId === undefined
		? undefined
		: runtime.pagesByTargetId.get(targetId);
	if (!page) {
		throw new Error(
			'Classified Omni shell target has no matching Playwright page'
		);
	}
	return page;
}

function getWorkbenchTarget(
	runtime: IDesktopOmniRuntimeInventory,
	worktreePath: string
): IDesktopOmniWorkbenchTarget {
	const normalizedPath = normalizeSmokePath(worktreePath);
	const matching = runtime.inventory.workbenches.filter(
		target => target.worktreePath === normalizedPath
	);
	if (matching.length !== 1) {
		throw new Error(
			`Expected one hosted target for ${normalizedPath}, observed ` +
				`${matching.length}: ${JSON.stringify(matching)}`
		);
	}
	return matching[0];
}

function getTargetPage(
	runtime: IDesktopOmniRuntimeInventory,
	target: IDesktopOmniWorkbenchTarget
): Page {
	const page = target.targetId === undefined
		? undefined
		: runtime.pagesByTargetId.get(target.targetId);
	if (!page) {
		throw new Error(
			`Hosted target ${target.hostedInstanceId} has no Playwright page`
		);
	}
	return page;
}

async function waitForPageClose(
	page: Page,
	deadline: number,
	reason: string
): Promise<void> {
	if (!page.isClosed()) {
		await runDesktopOmniBoundedProbe(
			deadline,
			`hosted page close after ${reason}`,
			() => page.waitForEvent('close', {
				timeout: getRemainingTimeout(deadline),
			})
		);
	}
}

function assertSameInstance(
	label: DesktopOmniWorkbenchLabel,
	before: IDesktopOmniWorkbenchTarget,
	after: IDesktopOmniWorkbenchTarget
): void {
	if (before.hostedInstanceId !== after.hostedInstanceId) {
		throw new Error(
			`${label} was recreated: ` +
				`${before.hostedInstanceId} -> ${after.hostedInstanceId}`
		);
	}
}

function assertNewInstance(
	operation: string,
	before: IDesktopOmniWorkbenchTarget,
	after: IDesktopOmniWorkbenchTarget
): void {
	if (before.hostedInstanceId === after.hostedInstanceId) {
		throw new Error(
			`${operation} reused hosted instance ${after.hostedInstanceId}`
		);
	}
}

/**
 * Describes the state the harness could still observe after a crash request
 * failed, so runner-only failures retain actionable process and UI evidence.
 */
export type DesktopOmniCrashDiagnostics = () => Promise<string>;

/** Requests an exact hosted renderer crash through the bounded smoke driver. */
export async function crashWorkbenchThroughSmokeDriver(
	shellPage: Page,
	instanceId: string,
	deadline: number,
	diagnostics?: DesktopOmniCrashDiagnostics
): Promise<void> {
	const crashDeadline = Math.min(
		deadline,
		Date.now() + maximumCrashWaitMs
	);
	try {
		await runDesktopOmniBoundedProbe(
			crashDeadline,
			'crash Bravo smoke-driver call',
			() => shellPage.evaluate(async hostedInstanceId => {
				const targetGlobal = globalThis as unknown as {
					readonly __hucodeOmniSmokeTestDriver?: {
						crashWorkspace(id: string): Promise<void>;
					};
				};
				const driver = targetGlobal.__hucodeOmniSmokeTestDriver;
				if (!driver) {
					throw new Error(
						'Omni smoke-test crash driver is unavailable'
					);
				}
				await driver.crashWorkspace(hostedInstanceId);
			}, instanceId)
		);
	} catch (error) {
		const diagnosticText = diagnostics
			? await diagnostics().catch(diagnosticsError =>
				`<crash diagnostics failed: ${formatError(diagnosticsError)}>`
			)
			: undefined;
		throw new Error(
			[formatError(error), diagnosticText].filter(Boolean).join('\n')
		);
	}
}

async function quitDesktopOmni(
	platform: IDesktopOmniSmokePlatform,
	launch: IDesktopOmniLaunch,
	page: Page,
	deadline: number,
	focusedTarget: string
): Promise<void> {
	const exit = new Promise<{
		readonly code: number | null;
		readonly signal: NodeJS.Signals | null;
	}>(resolve => {
		if (
			launch.child.exitCode !== null ||
			launch.child.signalCode !== null
		) {
			resolve({
				code: launch.child.exitCode,
				signal: launch.child.signalCode,
			});
			return;
		}
		launch.child.once('exit', (code, signal) => resolve({ code, signal }));
	});

	await platform.requestQuit(page, getUnsavedEditTimeout(deadline));
	const result = await waitForPromise(
		exit,
		deadline,
		`Timed out waiting for ${platform.quitAction} from ${focusedTarget} ` +
			'to exit Hucode'
	);
	if (result.code !== 0 || result.signal !== null) {
		throw new Error(
			`${formatDesktopOmniUnexpectedExit(
				'quit',
				result.code,
				result.signal
			)} after ${platform.quitAction} from ${focusedTarget}`
		);
	}
	reportDesktopOmniPhaseProgress('quit', 'completed', deadline);
}

/**
 * Workbench contribution phases a settle can wait for, by lifecycle phase
 * number (`LifecyclePhase` in `src/vs/workbench/services/lifecycle`).
 */
const desktopOmniContributionPhases = {
	Restored: 3,
	Eventually: 4,
} as const;

/**
 * Waits until a renderer has attempted every contribution of one phase, so
 * any unregistered dependency among them has been logged.
 */
async function waitForDesktopOmniContributions(
	page: Page,
	deadline: number,
	description: string,
	phase: keyof typeof desktopOmniContributionPhases
): Promise<void> {
	const markName = 'code/didCreateWorkbenchContributions/' +
		desktopOmniContributionPhases[phase];
	try {
		await runDesktopOmniBoundedProbe(
			deadline,
			`${description} (${phase} contributions)`,
			() => page.waitForFunction(
				name => performance.getEntriesByName(name).length > 0,
				markName,
				{
					polling: pollIntervalMs,
					timeout: getRemainingTimeout(deadline),
				}
			)
		);
	} catch (error) {
		throw new Error(
			`${description}: ${phase} contributions did not finish: ` +
				(error instanceof Error ? error.message : String(error))
		);
	}
}

/**
 * Round-trips a console marker from one renderer through the scanned stderr
 * once its contributions have been created. Console messages reach stderr in
 * order, so the marker proves that every message the renderer logged before
 * it, including unregistered service dependencies, has been scanned. Callers
 * settle a renderer before tearing it down, because messages still in flight
 * from a destroyed renderer can be lost.
 *
 * The shell creates its Eventually contributions within a second, so a settle
 * waits for them. A hosted workbench creates its Eventually contributions one
 * per idle callback, which took minutes on a loaded host, so a settle waits
 * only for its Restored contributions; Eventually ones count if they ran.
 */
async function settleDesktopOmniServiceRegistrationOutput(
	scanner: ServiceRegistrationOutputScanner,
	page: Page,
	deadline: number,
	checkpoint: string,
	hostedInstanceId?: string
): Promise<void> {
	const pageDescription = hostedInstanceId === undefined
		? `Omni shell ${page.url()}`
		: `hosted instance ${hostedInstanceId} ${page.url()}`;
	const description = `${checkpoint} service registration settle for ` +
		pageDescription;

	await waitForDesktopOmniContributions(
		page,
		deadline,
		description,
		hostedInstanceId === undefined ? 'Eventually' : 'Restored'
	);

	const marker = `hucode-desktop-omni-smoke-settle-${randomUUID()}`;
	let disposeListener: (() => void) | undefined;
	try {
		await runDesktopOmniBoundedProbe(
			deadline,
			`${description} (console marker)`,
			async () => {
				// Resolves only, so a probe that times out first cannot leave
				// an unhandled rejection behind.
				const delivered = new Promise<void>(resolve => {
					disposeListener = scanner.onLine(line => {
						if (line.includes(marker)) {
							resolve();
						}
					});
				});
				await page.evaluate(value => console.warn(value), marker);
				await delivered;
			}
		);
	} catch (error) {
		throw new Error(
			`${description}: console marker did not reach application ` +
				`stderr: ${error instanceof Error ? error.message : String(error)}`
		);
	} finally {
		disposeListener?.();
	}

	console.log(
		`Omni service registration output settled: ${description} ` +
			`(${Math.max(0, deadline - Date.now())}ms remaining)`
	);
}

/**
 * Settles the Omni shell and every live hosted workbench of one runtime.
 */
async function settleDesktopOmniRuntimeServiceRegistrationOutput(
	scanner: ServiceRegistrationOutputScanner,
	runtime: IDesktopOmniRuntimeInventory,
	deadline: number,
	checkpoint: string
): Promise<void> {
	await settleDesktopOmniServiceRegistrationOutput(
		scanner,
		getShellPage(runtime),
		deadline,
		checkpoint
	);
	for (const target of runtime.inventory.workbenches) {
		await settleDesktopOmniServiceRegistrationOutput(
			scanner,
			getTargetPage(runtime, target),
			deadline,
			checkpoint,
			target.hostedInstanceId
		);
	}
}

/**
 * Returns the unregistered service dependencies any renderer of either launch
 * logged, once the output streams have ended or a bounded wait for them has
 * passed. Stopping the scanner then scans any unterminated trailing line of a
 * stream that is still open, so an incomplete drain only loses output that
 * never arrived.
 */
async function finalizeDesktopOmniServiceRegistrationOutput(
	scanner: ServiceRegistrationOutputScanner
): Promise<readonly string[]> {
	await waitForPromise(
		scanner.whenAttachedStreamsEnd(),
		Date.now() + outputStreamEndWaitMs,
		`Application output streams stayed open ${outputStreamEndWaitMs}ms ` +
			'after shutdown'
	).catch(error => console.log(
		`${error instanceof Error ? error.message : String(error)}; checking ` +
			'the output received so far'
	));
	scanner.stop();
	return scanner.errors;
}

function reportDesktopOmniPhaseProgress(
	phase: DesktopOmniLifecyclePhase,
	status: 'starting' | 'completed',
	deadline: number
): void {
	console.log(
		`${desktopOmniSmokeLogPrefixes[status]}${phase} ` +
			`(${Math.max(0, deadline - Date.now())}ms remaining)`
	);
}

async function waitForHostedWorkspaceSidebarLayout(
	shellPage: Page,
	hostedPage: Page,
	visible: boolean,
	deadline: number
): Promise<void> {
	let lastObserved = '<not observed>';
	while (Date.now() < deadline) {
		const [shell, hostedWidth] = await Promise.all([
			runDesktopOmniBoundedProbe(
				deadline,
				'Projects sidebar layout probe',
				() => shellPage.evaluate(() => {
					const targetGlobal = globalThis as unknown as {
						readonly document: {
							getElementById(id: string): {
								getBoundingClientRect(): { readonly width: number };
							} | null;
						};
						readonly innerWidth: number;
					};
					const sidebar = targetGlobal.document.getElementById(
						'workbench.parts.sidebar'
					);
					const bounds = sidebar?.getBoundingClientRect();
					return {
						windowWidth: targetGlobal.innerWidth,
						sidebarWidth: bounds?.width ?? 0,
					};
				})
			),
			runDesktopOmniBoundedProbe(
				deadline,
				'hosted workspace width probe',
				() => hostedPage.evaluate(() => (
					globalThis as unknown as { readonly innerWidth: number }
				).innerWidth)
			),
		]);
		const expectedMaximumWidth = shell.windowWidth - shell.sidebarWidth;
		const matches = visible
			? shell.sidebarWidth > 0
				&& hostedWidth >= expectedMaximumWidth - 1
				&& hostedWidth <= expectedMaximumWidth + 1
			: shell.sidebarWidth === 0 && hostedWidth >= shell.windowWidth - 1;
		if (matches) {
			return;
		}
		lastObserved = JSON.stringify({ shell, hostedWidth });
		await delay(Math.min(pollIntervalMs, deadline - Date.now()));
	}

	throw new Error(
		`Timed out waiting for Projects sidebar native layout ` +
		`${visible ? 'shown' : 'hidden'}; last observed ${lastObserved}`
	);
}

function getPageContext(page: Page): BrowserContext {
	return page.context();
}

/**
 * Bounds one renderer or locator probe by the lifecycle's remaining deadline.
 */
export function runDesktopOmniBoundedProbe<T>(
	deadline: number,
	description: string,
	probe: () => Promise<T>
): Promise<T> {
	if (deadline <= Date.now()) {
		return Promise.reject(
			new Error(`Timed out during ${description}`)
		);
	}
	return waitForPromise(
		Promise.resolve().then(probe),
		deadline,
		`Timed out during ${description}`
	);
}

async function waitForPromise<T>(
	promise: Promise<T>,
	deadline: number,
	timeoutMessage: string
): Promise<T> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		// The caller has already started the operation, so a later rejection
		// would otherwise be unhandled.
		promise.catch(() => undefined);
		throw new Error(timeoutMessage);
	}

	let timeout: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error(timeoutMessage)),
					remaining
				);
			}),
		]);
	} finally {
		if (timeout) {
			clearTimeout(timeout);
		}
	}
}

function getRemainingTimeout(deadline: number): number {
	const remaining = deadline - Date.now();
	if (remaining <= 0) {
		throw new Error('The packaged Omni lifecycle deadline expired');
	}
	return remaining;
}

/** Fails a lost edit or prompt early enough to keep its diagnostics. */
function getUnsavedEditTimeout(deadline: number): number {
	return Math.min(getRemainingTimeout(deadline), maximumEditorContentsWaitMs);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Brings the spellings of one path together. On Windows that is either case of
 * the drive letter, but not a path with forward slashes, which would be wrong
 * to show there.
 */
export function normalizeSmokePath(value: string): string {
	return /^[a-zA-Z]:\\/.test(value)
		? value.charAt(0).toLowerCase() + value.slice(1)
		: path.posix.normalize(value);
}

/** Returns the normalized folder path of a `file` URI's path. */
export function fromSmokeUriPath(uriPath: string): string {
	return normalizeSmokePath(
		/^\/[a-zA-Z]:\//.test(uriPath)
			? uriPath.slice(1).replaceAll('/', '\\')
			: uriPath
	);
}

/** Returns the path that the `file` URI of a folder has. */
function toSmokeUriPath(folderPath: string): string {
	return /^[a-zA-Z]:\\/.test(folderPath)
		? `/${folderPath.replaceAll('\\', '/')}`
		: folderPath;
}

function getLifecycleExpectation(
	expectations: Readonly<Partial<Record<
		DesktopOmniLifecyclePhase,
		IDesktopOmniLifecycleExpectation
	>>>,
	phase: DesktopOmniLifecyclePhase
): IDesktopOmniLifecycleExpectation {
	const expectation = expectations[phase];
	if (!expectation) {
		throw new Error(`Missing lifecycle expectation for ${phase}`);
	}
	return expectation;
}

export function createDesktopOmniLaunchEnvironment(
	environment: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
	const result = { ...environment };
	delete result.ELECTRON_RUN_AS_NODE;
	// Would divert the renderer console away from the output smokes scan.
	delete result.ELECTRON_LOG_FILE;
	for (const key of Object.keys(result)) {
		if (key.startsWith('VSCODE_')) {
			delete result[key];
		}
	}
	result.VSCODE_SKIP_PRELAUNCH = '1';
	return result;
}

/**
 * Reserves a free loopback port for the application's CDP endpoint.
 */
export async function getAvailablePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			if (!address || typeof address === 'string') {
				server.close();
				reject(new Error('Failed to allocate a CDP port'));
				return;
			}
			server.close(error => {
				if (error) {
					reject(error);
					return;
				}
				resolve(address.port);
			});
		});
	});
}

async function connectToCdp(
	port: number,
	child: ChildProcess,
	deadline: number,
	getSpawnError: () => Error | undefined,
	phase: 'initial restore' | 'relaunch restore'
): Promise<Browser> {
	let lastError: Error | undefined;
	while (Date.now() < deadline) {
		ensureChildIsRunning(child, getSpawnError(), phase);
		try {
			return await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
				timeout: Math.max(
					1,
					Math.min(1_000, deadline - Date.now())
				)
			});
		} catch (error) {
			lastError = error instanceof Error ? error : new Error(String(error));
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				break;
			}
			await delay(Math.min(pollIntervalMs, remaining));
		}
	}

	throw new Error(`Timed out connecting to CDP: ${lastError?.message}`);
}

function captureDesktopPageDiagnostics(
	browser: Browser,
	attachedPages: WeakSet<Page>,
	pageErrors: string[],
	consoleErrors: string[]
): void {
	const attach = (page: Page): void => {
		if (attachedPages.has(page)) {
			return;
		}
		attachedPages.add(page);
		page.on('pageerror', error => {
			pageErrors.push(`${page.url()}: ${error.stack ?? error.message}`);
		});
		page.on('console', message => {
			if (message.type() === 'error') {
				consoleErrors.push(`${page.url()}: ${message.text()}`);
			}
		});
	};
	for (const context of browser.contexts()) {
		for (const page of context.pages()) {
			attach(page);
		}
		context.on('page', attach);
	}
}

async function formatDesktopBrowserInventory(browser: Browser): Promise<string> {
	return JSON.stringify(browser.contexts().map((context, contextIndex) => ({
		contextIndex,
		pages: context.pages().map((page, pageIndex) => ({
			pageIndex,
			url: page.url(),
			closed: page.isClosed(),
		})),
	})), undefined, 2);
}

async function captureDesktopSmokeScreenshot(browser: Browser): Promise<string> {
	const pages = browser.contexts().flatMap(context => context.pages());
	const page = pages.find(candidate => candidate.url().includes(
		'/vs/hucode/electron-browser/omni.html'
	)) ?? pages[0];
	if (!page) {
		throw new Error('No renderer page was available for a screenshot');
	}
	await fs.mkdir(smokeArtifactRoot, { recursive: true });
	const screenshotPath = path.join(
		smokeArtifactRoot,
		'desktop-hosted-command-smoke.png'
	);
	await page.screenshot({ path: screenshotPath, fullPage: true });
	return screenshotPath;
}

function warnWindowNotSaved(name: string, error: unknown): void {
	console.warn(
		`${desktopOmniSmokeLogPrefixes.windowNotSaved}${name}: ${formatError(error)}`
	);
}

function formatError(error: unknown): string {
	return error instanceof Error ? error.stack ?? error.message : String(error);
}

function formatCappedDiagnostics(
	label: string,
	messages: readonly string[]
): string {
	const detail = messages.join('\n').slice(-maximumLogLength) || '<none>';
	return `${label} (last ${maximumLogLength} characters):\n${detail}`;
}

function getRendererUrls(browser: Browser): string[] {
	return browser.contexts().flatMap(context =>
		context.pages().map(page => page.url())
	);
}

function ensureChildIsRunning(
	child: ChildProcess,
	spawnError: Error | undefined,
	phase: DesktopOmniLifecyclePhase
): void {
	if (spawnError) {
		throw new Error(
			`Failed to launch packaged application: ${spawnError.message}`
		);
	}
	if (child.exitCode !== null || child.signalCode !== null) {
		throw new Error(
			formatDesktopOmniUnexpectedExit(
				phase,
				child.exitCode,
				child.signalCode
			)
		);
	}
}

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}

if (import.meta.main) {
	runDesktopOmniSmoke(parseDesktopOmniSmokeOptions(process.argv.slice(2))).then(
		summary => {
			console.log(
				'Packaged Omni lifecycle smoke passed: ' +
				JSON.stringify(summary)
			);
		},
		error => {
			console.error(
				desktopOmniSmokeLogPrefixes.failed +
					(error instanceof Error ? error.message : error)
			);
			process.exitCode = 1;
		}
	);
}
