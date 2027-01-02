/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import {
	PROJECT_MANAGER_STORAGE_VERSION,
	StoredArbitraryWorkbenchRecord,
	StoredProjectManagerState,
	StoredProjectRecord,
	WorktreeRecord,
} from '../../common/projectManager.js';
import {
	applyStoredWorktreeLabels,
	applyStoredWorktreeOrder,
	applyStoredWorktreePins,
	applyStoredWorktreeVisits,
	createStoredProjectManagerState,
	filterStoredWorktreePath,
	getProjectManagerPathComparisonKey,
	loadStoredProjectManagerState,
	loadStoredProjectManagerCatalogState,
	projectManagerPathsEqual,
	pruneStoredPinnedWorktreePaths,
	pruneStoredWorktreeLabels,
	pruneStoredWorktreeOrder,
	pruneStoredWorktreeVisits,
	setStoredWorktreeVisited,
} from '../../common/projectManagerState.js';

suite('ProjectManagerState', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const project = (overrides: Partial<StoredProjectRecord> = {}) => ({
		id: 'project',
		label: 'Repo',
		rootPath: '/repo',
		pinned: false,
		order: 1,
		...overrides,
	} satisfies StoredProjectRecord);

	const worktree = (
		path: string,
		label: string,
		overrides: Partial<WorktreeRecord> = {}
	) => ({
		path,
		label,
		isMain: false,
		isDetached: false,
		...overrides,
	} satisfies WorktreeRecord);

	test('loads compatible stored state as cloned records', () => {
		const sourceProject = project({
			pinnedWorktreePaths: ['/repo/feature'],
			worktreeOrder: ['/repo/feature'],
			worktreeLabels: [
				{ path: '/repo/feature', label: 'Feature' },
			],
			worktreeVisits: [
				{ path: '/repo/feature', lastVisitedAt: 10 },
			],
		});
		const state: StoredProjectManagerState = {
			version: PROJECT_MANAGER_STORAGE_VERSION,
			projects: [sourceProject],
		};

		const projects = loadStoredProjectManagerState(state);
		assert.deepStrictEqual(projects, [sourceProject]);
		assert.notStrictEqual(projects[0], sourceProject);
		assert.notStrictEqual(
			projects[0].pinnedWorktreePaths,
			sourceProject.pinnedWorktreePaths
		);
		assert.notStrictEqual(
			projects[0].worktreeOrder,
			sourceProject.worktreeOrder
		);
		assert.notStrictEqual(
			projects[0].worktreeLabels,
			sourceProject.worktreeLabels
		);
		assert.notStrictEqual(
			projects[0].worktreeLabels?.[0],
			sourceProject.worktreeLabels?.[0]
		);
		assert.notStrictEqual(
			projects[0].worktreeVisits,
			sourceProject.worktreeVisits
		);
		assert.notStrictEqual(
			projects[0].worktreeVisits?.[0],
			sourceProject.worktreeVisits?.[0]
		);
		assert.deepStrictEqual(
			createStoredProjectManagerState(projects),
			state
		);
	});

	test('ignores missing or incompatible stored state', () => {
		assert.deepStrictEqual(loadStoredProjectManagerState(undefined), []);
		assert.deepStrictEqual(loadStoredProjectManagerState({
			version: PROJECT_MANAGER_STORAGE_VERSION + 1,
			projects: [project()],
		}), []);
	});

	test('loads, deduplicates, and compacts additive workbenches', () => {
		const workbenches: StoredArbitraryWorkbenchRecord[] = [
			{ id: 'second', folderPath: '/two', label: ' Two ', order: 9 },
			{ id: 'first', folderPath: '/one', order: 1 },
			{ id: 'duplicate-path', folderPath: '/ONE', order: 3 },
			{ id: 'first', folderPath: '/other', order: 4 },
		];
		assert.deepStrictEqual(loadStoredProjectManagerCatalogState({
			version: PROJECT_MANAGER_STORAGE_VERSION,
			projects: [project()],
			workbenches,
		}, false), {
			projects: [project()],
			workbenches: [
				{ id: 'first', folderPath: '/one', order: 0 },
				{ id: 'second', folderPath: '/two', label: 'Two', order: 1 },
			],
			malformedWorkbenches: false,
		});
		assert.deepStrictEqual(loadStoredProjectManagerState({
			version: PROJECT_MANAGER_STORAGE_VERSION,
			projects: [project()],
			workbenches,
		}), [project()]);
	});

	test('isolates malformed optional workbenches from valid projects', () => {
		const state = {
			version: PROJECT_MANAGER_STORAGE_VERSION,
			projects: [project()],
			workbenches: [{ id: '', folderPath: '/bad', order: 0 }],
		} as StoredProjectManagerState;
		assert.deepStrictEqual(loadStoredProjectManagerCatalogState(state, true), {
			projects: [project()],
			workbenches: [],
			malformedWorkbenches: true,
		});
	});

	test('compares paths using platform sensitivity', () => {
		assert.strictEqual(
			projectManagerPathsEqual('/Repo', '/repo', true),
			false
		);
		assert.strictEqual(
			projectManagerPathsEqual('/Repo', '/repo', false),
			true
		);
		// Letters whose lowercase form depends on their place or changes length.
		const compare = (pathA: string, pathB: string) => [
			projectManagerPathsEqual(pathA, pathB, false),
			getProjectManagerPathComparisonKey(pathA, false) ===
			getProjectManagerPathComparisonKey(pathB, false),
		];
		assert.deepStrictEqual({
			finalSigma: compare('/ΟΣ', '/Ος'),
			innerSigma: compare('/ΟΣ', '/Οσ'),
			dottedI: compare('/İ', '/i\u0307'),
		}, {
			finalSigma: [true, true],
			innerSigma: [false, false],
			dottedI: [true, true],
		});
		assert.deepStrictEqual(
			filterStoredWorktreePath(['/Repo', '/other'], '/repo', false),
			['/other']
		);
		assert.strictEqual(
			getProjectManagerPathComparisonKey('/Repo', true),
			'/Repo'
		);
		assert.strictEqual(
			getProjectManagerPathComparisonKey('/Repo', false),
			'/repo'
		);
	});

	test('ignores which separator a Windows path has', () => {
		const compare = (pathA: string, pathB: string, isCaseSensitive = false) => [
			projectManagerPathsEqual(pathA, pathB, isCaseSensitive),
			getProjectManagerPathComparisonKey(pathA, isCaseSensitive) ===
			getProjectManagerPathComparisonKey(pathB, isCaseSensitive),
		];
		assert.deepStrictEqual({
			drive: compare('c:\\Users\\Me', 'C:/Users/me'),
			unc: compare('\\\\server\\share', '//Server/share'),
			other: compare('c:\\Users\\Me', 'C:/Users/you'),
			// Elsewhere a backslash is part of a name.
			linux: compare('/a\\b', '/a/b', true),
			mac: compare('/a\\b', '/a/b'),
		}, {
			drive: [true, true],
			unc: [true, true],
			other: [false, false],
			linux: [false, false],
			mac: [false, false],
		});
	});

	test('applies labels, order, visits, and pins', () => {
		const stored = project({
			worktreeLabels: [{ path: '/repo/feature', label: 'Feature' }],
			worktreeOrder: ['/repo/feature'],
			worktreeVisits: [{
				path: '/repo/main',
				lastVisitedAt: 10,
			}],
			pinnedWorktreePaths: ['/repo/feature'],
		});
		const worktrees = [
			worktree('/repo/main', 'main', { isMain: true }),
			worktree('/repo/zeta', 'zeta'),
			worktree('/repo/feature', 'feature'),
		];

		const labeled = applyStoredWorktreeLabels(stored, worktrees, true);
		const ordered = applyStoredWorktreeOrder(stored, labeled, true);
		const visited = applyStoredWorktreeVisits(stored, ordered, true);
		const pinned = applyStoredWorktreePins(stored, visited, true);

		assert.deepStrictEqual(
			pinned.map(entry => ({
				path: entry.path,
				customLabel: entry.customLabel,
				pinned: entry.pinned,
				lastVisitedAt: entry.lastVisitedAt,
			})),
			[
				{
					path: '/repo/main',
					customLabel: undefined,
					pinned: undefined,
					lastVisitedAt: 10
				},
				{
					path: '/repo/feature',
					customLabel: 'Feature',
					pinned: true,
					lastVisitedAt: undefined
				},
				{
					path: '/repo/zeta',
					customLabel: undefined,
					pinned: undefined,
					lastVisitedAt: undefined
				},
			]
		);
	});

	test('sets visits and prunes stale worktree metadata', () => {
		const stored = project({
			worktreeOrder: ['/repo/feature', '/repo/missing'],
			worktreeLabels: [
				{ path: '/repo/feature', label: 'Feature' },
				{ path: '/repo/missing', label: 'Missing' },
			],
			worktreeVisits: [
				{ path: '/repo/feature', lastVisitedAt: 10 },
				{ path: '/repo/missing', lastVisitedAt: 5 },
			],
			pinnedWorktreePaths: ['/repo/feature', '/repo/missing'],
		});
		const worktrees = [worktree('/repo/feature', 'feature')];

		setStoredWorktreeVisited(stored, '/repo/feature', 20, true);
		pruneStoredWorktreeOrder(stored, worktrees, true);
		pruneStoredWorktreeLabels(stored, worktrees, true);
		pruneStoredWorktreeVisits(stored, worktrees, true);
		pruneStoredPinnedWorktreePaths(stored, worktrees, true);

		assert.deepStrictEqual(stored.worktreeOrder, ['/repo/feature']);
		assert.deepStrictEqual(stored.worktreeLabels, [
			{ path: '/repo/feature', label: 'Feature' },
		]);
		assert.deepStrictEqual(stored.worktreeVisits, [
			{ path: '/repo/feature', lastVisitedAt: 20 },
		]);
		assert.deepStrictEqual(stored.pinnedWorktreePaths, ['/repo/feature']);
	});
});
