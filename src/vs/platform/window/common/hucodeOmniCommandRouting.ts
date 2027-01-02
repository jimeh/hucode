/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	INativeRunActionInWindowRequest,
	INativeRunKeybindingInWindowRequest,
} from './window.js';
import { isThenable } from '../../../base/common/async.js';
import { createDecorator } from '../../instantiation/common/instantiation.js';

const HUCODE_OMNI_SHELL_ACTION_PREFIXES = [
	'hucode.projectSwitcher.',
];

const HUCODE_HOSTED_WORKBENCH_ACTION_IDS = new Set([
	'workbench.action.closeFolder',
	'workbench.profiles.actions.switchProfile',
	'workbench.profiles.actions.manageProfiles',
	'workbench.profiles.actions.exportProfile',
	'workbench.profiles.actions.createFromCurrentProfile',
	'workbench.profiles.actions.createProfile',
	'workbench.profiles.actions.deleteProfile',
]);
const HUCODE_HOSTED_WORKBENCH_PROFILE_ENTRY_ACTION_PREFIX =
	'workbench.profiles.actions.profileEntry.';

export const UNLOAD_CURRENT_WORKTREE_COMMAND_ID =
	'workbench.action.omniWindow.unloadCurrentWorktree';
export const FOCUS_PROJECT_PANE_COMMAND_ID =
	'workbench.action.omniWindow.focusProjectPane';
export const OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID =
	'workbench.action.omniWindow.openSelectedInOmniWindow';
export const OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID =
	'workbench.action.omniWindow.openSelectedInNewWindow';
export const FOCUS_WORKSPACE_COMMAND_ID =
	'workbench.action.omniWindow.focusWorkspace';
export const RELOAD_WORKSPACE_COMMAND_ID =
	'workbench.action.omniWindow.reloadWorkspace';
export const CLOSE_WORKSPACE_COMMAND_ID =
	'workbench.action.omniWindow.closeWorkspace';
export const TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID =
	'workbench.action.omniWindow.toggleProjectsSidebar';
export const IMPORT_EDITOR_SETUP_COMMAND_ID =
	'workbench.action.hucode.importEditorSetup';
export const OPEN_ONBOARDING_COMMAND_ID =
	'workbench.action.hucode.openOnboarding';

const HUCODE_OMNI_SHELL_ACTION_IDS = new Set([
	FOCUS_PROJECT_PANE_COMMAND_ID,
	OPEN_SELECTED_IN_OMNI_WINDOW_COMMAND_ID,
	OPEN_SELECTED_IN_NEW_WINDOW_COMMAND_ID,
	FOCUS_WORKSPACE_COMMAND_ID,
	RELOAD_WORKSPACE_COMMAND_ID,
	CLOSE_WORKSPACE_COMMAND_ID,
	UNLOAD_CURRENT_WORKTREE_COMMAND_ID,
	TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
	IMPORT_EDITOR_SETUP_COMMAND_ID,
	OPEN_ONBOARDING_COMMAND_ID,
]);

const HUCODE_OMNI_SHELL_LAYOUT_ACTION_IDS = new Set([
	'workbench.action.togglePanel',
	'workbench.action.closePanel',
	'workbench.action.toggleMaximizedPanel',
	'workbench.action.toggleAuxiliaryBar',
	'workbench.action.closeAuxiliaryBar',
	'workbench.action.toggleMaximizedAuxiliaryBar',
	'workbench.action.toggleSidebarVisibility',
	'workbench.action.closeSidebar',
	'workbench.action.focusSideBar',
	'workbench.action.toggleSidebarPosition',
]);

/**
 * Namespace of the workbench commands that act on the focused list or tree.
 */
const HUCODE_OMNI_LIST_ACTION_PREFIX = 'list.';

export const HUCODE_OMNI_PROJECTS_SELECTOR =
	'.hucode-omni-projects-view, .hucode-project-switcher-view';

export const HUCODE_OMNI_LOCAL_INPUT_SELECTOR = [
	'.quick-input-widget',
	'.monaco-inputbox',
	'input',
	'textarea',
	'select',
	'[contenteditable="true"]',
].join(', ');

export const HUCODE_OMNI_CLIPBOARD_ACTIONS: ReadonlyMap<string, string> =
	new Map([
		['copy', 'editor.action.clipboardCopyAction'],
		['cut', 'editor.action.clipboardCutAction'],
		['paste', 'editor.action.clipboardPasteAction'],
	]);

/** Returns whether a command is one of the browser clipboard actions. */
export function isHucodeOmniClipboardAction(commandId: string): boolean {
	for (const actionId of HUCODE_OMNI_CLIPBOARD_ACTIONS.values()) {
		if (actionId === commandId) {
			return true;
		}
	}
	return false;
}

export const IHucodeOmniCommandForwardingContext =
	createDecorator<IHucodeOmniCommandForwardingContext>(
		'hucodeOmniCommandForwardingContext'
	);

/**
 * Invocation context shared by the renderer's forwarding surfaces.
 * Each surface owns a distinct scope created by this service.
 */
export interface IHucodeOmniCommandForwardingContext {
	readonly _serviceBrand: undefined;
	readonly isForwardingDisabled: boolean;
	isForwardingDisabledFor(actionId: string): boolean;
	createScope(): IHucodeOmniCommandForwardingScope;
}

export interface IHucodeOmniCommandForwardingScope {
	readonly isForwardingDisabled: boolean;
	isForwardingDisabledFor(actionId: string): boolean;
	runWithForwardingDisabled<T>(
		callback: () => T
	): T;
	runWithForwardingDisabledFor<T>(
		actionId: string,
		callback: () => T
	): T;
}

export class HucodeOmniCommandForwardingContext
	implements IHucodeOmniCommandForwardingContext {

	declare readonly _serviceBrand: undefined;

	private readonly activeScopes: {
		readonly owner: symbol;
		readonly actionId?: string;
	}[] = [];

	get isForwardingDisabled(): boolean {
		return this.activeScopes.length > 0;
	}

	isForwardingDisabledFor(actionId: string): boolean {
		return this.activeScopes.some(scope =>
			scope.actionId === undefined || scope.actionId === actionId
		);
	}

	createScope(): IHucodeOmniCommandForwardingScope {
		const context = this;
		const token = Symbol('hucodeOmniCommandForwardingScope');

		return {
			get isForwardingDisabled(): boolean {
				return context.activeScopes.some(scope => scope.owner === token);
			},
			isForwardingDisabledFor(actionId: string): boolean {
				return context.activeScopes.some(scope =>
					scope.owner === token &&
					(scope.actionId === undefined || scope.actionId === actionId)
				);
			},
			runWithForwardingDisabled<T>(callback: () => T): T {
				return context.runWithForwardingDisabled(
					token,
					undefined,
					callback
				);
			},
			runWithForwardingDisabledFor<T>(
				actionId: string,
				callback: () => T
			): T {
				return context.runWithForwardingDisabled(
					token,
					actionId,
					callback
				);
			},
		};
	}

	private runWithForwardingDisabled<T>(
		owner: symbol,
		actionId: string | undefined,
		callback: () => T
	): T {
		const invocation = { owner, actionId };
		this.activeScopes.push(invocation);
		let synchronous = true;
		const removeInvocation = () => {
			const index = this.activeScopes.indexOf(invocation);
			if (index !== -1) {
				this.activeScopes.splice(index, 1);
			}
		};
		try {
			const result = callback();
			if (isThenable(result)) {
				synchronous = false;
				return Promise.resolve(result).finally(removeInvocation) as T;
			}
			return result;
		} finally {
			if (synchronous) {
				removeInvocation();
			}
		}
	}
}

/**
 * Returns whether a command is owned by the Omni Projects shell.
 */
export function isHucodeOmniShellAction(commandId: string): boolean {
	return isHucodeOmniExplicitShellAction(commandId) ||
		HUCODE_OMNI_SHELL_ACTION_PREFIXES.some(prefix =>
			commandId.startsWith(prefix)
		);
}

/**
 * Returns whether a command navigates or acts on the focused list or tree.
 * Such a command belongs to the Projects tree while that has focus, including
 * the ones the tree does not support: a hosted workbench would apply them to
 * whichever list it focused last. This only routes; the shell does not own
 * these commands, and hosted workbenches run them for their own lists.
 */
export function isHucodeOmniListAction(commandId: string): boolean {
	return commandId.startsWith(HUCODE_OMNI_LIST_ACTION_PREFIX);
}

/**
 * Returns whether a command is one of the shell's closed, argument-independent
 * controls rather than a member of a broader routed command namespace.
 */
export function isHucodeOmniExplicitShellAction(commandId: string): boolean {
	return HUCODE_OMNI_SHELL_ACTION_IDS.has(commandId);
}

/**
 * Returns whether a command would expose unsupported shell layout UI.
 */
export function isHucodeOmniShellLayoutAction(commandId: string): boolean {
	return HUCODE_OMNI_SHELL_LAYOUT_ACTION_IDS.has(commandId);
}

/**
 * Returns whether an action only applies to the active hosted workbench, so
 * that the shell must not run it itself. These are closing the workspace and
 * the profile actions, except for the ones that create a separate regular
 * window, which remain application-level actions.
 */
export function isHucodeHostedWorkbenchAction(
	commandId: string
): boolean {
	return HUCODE_HOSTED_WORKBENCH_ACTION_IDS.has(commandId) ||
		(commandId.length >
			HUCODE_HOSTED_WORKBENCH_PROFILE_ENTRY_ACTION_PREFIX.length &&
			commandId.startsWith(
				HUCODE_HOSTED_WORKBENCH_PROFILE_ENTRY_ACTION_PREFIX
			));
}

/**
 * Returns whether this native request already came from the Omni shell.
 */
export function isHucodeForwardedFromOmniShell(
	request:
		| INativeRunActionInWindowRequest
		| INativeRunKeybindingInWindowRequest
): boolean {
	return request.hucodeForwardedFromOmniShell === true;
}
