/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { HucodeOmniWindowControls } from
	'../../electron-main/hucodeOmniWindowControls.js';

suite('HucodeOmniWindowControls', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const shell = {
		height: 35,
		backgroundColor: 'shellBack',
		foregroundColor: 'shellFore',
	};
	const alpha = {
		height: 36,
		backgroundColor: 'alphaBack',
		foregroundColor: 'alphaFore',
	};
	const bravo = {
		height: 37,
		backgroundColor: 'bravoBack',
		foregroundColor: 'bravoFore',
	};
	const clear = { dimmed: false };
	const dimmed = { dimmed: true };

	/** Runs each step and returns what it applied to the window. */
	function run(
		steps: readonly [string, (controls: HucodeOmniWindowControls) => void][]
	) {
		let applied: object[] = [];
		const controls = new HucodeOmniWindowControls(
			state => applied.push(state)
		);
		return steps.map(([name, step]) => {
			applied = [];
			step(controls);
			return [name, ...applied];
		});
	}

	/** Loads both workbenches and shows Alpha. */
	function loadAll(controls: HucodeOmniWindowControls): void {
		controls.reset(undefined);
		controls.update(undefined, shell);
		for (const [id, state] of [['alpha', alpha], ['bravo', bravo]] as const) {
			controls.reset(id);
			controls.update(id, state);
		}
		controls.show('alpha');
	}

	test('shows a workbench once it reported, and the shell until then', () => {
		assert.deepStrictEqual(run([
			['shell loads', controls => controls.reset(undefined)],
			['shell reports', controls => controls.update(undefined, shell)],
			['shell repeats itself', controls =>
				controls.update(undefined, shell)],
			['workbench shows', controls => controls.show('alpha')],
			['its document loads', controls => controls.reset('alpha')],
			['it reports its height', controls =>
				controls.update('alpha', { height: 36 })],
			['its theme has no colors yet', controls => controls.update(
				'alpha',
				{ backgroundColor: '', foregroundColor: '' }
			)],
			['it reports its colors', controls => controls.update('alpha', {
				backgroundColor: 'alphaBack',
				foregroundColor: 'alphaFore',
			})],
		]), [
			['shell loads'],
			['shell reports', { ...shell, ...clear }],
			['shell repeats itself'],
			['workbench shows'],
			['its document loads'],
			['it reports its height', { ...shell, height: 36, ...clear }],
			['its theme has no colors yet'],
			['it reports its colors', { ...alpha, ...clear }],
		]);
	});

	test('applies what a hidden surface reported when it shows', () => {
		assert.deepStrictEqual(run([
			['Alpha shows', loadAll],
			['hidden Bravo changes', controls => controls.update('bravo', {
				backgroundColor: 'bravoDark',
				...dimmed,
			})],
			['hidden shell changes', controls =>
				controls.update(undefined, { backgroundColor: 'shellDark' })],
			['Bravo shows', controls => controls.show('bravo')],
			['its dialog closes', controls => controls.update('bravo', clear)],
			['a late message of hidden Alpha', controls =>
				controls.update('alpha', { height: 50, ...dimmed })],
			['shell shows', controls => controls.show(undefined)],
			['Alpha shows again', controls => controls.show('alpha')],
		]).slice(1), [
			['hidden Bravo changes'],
			['hidden shell changes'],
			['Bravo shows', {
				...bravo,
				backgroundColor: 'bravoDark',
				...dimmed,
			}],
			['its dialog closes', {
				...bravo,
				backgroundColor: 'bravoDark',
				...clear,
			}],
			['a late message of hidden Alpha'],
			['shell shows', {
				...shell,
				backgroundColor: 'shellDark',
				...clear,
			}],
			['Alpha shows again', { ...alpha, height: 50, ...dimmed }],
		]);
	});

	test('dims for a dialog of the shown workbench or of the shell', () => {
		assert.deepStrictEqual(run([
			['Alpha shows', loadAll],
			['its dialog opens', controls => controls.update('alpha', dimmed)],
			['a shell dialog opens too', controls =>
				controls.update(undefined, dimmed)],
			['its own closes', controls => controls.update('alpha', clear)],
			['Bravo shows under the shell dialog', controls =>
				controls.show('bravo')],
			['the shell dialog closes', controls =>
				controls.update(undefined, clear)],
		]).slice(1), [
			['its dialog opens', { ...alpha, ...dimmed }],
			['a shell dialog opens too'],
			['its own closes'],
			['Bravo shows under the shell dialog', { ...bravo, ...dimmed }],
			['the shell dialog closes', { ...bravo, ...clear }],
		]);
	});

	test('forgets a workbench with an open dialog that ends or reloads', () => {
		assert.deepStrictEqual(run([
			['Alpha shows', loadAll],
			['its dialog opens', controls => controls.update('alpha', dimmed)],
			['it reloads', controls => controls.reset('alpha')],
			['the new document reports', controls =>
				controls.update('alpha', alpha)],
			['its dialog opens again', controls =>
				controls.update('alpha', dimmed)],
			['its renderer ends', controls => controls.remove('alpha')],
			['a late message of it', controls =>
				controls.update('alpha', { ...alpha, ...dimmed })],
			['the shell shows', controls => controls.show(undefined)],
			['it is removed again', controls => controls.remove('alpha')],
			['a new renderer shows', controls => {
				controls.show('alpha');
				controls.reset('alpha');
				controls.update('alpha', alpha);
			}],
		]).slice(1), [
			['its dialog opens', { ...alpha, ...dimmed }],
			['it reloads', { ...shell, ...clear }],
			['the new document reports', { ...alpha, ...clear }],
			['its dialog opens again', { ...alpha, ...dimmed }],
			['its renderer ends', { ...shell, ...clear }],
			['a late message of it'],
			['the shell shows'],
			['it is removed again'],
			['a new renderer shows', { ...alpha, ...clear }],
		]);
	});

	test('forgets the dialog of a shell that reloads', () => {
		assert.deepStrictEqual(run([
			['shell dialog opens', controls =>
				controls.update(undefined, { ...shell, ...dimmed })],
			['shell reloads and reports', controls => {
				controls.reset(undefined);
				controls.update(undefined, shell);
			}],
		]).at(-1)!.at(-1), { ...shell, ...clear });
	});
});
