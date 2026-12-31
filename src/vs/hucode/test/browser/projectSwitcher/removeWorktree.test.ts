/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import type {
	ICheckboxResult,
	IPrompt,
	IPromptResult,
} from '../../../../platform/dialogs/common/dialogs.js';
import type {
	IProjectManagerService,
	RemoveWorktreeOptions,
	RemoveWorktreeResult,
	WorktreeStatusPreview,
} from '../../../../platform/projectManager/common/projectManager.js';
import type { IHucodeShellControllerService } from
	'../../../../platform/window/common/hucodeShellControllerService.js';
import {
	createDeleteWorktreePrompt,
	deleteWorktreeWithPreview,
	formatWorktreeStatusEntry,
	hasUnsavedWorktreeEdits,
	isCurrentWorktreePath,
} from '../../../browser/projectSwitcher/removeWorktree.js';

suite('Remove Worktree', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('enables regular deletion for a clean worktree', async () => {
		const harness = createHarness([cleanPreview]);
		harness.actions.push('delete');

		await run(harness);

		assert.strictEqual(harness.prompts.length, 1);
		assert.deepStrictEqual(
			harness.prompts[0].buttons?.map(button => button.label),
			['Delete', 'Force Delete']
		);
		assert.deepStrictEqual(
			customButtonEnabled(harness.prompts[0]),
			[true, false, true]
		);
		assert.deepStrictEqual(
			customButtonOrder(harness.prompts[0]),
			[1, 2, 0]
		);
		assert.strictEqual(customButtonFocus(harness.prompts[0]), 2);
		assert.deepStrictEqual(harness.removals, [{
			projectId: 'project',
			worktreePath: '/repo.worktrees/feature',
			options: {
				force: false,
				expectedStatusFingerprint: 'clean',
			},
		}]);
	});

	test('enables force deletion and formats every dirty status', async () => {
		const dirty = preview('dirty', [
			entry(' ', 'M', 'modified.ts'),
			entry('M', ' ', 'staged.ts'),
			entry(' ', 'D', 'deleted.ts'),
			entry('?', '?', 'untracked.ts'),
			entry('R', ' ', 'new-name.ts', 'old-name.ts'),
			entry('C', ' ', 'copy.ts', 'source.ts'),
			entry('T', ' ', 'type.ts'),
			entry('U', 'U', 'conflicted.ts'),
			entry('A', 'M', 'added-then-modified.ts'),
		]);
		const harness = createHarness([dirty]);
		harness.actions.push('force');

		await run(harness);

		const prompt = harness.prompts[0];
		assert.deepStrictEqual(
			prompt.buttons?.map(button => button.label),
			['Delete', 'Force Delete']
		);
		assert.deepStrictEqual(
			customButtonEnabled(prompt),
			[false, true, true]
		);
		assert.deepStrictEqual(customButtonOrder(prompt), [1, 2, 0]);
		assert.strictEqual(customButtonFocus(prompt), 2);
		const markdown = prompt.custom && typeof prompt.custom === 'object'
			? prompt.custom.markdownDetails?.[0].markdown.value
			: undefined;
		const markdownClasses = prompt.custom &&
			typeof prompt.custom === 'object'
			? prompt.custom.markdownDetails?.[0].classes
			: undefined;
		assert.deepStrictEqual(
			markdownClasses,
			['hucode-worktree-delete-preview']
		);
		assert.ok(markdown?.includes('9 uncommitted changes'));
		for (const expected of [
			' M  modified.ts',
			'M   staged.ts',
			' D  deleted.ts',
			'??  untracked.ts',
			'R   old-name.ts -> new-name.ts',
			'C   source.ts -> copy.ts',
			'T   type.ts',
			'UU  conflicted.ts',
			'AM  added-then-modified.ts',
		]) {
			assert.ok(markdown?.includes(expected), expected);
		}
		assert.deepStrictEqual(harness.removals[0].options, {
			force: true,
			expectedStatusFingerprint: 'dirty',
		});
	});

	test('quotes and escapes unsafe path characters', () => {
		assert.strictEqual(
			formatWorktreeStatusEntry(
				entry(
					'R',
					' ',
					'new\nname\t\u202e\u2028\u2029"\u{e0001}.ts',
					'old\\name\r\u0007.ts'
				)
			),
			'R   "old\\\\name\\r\\u0007.ts" -> "new\\nname\\t\\u202e\\u2028\\u2029\\"\\u{e0001}.ts"'
		);
	});

	test('describes a missing worktree as stale metadata only', () => {
		const missing: WorktreeStatusPreview = {
			...cleanPreview,
			missing: true,
		};
		const prompt = createDeleteWorktreePrompt(
			'feature',
			'/repo.worktrees/feature',
			missing
		);
		const markdown = promptMarkdown(prompt);

		assert.ok(markdown?.includes('worktree folder no longer exists'));
		assert.ok(markdown?.includes('stale Git worktree metadata'));
		assert.ok(!markdown?.includes('uncommitted changes'));
		assert.ok(promptDetail(prompt)?.includes('folder no longer exists'));
		assert.ok(!promptDetail(prompt)?.includes('permanently deletes'));
		assert.deepStrictEqual(
			prompt.buttons?.map(button => button.label),
			['Delete', 'Force Delete']
		);
		assert.deepStrictEqual(customButtonEnabled(prompt), [true, false, true]);
		assert.deepStrictEqual(customButtonOrder(prompt), [1, 2, 0]);
		assert.strictEqual(customButtonFocus(prompt), 2);
	});

	test('cancels without removing', async () => {
		const harness = createHarness([cleanPreview]);
		harness.actions.push('cancel');

		await run(harness);

		assert.strictEqual(harness.prompts.length, 1);
		assert.deepStrictEqual(harness.removals, []);
	});

	test('recognizes the current worktree removal guard', () => {
		const pathsEqual = (a: string, b: string) => a === b;
		assert.strictEqual(
			isCurrentWorktreePath(
				'/repo.worktrees/feature',
				'/repo.worktrees/feature',
				pathsEqual
			),
			true
		);
		assert.strictEqual(
			isCurrentWorktreePath(
				'/repo.worktrees/feature',
				'/repo',
				pathsEqual
			),
			false
		);
		assert.strictEqual(
			isCurrentWorktreePath(
				'/repo.worktrees/feature',
				undefined,
				pathsEqual
			),
			false
		);
	});

	test('shows a human error without deletion when status cannot be read',
		async () => {
			const harness = createHarness([new Error('git exploded')]);
			harness.actions.push('cancel');

			await run(harness);

			assert.strictEqual(harness.prompts.length, 1);
			assert.strictEqual(
				harness.prompts[0].message,
				'Unable to check changes in "feature"'
			);
			assert.strictEqual(harness.prompts[0].buttons?.length, 0);
			assert.ok(promptDetail(harness.prompts[0])?.includes('git exploded'));
			assert.deepStrictEqual(harness.removals, []);
		}
	);

	test('reopens with the refreshed preview when the snapshot drifts',
		async () => {
			const dirty = preview('dirty', [entry('?', '?', 'new.ts')]);
			const harness = createHarness([cleanPreview]);
			harness.actions.push('delete', 'force');
			harness.removeResults.push(
				{ removed: false, status: dirty },
				{ removed: true }
			);

			await run(harness);

			assert.strictEqual(harness.prompts.length, 2);
			assert.strictEqual(harness.prompts[0].message,
				'Delete worktree "feature"?');
			assert.ok(promptMarkdown(harness.prompts[1])
				?.includes('1 uncommitted change'));
			assert.deepStrictEqual(
				harness.removals.map(removal => removal.options),
				[
					{
						force: false,
						expectedStatusFingerprint: 'clean',
					},
					{
						force: true,
						expectedStatusFingerprint: 'dirty',
					},
				]
			);
		}
	);

	test('warns about unsaved edits without changing the choices', () => {
		const dirty = preview('dirty', [entry('?', '?', 'new.ts')]);
		const statuses = {
			clean: cleanPreview,
			dirty,
			truncated: { ...dirty, totalCount: 3, omittedCount: 2 },
		};
		const warning =
			'**This worktree has unsaved edits, which will be lost.**';
		const actual: Record<string, unknown> = {};
		for (const [name, status] of Object.entries(statuses)) {
			const [without, withEdits] = [false, true].map(hasUnsavedEdits =>
				createDeleteWorktreePrompt(
					'feature',
					'/repo.worktrees/feature',
					status,
					hasUnsavedEdits
				));
			assert.deepStrictEqual(
				[customButtonEnabled, customButtonFocus, customButtonOrder]
					.map(read => read(withEdits)),
				[customButtonEnabled, customButtonFocus, customButtonOrder]
					.map(read => read(without))
			);
			actual[name] = promptMarkdown(withEdits)
				?.replace(promptMarkdown(without)!, '<without edits>');
		}

		assert.deepStrictEqual(actual, {
			clean: warning,
			dirty: `<without edits>\n\n${warning}`,
			truncated: `<without edits>\n\n${warning}`,
		});
	});

	test('asks about unsaved edits for every prompt about an existing folder',
		async () => {
			const harness = createHarness([cleanPreview]);
			harness.actions.push('delete', 'delete', 'delete', 'cancel');
			harness.removeResults.push(
				{ removed: false, status: cleanPreview },
				{ removed: false, status: cleanPreview },
				{ removed: false, status: { ...cleanPreview, missing: true } }
			);
			const answers = [false, true, false];

			await run(harness, async () => {
				const answer = answers.shift();
				assert.ok(answer !== undefined);
				return answer;
			});

			assert.deepStrictEqual(
				harness.prompts.map(prompt => promptMarkdown(prompt)),
				[
					'No uncommitted changes were found.',
					'**This worktree has unsaved edits, which will be lost.**',
					'No uncommitted changes were found.',
					'The worktree folder no longer exists. **Delete removes only its stale Git worktree metadata.**',
				]
			);
		}
	);

	test('prefers the live report over backups', async () => {
		const path = '/repo.worktrees/feature';
		type State = Awaited<
			ReturnType<IHucodeShellControllerService['getState']>
		>;
		const check = async (options: {
			readonly reports?: Readonly<Record<string, boolean | undefined>>;
			readonly backups?: readonly string[];
			readonly fails?: 'getState' | 'getWorkbenchesWithBackups';
			readonly isPathCaseSensitive?: boolean;
		}) => {
			const calls: string[] = [];
			const fail = (name: string) => {
				if (options.fails === name) {
					throw new Error('lost');
				}
			};
			const result = await hasUnsavedWorktreeEdits(path, {
				getState: async () => {
					fail('getState');
					return {
						instances: Object.entries(options.reports ?? {}).map(
							([worktreePath, hasUnsavedEdits]) =>
							({ worktreePath, hasUnsavedEdits })
						),
					} as unknown as State;
				},
				getWorkbenchesWithBackups: async paths => {
					calls.push(`backups of ${paths.join()}`);
					fail('getWorkbenchesWithBackups');
					return paths.filter(
						candidate => options.backups?.includes(candidate)
					);
				},
			}, {
				warn: () => { calls.push('warn'); },
			}, options.isPathCaseSensitive ?? true);
			return [result, ...calls];
		};
		const lookup = `backups of ${path}`;

		assert.deepStrictEqual({
			liveUnsaved: await check({ reports: { [path]: true } }),
			liveClean: await check({
				reports: { [path]: false },
				backups: [path],
			}),
			otherCaseHosted: await check({
				reports: { [path.toUpperCase()]: false },
				backups: [path],
			}),
			sameFolderInOtherCase: await check({
				reports: { [path.toUpperCase()]: false },
				backups: [path],
				isPathCaseSensitive: false,
			}),
			noReportInOtherCase: await check({
				reports: { [path.toUpperCase()]: undefined },
				backups: [path.toUpperCase()],
				isPathCaseSensitive: false,
			}),
			noReport: await check({
				reports: { [path]: undefined },
				backups: [path],
			}),
			notHosted: await check({
				reports: { '/repo': true },
				backups: [path],
			}),
			nothing: await check({ backups: ['/repo'] }),
			stateFails: await check({ fails: 'getState', backups: [path] }),
			lookupFails: await check({ fails: 'getWorkbenchesWithBackups' }),
		}, {
			liveUnsaved: [true],
			liveClean: [false],
			otherCaseHosted: [true, lookup],
			sameFolderInOtherCase: [false],
			noReportInOtherCase: [true, `backups of ${path.toUpperCase()}`],
			noReport: [true, lookup],
			notHosted: [true, lookup],
			nothing: [false, lookup],
			stateFails: [false, 'warn'],
			lookupFails: [false, lookup, 'warn'],
		});
	});

	test('reports omitted changes after the 1000-entry preview boundary', () => {
		const exact = preview(
			'exact',
			Array.from({ length: 1000 }, (_, index) =>
				entry('?', '?', `file-${index}.ts`)
			)
		);
		const truncated: WorktreeStatusPreview = {
			...exact,
			fingerprint: 'truncated',
			totalCount: 1001,
			omittedCount: 1,
		};

		assert.ok(!promptMarkdown(createDeleteWorktreePrompt(
			'feature',
			'/repo.worktrees/feature',
			exact
		))?.includes('not shown'));
		const markdown = promptMarkdown(createDeleteWorktreePrompt(
			'feature',
			'/repo.worktrees/feature',
			truncated
		));
		assert.ok(markdown?.includes('1,001 uncommitted changes'));
		assert.ok(markdown?.includes('and 1 more change not shown'));
		assert.ok(markdown?.includes('file-999.ts'));
	}
	);
});

type Prompt = IPrompt<'delete' | 'force'>;

interface Harness {
	readonly prompts: Prompt[];
	readonly removals: {
		readonly projectId: string;
		readonly worktreePath: string;
		readonly options: RemoveWorktreeOptions;
	}[];
	readonly actions: ('delete' | 'force' | 'cancel')[];
	readonly removeResults: RemoveWorktreeResult[];
	readonly projectManager: Pick<
		IProjectManagerService,
		'getWorktreeStatus' | 'removeWorktree'
	>;
	readonly dialog: {
		prompt<T>(prompt: IPrompt<T>): Promise<IPromptResult<T>>;
	};
}

function createHarness(
	statuses: (WorktreeStatusPreview | Error)[]
): Harness {
	const prompts: Prompt[] = [];
	const removals: Harness['removals'] = [];
	const actions: Harness['actions'] = [];
	const removeResults: RemoveWorktreeResult[] = [];
	return {
		prompts,
		removals,
		actions,
		removeResults,
		projectManager: {
			async getWorktreeStatus() {
				const status = statuses.shift();
				assert.ok(status);
				if (status instanceof Error) {
					throw status;
				}
				return status;
			},
			async removeWorktree(projectId, worktreePath, options) {
				assert.ok(options);
				removals.push({ projectId, worktreePath, options });
				return removeResults.shift() ?? { removed: true };
			},
		},
		dialog: {
			async prompt<T>(prompt: IPrompt<T>) {
				prompts.push(prompt as Prompt);
				const action = actions.shift();
				if (!action || action === 'cancel') {
					return {};
				}
				const button = prompt.buttons?.find(candidate =>
					candidate.label === (
						action === 'delete' ? 'Delete' : 'Force Delete'
					)
				);
				assert.ok(button);
				return {
					result: await button.run({} as ICheckboxResult),
				};
			},
		},
	};
}

function run(
	harness: Harness,
	hasUnsavedEdits?: () => Promise<boolean>
): Promise<void> {
	return deleteWorktreeWithPreview(
		'project',
		'/repo.worktrees/feature',
		'feature',
		harness.projectManager,
		harness.dialog,
		hasUnsavedEdits
	);
}

function preview(
	fingerprint: string,
	entries: WorktreeStatusPreview['entries']
): WorktreeStatusPreview {
	return {
		fingerprint,
		totalCount: entries.length,
		entries,
		omittedCount: 0,
	};
}

function entry(
	indexStatus: string,
	worktreeStatus: string,
	path: string,
	originalPath?: string
): WorktreeStatusPreview['entries'][number] {
	return {
		indexStatus,
		worktreeStatus,
		path,
		originalPath,
	};
}

const cleanPreview: WorktreeStatusPreview = preview('clean', []);

function customButtonEnabled(prompt: Prompt): readonly boolean[] | undefined {
	return prompt.custom && typeof prompt.custom === 'object'
		? prompt.custom.buttonEnabled
		: undefined;
}

function customButtonFocus(prompt: Prompt): number | undefined {
	return prompt.custom && typeof prompt.custom === 'object'
		? prompt.custom.buttonFocus
		: undefined;
}

function customButtonOrder(prompt: Prompt): readonly number[] | undefined {
	return prompt.custom && typeof prompt.custom === 'object'
		? prompt.custom.buttonOrder
		: undefined;
}

function promptMarkdown(prompt: Prompt): string | undefined {
	return prompt.custom && typeof prompt.custom === 'object'
		? prompt.custom.markdownDetails?.[0].markdown.value
		: undefined;
}

function promptDetail(prompt: Prompt): string | undefined {
	return typeof prompt.detail === 'string'
		? prompt.detail
		: prompt.detail?.value;
}
