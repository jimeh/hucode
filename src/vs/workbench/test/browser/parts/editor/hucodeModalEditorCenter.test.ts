/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { installHucodeWindowCenter, refreshHucodeWindowCenter } from '../../../../../base/browser/hucodeWindowCenter.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IDimension } from '../../../../../base/browser/dom.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IEditorGroupsService } from '../../../../services/editor/common/editorGroupsService.js';
import { IWorkbenchLayoutService } from '../../../../services/layout/browser/layoutService.js';
import { createEditorParts, registerTestEditor, TestFileEditorInput, TestLayoutService, workbenchInstantiationService } from '../../workbenchTestServices.js';

suite('HucodeModalEditorCenter', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const TEST_EDITOR_ID = 'hucodeModalEditorCenterTest';
	const TEST_INPUT_ID = 'hucodeModalEditorCenterTestInput';

	class ResizableLayoutService extends TestLayoutService {
		private readonly _onDidLayoutMainContainer = disposables.add(new Emitter<IDimension>());
		override onDidLayoutMainContainer = this._onDidLayoutMainContainer.event;
		override mainContainerDimension: IDimension = { width: 1600, height: 1000 };
		constructor(override mainContainer: HTMLElement) { super(); }
		resize(width: number): void {
			this.mainContainerDimension = { width, height: 1000 };
			refreshHucodeWindowCenter();
			this._onDidLayoutMainContainer.fire(this.mainContainerDimension);
		}
	}

	async function create(hosted: boolean) {
		disposables.add(registerTestEditor(TEST_EDITOR_ID, [new SyncDescriptor(TestFileEditorInput)], TEST_INPUT_ID));
		const container = mainWindow.document.createElement('div');
		mainWindow.document.body.appendChild(container);
		disposables.add(toDisposable(() => container.remove()));
		let inset = 300;
		if (hosted) {
			disposables.add(installHucodeWindowCenter({ container, readLeftInset: () => inset }));
		}
		const instantiationService = workbenchInstantiationService(undefined, disposables);
		const layoutService = new ResizableLayoutService(container);
		instantiationService.stub(IWorkbenchLayoutService, layoutService);
		const parts = await createEditorParts(instantiationService, disposables.add(new DisposableStore()));
		instantiationService.stub(IEditorGroupsService, parts);
		const part = await parts.createModalEditorPart();
		await part.activeGroup.openEditor(disposables.add(new TestFileEditorInput(URI.file('/test'), TEST_INPUT_ID)), { pinned: true });

		const box = container.querySelector<HTMLElement>('.modal-editor-resizable')!;
		const header = container.querySelector<HTMLElement>('.modal-editor-header')!;
		const fire = (target: EventTarget, type: string, clientX: number, clientY: number, buttons = 1) =>
			target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX, clientY, pointerId: 1 }));
		return {
			part,
			left: () => parseFloat(box.style.left),
			width: () => parseFloat(box.style.width),
			resize: (width: number, newInset: number) => {
				inset = newInset;
				layoutService.resize(width);
			},
			drag: (deltaX: number, deltaY: number) => {
				fire(header, 'pointerdown', 500, 500);
				fire(header, 'pointermove', 500 + deltaX, 500 + deltaY);
				fire(header, 'pointerup', 500 + deltaX, 500 + deltaY, 0);
			},
		};
	}

	test('opens in the middle of the window and follows the sidebar', async () => {
		const modal = await create(true);
		const offCenter = (width: number, inset: number) =>
			modal.left() + modal.width() / 2 - (width - inset) / 2;
		const states = [offCenter(1600, 300)];
		modal.resize(1900, 0);
		states.push(offCenter(1900, 0));
		modal.resize(1600, 300);
		states.push(offCenter(1600, 300));
		// Maximized, it fills the workbench.
		modal.part.toggleMaximized();
		states.push(offCenter(1600, 0));
		await modal.part.close();
		assert.deepStrictEqual(states, [0, 0, 0, 0]);
	});

	test('snaps to the middle of the window and keeps other places', async () => {
		const modal = await create(true);
		const centered = modal.left();
		modal.drag(150, 0);
		const middleOfWorkbench = { moved: modal.left() - centered, position: modal.part.position?.left };
		modal.resize(1900, 0);
		const afterHide = modal.left() - centered;
		modal.resize(1600, 300);
		modal.drag(-147, 2);
		const snapped = { moved: modal.left() - centered, position: modal.part.position };
		await modal.part.close();
		assert.deepStrictEqual({ middleOfWorkbench, afterHide, snapped }, {
			middleOfWorkbench: { moved: 150, position: centered + 150 },
			afterHide: 150,
			snapped: { moved: 0, position: undefined },
		});
	});

	test('other windows keep the center of VS Code', async () => {
		const modal = await create(false);
		const middle = modal.left() + modal.width() / 2;
		await modal.part.close();
		assert.strictEqual(middle, 800);
	});
});
