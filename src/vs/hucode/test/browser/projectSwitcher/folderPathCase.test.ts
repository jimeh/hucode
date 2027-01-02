/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { isLinux } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { CommandsRegistry } from
	'../../../../platform/commands/common/commands.js';
import { IDialogService, IPrompt } from
	'../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from
	'../../../../platform/instantiation/common/instantiation.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INotificationService } from
	'../../../../platform/notification/common/notification.js';
import {
	IProjectManagerService,
	ProjectRecord,
} from '../../../../platform/projectManager/common/projectManager.js';
import { IInputOptions, IQuickInputService } from
	'../../../../platform/quickinput/common/quickInput.js';
import { IHucodeShellControllerService } from
	'../../../../platform/window/common/hucodeShellControllerService.js';
import { IWorkspaceContextService, WorkbenchState } from
	'../../../../platform/workspace/common/workspace.js';
import { IWorkbenchEnvironmentService } from
	'../../../../workbench/services/environment/common/environmentService.js';
import '../../../browser/projectSwitcher/projectSwitcher.contribution.js';
import {
	createFolderPathComparer,
	RENAME_WORKTREE_COMMAND_ID,
} from '../../../browser/projectSwitcher/projectSwitcherCommon.js';
import '../../../browser/projectSwitcher/renameProjectWorktree.contribution.js';
import { getCombinedSwitchWorkbenchPicks } from
	'../../../browser/projectSwitcher/switchProjectWorktree.contribution.js';
import { encodeWorktreeHandle } from
	'../../../common/projectSwitcher/projectSwitcherTreeModel.js';
import { createHucodeHostedNavigationSnapshot } from
	'../../../common/projectSwitcher/switchProjectWorktreeModel.js';

/**
 * Runs web clients of a server on which letter case matters, and of one on
 * which it does not. Neither may follow the system that runs the test.
 */
suite('FolderPathCase', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('compares paths by the server on the web and by the system on desktop',
		() => {
			const pairs = [
				['/repo/foo', '/repo/foo'],
				['/repo/foo', '/repo/Foo'],
				['/repo/foo', '/repo/bar'],
				// The project manager compares lowercased paths.
				['/A\u03a3', '/A\u03c3'],
				['/A\u03a3', '/A\u03c2'],
				['/\u0130', '/i\u0307'],
				// A workbench reports the first form on Windows, and Git the second.
				['c:\\repo\\foo', 'C:/repo/foo'],
			];
			const compare = (environment: IWorkbenchEnvironmentService) => {
				const pathsEqual = createFolderPathComparer(environment);
				return pairs.map(([a, b]) => pathsEqual(a, b));
			};

			const caseSensitive = [true, false, false, false, false, false, false];
			const caseIgnoring = [true, true, false, false, true, true, true];
			assert.deepStrictEqual({
				caseSensitiveServer: compare(webEnvironment(true)),
				caseIgnoringServer: compare(webEnvironment(false)),
				desktop: compare({} as IWorkbenchEnvironmentService),
			}, {
				caseSensitiveServer: caseSensitive,
				caseIgnoringServer: caseIgnoring,
				desktop: isLinux ? caseSensitive : caseIgnoring,
			});
		});

	for (const { commandId, handle } of [{
		commandId: 'hucode.projectSwitcher.suspendWorktree',
		handle: encodeWorktreeHandle('project', '/repo/foo'),
	}, {
		commandId: 'hucode.projectSwitcher.unloadWorktree',
		handle: encodeWorktreeHandle('project', '/repo/foo'),
	}, {
		commandId: 'hucode.projectSwitcher.suspendWorkbench',
		handle: 'workbench:record',
	}]) {
		test(`${commandId} picks the workbench of the row`, async () => {
			const run = async (
				serverPathCaseSensitive: boolean,
				instancePaths: readonly string[]
			) => {
				const picked: string[] = [];
				const pick = async (instanceId: string) => {
					picked.push(instanceId);
				};
				await runCommand(commandId, handle, serverPathCaseSensitive, [
					[IHucodeShellControllerService, {
						getState: async () => ({
							instances: instancePaths.map(worktreePath => ({
								instanceId: `instance of ${worktreePath}`,
								worktreePath,
								state: 'loaded',
							})),
							retainedWorkbenches: [{
								id: 'record',
								folderUri: URI.file('/repo/foo').toJSON(),
							}],
						}),
						suspendWorkspace: pick,
						closeWorkspace: pick,
					}],
				]);
				return picked;
			};

			assert.deepStrictEqual({
				caseSensitive: await run(true, ['/repo/Foo', '/repo/foo']),
				caseSensitiveOther: await run(true, ['/repo/Foo']),
				caseIgnoring: await run(false, ['/repo/bar', '/repo/Foo']),
			}, {
				caseSensitive: ['instance of /repo/foo'],
				caseSensitiveOther: [],
				caseIgnoring: ['instance of /repo/Foo'],
			});
		});
	}

	test('Remove Worktree asks about the worktree of the row', async () => {
		const run = async (
			serverPathCaseSensitive: boolean,
			worktreePaths: readonly string[]
		) => {
			const questions: string[] = [];
			await runCommand(
				'hucode.projectSwitcher.removeWorktree',
				encodeWorktreeHandle('project', '/repo/foo'),
				serverPathCaseSensitive,
				[
					[IProjectManagerService, {
						getProjects: async () => [project(worktreePaths)],
						getWorktreeStatus: async () => ({
							fingerprint: 'clean',
							totalCount: 0,
							entries: [],
							omittedCount: 0,
						}),
					}],
					[IDialogService, {
						prompt: async (prompt: IPrompt<unknown>) => {
							questions.push(prompt.message);
							return {};
						},
					}],
					[IWorkspaceContextService, {
						getWorkbenchState: () => WorkbenchState.EMPTY,
					}],
					[IHucodeShellControllerService, {
						getState: async () => ({ instances: [] }),
						getWorkbenchesWithBackups: async () => [],
					}],
				]
			);
			return questions;
		};

		assert.deepStrictEqual({
			caseSensitive: await run(true, ['/repo/Foo', '/repo/foo']),
			caseIgnoring: await run(false, ['/repo/Foo']),
		}, {
			caseSensitive: ['Delete worktree "Label of /repo/foo"?'],
			caseIgnoring: ['Delete worktree "Label of /repo/Foo"?'],
		});
	});

	test('Rename Worktree offers the name of the row', async () => {
		const run = async (
			serverPathCaseSensitive: boolean,
			worktreePaths: readonly string[]
		) => {
			const offered: (string | undefined)[] = [];
			await runCommand(
				RENAME_WORKTREE_COMMAND_ID,
				encodeWorktreeHandle('project', '/repo/foo'),
				serverPathCaseSensitive,
				[
					[IProjectManagerService, {
						getProjects: async () => [project(worktreePaths)],
					}],
					[IQuickInputService, {
						input: async (options: IInputOptions) => {
							offered.push(options.value);
							return undefined;
						},
						focus: () => undefined,
					}],
					[IHucodeShellControllerService, {
						// Only a native shell forwards the command.
						runActionInWorkspace: async () => false,
						focusShell: async () => undefined,
					}],
				]
			);
			return offered;
		};

		assert.deepStrictEqual({
			caseSensitive: await run(true, ['/repo/Foo', '/repo/foo']),
			caseIgnoring: await run(false, ['/repo/Foo']),
		}, {
			caseSensitive: ['Label of /repo/foo'],
			caseIgnoring: ['Label of /repo/Foo'],
		});
	});

	test('hosted switchers flag the workbench of each folder', () => {
		const run = (
			serverPathCaseSensitive: boolean,
			worktreePaths: readonly string[]
		) => {
			const activePath = '/repo/foo';
			const snapshot = createHucodeHostedNavigationSnapshot({
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				instances: [{
					instanceId: 'instance',
					projectId: 'project',
					worktreePath: activePath,
					state: 'active',
					visible: true,
					focused: true,
				}],
			}, serverPathCaseSensitive);
			return getCombinedSwitchWorkbenchPicks(
				[project(worktreePaths)],
				undefined,
				activePath,
				[{ path: activePath }],
				{ getUriLabel: (uri: URI) => uri.path } as ILabelService,
				createFolderPathComparer(
					webEnvironment(serverPathCaseSensitive)
				),
				snapshot.sectionOrder,
				snapshot
			).map(pick => [pick.worktreePath, pick.isCurrent, pick.isLoaded]);
		};

		assert.deepStrictEqual({
			caseSensitive: run(true, ['/repo/Foo', '/repo/foo']),
			caseIgnoring: run(false, ['/repo/Foo']),
		}, {
			caseSensitive: [
				['/repo/foo', true, true],
				['/repo/Foo', false, false],
			],
			caseIgnoring: [['/repo/Foo', true, true]],
		});
	});
});

/** The environment of Omni in a browser, with the server's letter-case rule. */
function webEnvironment(
	hucodeServerPathCaseSensitive: boolean
): IWorkbenchEnvironmentService {
	return {
		isOmniWindow: true,
		options: { hucodeServerPathCaseSensitive },
	} as Partial<IWorkbenchEnvironmentService> as IWorkbenchEnvironmentService;
}

/** Runs a row command as a web client. */
async function runCommand(
	commandId: string,
	handle: string,
	serverPathCaseSensitive: boolean,
	services: readonly (readonly [unknown, unknown])[]
): Promise<void> {
	const available = new Map<unknown, unknown>([
		[IWorkbenchEnvironmentService, webEnvironment(serverPathCaseSensitive)],
		[INotificationService, {
			error: (message: unknown) => assert.fail(String(message)),
		}],
		[ILogService, {
			warn: (message: unknown) => assert.fail(String(message)),
		}],
		...services,
	]);
	await CommandsRegistry.getCommand(commandId)!.handler({
		get: (service: unknown) => available.get(service),
	} as ServicesAccessor, { $treeItemHandle: handle });
}

/** Creates a project whose worktrees have names that tell them apart. */
function project(worktreePaths: readonly string[]): ProjectRecord {
	return {
		id: 'project',
		label: 'repo',
		rootUri: URI.file('/repo'),
		pinned: false,
		order: 0,
		worktreeState: 'current',
		worktrees: worktreePaths.map(path => ({
			path,
			label: path,
			customLabel: `Label of ${path}`,
			isMain: false,
			isDetached: false,
		})),
	};
}
