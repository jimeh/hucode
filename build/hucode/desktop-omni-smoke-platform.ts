/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Locator, Page } from '@playwright/test';
import { execFile, type ChildProcess } from 'child_process';
import { once } from 'events';

const pollIntervalMs = 100;
// Launched through `scripts/hucode.sh`, the group includes the wrapper that
// restores the product overlay, so SIGKILL must leave it time to finish.
const processGroupGraceMs = 10_000;
const processGroupKillWaitMs = 1_000;
const windowsStopWaitMs = 10_000;
const helperProcessTimeoutMs = 30_000;
// A menu ignores the release of a mouse button for its first 100ms, so that
// the click that opened it does not also choose an item.
const menuReleaseDelayMs = 200;

type ProcessRunner = (
	file: string,
	args: readonly string[]
) => Promise<string>;

/** What the desktop Omni smoke has to do differently on each system. */
export interface IDesktopOmniSmokePlatform {
	/** File name of the application inside a packaged app directory. */
	readonly executableName: string;
	/** Whether the application has to lead a process group of its own. */
	readonly detached: boolean;
	/** Names the way to quit in messages. */
	readonly quitAction: string;
	/** Quits the application from a hosted workbench as a user would. */
	requestQuit(page: Page, timeoutMs: number): Promise<void>;
	/** Stops the application and every process it started. */
	stop(child: ChildProcess): Promise<void>;
	/** Lists the application's processes for diagnostics. */
	describeProcesses(executablePath: string): Promise<string>;
	/**
	 * Saves what the screen shows of the application's window, including the
	 * window buttons, which a screenshot of a renderer does not have.
	 */
	captureWindow?(child: ChildProcess, filePath: string): Promise<void>;
}

const linuxPlatform: IDesktopOmniSmokePlatform = {
	executableName: 'hucode',
	detached: true,
	quitAction: 'Ctrl+Q',
	requestQuit: page => page.keyboard.press('Control+Q'),
	stop: child => terminateProcessGroup(child),
	describeProcesses: executablePath =>
		describeDesktopOmniProcesses(executablePath),
};

const windowsPlatform: IDesktopOmniSmokePlatform = {
	executableName: 'Hucode.exe',
	detached: false,
	quitAction: 'File > Exit',
	// Ctrl+Q has no binding on Windows.
	requestQuit: (page, timeoutMs) =>
		chooseApplicationMenuEntry(page, [/^File/, /^Exit/], timeoutMs),
	stop: stopWindowsProcessTree,
	describeProcesses: () => runProcess('tasklist', [
		'/v', '/fi', 'IMAGENAME eq Hucode.exe',
	]),
	captureWindow: captureWindowsWindow,
};

/** Returns the platform part of the smoke, or throws where it cannot run. */
export function getDesktopOmniSmokePlatform(
	platform: NodeJS.Platform
): IDesktopOmniSmokePlatform {
	switch (platform) {
		case 'linux': return linuxPlatform;
		case 'win32': return windowsPlatform;
		default: throw new Error(
			'The packaged Omni lifecycle smoke test requires Linux or Windows, ' +
				`not ${platform}`
		);
	}
}

/**
 * Opens the application menu of a page that shows it as one button, and clicks
 * through its entries. Ending at a submenu leaves the menu open there.
 */
export async function chooseApplicationMenuEntry(
	page: Page,
	labels: readonly RegExp[],
	timeoutMs: number
): Promise<void> {
	await page.locator('.menubar .menubar-menu-button').first()
		.click({ timeout: timeoutMs });
	for (const label of labels) {
		await getApplicationMenuEntry(page, label)
			.click({ delay: menuReleaseDelayMs, timeout: timeoutMs });
	}
}

/** Finds an entry of the open application menu. */
export function getApplicationMenuEntry(page: Page, label: RegExp): Locator {
	return page.locator('.monaco-menu .action-item')
		.filter({ hasText: label }).first();
}

/**
 * Lists the packaged application's OS processes with their scheduler states,
 * so a renderer stuck in a signal handler shows up as alive after a crash.
 */
export async function describeDesktopOmniProcesses(
	executablePath: string,
	run: ProcessRunner = runProcess
): Promise<string> {
	const listing = await run('ps', ['-eo', 'pid,ppid,stat,etimes,args']);
	const lines = listing
		.split('\n')
		.filter(line => line.includes(executablePath))
		.map(line => line.trim().replace(/--[a-z-]*=[^ ]{200,}/g, match =>
			`${match.slice(0, 200)}…`
		));
	return lines.length > 0
		? `Application processes:\n${lines.join('\n')}`
		: 'Application processes:\n<none>';
}

/**
 * Runs a helper program and returns its output. It is ended when it takes too
 * long, because the smoke's own deadline cannot interrupt it. An error is one
 * line with the program's own reason, without its arguments.
 */
export function runProcess(
	file: string,
	args: readonly string[],
	env?: NodeJS.ProcessEnv,
	timeoutMs = helperProcessTimeoutMs
): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(file, [...args], {
			env,
			maxBuffer: 16 * 1024 * 1024,
			timeout: timeoutMs,
		}, (error, stdout, stderr) => {
			if (error) {
				const outcome = error.killed
					? `was stopped after ${timeoutMs}ms`
					: `failed with ${error.code}`;
				reject(new Error(
					`${file} ${outcome}: ${stderr}`.replace(/\s+/g, ' ').trim()
				));
				return;
			}
			resolve(stdout);
		});
	});
}

/**
 * Stops a detached launch's process group, escalating to SIGKILL when any
 * member, not only the group leader, is still running after the grace period.
 */
export async function terminateProcessGroup(
	child: ChildProcess,
	graceMs = processGroupGraceMs
): Promise<void> {
	if (!child.pid || !signalProcessGroup(child.pid, 'SIGTERM')) {
		return;
	}
	if (await waitForProcessGroupExit(child.pid, graceMs)) {
		return;
	}
	signalProcessGroup(child.pid, 'SIGKILL');
	await waitForProcessGroupExit(child.pid, processGroupKillWaitMs);
}

/**
 * Signals a process group, or only probes it with signal 0. Returns whether
 * the group still has members.
 */
function signalProcessGroup(
	groupId: number,
	signal: NodeJS.Signals | 0
): boolean {
	try {
		return process.kill(-groupId, signal);
	} catch (error) {
		// EPERM means members remain that this user may not signal, such as
		// Chromium's setuid sandbox helper.
		return (error as NodeJS.ErrnoException).code !== 'ESRCH';
	}
}

async function waitForProcessGroupExit(
	groupId: number,
	timeoutMs: number
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (signalProcessGroup(groupId, 0)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return false;
		}
		await delay(Math.min(pollIntervalMs, remaining));
	}
	return true;
}

/**
 * Ends the application with its helper processes, which Windows does not stop
 * along with their parent, and waits until the application is gone. As on
 * Linux, an application that survives is not an error here, so that it cannot
 * hide why the smoke stopped it. Removing its profile then fails.
 */
async function stopWindowsProcessTree(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	const exit = once(child, 'exit', {
		signal: AbortSignal.timeout(windowsStopWaitMs),
	}).then(() => true, () => false);
	// It also fails for a process that ended meanwhile.
	const killError = await runProcess(
		'taskkill',
		['/pid', String(child.pid), '/t', '/f'],
		undefined,
		windowsStopWaitMs
	).then(() => undefined, error => error);
	if (!await exit) {
		console.warn('The application did not stop:', killError);
		// Its handles would keep the smoke from ending.
		child.stdout?.destroy();
		child.stderr?.destroy();
		child.unref();
	}
}

// Measures the frame that the window manager draws. `GetWindowRect` includes
// invisible resize borders, which would show what is behind the window.
const captureWindowScript = `
$ErrorActionPreference = 'Stop'
# PowerShell would write progress and errors as XML.
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_); exit 1 }
Add-Type -AssemblyName System.Drawing
Add-Type -Namespace Hucode -Name Dwm -MemberDefinition @'
public struct Rect { public int Left, Top, Right, Bottom; }
[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(
	IntPtr window, int attribute, out Rect value, int size);
'@
$window = (Get-Process -Id $env:HUCODE_SMOKE_PID).MainWindowHandle
$rect = New-Object Hucode.Dwm+Rect
$result = [Hucode.Dwm]::DwmGetWindowAttribute($window, 9, [ref]$rect, 16)
if ($result -ne 0) { throw "No window frame: $result" }
$image = New-Object System.Drawing.Bitmap (
	$rect.Right - $rect.Left), ($rect.Bottom - $rect.Top)
$graphics = [System.Drawing.Graphics]::FromImage($image)
$graphics.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $image.Size)
$image.Save($env:HUCODE_SMOKE_SCREENSHOT)
`;

async function captureWindowsWindow(
	child: ChildProcess,
	filePath: string
): Promise<void> {
	await runProcess('powershell.exe', [
		'-NoProfile', '-NonInteractive', '-EncodedCommand',
		Buffer.from(captureWindowScript, 'utf16le').toString('base64'),
	], {
		...process.env,
		HUCODE_SMOKE_PID: String(child.pid),
		HUCODE_SMOKE_SCREENSHOT: filePath,
	});
}

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, milliseconds));
}
