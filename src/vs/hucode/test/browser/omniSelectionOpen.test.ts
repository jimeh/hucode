/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { errorHandler } from '../../../base/common/errors.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import { IProjectManagerService } from
	'../../../platform/projectManager/common/projectManager.js';
import { IHostService } from
	'../../../workbench/services/host/browser/host.js';
import {
	HucodeStandaloneWorkspaceOpenDisposition,
	IHucodeShellControllerService,
} from
	'../../../platform/window/common/hucodeShellControllerService.js';
import { IProjectSwitcherSelectionTarget } from
	'../../common/projectSwitcher/switchProjectWorktreeModel.js';
import {
	openSelectionInOmniWindow,
	openSelectionInStandaloneWindow,
	openTargetInOmniWindow,
} from '../../browser/omniSelectionOpen.js';

suite('OmniSelectionOpen', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const selection: IProjectSwitcherSelectionTarget = {
		projectId: 'project',
		worktreePath: '/repo',
	};

	function notifications(messages: string[]): INotificationService {
		return {
			info(message: string) {
				messages.push(message);
			}
		} as unknown as INotificationService;
	}

	function projectManager(calls: string[]): IProjectManagerService {
		return {
			async setLastActiveWorktree(projectId: string, worktreePath: string) {
				calls.push(`setLastActive:${projectId}:${worktreePath}`);
			}
		} as unknown as IProjectManagerService;
	}

	function host(calls: string[]): IHostService {
		return {
			async openWindow(toOpen: unknown, options: unknown) {
				calls.push('hostOpen');
				calls.push(JSON.stringify({ toOpen, options }));
			}
		} as unknown as IHostService;
	}

	function shell(
		calls: string[],
		options: {
			readonly focusNormalResult?: boolean | Error;
			readonly focusWorkspaceError?: Error;
			readonly prepareDisposition?:
			HucodeStandaloneWorkspaceOpenDisposition;
			readonly hostedPath?: string | Error;
			readonly rowClosed?: boolean;
		} = {}
	): IHucodeShellControllerService {
		const focusNormalResult = options.focusNormalResult ?? false;
		let hostedPath = options.hostedPath;
		return {
			async getFolderPathToOpen(folderPath: string) {
				if (hostedPath instanceof Error) {
					throw hostedPath;
				}
				return options.rowClosed ? undefined : hostedPath ?? folderPath;
			},
			async focusNormalWindowByPath(worktreePath: string) {
				calls.push(`focusNormal:${worktreePath}`);
				if (focusNormalResult instanceof Error) {
					throw focusNormalResult;
				}
				return focusNormalResult;
			},
			async openWorkspace(
				worktreePath: string,
				projectId?: string
			) {
				calls.push(`openWorkspace:${worktreePath}:${projectId}`);
				return {
					projectsSidebarVisible: false,
					projectSwitcherCanGoBack: false,
					projectSwitcherCanGoForward: false,
					instances: [],
				};
			},
			async focusWorkspace() {
				calls.push('focusWorkspace');
				if (options.focusWorkspaceError) {
					throw options.focusWorkspaceError;
				}
			},
			async prepareWorkspaceForStandaloneOpen(request: Parameters<
				IHucodeShellControllerService[
				'prepareWorkspaceForStandaloneOpen'
				]
			>[0]) {
				calls.push(
					`prepare:${URI.revive(request.folderUri).fsPath}:` +
					`${request.retainedWorkbenchId ?? ''}`
				);
				hostedPath = undefined;
				return options.prepareDisposition ?? 'open-by-caller';
			},
		} as unknown as IHucodeShellControllerService;
	}

	const withExpectedUnexpectedError = async <T>(
		callback: () => Promise<T>
	): Promise<T> => {
		const originalHandler = errorHandler.getUnexpectedErrorHandler();
		const errors: unknown[] = [];
		errorHandler.setUnexpectedErrorHandler(error => errors.push(error));
		try {
			const result = await callback();
			assert.strictEqual(errors.length, 1);
			return result;
		} finally {
			errorHandler.setUnexpectedErrorHandler(originalHandler);
		}
	};

	test('notifies when opening in Omni without a selection', async () => {
		const calls: string[] = [];
		const messages: string[] = [];

		await openSelectionInOmniWindow(
			undefined,
			shell(calls),
			projectManager(calls),
			notifications(messages),
			'Select first'
		);

		assert.deepStrictEqual(messages, ['Select first']);
		assert.deepStrictEqual(calls, []);
	});

	test('opens and then focuses the selected worktree in Omni', async () => {
		const calls: string[] = [];
		const messages: string[] = [];

		await openSelectionInOmniWindow(
			selection,
			shell(calls),
			projectManager(calls),
			notifications(messages),
			'Select first'
		);

		assert.deepStrictEqual(messages, []);
		assert.deepStrictEqual(calls, [
			'focusNormal:/repo',
			'openWorkspace:/repo:project',
			'setLastActive:project:/repo',
			'focusWorkspace',
		]);
	});

	test('leaves the hosted workspace alone when a normal window owns the path',
		async () => {
			const calls: string[] = [];

			await openTargetInOmniWindow(
				selection,
				shell(calls, { focusNormalResult: true }),
				projectManager(calls)
			);

			assert.deepStrictEqual(calls, [
				'focusNormal:/repo',
				'setLastActive:project:/repo',
			]);
		}
	);

	test('opens in Omni when normal-window lookup fails', async () => {
		const calls: string[] = [];

		await withExpectedUnexpectedError(() => openTargetInOmniWindow(
			selection,
			shell(calls, { focusNormalResult: new Error('lookup failed') }),
			projectManager(calls)
		));

		assert.deepStrictEqual(calls, [
			'focusNormal:/repo',
			'openWorkspace:/repo:project',
			'setLastActive:project:/repo',
			'focusWorkspace',
		]);
	});

	test('keeps a completed open successful when focusing it fails', async () => {
		const calls: string[] = [];

		await withExpectedUnexpectedError(() => openTargetInOmniWindow(
			selection,
			shell(calls, { focusWorkspaceError: new Error('focus failed') }),
			projectManager(calls)
		));

		assert.strictEqual(calls.at(-1), 'focusWorkspace');
	});

	test('accepts a standalone transfer completed by the main process', async () => {
		const calls: string[] = [];

		await openSelectionInStandaloneWindow(
			selection,
			host(calls),
			shell(calls, { prepareDisposition: 'opened' }),
			projectManager(calls),
			notifications([]),
			'Select first'
		);

		assert.deepStrictEqual(calls, [
			'prepare:/repo:',
			'setLastActive:project:/repo',
		]);
	});

	test('notifies when opening standalone without a selection', async () => {
		const calls: string[] = [];
		const messages: string[] = [];

		await openSelectionInStandaloneWindow(
			undefined,
			host(calls),
			shell(calls),
			projectManager(calls),
			notifications(messages),
			'Select first'
		);

		assert.deepStrictEqual(messages, ['Select first']);
		assert.deepStrictEqual(calls, []);
	});

	test('does not open standalone window when ownership preparation fails',
		async () => {
			const calls: string[] = [];

			await openSelectionInStandaloneWindow(
				selection,
				host(calls),
				shell(calls, {
					prepareDisposition: 'failed',
				}),
				projectManager(calls),
				notifications([]),
				'Select first'
			);

			assert.deepStrictEqual(calls, [
				'prepare:/repo:',
			]);
		}
	);

	test('unloads retained ownership before opening standalone', async () => {
		const calls: string[] = [];

		await openSelectionInStandaloneWindow(
			{ worktreePath: '/repo' },
			host(calls),
			shell(calls),
			projectManager(calls),
			notifications([]),
			'Select first',
			{ id: 'retained' }
		);

		assert.deepStrictEqual(calls, [
			'prepare:/repo:retained',
			'hostOpen',
			JSON.stringify({
				toOpen: [{ folderUri: URI.file('/repo') }],
				options: { forceNewWindow: true },
			}),
		]);
	});

	test('does not open standalone when retained unload is vetoed', async () => {
		const calls: string[] = [];

		await openSelectionInStandaloneWindow(
			{ worktreePath: '/repo' },
			host(calls),
			shell(calls, { prepareDisposition: 'failed' }),
			projectManager(calls),
			notifications([]),
			'Select first',
			{ id: 'retained' }
		);

		assert.deepStrictEqual(calls, ['prepare:/repo:retained']);
	});

	test('opens standalone when retained workbench was already dismissed',
		async () => {
			const calls: string[] = [];

			await openSelectionInStandaloneWindow(
				{ worktreePath: '/repo' },
				host(calls),
				shell(calls),
				projectManager(calls),
				notifications([]),
				'Select first',
				{ id: 'retained' }
			);

			assert.deepStrictEqual(calls, [
				'prepare:/repo:retained',
				'hostOpen',
				JSON.stringify({
					toOpen: [{ folderUri: URI.file('/repo') }],
					options: { forceNewWindow: true },
				}),
			]);
		}
	);

	test('opens standalone window when worktree is not already open',
		async () => {
			const calls: string[] = [];

			await openSelectionInStandaloneWindow(
				selection,
				host(calls),
				shell(calls),
				projectManager(calls),
				notifications([]),
				'Select first'
			);

			assert.deepStrictEqual(calls, [
				'prepare:/repo:',
				'hostOpen',
				JSON.stringify({
					toOpen: [{ folderUri: URI.file('/repo') }],
					options: { forceNewWindow: true },
				}),
				'setLastActive:project:/repo',
			]);
		}
	);

	test('opens the standalone window under the spelling of the hosted workbench',
		async () => {
			const calls: string[] = [];

			await openSelectionInStandaloneWindow(
				selection,
				host(calls),
				shell(calls, { hostedPath: '/Repo' }),
				projectManager(calls),
				notifications([]),
				'Select first'
			);

			assert.deepStrictEqual(calls, [
				'prepare:/repo:',
				'hostOpen',
				JSON.stringify({
					toOpen: [{ folderUri: URI.file('/Repo') }],
					options: { forceNewWindow: true },
				}),
				'setLastActive:project:/repo',
			]);
		}
	);

	test('does nothing when the row closes before the standalone window opens',
		async () => {
			const calls: string[] = [];

			await openSelectionInStandaloneWindow(
				selection,
				host(calls),
				shell(calls, { rowClosed: true }),
				projectManager(calls),
				notifications([]),
				'Select first'
			);

			assert.deepStrictEqual(calls, []);
		}
	);

	test('opens the selected path when its spelling cannot be looked up',
		async () => {
			const calls: string[] = [];

			await withExpectedUnexpectedError(() => openSelectionInStandaloneWindow(
				selection,
				host(calls),
				shell(calls, { hostedPath: new Error('lookup failed') }),
				projectManager(calls),
				notifications([]),
				'Select first'
			));

			assert.deepStrictEqual(calls, [
				'prepare:/repo:',
				'hostOpen',
				JSON.stringify({
					toOpen: [{ folderUri: URI.file('/repo') }],
					options: { forceNewWindow: true },
				}),
				'setLastActive:project:/repo',
			]);
		}
	);
});
