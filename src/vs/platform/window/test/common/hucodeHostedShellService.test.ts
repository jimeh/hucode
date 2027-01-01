/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../base/common/async.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { IChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { getSingletonServiceDescriptors } from '../../../instantiation/common/extensions.js';
import { InstantiationService } from '../../../instantiation/common/instantiationService.js';
import { ServiceCollection } from '../../../instantiation/common/serviceCollection.js';
import {
	createBoundHucodeHostedShellFacade,
	createHucodeHostedShellClient,
	createHucodeHostedShellServerChannel,
	hasHucodeHostedShellConnection,
	HUCODE_HOSTED_SHELL_CAPABILITIES,
	HUCODE_HOSTED_SHELL_CORE_CAPABILITIES,
	HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
	HUCODE_HOSTED_SHELL_REMOTE_MEMBERS,
	HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE,
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellAuthorityState,
	IHucodeHostedShellState,
	IHucodeHostedShellBinding,
	IHucodeHostedShellDelegate,
	IHucodeHostedShellService,
	isHucodeHostedShellServiceAvailable,
	negotiateHucodeHostedShellCapabilities,
	UnavailableHucodeHostedShellService,
} from '../../common/hucodeHostedShellService.js';
import {
	HUCODE_HOSTED_SHELL_ACTIONS,
	HucodeHostedShellAction,
} from '../../common/hucodeHostedShellActions.js';

suite('HucodeHostedShellService', () => {

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	test('exposes an exact, versioned hosted capability surface', () => {
		assert.strictEqual(HUCODE_HOSTED_SHELL_PROTOCOL_VERSION, 1);
		assert.deepStrictEqual(HUCODE_HOSTED_SHELL_CAPABILITIES, [
			'state',
			'ready',
			'appearance',
			'selfLifecycle',
			'focus',
			'shellActions',
			'navigation',
			'paste',
			'screenshot',
			'navigationSnapshot',
		]);
		assert.deepStrictEqual(HUCODE_HOSTED_SHELL_REMOTE_MEMBERS, [
			'onDidChangeState',
			'getState',
			'getNavigationSnapshot',
			'notifyReady',
			'publishAppearance',
			'publishUnsavedEdits',
			'closeSelf',
			'reopenSelfInNormalWindow',
			'reloadSelf',
			'focusSelf',
			'focusShell',
			'requestShellAction',
			'navigateToFolder',
			'triggerPasteInSelf',
			'captureSelfScreenshot',
		]);
		assert.deepStrictEqual(
			negotiateHucodeHostedShellCapabilities(
				HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				HUCODE_HOSTED_SHELL_CAPABILITIES
			),
			HUCODE_HOSTED_SHELL_CAPABILITIES
		);
		assert.strictEqual(negotiateHucodeHostedShellCapabilities(
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION + 1,
			HUCODE_HOSTED_SHELL_CAPABILITIES
		), undefined);
		assert.deepStrictEqual(negotiateHucodeHostedShellCapabilities(
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			HUCODE_HOSTED_SHELL_CORE_CAPABILITIES
		), HUCODE_HOSTED_SHELL_CORE_CAPABILITIES);
		assert.strictEqual(negotiateHucodeHostedShellCapabilities(
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			HUCODE_HOSTED_SHELL_CORE_CAPABILITIES.slice(0, -1)
		), undefined);
		assert.deepStrictEqual(negotiateHucodeHostedShellCapabilities(
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			[...HUCODE_HOSTED_SHELL_CAPABILITIES, 'futureGroup']
		), HUCODE_HOSTED_SHELL_CAPABILITIES);
	});

	test('core-only clients do not call the optional snapshot method',
		async () => {
			const calls: string[] = [];
			const channel: IChannel = {
				call: async <T>(command: string) => {
					calls.push(command);
					return undefined as T;
				},
				listen: () => Event.None,
			};
			const client = createHucodeHostedShellClient(
				channel,
				HUCODE_HOSTED_SHELL_CORE_CAPABILITIES
			);

			assert.strictEqual(await client.getNavigationSnapshot!(), undefined);
			assert.deepStrictEqual(calls, []);
		});

	test('clients forward the unsaved-edits report', async () => {
		const calls: unknown[] = [];
		const client = createHucodeHostedShellClient({
			call: async <T>(command: string, arg: unknown) => {
				calls.push([command, arg]);
				return HucodeHostedShellOperationOutcome.Accepted as T;
			},
			listen: () => Event.None,
		}, HUCODE_HOSTED_SHELL_CAPABILITIES);

		assert.deepStrictEqual({
			outcome: await client.publishUnsavedEdits!(false),
			calls,
		}, {
			outcome: HucodeHostedShellOperationOutcome.Accepted,
			calls: [['publishUnsavedEdits', [false]]],
		});
	});

	test('projects only bound self state and rejects inactive actions', async () => {
		const binding: IHucodeHostedShellBinding = {
			windowId: 7,
			instanceId: 'self',
			connectionGeneration: 3,
		};
		let state: IHucodeHostedShellAuthorityState = {
			connectionGeneration: 3,
			disposed: false,
			projectsSidebarVisible: true,
			projectSwitcherCanGoBack: true,
			projectSwitcherCanGoForward: false,
			activeInstanceId: 'other',
			ownerWindowFocused: true,
			instances: [
				{
					instanceId: 'self',
					state: 'loaded',
					visible: false,
				},
				{
					instanceId: 'other',
					state: 'active',
					visible: true,
				},
			],
			navigationSnapshot: {
				sectionOrder: ['workbenches', 'projects'],
				targets: [{
					folderUri: URI.file('/sibling').toJSON(),
					lifecycleState: 'loaded',
					lastActiveAt: 42,
					section: 'projects',
					order: 0,
				}],
			},
		};
		const actions: HucodeHostedShellAction[] = [];
		const operations: Array<{
			readonly operation: string;
			readonly binding: IHucodeHostedShellBinding;
		}> = [];
		const accept = async (
			operation: string,
			current: IHucodeHostedShellBinding
		) => {
			operations.push({ operation, binding: current });
			return true;
		};
		const delegate: IHucodeHostedShellDelegate = {
			onDidChangeState: Event.None,
			getState: async () => state,
			notifyReady: async () => undefined,
			publishAppearance: current => accept('appearance', current),
			publishUnsavedEdits: (current, unsaved) =>
				accept(`unsaved:${unsaved}`, current),
			closeSelf: current => accept('close', current),
			reopenSelfInNormalWindow: current => accept('reopen', current),
			reloadSelf: current => accept('reload', current),
			focusSelf: current => accept('focusSelf', current),
			focusShell: current => accept('focusShell', current),
			requestShellAction: async (current, action) => {
				operations.push({ operation: 'action', binding: current });
				actions.push(action);
				return true;
			},
			navigateToFolder: async () => HucodeHostedShellOperationOutcome.Accepted,
			triggerPasteInSelf: current => accept('paste', current),
			captureSelfScreenshot: async current => {
				operations.push({ operation: 'screenshot', binding: current });
				return undefined;
			},
		};
		const facade = createBoundHucodeHostedShellFacade(binding, delegate);
		assert.deepStrictEqual(
			Object.keys(facade).filter(key => key !== '_serviceBrand'),
			HUCODE_HOSTED_SHELL_REMOTE_MEMBERS
		);
		const channelDisposables = new DisposableStore();
		const channel = createHucodeHostedShellServerChannel(
			facade,
			channelDisposables
		);
		await assert.rejects(
			channel.call('test', 'constructor'),
			/Method not found: constructor/
		);
		assert.throws(
			() => channel.listen('test', 'toString'),
			/Event not found: toString/
		);
		channelDisposables.dispose();

		assert.deepStrictEqual(await facade.getState(), {
			available: true,
			projectsSidebarVisible: true,
			projectSwitcherCanGoBack: true,
			projectSwitcherCanGoForward: false,
			lifecycleState: 'loaded',
			active: false,
			visible: false,
			ownerWindowFocused: true,
		});
		assert.deepStrictEqual(await facade.getNavigationSnapshot!(),
			state.navigationSnapshot);
		assert.strictEqual(await facade.publishAppearance!({
			colorScheme: 'dark',
			workbenchBackground: '#252526',
			colors: { 'sideBar.background': '#112233' },
			modernUI: true,
			modernUIUppercaseViewHeaders: false,
		}), HucodeHostedShellOperationOutcome.Accepted);
		assert.strictEqual(await facade.publishAppearance!({
			colorScheme: 'dark',
			workbenchBackground: '#252526',
			colors: { unregistered: '#112233' } as never,
			modernUI: true,
			modernUIUppercaseViewHeaders: false,
		}), HucodeHostedShellOperationOutcome.Unsupported);
		assert.strictEqual(await facade.publishAppearance!({
			colorScheme: 'dark',
			workbenchBackground: '#252526',
			colors: { 'sideBar.background': 'url(https://invalid.example)' },
			modernUI: true,
			modernUIUppercaseViewHeaders: false,
		}), HucodeHostedShellOperationOutcome.Unsupported);
		assert.strictEqual(await facade.publishAppearance!({
			colorScheme: 'dark',
			workbenchBackground: 'url(https://invalid.example)',
			colors: {},
			modernUI: true,
			modernUIUppercaseViewHeaders: false,
		}), HucodeHostedShellOperationOutcome.Unsupported);
		assert.strictEqual(await facade.publishAppearance!({
			colorScheme: 'dark',
			workbenchBackground: '#252526',
			colors: {},
			modernUI: true,
			modernUIUppercaseViewHeaders: false,
			unexpected: true,
		} as never), HucodeHostedShellOperationOutcome.Unsupported);
		assert.deepStrictEqual([
			await facade.publishUnsavedEdits!(true),
			await facade.publishUnsavedEdits!('true' as never),
		], [
			HucodeHostedShellOperationOutcome.Accepted,
			HucodeHostedShellOperationOutcome.Unsupported,
		]);
		assert.strictEqual(JSON.stringify(
			await facade.getNavigationSnapshot!()
		).includes('instanceId'), false);

		const coreOnlyDisposables = new DisposableStore();
		const coreOnlyChannel = createHucodeHostedShellServerChannel(
			facade,
			coreOnlyDisposables,
			HUCODE_HOSTED_SHELL_CORE_CAPABILITIES
		);
		await assert.rejects(
			coreOnlyChannel.call('test', 'getNavigationSnapshot'),
			/Method not found: getNavigationSnapshot/
		);
		coreOnlyDisposables.dispose();
		for (const run of [
			() => facade.closeSelf(),
			() => facade.reopenSelfInNormalWindow(),
			() => facade.reloadSelf(),
			() => facade.focusSelf(),
		]) {
			assert.strictEqual(
				await run(),
				HucodeHostedShellOperationOutcome.Accepted
			);
		}
		assert.strictEqual(
			await facade.focusShell(),
			HucodeHostedShellOperationOutcome.Rejected
		);
		assert.strictEqual(
			await facade.triggerPasteInSelf(),
			HucodeHostedShellOperationOutcome.Rejected
		);
		assert.strictEqual(await facade.captureSelfScreenshot(), undefined);
		assert.deepStrictEqual(operations, [
			{ operation: 'appearance', binding },
			{ operation: 'unsaved:true', binding },
			{ operation: 'close', binding },
			{ operation: 'reopen', binding },
			{ operation: 'reload', binding },
			{ operation: 'focusSelf', binding },
		]);
		for (const action of HUCODE_HOSTED_SHELL_ACTIONS) {
			assert.strictEqual(
				await facade.requestShellAction(action),
				HucodeHostedShellOperationOutcome.Rejected
			);
		}
		assert.deepStrictEqual(actions, []);

		state = {
			...state,
			activeInstanceId: 'self',
			ownerWindowFocused: true,
			instances: [{
				instanceId: 'self',
				state: 'active',
				visible: true,
			}],
		};
		assert.strictEqual(
			await facade.requestShellAction(HucodeHostedShellAction.AddProject),
			HucodeHostedShellOperationOutcome.Accepted
		);
		assert.strictEqual(
			await facade.focusShell(),
			HucodeHostedShellOperationOutcome.Accepted
		);
		assert.strictEqual(
			await facade.triggerPasteInSelf(),
			HucodeHostedShellOperationOutcome.Accepted
		);
		assert.strictEqual(await facade.captureSelfScreenshot(), undefined);
		assert.deepStrictEqual(actions, [HucodeHostedShellAction.AddProject]);
		assert.deepStrictEqual(operations.slice(-4), [
			{ operation: 'action', binding },
			{ operation: 'focusShell', binding },
			{ operation: 'paste', binding },
			{ operation: 'screenshot', binding },
		]);
	});

	test('reduces caller-supplied focus options to a boolean', async () => {
		const binding: IHucodeHostedShellBinding = {
			windowId: 1,
			instanceId: 'self',
			connectionGeneration: 1,
		};
		const received: unknown[] = [];
		const facade = createBoundHucodeHostedShellFacade(binding, {
			onDidChangeState: Event.None,
			getState: async () => ({
				connectionGeneration: 1,
				disposed: false,
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				ownerWindowFocused: true,
				instances: [{
					instanceId: 'self',
					state: 'loaded',
					visible: false,
				}],
			}),
			notifyReady: async () => undefined,
			closeSelf: async () => true,
			reopenSelfInNormalWindow: async () => true,
			reloadSelf: async () => true,
			focusSelf: async (_current, options) => {
				received.push(options);
				return true;
			},
			focusShell: async () => true,
			requestShellAction: async () => true,
			navigateToFolder: async () =>
				HucodeHostedShellOperationOutcome.Accepted,
			triggerPasteInSelf: async () => true,
			captureSelfScreenshot: async () => undefined,
		});

		await facade.focusSelf();
		await facade.focusSelf({ force: true });
		await facade.focusSelf(
			{ force: 'yes', extra: 1 } as unknown as { force: boolean }
		);

		assert.deepStrictEqual(
			received,
			[{ force: false }, { force: true }, { force: false }]
		);
	});

	test('filters sibling-only state events from the bound projection', () => {
		const emitter = new Emitter<IHucodeHostedShellAuthorityState>();
		const binding: IHucodeHostedShellBinding = {
			windowId: 1,
			instanceId: 'self',
			connectionGeneration: 1,
		};
		const base: IHucodeHostedShellAuthorityState = {
			connectionGeneration: 1,
			disposed: false,
			projectsSidebarVisible: true,
			projectSwitcherCanGoBack: false,
			projectSwitcherCanGoForward: false,
			activeInstanceId: 'self',
			ownerWindowFocused: true,
			instances: [{
				instanceId: 'self',
				state: 'active',
				visible: true,
			}],
		};
		const facade = createBoundHucodeHostedShellFacade(binding, {
			onDidChangeState: emitter.event,
			getState: async () => base,
			notifyReady: async () => undefined,
			closeSelf: async () => true,
			reopenSelfInNormalWindow: async () => true,
			reloadSelf: async () => true,
			focusSelf: async () => true,
			focusShell: async () => true,
			requestShellAction: async () => true,
			navigateToFolder: async () =>
				HucodeHostedShellOperationOutcome.Accepted,
			triggerPasteInSelf: async () => true,
			captureSelfScreenshot: async () => undefined,
		});
		const events: unknown[] = [];
		const listener = facade.onDidChangeState(state => events.push(state));
		emitter.fire(base);
		events.length = 0;
		emitter.fire({
			...base,
			instances: [
				...base.instances,
				{ instanceId: 'sibling', state: 'loaded', visible: false },
			],
		});
		assert.deepStrictEqual(events, []);
		emitter.fire({ ...base, ownerWindowFocused: false });
		assert.deepStrictEqual(
			events.map(event =>
				(event as IHucodeHostedShellState).ownerWindowFocused),
			[false]
		);
		events.length = 0;
		const windowGeometry = {
			windowWidth: 1200,
			projectsWidth: 300,
			projectsVisible: true,
		};
		emitter.fire({ ...base, windowGeometry });
		emitter.fire({ ...base, windowGeometry: { ...windowGeometry } });
		assert.deepStrictEqual(
			events.map(event =>
				(event as IHucodeHostedShellState).windowGeometry),
			[windowGeometry]
		);
		events.length = 0;
		emitter.fire({
			...base,
			activeInstanceId: undefined,
			instances: [],
		});
		assert.deepStrictEqual(events, [{
			available: false,
			projectsSidebarVisible: false,
			projectSwitcherCanGoBack: false,
			projectSwitcherCanGoForward: false,
			active: false,
			visible: false,
		}]);
		listener.dispose();
		emitter.dispose();
	});

	test('drops a navigation snapshot when its binding changes during the read',
		async () => {
			const binding: IHucodeHostedShellBinding = {
				windowId: 1,
				instanceId: 'self',
				connectionGeneration: 1,
			};
			let connectionGeneration = 1;
			const snapshotStarted = new DeferredPromise<void>();
			const releaseSnapshot = new DeferredPromise<void>();
			const authority = (): IHucodeHostedShellAuthorityState => ({
				connectionGeneration,
				disposed: false,
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				activeInstanceId: 'self',
				ownerWindowFocused: true,
				instances: [{
					instanceId: 'self',
					state: 'active',
					visible: true,
				}],
			});
			const facade = createBoundHucodeHostedShellFacade(binding, {
				onDidChangeState: Event.None,
				getState: async () => authority(),
				getNavigationSnapshot: async () => {
					snapshotStarted.complete();
					await releaseSnapshot.p;
					return { targets: [], sectionOrder: ['projects', 'workbenches'] };
				},
				notifyReady: async () => undefined,
				closeSelf: async () => true,
				reopenSelfInNormalWindow: async () => true,
				reloadSelf: async () => true,
				focusSelf: async () => true,
				focusShell: async () => true,
				requestShellAction: async () => true,
				navigateToFolder: async () =>
					HucodeHostedShellOperationOutcome.Accepted,
				triggerPasteInSelf: async () => true,
				captureSelfScreenshot: async () => undefined,
			});

			const snapshot = facade.getNavigationSnapshot!();
			await snapshotStarted.p;
			connectionGeneration = 2;
			releaseSnapshot.complete();

			assert.strictEqual(await snapshot, undefined);
		}
	);

	test('navigation continuation fails after the caller becomes hidden',
		async () => {
			const binding: IHucodeHostedShellBinding = {
				windowId: 1,
				instanceId: 'self',
				connectionGeneration: 1,
			};
			let active = true;
			const authority = (): IHucodeHostedShellAuthorityState => ({
				connectionGeneration: 1,
				disposed: false,
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				activeInstanceId: active ? 'self' : 'sibling',
				ownerWindowFocused: true,
				instances: [{
					instanceId: 'self',
					state: active ? 'active' : 'loaded',
					visible: active,
				}],
			});
			const facade = createBoundHucodeHostedShellFacade(binding, {
				onDidChangeState: Event.None,
				getState: async () => authority(),
				notifyReady: async () => undefined,
				closeSelf: async () => true,
				reopenSelfInNormalWindow: async () => true,
				reloadSelf: async () => true,
				focusSelf: async () => true,
				focusShell: async () => true,
				requestShellAction: async () => true,
				async navigateToFolder(_binding, _request, authorization) {
					active = false;
					return await authorization.isCurrentAndActiveVisible()
						? HucodeHostedShellOperationOutcome.Accepted
						: HucodeHostedShellOperationOutcome.Superseded;
				},
				triggerPasteInSelf: async () => true,
				captureSelfScreenshot: async () => undefined,
			});

			assert.strictEqual(await facade.navigateToFolder({
				folderUri: URI.file('/target').toJSON(),
			}), HucodeHostedShellOperationOutcome.Superseded);
		});

	test('rejects stale connections and malformed navigation', async () => {
		const binding: IHucodeHostedShellBinding = {
			windowId: 7,
			instanceId: 'self',
			connectionGeneration: 2,
		};
		let delegateCalls = 0;
		const accept = async () => {
			delegateCalls++;
			return true;
		};
		const delegate: IHucodeHostedShellDelegate = {
			onDidChangeState: Event.None,
			getState: async () => ({
				connectionGeneration: 3,
				disposed: false,
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				activeInstanceId: 'self',
				ownerWindowFocused: true,
				instances: [{
					instanceId: 'self',
					state: 'active',
					visible: true,
				}],
			}),
			notifyReady: async () => { delegateCalls++; },
			publishAppearance: accept,
			publishUnsavedEdits: accept,
			closeSelf: accept,
			reopenSelfInNormalWindow: accept,
			reloadSelf: accept,
			focusSelf: accept,
			focusShell: accept,
			requestShellAction: accept,
			navigateToFolder: async () => {
				delegateCalls++;
				return HucodeHostedShellOperationOutcome.Accepted;
			},
			triggerPasteInSelf: accept,
			captureSelfScreenshot: async () => {
				delegateCalls++;
				return undefined;
			},
		};
		const facade = createBoundHucodeHostedShellFacade(binding, delegate);
		const assertFacadeStale = async (staleFacade: typeof facade) => {
			assert.strictEqual(
				(await staleFacade.notifyReady()).outcome,
				HucodeHostedShellOperationOutcome.Stale
			);
			assert.strictEqual(
				await staleFacade.navigateToFolder({ folderUri: URI.file('/folder').toJSON() }),
				HucodeHostedShellOperationOutcome.Stale
			);
			for (const run of [
				() => staleFacade.publishAppearance!({
					colorScheme: 'light',
					workbenchBackground: '#f3f3f3',
					colors: {},
					modernUI: false,
					modernUIUppercaseViewHeaders: false,
				}),
				() => staleFacade.publishUnsavedEdits!(true),
				() => staleFacade.closeSelf(),
				() => staleFacade.reopenSelfInNormalWindow(),
				() => staleFacade.reloadSelf(),
				() => staleFacade.focusSelf(),
				() => staleFacade.focusShell(),
				() => staleFacade.requestShellAction(HucodeHostedShellAction.AddProject),
				() => staleFacade.triggerPasteInSelf(),
			]) {
				assert.strictEqual(
					await run(),
					HucodeHostedShellOperationOutcome.Stale
				);
			}
			assert.strictEqual(await staleFacade.captureSelfScreenshot(), undefined);
		};

		await assertFacadeStale(facade);
		const disposedFacade = createBoundHucodeHostedShellFacade(
			{ ...binding, connectionGeneration: 3 },
			{
				...delegate,
				getState: async () => ({
					...(await delegate.getState(binding)),
					connectionGeneration: 3,
					disposed: true,
				}),
			}
		);
		await assertFacadeStale(disposedFacade);
		assert.strictEqual(delegateCalls, 0);

		const currentFacade = createBoundHucodeHostedShellFacade(
			{ ...binding, connectionGeneration: 3 },
			delegate
		);
		assert.strictEqual(
			await currentFacade.navigateToFolder({
				folderUri: URI.parse('https://example.test').toJSON(),
			}),
			HucodeHostedShellOperationOutcome.Unsupported
		);
	});

	test('registers a no-connection default before any implementation', () => {
		const registrations = getSingletonServiceDescriptors().filter(
			([id]) => id === IHucodeHostedShellService
		);

		// The workbench applies registrations in order, so a later hosted
		// implementation replaces the default only while the default stays first.
		assert.strictEqual(
			registrations[0]?.[1].ctor,
			UnavailableHucodeHostedShellService
		);
		assert.strictEqual(registrations.filter(([, descriptor]) =>
			descriptor.ctor === UnavailableHucodeHostedShellService).length, 1);
	});

	test('default registration resolves and grants no shell capability',
		async () => {
			const registration = getSingletonServiceDescriptors().find(
				([id]) => id === IHucodeHostedShellService
			);
			assert.ok(registration, 'IHucodeHostedShellService is not registered');
			const instantiationService = disposables.add(new InstantiationService(
				new ServiceCollection(registration),
				true
			));
			const shell = instantiationService.invokeFunction(accessor =>
				accessor.get(IHucodeHostedShellService));

			assert.strictEqual(hasHucodeHostedShellConnection(shell), false);
			assert.strictEqual(isHucodeHostedShellServiceAvailable(shell), false);
			assert.deepStrictEqual(
				await shell.getState(),
				HUCODE_UNAVAILABLE_HOSTED_SHELL_STATE
			);
			assert.deepStrictEqual(await shell.notifyReady(), {
				outcome: HucodeHostedShellOperationOutcome.Unavailable,
			});
			assert.deepStrictEqual(await Promise.all([
				shell.publishAppearance?.({
					colorScheme: 'dark',
					workbenchBackground: '#000000',
					colors: {},
					modernUI: false,
					modernUIUppercaseViewHeaders: false,
				}),
				shell.publishUnsavedEdits?.(true),
				shell.closeSelf(),
				shell.reopenSelfInNormalWindow(),
				shell.reloadSelf(),
				shell.focusSelf(),
				shell.focusShell(),
				shell.requestShellAction(HucodeHostedShellAction.AddProject),
				shell.navigateToFolder({
					folderUri: URI.file('/workspace').toJSON(),
				}),
				shell.triggerPasteInSelf(),
			]), new Array(10).fill(HucodeHostedShellOperationOutcome.Unavailable));
			assert.strictEqual(await shell.getNavigationSnapshot?.(), undefined);
			assert.strictEqual(await shell.captureSelfScreenshot(), undefined);
		});
});
