/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import {
	createHucodeOmniWindowPath,
	distinctHucodeOmniWindowPaths,
	filterHucodePreserveRestorePaths,
	getHucodeDefaultStartupWindowPath,
	getHucodeNewWindowDefaultProfile,
	getHucodeOmniBrowserWindowOptions,
	getHucodeOmniFileOpenPlan,
	getHucodeOmniPathFromWindowState,
	getHucodeOmniShellProfile,
	getHucodeRegularFileOpenWindows,
	isHucodeOmniPathToOpen,
	isHucodeWindowKeptOnOpen,
	openNewHucodeOmniWindow
} from '../../electron-main/omniOpenPlan.js';

suite('HucodeOmniOpenPlan', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('uses an Omni window for the default app startup window', () => {
		assert.deepStrictEqual(
			getHucodeDefaultStartupWindowPath({ initialStartup: true }),
			{ isOmniWindow: true }
		);
	});

	test('does not replace explicit or restorable empty windows', () => {
		const results = [
			getHucodeDefaultStartupWindowPath({ initialStartup: false }),
			getHucodeDefaultStartupWindowPath({}),
			getHucodeDefaultStartupWindowPath({
				initialStartup: true,
				hasRestorableWindows: true
			})
		];

		assert.deepStrictEqual(results, [undefined, undefined, undefined]);
	});

	test('keeps Omni and Agents windows, and loads into any other', () => {
		assert.deepStrictEqual([
			{ isOmniWindow: true },
			{ isOmniWindow: false, config: { isSessionsWindow: true } },
			{ isOmniWindow: false, config: {} },
			undefined,
		].map(isHucodeWindowKeptOnOpen), [true, true, false, false]);
	});

	test('identifies and restores Omni window paths', () => {
		const retainedWorkbenches = [{
			id: 'scratch',
			folderUri: URI.file('/scratch').toJSON(),
			desiredState: 'unloaded' as const,
			order: 0,
		}];
		const workbenchOverlays = [{
			workbenchId: 'global-scratch',
			desiredState: 'loaded' as const,
			lastActiveAt: 2,
		}];
		const pendingWorkbenchAdoptions = [{
			worktreePath: '/pending',
			desiredState: 'loaded' as const,
			lastActiveAt: 3,
		}];
		const omniPath = createHucodeOmniWindowPath({
			omniActiveWorktreePath: '/repo',
			omniResidentWorkspaces: [{
				projectId: 'project',
				worktreePath: '/repo',
				lastActiveAt: 1,
				state: 'active'
			}],
			omniRetainedWorkbenches: retainedWorkbenches,
			omniWorkbenchOverlays: workbenchOverlays,
			omniPendingWorkbenchAdoptions: pendingWorkbenchAdoptions,
		});

		assert.strictEqual(isHucodeOmniPathToOpen(omniPath), true);
		assert.strictEqual(isHucodeOmniPathToOpen({}), false);
		assert.deepStrictEqual(
			getHucodeOmniPathFromWindowState({
				windowKind: 'omni',
				omniActiveWorktreePath: '/repo',
				omniResidentWorkspaces: omniPath.omniResidentWorkspaces,
				omniRetainedWorkbenches: retainedWorkbenches,
				omniWorkbenchOverlays: workbenchOverlays,
				omniPendingWorkbenchAdoptions: pendingWorkbenchAdoptions,
			}),
			omniPath
		);
		assert.strictEqual(
			getHucodeOmniPathFromWindowState({ windowKind: 'workbench' }),
			undefined
		);
	});

	test('keeps Omni paths in preserve restore filtering', () => {
		const workspace = { kind: 'workspace' };
		const folder = { kind: 'folder' };
		const empty = { backupPath: 'empty-backup' };
		const omni = createHucodeOmniWindowPath();
		const ignored = { kind: 'file' };
		const paths: Array<{
			readonly kind?: string;
			readonly backupPath?: string;
			readonly isOmniWindow?: boolean;
		}> = [workspace, folder, empty, omni, ignored];

		assert.deepStrictEqual(
			filterHucodePreserveRestorePaths(
				paths,
				path => path.kind === 'workspace',
				path => path.kind === 'folder'
			),
			[workspace, folder, empty, omni]
		);
	});

	test('dedupes Omni restore paths by active and resident workspaces', () => {
		const first = createHucodeOmniWindowPath({
			omniActiveWorktreePath: '/repo'
		});
		const duplicate = createHucodeOmniWindowPath({
			omniActiveWorktreePath: '/repo'
		});
		const second = createHucodeOmniWindowPath({
			omniActiveWorktreePath: '/other'
		});

		assert.deepStrictEqual(
			distinctHucodeOmniWindowPaths([first, duplicate, second]),
			[first, second]
		);
	});

	test('builds profile-neutral Omni browser window options', () => {
		assert.deepStrictEqual(
			getHucodeOmniBrowserWindowOptions(
				{
					initialStartup: true,
					forceNewTabbedWindow: true,
					forceProfile: 'Profile',
					forceTempProfile: true
				},
				createHucodeOmniWindowPath({
					omniActiveWorktreePath: '/repo'
				}),
				true
			),
			{
				userEnv: undefined,
				cli: undefined,
				initialStartup: true,
				forceNewWindow: true,
				forceNewTabbedWindow: true,
				forceProfile: undefined,
				forceTempProfile: undefined,
				isOmniWindow: true,
				omniActiveWorktreePath: '/repo',
				omniResidentWorkspaces: undefined,
				omniRetainedWorkbenches: undefined,
				omniWorkbenchOverlays: undefined,
				omniPendingWorkbenchAdoptions: undefined,
			}
		);
	});

	test('uses the application default profile only for Omni shells', () => {
		const applicationDefault = { id: 'default' };

		assert.strictEqual(
			getHucodeOmniShellProfile(
				true,
				applicationDefault
			),
			applicationDefault
		);
		assert.strictEqual(
			getHucodeOmniShellProfile(
				false,
				applicationDefault
			),
			undefined
		);
	});

	test('generic New Window inherits the active hosted profile', () => {
		const applicationDefault = { id: 'default' };
		const shellProfile = { id: 'shell' };
		const hostedProfile = { id: 'hosted' };
		const configuredProfile = { id: 'configured' };

		assert.strictEqual(getHucodeNewWindowDefaultProfile({
			lastActiveProfile: shellProfile,
			lastActiveIsOmni: true,
			activeHostedProfile: hostedProfile,
			applicationDefaultProfile: applicationDefault,
		}), hostedProfile);
		assert.strictEqual(getHucodeNewWindowDefaultProfile({
			configuredProfile,
			lastActiveProfile: shellProfile,
			lastActiveIsOmni: true,
			activeHostedProfile: hostedProfile,
			applicationDefaultProfile: applicationDefault,
		}), configuredProfile);
		assert.strictEqual(getHucodeNewWindowDefaultProfile({
			lastActiveProfile: hostedProfile,
			lastActiveIsOmni: false,
			applicationDefaultProfile: applicationDefault,
		}), hostedProfile);
	});

	test('opens and focuses a distinct Omni window for every request', async () => {
		const input = {
			context: 'api',
			forceNewWindow: false,
			forceOmniWindow: false,
			forceEmpty: true,
			noRecentEntry: false
		};
		const requests: object[] = [];
		const restoredWindows: Array<{
			readonly id: number;
			focusCount: number;
			focus(): void;
		}> = [];
		const openedWindows: Array<{
			readonly id: number;
			focusCount: number;
			focus(): void;
		}> = [];
		const open = async (configuration: object) => {
			requests.push(configuration);
			const restoredWindow = {
				id: -(restoredWindows.length + 1),
				focusCount: 0,
				focus() {
					this.focusCount++;
				}
			};
			const window = {
				id: openedWindows.length + 1,
				focusCount: 0,
				focus() {
					this.focusCount++;
				}
			};
			restoredWindows.push(restoredWindow);
			openedWindows.push(window);
			return [restoredWindow, window];
		};

		const first = await openNewHucodeOmniWindow(input, open);
		const second = await openNewHucodeOmniWindow(input, open);

		assert.deepStrictEqual(
			{
				distinctRequests: requests[0] !== requests[1],
				distinctWindows: first[1] !== second[1],
				returnedWindowIds: [first[1].id, second[1].id],
				restoredFocusCounts: restoredWindows.map(
					window => window.focusCount
				),
				focusCounts: openedWindows.map(window => window.focusCount),
				requests
			},
			{
				distinctRequests: true,
				distinctWindows: true,
				returnedWindowIds: [1, 2],
				restoredFocusCounts: [0, 0],
				focusCounts: [1, 1],
				requests: [
					{
						context: 'api',
						forceNewWindow: true,
						forceOmniWindow: true,
						forceEmpty: false,
						noRecentEntry: true
					},
					{
						context: 'api',
						forceNewWindow: true,
						forceOmniWindow: true,
						forceEmpty: false,
						noRecentEntry: true
					}
				]
			}
		);
	});

	test('plans Omni file routing before regular window fallback', async () => {
		const regular = { id: 1, isOmniWindow: false };
		const omni = { id: 2, isOmniWindow: true };
		let routedThroughOmni = false;

		assert.deepStrictEqual(
			await getHucodeOmniFileOpenPlan({
				windows: [regular, omni],
				async openInOmniWindow() {
					routedThroughOmni = true;
					return omni;
				}
			}),
			{ omniWindow: omni }
		);
		assert.strictEqual(routedThroughOmni, true);

		routedThroughOmni = false;
		assert.deepStrictEqual(
			await getHucodeOmniFileOpenPlan({
				forceNewWindow: true,
				windows: [regular, omni],
				async openInOmniWindow() {
					routedThroughOmni = true;
					return omni;
				}
			}),
			{ fallbackWindows: [regular] }
		);
		assert.strictEqual(routedThroughOmni, false);
	});

	test('excludes Omni shell windows from regular file fallback', () => {
		const regular = { id: 1, isOmniWindow: false };
		const legacy = { id: 2 };
		const omni = { id: 3, isOmniWindow: true };

		assert.deepStrictEqual(
			getHucodeRegularFileOpenWindows([regular, legacy, omni]),
			[regular, legacy]
		);
	});
});
