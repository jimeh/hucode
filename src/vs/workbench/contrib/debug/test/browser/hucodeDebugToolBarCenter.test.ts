/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { installHucodeWindowCenter, refreshHucodeWindowCenter } from '../../../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { runWithFakedTimers } from '../../../../../base/test/common/timeTravelScheduler.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { timeout } from '../../../../../base/common/async.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { TestLayoutService, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { DebugToolBar } from '../../browser/debugToolBar.js';
import { IDebugModel, IDebugService, IDebugSession, State } from '../../common/debug.js';

const X_POSITION_KEY = 'debug.actionswidgetposition';
const INSET = 120;

suite('HucodeDebugToolBarCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	async function create(hosted: boolean, storedX?: number) {
		const container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		disposables.add(toDisposable(() => container.remove()));
		let inset = INSET;
		if (hosted) {
			disposables.add(installHucodeWindowCenter({ container, readLeftInset: () => inset }));
		}
		const instantiationService = workbenchInstantiationService(undefined, disposables);
		instantiationService.stub(IWorkbenchLayoutService, new class extends TestLayoutService {
			override mainContainer: HTMLElement = container;
			override activeContainer: HTMLElement = container;
			override getContainer(): HTMLElement { return container; }
		}());
		instantiationService.stub(IConfigurationService, new TestConfigurationService({
			debug: { toolBarLocation: 'floating' },
			workbench: { editor: { showTabs: 'multiple' } },
		}));
		const onDidChangeState = disposables.add(new Emitter<State>());
		instantiationService.stub(IDebugService, upcastPartial<IDebugService>({
			state: State.Running,
			onDidChangeState: onDidChangeState.event,
			onDidNewSession: Event.None,
			onDidEndSession: Event.None,
			getModel: () => upcastPartial<IDebugModel>({ getSessions: () => [upcastPartial<IDebugSession>({ suppressDebugToolbar: false })] }),
		}));
		const storageService = instantiationService.get(IStorageService);
		if (storedX !== undefined) {
			storageService.store(X_POSITION_KEY, storedX, StorageScope.PROFILE, StorageTarget.MACHINE);
		}
		disposables.add(instantiationService.createInstance(DebugToolBar));
		onDidChangeState.fire(State.Running);
		await timeout(50);

		const toolbar = container.querySelector<HTMLElement>('.debug-toolbar')!;
		toolbar.style.position = 'absolute';
		toolbar.style.left = '0';
		toolbar.style.top = '0';
		toolbar.style.width = '100px';
		toolbar.style.boxSizing = 'border-box';
		const dragArea = toolbar.querySelector<HTMLElement>('.drag-area')!;
		const fire = (target: EventTarget, type: string, clientX: number, detail = 1) =>
			target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY: 0, button: 0, detail }));
		return {
			/** How far the middle of the toolbar is from the middle of the page. */
			offset: () => {
				const rect = toolbar.getBoundingClientRect();
				return Math.round(rect.left + rect.width / 2 - mainWindow.innerWidth / 2);
			},
			stored: () => storageService.get(X_POSITION_KEY, StorageScope.PROFILE),
			setInset: (value: number) => {
				inset = value;
				refreshHucodeWindowCenter();
			},
			drag: (...deltas: number[]) => {
				fire(dragArea, 'mousedown', 300);
				for (const delta of deltas) {
					fire(mainWindow, 'mousemove', 300 + delta);
				}
				fire(mainWindow, 'mouseup', 300 + (deltas.at(-1) ?? 0));
			},
			doubleClick: () => fire(dragArea, 'mouseup', 300, 2),
		};
	}

	test('the default place is the middle of the window', () => runWithFakedTimers({}, async () => {
		const toolbar = await create(true);
		const beside = toolbar.offset();
		toolbar.setInset(0);
		const hidden = toolbar.offset();
		assert.deepStrictEqual({ beside, hidden, stored: toolbar.stored() },
			{ beside: -INSET / 2, hidden: 0, stored: undefined });
	}));

	test('a dragged toolbar stays where it was dropped, also in the middle of the page', () => runWithFakedTimers({}, async () => {
		const toolbar = await create(true);
		// It must not jump when the drag starts.
		toolbar.drag(1);
		const started = toolbar.offset();
		toolbar.drag(INSET / 2 - 1);
		const middleOfPage = toolbar.offset();
		toolbar.setInset(0);
		const hidden = toolbar.offset();
		toolbar.setInset(INSET);
		toolbar.doubleClick();
		assert.deepStrictEqual(
			{ started, middleOfPage, hidden, centeredAgain: toolbar.offset(), stored: toolbar.stored() },
			{ started: 1 - INSET / 2, middleOfPage: 0, hidden: 0, centeredAgain: -INSET / 2, stored: '0.5' }
		);
	}));

	test('a stored custom place does not move', () => runWithFakedTimers({}, async () => {
		const toolbar = await create(true, 0.4);
		const beside = toolbar.offset();
		toolbar.setInset(0);
		assert.strictEqual(toolbar.offset(), beside);
	}));

	test('other windows keep the place of VS Code', () => runWithFakedTimers({}, async () => {
		const toolbar = await create(false);
		const atStart = toolbar.offset();
		toolbar.drag(40);
		toolbar.drag(-40);
		assert.deepStrictEqual({ atStart, offset: toolbar.offset(), stored: toolbar.stored() },
			{ atStart: 0, offset: 0, stored: '0.5' });
	}));
});
