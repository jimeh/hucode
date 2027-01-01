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
import { execFile, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { constants, promises as fs } from 'fs';
import { createServer } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
	assertHostedWorkbenchSmokeCommandVisible,
	hostedWorkbenchSmokeCommands,
	openHostedWorkbenchSmokeFile,
	readOmniWorkbenchSmokeRows,
	runHostedWorkbenchClipboardBridgeSmoke,
	runHostedWorkbenchSmokeCommand,
	waitForHostedWorkbenchSmokeEditorContents,
	waitForOmniProjectsSidebarVisibility,
} from './omni-hosted-command-smoke.ts';
import { assertOmniLandingSmokeState } from './omni-landing-smoke.ts';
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

const defaultTimeoutMs = 300_000;
const maximumCrashWaitMs = 30_000;
const maximumEditorContentsWaitMs = 30_000;
const maximumLaunchAttempts = 3;
const maximumLogLength = 64 * 1024;
const pollIntervalMs = 100;
// Bounds the wait for stdio to close after the process group is gone; output
// that arrived before then is still checked.
const outputStreamEndWaitMs = 5_000;
// Launched through `scripts/hucode.sh`, the group includes the wrapper that
// restores the product overlay, so SIGKILL must leave it time to finish.
const processGroupGraceMs = 10_000;
const processGroupKillWaitMs = 1_000;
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

type LinuxOmniTemporaryRootRemover = (
	temporaryRoot: string,
	options: {
		readonly recursive: true;
		readonly force: true;
		readonly maxRetries: number;
		readonly retryDelay: number;
	}
) => Promise<void>;

type LinuxOmniWorkbenchLabel = typeof workbenchLabels[number];
const linuxOmniWorkbenchStates = [
	'restore-pending',
	'loading',
	'active',
	'loaded',
	'dormant',
	'unloaded',
	'missing',
	'crashed',
] as const;
type LinuxOmniWorkbenchState = typeof linuxOmniWorkbenchStates[number];
const linuxOmniWorkbenchStateSet = new Set<string>(
	linuxOmniWorkbenchStates
);

function isLinuxOmniWorkbenchState(
	value: string
): value is LinuxOmniWorkbenchState {
	return linuxOmniWorkbenchStateSet.has(value);
}

interface ILinuxOmniResolvedConfiguration {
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
export interface ILinuxOmniTargetCandidate {
	readonly targetId?: string;
	readonly url: string;
	readonly configuration?: ILinuxOmniResolvedConfiguration;
	readonly configurationError?: string;
	readonly crashed?: boolean;
}

/**
 * One live hosted workbench found through its resolved renderer configuration.
 */
export interface ILinuxOmniWorkbenchTarget {
	readonly targetId?: string;
	readonly url: string;
	readonly worktreePath: string;
	readonly hostedInstanceId: string;
}

/**
 * Strictly classified Omni renderer inventory.
 */
export interface ILinuxOmniTargetInventory {
	readonly shellUrl: string;
	readonly shellTargetId?: string;
	readonly workbenches: readonly ILinuxOmniWorkbenchTarget[];
	readonly crashedRendererUrls: readonly string[];
}

/**
 * One Projects row observed during the lifecycle smoke test.
 */
export interface ILinuxOmniWorkbenchRow {
	readonly label: string;
	readonly state: LinuxOmniWorkbenchState;
	readonly active: boolean;
	readonly ariaLabel?: string;
}

/**
 * Observable shell and target state at one lifecycle phase.
 */
export interface ILinuxOmniLifecycleObservation {
	readonly rows: readonly ILinuxOmniWorkbenchRow[];
	readonly targetPaths: readonly string[];
	readonly shellResponsive: boolean;
	readonly crashedRendererCount: number;
}

/**
 * One Projects row expected during the lifecycle smoke test.
 */
export interface ILinuxOmniExpectedWorkbenchRow {
	readonly label: string;
	readonly state: LinuxOmniWorkbenchState;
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
export interface ILinuxOmniLifecycleExpectation {
	readonly rows: readonly ILinuxOmniExpectedWorkbenchRow[];
	readonly targetPaths: readonly string[];
	readonly crashedRendererCount: number;
}

/**
 * Deterministic persisted state and settings for the lifecycle scenario.
 */
export interface ILinuxOmniSmokeFixture {
	readonly storage: {
		readonly windowsState: object;
	};
	readonly settings: Readonly<Record<string, string>>;
}

/**
 * Named phases emitted in diagnostics by the packaged lifecycle smoke.
 */
export const linuxOmniLifecyclePhases = [
	'initial restore',
	'switch to Bravo',
	'switch to Alpha',
	'hosted reload Alpha',
	'hosted full picker to Bravo',
	'hosted previous loaded to Alpha',
	'hosted next loaded to Bravo',
	'hosted last active to Alpha',
	'hosted quick switch to Bravo',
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

type LinuxOmniLifecyclePhase = typeof linuxOmniLifecyclePhases[number];

/**
 * Expected UI and renderer inventory for every observable lifecycle phase.
 */
export function createLinuxOmniLifecycleExpectations(
	alphaPath: string,
	bravoPath: string
): Readonly<Partial<Record<
	LinuxOmniLifecyclePhase,
	ILinuxOmniLifecycleExpectation
>>> {
	const alphaActiveBravoLoaded: ILinuxOmniLifecycleExpectation = {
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
	): ILinuxOmniLifecycleExpectation => ({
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
	return {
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

interface ILinuxOmniLaunch {
	readonly browser: Browser;
	readonly child: ChildProcess;
	readonly getSpawnError: () => Error | undefined;
}

interface ILinuxOmniRuntimeInventory {
	readonly inventory: ILinuxOmniTargetInventory;
	readonly pagesByTargetId: ReadonlyMap<string, Page>;
}

/**
 * Parsed command-line options for the packaged Linux Omni lifecycle smoke.
 */
export interface ILinuxOmniSmokeOptions {
	readonly executablePath: string;
	readonly timeoutMs: number;
}

/**
 * Renderer counts observed through the packaged application's CDP endpoint.
 */
export interface ILinuxOmniRendererSummary {
	readonly rendererUrls: readonly string[];
	readonly applicationRendererCount: number;
	readonly omniRendererCount: number;
}

/**
 * Parses the packaged Linux Omni lifecycle smoke command line.
 */
export function parseLinuxOmniSmokeOptions(
	args: readonly string[]
): ILinuxOmniSmokeOptions {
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
export function buildLinuxOmniSmokeArguments(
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
 * arbitrary-folder workbenches.
 */
export function createLinuxOmniSmokeFixture(
	alphaPath: string,
	bravoPath: string
): ILinuxOmniSmokeFixture {
	const createRetainedWorkbench = (
		id: string,
		label: LinuxOmniWorkbenchLabel,
		worktreePath: string,
		order: number,
		lastActiveAt: number
	) => ({
		id,
		folderUri: {
			scheme: 'file',
			path: worktreePath,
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
export function classifyLinuxOmniTargets(
	candidates: readonly ILinuxOmniTargetCandidate[],
	expectedWorktreePaths: readonly string[]
): ILinuxOmniTargetInventory {
	const expectedPaths = new Set(expectedWorktreePaths.map(normalizeSmokePath));
	const shellCandidates: ILinuxOmniTargetCandidate[] = [];
	const workbenches: ILinuxOmniWorkbenchTarget[] = [];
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
				? normalizeSmokePath(workspaceUri.path)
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
export function assertLinuxOmniLifecycleObservation(
	phase: LinuxOmniLifecyclePhase,
	observation: ILinuxOmniLifecycleObservation,
	expectation: ILinuxOmniLifecycleExpectation
): void {
	const normalizeRows = (rows: readonly Pick<
		ILinuxOmniWorkbenchRow,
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
	unsavedEdits: ILinuxOmniExpectedWorkbenchRow['unsavedEdits']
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
export function formatLinuxOmniUnexpectedExit(
	phase: LinuxOmniLifecyclePhase,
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
export function summarizeLinuxOmniRenderers(
	rendererUrls: readonly string[]
): ILinuxOmniRendererSummary {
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
export function getLinuxOmniLaunchAttemptDeadline(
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
 * Runs the packaged Linux Omni hosted-workbench lifecycle scenario.
 */
export async function runLinuxOmniSmoke(
	options: ILinuxOmniSmokeOptions
): Promise<ILinuxOmniRendererSummary> {
	if (process.platform !== 'linux') {
		throw new Error('The packaged Omni lifecycle smoke test requires Linux');
	}

	const executablePath = await resolveLinuxOmniExecutable(
		options.executablePath
	);
	const temporaryRoot = await fs.mkdtemp(
		path.join(os.tmpdir(), 'hucode-linux-omni-smoke-')
	);
	const userDataDir = path.join(temporaryRoot, 'user-data');
	const extensionsDir = path.join(temporaryRoot, 'extensions');
	const alphaPath = path.join(temporaryRoot, 'Alpha');
	const bravoPath = path.join(temporaryRoot, 'Bravo');
	const bridgeFileName = 'omni-bridge-smoke.txt';
	const fixture = createLinuxOmniSmokeFixture(alphaPath, bravoPath);
	await Promise.all([
		fs.mkdir(path.join(userDataDir, 'User', 'globalStorage'), {
			recursive: true,
		}),
		fs.mkdir(extensionsDir, { recursive: true }),
		fs.mkdir(alphaPath, { recursive: true }),
		fs.mkdir(bravoPath, { recursive: true }),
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

	const expectedPaths = [alphaPath, bravoPath];
	const lifecycleExpectations = createLinuxOmniLifecycleExpectations(
		alphaPath,
		bravoPath
	);
	const crashedPages = new Set<Page>();
	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	const attachedPages = new WeakSet<Page>();
	let launch: ILinuxOmniLaunch | undefined;
	let output = '';
	const appendOutput = (chunk: Buffer): void => {
		output = (output + chunk.toString()).slice(-maximumLogLength);
	};
	const serviceRegistrationScanner = new ServiceRegistrationOutputScanner();
	let result:
		| { readonly kind: 'passed'; readonly summary: ILinuxOmniRendererSummary }
		| {
			readonly kind: 'failed';
			readonly failureDetail: string;
			readonly diagnostics: string[];
		};

	try {
		const deadline = Date.now() + options.timeoutMs;
		launch = await launchLinuxOmni(
			executablePath,
			userDataDir,
			extensionsDir,
			deadline,
			'initial restore',
			appendOutput,
			serviceRegistrationScanner
		);
		captureLinuxPageDiagnostics(
			launch.browser,
			attachedPages,
			pageErrors,
			consoleErrors
		);

		let runtime = await waitForLinuxOmniPhase(
			launch,
			deadline,
			'initial restore',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'initial restore')
		);
		let shellPage = getShellPage(runtime);
		await assertOmniLandingSmokeState(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		await waitForLinuxHostedWorkspaceSidebarLayout(
			shellPage,
			hostedPage,
			false,
			deadline
		);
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
		await waitForLinuxHostedWorkspaceSidebarLayout(
			shellPage,
			hostedPage,
			true,
			deadline
		);
		await assertHostedSurfacesKeepWindowCenter({
			shellPage,
			keyboardPage: hostedPage,
			surface: hostedPage,
			timeoutMs: getRemainingTimeout(deadline),
		});
		await settleLinuxOmniServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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

		const bravoBeforeUnload = getWorkbenchTarget(runtime, bravoPath);
		hostedPage = getTargetPage(runtime, bravoBeforeUnload);
		await assertHostedWorkbenchSmokeCommandVisible(
			hostedPage,
			hostedPage,
			hostedWorkbenchSmokeCommands.unloadCurrent,
			getRemainingTimeout(deadline)
		);
		await settleLinuxOmniServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		await settleLinuxOmniServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		await assertOmniLandingSmokeState(
			shellPage,
			'catalog',
			getRemainingTimeout(deadline)
		);
		await clickWorkbenchRow(
			shellPage,
			'Alpha',
			deadline,
			'restore Alpha after last unload'
		);
		runtime = await waitForLinuxOmniPhase(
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
		await assertOmniLandingSmokeState(
			shellPage,
			'hidden',
			getRemainingTimeout(deadline)
		);

		const alphaBeforeWindowReload = getWorkbenchTarget(runtime, alphaPath);
		hostedPage = getTargetPage(runtime, alphaBeforeWindowReload);
		await settleLinuxOmniRuntimeServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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

		await settleLinuxOmniServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		await settleLinuxOmniServiceRegistrationOutput(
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
		reportLinuxOmniPhaseProgress('crash Bravo', 'starting', deadline);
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
				const processes = await describeLinuxOmniProcesses(executablePath);
				return `Projects rows: ${rows}\n${processes}`;
			}
		);
		crashedPages.add(bravoPage);
		runtime = await waitForLinuxOmniPhase(
			launch,
			deadline,
			'crash Bravo',
			expectedPaths,
			crashedPages,
			getLifecycleExpectation(lifecycleExpectations, 'crash Bravo')
		);
		shellPage = getShellPage(runtime);
		await assertOmniLandingSmokeState(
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
		runtime = await waitForLinuxOmniPhase(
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

		await settleLinuxOmniRuntimeServiceRegistrationOutput(
			serviceRegistrationScanner,
			runtime,
			deadline,
			'before quit'
		);
		const quitPage = getTargetPage(runtime, recoveredBravo);
		await quitLinuxOmniThroughKeyboard(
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
		launch = await launchLinuxOmni(
			executablePath,
			userDataDir,
			extensionsDir,
			deadline,
			'relaunch restore',
			appendOutput,
			serviceRegistrationScanner
		);
		captureLinuxPageDiagnostics(
			launch.browser,
			attachedPages,
			pageErrors,
			consoleErrors
		);
		runtime = await waitForLinuxOmniPhase(
			launch,
			deadline,
			'relaunch restore',
			expectedPaths,
			new Set<Page>(),
			getLifecycleExpectation(lifecycleExpectations, 'relaunch restore')
		);
		await settleLinuxOmniRuntimeServiceRegistrationOutput(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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
		runtime = await waitForLinuxOmniPhase(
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

		await hostedPage.keyboard.press('Control+Q');
		await answerHostedWorkbenchSmokePrompt(
			hostedPage,
			'Cancel',
			getUnsavedEditTimeout(deadline)
		);
		runtime = await waitForLinuxOmniPhase(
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
		await hostedPage.keyboard.press('Control+Q');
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
		runtime = await waitForLinuxOmniPhase(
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
			summary: summarizeLinuxOmniRenderers(getRendererUrls(launch.browser)),
		};
	} catch (error) {
		// Collect what needs the live browser now; the failure is reported
		// once cleanup has drained the scanned output.
		const inventory = launch
			? await formatLinuxBrowserInventory(launch.browser).catch(
				inventoryError =>
					`<inventory failed: ${formatError(inventoryError)}>`
			)
			: '<application not running>';
		const screenshot = launch
			? await captureLinuxSmokeScreenshot(launch.browser).catch(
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
					await terminateProcessGroup(launch.child);
				}
			} finally {
				registrationErrors = await finalizeLinuxOmniServiceRegistrationOutput(
					serviceRegistrationScanner
				);
			}
		} finally {
			await removeLinuxOmniTemporaryRoot(temporaryRoot);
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
			`Linux Omni smoke cleanup failed: ${formatError(cleanupFailure.error)}`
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
export async function removeLinuxOmniTemporaryRoot(
	temporaryRoot: string,
	remove: LinuxOmniTemporaryRootRemover = fs.rm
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
export async function resolveLinuxOmniExecutable(
	inputPath: string
): Promise<string> {
	const resolvedPath = path.resolve(inputPath);
	const stat = await fs.stat(resolvedPath);
	const executablePath = stat.isDirectory()
		? path.join(resolvedPath, 'hucode')
		: resolvedPath;
	await fs.access(executablePath, constants.X_OK);
	return executablePath;
}

async function launchLinuxOmni(
	executablePath: string,
	userDataDir: string,
	extensionsDir: string,
	deadline: number,
	phase: 'initial restore' | 'relaunch restore',
	appendOutput: (chunk: Buffer) => void,
	serviceRegistrationScanner: ServiceRegistrationOutputScanner
): Promise<ILinuxOmniLaunch> {
	// Mirrors every renderer's console, the shell and each hosted workbench,
	// to stderr from the first line, before CDP can attach a listener.
	const environment: NodeJS.ProcessEnv = {
		...createLinuxOmniLaunchEnvironment(process.env),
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
			buildLinuxOmniSmokeArguments(userDataDir, extensionsDir, port),
			{
				detached: true,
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

		const attemptDeadline = getLinuxOmniLaunchAttemptDeadline(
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
			await terminateProcessGroup(child);
		}
	}

	throw connectionError ?? new Error('Timed out launching Hucode');
}

async function waitForLinuxOmniPhase(
	launch: ILinuxOmniLaunch,
	deadline: number,
	phase: LinuxOmniLifecyclePhase,
	expectedWorktreePaths: readonly string[],
	crashedPages: ReadonlySet<Page>,
	expectation: ILinuxOmniLifecycleExpectation
): Promise<ILinuxOmniRuntimeInventory> {
	let lastError: Error | undefined;
	while (Date.now() < deadline) {
		ensureChildIsRunning(
			launch.child,
			launch.getSpawnError(),
			phase
		);
		try {
			const runtime = await readLinuxOmniRuntimeInventory(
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
			const shellResponsive = await runLinuxOmniBoundedProbe(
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
			assertLinuxOmniLifecycleObservation(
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
			reportLinuxOmniPhaseProgress(phase, 'completed', deadline);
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

async function readLinuxOmniRuntimeInventory(
	browser: Browser,
	expectedWorktreePaths: readonly string[],
	crashedPages: ReadonlySet<Page>,
	deadline: number,
	phase: LinuxOmniLifecyclePhase
): Promise<ILinuxOmniRuntimeInventory> {
	const pagesByTargetId = new Map<string, Page>();
	const candidates: ILinuxOmniTargetCandidate[] = [];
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
				const configuration = await runLinuxOmniBoundedProbe(
					deadline,
					`${phase} target configuration probe`,
					() => page.evaluate(async (): Promise<
						ILinuxOmniResolvedConfiguration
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
						) as ILinuxOmniResolvedConfiguration;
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
					})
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
		inventory: classifyLinuxOmniTargets(
			candidates,
			expectedWorktreePaths
		),
		pagesByTargetId,
	};
}

async function readWorkbenchRows(
	shellPage: Page,
	deadline: number,
	phase: LinuxOmniLifecyclePhase
): Promise<ILinuxOmniWorkbenchRow[]> {
	return runLinuxOmniBoundedProbe(
		deadline,
		`${phase} Projects row probe`,
		async () => {
			const rows = await readOmniWorkbenchSmokeRows(
				shellPage,
				workbenchLabels
			);
			return rows.map(row => {
				if (!isLinuxOmniWorkbenchState(row.state)) {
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
	label: LinuxOmniWorkbenchLabel,
	deadline: number,
	phase: LinuxOmniLifecyclePhase
): Promise<void> {
	const row = await getUniqueWorkbenchRow(
		shellPage,
		label,
		deadline,
		phase
	);
	await runLinuxOmniBoundedProbe(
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
	await runLinuxOmniBoundedProbe(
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
	label: LinuxOmniWorkbenchLabel,
	deadline: number,
	phase: LinuxOmniLifecyclePhase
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
	const count = await runLinuxOmniBoundedProbe(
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

function getShellPage(runtime: ILinuxOmniRuntimeInventory): Page {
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
	runtime: ILinuxOmniRuntimeInventory,
	worktreePath: string
): ILinuxOmniWorkbenchTarget {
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
	runtime: ILinuxOmniRuntimeInventory,
	target: ILinuxOmniWorkbenchTarget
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
		await runLinuxOmniBoundedProbe(
			deadline,
			`hosted page close after ${reason}`,
			() => page.waitForEvent('close', {
				timeout: getRemainingTimeout(deadline),
			})
		);
	}
}

function assertSameInstance(
	label: LinuxOmniWorkbenchLabel,
	before: ILinuxOmniWorkbenchTarget,
	after: ILinuxOmniWorkbenchTarget
): void {
	if (before.hostedInstanceId !== after.hostedInstanceId) {
		throw new Error(
			`${label} was recreated while switching: ` +
				`${before.hostedInstanceId} -> ${after.hostedInstanceId}`
		);
	}
}

function assertNewInstance(
	operation: string,
	before: ILinuxOmniWorkbenchTarget,
	after: ILinuxOmniWorkbenchTarget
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
export type LinuxOmniCrashDiagnostics = () => Promise<string>;

/** Requests an exact hosted renderer crash through the bounded smoke driver. */
export async function crashWorkbenchThroughSmokeDriver(
	shellPage: Page,
	instanceId: string,
	deadline: number,
	diagnostics?: LinuxOmniCrashDiagnostics
): Promise<void> {
	const crashDeadline = Math.min(
		deadline,
		Date.now() + maximumCrashWaitMs
	);
	try {
		await runLinuxOmniBoundedProbe(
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

/**
 * Lists the packaged application's OS processes with their scheduler states,
 * so a renderer stuck in a signal handler shows up as alive after a crash.
 */
export async function describeLinuxOmniProcesses(
	executablePath: string,
	run: (
		file: string,
		args: readonly string[]
	) => Promise<string> = runProcessListing
): Promise<string> {
	const listing = await run('ps', ['-eo', 'pid,ppid,stat,etimes,args']);
	const lines = listing
		.split('\n')
		.filter(line => line.includes(executablePath))
		.map(line => line.trim().replace(/--[a-z-]*=[^ ]{200,}/g, match =>
			`${match.slice(0, 200)}…`
		));
	return lines.length > 0
		? `Application processes:\n${lines.join('\n')}`
		: 'Application processes:\n<none>';
}

function runProcessListing(
	file: string,
	args: readonly string[]
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, [...args], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
			if (error) {
				reject(error);
				return;
			}
			resolve(stdout);
		});
	});
}

async function quitLinuxOmniThroughKeyboard(
	launch: ILinuxOmniLaunch,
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

	await page.keyboard.press('Control+Q');
	const result = await waitForPromise(
		exit,
		deadline,
		`Timed out waiting for Ctrl+Q from ${focusedTarget} to exit Hucode`
	);
	if (result.code !== 0 || result.signal !== null) {
		throw new Error(
			`${formatLinuxOmniUnexpectedExit(
				'quit',
				result.code,
				result.signal
			)} after Ctrl+Q from ${focusedTarget}`
		);
	}
	reportLinuxOmniPhaseProgress('quit', 'completed', deadline);
}

/**
 * Workbench contribution phases a settle can wait for, by lifecycle phase
 * number (`LifecyclePhase` in `src/vs/workbench/services/lifecycle`).
 */
const linuxOmniContributionPhases = {
	Restored: 3,
	Eventually: 4,
} as const;

/**
 * Waits until a renderer has attempted every contribution of one phase, so
 * any unregistered dependency among them has been logged.
 */
async function waitForLinuxOmniContributions(
	page: Page,
	deadline: number,
	description: string,
	phase: keyof typeof linuxOmniContributionPhases
): Promise<void> {
	const markName = 'code/didCreateWorkbenchContributions/' +
		linuxOmniContributionPhases[phase];
	try {
		await runLinuxOmniBoundedProbe(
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
async function settleLinuxOmniServiceRegistrationOutput(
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

	await waitForLinuxOmniContributions(
		page,
		deadline,
		description,
		hostedInstanceId === undefined ? 'Eventually' : 'Restored'
	);

	const marker = `hucode-linux-omni-smoke-settle-${randomUUID()}`;
	let disposeListener: (() => void) | undefined;
	try {
		await runLinuxOmniBoundedProbe(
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
		`Linux Omni service registration output settled: ${description} ` +
			`(${Math.max(0, deadline - Date.now())}ms remaining)`
	);
}

/**
 * Settles the Omni shell and every live hosted workbench of one runtime.
 */
async function settleLinuxOmniRuntimeServiceRegistrationOutput(
	scanner: ServiceRegistrationOutputScanner,
	runtime: ILinuxOmniRuntimeInventory,
	deadline: number,
	checkpoint: string
): Promise<void> {
	await settleLinuxOmniServiceRegistrationOutput(
		scanner,
		getShellPage(runtime),
		deadline,
		checkpoint
	);
	for (const target of runtime.inventory.workbenches) {
		await settleLinuxOmniServiceRegistrationOutput(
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
async function finalizeLinuxOmniServiceRegistrationOutput(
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

function reportLinuxOmniPhaseProgress(
	phase: LinuxOmniLifecyclePhase,
	status: 'starting' | 'completed',
	deadline: number
): void {
	console.log(
		`Linux Omni lifecycle phase ${status}: ${phase} ` +
			`(${Math.max(0, deadline - Date.now())}ms remaining)`
	);
}

async function waitForLinuxHostedWorkspaceSidebarLayout(
	shellPage: Page,
	hostedPage: Page,
	visible: boolean,
	deadline: number
): Promise<void> {
	let lastObserved = '<not observed>';
	while (Date.now() < deadline) {
		const [shell, hostedWidth] = await Promise.all([
			runLinuxOmniBoundedProbe(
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
			runLinuxOmniBoundedProbe(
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
export function runLinuxOmniBoundedProbe<T>(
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

function normalizeSmokePath(value: string): string {
	try {
		return path.normalize(decodeURIComponent(value));
	} catch {
		return path.normalize(value);
	}
}

function getLifecycleExpectation(
	expectations: Readonly<Partial<Record<
		LinuxOmniLifecyclePhase,
		ILinuxOmniLifecycleExpectation
	>>>,
	phase: LinuxOmniLifecyclePhase
): ILinuxOmniLifecycleExpectation {
	const expectation = expectations[phase];
	if (!expectation) {
		throw new Error(`Missing lifecycle expectation for ${phase}`);
	}
	return expectation;
}

export function createLinuxOmniLaunchEnvironment(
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

function captureLinuxPageDiagnostics(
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

async function formatLinuxBrowserInventory(browser: Browser): Promise<string> {
	return JSON.stringify(browser.contexts().map((context, contextIndex) => ({
		contextIndex,
		pages: context.pages().map((page, pageIndex) => ({
			pageIndex,
			url: page.url(),
			closed: page.isClosed(),
		})),
	})), undefined, 2);
}

async function captureLinuxSmokeScreenshot(browser: Browser): Promise<string> {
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
		'linux-desktop-hosted-command-smoke.png'
	);
	await page.screenshot({ path: screenshotPath, fullPage: true });
	return screenshotPath;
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
	phase: LinuxOmniLifecyclePhase
): void {
	if (spawnError) {
		throw new Error(
			`Failed to launch packaged application: ${spawnError.message}`
		);
	}
	if (child.exitCode !== null || child.signalCode !== null) {
		throw new Error(
			formatLinuxOmniUnexpectedExit(
				phase,
				child.exitCode,
				child.signalCode
			)
		);
	}
}

/**
 * Stops a detached launch's process group, escalating to SIGKILL when any
 * member, not only the group leader, is still running after the grace period.
 */
export async function terminateProcessGroup(
	child: ChildProcess,
	graceMs = processGroupGraceMs
): Promise<void> {
	if (!child.pid || !signalProcessGroup(child.pid, 'SIGTERM')) {
		return;
	}
	if (await waitForProcessGroupExit(child.pid, graceMs)) {
		return;
	}
	signalProcessGroup(child.pid, 'SIGKILL');
	await waitForProcessGroupExit(child.pid, processGroupKillWaitMs);
}

/**
 * Signals a process group, or only probes it with signal 0. Returns whether
 * the group still has members.
 */
function signalProcessGroup(
	groupId: number,
	signal: NodeJS.Signals | 0
): boolean {
	try {
		return process.kill(-groupId, signal);
	} catch (error) {
		// EPERM means members remain that this user may not signal, such as
		// Chromium's setuid sandbox helper.
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

async function waitForProcessGroupExit(
	groupId: number,
	timeoutMs: number
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (signalProcessGroup(groupId, 0)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return false;
		}
		await delay(Math.min(pollIntervalMs, remaining));
	}
	return true;
}

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	runLinuxOmniSmoke(parseLinuxOmniSmokeOptions(process.argv.slice(2))).then(
		summary => {
			console.log(
				'Packaged Linux Omni lifecycle smoke passed: ' +
				JSON.stringify(summary)
			);
		},
		error => {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		}
	);
}
