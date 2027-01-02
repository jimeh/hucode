/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { isIMenuItem, MenuId, MenuRegistry, registerAction2 } from
	'../../../platform/actions/common/actions.js';
import { ContextKeyExpression, ContextKeyValue } from
	'../../../platform/contextkey/common/contextkey.js';
import { NewOmniWindowAction } from
	'../../electron-browser/actions/windowActions.js';

const commandId = 'workbench.action.newOmniWindow';

suite('HucodeOmniWindowAction', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('is offered in every window but the Agents window', () => {
		disposables.add(registerAction2(NewOmniWindowAction));
		const findItem = (menu: MenuId) => MenuRegistry.getMenuItems(menu)
			.filter(isIMenuItem)
			.find(item => item.command.id === commandId);
		const conditions = {
			enabled: MenuRegistry.getCommand(commandId)?.precondition,
			palette: findItem(MenuId.CommandPalette)?.when,
			fileMenu: findItem(MenuId.MenubarFileMenu)?.when,
		};
		const isOffered = (context: Record<string, ContextKeyValue>) =>
			Object.entries(conditions).map(([name, condition]) =>
				[name, evaluate(condition, context)]);
		const everywhere = [
			['enabled', true], ['palette', true], ['fileMenu', true],
		];
		const nowhere = [
			['enabled', false], ['palette', false], ['fileMenu', false],
		];

		assert.deepStrictEqual({
			regular: isOffered({}),
			omni: isOffered({ isOmniWindow: true }),
			hosted: isOffered({ isHostedOmniWorkspace: true }),
			agents: isOffered({ isSessionsWindow: true }),
		}, {
			regular: everywhere,
			omni: everywhere,
			hosted: everywhere,
			agents: nowhere,
		});
	});
});

/** Returns `undefined` for a condition that is not registered. */
function evaluate(
	condition: ContextKeyExpression | undefined,
	context: Record<string, ContextKeyValue>
): boolean | undefined {
	return condition?.evaluate({
		getValue: <T extends ContextKeyValue>(key: string) =>
			context[key] as T | undefined,
	});
}
