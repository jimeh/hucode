/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { getZoomFactor, setZoomFactor } from
	'../../../base/browser/browser.js';
import { $ } from '../../../base/browser/dom.js';
import { mainWindow } from '../../../base/browser/window.js';
import { toDisposable } from '../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { TestConfigurationService } from
	'../../../platform/configuration/test/common/testConfigurationService.js';
import { ContextKeyService } from
	'../../../platform/contextkey/browser/contextKeyService.js';
import { INativeHostService } from '../../../platform/native/common/native.js';
import { foreground } from
	'../../../platform/theme/common/colors/baseColors.js';
import { IThemeService } from
	'../../../platform/theme/common/themeService.js';
import { TestColorTheme, TestThemeService } from
	'../../../platform/theme/test/common/testThemeService.js';
import { workbenchInstantiationService } from
	'../../../workbench/test/browser/workbenchTestServices.js';
import { TestNativeHostService } from
	'../../../workbench/test/electron-browser/workbenchTestServices.js';
import { LandingVisibleContext } from
	'../../browser/omniProjectsSidebarActions.js';
import { hucodeOmniTitleBackground, hucodeOmniTitleForeground } from
	'../../common/theme.js';
import { MainNativeTitlebarPart } from
	'../../electron-browser/parts/titlebarPart.js';

suite('Omni native title bar', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createTitlebar(window: object = {}) {
		const initialZoom = getZoomFactor(mainWindow);
		store.add(toDisposable(() => setZoomFactor(initialZoom, mainWindow)));
		const configuration = new TestConfigurationService({
			window: {
				titleBarStyle: 'custom',
				// Without the menu, which would need real menu actions.
				menuBarVisibility: 'hidden',
				...window,
			},
		});
		store.add(configuration.onDidChangeConfigurationEmitter);
		const contextKeys = store.add(new ContextKeyService(configuration));
		const theme = new TestThemeService();
		const instantiationService = workbenchInstantiationService({
			configurationService: () => configuration,
			contextKeyService: () => contextKeys,
		}, store);
		instantiationService.stub(IThemeService, theme);

		const sent: unknown[] = [];
		instantiationService.stub(
			INativeHostService,
			new class extends TestNativeHostService {
				override async updateWindowControls(
					{ backgroundColor, foregroundColor, height }:
						Parameters<INativeHostService['updateWindowControls']>[0]
				): Promise<void> {
					sent.push([backgroundColor, foregroundColor, height]);
				}
			}()
		);

		const setTheme = (
			background: string,
			titleForeground: string | undefined,
			textForeground = '#888888'
		) => theme.setTheme(new TestColorTheme({
			[hucodeOmniTitleBackground]: background,
			[hucodeOmniTitleForeground]: titleForeground,
			[foreground]: textForeground,
		}));
		const landing = LandingVisibleContext.bindTo(contextKeys);
		setTheme('#111111', '#eeeeee');
		const part = store.add(
			instantiationService.createInstance(MainNativeTitlebarPart)
		);
		const layout = () => part.layout(800, part.minimumHeight);
		part.create($('.part.titlebar'));
		layout();

		return {
			setTheme,
			setZoom: (zoom: number) => {
				setZoomFactor(zoom, mainWindow);
				layout();
			},
			setLanding: (visible: boolean) => landing.set(visible),
			/** What main received since the last call. */
			takeSent: () => sent.splice(0),
		};
	}

	const dark = ['rgb(17, 17, 17)', 'rgb(238, 238, 238)'];
	const light = ['rgb(250, 250, 250)', 'rgb(34, 34, 34)'];

	(isMacintosh ? test.skip : test)('matches the window controls to the title bar while the landing view shows', () => {
		const { setTheme, setZoom, setLanding, takeSent } = createTitlebar();

		const steps: [string, () => void][] = [
			['first launch, before the landing view', () => { }],
			['landing view appears', () => setLanding(true)],
			['theme changes on it', () => setTheme('#fafafa', '#222222')],
			['theme without a title color', () =>
				setTheme('#111111', undefined, '#eeeeee')],
			['theme with a title color', () => setTheme('#fafafa', '#222222')],
			['zoom changes on it', () => setZoom(1.5)],
			['zoom shrinks the page, not the title bar', () => setZoom(0.8)],
			['nothing changes', () => setZoom(0.8)],
			['workbench opens', () => setLanding(false)],
			['theme and zoom change behind it', () => {
				setTheme('#111111', '#eeeeee');
				setZoom(2);
			}],
			['it unloads or crashes', () => setLanding(true)],
			['another one opens', () => setLanding(false)],
			['it unloads without any change', () => setLanding(true)],
		];
		const sent = steps.map(([step, run]) => {
			run();
			return [step, takeSent()];
		});

		assert.deepStrictEqual(sent, [
			['first launch, before the landing view', []],
			['landing view appears', [[...dark, 35]]],
			['theme changes on it', [[...light, 35]]],
			['theme without a title color', [[...dark, 35]]],
			['theme with a title color', [[...light, 35]]],
			['zoom changes on it', [[...light, 53]]],
			['zoom shrinks the page, not the title bar', [[...light, 35]]],
			['nothing changes', []],
			['workbench opens', []],
			['theme and zoom change behind it', []],
			['it unloads or crashes', [[...dark, 70]]],
			['another one opens', []],
			['it unloads without any change', [[...dark, 70]]],
		]);
	});

	test('leaves window controls alone that the system does not draw over it', () => {
		const styles = [
			{ titleBarStyle: 'native' },
			...(isMacintosh
				? [{ titleBarStyle: 'custom' }]
				: [{ controlsStyle: 'custom' }, { controlsStyle: 'hidden' }]),
		];

		assert.deepStrictEqual(styles.map(style => {
			const { setLanding, setTheme, takeSent } = createTitlebar(style);
			setLanding(true);
			setTheme('#fafafa', '#222222');
			return takeSent();
		}), styles.map(() => []));
	});
});
