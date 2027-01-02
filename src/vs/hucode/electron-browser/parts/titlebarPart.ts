/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getZoomFactor } from '../../../base/browser/browser.js';
import { getWindow, getWindowId } from '../../../base/browser/dom.js';
import { onUnexpectedError } from '../../../base/common/errors.js';
import { equals } from '../../../base/common/objects.js';
import { isMacintosh } from '../../../base/common/platform.js';
import { IConfigurationService } from
	'../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from
	'../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from
	'../../../platform/contextview/browser/contextView.js';
import { IInstantiationService } from
	'../../../platform/instantiation/common/instantiation.js';
import { INativeHostService } from '../../../platform/native/common/native.js';
import { IStorageService } from
	'../../../platform/storage/common/storage.js';
import { IThemeService } from
	'../../../platform/theme/common/themeService.js';
import { useWindowControlsOverlay } from
	'../../../platform/window/common/window.js';
import { IHostService } from
	'../../../workbench/services/host/browser/host.js';
import { IWorkbenchLayoutService } from
	'../../../workbench/services/layout/browser/layoutService.js';
import { MainTitlebarPart, TitleService } from
	'../../browser/parts/titlebarPart.js';

type WindowControlsOptions =
	Parameters<INativeHostService['updateWindowControls']>[0];

/**
 * Main Omni titlebar part on the desktop.
 *
 * Reports its colors and height for the native window controls of Windows and
 * Linux. The main process decides whether they show this title bar or that of a
 * hosted workbench.
 */
export class MainNativeTitlebarPart extends MainTitlebarPart {

	// The styles this depends on only change with a restart. On macOS the
	// height would move the traffic lights.
	private readonly usesWindowControlsOverlay: boolean;
	private controlsHeight: number | undefined;
	private lastSent: WindowControlsOptions | undefined;

	constructor(
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IHostService hostService: IHostService,
		@INativeHostService
		private readonly nativeHostService: INativeHostService,
	) {
		super(
			contextMenuService,
			configurationService,
			instantiationService,
			themeService,
			storageService,
			layoutService,
			contextKeyService,
			hostService
		);

		this.usesWindowControlsOverlay = !isMacintosh
			&& useWindowControlsOverlay(configurationService);
	}

	override updateStyles(): void {
		super.updateStyles();
		this.updateWindowControls();
	}

	override layout(width: number, height: number): void {
		super.layout(width, height);
		this.controlsHeight = Math.round(
			height * getZoomFactor(getWindow(this.element))
		);
		this.updateWindowControls();
	}

	private updateWindowControls(): void {
		if (!this.element || !this.usesWindowControlsOverlay) {
			return;
		}

		const options: WindowControlsOptions = {
			targetWindowId: getWindowId(getWindow(this.element)),
			backgroundColor: this.element.style.backgroundColor,
			foregroundColor: this.element.style.color,
			height: this.controlsHeight,
		};
		if (!equals(options, this.lastSent)) {
			this.lastSent = options;
			this.nativeHostService.updateWindowControls(options)
				.catch(onUnexpectedError);
		}
	}
}

/** Omni title service on the desktop. */
export class NativeTitleService extends TitleService {

	protected override createMainTitlebarPart(): MainNativeTitlebarPart {
		return this.instantiationService.createInstance(MainNativeTitlebarPart);
	}
}
