/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Page } from '@playwright/test';

const pollIntervalMs = 50;

interface IMenuBarObservation {
	readonly projectsButtons: boolean;
	/** Labels of the menus that the title bar shows. */
	readonly shown: readonly string[];
	/** Those of them that something covers or cuts off. */
	readonly unreachable: readonly string[];
	/** Menus that are neither shown nor behind a shown "..." button. */
	readonly missing: readonly string[];
}

/**
 * Waits until the mouse can reach every menu in the title bar of a hosted
 * workbench, directly or through the "..." button, beside the Projects buttons
 * that the title bar shows while the Projects sidebar is hidden.
 */
export async function waitForReachableHostedMenus(
	hostedPage: Page,
	projectsSidebarVisible: boolean,
	timeoutMs: number
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastObserved: IMenuBarObservation;
	do {
		lastObserved = await readMenuBar(hostedPage);
		if (
			lastObserved.projectsButtons !== projectsSidebarVisible &&
			lastObserved.shown.length > 0 &&
			lastObserved.unreachable.length === 0 &&
			lastObserved.missing.length === 0
		) {
			return;
		}
		await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
	} while (Date.now() < deadline);
	throw new Error(
		'Timed out waiting for reachable menus with the Projects sidebar ' +
		`${projectsSidebarVisible ? 'visible' : 'hidden'}; ` +
		`last observed ${JSON.stringify(lastObserved)}`
	);
}

function readMenuBar(page: Page): Promise<IMenuBarObservation> {
	return page.evaluate(() => {
		interface ITestElement {
			readonly style: { readonly visibility: string };
			readonly offsetWidth: number;
			getAttribute(name: string): string | null;
			getBoundingClientRect(): {
				left: number; right: number; top: number; width: number; height: number;
			};
			querySelector(selector: string): ITestElement | null;
			contains(other: ITestElement | null): boolean;
		}
		const { document } = globalThis as unknown as {
			readonly document: {
				querySelector(selector: string): ITestElement | null;
				querySelectorAll(selector: string): Iterable<ITestElement>;
				elementFromPoint(x: number, y: number): ITestElement | null;
			};
		};
		const buttons = [...document.querySelectorAll(
			'.part.titlebar .menubar > .menubar-menu-button'
		)];
		const isShown = (button: ITestElement) =>
			button.style.visibility !== 'hidden';
		const isOverflowMenu = (button: ITestElement) =>
			button.querySelector('.toolbar-toggle-more') !== null;
		const isReachable = (button: ITestElement) => {
			const { left, width, top, height } = button.getBoundingClientRect();
			return width > 0 && [0.1, 0.5, 0.9].every(part => button.contains(
				document.elementFromPoint(left + width * part, top + height / 2)
			));
		};
		const labels = (items: ITestElement[]) =>
			items.map(item => item.getAttribute('aria-label') ?? '');
		const shown = buttons.filter(isShown);
		return {
			projectsButtons: (document.querySelector(
				'.hucode-titlebar-left-action-toolbar-container'
			)?.offsetWidth ?? 0) > 0,
			shown: labels(shown),
			unreachable: labels(shown.filter(button => !isReachable(button))),
			missing: shown.some(isOverflowMenu) ? [] : labels(buttons.filter(
				button => !isShown(button) && !isOverflowMenu(button)
			)),
		};
	});
}
