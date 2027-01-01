/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Locator, Page } from '@playwright/test';
import {
	type HostedWorkbenchCommandSurface,
	waitForOmniProjectsSidebarVisibility,
} from './omni-hosted-command-smoke.ts';

/** Rounding of view bounds and borders, in pixels. */
const centerTolerance = 2;
const pollIntervalMs = 50;

/** Window-wide surfaces that the smokes expect in the middle of the window. */
const centeredSurfaces = Object.freeze({
	titleBar: '.part.titlebar .titlebar-center',
	quickInput: '.quick-input-widget',
	dialog: '.monaco-dialog-modal-block > .dialog-shadow',
});

interface IWindowCenterOptions {
	readonly shellPage: Page;
	/** Page that receives keys: the hosted one on desktop, the shell on web. */
	readonly keyboardPage: Page;
	readonly surface: HostedWorkbenchCommandSurface;
	readonly timeoutMs: number;
}

/** One painted frame in which a surface was off the middle of the window. */
interface IOffCenterFrame {
	readonly frame: number;
	readonly left: number;
	readonly center: number;
}

interface IWindowCenterRecording {
	frames: number;
	/** Left edges that the visible workbench had. */
	readonly lefts: number[];
	readonly offCenter: IOffCenterFrame[];
	/** What the newest frame shows. */
	latest?: { readonly worktreePath: string; readonly left: number };
}

/** What a recorded frame has to show. */
interface IExpectedWebFrame {
	readonly besideProjects?: boolean;
	readonly worktreePath?: string;
	/** Number of recorded frames that it has to come after. */
	readonly after?: number;
}

/**
 * Checks that the title bar, Quick Input, and a dialog of a hosted workbench
 * are in the middle of the whole Omni window, and that they stay there when
 * the Projects sidebar hides and shows again. Ends as it started.
 */
export async function assertHostedSurfacesKeepWindowCenter(
	options: IWindowCenterOptions
): Promise<void> {
	const { shellPage, keyboardPage, surface, timeoutMs } = options;
	// A workbench reads its place when it is laid out, so reset in between.
	await toggleProjectsSidebarKeepingFocus(shellPage, false, timeoutMs);
	await resetShellGridScroll(shellPage);
	await toggleProjectsSidebarKeepingFocus(shellPage, true, timeoutMs);
	await keyboardPage.keyboard.press('Control+Shift+P');
	const quickInput = surface.locator(centeredSurfaces.quickInput).last();
	await quickInput.waitFor({ state: 'visible', timeout: timeoutMs });
	await assertCenteredThroughSidebarToggle(options, {
		'title bar': surface.locator(centeredSurfaces.titleBar),
		'Quick Input': quickInput,
	});

	await quickInput.locator('input').first().fill('>Help: About', {
		timeout: timeoutMs,
	});
	await quickInput.locator('.quick-input-list .monaco-list-row.focused')
		.filter({ hasText: 'About' }).first()
		.waitFor({ state: 'visible', timeout: timeoutMs });
	await keyboardPage.keyboard.press('Enter');
	const dialog = surface.locator(centeredSurfaces.dialog);
	await dialog.waitFor({ state: 'visible', timeout: timeoutMs });
	await assertCenteredThroughSidebarToggle(options, { dialog });
	await keyboardPage.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden', timeout: timeoutMs });
}

/**
 * Records every frame that serve-web paints while `action` runs, and fails if
 * the selected surface was ever off the middle of the window. The shell reads
 * its iframe and its own size in the same frame, so there is no delay to allow
 * for, unlike between the processes of the desktop.
 *
 * A slow page may paint nothing between two changes. So `action` has to await
 * `waitForFrame` for every state that the recording must include.
 */
export async function assertNoOffCenterWebFrame(
	page: Page,
	surface: keyof typeof centeredSurfaces,
	expectedLefts: 'changes' | 'stays',
	timeoutMs: number,
	action: (
		waitForFrame: (expected: IExpectedWebFrame) => Promise<void>
	) => Promise<void>
): Promise<void> {
	await page.evaluate(({ selector, tolerance }) => {
		interface ITestElement {
			getBoundingClientRect(): { left: number; width: number };
		}
		interface ITestFrame extends ITestElement {
			/** The path of the worktree. */
			readonly title: string;
			readonly contentDocument: {
				querySelector(selector: string): ITestElement | null;
			} | null;
		}
		const shell = globalThis as unknown as {
			readonly document: {
				readonly documentElement: ITestElement;
				querySelectorAll(selector: string): Iterable<ITestFrame>;
			};
			readonly innerWidth: number;
			readonly ResizeObserver: new (callback: () => void) => {
				observe(element: ITestElement): void;
				disconnect(): void;
			};
			requestAnimationFrame(callback: () => void): void;
			hucodeWindowCenterRecording?: IWindowCenterRecording;
		};
		const recording: IWindowCenterRecording =
			{ frames: 0, lefts: [], offCenter: [] };
		shell.hucodeWindowCenterRecording = recording;
		const sample = () => {
			for (const frame of shell.document.querySelectorAll('iframe')) {
				const bounds = frame.getBoundingClientRect();
				const element = bounds.width > 0
					? frame.contentDocument?.querySelector(selector)
					: undefined;
				const item = element?.getBoundingClientRect();
				if (!item || item.width <= 0) {
					continue;
				}
				recording.frames++;
				recording.latest = { worktreePath: frame.title, left: bounds.left };
				if (!recording.lefts.includes(bounds.left)) {
					recording.lefts.push(bounds.left);
				}
				const center = bounds.left + item.left + item.width / 2;
				if (Math.abs(center - shell.innerWidth / 2) > tolerance) {
					recording.offCenter.push(
						{ frame: recording.frames, left: bounds.left, center }
					);
				}
			}
		};
		// A new observer always reports in the frame it was created in. That is
		// after every animation callback and older observer, which can all still
		// move the surface, and right before the paint.
		const record = () => {
			if (shell.hucodeWindowCenterRecording !== recording) {
				return;
			}
			shell.requestAnimationFrame(record);
			const observer = new shell.ResizeObserver(() => {
				observer.disconnect();
				sample();
			});
			observer.observe(shell.document.documentElement);
		};
		shell.requestAnimationFrame(record);
	}, { selector: centeredSurfaces[surface], tolerance: centerTolerance });

	const waitForFrame = (expected: IExpectedWebFrame) =>
		waitForRecordedWebFrame(page, expected, timeoutMs);
	await waitForFrame({});
	await action(waitForFrame);
	// One more frame, in case the surface moves late.
	await waitForFrame({
		after: (await readWindowCenterRecording(page))?.frames,
	});
	const recording = await page.evaluate(() => {
		const shell = globalThis as unknown as {
			hucodeWindowCenterRecording?: IWindowCenterRecording;
		};
		const recording = shell.hucodeWindowCenterRecording;
		delete shell.hucodeWindowCenterRecording;
		return recording;
	});

	const leftsAsExpected = expectedLefts === 'changes'
		? (recording?.lefts.length ?? 0) > 1
		: recording?.lefts.length === 1;
	if (!recording?.frames || !leftsAsExpected || recording.offCenter.length) {
		throw new Error(
			`Expected the ${surface} in the middle of the window in every ` +
			`frame, observed ${JSON.stringify(recording)}`
		);
	}
}

/** Waits until the newest recorded frame is as expected. */
async function waitForRecordedWebFrame(
	page: Page,
	expected: IExpectedWebFrame,
	timeoutMs: number
): Promise<void> {
	try {
		await page.waitForFunction(({ expected, tolerance }) => {
			const recording = (globalThis as unknown as {
				readonly hucodeWindowCenterRecording?: IWindowCenterRecording;
			}).hucodeWindowCenterRecording;
			const latest = recording?.latest;
			return latest !== undefined &&
				recording!.frames > (expected.after ?? 0) &&
				(expected.besideProjects === undefined ||
					expected.besideProjects === latest.left > tolerance) &&
				(expected.worktreePath === undefined ||
					expected.worktreePath === latest.worktreePath);
		}, { expected, tolerance: centerTolerance }, { timeout: timeoutMs });
	} catch (error) {
		const recording = await readWindowCenterRecording(page)
			.catch(() => undefined);
		throw new Error(
			`Failed to record a frame with ${JSON.stringify(expected)}; ` +
			`last observed ${JSON.stringify(recording)}`,
			{ cause: error }
		);
	}
}

function readWindowCenterRecording(
	page: Page
): Promise<IWindowCenterRecording | undefined> {
	return page.evaluate(() => (globalThis as unknown as {
		readonly hucodeWindowCenterRecording?: IWindowCenterRecording;
	}).hucodeWindowCenterRecording);
}

/** Hides or shows Projects without moving the keyboard focus. */
export async function toggleProjectsSidebarKeepingFocus(
	shellPage: Page,
	visible: boolean,
	timeoutMs: number
): Promise<void> {
	await shellPage.locator('[aria-label*="Toggle Projects Sidebar"]').first()
		.dispatchEvent('click', undefined, { timeout: timeoutMs });
	await waitForOmniProjectsSidebarVisibility(shellPage, visible, timeoutMs);
}

/**
 * Undoes a scroll that only Playwright causes. Its clicks scroll the target
 * into view, which also scrolls the clipped grids of the shell by the part of
 * a sash that sticks out of them, and the iframe of a workbench with it.
 */
async function resetShellGridScroll(shellPage: Page): Promise<void> {
	await shellPage.evaluate(() => {
		const { document } = globalThis as unknown as {
			readonly document: {
				querySelectorAll(selector: string): Iterable<{
					scrollLeft: number;
					scrollTop: number;
				}>;
			};
		};
		for (const grid of document.querySelectorAll('.split-view-container')) {
			grid.scrollLeft = 0;
			grid.scrollTop = 0;
		}
	});
}

async function assertCenteredThroughSidebarToggle(
	options: IWindowCenterOptions,
	items: Readonly<Record<string, Locator>>
): Promise<void> {
	await waitForWindowCenter(options, items, 'beside Projects');
	await toggleProjectsSidebarKeepingFocus(
		options.shellPage, false, options.timeoutMs);
	await waitForWindowCenter(options, items, 'without Projects');
	await toggleProjectsSidebarKeepingFocus(
		options.shellPage, true, options.timeoutMs);
	await waitForWindowCenter(options, items, 'beside Projects again');
}

/** Waits until the view settled with every item in the middle of the window. */
async function waitForWindowCenter(
	{ shellPage, keyboardPage, surface, timeoutMs }: IWindowCenterOptions,
	items: Readonly<Record<string, Locator>>,
	description: string
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastObserved: unknown;
	do {
		const readWidth = (target: HostedWorkbenchCommandSurface) =>
			target.evaluate(() => (
				globalThis as unknown as { readonly innerWidth: number }
			).innerWidth);
		const windowWidth = await readWidth(shellPage);
		const sidebarVisible = await shellPage
			.locator('[id="workbench.parts.sidebar"]').isVisible();
		const pageLeft = windowWidth - await readWidth(surface);
		// Boxes are relative to the page of the surface. On the web that is the
		// shell page, so they include the left edge of the iframe already.
		const offset = keyboardPage === shellPage ? 0 : pageLeft;
		const centers: Record<string, number | undefined> = {};
		for (const [name, item] of Object.entries(items)) {
			const box = await item.boundingBox({ timeout: timeoutMs });
			centers[name] = box ? offset + box.x + box.width / 2 : undefined;
		}
		const settled = sidebarVisible === (pageLeft > centerTolerance);
		if (settled && Object.values(centers).every(center =>
			center !== undefined &&
			Math.abs(center - windowWidth / 2) <= centerTolerance)) {
			return;
		}
		lastObserved = { windowWidth, pageLeft, sidebarVisible, centers };
		await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
	} while (Date.now() < deadline);
	throw new Error(
		`Timed out waiting for surfaces in the middle of the window ` +
		`${description}; last observed ${JSON.stringify(lastObserved)}`
	);
}
