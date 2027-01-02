/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, raceTimeout, timeout } from '../../../base/common/async.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { getServerProductSegment } from '../../../base/common/network.js';
import { basename } from '../../../base/common/path.js';
import { URI } from '../../../base/common/uri.js';
import {
	DisposableStore,
	IDisposable,
	toDisposable,
} from '../../../base/common/lifecycle.js';
import { Client as MessagePortClient } from
	'../../../base/parts/ipc/browser/ipc.mp.js';
import {
	IChannel,
	ProxyChannel,
} from '../../../base/parts/ipc/common/ipc.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import {
	FileOperationError,
	FileOperationResult,
} from '../../../platform/files/common/files.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { INotificationService } from
	'../../../platform/notification/common/notification.js';
import {
	IProjectManagerService,
	ProjectCatalogSnapshot,
	ProjectRecord,
} from '../../../platform/projectManager/common/projectManager.js';
import { InMemoryStorageService } from
	'../../../platform/storage/common/storage.js';
import { IHostService } from
	'../../../workbench/services/host/browser/host.js';
import { BrowserLifecycleService } from
	'../../../workbench/services/lifecycle/browser/lifecycleService.js';
import { HucodeHostedOmniWebUnloadCoordinator } from
	'../../browser/hostedOmniWebUnload.js';
import {
	HUCODE_OMNI_WEB_WORKBENCH_CHANNEL,
	HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
	HucodeOmniWebChildMessageType,
	IHucodeOmniWebWorkbenchClient,
} from '../../../platform/window/common/hucodeOmniWebMessages.js';
import product from '../../../platform/product/common/product.js';
import {
	FOCUS_PROJECT_PANE_COMMAND_ID,
	TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
} from '../../../platform/window/common/hucodeOmniCommandRouting.js';
import {
	ADD_PROJECT_COMMAND_ID,
	COLLAPSE_ALL_PROJECTS_COMMAND_ID,
	GO_BACK_WORKTREE_COMMAND_ID,
	GO_FORWARD_WORKTREE_COMMAND_ID,
	HUCODE_HOSTED_SHELL_ACTIONS,
	HucodeHostedShellAction,
	REFRESH_PROJECTS_COMMAND_ID,
} from '../../../platform/window/common/hucodeHostedShellActions.js';
import {
	createHucodeHostedShellClient,
	HUCODE_HOSTED_SHELL_CAPABILITIES,
	HUCODE_HOSTED_SHELL_CHANNEL,
	HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
	HucodeHostedShellOperationOutcome,
	IHucodeHostedShellService,
} from '../../../platform/window/common/hucodeHostedShellService.js';
import { INativeOpenFileRequest } from
	'../../../platform/window/common/window.js';
import {
	IHucodeHostedWorkspaceState,
	isHucodeWorkspaceUnavailableError,
} from '../../common/omniWindow.js';
import {
	ConfirmHostedOperation,
	createWebHucodeShellFolderAccess,
	FindFoldersWithBackups,
	getWebHucodeShellFolderResource,
	HostedObjection,
	HostedOperation,
	IWebHucodeShellBrowserAdapter,
	IWebHucodeShellFolderAccess,
	IWebHucodeShellPersistedState,
	IWebHucodeShellPersistenceAdapter,
	SessionStorageWebHucodeShellPersistence,
	ShowHostedOperationProgress,
	IWebHucodeHostedNavigationProjectManager,
	WebHucodeShellController,
} from '../../browser/webShellService.js';
import { WebShellControllerServiceAdapter } from
	'../../browser/webShellControllerServiceAdapter.js';
import { openSelectionInStandaloneWindow } from
	'../../browser/omniSelectionOpen.js';
import { ProjectSwitcherBackups } from
	'../../browser/projectSwitcher/projectSwitcherBackups.js';
import { hasUnsavedWorktreeEdits } from
	'../../browser/projectSwitcher/removeWorktree.js';
import { IWebFolderBackups } from '../../browser/webWorkbenchBackups.js';
import {
	IHostedWorkspaceContractState,
	IHostedWorkspaceLifecycleContractAdapter,
	registerHostedWorkspaceLifecycleContract,
} from '../common/hostedWorkspaceLifecycleContract.js';
suite('WebHucodeShellService', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	let bootstrapDocumentSequence = 0;
	const buildIdentity = getServerProductSegment(product);

	test('session persistence survives reload without sharing later tab writes', () => {
		const firstStorage = new MemorySessionStorage();
		const firstPage = new SessionStorageWebHucodeShellPersistence(
			firstStorage
		);
		const firstState: IWebHucodeShellPersistedState = {
			retainedWorkbenches: [],
			workbenchOverlays: [],
			residentWorkspaces: [{
				projectId: 'one',
				worktreePath: '/srv/one',
			}],
			activeWorktreePath: '/srv/one',
			hostedPaths: ['/srv/Two'],
		};
		firstPage.save(firstState);
		assert.deepStrictEqual(
			new SessionStorageWebHucodeShellPersistence(firstStorage).load(),
			firstState
		);

		const duplicatedStorage = firstStorage.copy();
		const duplicatePage = new SessionStorageWebHucodeShellPersistence(
			duplicatedStorage
		);
		duplicatePage.save({
			retainedWorkbenches: [],
			residentWorkspaces: [{
				projectId: 'two',
				worktreePath: '/srv/two',
			}],
			activeWorktreePath: '/srv/two',
		});

		assert.strictEqual(firstPage.load()?.activeWorktreePath, '/srv/one');
		assert.strictEqual(duplicatePage.load()?.activeWorktreePath, '/srv/two');
	});

	test('session persistence tolerates blocked storage access', () => {
		const persistence = new SessionStorageWebHucodeShellPersistence(
			undefined,
			() => { throw new Error('blocked'); }
		);

		assert.doesNotThrow(() => persistence.save({
			retainedWorkbenches: [],
			residentWorkspaces: [],
		}));
		assert.strictEqual(persistence.load(), undefined);
	});

	test('marks the workbench catalog unavailable while startup retries',
		async () => {
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					getProjects: async () => [],
					getCatalog: async () => { throw new Error('offline'); },
					importWorkbenches: async () => {
						throw new Error('offline');
					},
					setLastActiveWorktree: async () => { },
				}
			);

			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(state.workbenchCatalogHydrated, false);
		});

	test('keeps unavailable legacy migration read-only and preserves its persistence',
		async () => {
			const legacyState: IWebHucodeShellPersistedState = {
				retainedWorkbenches: [{
					id: 'legacy',
					folderUri: URI.file('/tmp/legacy-retry').toJSON(),
					desiredState: 'loaded',
					order: 0,
					lastActiveAt: 17,
				}],
				residentWorkspaces: [],
				activeWorktreePath: '/tmp/legacy-retry',
			};
			const persistence = new FakePersistence(structuredClone(legacyState));
			const catalogs = new Emitter<ProjectCatalogSnapshot>();
			disposables.add(catalogs);
			let importCalls = 0;
			const emptyCatalog: ProjectCatalogSnapshot = {
				epoch: 'race',
				revision: 1,
				projects: [],
				workbenches: [],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => [],
				getCatalog: async () => emptyCatalog,
				importWorkbenches: async () => {
					importCalls++;
					if (importCalls === 1) {
						catalogs.fire(emptyCatalog);
					}
					throw new Error('import unavailable');
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none',
				undefined,
				undefined,
				undefined,
				manager
			);

			const state = await service.getWindowState(browser.windowId);
			await waitFor(() => importCalls === 2, 'expected catalog retry');

			assert.strictEqual(state.workbenchCatalogHydrated, false);
			assert.deepStrictEqual(state.retainedWorkbenches, []);
			await service.unloadRetainedWorkbench(browser.windowId, 'legacy');
			await service.dismissRetainedWorkbench(browser.windowId, 'legacy');
			await assert.rejects(service.retainAndOpenWorkbench(
				browser.windowId, URI.file('/tmp/new-workbench').toJSON()
			), /catalog reconnects/);
			await assert.rejects(service.openWorkspace(
				browser.windowId, '/tmp/legacy-retry'
			), /catalog reconnects/);
			assert.strictEqual(persistence.saveCalls, 0);
			assert.deepStrictEqual(persistence.state, legacyState);
		}
	);

	test('ordinary folder opens persist globally and do not resurrect dismissed live rows',
		async () => {
			const folder = URI.file('/tmp/ordinary-folder');
			const persistence = new SessionStorageWebHucodeShellPersistence(
				new MemorySessionStorage()
			);
			const catalogs = disposables.add(new Emitter<ProjectCatalogSnapshot>());
			let catalog: ProjectCatalogSnapshot = {
				epoch: 'ordinary-open', revision: 0, projects: [], workbenches: [],
			};
			let ensureCalls = 0;
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => catalog.projects,
				getCatalog: async () => catalog,
				importWorkbenches: async () => ({ catalog, outcomes: [] }),
				ensureWorkbench: async uri => {
					assert.strictEqual(uri.toString(), folder.toString());
					ensureCalls++;
					const workbench = { id: 'global-open', folderUri: folder, order: 0 };
					catalog = { ...catalog, revision: 1, workbenches: [workbench] };
					return { kind: 'workbench', created: true, workbench };
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(), persistence, 'active',
				undefined, undefined, undefined, manager
			);
			const opened = await service.openWorkspace(browser.windowId, folder.fsPath);
			assert.strictEqual(ensureCalls, 1);
			assert.strictEqual(opened.retainedWorkbenches?.[0].id, 'global-open');
			assert.strictEqual(persistence.load()?.workbenchOverlays?.[0].workbenchId, 'global-open');

			const reloaded = createService(
				new FakeBrowserAdapter(), persistence, 'active',
				undefined, undefined, undefined, manager
			);
			const restored = await reloaded.service.getWindowState(reloaded.browser.windowId);
			assert.strictEqual(restored.retainedWorkbenches?.[0].id, 'global-open');
			assert.strictEqual(restored.instances[0].worktreePath, folder.fsPath);
			assert.strictEqual(ensureCalls, 1);

			catalog = { ...catalog, revision: 2, workbenches: [] };
			catalogs.fire(catalog);
			const refocused = await service.openAndFocusWorkspace(browser.windowId, folder.fsPath);
			assert.strictEqual(ensureCalls, 1);
			assert.strictEqual(refocused.retainedWorkbenches?.[0].sessionOnly, true);
		}
	);

	test('ordinary folder opens use canonical project admission and reject write failures',
		async () => {
			const canonicalPath = '/tmp/canonical-project';
			const project = navigationProjectRecord('canonical-project', canonicalPath);
			let admitted = false;
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => admitted ? [project] : [],
				getCatalog: async () => ({
					epoch: 'project-open', revision: admitted ? 1 : 0,
					projects: admitted ? [project] : [], workbenches: [],
				}),
				importWorkbenches: async () => ({
					catalog: await manager.getCatalog!(), outcomes: [],
				}),
				ensureWorkbench: async uri => {
					if (uri.fsPath === '/tmp/write-failure') {
						throw new Error('catalog write failed');
					}
					admitted = true;
					return { kind: 'projectWorktree', projectId: project.id, worktree: project.worktrees[0] };
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(), undefined, 'active',
				undefined, undefined, undefined, manager
			);
			await assert.rejects(
				service.openWorkspace(browser.windowId, '/tmp/write-failure'),
				/catalog write failed/
			);
			assert.deepStrictEqual((await service.getWindowState(browser.windowId)).instances, []);
			const opened = await service.openAndFocusWorkspace(browser.windowId, '/tmp/project-alias');
			assert.strictEqual(opened.instances[0].worktreePath, canonicalPath);
			assert.strictEqual(opened.instances[0].projectId, project.id);
			assert.deepStrictEqual(opened.retainedWorkbenches, []);
		}
	);

	test('catalog recovery preserves current activation and does not reopen closed residents',
		async () => {
			const legacyPath = '/tmp/recovered-legacy';
			const residentPath = '/tmp/recovered-resident';
			const replacementPath = '/tmp/current-project';
			const persistence = new FakePersistence({
				activeWorktreePath: residentPath,
				retainedWorkbenches: [{
					id: 'legacy',
					folderUri: URI.file(legacyPath).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [{
					projectId: 'resident-project',
					worktreePath: residentPath,
				}],
			});
			const catalogs = new Emitter<ProjectCatalogSnapshot>();
			disposables.add(catalogs);
			let recover = false;
			const recoveredCatalog: ProjectCatalogSnapshot = {
				epoch: 'recovery',
				revision: 1,
				projects: [
					navigationProjectRecord('resident-project', residentPath),
					navigationProjectRecord('current-project', replacementPath),
				],
				workbenches: [{
					id: 'global-legacy',
					folderUri: URI.file(legacyPath),
					order: 0,
				}],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => [],
				getCatalog: async () => recoveredCatalog,
				importWorkbenches: async entries => {
					if (!recover) {
						throw new Error('startup unavailable');
					}
					return {
						catalog: recoveredCatalog,
						outcomes: entries.map(entry => ({
							legacyId: entry.legacyId,
							kind: 'workbench' as const,
							workbenchId: 'global-legacy',
						})),
					};
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser, surface } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'all',
				{ exists: async () => true },
				undefined,
				undefined,
				manager
			);
			const initial = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(
				initial.instances.map(instance => instance.worktreePath),
				[residentPath]
			);
			await service.openWorkspace(browser.windowId, replacementPath, 'current-project');
			await service.closeWorkspace(browser.windowId, initial.instances[0].instanceId);

			recover = true;
			catalogs.fire(recoveredCatalog);
			await waitFor(
				() => persistence.state?.retainedWorkbenches[0]?.id ===
					'global-legacy' && surface.querySelectorAll('iframe').length === 2,
				'expected migration recovery'
			);
			const recovered = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(
				recovered.instances.map(instance => instance.worktreePath).toSorted(),
				[legacyPath, replacementPath].toSorted()
			);
			assert.strictEqual(recovered.instances.find(instance =>
				instance.instanceId === recovered.activeInstanceId)?.worktreePath,
				replacementPath);
		}
	);

	test('applies the newest catalog event after migration recovery settles',
		async () => {
			const legacyPath = '/tmp/recovery-race-legacy';
			const intermediatePath = '/tmp/recovery-race-intermediate';
			const concurrentPath = '/tmp/recovery-race-concurrent';
			const persistence = new FakePersistence({
				retainedWorkbenches: [{
					id: 'legacy',
					folderUri: URI.file(legacyPath).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [],
			});
			const catalogs = new Emitter<ProjectCatalogSnapshot>();
			disposables.add(catalogs);
			const recoveryImport = new DeferredPromise<{
				catalog: ProjectCatalogSnapshot;
				outcomes: readonly [{
					legacyId: string;
					kind: 'workbench';
					workbenchId: string;
				}];
			}>();
			const restoreAvailability = new DeferredPromise<boolean>();
			let importCalls = 0;
			let restoreChecks = 0;
			const recoveredCatalog: ProjectCatalogSnapshot = {
				epoch: 'recovery-race',
				revision: 1,
				projects: [],
				workbenches: [{
					id: 'global-legacy',
					folderUri: URI.file(legacyPath),
					order: 0,
				}],
			};
			const intermediateCatalog: ProjectCatalogSnapshot = {
				...recoveredCatalog,
				revision: 2,
				workbenches: [...recoveredCatalog.workbenches, {
					id: 'global-intermediate',
					folderUri: URI.file(intermediatePath),
					order: 1,
				}],
			};
			const concurrentCatalog: ProjectCatalogSnapshot = {
				...recoveredCatalog,
				revision: 3,
				workbenches: [...recoveredCatalog.workbenches, {
					id: 'global-concurrent',
					folderUri: URI.file(concurrentPath),
					order: 1,
				}],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => [],
				getCatalog: async () => recoveredCatalog,
				importWorkbenches: async () => {
					importCalls++;
					if (importCalls === 1) {
						throw new Error('startup unavailable');
					}
					return recoveryImport.p;
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'all',
				{
					exists: async () => {
						restoreChecks++;
						return restoreAvailability.p;
					},
				},
				undefined,
				undefined,
				manager
			);

			await service.getWindowState(browser.windowId);
			catalogs.fire(recoveredCatalog);
			await waitFor(() => importCalls === 2, 'expected catalog recovery');
			recoveryImport.complete({
				catalog: recoveredCatalog,
				outcomes: [{
					legacyId: 'legacy',
					kind: 'workbench',
					workbenchId: 'global-legacy',
				}],
			});
			await waitFor(
				() => restoreChecks === 1,
				'expected workspace restoration to begin'
			);
			catalogs.fire(intermediateCatalog);
			catalogs.fire(concurrentCatalog);
			restoreAvailability.complete(true);

			await waitFor(async () => {
				const state = await service.getWindowState(browser.windowId);
				return state.retainedWorkbenches?.some(
					workbench => workbench.id === 'global-concurrent'
				) ?? false;
			}, 'expected concurrent catalog after recovery');
			assert.deepStrictEqual(
				(await service.getWindowState(browser.windowId))
					.retainedWorkbenches?.map(workbench => workbench.id),
				['global-legacy', 'global-concurrent']
			);
		}
	);

	test('stats server folders through the remote file-system resource',
		async () => {
			const resources: URI[] = [];
			const access = createWebHucodeShellFolderAccess(
				'server-authority',
				async resource => {
					resources.push(resource);
					return { isDirectory: true };
				}
			);

			assert.strictEqual(await access.exists('/srv/project'), true);
			assert.deepStrictEqual({
				scheme: resources[0].scheme,
				authority: resources[0].authority,
				path: resources[0].path,
			}, {
				scheme: 'vscode-remote',
				authority: 'server-authority',
				path: '/srv/project',
			});
			assert.strictEqual(
				getWebHucodeShellFolderResource('/tmp/local', undefined).scheme,
				'file'
			);
			const windowsPath = 'C:\\Users\\test\\project';
			const windowsResource = getWebHucodeShellFolderResource(
				windowsPath,
				'server-authority'
			);
			assert.deepStrictEqual({
				scheme: windowsResource.scheme,
				authority: windowsResource.authority,
				path: windowsResource.path,
			}, {
				scheme: 'vscode-remote',
				authority: 'server-authority',
				path: '/C:/Users/test/project',
			});
			assert.strictEqual(await createWebHucodeShellFolderAccess(
				'server-authority',
				async () => ({ isDirectory: false })
			).exists('/srv/file'), false);
			assert.strictEqual(await createWebHucodeShellFolderAccess(
				'server-authority',
				async () => {
					throw new FileOperationError(
						'missing',
						FileOperationResult.FILE_NOT_FOUND
					);
				}
			).exists('/srv/missing'), false);
			await assert.rejects(
				createWebHucodeShellFolderAccess(
					'server-authority',
					async () => { throw new Error('provider unavailable'); }
				).exists('/srv/transient'),
				/provider unavailable/
			);
		}
	);

	function foundBackups(...folderPaths: string[]): IWebFolderBackups {
		return { found: new Set(folderPaths), unreadable: new Map() };
	}

	function createService(
		browser: FakeBrowserAdapter = new FakeBrowserAdapter(),
		persistence?: IWebHucodeShellPersistenceAdapter,
		restorePolicy: 'active' | 'all' | 'none' = 'active',
		folderAccess?: IWebHucodeShellFolderAccess,
		logService: RecordingLogService = new RecordingLogService(),
		commandService: {
			executeCommand<T = unknown>(
				commandId: string,
				...args: unknown[]
			): Promise<T>;
		} = { async executeCommand<T>() { return undefined as T; } },
		navigationProjectManager?: IWebHucodeHostedNavigationProjectManager,
		serverPathCaseSensitive = true,
		confirmOperation?: ConfirmHostedOperation,
		showOperationProgress?: ShowHostedOperationProgress,
		findFoldersWithBackups?: FindFoldersWithBackups
	): {
		readonly service: WebHucodeShellController;
		readonly surface: HTMLElement;
		readonly browser: FakeBrowserAdapter;
		readonly logService: RecordingLogService;
	} {
		const surface = document.createElement('div');
		document.body.append(surface);
		disposables.add(toDisposable(() => surface.remove()));

		const service = disposables.add(new WebHucodeShellController(
			{
				workbenchRoute: '/workbench',
				hostedWorkbenchRoute: '/omni/workbench',
				serverPathCaseSensitive,
			},
			commandService,
			{
				onDidChangeSurface: Event.None,
				getSurface() {
					return surface;
				},
			},
			browser,
			persistence,
			restorePolicy,
			folderAccess,
			logService,
			navigationProjectManager,
			confirmOperation,
			showOperationProgress,
			findFoldersWithBackups
		));
		return { service, surface, browser, logService };
	}

	function postMessage(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string,
		data: object,
		source?: MessageEventSource | null
	): void {
		const iframe = getIframe(surface, instanceId);
		browser.emitMessage(
			{ instanceId, ...data },
			source === undefined ? iframe.contentWindow : source
		);
	}

	/**
	 * `'none'` rather than `undefined` for a workbench that announces no
	 * version: passing `undefined` would silently take the default and
	 * announce the current protocol instead.
	 */
	function markReady(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string,
		protocolVersion: number | 'none' =
			HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION
	): void {
		postMessage(browser, surface, instanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: {
				id: `test-document-${++bootstrapDocumentSequence}`,
				attempt: 1,
			},
			...(protocolVersion === 'none' ? {} : { protocolVersion }),
			buildIdentity,
			hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
		});
	}

	function markHostedCapabilityReady(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string,
		protocolVersion = HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
		capabilities: readonly string[] = HUCODE_HOSTED_SHELL_CAPABILITIES,
		connectionBootstrap?: {
			readonly id: string;
			readonly attempt: number;
		},
		readyBuildIdentity: string | 'none' = buildIdentity
	): void {
		const bootstrap = connectionBootstrap ?? {
			id: `test-document-${++bootstrapDocumentSequence}`,
			attempt: 1,
		};
		postMessage(browser, surface, instanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: bootstrap,
			...(readyBuildIdentity === 'none'
				? {}
				: { buildIdentity: readyBuildIdentity }),
			protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
			hostedShellProtocolVersion: protocolVersion,
			hostedShellCapabilities: capabilities,
		});
	}

	function markFocused(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string
	): void {
		postMessage(browser, surface, instanceId, {
			type: HucodeOmniWebChildMessageType.Focus,
			focused: true,
		});
	}

	interface IConnectedChild {
		readonly workbench: FakeHostedWorkbench;
		readonly shell: IHucodeHostedShellService;
		readonly shellChannel: IChannel;
		readonly removedLegacyShellChannel: IChannel;
	}

	function connectChild(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string
	): IConnectedChild {
		return connectCurrentChild(browser, surface, instanceId);
	}

	function connectCurrentChild(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string,
		connectionBootstrap?: {
			readonly id: string;
			readonly attempt: number;
		}
	): {
		readonly workbench: FakeHostedWorkbench;
		readonly shell: IHucodeHostedShellService;
		readonly shellChannel: IChannel;
		readonly removedLegacyShellChannel: IChannel;
	} {
		markHostedCapabilityReady(
			browser,
			surface,
			instanceId,
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			HUCODE_HOSTED_SHELL_CAPABILITIES,
			connectionBootstrap
		);
		const posted = browser.portMessages.at(-1);
		assert.ok(posted, 'expected a transferred shell port');
		assert.strictEqual(
			posted.hostedShellProtocolVersion,
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION
		);
		assert.strictEqual(posted.buildIdentity, buildIdentity);
		const client = disposables.add(new MessagePortClient(
			posted.port,
			`test-current-child-${instanceId}`
		));
		const workbench = new FakeHostedWorkbench();
		client.registerChannel(
			HUCODE_OMNI_WEB_WORKBENCH_CHANNEL,
			ProxyChannel.fromService(
				workbench,
				disposables.add(new DisposableStore())
			)
		);
		const shellChannel = client.getChannel(HUCODE_HOSTED_SHELL_CHANNEL);
		return {
			workbench,
			shell: createHucodeHostedShellClient(shellChannel),
			shellChannel,
			removedLegacyShellChannel:
				client.getChannel('hucodeOmniWebShell'),
		};
	}

	/**
	 * Connects a child built before the unload handshake was split: it
	 * announces no protocol version and its `prepareUnload` is the whole
	 * shutdown, with no commit phase to call.
	 */
	function connectLegacyChild(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string
	): { readonly workbench: LegacyHostedWorkbench } {
		markReady(browser, surface, instanceId, 'none');

		const posted = browser.portMessages.at(-1);
		assert.ok(posted, 'expected a transferred shell port');
		const client = disposables.add(new MessagePortClient(
			posted.port,
			`test-legacy-child-${instanceId}`
		));
		const workbench = new LegacyHostedWorkbench();
		client.registerChannel(
			HUCODE_OMNI_WEB_WORKBENCH_CHANNEL,
			ProxyChannel.fromService(
				workbench,
				disposables.add(new DisposableStore())
			)
		);
		return { workbench };
	}

	interface IChildLifecycleEvents {
		beforeShutdown: number;
		willShutdown: number;
		didShutdown: number;
	}

	interface ILifecycleBackedChild {
		readonly workbench: LifecycleBackedHostedWorkbench;
		readonly lifecycleService: BrowserLifecycleService;
		readonly events: IChildLifecycleEvents;
	}

	/**
	 * Connects a hosted child whose unload handshake runs the production
	 * coordinator against a real lifecycle service, so vetoes and shutdowns
	 * are produced rather than stubbed.
	 */
	function connectLifecycleBackedChild(
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		instanceId: string
	): ILifecycleBackedChild {
		markReady(browser, surface, instanceId);

		const posted = browser.portMessages.at(-1);
		assert.ok(posted, 'expected a transferred shell port');
		assert.strictEqual(posted.instanceId, instanceId);

		const client = disposables.add(new MessagePortClient(
			posted.port,
			`test-child-${instanceId}`
		));
		const storageService = disposables.add(new InMemoryStorageService());
		const lifecycleService = disposables.add(new BrowserLifecycleService(
			new NullLogService(),
			storageService
		));
		const events: IChildLifecycleEvents = {
			beforeShutdown: 0,
			willShutdown: 0,
			didShutdown: 0,
		};
		disposables.add(lifecycleService.onBeforeShutdown(() => {
			events.beforeShutdown++;
		}));
		disposables.add(lifecycleService.onWillShutdown(() => {
			events.willShutdown++;
		}));
		disposables.add(lifecycleService.onDidShutdown(() => {
			events.didShutdown++;
		}));
		const workbench = new LifecycleBackedHostedWorkbench(lifecycleService);
		client.registerChannel(
			HUCODE_OMNI_WEB_WORKBENCH_CHANNEL,
			ProxyChannel.fromService(
				workbench,
				disposables.add(new DisposableStore())
			)
		);
		return {
			workbench,
			lifecycleService,
			events,
		};
	}

	/**
	 * Waits for something that must happen, bounded so that a failure shows
	 * up as a failed assertion instead of a hung test.
	 */
	async function waitFor(
		predicate: () => boolean | Promise<boolean>,
		message: string
	): Promise<void> {
		for (let attempt = 0; attempt < 200 && !await predicate(); attempt++) {
			await new Promise<void>(resolve => setTimeout(resolve, 0));
		}
		assert.ok(await predicate(), message);
	}

	/**
	 * Gives MessagePort requests a bounded number of event-loop turns to
	 * arrive without making elapsed wall-clock time part of the assertion.
	 */
	async function observeWithinTurns(
		predicate: () => boolean,
		turns: number = 20
	): Promise<boolean> {
		for (let attempt = 0; attempt < turns && !predicate(); attempt++) {
			await new Promise<void>(resolve => setTimeout(resolve, 0));
		}
		return predicate();
	}

	async function waitForInstanceState(
		service: WebHucodeShellController,
		windowId: number,
		instanceId: string,
		state: string
	): Promise<IHucodeHostedWorkspaceState> {
		const matches = async () => {
			const current = await service.getWindowState(windowId);
			return current.instances.find(
				instance => instance.instanceId === instanceId
			)?.state === state ? current : undefined;
		};

		const immediate = await matches();
		if (immediate) {
			return immediate;
		}

		const result = await raceTimeout((async () => {
			for await (const _ of toAsyncIterable(
				service.onDidChangeWindowState
			)) {
				const current = await matches();
				if (current) {
					return current;
				}
			}
			return undefined;
		})(), 2000);
		assert.ok(result, `expected instance to reach state '${state}'`);
		return result;
	}

	async function* toAsyncIterable<T>(event: Event<T>): AsyncIterable<T> {
		const buffer: T[] = [];
		let notify: (() => void) | undefined;
		const listener = event(value => {
			buffer.push(value);
			notify?.();
		});
		try {
			while (true) {
				if (buffer.length) {
					yield buffer.shift()!;
				} else {
					await new Promise<void>(resolve => { notify = resolve; });
					notify = undefined;
				}
			}
		} finally {
			listener.dispose();
		}
	}

	async function crashInstance(
		service: WebHucodeShellController,
		browser: FakeBrowserAdapter,
		surface: HTMLElement,
		windowId: number,
		instanceId: string
	): Promise<void> {
		const child = connectChild(browser, surface, instanceId);
		await crashConnectedInstance(service, child.workbench, windowId, instanceId);
	}

	async function crashConnectedInstance(
		service: WebHucodeShellController,
		workbench: FakeHostedWorkbench,
		windowId: number,
		instanceId: string
	): Promise<void> {
		await waitForInstanceState(
			service,
			windowId,
			instanceId,
			'active'
		);
		const internals = service as unknown as {
			readonly instancesById: Map<string, {
				state: IHucodeHostedWorkspaceState['instances'][number]['state'];
			}>;
		};
		const instance = internals.instancesById.get(instanceId);
		assert.ok(instance);
		instance.state = 'loading';
		workbench.runCommandResult = false;
		await service.runActionInWorkspace(windowId, {
			id: 'hucode.test.simulated-load-failure',
			from: 'menu',
		});
		await waitForInstanceState(service, windowId, instanceId, 'crashed');
	}

	function findIframe(
		surface: HTMLElement,
		instanceId: string
	): HTMLIFrameElement | null {
		return surface.querySelector<HTMLIFrameElement>(
			`[data-hucode-hosted-instance-id="${instanceId}"]`
		);
	}

	function getIframe(
		surface: HTMLElement,
		instanceId: string
	): HTMLIFrameElement {
		const iframe = findIframe(surface, instanceId);
		assert.ok(iframe);
		return iframe;
	}

	/** Whether the hosted iframe is still attached to the shell surface. */
	function isIframeConnected(
		surface: HTMLElement,
		instanceId: string
	): boolean {
		return findIframe(surface, instanceId)?.isConnected === true;
	}

	function createLifecycleContractAdapter():
		IHostedWorkspaceLifecycleContractAdapter {
		const normalizeState = (
			state: IHucodeHostedWorkspaceState
		): IHostedWorkspaceContractState => {
			const active = state.instances.find(instance =>
				instance.instanceId === state.activeInstanceId
			);
			return {
				activePath: active && basename(active.worktreePath),
				instances: state.instances.map(instance => ({
					path: basename(instance.worktreePath),
					state: instance.state,
				})),
				retainedDesiredState:
					state.retainedWorkbenches?.[0]?.desiredState,
			};
		};
		const toContractState = async (
			service: WebHucodeShellController,
			browser: FakeBrowserAdapter
		): Promise<IHostedWorkspaceContractState> =>
			normalizeState(await service.getWindowState(browser.windowId));
		const readyChild = async (
			harness: ReturnType<typeof createService>,
			instanceId: string,
			expectedState: 'active' | 'loaded' = 'active'
		): Promise<FakeHostedWorkbench> => {
			const child = connectChild(
				harness.browser,
				harness.surface,
				instanceId
			);
			await waitForInstanceState(
				harness.service,
				harness.browser.windowId,
				instanceId,
				expectedState
			);
			return child.workbench;
		};

		return {
			async generationGuard() {
				const harness = createService();
				const alphaState = await harness.service.openWorkspace(
					harness.browser.windowId,
					'/tmp/alpha',
					'project-alpha'
				);
				const alphaId = alphaState.activeInstanceId;
				assert.ok(alphaId);
				const alphaChild = await readyChild(harness, alphaId);
				const betaState = await harness.service.openWorkspace(
					harness.browser.windowId,
					'/tmp/beta',
					'project-beta'
				);
				const betaId = betaState.activeInstanceId;
				assert.ok(betaId);
				await readyChild(harness, betaId);

				const prepareStarted = new DeferredPromise<void>();
				const prepareGate = new DeferredPromise<void>();
				alphaChild.onPrepareUnload = () => {
					if (!prepareStarted.isSettled) {
						void prepareStarted.complete();
					}
				};
				alphaChild.prepareUnloadResult =
					prepareGate.p.then(() => true);
				const closing = harness.service.closeWorkspace(
					harness.browser.windowId,
					alphaId
				);
				await prepareStarted.p;
				await harness.service.openWorkspace(
					harness.browser.windowId,
					'/tmp/alpha',
					'project-alpha'
				);
				await prepareGate.complete();
				await closing;

				return {
					state: await toContractState(
						harness.service,
						harness.browser
					),
					commitCount: alphaChild.commitUnloadCalls,
				};
			},
			async coherentRetainedClose() {
				const persistence = new FakePersistence();
				const harness = createService(
					new FakeBrowserAdapter(),
					persistence
				);
				const opened = await harness.service.retainAndOpenWorkbench(
					harness.browser.windowId,
					URI.file('/tmp/scratch').toJSON()
				);
				const instanceId = opened.activeInstanceId;
				assert.ok(instanceId);
				await readyChild(harness, instanceId);
				let emissionCount = 0;
				let emittedState: IHostedWorkspaceContractState | undefined;
				disposables.add(harness.service.onDidChangeWindowState(change => {
					emissionCount++;
					emittedState = normalizeState(change.state);
				}));

				await harness.service.closeWorkspace(
					harness.browser.windowId,
					instanceId
				);

				return {
					state: await toContractState(
						harness.service,
						harness.browser
					),
					emittedState,
					emissionCount,
				};
			},
			async restoreActiveOnly() {
				const persistence = new FakePersistence({
					retainedWorkbenches: [],
					residentWorkspaces: [{
						projectId: 'project-alpha',
						worktreePath: '/tmp/alpha',
						lastActiveAt: 20,
					}, {
						projectId: 'project-beta',
						worktreePath: '/tmp/beta',
						lastActiveAt: 10,
					}],
					activeWorktreePath: '/tmp/alpha',
				});
				const harness = createService(
					new FakeBrowserAdapter(),
					persistence,
					'active',
					{ exists: async () => true }
				);
				const beforeReady = await toContractState(
					harness.service,
					harness.browser
				);
				const state = await harness.service.getWindowState(
					harness.browser.windowId
				);
				const alpha = state.instances.find(instance =>
					instance.worktreePath === '/tmp/alpha'
				);
				assert.ok(alpha);
				await readyChild(harness, alpha.instanceId);

				return {
					beforeReady,
					afterReady: await toContractState(
						harness.service,
						harness.browser
					),
					createdHosts:
						harness.surface.querySelectorAll('iframe').length,
				};
			},
			async closeActiveAndPromoteNext() {
				const persistence = new FakePersistence({
					retainedWorkbenches: [],
					residentWorkspaces: [{
						projectId: 'project-alpha',
						worktreePath: '/tmp/alpha',
						lastActiveAt: 100,
					}, {
						projectId: 'project-beta',
						worktreePath: '/tmp/beta',
						lastActiveAt: 300,
					}, {
						projectId: 'project-gamma',
						worktreePath: '/tmp/gamma',
						lastActiveAt: 200,
					}],
					activeWorktreePath: '/tmp/gamma',
				});
				const harness = createService(
					new FakeBrowserAdapter(),
					persistence,
					'all',
					{ exists: async () => true }
				);
				const state = await harness.service.getWindowState(
					harness.browser.windowId
				);
				const gamma = state.instances.find(instance =>
					instance.worktreePath === '/tmp/gamma'
				);
				assert.ok(gamma);
				const children = new Map<string, FakeHostedWorkbench>();
				for (const instance of state.instances) {
					children.set(instance.worktreePath, await readyChild(
						harness,
						instance.instanceId,
						instance.instanceId === gamma.instanceId
							? 'active'
							: 'loaded'
					));
				}
				const gammaChild = children.get('/tmp/gamma');
				assert.ok(gammaChild);

				await harness.service.closeWorkspace(
					harness.browser.windowId,
					gamma.instanceId
				);

				return {
					state: await toContractState(
						harness.service,
						harness.browser
					),
					unloadPhases: gammaChild.unloadPhases,
				};
			},
			async vetoThenShutdown() {
				const persistence = new FakePersistence();
				const harness = createService(
					new FakeBrowserAdapter(),
					persistence
				);
				const opened = await harness.service.openWorkspace(
					harness.browser.windowId,
					'/tmp/alpha',
					'project-alpha'
				);
				const instanceId = opened.activeInstanceId;
				assert.ok(instanceId);
				const child = await readyChild(harness, instanceId);
				child.prepareUnloadResult = false;

				await harness.service.closeWorkspace(
					harness.browser.windowId,
					instanceId
				);
				const closeState = await toContractState(
					harness.service,
					harness.browser
				);
				const closePhases = [...child.unloadPhases];
				const restorePathsBeforeShutdown =
					persistence.state?.residentWorkspaces.map(entry =>
						basename(entry.worktreePath)
					) ?? [];
				child.prepareUnloadResult = true;
				child.unloadPhases.length = 0;

				await harness.service.shutdownWindowWorkspaces(
					harness.browser.windowId,
					1
				);

				return {
					closeState,
					closePhases,
					shutdownState: await toContractState(
						harness.service,
						harness.browser
					),
					shutdownPhases: child.unloadPhases,
					restorePathsBeforeShutdown,
					restorePathsAfterShutdown:
						persistence.state?.residentWorkspaces.map(entry =>
							basename(entry.worktreePath)
						) ?? [],
				};
			},
			async concurrentShutdown() {
				const persistence = new FakePersistence();
				const browser = new ManualTimeoutBrowserAdapter();
				const harness = createService(browser, persistence);
				const children = new Map<string, FakeHostedWorkbench>();
				for (const [path, projectId] of [
					['alpha', 'project-alpha'],
					['bravo', 'project-bravo'],
					['charlie', 'project-charlie'],
				] as const) {
					const opened = await harness.service.openWorkspace(
						browser.windowId,
						`/tmp/${path}`,
						projectId
					);
					const instanceId = opened.activeInstanceId;
					assert.ok(instanceId);
					children.set(path, await readyChild(
						harness,
						instanceId
					));
				}

				const alpha = children.get('alpha');
				const bravo = children.get('bravo');
				const charlie = children.get('charlie');
				assert.ok(alpha);
				assert.ok(bravo);
				assert.ok(charlie);
				const releaseAlphaPreparation =
					new DeferredPromise<boolean>();
				alpha.prepareUnloadResult = releaseAlphaPreparation.p;
				bravo.prepareUnloadResult = false;
				charlie.prepareUnloadResult = new Promise<boolean>(() => { });
				const saveCallsBeforeShutdown = persistence.saveCalls;

				const firstShutdown = harness.service.shutdownWindowWorkspaces(
					browser.windowId,
					1
				);
				const allPreparationsStarted = await observeWithinTurns(
					() => [...children.values()].every(
						child => child.prepareUnloadCalls === 1
					)
				);
				const preparationsStartedBeforeRelease = allPreparationsStarted
					? [...children.keys()]
					: [...children.entries()]
						.filter(([, child]) => child.prepareUnloadCalls === 1)
						.map(([path]) => path);
				let secondCallResolvedBeforeRelease = false;
				void harness.service.shutdownWindowWorkspaces(
					browser.windowId,
					1
				).then(() => {
					secondCallResolvedBeforeRelease = true;
				});
				await Promise.resolve();
				const resolvedBeforeRelease = secondCallResolvedBeforeRelease;

				await releaseAlphaPreparation.complete(true);
				await waitFor(
					() => alpha.commitUnloadCalls === 1,
					'expected the successful workbench to enter commit'
				);
				browser.expireTimeouts(5000);
				await firstShutdown;
				await new Promise<void>(resolve => setTimeout(resolve, 0));
				const secondCallResolvedAfterRelease =
					secondCallResolvedBeforeRelease;

				const shutdownState = await toContractState(
					harness.service,
					browser
				);
				const phasesByPath = Object.fromEntries(
					[...children].map(([path, child]) => [
						path,
						[...child.unloadPhases],
					])
				);
				const persistedPaths = persistence.state?.residentWorkspaces
					.map(entry => basename(entry.worktreePath));
				const persistenceSavesDuringIncompleteShutdown =
					persistence.saveCalls - saveCallsBeforeShutdown;

				bravo.prepareUnloadResult = true;
				charlie.prepareUnloadResult = true;
				bravo.unloadPhases.length = 0;
				charlie.unloadPhases.length = 0;
				await harness.service.shutdownWindowWorkspaces(
					browser.windowId,
					1
				);

				return {
					failurePolicy: 'retain',
					preparationsStartedBeforeRelease,
					secondCallResolvedAfterRelease,
					secondCallResolvedBeforeRelease: resolvedBeforeRelease,
					phasesByPath,
					shutdownState,
					persistenceSavesDuringIncompleteShutdown,
					persistedPaths,
					retryPhasesByPath: {
						bravo: [...bravo.unloadPhases],
						charlie: [...charlie.unloadPhases],
					},
					retryState: await toContractState(
						harness.service,
						browser
					),
				};
			},
		};
	}

	registerHostedWorkspaceLifecycleContract(
		'retain',
		createLifecycleContractAdapter
	);

	test('shutdown does not supersede a slow peer after active removal',
		async () => {
			const persistence = new FakePersistence();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			const alphaState = await service.openWorkspace(
				browser.windowId,
				'/tmp/shutdown-slow-alpha',
				'project-alpha'
			);
			const alphaId = alphaState.activeInstanceId;
			assert.ok(alphaId);
			const alpha = connectChild(browser, surface, alphaId).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				alphaId,
				'active'
			);
			const bravoState = await service.openWorkspace(
				browser.windowId,
				'/tmp/shutdown-active-bravo',
				'project-bravo'
			);
			const bravoId = bravoState.activeInstanceId;
			assert.ok(bravoId);
			const bravo = connectChild(browser, surface, bravoId).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				bravoId,
				'active'
			);
			const alphaPreparationStarted = new DeferredPromise<void>();
			const releaseAlphaPreparation = new DeferredPromise<boolean>();
			alpha.onPrepareUnload = () => {
				if (!alphaPreparationStarted.isSettled) {
					void alphaPreparationStarted.complete();
				}
			};
			alpha.prepareUnloadResult = releaseAlphaPreparation.p;

			const shutdown = service.shutdownWindowWorkspaces(
				browser.windowId,
				1
			);
			await alphaPreparationStarted.p;
			await waitFor(
				() => bravo.commitUnloadCalls === 1 &&
					!isIframeConnected(surface, bravoId),
				'expected the active workbench to finish first'
			);
			await releaseAlphaPreparation.complete(true);
			await shutdown;

			assert.deepStrictEqual({
				instances: (await service.getWindowState(browser.windowId))
					.instances.length,
				alphaPhases: alpha.unloadPhases,
				bravoPhases: bravo.unloadPhases,
			}, {
				instances: 0,
				alphaPhases: ['prepare', 'commit'],
				bravoPhases: ['prepare', 'commit'],
			});
		}
	);

	test('incomplete shutdown unloads removed retained workbench identity',
		async () => {
			const persistence = new FakePersistence();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			const scratchState = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/shutdown-retained-scratch').toJSON()
			);
			const scratchId = scratchState.activeInstanceId;
			const retainedId = scratchState.retainedWorkbenches?.[0].id;
			assert.ok(scratchId);
			assert.ok(retainedId);
			const scratch = connectChild(
				browser,
				surface,
				scratchId
			).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				scratchId,
				'active'
			);
			const projectState = await service.openWorkspace(
				browser.windowId,
				'/tmp/shutdown-project-survivor',
				'project-survivor'
			);
			const projectId = projectState.activeInstanceId;
			assert.ok(projectId);
			const project = connectChild(
				browser,
				surface,
				projectId
			).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				projectId,
				'active'
			);
			project.prepareUnloadResult = false;
			const savesBeforeShutdown = persistence.saveCalls;
			let emissions = 0;
			disposables.add(service.onDidChangeWindowState(() => emissions++));

			await service.shutdownWindowWorkspaces(browser.windowId, 1);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instancePaths: state.instances.map(instance =>
					instance.worktreePath),
				scratchPhases: scratch.unloadPhases,
				projectPhases: project.unloadPhases,
				retainedState: state.retainedWorkbenches?.find(record =>
					record.id === retainedId
				)?.desiredState,
				persistedRetainedState:
					persistence.state?.retainedWorkbenches.find(record =>
						record.id === retainedId
					)?.desiredState,
				saves: persistence.saveCalls - savesBeforeShutdown,
				emissions,
			}, {
				instancePaths: ['/tmp/shutdown-project-survivor'],
				scratchPhases: ['prepare', 'commit'],
				projectPhases: ['prepare'],
				retainedState: 'unloaded',
				persistedRetainedState: 'unloaded',
				saves: 1,
				emissions: 1,
			});
		}
	);

	test('incomplete shutdown preserves a dormant retained replacement',
		async () => {
			const persistence = new FakePersistence();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/shutdown-retained-dormant').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			const retainedId = opened.retainedWorkbenches?.[0].id;
			assert.ok(instanceId);
			assert.ok(retainedId);
			const child = connectChild(
				browser,
				surface,
				instanceId
			).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);
			const preparationStarted = new DeferredPromise<void>();
			const releasePreparation = new DeferredPromise<boolean>();
			child.onPrepareUnload = () => {
				if (!preparationStarted.isSettled) {
					void preparationStarted.complete();
				}
			};
			child.prepareUnloadResult = releasePreparation.p;

			const shutdown = service.shutdownWindowWorkspaces(
				browser.windowId,
				1
			);
			await preparationStarted.p;
			const suspend = service.suspendWorkspace(
				browser.windowId,
				instanceId
			);
			await releasePreparation.complete(true);
			await Promise.all([shutdown, suspend]);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instanceStates: state.instances.map(instance => instance.state),
				retainedState: state.retainedWorkbenches?.find(record =>
					record.id === retainedId
				)?.desiredState,
				persistedRetainedState:
					persistence.state?.retainedWorkbenches.find(record =>
						record.id === retainedId
					)?.desiredState,
			}, {
				instanceStates: ['dormant'],
				retainedState: 'loaded',
				persistedRetainedState: 'loaded',
			});
		}
	);

	test('completed shutdown ignores a stale failed batch result', async () => {
		const persistence = new FakePersistence();
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const alphaState = await service.openWorkspace(
			browser.windowId,
			'/tmp/shutdown-stale-alpha',
			'project-alpha'
		);
		const alphaId = alphaState.activeInstanceId;
		assert.ok(alphaId);
		const alpha = connectChild(browser, surface, alphaId).workbench;
		await waitForInstanceState(
			service,
			browser.windowId,
			alphaId,
			'active'
		);
		const bravoState = await service.openWorkspace(
			browser.windowId,
			'/tmp/shutdown-stale-bravo',
			'project-bravo'
		);
		const bravoId = bravoState.activeInstanceId;
		assert.ok(bravoId);
		const bravo = connectChild(browser, surface, bravoId).workbench;
		await waitForInstanceState(
			service,
			browser.windowId,
			bravoId,
			'active'
		);
		alpha.prepareUnloadResult = false;
		const bravoPreparationStarted = new DeferredPromise<void>();
		const releaseBravoPreparation = new DeferredPromise<boolean>();
		bravo.onPrepareUnload = () => {
			if (!bravoPreparationStarted.isSettled) {
				void bravoPreparationStarted.complete();
			}
		};
		bravo.prepareUnloadResult = releaseBravoPreparation.p;
		const persistedBeforeShutdown = structuredClone(persistence.state);
		const savesBeforeShutdown = persistence.saveCalls;

		const shutdown = service.shutdownWindowWorkspaces(
			browser.windowId,
			1
		);
		await bravoPreparationStarted.p;
		alpha.prepareUnloadResult = true;
		for (let attempt = 0; attempt < 5; attempt++) {
			await service.closeWorkspace(browser.windowId, alphaId);
			if (!(await service.getWindowState(browser.windowId)).instances
				.some(instance => instance.instanceId === alphaId)
			) {
				break;
			}
			await Promise.resolve();
		}
		assert.strictEqual(
			(await service.getWindowState(browser.windowId)).instances
				.some(instance => instance.instanceId === alphaId),
			false
		);
		await releaseBravoPreparation.complete(true);
		await shutdown;

		assert.strictEqual(
			(await service.getWindowState(browser.windowId)).instances.length,
			0
		);
		assert.strictEqual(persistence.saveCalls, savesBeforeShutdown);
		assert.deepStrictEqual(persistence.state, persistedBeforeShutdown);
	});

	test('recovery save failure leaves shutdown retryable', async () => {
		const persistence = new ThrowOncePersistence();
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/shutdown-save-retry',
			'project'
		);
		const instanceId = opened.activeInstanceId;
		assert.ok(instanceId);
		const child = connectChild(browser, surface, instanceId).workbench;
		await waitForInstanceState(
			service,
			browser.windowId,
			instanceId,
			'active'
		);
		child.prepareUnloadResult = false;
		persistence.throwNextSave = true;

		await assert.rejects(
			service.shutdownWindowWorkspaces(browser.windowId, 1),
			/recovery save failed/
		);

		child.prepareUnloadResult = true;
		child.unloadPhases.length = 0;
		await service.shutdownWindowWorkspaces(browser.windowId, 1);
		assert.deepStrictEqual({
			instances: (await service.getWindowState(browser.windowId))
				.instances.length,
			phases: child.unloadPhases,
		}, {
			instances: 0,
			phases: ['prepare', 'commit'],
		});
	});

	test('shutdown settles sibling tasks and retries after host removal throws',
		async () => {
			const { service, surface, browser } = createService();
			const alphaState = await service.openWorkspace(
				browser.windowId,
				'/tmp/shutdown-throw-alpha',
				'project-alpha'
			);
			const alphaId = alphaState.activeInstanceId;
			assert.ok(alphaId);
			const alpha = connectChild(browser, surface, alphaId).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				alphaId,
				'active'
			);
			const alphaIframe = getIframe(surface, alphaId);
			const removeAlphaIframe = alphaIframe.remove.bind(alphaIframe);
			const bravoState = await service.openWorkspace(
				browser.windowId,
				'/tmp/shutdown-throw-bravo',
				'project-bravo'
			);
			const bravoId = bravoState.activeInstanceId;
			assert.ok(bravoId);
			const bravo = connectChild(browser, surface, bravoId).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				bravoId,
				'active'
			);
			alphaIframe.remove = () => {
				throw new Error('host iframe removal failed');
			};

			try {
				await assert.rejects(
					service.shutdownWindowWorkspaces(browser.windowId, 1),
					/host iframe removal failed/
				);
			} finally {
				alphaIframe.remove = removeAlphaIframe;
			}
			assert.deepStrictEqual(bravo.unloadPhases, ['prepare', 'commit']);

			await service.shutdownWindowWorkspaces(browser.windowId, 1);
			assert.deepStrictEqual({
				instances: (await service.getWindowState(browser.windowId))
					.instances.length,
				alphaPhases: alpha.unloadPhases,
			}, {
				instances: 0,
				alphaPhases: ['prepare', 'commit'],
			});
		}
	);

	test('zero-survivor task failure leaves frozen shutdown retryable',
		async () => {
			const persistence = new FakePersistence();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/shutdown-zero-survivor-throw').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(
				browser,
				surface,
				instanceId
			).workbench;
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);
			const preparationStarted = new DeferredPromise<void>();
			const releasePreparation = new DeferredPromise<boolean>();
			child.onPrepareUnload = () => {
				if (!preparationStarted.isSettled) {
					void preparationStarted.complete();
				}
			};
			child.prepareUnloadResult = releasePreparation.p;
			const frozenState = structuredClone(persistence.state);
			const frozenSaveCalls = persistence.saveCalls;
			const internals = service as unknown as {
				readonly hostedWorkspaces: {
					addInstance(instance: unknown): void;
					readonly instancesById: Map<string, {
						readonly pendingUnloadDisposition?: string;
					}>;
				};
			};
			const addInstance =
				internals.hostedWorkspaces.addInstance.bind(
					internals.hostedWorkspaces
				);

			const shutdown = service.shutdownWindowWorkspaces(
				browser.windowId,
				1
			);
			await preparationStarted.p;
			const suspend = service.suspendWorkspace(
				browser.windowId,
				instanceId
			);
			await waitFor(
				() => internals.hostedWorkspaces.instancesById.get(instanceId)
					?.pendingUnloadDisposition === 'suspend',
				'expected suspend to join the shutdown handshake'
			);
			internals.hostedWorkspaces.addInstance = () => {
				throw new Error('dormant replacement failed');
			};
			const shutdownRejected = assert.rejects(
				shutdown,
				/dormant replacement failed/
			);
			const suspendRejected = assert.rejects(
				suspend,
				/dormant replacement failed/
			);
			try {
				await releasePreparation.complete(true);
				await Promise.all([shutdownRejected, suspendRejected]);
			} finally {
				internals.hostedWorkspaces.addInstance = addInstance;
			}

			assert.strictEqual(
				(await service.getWindowState(browser.windowId))
					.instances.length,
				0
			);
			assert.strictEqual(persistence.saveCalls, frozenSaveCalls);
			assert.deepStrictEqual(persistence.state, frozenState);

			await service.shutdownWindowWorkspaces(browser.windowId, 1);
			assert.strictEqual(persistence.saveCalls, frozenSaveCalls);
			assert.deepStrictEqual(persistence.state, frozenState);
		}
	);

	test('loads hosted iframes through the hosted workbench route', async () => {
		const { service, surface, browser } = createService();

		const state = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const iframe = getIframe(surface, state.instances[0].instanceId);
		const src = new URL(iframe.src);
		const payload = new Map<string, string>(
			JSON.parse(src.searchParams.get('payload') ?? '[]')
		);

		assert.deepStrictEqual({
			pathname: src.pathname,
			folder: src.searchParams.get('folder'),
			profile: src.searchParams.get('profile'),
			isHostedOmniWorkspace: payload.get('isHostedOmniWorkspace'),
			hostedInstanceId: payload.get('hostedInstanceId'),
		}, {
			pathname: '/omni/workbench',
			folder: '/tmp/hucode-worktree',
			profile: null,
			isHostedOmniWorkspace: 'true',
			hostedInstanceId: state.instances[0].instanceId,
		});
	});

	test('addresses a folder on a Windows server by its URI path', async () => {
		const { service, surface, browser } = createService();
		const folderOf = (url: string) => new URL(url).searchParams.get('folder');
		const folders: { hosted: string | null; newWindow: string | null }[] = [];

		for (const path of ['c:\\Users\\me\\repo', 'C:/Users/me/repo']) {
			const state = await service.openWorkspace(
				browser.windowId, path, 'project'
			);
			const { instanceId } = state.instances[0];
			const hosted = folderOf(getIframe(surface, instanceId).src);
			connectChild(browser, surface, instanceId);
			await service.reopenWorkspaceInNormalWindow(
				browser.windowId, instanceId
			);
			folders.push({
				hosted,
				newWindow: folderOf(browser.openedUrls.at(-1) ?? ''),
			});
		}

		assert.deepStrictEqual(folders, [
			{ hosted: '/c:/Users/me/repo', newWindow: '/c:/Users/me/repo' },
			{ hosted: '/C:/Users/me/repo', newWindow: '/C:/Users/me/repo' },
		]);
	});

	test('serves the hosted capability over the transferred message port', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		const child = connectChild(browser, surface, instanceId);

		const remoteState = await child.shell.getState();
		assert.deepStrictEqual({
			active: remoteState.active,
			state: remoteState.lifecycleState,
		}, {
			active: true,
			state: 'active',
		});

		const stateChange = Event.toPromise(Event.filter(
			child.shell.onDidChangeState,
			change => change.projectSwitcherCanGoBack
		));
		await service.setProjectSwitcherNavigationState(windowId, true, false);
		const change = await raceTimeout(stateChange, 2000);
		assert.strictEqual(change?.projectSwitcherCanGoBack, true);
	});

	test('reports page focus to visible and hidden workbenches', async () => {
		const { service, surface, browser } = createService();
		const first = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree-one',
			'project'
		);
		const hidden = connectChild(browser, surface, first.activeInstanceId!);
		const second = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree-two',
			'project'
		);
		const visible = connectChild(browser, surface, second.activeInstanceId!);
		const readFocus = async () => (await Promise.all(
			[hidden, visible].map(child => child.shell.getState())
		)).map(state => state.ownerWindowFocused);
		const nextFocus = () => Promise.all([hidden, visible].map(child =>
			raceTimeout(Event.toPromise(Event.map(
				Event.filter(
					child.shell.onDidChangeState,
					state => state.ownerWindowFocused === false
				),
				state => state.ownerWindowFocused
			)), 2000)
		));

		const initially = await readFocus();
		const blurred = nextFocus();
		// Round trips over both ports, so the listeners above are installed.
		await readFocus();
		browser.setPageFocused(false);

		assert.deepStrictEqual(
			{ initially, blurred: await blurred },
			{ initially: [true, true], blurred: [false, false] }
		);
	});

	test('reports page focus while a shutdown holds back other state',
		async () => {
			const { service, surface, browser } = createService();
			const first = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree-one',
				'project'
			);
			const closing = connectLifecycleBackedChild(
				browser,
				surface,
				first.activeInstanceId!
			);
			const second = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree-two',
				'project'
			);
			const instanceId = second.activeInstanceId!;
			const visible = connectChild(browser, surface, instanceId);
			const commitGate = new DeferredPromise<void>();
			closing.workbench.commitUnloadGate = commitGate.p;
			const blurred = Event.toPromise(Event.filter(
				visible.shell.onDidChangeState,
				state => state.ownerWindowFocused === false
			));
			await visible.shell.getState();

			visible.workbench.prepareUnloadResult = false;
			const closed = service.shutdownWindowWorkspaces(
				browser.windowId,
				1
			);
			await closing.workbench.commitUnloadStarted.p;
			// The blur of the focused iframe is the only signal here.
			browser.setPageFocusedSilently(false);
			postMessage(browser, surface, instanceId, {
				type: HucodeOmniWebChildMessageType.Focus,
				focused: false,
			});
			const reported = await raceTimeout(blurred, 2000);
			await commitGate.complete();
			await closed;

			assert.strictEqual(reported?.ownerWindowFocused, false);
		});

	test('closing the focused workbench focuses the one shown next',
		async () => {
			const focusAfterClosing = async (shellFocused: boolean) => {
				const { service, surface, browser } = createService();
				const first = await service.openWorkspace(
					browser.windowId,
					'/tmp/hucode-worktree-one',
					'project'
				);
				connectChild(browser, surface, first.activeInstanceId!);
				const second = await service.openWorkspace(
					browser.windowId,
					'/tmp/hucode-worktree-two',
					'project'
				);
				const closing = connectChild(
					browser,
					surface,
					second.activeInstanceId!
				);
				const getIframe = (instanceId: string) => Array.from(
					surface.querySelectorAll('iframe')
				).find(iframe =>
					iframe.dataset.hucodeHostedInstanceId === instanceId);
				browser.activeIframe = shellFocused
					? undefined
					: getIframe(second.activeInstanceId!);
				await closing.shell.closeSelf();
				return browser.activeIframe === getIframe(first.activeInstanceId!);
			};

			assert.deepStrictEqual({
				fromWorkbench: await focusAfterClosing(false),
				fromShell: await focusAfterClosing(true),
			}, { fromWorkbench: true, fromShell: false });
		});

	test('caches appearance per instance across web connection replacement',
		async () => {
			const { service, surface, browser } = createService();
			const alphaState = await service.openWorkspace(
				browser.windowId,
				'/tmp/appearance-alpha'
			);
			const alphaId = alphaState.activeInstanceId!;
			const alpha = connectChild(browser, surface, alphaId);
			const betaState = await service.openWorkspace(
				browser.windowId,
				'/tmp/appearance-beta'
			);
			const betaId = betaState.activeInstanceId!;
			connectChild(browser, surface, betaId);
			const alphaAppearance = {
				colorScheme: 'light' as const,
				workbenchBackground: '#f3f3f3',
				colors: { 'sideBar.background': '#eeeeee' },
				modernUI: false,
				modernUIUppercaseViewHeaders: false,
			};
			assert.strictEqual(
				await alpha.shell.publishAppearance!(alphaAppearance),
				HucodeHostedShellOperationOutcome.Accepted
			);
			assert.deepStrictEqual(
				(await service.getWindowState(browser.windowId)).instances.find(
					instance => instance.instanceId === alphaId
				)?.appearance,
				alphaAppearance
			);

			const currentBeta = connectChild(browser, surface, betaId);
			assert.strictEqual(await currentBeta.shell.publishAppearance!({
				...alphaAppearance,
				colorScheme: 'hc-light',
				modernUI: true,
			}), HucodeHostedShellOperationOutcome.Accepted);
			const finalState = await service.getWindowState(browser.windowId);
			assert.strictEqual(
				finalState.instances.find(
					instance => instance.instanceId === betaId
				)?.appearance?.colorScheme,
				'hc-light'
			);
			assert.deepStrictEqual(
				finalState.instances.find(
					instance => instance.instanceId === alphaId
				)?.appearance,
				alphaAppearance
			);
		});

	test('an unsaved-edits report lasts as long as the document it came from',
		async () => {
			const { service, surface, browser } = createService();
			const { activeInstanceId } = await service.openWorkspace(
				browser.windowId,
				'/tmp/unsaved-report'
			);
			assert.ok(activeInstanceId);
			let emitted = 0;
			disposables.add(service.onDidChangeWindowState(() => emitted++));
			const steps: Record<string, unknown> = {};
			const record = async (name: string, ...details: unknown[]) => {
				const { instances } =
					await service.getWindowState(browser.windowId);
				steps[name] = [instances[0].hasUnsavedEdits, ...details];
			};
			const connect = (id: string, attempt: number) =>
				connectCurrentChild(browser, surface, activeInstanceId, {
					id,
					attempt,
				});

			const document = connect('document-a', 1);
			await timeout(0);
			emitted = 0;
			await document.shell.publishUnsavedEdits!(true);
			await record('dirty', emitted);
			await document.shell.publishUnsavedEdits!(true);
			await record('dirty again', emitted);
			const reconnected = connect('document-a', 2);
			await record('same document');
			await reconnected.shell.publishUnsavedEdits!(false);
			await record('clean');
			const nextDocument = connect('document-b', 1);
			await record('new document');
			await nextDocument.shell.publishUnsavedEdits!(true);
			await record('new document dirty');
			await crashConnectedInstance(
				service,
				nextDocument.workbench,
				browser.windowId,
				activeInstanceId
			);
			await record('crashed');

			assert.deepStrictEqual(steps, {
				dirty: [true, 1],
				'dirty again': [true, 1],
				'same document': [true],
				clean: [false],
				'new document': [undefined],
				'new document dirty': [true],
				crashed: [undefined],
			});
		});

	test('does not register the removed legacy hosted shell channel', async () => {
		const { service, surface, browser } = createService();
		const state = await service.openWorkspace(
			browser.windowId,
			'/tmp/current-only-hosted-shell'
		);
		const instanceId = state.activeInstanceId;
		assert.ok(instanceId);
		const child = connectChild(browser, surface, instanceId);

		const originalConsoleError = console.error;
		try {
			// ChannelServer must report an unknown channel before rejecting it,
			// while the Electron runner treats any console output as a test failure.
			console.error = () => undefined;
			await assert.rejects(
				child.removedLegacyShellChannel.call('getWindowState', [
					browser.windowId,
				]),
				/hucodeOmniWebShell/
			);
		} finally {
			console.error = originalConsoleError;
		}
	});

	test('binds the hosted shell channel to its window and instance', async () => {
		const { service, surface, browser } = createService();
		const firstState = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree-one',
			'project'
		);
		const firstInstanceId = firstState.activeInstanceId;
		assert.ok(firstInstanceId);
		const firstChild = connectChild(browser, surface, firstInstanceId);
		const secondState = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree-two',
			'project'
		);
		const secondInstanceId = secondState.activeInstanceId;
		assert.ok(secondInstanceId);

		const boundState = await firstChild.shell.getState();
		assert.deepStrictEqual({
			available: boundState.available,
			active: boundState.active,
			visible: boundState.visible,
		}, { available: true, active: false, visible: false });

		await firstChild.shell.closeSelf();

		const state = await service.getWindowState(browser.windowId);
		assert.deepStrictEqual(
			state.instances.map(instance => instance.instanceId),
			[secondInstanceId]
		);
	});

	test('hosted navigation uses authoritative project ownership',
		async () => {
			const mruCalls: { projectId: string; worktreePath: string }[] = [];
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					async getProjects() {
						return [navigationProjectRecord(
							'authoritative-project',
							'/tmp/target'
						)];
					},
					async setLastActiveWorktree(projectId, worktreePath) {
						mruCalls.push({ projectId, worktreePath });
					},
				}
			);
			const callerState = await service.openWorkspace(
				browser.windowId,
				'/tmp/caller',
				'project'
			);
			const callerInstanceId = callerState.activeInstanceId;
			assert.ok(callerInstanceId);
			const caller = connectChild(browser, surface, callerInstanceId);
			browser.iframeFocusCalls.length = 0;

			assert.strictEqual(await caller.shell.navigateToFolder({
				folderUri: URI.file('/tmp/target').toJSON(),
			}), HucodeHostedShellOperationOutcome.Accepted);

			const controllerState = await service.getWindowState(browser.windowId);
			const active = controllerState.instances.find(instance =>
				instance.instanceId === controllerState.activeInstanceId);
			assert.deepStrictEqual({
				active: active ? {
					worktreePath: active.worktreePath,
					projectId: active.projectId,
				} : undefined,
				focused: browser.iframeFocusCalls,
			}, {
				active: {
					worktreePath: '/tmp/target',
					projectId: 'authoritative-project',
				},
				focused: ['/tmp/target'],
			});
			assert.deepStrictEqual(mruCalls, [{
				projectId: 'authoritative-project',
				worktreePath: '/tmp/target',
			}]);
		}
	);

	test('hidden hosted children cannot navigate', async () => {
		const { service, surface, browser } = createService();
		const caller = await service.openWorkspace(
			browser.windowId,
			'/tmp/hidden-caller'
		);
		assert.ok(caller.activeInstanceId);
		const child = connectChild(browser, surface, caller.activeInstanceId);
		await service.openWorkspace(browser.windowId, '/tmp/current');

		assert.strictEqual(await child.shell.navigateToFolder({
			folderUri: URI.file('/tmp/hidden-target').toJSON(),
		}), HucodeHostedShellOperationOutcome.Rejected);

		const state = await service.getWindowState(browser.windowId);
		assert.strictEqual(state.instances.some(instance =>
			instance.worktreePath === '/tmp/hidden-target'), false);
		assert.strictEqual(state.instances.find(instance =>
			instance.instanceId === state.activeInstanceId)?.worktreePath,
			'/tmp/current');
	});

	test('stale hosted children cannot navigate after reconnect',
		async () => {
			const catalogStarted = new DeferredPromise<void>();
			const catalogGate =
				new DeferredPromise<readonly ProjectRecord[]>();
			let mruCalls = 0;
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					async getProjects() {
						await catalogStarted.complete();
						return catalogGate.p;
					},
					async setLastActiveWorktree() { mruCalls++; },
				}
			);
			const caller = await service.openWorkspace(
				browser.windowId,
				'/tmp/stale-caller'
			);
			assert.ok(caller.activeInstanceId);
			const oldChild = connectChild(
				browser,
				surface,
				caller.activeInstanceId
			);

			void oldChild.shell.navigateToFolder({
				folderUri: URI.file('/tmp/stale-target').toJSON(),
			}).catch(() => undefined);
			await catalogStarted.p;
			const replacement = connectChild(
				browser,
				surface,
				caller.activeInstanceId
			);
			await catalogGate.complete([navigationProjectRecord(
				'authoritative-project',
				'/tmp/stale-target'
			)]);
			await new Promise<void>(resolve => setTimeout(resolve, 0));

			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(state.instances.some(instance =>
				instance.worktreePath === '/tmp/stale-target'), false);
			assert.strictEqual(mruCalls, 0);
			assert.strictEqual((await replacement.shell.getState()).available, true);
		});

	test('rejects private methods on the hosted shell channel', async () => {
		const { service, surface, browser } = createService();
		const state = await service.openWorkspace(
			browser.windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.activeInstanceId;
		assert.ok(instanceId);
		const child = connectChild(browser, surface, instanceId);

		for (const method of [
			'findHostedWorkspaceByPath',
			'focusHostedWorkspaceByPath',
			'openWorkspace',
		]) {
			await assert.rejects(
				child.shellChannel.call(method),
				new RegExp(`Method not found|Unknown channel command|${method}`)
			);
		}
	});

	test('rejects hosted catalog reconciliation while exposing window state',
		async () => {
			const { service, surface, browser } = createService();
			const state = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree'
			);
			const instanceId = state.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);

			await assert.rejects(
				child.shellChannel.call(
					'reconcileRetainedWorkbenchesWithCompleteProjectCatalog',
					[[{
						projectId: 'project',
						folderUris: [URI.file('/tmp/hucode-worktree').toJSON()],
					}]]
				),
				/Method not found|Unknown channel command|reconcile/
			);
			assert.strictEqual((await child.shell.getState()).available, true);
		});

	test('allows registered shell actions and rejects lookalike commands',
		async () => {
			const commandCalls: { id: string; args: unknown[] }[] = [];
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				{
					async executeCommand<T = unknown>(
						commandId: string,
						...args: unknown[]
					) {
						commandCalls.push({ id: commandId, args });
						return undefined as T;
					},
				}
			);
			const state = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);

			assert.strictEqual(await child.shell.requestShellAction(
				'hucode.unregistered' as HucodeHostedShellAction
			), HucodeHostedShellOperationOutcome.Unsupported);
			assert.strictEqual(await child.shell.focusShell(),
				HucodeHostedShellOperationOutcome.Accepted);
			const allowedCommands = [
				TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
				ADD_PROJECT_COMMAND_ID,
				REFRESH_PROJECTS_COMMAND_ID,
				COLLAPSE_ALL_PROJECTS_COMMAND_ID,
				GO_BACK_WORKTREE_COMMAND_ID,
				GO_FORWARD_WORKTREE_COMMAND_ID,
			];
			for (const action of HUCODE_HOSTED_SHELL_ACTIONS) {
				assert.strictEqual(await child.shell.requestShellAction(action),
					HucodeHostedShellOperationOutcome.Accepted);
			}

			assert.deepStrictEqual(commandCalls, [
				{ id: FOCUS_PROJECT_PANE_COMMAND_ID, args: [] },
				...allowedCommands.map(id => ({ id, args: [] })),
			]);
		});

	test('exposes only the typed hosted capability to current children',
		async () => {
			const commandCalls: string[] = [];
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				{
					async executeCommand<T = unknown>(commandId: string) {
						commandCalls.push(commandId);
						return undefined as T;
					},
				},
				{
					async getProjects() {
						return [navigationProjectRecord(
							'secret-project-id',
							'/tmp/current-child'
						)];
					},
					async setLastActiveWorktree() { },
				}
			);
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/current-child',
				'project'
			);
			assert.ok(opened.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				opened.activeInstanceId
			);

			const state = await child.shell.getState();
			assert.deepStrictEqual(state, {
				available: true,
				projectsSidebarVisible: true,
				projectSwitcherCanGoBack: false,
				projectSwitcherCanGoForward: false,
				lifecycleState: 'active',
				active: true,
				visible: true,
				ownerWindowFocused: true,
			});
			assert.strictEqual(JSON.stringify(state).includes('/tmp/'), false);
			const navigationSnapshot =
				await child.shell.getNavigationSnapshot!();
			assert.ok(navigationSnapshot);
			assert.deepStrictEqual(
				Object.getOwnPropertyNames(navigationSnapshot).sort(),
				['projects', 'sectionOrder', 'targets']
			);
			assert.strictEqual(
				JSON.stringify(navigationSnapshot).includes('secret-project-id'),
				false
			);
			assert.deepStrictEqual(navigationSnapshot.projects?.map(project => ({
				label: project.label,
				rootPath: URI.revive(project.rootUri).fsPath,
				worktreePaths: project.worktrees.map(worktree =>
					URI.revive(worktree.folderUri).fsPath
				),
			})), [{
				label: 'current-child',
				rootPath: '/tmp/current-child',
				worktreePaths: ['/tmp/current-child'],
			}]);
			for (const target of navigationSnapshot.targets) {
				assert.deepStrictEqual(
					Object.getOwnPropertyNames(target).sort(),
					[
						'folderUri', 'lastActiveAt', 'lifecycleState',
						'order', 'section',
					]
				);
				assert.strictEqual(Object.values(target).includes(undefined), false);
			}
			assert.strictEqual(
				Object.values(navigationSnapshot).includes(undefined),
				false
			);
			assert.deepStrictEqual(
				navigationSnapshot.targets.map(target => ({
					path: URI.revive(target.folderUri).fsPath,
					lifecycleState: target.lifecycleState,
					section: target.section,
				})),
				[{
					path: '/tmp/current-child',
					lifecycleState: 'active',
					section: 'projects',
				}]
			);
			for (const action of HUCODE_HOSTED_SHELL_ACTIONS) {
				assert.strictEqual(
					await child.shell.requestShellAction(action),
					HucodeHostedShellOperationOutcome.Accepted
				);
			}
			assert.deepStrictEqual(commandCalls, [
				TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
				ADD_PROJECT_COMMAND_ID,
				REFRESH_PROJECTS_COMMAND_ID,
				COLLAPSE_ALL_PROJECTS_COMMAND_ID,
				GO_BACK_WORKTREE_COMMAND_ID,
				GO_FORWARD_WORKTREE_COMMAND_ID,
			]);
			await assert.rejects(
				child.shellChannel.call('getWindowState', [browser.windowId]),
				/Method not found|Unknown channel command|getWindowState/
			);
			await assert.rejects(
				child.shellChannel.call('constructor'),
				/Method not found: constructor/
			);
		});

	test('keeps hosted lifecycle navigation when catalog loading fails',
		async () => {
			const logService = new RecordingLogService();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				logService,
				undefined,
				{
					async getProjects() {
						throw new Error('catalog unavailable');
					},
					async setLastActiveWorktree() { },
				}
			);
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/lifecycle-only',
				'project'
			);
			assert.ok(opened.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				opened.activeInstanceId
			);

			const snapshot = await child.shell.getNavigationSnapshot!();
			assert.deepStrictEqual({
				paths: snapshot?.targets.map(target =>
					URI.revive(target.folderUri).fsPath
				),
				projects: snapshot?.projects,
				loggedFallback: logService.warnings.some(message =>
					message.includes('catalog unavailable')
				),
			}, {
				paths: ['/tmp/lifecycle-only'],
				projects: undefined,
				loggedFallback: true,
			});
		}
	);

	test('lists a retained workbench once when its instance is spelled in another case',
		async () => {
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					async getProjects() {
						throw new Error('catalog unavailable');
					},
					async setLastActiveWorktree() { },
				},
				false,
				undefined,
				undefined,
				async () => foundBackups('/tmp/retained')
			);
			const retained = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/Retained').toJSON()
			);
			await service.closeWorkspace(
				browser.windowId,
				retained.activeInstanceId
			);
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/retained'
			);
			assert.ok(opened.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				opened.activeInstanceId
			);

			const [instance] = (await service.getWindowState(browser.windowId))
				.instances;
			const snapshot = await child.shell.getNavigationSnapshot!();
			assert.strictEqual(instance.worktreePath, '/tmp/retained');
			assert.ok(instance.lastActiveAt);
			assert.deepStrictEqual(snapshot?.targets.map(target => ({
				path: URI.revive(target.folderUri).path,
				section: target.section,
				lifecycleState: target.lifecycleState,
				lastActiveAt: target.lastActiveAt,
			})), [{
				path: '/tmp/Retained',
				section: 'workbenches',
				lifecycleState: 'active',
				lastActiveAt: instance.lastActiveAt,
			}]);
		}
	);

	test('rejects hidden current children from shell actions and navigation',
		async () => {
			const commandCalls: string[] = [];
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				{
					async executeCommand<T = unknown>(commandId: string) {
						commandCalls.push(commandId);
						return undefined as T;
					},
				}
			);
			const first = await service.openWorkspace(
				browser.windowId,
				'/tmp/hidden-caller'
			);
			assert.ok(first.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				first.activeInstanceId
			);
			await service.openWorkspace(browser.windowId, '/tmp/current-active');

			assert.strictEqual(
				await child.shell.requestShellAction(
					HucodeHostedShellAction.AddProject
				),
				HucodeHostedShellOperationOutcome.Rejected
			);
			assert.strictEqual(
				await child.shell.navigateToFolder({
					folderUri: URI.file('/tmp/stolen').toJSON(),
				}),
				HucodeHostedShellOperationOutcome.Rejected
			);
			assert.deepStrictEqual(commandCalls, []);
			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(
				state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId)?.worktreePath,
				'/tmp/current-active'
			);
		});

	test('only one hosted reopen owns a concurrent close', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/current-reopen',
			'project'
		);
		assert.ok(opened.activeInstanceId);
		const child = connectCurrentChild(
			browser,
			surface,
			opened.activeInstanceId
		);
		const prepareGate = new DeferredPromise<boolean>();
		child.workbench.prepareUnloadResult = prepareGate.p;

		const first = child.shell.reopenSelfInNormalWindow();
		await waitFor(
			() => child.workbench.prepareUnloadCalls === 1,
			'expected the first hosted reopen to begin unloading'
		);
		const second = child.shell.reopenSelfInNormalWindow();
		assert.strictEqual(
			await second,
			HucodeHostedShellOperationOutcome.Superseded
		);
		await prepareGate.complete(true);

		assert.strictEqual(
			await first,
			HucodeHostedShellOperationOutcome.Accepted
		);
		assert.strictEqual(browser.openedUrls.length, 1);
		assert.strictEqual(child.workbench.prepareUnloadCalls, 1);
	});

	test('supersedes hosted navigation hidden during folder preflight',
		async () => {
			const preflightStarted = new DeferredPromise<void>();
			const preflight = new DeferredPromise<boolean>();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{
					async exists(path) {
						if (path === '/tmp/preflight-target') {
							await preflightStarted.complete();
							return preflight.p;
						}
						return true;
					},
				}
			);
			const caller = await service.openWorkspace(
				browser.windowId,
				'/tmp/preflight-caller'
			);
			assert.ok(caller.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				caller.activeInstanceId
			);
			const navigation = child.shell.navigateToFolder({
				folderUri: URI.file('/tmp/preflight-target').toJSON(),
			});
			await preflightStarted.p;
			await service.openWorkspace(browser.windowId, '/tmp/newer-target');
			await preflight.complete(true);

			assert.strictEqual(
				await navigation,
				HucodeHostedShellOperationOutcome.Superseded
			);
			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(
				state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId)?.worktreePath,
				'/tmp/newer-target'
			);
			assert.strictEqual(state.instances.some(instance =>
				instance.worktreePath === '/tmp/preflight-target'), false);
			assert.strictEqual(state.retainedWorkbenches?.some(record =>
				URI.revive(record.folderUri).fsPath === '/tmp/preflight-target'), false);
			assert.strictEqual(Array.from(
				surface.querySelectorAll<HTMLIFrameElement>('iframe')
			).some(iframe => new URL(iframe.src).searchParams.get('folder') ===
				'/tmp/preflight-target'), false);
		});

	test('reuses a loaded hosted navigation target without folder preflight',
		async () => {
			const checkedPaths: string[] = [];
			let folderProviderAvailable = true;
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{
					async exists(path) {
						checkedPaths.push(path);
						if (!folderProviderAvailable) {
							throw new Error('provider unavailable');
						}
						return true;
					},
				}
			);
			await service.openWorkspace(browser.windowId, '/tmp/loaded-target');
			const caller = await service.openWorkspace(
				browser.windowId,
				'/tmp/loaded-caller'
			);
			assert.ok(caller.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				caller.activeInstanceId
			);
			const checksBeforeNavigation = checkedPaths.length;
			folderProviderAvailable = false;

			assert.strictEqual(await child.shell.navigateToFolder({
				folderUri: URI.file('/tmp/loaded-target').toJSON(),
			}), HucodeHostedShellOperationOutcome.Accepted);
			assert.strictEqual(checkedPaths.length, checksBeforeNavigation);
			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(
				state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId)?.worktreePath,
				'/tmp/loaded-target'
			);
		});

	test('uses canonical catalog path for case-insensitive hosted navigation',
		async () => {
			const canonicalPath = '/tmp/Canonical-Target';
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					async getProjects() {
						return [navigationProjectRecord(
							'canonical-project',
							canonicalPath
						)];
					},
					async setLastActiveWorktree() { },
				},
				false
			);
			const caller = await service.openWorkspace(
				browser.windowId,
				'/tmp/canonical-caller'
			);
			assert.ok(caller.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				caller.activeInstanceId
			);

			assert.strictEqual(await child.shell.navigateToFolder({
				folderUri: URI.file('/TMP/CANONICAL-TARGET').toJSON(),
			}), HucodeHostedShellOperationOutcome.Accepted);
			const state = await service.getWindowState(browser.windowId);
			const active = state.instances.find(instance =>
				instance.instanceId === state.activeInstanceId);
			assert.deepStrictEqual({
				path: active?.worktreePath,
				projectId: active?.projectId,
			}, {
				path: canonicalPath,
				projectId: 'canonical-project',
			});
		});

	test('keeps authoritative project ownership when MRU persistence fails',
		async () => {
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				undefined,
				undefined,
				undefined,
				{
					async getProjects() {
						return [navigationProjectRecord(
							'authoritative-project',
							'/tmp/project-target'
						)];
					},
					async setLastActiveWorktree() {
						throw new Error('persistence unavailable');
					},
				}
			);
			const caller = await service.openWorkspace(
				browser.windowId,
				'/tmp/project-caller'
			);
			assert.ok(caller.activeInstanceId);
			const child = connectCurrentChild(
				browser,
				surface,
				caller.activeInstanceId
			);

			assert.strictEqual(await child.shell.navigateToFolder({
				folderUri: URI.file('/tmp/project-target').toJSON(),
			}), HucodeHostedShellOperationOutcome.Accepted);
			const state = await service.getWindowState(browser.windowId);
			const active = state.instances.find(instance =>
				instance.instanceId === state.activeInstanceId);
			assert.deepStrictEqual({
				path: active?.worktreePath,
				projectId: active?.projectId,
			}, {
				path: '/tmp/project-target',
				projectId: 'authoritative-project',
			});
		});

	test('keeps a reconnected workbench after an old capability close',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/reconnected-during-capability-close'
			);
			assert.ok(opened.activeInstanceId);
			const oldChild = connectCurrentChild(
				browser,
				surface,
				opened.activeInstanceId
			);
			const prepareStarted = new DeferredPromise<void>();
			const prepareGate = new DeferredPromise<boolean>();
			oldChild.workbench.onPrepareUnload = () => {
				void prepareStarted.complete();
			};
			oldChild.workbench.prepareUnloadResult = prepareGate.p;

			// The old document is gone after reconnection. Its retained test
			// client need not receive a reply, but its admitted operation must
			// not commit against the replacement document.
			void oldChild.shell.closeSelf().catch(() => undefined);
			await prepareStarted.p;
			const replacement = connectCurrentChild(
				browser,
				surface,
				opened.activeInstanceId
			);
			await prepareGate.complete(true);
			await new Promise<void>(resolve => setTimeout(resolve, 0));

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(
				state.instances.map(instance => instance.instanceId),
				[opened.activeInstanceId]
			);
			assert.strictEqual(oldChild.workbench.commitUnloadCalls, 0);
			assert.strictEqual((await replacement.shell.getState()).available, true);
		});

	test('keeps a reconnected workbench after a stale hosted close',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/reconnected-during-legacy-close'
			);
			assert.ok(opened.activeInstanceId);
			const oldChild = connectChild(
				browser,
				surface,
				opened.activeInstanceId
			);
			const prepareStarted = new DeferredPromise<void>();
			const prepareGate = new DeferredPromise<boolean>();
			oldChild.workbench.onPrepareUnload = () => {
				void prepareStarted.complete();
			};
			oldChild.workbench.prepareUnloadResult = prepareGate.p;

			void oldChild.shell.closeSelf().catch(() => undefined);
			await prepareStarted.p;
			const replacement = connectChild(
				browser,
				surface,
				opened.activeInstanceId
			);
			await prepareGate.complete(true);
			await new Promise<void>(resolve => setTimeout(resolve, 0));

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(
				state.instances.map(instance => instance.instanceId),
				[opened.activeInstanceId]
			);
			assert.strictEqual(oldChild.workbench.commitUnloadCalls, 0);
			assert.strictEqual((await replacement.shell.getState()).available, true);
		});

	test('fails closed on an explicit hosted capability mismatch', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/mismatched-child'
		);
		assert.ok(opened.activeInstanceId);
		markHostedCapabilityReady(
			browser,
			surface,
			opened.activeInstanceId,
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION + 1
		);
		assert.deepStrictEqual(browser.portMessages, []);
	});

	test('blocks hosted workbenches with missing or mismatched build identity',
		async () => {
			for (const readyBuildIdentity of ['none', 'stable-different'] as const) {
				const browser = new FakeBrowserAdapter();
				const { service, surface } = createService(browser);
				const opened = await service.openWorkspace(
					browser.windowId,
					`/tmp/${readyBuildIdentity}-build-child`
				);
				assert.ok(opened.activeInstanceId);
				markHostedCapabilityReady(
					browser,
					surface,
					opened.activeInstanceId,
					HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
					HUCODE_HOSTED_SHELL_CAPABILITIES,
					undefined,
					readyBuildIdentity
				);
				markHostedCapabilityReady(
					browser,
					surface,
					opened.activeInstanceId,
					HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
					HUCODE_HOSTED_SHELL_CAPABILITIES,
					undefined,
					readyBuildIdentity
				);
				assert.deepStrictEqual(browser.portMessages, []);
				assert.strictEqual(browser.versionMismatchCount, 1);
				service.dispose();
			}
		});

	test('does not block malformed or unauthenticated Ready traffic', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/untrusted-build-child'
		);
		assert.ok(opened.activeInstanceId);
		const iframe = getIframe(surface, opened.activeInstanceId);
		const mismatch = {
			type: HucodeOmniWebChildMessageType.Ready,
			instanceId: opened.activeInstanceId,
			connectionBootstrap: { id: 'document-a', attempt: 1 },
			buildIdentity: 'stable-different',
			hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
		};
		browser.emitMessage(mismatch, null);
		browser.emitMessage({ ...mismatch, instanceId: 'other-instance' },
			iframe.contentWindow);
		browser.emitMessage({ ...mismatch, buildIdentity: 42 },
			iframe.contentWindow);
		assert.strictEqual(browser.versionMismatchCount, 0);

		markReady(browser, surface, opened.activeInstanceId);
		assert.strictEqual(browser.portMessages.length, 1);
	});

	test('deduplicates attempts per bootstrap document and accepts a new one',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/bootstrap-attempt-child'
			);
			assert.ok(opened.activeInstanceId);
			markHostedCapabilityReady(
				browser,
				surface,
				opened.activeInstanceId,
				HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				HUCODE_HOSTED_SHELL_CAPABILITIES,
				{ id: 'document-a', attempt: 2 }
			);
			assert.deepStrictEqual(
				browser.portMessages.at(-1)?.connectionBootstrap,
				{ id: 'document-a', attempt: 2 }
			);
			const count = browser.portMessages.length;
			markHostedCapabilityReady(
				browser,
				surface,
				opened.activeInstanceId,
				HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				HUCODE_HOSTED_SHELL_CAPABILITIES,
				{ id: 'document-a', attempt: 1 }
			);
			assert.strictEqual(browser.portMessages.length, count);

			markHostedCapabilityReady(
				browser,
				surface,
				opened.activeInstanceId,
				HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				HUCODE_HOSTED_SHELL_CAPABILITIES,
				{ id: 'document-b', attempt: 1 }
			);
			assert.strictEqual(browser.portMessages.length, count + 1);
			assert.deepStrictEqual(
				browser.portMessages.at(-1)?.connectionBootstrap,
				{ id: 'document-b', attempt: 1 }
			);

			markHostedCapabilityReady(
				browser,
				surface,
				opened.activeInstanceId,
				HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				HUCODE_HOSTED_SHELL_CAPABILITIES,
				{ id: 'document-a', attempt: 3 }
			);
			assert.strictEqual(browser.portMessages.length, count + 1);
			assert.deepStrictEqual(
				browser.portMessages.at(-1)?.connectionBootstrap,
				{ id: 'document-b', attempt: 1 }
			);
		});

	test('rejects attempt-only and missing-capability Ready messages', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/attempt-only-bootstrap-child'
		);
		assert.ok(opened.activeInstanceId);
		postMessage(browser, surface, opened.activeInstanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionAttempt: 2,
			hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
		});
		postMessage(browser, surface, opened.activeInstanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: { id: 'document-a', attempt: 1 },
		});
		assert.deepStrictEqual(browser.portMessages, []);
	});

	test('rejects partial and mixed current bootstrap metadata', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/invalid-bootstrap-child'
		);
		assert.ok(opened.activeInstanceId);

		postMessage(browser, surface, opened.activeInstanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: { id: 'document-a' },
		});
		postMessage(browser, surface, opened.activeInstanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: null,
		});
		postMessage(browser, surface, opened.activeInstanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
			connectionBootstrap: { id: 'document-a', attempt: 1 },
			connectionAttempt: 1,
		});
		assert.deepStrictEqual(browser.portMessages, []);

		markHostedCapabilityReady(
			browser,
			surface,
			opened.activeInstanceId,
			HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
			HUCODE_HOSTED_SHELL_CAPABILITIES,
			{ id: 'document-a', attempt: 1 }
		);
		assert.strictEqual(browser.portMessages.length, 1);
	});

	test('closes the requested instance through the shell channel', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const firstState = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree-one',
			'project'
		);
		const firstInstanceId = firstState.instances[0].instanceId;
		const firstChild = connectChild(browser, surface, firstInstanceId);
		await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree-two',
			'project'
		);

		await firstChild.shell.closeSelf();

		const state = await service.getWindowState(windowId);
		assert.deepStrictEqual({
			remaining: state.instances.map(instance => instance.worktreePath),
			unloads: firstChild.workbench.prepareUnloadCalls,
		}, {
			remaining: ['/tmp/hucode-worktree-two'],
			unloads: 1,
		});
	});

	test('keeps the hosted iframe when the workbench vetoes unload', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		const child = connectChild(browser, surface, instanceId);
		child.workbench.prepareUnloadResult = false;

		const vetoedState = await service.closeWorkspace(windowId, instanceId);
		assert.deepStrictEqual({
			instanceIds: vetoedState.instances.map(
				instance => instance.instanceId
			),
			iframeConnected: getIframe(surface, instanceId).isConnected,
		}, {
			instanceIds: [instanceId],
			iframeConnected: true,
		});

		child.workbench.prepareUnloadResult = true;
		const closedState = await service.closeWorkspace(windowId, instanceId);
		assert.strictEqual(closedState.instances.length, 0);
	});

	test('keeps the hosted iframe when unload preparation times out',
		async () => {
			const browser = new ZeroDelayBrowserAdapter();
			const { service, surface } = createService(browser);
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			child.workbench.prepareUnloadResult = new Promise<boolean>(
				() => { }
			);

			const timedOutState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual({
				instanceIds: timedOutState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				commitCalls: 0,
			});
		});

	test('removes the hosted iframe when the unload commit times out',
		async () => {
			const browser = new CollapsibleTimeoutBrowserAdapter();
			const { service, surface } = createService(browser);
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			// Preparation answers normally; only the commit runs out of time.
			child.workbench.onPrepareUnload = () => {
				browser.collapseTimeouts = true;
			};
			const commitGate = new DeferredPromise<void>();
			child.workbench.commitUnloadGate = commitGate.p;

			const timedOutState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			// The workbench was mid-commit when the shell gave up on it.
			// Letting it finish shows what the shell would be wrapping in a
			// live-looking iframe if a commit timeout kept the instance.
			await commitGate.complete();
			const committed = await child.workbench.commitUnloadSettled.p;

			assert.deepStrictEqual({
				instanceIds: timedOutState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
				committed,
				didShutdown: child.events.didShutdown,
			}, {
				instanceIds: [],
				iframeConnected: false,
				prepareCalls: 1,
				commitCalls: 1,
				committed: true,
				didShutdown: 1,
			});
		});

	test('keeps the hosted iframe when the workbench refuses the commit',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			// An answered refusal is not a timeout: the workbench is still
			// running and said so, so the close must not proceed.
			child.workbench.commitUnloadResult = false;

			const refusedState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual({
				instanceIds: refusedState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				prepareCalls: 1,
				commitCalls: 1,
			});
		});

	test('removes the hosted iframe when the unload commit connection fails',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			// A lost reply says nothing about whether the workbench shut
			// down, and the commit is irreversible and already sent.
			child.workbench.commitUnloadRejects = true;

			const closedState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual({
				instanceIds: closedState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [],
				iframeConnected: false,
				commitCalls: 1,
			});
		});

	// Characterization, not regression: this held before the commit phase
	// learned to fail open, and its job is to fail if the two phases are ever
	// made to agree.
	test('keeps the hosted iframe when the unload preparation connection fails',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			// Nothing is committed yet, so an unknown answer must protect
			// the workbench rather than discard it.
			child.workbench.prepareUnloadRejects = true;

			const keptState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual({
				instanceIds: keptState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				commitCalls: 0,
			});
		});

	test('does not park a dormant record over a live replacement workbench',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const opened = await service.openWorkspace(
				windowId,
				'/tmp/replaced-mid-unload',
				'project'
			);
			const instanceId = opened.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			const commitGate = new DeferredPromise<boolean>();
			child.workbench.commitUnloadResult = commitGate.p;

			const suspending = service.suspendWorkspace(windowId, instanceId);
			await waitFor(
				() => child.workbench.commitUnloadCalls === 1,
				'expected the unload commit to be in flight'
			);

			// The workbench crashes and is reopened while its commit is
			// still outstanding, so a live replacement owns the path by the
			// time the suspend gets its answer.
			await crashConnectedInstance(
				service,
				child.workbench,
				windowId,
				instanceId
			);
			const reopened = await service.openWorkspace(
				windowId,
				'/tmp/replaced-mid-unload',
				'project'
			);
			const replacementId = reopened.activeInstanceId;
			assert.ok(replacementId);
			assert.notStrictEqual(replacementId, instanceId);

			await commitGate.complete(true);
			await suspending;

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instanceIds: finalState.instances.map(
					instance => instance.instanceId
				),
				replacementConnected: isIframeConnected(surface, replacementId),
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instanceIds: [replacementId],
				replacementConnected: true,
				iframes: 1,
			});
		});

	test('removes a legacy hosted workbench that has no commit phase',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLegacyChild(browser, surface, instanceId);

			const closedState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual({
				instanceIds: closedState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
				shutDown: child.workbench.shutDown,
			}, {
				instanceIds: [],
				iframeConnected: false,
				prepareCalls: 1,
				shutDown: true,
			});
		});

	test('routes current workbenches through distinct prepare and commit calls',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/current-protocol-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);

			const closedState = await service.closeWorkspace(
				windowId,
				instanceId
			);

			assert.deepStrictEqual({
				instanceIds: closedState.instances.map(
					instance => instance.instanceId
				),
				legacyPrepareCalls:
					child.workbench.legacyPrepareUnloadCalls,
				prepareForCommitCalls:
					child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
				phases: child.workbench.unloadPhases,
			}, {
				instanceIds: [],
				legacyPrepareCalls: 0,
				prepareForCommitCalls: 1,
				commitCalls: 1,
				phases: ['prepare', 'commit'],
			});
		});

	test('keeps a workbench whose preparation lands after its timeout',
		async () => {
			const browser = new CollapsibleTimeoutBrowserAdapter();
			browser.collapseTimeouts = true;
			const { service, surface, logService } = createService(browser);
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			const preparation = new DeferredPromise<boolean>();
			child.workbench.prepareUnloadResult = preparation.p;

			const timedOutState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			// The preparation cannot be cancelled, so it lands late having
			// already run the child's shutdown listeners. It must not read
			// as permission to remove a workbench the shell decided to keep.
			await preparation.complete(true);
			await waitFor(
				() => logService.warnings.some(
					warning => warning.includes('after the shell gave up')
				),
				'expected the late preparation to be reported'
			);
			const settledState = await service.getWindowState(windowId);

			assert.deepStrictEqual({
				timedOut: timedOutState.instances.map(
					instance => instance.instanceId
				),
				settled: settledState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				commitCalls: child.workbench.commitUnloadCalls,
				lateWarnings: logService.warnings.filter(
					warning => warning.includes('after the shell gave up')
				).length,
			}, {
				timedOut: [instanceId],
				settled: [instanceId],
				iframeConnected: true,
				commitCalls: 0,
				lateWarnings: 1,
			});
		});

	test('removes a legacy workbench when its shutdown lands after timeout',
		async () => {
			const browser = new CollapsibleTimeoutBrowserAdapter();
			browser.collapseTimeouts = true;
			const { service, surface } = createService(browser);
			const windowId = browser.windowId;
			const opened = await service.openWorkspace(
				windowId,
				'/tmp/late-legacy-unload',
				'project'
			);
			const instanceId = opened.instances[0].instanceId;
			const child = connectLegacyChild(browser, surface, instanceId);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			const timedOutState = await service.closeWorkspace(
				windowId,
				instanceId
			);
			assert.deepStrictEqual(
				timedOutState.instances.map(instance => instance.instanceId),
				[instanceId]
			);

			await prepareGate.complete();
			await waitFor(
				async () => !(await service.getWindowState(windowId))
					.instances.some(instance =>
						instance.instanceId === instanceId
					),
				'expected late legacy shutdown to remove its dead iframe'
			);

			assert.deepStrictEqual({
				instanceIds: (await service.getWindowState(windowId)).instances
					.map(instance => instance.instanceId),
				iframeConnected: isIframeConnected(surface, instanceId),
				shutDown: child.workbench.shutDown,
			}, {
				instanceIds: [],
				iframeConnected: false,
				shutDown: true,
			});
		});

	test('keeps a timed-out legacy close stronger than a later suspend',
		async () => {
			const browser = new CollapsibleTimeoutBrowserAdapter();
			browser.collapseTimeouts = true;
			const { service, surface } = createService(browser);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/late-legacy-close-then-suspend').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectLegacyChild(browser, surface, instanceId);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			await service.closeWorkspace(browser.windowId, instanceId);
			await service.suspendWorkspace(browser.windowId, instanceId);
			await prepareGate.complete();
			await waitFor(
				async () => !(await service.getWindowState(browser.windowId))
					.instances.some(instance =>
						instance.instanceId === instanceId
					),
				'expected the earlier legacy close disposition to win'
			);
			const settled = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				instanceIds: settled.instances.map(
					instance => instance.instanceId
				),
				desiredState:
					settled.retainedWorkbenches?.[0].desiredState,
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
			}, {
				instanceIds: [],
				desiredState: 'unloaded',
				iframeConnected: false,
				prepareCalls: 1,
			});
		});

	test('serializes timed-out legacy unloads and keeps the strongest request',
		async () => {
			const browser = new CollapsibleTimeoutBrowserAdapter();
			browser.collapseTimeouts = true;
			const { service, surface } = createService(browser);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/late-legacy-strongest-middle').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			const workbenchId = opened.retainedWorkbenches?.[0].id;
			assert.ok(instanceId);
			assert.ok(workbenchId);
			const child = connectLegacyChild(browser, surface, instanceId);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			await service.closeWorkspace(browser.windowId, instanceId);
			await child.workbench.prepareUnloadStarted.p;
			await service.dismissRetainedWorkbench(
				browser.windowId,
				workbenchId
			);
			await service.suspendWorkspace(browser.windowId, instanceId);

			assert.strictEqual(child.workbench.prepareUnloadCalls, 1);

			await prepareGate.complete();
			await waitFor(
				async () => !(await service.getWindowState(browser.windowId))
					.instances.some(instance =>
						instance.instanceId === instanceId
					),
				'expected the serialized legacy shutdown to remove its iframe'
			);
			const settled = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				instanceIds: settled.instances.map(
					instance => instance.instanceId
				),
				retained: settled.retainedWorkbenches?.length,
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
			}, {
				instanceIds: [],
				retained: 0,
				iframeConnected: false,
				prepareCalls: 1,
			});
		});

	test('keeps a reconnected workbench after an old legacy shutdown reply',
		async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface, logService } = createService(browser);
			const windowId = browser.windowId;
			const opened = await service.openWorkspace(
				windowId,
				'/tmp/reconnected-after-legacy-timeout',
				'project'
			);
			const instanceId = opened.instances[0].instanceId;
			const legacyChild = connectLegacyChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			legacyChild.workbench.prepareUnloadGate = prepareGate.p;

			const closing = service.closeWorkspace(windowId, instanceId);
			await legacyChild.workbench.prepareUnloadStarted.p;
			browser.expireTimeouts(5000);
			await closing;

			const reconnectedChild = connectChild(
				browser,
				surface,
				instanceId
			);
			await prepareGate.complete();
			await waitFor(
				() => logService.warnings.some(warning =>
					warning.includes('after the shell gave up')
				),
				'expected old legacy shutdown reply to settle'
			);
			const settledState = await service.getWindowState(windowId);
			browser.expireTimeouts(0);

			assert.deepStrictEqual({
				instanceIds: settledState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				legacyShutDown: legacyChild.workbench.shutDown,
				reconnectedCommands:
					reconnectedChild.workbench.commands.length,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				legacyShutDown: true,
				reconnectedCommands: 0,
			});
		});

	test('does not leave a dormant record when a close joins a suspend',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const opened = await service.retainAndOpenWorkbench(
				windowId,
				URI.file('/tmp/race-suspend-first').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			// The suspend owns the handshake and the close joins it, so the
			// weaker request is the one holding the claim.
			const suspending = service.suspendWorkspace(windowId, instanceId);
			await child.workbench.prepareUnloadStarted.p;
			const closing = service.closeWorkspace(windowId, instanceId);
			await prepareGate.complete();
			await Promise.all([suspending, closing]);

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instanceStates: finalState.instances.map(
					instance => instance.state
				),
				desiredState: finalState.retainedWorkbenches?.[0].desiredState,
				beforeShutdown: child.events.beforeShutdown,
			}, {
				instanceStates: [],
				desiredState: 'unloaded',
				beforeShutdown: 1,
			});
		});

	test('does not leave a dormant record when a suspend joins a dismiss',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const opened = await service.retainAndOpenWorkbench(
				windowId,
				URI.file('/tmp/race-dismiss-first').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			const workbenchId = opened.retainedWorkbenches?.[0].id;
			assert.ok(instanceId);
			assert.ok(workbenchId);
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			const dismissing = service.dismissRetainedWorkbench(
				windowId,
				workbenchId
			);
			await child.workbench.prepareUnloadStarted.p;
			const suspending = service.suspendWorkspace(windowId, instanceId);
			await prepareGate.complete();
			await Promise.all([dismissing, suspending]);

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instanceStates: finalState.instances.map(
					instance => instance.state
				),
				retained: finalState.retainedWorkbenches?.length,
				beforeShutdown: child.events.beforeShutdown,
			}, {
				instanceStates: [],
				retained: 0,
				beforeShutdown: 1,
			});
		});

	test('removes a superseded legacy workbench that already shut itself down',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/legacy-superseded',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLegacyChild(browser, surface, instanceId);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			const closing = service.closeWorkspace(windowId, instanceId);
			await child.workbench.prepareUnloadStarted.p;
			// Reactivating a two-phase workbench here abandons the unload and
			// leaves it running. A workbench of this vintage has already shut
			// down inside its preparation and cannot be brought back, so the
			// same reactivation must not strand its dead iframe.
			await service.openWorkspace(
				windowId,
				'/tmp/legacy-superseded',
				'project'
			);
			await prepareGate.complete();
			await closing;

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instanceIds: finalState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				shutDown: child.workbench.shutDown,
			}, {
				instanceIds: [],
				iframeConnected: false,
				shutDown: true,
			});
		});

	test('shares one unload handshake across concurrent close requests',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			const first = service.closeWorkspace(windowId, instanceId);
			const second = service.closeWorkspace(windowId, instanceId);
			await child.workbench.prepareUnloadStarted.p;
			await prepareGate.complete();
			await Promise.all([first, second]);

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instances: finalState.instances.length,
				prepareCalls: child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
				beforeShutdown: child.events.beforeShutdown,
				didShutdown: child.events.didShutdown,
			}, {
				instances: 0,
				prepareCalls: 1,
				commitCalls: 1,
				beforeShutdown: 1,
				didShutdown: 1,
			});
		});

	test('does not leave a dormant record for a concurrently closed workbench',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const opened = await service.retainAndOpenWorkbench(
				windowId,
				URI.file('/tmp/race-close-suspend').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			// The close owns the handshake and the suspend joins it while
			// the workbench is still registered.
			const closing = service.closeWorkspace(windowId, instanceId);
			await child.workbench.prepareUnloadStarted.p;
			const suspending = service.suspendWorkspace(windowId, instanceId);
			await prepareGate.complete();
			await Promise.all([closing, suspending]);

			const finalState = await service.getWindowState(windowId);
			assert.deepStrictEqual({
				instanceStates: finalState.instances.map(
					instance => instance.state
				),
				desiredState: finalState.retainedWorkbenches?.[0].desiredState,
				beforeShutdown: child.events.beforeShutdown,
			}, {
				instanceStates: [],
				desiredState: 'unloaded',
				beforeShutdown: 1,
			});
		});

	test('keeps the hosted workbench when a shutdown listener vetoes',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			disposables.add(child.lifecycleService.onBeforeShutdown(event => {
				event.veto(true, 'test.unsavedWorkingCopy');
			}));

			const vetoedState = await service.closeWorkspace(
				windowId,
				instanceId
			);

			assert.deepStrictEqual({
				instanceIds: vetoedState.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				prepareCalls: child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				prepareCalls: 1,
				commitCalls: 0,
			});
		});

	test('leaves a vetoing hosted workbench running and interactive',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			disposables.add(child.lifecycleService.onBeforeShutdown(event => {
				event.veto(true, 'test.unsavedWorkingCopy');
			}));

			await service.closeWorkspace(windowId, instanceId);
			const responded = await service.runActionInWorkspace(windowId, {
				id: 'test.command',
				from: 'menu',
			});

			assert.deepStrictEqual({
				responded,
				willShutdown: child.events.willShutdown,
				didShutdown: child.events.didShutdown,
				lifecycleWillShutdown: child.lifecycleService.willShutdown,
			}, {
				responded: true,
				willShutdown: 0,
				didShutdown: 0,
				lifecycleWillShutdown: false,
			});
		});

	test('does not shut down a workbench reactivated between unload phases',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/reactivated').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			const workbenchId = opened.retainedWorkbenches?.[0].id;
			assert.ok(instanceId);
			assert.ok(workbenchId);
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);
			const prepareGate = new DeferredPromise<void>();
			child.workbench.prepareUnloadGate = prepareGate.p;

			const unloading = service.unloadRetainedWorkbench(
				browser.windowId,
				workbenchId
			);
			await child.workbench.prepareUnloadStarted.p;
			await service.openWorkspace(browser.windowId, '/tmp/reactivated');
			await prepareGate.complete();
			await unloading;

			const responded = await service.runActionInWorkspace(
				browser.windowId,
				{ id: 'test.command', from: 'menu' }
			);
			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instanceIds: state.instances.map(
					instance => instance.instanceId
				),
				iframeConnected: isIframeConnected(surface, instanceId),
				commitCalls: child.workbench.commitUnloadCalls,
				willShutdown: child.events.willShutdown,
				responded,
			}, {
				instanceIds: [instanceId],
				iframeConnected: true,
				commitCalls: 0,
				willShutdown: 0,
				responded: true,
			});
		});

	test('does not supersede a prepared unload on routine active iframe focus',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/routine-focus',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);
			const prepareStarted = new DeferredPromise<void>();
			const releasePreparation = new DeferredPromise<boolean>();
			child.workbench.onPrepareUnload = () => {
				if (!prepareStarted.isSettled) {
					void prepareStarted.complete();
				}
			};
			child.workbench.prepareUnloadResult = releasePreparation.p;

			const closing = service.closeWorkspace(
				browser.windowId,
				instanceId
			);
			await prepareStarted.p;
			markFocused(browser, surface, instanceId);
			await releasePreparation.complete(true);
			await closing;

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instanceIds: state.instances.map(instance =>
					instance.instanceId
				),
				commitCalls: child.workbench.commitUnloadCalls,
			}, {
				instanceIds: [],
				commitCalls: 1,
			});
		});

	test('shuts a hosted workbench down exactly once on a successful unload',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectLifecycleBackedChild(
				browser,
				surface,
				instanceId
			);

			const closedState = await service.closeWorkspace(
				windowId,
				instanceId
			);

			assert.deepStrictEqual({
				instances: closedState.instances.length,
				prepareCalls: child.workbench.prepareUnloadCalls,
				commitCalls: child.workbench.commitUnloadCalls,
				beforeShutdown: child.events.beforeShutdown,
				willShutdown: child.events.willShutdown,
				didShutdown: child.events.didShutdown,
			}, {
				instances: 0,
				prepareCalls: 1,
				commitCalls: 1,
				beforeShutdown: 1,
				willShutdown: 1,
				didShutdown: 1,
			});
		});

	test('suspends active project workspace and activates next MRU', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const first = await service.openWorkspace(
			windowId,
			'/tmp/suspend-project-one',
			'project-one'
		);
		const firstInstanceId = first.activeInstanceId;
		assert.ok(firstInstanceId);
		connectChild(browser, surface, firstInstanceId);
		const second = await service.openWorkspace(
			windowId,
			'/tmp/suspend-project-two',
			'project-two'
		);
		const secondInstanceId = second.activeInstanceId;
		assert.ok(secondInstanceId);
		const secondChild = connectChild(browser, surface, secondInstanceId);
		const secondIframe = getIframe(surface, secondInstanceId);
		const emitted: IHucodeHostedWorkspaceState[] = [];
		const listener = service.onDidChangeWindowState(change => {
			emitted.push(change.state);
		});

		const suspended = await service.suspendWorkspace(
			windowId,
			secondInstanceId
		);
		listener.dispose();

		assert.deepStrictEqual({
			activePath: suspended.instances.find(instance =>
				instance.instanceId === suspended.activeInstanceId
			)?.worktreePath,
			states: suspended.instances.map(instance => ({
				path: instance.worktreePath,
				state: instance.state,
			})),
			unloads: secondChild.workbench.prepareUnloadCalls,
			oldIframeConnected: secondIframe.isConnected,
		}, {
			activePath: '/tmp/suspend-project-one',
			states: [
				{ path: '/tmp/suspend-project-one', state: 'active' },
				{ path: '/tmp/suspend-project-two', state: 'dormant' },
			],
			unloads: 1,
			oldIframeConnected: false,
		});
		assert.ok(emitted.every(state =>
			state.instances.every(instance => instance.state !== 'unloaded')
		));
	});

	test('suspends loaded retained workbench without unloading its record',
		async () => {
			const { service, surface, browser } = createService();
			const retained = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/suspend-retained').toJSON()
			);
			const retainedInstanceId = retained.activeInstanceId;
			assert.ok(retainedInstanceId);
			connectChild(browser, surface, retainedInstanceId);
			const project = await service.openWorkspace(
				browser.windowId,
				'/tmp/suspend-retained-project',
				'project'
			);
			assert.ok(project.activeInstanceId);
			connectChild(browser, surface, project.activeInstanceId);

			const suspended = await service.suspendWorkspace(
				browser.windowId,
				retainedInstanceId
			);

			assert.deepStrictEqual({
				activePath: suspended.instances.find(instance =>
					instance.instanceId === suspended.activeInstanceId
				)?.worktreePath,
				retainedState: suspended.instances.find(instance =>
					instance.worktreePath === '/tmp/suspend-retained'
				)?.state,
				desiredState:
					suspended.retainedWorkbenches?.[0].desiredState,
			}, {
				activePath: '/tmp/suspend-retained-project',
				retainedState: 'dormant',
				desiredState: 'loaded',
			});
		}
	);

	test('preserves active workbench when suspension is vetoed', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/suspend-veto').toJSON()
		);
		const instanceId = opened.activeInstanceId;
		assert.ok(instanceId);
		const child = connectChild(browser, surface, instanceId);
		child.workbench.prepareUnloadResult = false;

		const state = await service.suspendWorkspace(
			browser.windowId,
			instanceId
		);

		assert.deepStrictEqual({
			activeInstanceId: state.activeInstanceId,
			state: state.instances[0].state,
			desiredState: state.retainedWorkbenches?.[0].desiredState,
			iframeConnected: getIframe(surface, instanceId).isConnected,
		}, {
			activeInstanceId: instanceId,
			state: 'active',
			desiredState: 'loaded',
			iframeConnected: true,
		});
	});

	test('does not carry a vetoed close disposition into a later suspend',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/suspend-after-vetoed-close').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);
			child.workbench.prepareUnloadResult = false;

			await service.closeWorkspace(browser.windowId, instanceId);
			child.workbench.prepareUnloadResult = true;
			const suspended = await service.suspendWorkspace(
				browser.windowId,
				instanceId
			);

			assert.deepStrictEqual({
				instanceState: suspended.instances.find(instance =>
					instance.worktreePath ===
					'/tmp/suspend-after-vetoed-close'
				)?.state,
				desiredState:
					suspended.retainedWorkbenches?.[0].desiredState,
				iframeConnected: isIframeConnected(surface, instanceId),
			}, {
				instanceState: 'dormant',
				desiredState: 'loaded',
				iframeConnected: false,
			});
		});

	test('ignores unknown, loading, and dormant suspension targets', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/suspend-guards',
			'project'
		);
		const instanceId = opened.activeInstanceId;
		assert.ok(instanceId);
		const emitted: IHucodeHostedWorkspaceState[] = [];
		const listener = service.onDidChangeWindowState(change => {
			emitted.push(change.state);
		});

		await service.suspendWorkspace(browser.windowId, 'unknown-instance');
		const loadingGuard = await service.suspendWorkspace(
			browser.windowId,
			instanceId
		);

		assert.deepStrictEqual(loadingGuard, opened);
		assert.deepStrictEqual(emitted, []);

		const child = connectChild(browser, surface, instanceId);
		const dormantState = await service.suspendWorkspace(
			browser.windowId,
			instanceId
		);
		const dormantInstanceId = dormantState.instances[0].instanceId;
		const emissionsBeforeDormantGuard = emitted.length;

		const guardedState = await service.suspendWorkspace(
			browser.windowId,
			dormantInstanceId
		);
		listener.dispose();

		assert.deepStrictEqual(guardedState, dormantState);
		assert.strictEqual(
			emitted.length,
			emissionsBeforeDormantGuard
		);
		assert.strictEqual(child.workbench.prepareUnloadCalls, 1);
	});

	test('closes never-ready workbenches without an unload handshake', async () => {
		const { service, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		assert.strictEqual(state.instances[0].state, 'loading');

		const closedState = await service.closeWorkspace(windowId, instanceId);
		assert.strictEqual(closedState.instances.length, 0);
	});

	test('forwards workspace actions to the hosted workbench channel', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		const child = connectChild(browser, surface, instanceId);
		const contentFocusCalls = browser.contentFocusCalls;

		const ran = await service.runActionInWorkspace(windowId, {
			id: 'test.command',
			from: 'menu',
			args: ['payload'],
		});
		const copied = await service.runActionInWorkspace(windowId, {
			id: 'editor.action.clipboardCopyAction',
			from: 'menu',
		});

		assert.deepStrictEqual({
			ran,
			copied,
			commands: child.workbench.commands,
			contentFocusCalls: browser.contentFocusCalls - contentFocusCalls,
		}, {
			ran: true,
			copied: true,
			commands: [
				{ commandId: 'test.command', args: ['payload'] },
				{
					commandId: 'editor.action.clipboardCopyAction',
					args: [],
				},
			],
			contentFocusCalls: 1,
		});
	});

	test('does not retry a generic command after ambiguous delivery timeout',
		async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const logService = new RecordingLogService();
			const { service, surface } = createService(
				browser,
				undefined,
				'active',
				undefined,
				logService
			);
			const state = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);
			const commandResult = new DeferredPromise<boolean>();
			child.workbench.runCommandResult = commandResult.p;

			const forwarding = service.runActionInWorkspace(browser.windowId, {
				id: 'hucode.projectSwitcher.switchWorktree',
				from: 'menu',
			});
			await waitFor(
				() => child.workbench.commands.length === 1,
				'expected clipboard command delivery to start'
			);
			browser.expireTimeouts(5000);

			assert.strictEqual(await forwarding, true);
			assert.ok(logService.warnings.some(message =>
				message.includes('delivery is unconfirmed')
			));
			await commandResult.complete(false);
		});

	test('consumes rejected command delivery but declines explicit false',
		async () => {
			const logService = new RecordingLogService();
			const { service, surface, browser } = createService(
				undefined,
				undefined,
				'active',
				undefined,
				logService
			);
			const state = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.activeInstanceId;
			assert.ok(instanceId);
			const child = connectChild(browser, surface, instanceId);
			child.workbench.runCommandRejects = true;

			assert.strictEqual(await service.runActionInWorkspace(
				browser.windowId,
				{
					id: 'hucode.projectSwitcher.switchWorktree',
					from: 'menu',
				}
			), true);
			assert.ok(logService.warnings.some(message =>
				message.includes('delivery is unconfirmed')
			));

			child.workbench.runCommandRejects = false;
			child.workbench.runCommandResult = false;
			assert.strictEqual(await service.runActionInWorkspace(
				browser.windowId,
				{
					id: 'hucode.projectSwitcher.switchNextWorktree',
					from: 'menu',
				}
			), false);
		});

	test('recreates a crashed iframe when reopening the same worktree', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;

		const firstState = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const firstInstanceId = firstState.instances[0].instanceId;
		await crashInstance(
			service,
			browser,
			surface,
			windowId,
			firstInstanceId
		);

		const secondState = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);

		assert.strictEqual(secondState.instances.length, 1);
		assert.notStrictEqual(
			secondState.instances[0].instanceId,
			firstInstanceId
		);
		assert.strictEqual(secondState.instances[0].state, 'loading');
	});

	test('waits for the replacement document before completing reload',
		async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface } = createService(browser);
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const originalIframe = getIframe(surface, instanceId);
			connectChild(browser, surface, instanceId);
			markFocused(browser, surface, instanceId);
			const followingSibling = document.createElement('span');
			surface.appendChild(followingSibling);
			const originalAttributes = {
				className: originalIframe.className,
				instanceId: originalIframe.dataset.hucodeHostedInstanceId,
				src: originalIframe.src,
				title: originalIframe.title,
			};
			browser.focusedIframes.length = 0;
			browser.contentFocusedIframes.length = 0;

			await service.reloadWorkspace(windowId);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected the agreed reload to replace the iframe'
			);
			const loading = await service.getWindowState(windowId);
			assert.strictEqual(loading.instances[0].state, 'loading');
			const replacementIframe = getIframe(surface, instanceId);
			assert.strictEqual(replacementIframe.parentElement, surface);
			assert.strictEqual(replacementIframe.nextSibling, followingSibling);
			assert.deepStrictEqual({
				className: replacementIframe.className,
				instanceId: replacementIframe.dataset.hucodeHostedInstanceId,
				src: replacementIframe.src,
				title: replacementIframe.title,
			}, originalAttributes);
			assert.deepStrictEqual(browser.focusedIframes, [replacementIframe]);
			assert.deepStrictEqual(
				browser.contentFocusedIframes,
				[replacementIframe]
			);

			markReady(browser, surface, instanceId);
			const reloaded = await waitForInstanceState(
				service,
				windowId,
				instanceId,
				'active'
			);

			assert.strictEqual(reloaded.instances[0].state, 'active');
		});

	test('preserves a hidden iframe position while replacing it for reload',
		async () => {
			const { service, surface, browser } = createService();
			const first = await service.openWorkspace(
				browser.windowId,
				'/tmp/hidden-reload',
				'project'
			);
			const instanceId = first.activeInstanceId;
			assert.ok(instanceId);
			const child = connectCurrentChild(browser, surface, instanceId);
			await service.openWorkspace(
				browser.windowId,
				'/tmp/visible-workbench',
				'project'
			);
			const originalIframe = getIframe(surface, instanceId);
			const followingSibling = originalIframe.nextSibling;
			assert.strictEqual(originalIframe.classList.contains('hidden'), true);

			assert.strictEqual(
				await child.shell.reloadSelf(),
				HucodeHostedShellOperationOutcome.Accepted
			);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected hidden iframe replacement'
			);
			const replacement = getIframe(surface, instanceId);
			assert.strictEqual(replacement.parentElement, surface);
			assert.strictEqual(replacement.nextSibling, followingSibling);
			assert.strictEqual(replacement.classList.contains('hidden'), true);
			assert.strictEqual(
				(await service.getWindowState(browser.windowId)).instances.find(
					instance => instance.instanceId === instanceId
				)?.state,
				'loading'
			);
		});

	test('a reload by id reaches only that loaded workbench', async () => {
		const { service, surface, browser } = createService();
		const open = async (path: string) => {
			const state = await service.openWorkspace(browser.windowId, path);
			const instanceId = state.activeInstanceId!;
			connectCurrentChild(browser, surface, instanceId);
			return instanceId;
		};
		const background = await open('/tmp/background');
		const active = await open('/tmp/active');
		const original = [background, active].map(id => getIframe(surface, id));
		const replaced = () => [background, active].map(
			(id, index) => getIframe(surface, id) !== original[index]
		);
		const document = connectCurrentChild(browser, surface, background);
		await document.shell.publishUnsavedEdits!(true);

		await service.reloadWorkspace(browser.windowId, 'unknown');
		await timeout(0);
		const afterUnknown = replaced();
		await service.reloadWorkspace(browser.windowId, background);
		await waitFor(() => replaced()[0], 'expected the background reload');
		const replacement = getIframe(surface, background);
		// It is loading now, so another reload by id does nothing.
		await service.reloadWorkspace(browser.windowId, background);
		await timeout(0);
		const state = await service.getWindowState(browser.windowId);

		assert.deepStrictEqual({
			afterUnknown,
			afterBackground: replaced(),
			reloadedOnce: getIframe(surface, background) === replacement,
			activeInstanceId: state.activeInstanceId,
			reports: state.instances.map(instance => instance.hasUnsavedEdits),
		}, {
			afterUnknown: [false, false],
			afterBackground: [true, false],
			reloadedOnce: true,
			activeInstanceId: active,
			reports: [undefined, undefined],
		});
	});

	test('rejects Ready from the current iframe until reload replaces it',
		async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface } = createService(browser);
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/pre-swap-reload',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const originalIframe = getIframe(surface, instanceId);
			const oldChild = connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-a', attempt: 1 }
			);
			const reloadResult = new DeferredPromise<boolean>();
			oldChild.workbench.commitUnloadResult = reloadResult.p;

			await service.reloadWorkspace(browser.windowId);
			await waitFor(
				() => oldChild.workbench.commitUnloadCalls === 1,
				'expected a pending reload commit'
			);
			const portCount = browser.portMessages.length;
			for (const message of [{
				type: HucodeOmniWebChildMessageType.Ready,
				buildIdentity,
				protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
				hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
				connectionBootstrap: { id: 'forged-document', attempt: 1 },
			}, {
				type: HucodeOmniWebChildMessageType.Ready,
				protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
				hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
				connectionAttempt: 2,
			}, {
				type: HucodeOmniWebChildMessageType.Ready,
			}]) {
				postMessage(browser, surface, instanceId, message);
			}

			assert.strictEqual(browser.portMessages.length, portCount);
			assert.strictEqual(getIframe(surface, instanceId), originalIframe);
			assert.strictEqual(
				(await service.getWindowState(browser.windowId)).instances[0].state,
				'loading'
			);
			assert.strictEqual((await oldChild.shell.getState()).available, false);

			await reloadResult.complete(true);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected accepted reload to replace the iframe'
			);
			const replacement = connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-b', attempt: 1 }
			);
			assert.strictEqual((await replacement.shell.getState()).available, true);
		});

	test('rejects queued Ready messages from the replaced iframe WindowProxy',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/current-document-reload',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-a', attempt: 1 }
			);
			const oldSource = getIframe(surface, instanceId).contentWindow;
			assert.ok(oldSource);
			await service.reloadWorkspace(browser.windowId);
			await waitFor(
				() => getIframe(surface, instanceId).contentWindow !== oldSource,
				'expected iframe browsing-context replacement'
			);
			const portCount = browser.portMessages.length;

			for (const message of [{
				type: HucodeOmniWebChildMessageType.Ready,
				protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
				hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
				connectionBootstrap: { id: 'forged-document', attempt: 1 },
			}, {
				type: HucodeOmniWebChildMessageType.Ready,
				protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
				hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
				hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
				connectionAttempt: 3,
			}, {
				type: HucodeOmniWebChildMessageType.Ready,
			}]) {
				postMessage(
					browser,
					surface,
					instanceId,
					message,
					oldSource
				);
			}
			assert.strictEqual(browser.portMessages.length, portCount);
			assert.strictEqual(
				(await service.getWindowState(browser.windowId)).instances[0].state,
				'loading'
			);
			const replacement = connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-b', attempt: 1 }
			);
			assert.strictEqual((await replacement.shell.getState()).available, true);
		});

	test('allows a replacement document to reset its nested attempt',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/attempt-document-reload',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const originalIframe = getIframe(surface, instanceId);
			connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-a', attempt: 2 }
			);
			await service.reloadWorkspace(browser.windowId);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected reload iframe replacement'
			);
			const replacement = connectCurrentChild(
				browser,
				surface,
				instanceId,
				{ id: 'document-b', attempt: 1 }
			);
			assert.strictEqual((await replacement.shell.getState()).available, true);
			assert.deepStrictEqual(
				browser.portMessages.at(-1)?.connectionBootstrap,
				{ id: 'document-b', attempt: 1 }
			);
		});

	test('isolates the reloading connection until replacement Ready',
		async () => {
			const { service, surface, browser } = createService();
			const state = await service.openWorkspace(
				browser.windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const originalIframe = getIframe(surface, instanceId);
			const oldChild = connectChild(browser, surface, instanceId);
			const oldCommandResult = new DeferredPromise<boolean>();
			oldChild.workbench.runCommandResult = oldCommandResult.p;
			const oldCommand = service.runActionInWorkspace(browser.windowId, {
				id: 'test.command.beforeReload',
				from: 'menu',
			});
			await waitFor(
				() => oldChild.workbench.commands.length === 1,
				'expected pre-reload command delivery'
			);

			const commitResult = new DeferredPromise<boolean>();
			oldChild.workbench.commitUnloadResult = commitResult.p;
			await service.reloadWorkspace(browser.windowId);
			await waitFor(
				() => oldChild.workbench.commitUnloadCalls === 1,
				'expected a pending reload commit'
			);
			await oldCommandResult.complete(true);
			assert.strictEqual(await oldCommand, true);
			assert.strictEqual(
				(await service.getWindowState(browser.windowId)).instances[0].state,
				'loading'
			);

			assert.strictEqual(await service.runActionInWorkspace(
				browser.windowId,
				{ id: 'test.command.duringReload', from: 'menu' }
			), false);
			await commitResult.complete(true);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected accepted reload to replace the iframe'
			);
			const firstReplacement = getIframe(surface, instanceId);
			await service.reloadWorkspace(browser.windowId);
			assert.strictEqual(oldChild.workbench.commands.length, 1);
			assert.strictEqual(oldChild.workbench.prepareUnloadCalls, 1);
			await waitFor(
				() => getIframe(surface, instanceId) !== firstReplacement,
				'expected repeated reload to replace the pending iframe'
			);
			const replacement = connectChild(browser, surface, instanceId);
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);
			assert.strictEqual(await service.runActionInWorkspace(
				browser.windowId,
				{ id: 'test.command.afterReload', from: 'menu' }
			), true);
			assert.deepStrictEqual(replacement.workbench.commands, [{
				commandId: 'test.command.afterReload',
				args: [],
			}]);
		});

	test('revokes hosted authority until the reload replacement is ready',
		async () => {
			const commandCalls: string[] = [];
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface } = createService(
				browser,
				undefined,
				'active',
				undefined,
				undefined,
				{
					async executeCommand<T = unknown>(commandId: string) {
						commandCalls.push(commandId);
						return undefined as T;
					},
				}
			);
			const opened = await service.openWorkspace(
				browser.windowId,
				'/tmp/reload-authority',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const originalIframe = getIframe(surface, instanceId);
			const oldChild = connectCurrentChild(browser, surface, instanceId);
			const commitResult = new DeferredPromise<boolean>();
			oldChild.workbench.commitUnloadResult = commitResult.p;

			assert.strictEqual(
				await oldChild.shell.reloadSelf(),
				HucodeHostedShellOperationOutcome.Accepted
			);
			await waitFor(
				() => oldChild.workbench.commitUnloadCalls === 1,
				'expected a pending reload commit'
			);
			const loadingState = await service.getWindowState(browser.windowId);
			browser.iframeFocusCalls.length = 0;
			const openedUrlCount = browser.openedUrls.length;

			assert.strictEqual((await oldChild.shell.getState()).available, false);
			assert.strictEqual(
				await oldChild.shell.getNavigationSnapshot!(),
				undefined
			);
			for (const operation of [
				oldChild.shell.closeSelf(),
				oldChild.shell.reopenSelfInNormalWindow(),
				oldChild.shell.focusSelf(),
				oldChild.shell.focusShell(),
				oldChild.shell.requestShellAction(
					HucodeHostedShellAction.ToggleProjectsSidebar
				),
				oldChild.shell.navigateToFolder({
					folderUri: URI.file('/tmp/reload-stale-navigation').toJSON(),
				}),
			]) {
				assert.strictEqual(
					await operation,
					HucodeHostedShellOperationOutcome.Stale
				);
			}
			assert.strictEqual(
				(await oldChild.shell.notifyReady()).outcome,
				HucodeHostedShellOperationOutcome.Stale
			);
			assert.deepStrictEqual(
				await service.getWindowState(browser.windowId),
				loadingState
			);
			assert.deepStrictEqual(commandCalls, []);
			assert.deepStrictEqual(browser.iframeFocusCalls, []);
			assert.strictEqual(browser.openedUrls.length, openedUrlCount);

			await commitResult.complete(true);
			await waitFor(
				() => getIframe(surface, instanceId) !== originalIframe,
				'expected reload iframe replacement'
			);
			const replacement = connectCurrentChild(browser, surface, instanceId);
			assert.strictEqual((await replacement.shell.getState()).available, true);
			assert.strictEqual(
				await replacement.shell.requestShellAction(
					HucodeHostedShellAction.ToggleProjectsSidebar
				),
				HucodeHostedShellOperationOutcome.Accepted
			);
			assert.deepStrictEqual(commandCalls, [
				TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
			]);
		});

	test('keeps a replacement hosted capability current after reload', async () => {
		const commandCalls: string[] = [];
		const browser = new ManualTimeoutBrowserAdapter();
		const { service, surface } = createService(
			browser,
			undefined,
			'active',
			undefined,
			undefined,
			{
				async executeCommand<T = unknown>(commandId: string) {
					commandCalls.push(commandId);
					return undefined as T;
				},
			}
		);
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/legacy-reload-authority',
			'project'
		);
		const instanceId = opened.activeInstanceId;
		assert.ok(instanceId);
		const originalIframe = getIframe(surface, instanceId);
		const oldChild = connectChild(browser, surface, instanceId);
		const commitResult = new DeferredPromise<boolean>();
		oldChild.workbench.commitUnloadResult = commitResult.p;

		assert.strictEqual(await oldChild.shell.reloadSelf(),
			HucodeHostedShellOperationOutcome.Accepted);
		await waitFor(
			() => oldChild.workbench.commitUnloadCalls === 1,
			'expected a pending reload commit'
		);
		assert.strictEqual((await oldChild.shell.getState()).available, false);
		assert.strictEqual(await oldChild.shell.requestShellAction(
			HucodeHostedShellAction.ToggleProjectsSidebar
		), HucodeHostedShellOperationOutcome.Stale);
		assert.strictEqual(await oldChild.shell.navigateToFolder({
			folderUri: URI.file('/tmp/legacy-reload-stale-navigation').toJSON(),
		}), HucodeHostedShellOperationOutcome.Stale);
		assert.deepStrictEqual(commandCalls, []);
		assert.strictEqual(
			(await service.getWindowState(browser.windowId)).instances.some(
				instance => instance.worktreePath ===
					'/tmp/legacy-reload-stale-navigation'
			),
			false
		);

		await commitResult.complete(true);
		await waitFor(
			() => getIframe(surface, instanceId) !== originalIframe,
			'expected reload iframe replacement'
		);
		const replacement = connectChild(browser, surface, instanceId);
		assert.strictEqual(await replacement.shell.requestShellAction(
			HucodeHostedShellAction.ToggleProjectsSidebar
		), HucodeHostedShellOperationOutcome.Accepted);
		assert.deepStrictEqual(commandCalls, [
			TOGGLE_PROJECTS_SIDEBAR_COMMAND_ID,
		]);
	});

	suite('hosted reload and close handshakes', () => {
		const worktreePath = '/tmp/hosted-handshake';

		/** Records the questions the shell asks and lets a test answer them. */
		class HostedQuestions {
			readonly asked: {
				readonly operation: HostedOperation;
				readonly path: string;
				readonly objection: HostedObjection;
				readonly token: CancellationToken;
				readonly answer: DeferredPromise<boolean>;
			}[] = [];

			readonly confirm: ConfirmHostedOperation = (
				operation,
				path,
				objection,
				token
			) => {
				const answer = new DeferredPromise<boolean>();
				this.asked.push({ operation, path, objection, token, answer });
				return answer.p;
			};

			get objections(): readonly HostedObjection[] {
				return this.asked.map(question => question.objection);
			}

			get operations(): readonly HostedOperation[] {
				return this.asked.map(question => question.operation);
			}
		}

		async function openHarness(retained = false) {
			const browser = new ManualTimeoutBrowserAdapter();
			const persistence = new FakePersistence();
			const questions = new HostedQuestions();
			const progress: { operation: HostedOperation; ended: boolean }[] = [];
			const { service, surface } = createService(
				browser,
				persistence,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				questions.confirm,
				(operation, _path, answered) => {
					const entry = { operation, ended: false };
					progress.push(entry);
					void answered.then(() => { entry.ended = true; });
				}
			);
			const opened = retained
				? await service.retainAndOpenWorkbench(
					browser.windowId,
					URI.file(worktreePath).toJSON()
				)
				: await service.openWorkspace(
					browser.windowId,
					worktreePath,
					'project'
				);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			const original = getIframe(surface, instanceId);
			return {
				browser,
				persistence,
				questions,
				progress,
				service,
				surface,
				instanceId,
				original,
				reload: () => service.reloadWorkspace(browser.windowId),
				close: () => service.closeWorkspace(
					browser.windowId,
					instanceId
				),
				getStates: async () =>
					(await service.getWindowState(browser.windowId))
						.instances.map(instance => instance.state),
				isKept: () => findIframe(surface, instanceId) === original,
			};
		}

		async function openConnected(retained = false) {
			const harness = await openHarness(retained);
			const child = connectChild(
				harness.browser,
				harness.surface,
				harness.instanceId
			);
			await waitForInstanceState(
				harness.service,
				harness.browser.windowId,
				harness.instanceId,
				'active'
			);
			return { ...harness, ...child };
		}

		type Harness = Awaited<ReturnType<typeof openHarness>>;

		function createServiceAdapter(
			{ service }: Harness
		): WebShellControllerServiceAdapter {
			return new WebShellControllerServiceAdapter(service);
		}

		async function waitForQuestion(
			{ questions }: Harness,
			count = 1
		): Promise<HostedQuestions['asked'][number]> {
			await waitFor(
				() => questions.asked.length === count,
				'expected the shell to ask the user'
			);
			return questions.asked[count - 1];
		}

		async function waitForSwap(harness: Harness): Promise<void> {
			await waitFor(
				() => !harness.isKept(),
				'expected the reload to replace the iframe'
			);
		}

		test('keeps the workbench usable until it agreed to the reload',
			async () => {
				const harness = await openConnected();
				const { workbench, shell, service, browser } = harness;
				const preparation = new DeferredPromise<boolean>();
				workbench.prepareUnloadResult = preparation.p;

				assert.strictEqual(
					await shell.reloadSelf(),
					HucodeHostedShellOperationOutcome.Accepted
				);
				await waitFor(
					() => workbench.prepareUnloadCalls === 1,
					'expected the reload preparation'
				);
				const whilePreparing = {
					kept: harness.isKept(),
					states: await harness.getStates(),
					shellAvailable: (await shell.getState()).available,
					commandRan: await service.runActionInWorkspace(
						browser.windowId,
						{ id: 'test.command.whilePreparing', from: 'menu' }
					),
				};
				await preparation.complete(true);
				await waitForSwap(harness);

				assert.deepStrictEqual({
					whilePreparing,
					states: await harness.getStates(),
					phases: workbench.unloadPhases,
					reasons: workbench.prepareUnloadReasons,
					questions: harness.questions.objections,
					progress: harness.progress,
				}, {
					whilePreparing: {
						kept: true,
						states: ['active'],
						shellAvailable: true,
						commandRan: true,
					},
					states: ['loading'],
					phases: ['prepare', 'commit'],
					reasons: ['reload'],
					questions: [],
					progress: [{ operation: 'reload', ended: true }],
				});
			});

		test('sends each phase a deadline before its own timeout', async () => {
			const harness = await openConnected();
			const sentAfter = Date.now();

			await harness.reload();
			await waitForSwap(harness);

			// Both phases time out after five seconds.
			const sentBefore = Date.now();
			assert.deepStrictEqual(
				harness.workbench.unloadDeadlines.map(deadline =>
					deadline !== undefined &&
					deadline >= sentAfter + 4000 &&
					deadline <= sentBefore + 4000
				),
				[true, true]
			);
		});

		test('replaces the iframe without a question once the commit was sent',
			async () => {
				const results = [];
				for (const outcome of ['timeout', 'lost answer']) {
					const harness = await openConnected();
					const { workbench, browser } = harness;
					if (outcome === 'timeout') {
						workbench.commitUnloadResult = new Promise(() => { });
					} else {
						workbench.commitUnloadRejects = true;
					}
					await harness.reload();
					await waitFor(
						() => workbench.commitUnloadCalls === 1,
						'expected the reload commit'
					);
					browser.expireTimeouts(5000);
					await waitForSwap(harness);
					results.push({
						outcome,
						states: await harness.getStates(),
						questions: harness.questions.objections,
					});
				}

				assert.deepStrictEqual(results, [
					{ outcome: 'timeout', states: ['loading'], questions: [] },
					{ outcome: 'lost answer', states: ['loading'], questions: [] },
				]);
			});

		const refusals: readonly {
			readonly name: string;
			readonly objection: HostedObjection;
			refuse(
				browser: ManualTimeoutBrowserAdapter,
				workbench: FakeHostedWorkbench
			): void;
			settle?(browser: ManualTimeoutBrowserAdapter): void;
		}[] = [{
			name: 'a veto',
			objection: 'vetoed',
			refuse: (_browser, workbench) => {
				workbench.prepareUnloadResult = false;
			},
		}, {
			name: 'a refused commit',
			objection: 'vetoed',
			refuse: (_browser, workbench) => {
				workbench.commitUnloadResult = false;
			},
		}, {
			name: 'a silent workbench',
			objection: 'unresponsive',
			refuse: (_browser, workbench) => {
				workbench.prepareUnloadResult = new Promise(() => { });
			},
			settle: browser => browser.expireTimeouts(5000),
		}, {
			name: 'a lost answer',
			objection: 'unresponsive',
			refuse: (_browser, workbench) => {
				workbench.prepareUnloadRejects = true;
			},
		}];

		for (const refusal of refusals) {
			test(`asks before it replaces the iframe after ${refusal.name}`,
				async () => {
					const harness = await openConnected();
					const { browser, workbench, service, shell } = harness;
					refusal.refuse(browser, workbench);

					await harness.reload();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the reload preparation'
					);
					refusal.settle?.(browser);
					const cancelled = await waitForQuestion(harness);
					const whileAsking = {
						objection: cancelled.objection,
						kept: harness.isKept(),
						states: await harness.getStates(),
					};

					await cancelled.answer.complete(false);
					const afterCancel = {
						kept: harness.isKept(),
						states: await harness.getStates(),
						shellAvailable: (await shell.getState()).available,
						commandRan: await service.runActionInWorkspace(
							browser.windowId,
							{ id: 'test.command.afterCancel', from: 'menu' }
						),
					};

					await harness.reload();
					await waitFor(
						() => workbench.prepareUnloadCalls === 2,
						'expected the second reload preparation'
					);
					refusal.settle?.(browser);
					const confirmed = await waitForQuestion(harness, 2);
					await confirmed.answer.complete(true);
					await waitForSwap(harness);

					assert.deepStrictEqual({
						whileAsking,
						afterCancel,
						statesAfterConfirm: await harness.getStates(),
					}, {
						whileAsking: {
							objection: refusal.objection,
							kept: true,
							states: ['active'],
						},
						afterCancel: {
							kept: true,
							states: ['active'],
							shellAvailable: true,
							commandRan: true,
						},
						statesAfterConfirm: ['loading'],
					});
				});
		}

		test('treats a failed question as Cancel and asks again next time',
			async () => {
				const harness = await openConnected();
				harness.workbench.prepareUnloadResult = false;

				await harness.reload();
				const failed = await waitForQuestion(harness);
				await failed.answer.error(new Error('no dialog'));
				const { available } = await harness.shell.getState();
				const kept = harness.isKept();
				await harness.reload();
				await waitForQuestion(harness, 2);

				assert.deepStrictEqual({
					available,
					kept,
					states: await harness.getStates(),
				}, {
					available: true,
					kept: true,
					states: ['active'],
				});
			});

		test('returns focus to the workbench that had it after Cancel',
			async () => {
				const results = [];
				for (const focusOn of [
					'reloaded',
					'other',
					'other, then next dialog',
					'none',
				] as const) {
					const harness = await openConnected();
					const { browser, service, surface, workbench } = harness;
					const preparation = new DeferredPromise<boolean>();
					workbench.prepareUnloadResult = preparation.p;
					await harness.reload();

					let focused: HTMLIFrameElement | undefined;
					if (focusOn === 'reloaded') {
						focused = harness.original;
					} else if (focusOn !== 'none') {
						const { activeInstanceId } = await service.openWorkspace(
							browser.windowId,
							`${worktreePath}-other`,
							'project'
						);
						assert.ok(activeInstanceId);
						focused = getIframe(surface, activeInstanceId);
					}
					browser.activeIframe = focused;
					await preparation.complete(false);
					const question = await waitForQuestion(harness);
					browser.activeIframe = undefined; // the dialog takes focus
					browser.focusedIframes.length = 0;
					browser.restoredIframeFocus.length = 0;
					if (focusOn !== 'other, then next dialog') {
						browser.activeIframe = focused; // the dialog returns it
					}
					await question.answer.complete(false);
					await harness.getStates();

					results.push({
						focusOn,
						focused: browser.focusedIframes.map(
							iframe => iframe === focused
						),
						restored: browser.restoredIframeFocus.map(
							iframe => iframe === focused
						),
					});
				}

				assert.deepStrictEqual(results, [
					{ focusOn: 'reloaded', focused: [true], restored: [true] },
					{ focusOn: 'other', focused: [true], restored: [true] },
					{
						focusOn: 'other, then next dialog',
						focused: [],
						restored: [],
					},
					{ focusOn: 'none', focused: [], restored: [] },
				]);
			});

		test('joins repeated requests until the iframe is replaced', async () => {
			const harness = await openConnected();
			const { workbench, surface, instanceId } = harness;
			const preparation = new DeferredPromise<boolean>();
			workbench.prepareUnloadResult = preparation.p;

			await harness.reload();
			await harness.reload();
			await waitFor(
				() => workbench.prepareUnloadCalls === 1,
				'expected the reload preparation'
			);
			await preparation.complete(false);
			const question = await waitForQuestion(harness);
			await harness.reload();
			await question.answer.complete(true);
			await waitForSwap(harness);
			const firstReplacement = getIframe(surface, instanceId);
			await harness.reload();

			assert.deepStrictEqual({
				prepareCalls: workbench.prepareUnloadCalls,
				questions: harness.questions.objections,
				replacedAgain:
					getIframe(surface, instanceId) !== firstReplacement,
			}, {
				prepareCalls: 1,
				questions: ['vetoed'],
				replacedAgain: true,
			});
		});

		test('waits for a running unload before it asks the workbench',
			async () => {
				const results = [];
				for (const unloadAgrees of [true, false]) {
					const harness = await openConnected();
					const { workbench } = harness;
					const unloadPreparation = new DeferredPromise<boolean>();
					workbench.prepareUnloadResult = unloadPreparation.p;

					const closing = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the unload preparation'
					);
					await harness.reload();
					const keptWhileUnloading = harness.isKept();
					workbench.onPrepareUnload = () => {
						workbench.prepareUnloadResult = true;
					};
					await unloadPreparation.complete(unloadAgrees);
					let reasonsWhileAsking;
					if (!unloadAgrees) {
						const question = await waitForQuestion(harness);
						reasonsWhileAsking = [...workbench.prepareUnloadReasons];
						await question.answer.complete(false);
					}
					await closing;
					await waitForSwap(harness);

					results.push({
						unloadAgrees,
						keptWhileUnloading,
						reasonsWhileAsking,
						states: await harness.getStates(),
						reasons: workbench.prepareUnloadReasons,
					});
				}

				assert.deepStrictEqual(results, [{
					unloadAgrees: true,
					keptWhileUnloading: true,
					reasonsWhileAsking: undefined,
					states: [],
					reasons: [undefined],
				}, {
					unloadAgrees: false,
					keptWhileUnloading: true,
					reasonsWhileAsking: [undefined],
					states: ['loading'],
					reasons: [undefined, 'reload'],
				}]);
			});

		test('makes an unload wait for the decision about a reload', async () => {
			const results = [];
			for (const reloadAgrees of [true, false]) {
				const harness = await openConnected();
				const { workbench, shell } = harness;
				const reloadPreparation = new DeferredPromise<boolean>();
				workbench.prepareUnloadResult = reloadPreparation.p;

				await harness.reload();
				await waitFor(
					() => workbench.prepareUnloadCalls === 1,
					'expected the reload preparation'
				);
				const closing = shell.closeSelf();
				await observeWithinTurns(() => workbench.prepareUnloadCalls > 1);
				const callsWhileReloading = workbench.prepareUnloadCalls;
				await reloadPreparation.complete(reloadAgrees);
				await waitFor(
					async () => reloadAgrees
						? (await harness.getStates()).length === 0
						: workbench.prepareUnloadCalls === 2,
					'expected the unload to continue'
				);
				if (!reloadAgrees) {
					// The question about the reload can come first.
					await waitFor(
						() => harness.questions.operations.at(-1) === 'close',
						'expected the shell to ask about the unload'
					);
					await harness.questions.asked.at(-1)!.answer.complete(false);
					await closing;
				}

				results.push({
					reloadAgrees,
					callsWhileReloading,
					reasons: workbench.prepareUnloadReasons,
					states: await harness.getStates(),
					kept: harness.isKept(),
				});
			}

			assert.deepStrictEqual(results, [{
				reloadAgrees: true,
				callsWhileReloading: 1,
				reasons: ['reload'],
				states: [],
				kept: false,
			}, {
				// The unload asks for itself, and the workbench refuses again.
				reloadAgrees: false,
				callsWhileReloading: 1,
				reasons: ['reload', undefined],
				states: ['active'],
				kept: true,
			}]);
		});

		test('never removes a workbench that refuses to commit its reload',
			async () => {
				const harness = await openConnected();
				const { workbench } = harness;
				const commit = new DeferredPromise<boolean>();
				workbench.commitUnloadResult = commit.p;

				await harness.reload();
				await waitFor(
					() => workbench.commitUnloadCalls === 1,
					'expected the reload commit'
				);
				// The instance is `loading` now, which on its own would let the
				// unload remove it without asking.
				const closing = harness.close();
				workbench.prepareUnloadResult = false;
				await commit.complete(false);
				await waitFor(
					() => harness.questions.operations.at(-1) === 'close',
					'expected the shell to ask about the unload'
				);
				await harness.questions.asked.at(-1)!.answer.complete(false);
				await closing;

				assert.deepStrictEqual({
					kept: harness.isKept(),
					states: await harness.getStates(),
					reasons: workbench.prepareUnloadReasons,
				}, {
					kept: true,
					states: ['active'],
					reasons: ['reload', undefined],
				});
			});

		test('does not deadlock when an unload, a reload, and an unload overlap',
			async () => {
				const harness = await openConnected();
				const { workbench } = harness;
				const answers = [false, false, true];
				const firstAnswer = new DeferredPromise<boolean>();
				workbench.onPrepareUnload = () => {
					const call = workbench.prepareUnloadCalls;
					workbench.prepareUnloadResult = call === 1
						? firstAnswer.p
						: answers[call - 1];
				};

				const firstClose = harness.close();
				await waitFor(
					() => workbench.prepareUnloadCalls === 1,
					'expected the first unload preparation'
				);
				await harness.reload();
				const secondClose = firstClose.then(() => harness.close());
				await firstAnswer.complete(answers[0]);
				await (await waitForQuestion(harness)).answer.complete(false);
				await secondClose;

				assert.deepStrictEqual({
					states: await harness.getStates(),
					reasons: workbench.prepareUnloadReasons,
				}, {
					states: [],
					reasons: [undefined, 'reload', undefined],
				});
			});

		test('stops when the page reloaded itself during the preparation',
			async () => {
				const harness = await openConnected();
				const { workbench, browser, surface, instanceId } = harness;
				workbench.prepareUnloadResult = new Promise(() => { });

				await harness.reload();
				await waitFor(
					() => workbench.prepareUnloadCalls === 1,
					'expected the reload preparation'
				);
				const reloaded = connectChild(browser, surface, instanceId);
				browser.expireTimeouts(5000);
				await harness.getStates();
				await observeWithinTurns(
					() => harness.questions.asked.length > 0
				);
				const afterStop = {
					kept: harness.isKept(),
					states: await harness.getStates(),
					questions: harness.questions.objections,
				};
				// The stopped reload no longer holds back the next one.
				await harness.reload();
				await waitForSwap(harness);

				assert.deepStrictEqual({
					afterStop,
					phases: reloaded.workbench.unloadPhases,
				}, {
					afterStop: { kept: true, states: ['active'], questions: [] },
					phases: ['prepare', 'commit'],
				});
			});

		test('stops when the instance was replaced during the preparation',
			async () => {
				const harness = await openConnected();
				const { workbench, browser, service, instanceId } = harness;
				const preparation = new DeferredPromise<boolean>();
				workbench.prepareUnloadResult = preparation.p;

				await harness.reload();
				await waitFor(
					() => workbench.prepareUnloadCalls === 1,
					'expected the reload preparation'
				);
				await crashConnectedInstance(
					service,
					workbench,
					browser.windowId,
					instanceId
				);
				const reopened = await service.openWorkspace(
					browser.windowId,
					worktreePath,
					'project'
				);
				await preparation.complete(true);
				await observeWithinTurns(() => workbench.commitUnloadCalls > 0);

				assert.deepStrictEqual({
					replaced: reopened.activeInstanceId !== instanceId,
					commitCalls: workbench.commitUnloadCalls,
					questions: harness.questions.objections,
					states: await harness.getStates(),
				}, {
					replaced: true,
					commitCalls: 0,
					questions: [],
					states: ['loading'],
				});
			});

		test('applies a confirmed reload only after a running unload settled',
			async () => {
				const results = [];
				for (const unloadAgrees of [true, false]) {
					const harness = await openConnected();
					const { workbench, surface, instanceId } = harness;
					workbench.prepareUnloadResult = false;
					await harness.reload();
					const question = await waitForQuestion(harness);

					const unloadPreparation = new DeferredPromise<boolean>();
					workbench.prepareUnloadResult = unloadPreparation.p;
					const closing = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 2,
						'expected the unload preparation'
					);
					await question.answer.complete(true);
					await harness.getStates();
					const keptWhileUnloading = harness.isKept();
					await unloadPreparation.complete(unloadAgrees);
					if (!unloadAgrees) {
						const closeQuestion = await waitForQuestion(harness, 2);
						assert.ok(harness.isKept(), 'expected the reload to wait');
						await closeQuestion.answer.complete(false);
					}
					await closing;
					await waitForSwap(harness);

					results.push({
						unloadAgrees,
						keptWhileUnloading,
						states: await harness.getStates(),
						iframeConnected: isIframeConnected(surface, instanceId),
					});
				}

				assert.deepStrictEqual(results, [{
					unloadAgrees: true,
					keptWhileUnloading: true,
					states: [],
					iframeConnected: false,
				}, {
					unloadAgrees: false,
					keptWhileUnloading: true,
					states: ['loading'],
					iframeConnected: true,
				}]);
			});

		test('withdraws the question when the workbench is removed', async () => {
			const harness = await openConnected();
			const { workbench } = harness;
			workbench.prepareUnloadResult = false;
			await harness.reload();
			const question = await waitForQuestion(harness);

			workbench.prepareUnloadResult = true;
			await harness.close();
			const withdrawn = question.token.isCancellationRequested;
			await question.answer.complete(true);

			assert.deepStrictEqual({
				withdrawn,
				states: await harness.getStates(),
				iframeConnected: isIframeConnected(
					harness.surface,
					harness.instanceId
				),
			}, {
				withdrawn: true,
				states: [],
				iframeConnected: false,
			});
		});

		test('asks a single-phase workbench only when it answered with a veto',
			async () => {
				const results = [];
				for (const answer of ['ready', 'timeout', 'veto'] as const) {
					const harness = await openHarness();
					const { browser, surface, instanceId } = harness;
					const { workbench } = connectLegacyChild(
						browser,
						surface,
						instanceId
					);
					const gate = new DeferredPromise<void>();
					workbench.prepareUnloadGate = gate.p;
					workbench.vetoesUnload = answer === 'veto';

					await harness.reload();
					await workbench.prepareUnloadStarted.p;
					if (answer === 'timeout') {
						browser.expireTimeouts(5000);
					} else {
						await gate.complete();
					}
					if (answer === 'veto') {
						await waitForQuestion(harness);
					} else {
						await waitForSwap(harness);
					}
					// A late answer must not remove the replacement.
					await gate.complete();
					await observeWithinTurns(
						() => !isIframeConnected(surface, instanceId)
					);

					results.push({
						answer,
						kept: harness.isKept(),
						iframeConnected: isIframeConnected(surface, instanceId),
						questions: harness.questions.objections,
					});
				}

				assert.deepStrictEqual(results, [{
					answer: 'ready',
					kept: false,
					iframeConnected: true,
					questions: [],
				}, {
					answer: 'timeout',
					kept: false,
					iframeConnected: true,
					questions: [],
				}, {
					answer: 'veto',
					kept: true,
					iframeConnected: true,
					questions: ['vetoed'],
				}]);
			});

		for (const refusal of refusals) {
			test(`asks before it closes a workbench after ${refusal.name}`,
				async () => {
					const harness = await openConnected();
					const { browser, workbench, service, shell } = harness;
					refusal.refuse(browser, workbench);

					const kept = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the unload preparation'
					);
					refusal.settle?.(browser);
					const cancelled = await waitForQuestion(harness);
					const whileAsking = {
						operation: cancelled.operation,
						path: cancelled.path,
						objection: cancelled.objection,
						progress: harness.progress.map(entry => ({ ...entry })),
						kept: harness.isKept(),
						states: await harness.getStates(),
					};
					await cancelled.answer.complete(false);
					await kept;
					const afterCancel = {
						kept: harness.isKept(),
						states: await harness.getStates(),
						shellAvailable: (await shell.getState()).available,
						commandRan: await service.runActionInWorkspace(
							browser.windowId,
							{ id: 'test.command.afterCancel', from: 'menu' }
						),
					};

					const closed = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 2,
						'expected the second unload preparation'
					);
					refusal.settle?.(browser);
					const confirmed = await waitForQuestion(harness, 2);
					await confirmed.answer.complete(true);
					await closed;

					assert.deepStrictEqual({
						whileAsking,
						afterCancel,
						statesAfterConfirm: await harness.getStates(),
						iframeConnected: harness.original.isConnected,
						prepareCalls: workbench.prepareUnloadCalls,
					}, {
						whileAsking: {
							operation: 'close',
							path: worktreePath,
							objection: refusal.objection,
							progress: [{ operation: 'close', ended: true }],
							kept: true,
							states: ['active'],
						},
						afterCancel: {
							kept: true,
							states: ['active'],
							shellAvailable: true,
							commandRan: true,
						},
						statesAfterConfirm: [],
						iframeConnected: false,
						prepareCalls: 2,
					});
				});
		}

		type ConnectedHarness = Awaited<ReturnType<typeof openConnected>>;
		const { Accepted, Superseded } = HucodeHostedShellOperationOutcome;
		const closers: readonly {
			readonly name: string;
			run(
				harness: ConnectedHarness,
				workbenchId: string
			): Promise<unknown>;
			/** What the request returns after Cancel and after Close Anyway. */
			readonly results?: readonly [unknown, unknown];
			readonly closed: {
				readonly states: readonly string[];
				readonly records: readonly string[];
				readonly openedWindows: number;
			};
		}[] = [{
			name: 'suspend',
			run: ({ service, browser, instanceId }) =>
				service.suspendWorkspace(browser.windowId, instanceId),
			closed: { states: ['dormant'], records: ['loaded'], openedWindows: 0 },
		}, {
			name: 'unload',
			run: ({ service, browser }, workbenchId) =>
				service.unloadRetainedWorkbench(browser.windowId, workbenchId),
			closed: { states: [], records: ['unloaded'], openedWindows: 0 },
		}, {
			name: 'dismiss',
			run: ({ service, browser }, workbenchId) =>
				service.dismissRetainedWorkbench(browser.windowId, workbenchId),
			closed: { states: [], records: [], openedWindows: 0 },
		}, {
			name: 'close',
			run: harness => harness.close(),
			closed: { states: [], records: ['unloaded'], openedWindows: 0 },
		}, {
			name: 'reopen in a normal window',
			run: ({ service, browser, instanceId }) =>
				service.reopenWorkspaceInNormalWindow(
					browser.windowId,
					instanceId
				),
			results: [false, true],
			closed: { states: [], records: ['unloaded'], openedWindows: 1 },
		}, {
			name: 'close from the workbench',
			run: ({ shell }) => shell.closeSelf(),
			results: [Superseded, Accepted],
			closed: { states: [], records: ['unloaded'], openedWindows: 0 },
		}, {
			name: 'reopen from the workbench',
			run: ({ shell }) => shell.reopenSelfInNormalWindow(),
			results: [Superseded, Accepted],
			closed: { states: [], records: ['unloaded'], openedWindows: 1 },
		}, {
			name: 'open standalone',
			run: (harness, workbenchId) => createServiceAdapter(harness)
				.prepareWorkspaceForStandaloneOpen({
					folderUri: URI.file(worktreePath).toJSON(),
					retainedWorkbenchId: workbenchId,
				}),
			results: ['failed', 'open-by-caller'],
			closed: { states: [], records: ['unloaded'], openedWindows: 0 },
		}];

		for (const closer of closers) {
			test(`applies the outcome of "${closer.name}" only after Close Anyway`,
				async () => {
					const harness = await openConnected(true);
					const { workbench, service, browser, persistence } = harness;
					workbench.prepareUnloadResult = false;
					const snapshot = async () => {
						const state = await service.getWindowState(
							browser.windowId
						);
						return {
							states: state.instances.map(({ state }) => state),
							records: state.retainedWorkbenches?.map(
								record => record.desiredState
							),
							openedWindows: browser.openedUrls.length,
						};
					};
					const workbenchId = (await service.getWindowState(
						browser.windowId
					)).retainedWorkbenches?.[0].id;
					assert.ok(workbenchId);

					const observed = [];
					for (const confirm of [false, true]) {
						const savesBefore = persistence.saveCalls;
						const running = closer.run(harness, workbenchId);
						const question = await waitForQuestion(
							harness,
							confirm ? 2 : 1
						);
						await question.answer.complete(confirm);
						const result = await running;
						observed.push({
							result: closer.results && result,
							saves: persistence.saveCalls - savesBefore,
							...await snapshot(),
						});
					}

					assert.deepStrictEqual(observed, [{
						result: closer.results?.[0],
						saves: 0,
						states: ['active'],
						records: ['loaded'],
						openedWindows: 0,
					}, {
						result: closer.results?.[1],
						saves: 1,
						...closer.closed,
					}]);
				});
		}

		test('fails a standalone open of a project workbench after Cancel',
			async () => {
				const harness = await openConnected();
				harness.workbench.prepareUnloadResult = false;

				const preparing = createServiceAdapter(harness)
					.prepareWorkspaceForStandaloneOpen({
						folderUri: URI.file(worktreePath).toJSON(),
					});
				await (await waitForQuestion(harness)).answer.complete(false);

				assert.deepStrictEqual({
					result: await preparing,
					kept: harness.isKept(),
				}, { result: 'failed', kept: true });
			});

		test('requests made while the user is asked share the question',
			async () => {
				const harness = await openConnected(true);
				const { service, browser, workbench, instanceId } = harness;
				workbench.prepareUnloadResult = false;

				const suspending = service.suspendWorkspace(
					browser.windowId,
					instanceId
				);
				const question = await waitForQuestion(harness);
				const workbenchId = (await service.getWindowState(
					browser.windowId
				)).retainedWorkbenches![0].id;
				const dismissing = service.dismissRetainedWorkbench(
					browser.windowId,
					workbenchId
				);
				const closing = harness.close();
				await harness.reload();
				await question.answer.complete(true);
				await Promise.all([suspending, dismissing, closing]);

				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					instances: state.instances,
					records: state.retainedWorkbenches,
					prepareCalls: workbench.prepareUnloadCalls,
					questions: harness.questions.operations,
				}, {
					instances: [],
					records: [],
					prepareCalls: 1,
					questions: ['close'],
				});
			});

		test('keeps emitting state while the user is asked', async () => {
			const harness = await openConnected();
			const { service, browser, surface, persistence } = harness;
			harness.workbench.prepareUnloadResult = false;
			const closing = harness.close();
			const question = await waitForQuestion(harness);

			const otherPath = `${worktreePath}-other`;
			const otherReady = raceTimeout(Event.toPromise(Event.filter(
				service.onDidChangeWindowState,
				({ state }) => state.instances.some(instance =>
					instance.worktreePath === otherPath &&
					instance.state === 'active')
			)), 2000);
			const { activeInstanceId } = await service.openWorkspace(
				browser.windowId,
				otherPath,
				'project'
			);
			assert.ok(activeInstanceId);
			connectChild(browser, surface, activeInstanceId);
			const emitted = !!await otherReady;
			const persistedPaths = persistence.state?.residentWorkspaces.map(
				entry => entry.worktreePath
			);
			// The other workbench became the active one, which does not make
			// the answer outdated.
			await question.answer.complete(true);
			await closing;

			assert.deepStrictEqual({
				emitted,
				persistedPaths,
				states: await harness.getStates(),
				kept: harness.isKept(),
			}, {
				emitted: true,
				persistedPaths: [worktreePath, otherPath],
				states: ['active'],
				kept: false,
			});
		});

		test('acts on the answer although the workbench was activated meanwhile',
			async () => {
				const results = [];
				for (const activateDuring of ['handshake', 'question']) {
					const harness = await openConnected();
					const { service, browser, workbench } = harness;
					const activate = () => service.openWorkspace(
						browser.windowId,
						worktreePath,
						'project'
					);
					const preparation = new DeferredPromise<boolean>();
					workbench.prepareUnloadResult = preparation.p;
					const closing = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the unload preparation'
					);
					if (activateDuring === 'handshake') {
						// This request is newer than the unload.
						await activate();
						await preparation.complete(false);
					} else {
						await preparation.complete(false);
						const question = await waitForQuestion(harness);
						await activate();
						await question.answer.complete(true);
					}
					await closing;
					results.push({
						activateDuring,
						questions: harness.questions.operations,
						kept: harness.isKept(),
					});
				}

				assert.deepStrictEqual(results, [
					{ activateDuring: 'handshake', questions: [], kept: true },
					{ activateDuring: 'question', questions: ['close'], kept: false },
				]);
			});

		async function runAfterMicrotasks(
			count: number,
			run: () => unknown
		): Promise<void> {
			for (let i = 0; i < count; i++) {
				await Promise.resolve();
			}
			run();
		}

		// Each side of these races starts up to this many microtasks after the
		// other, so that every order of their steps occurs.
		const raceOffsets = Array.from({ length: 31 }, (_, i) => i - 15);

		test('does not ask when the workbench was activated just before',
			async () => {
				const orders = new Set<string>();
				for (const offset of raceOffsets) {
					const harness = await openConnected();
					const { service, browser, workbench, questions } = harness;
					workbench.prepareUnloadResult =
						new DeferredPromise<boolean>().p;
					const closing = harness.close();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the unload preparation'
					);

					let askedBefore: boolean | undefined;
					disposables.add(service.onDidChangeWindowState(() => {
						askedBefore ??= questions.asked.length > 0;
					}));
					let activating: Promise<unknown> | undefined;
					await Promise.all([
						runAfterMicrotasks(offset, () => {
							activating = service.openWorkspace(
								browser.windowId,
								worktreePath,
								'project'
							);
						}),
						runAfterMicrotasks(
							-offset,
							() => browser.expireTimeouts(5000)
						),
					]);
					await activating;
					// Everything that needs no answer has settled by now.
					await observeWithinTurns(() => false, 2);
					const asked = questions.asked.length > 0;
					await questions.asked.at(0)?.answer.complete(false);
					await closing;

					assert.ok(harness.isKept());
					orders.add(`asked: ${asked}, before: ${askedBefore}`);
				}

				assert.deepStrictEqual([...orders].sort(), [
					'asked: false, before: false',
					'asked: true, before: true',
				]);
			});

		test('does not ask about a reload of a document that is gone',
			async () => {
				const orders = new Set<string>();
				for (const offset of raceOffsets.filter(offset => offset >= 0)) {
					const harness = await openConnected();
					const { browser, surface, instanceId, workbench } = harness;
					workbench.prepareUnloadResult =
						new DeferredPromise<boolean>().p;
					await harness.reload();
					await waitFor(
						() => workbench.prepareUnloadCalls === 1,
						'expected the reload preparation'
					);

					browser.expireTimeouts(5000);
					let askedBefore: boolean | undefined;
					await runAfterMicrotasks(offset, () => {
						askedBefore = harness.questions.asked.length > 0;
						connectChild(browser, surface, instanceId);
					});
					await observeWithinTurns(() => false, 2);
					orders.add(
						`asked: ${harness.questions.asked.length > 0}, ` +
						`before: ${askedBefore}`
					);
				}

				assert.deepStrictEqual([...orders].sort(), [
					'asked: false, before: false',
					'asked: true, before: true',
				]);
			});

		test('opens a new workbench right after closing one that still loads',
			async () => {
				const harness = await openHarness();
				const { service, browser, surface, instanceId } = harness;

				const closing = harness.close();
				const opening = service.openWorkspace(
					browser.windowId,
					worktreePath,
					'project'
				);
				await Promise.all([closing, opening]);

				const { instances } = await service.getWindowState(
					browser.windowId
				);
				assert.deepStrictEqual({
					states: instances.map(({ state }) => state),
					isNew: instances[0]?.instanceId !== instanceId,
					iframes: surface.querySelectorAll('iframe').length,
				}, { states: ['loading'], isNew: true, iframes: 1 });
			});

		test('lets the commit decide when the workbench was activated meanwhile',
			async () => {
				const results = [];
				for (const outcome of ['done', 'timeout', 'refused'] as const) {
					const harness = await openConnected();
					const { service, browser, workbench } = harness;
					const commit = new DeferredPromise<boolean>();
					workbench.commitUnloadResult = commit.p;
					const closing = harness.close();
					await waitFor(
						() => workbench.commitUnloadCalls === 1,
						'expected the unload commit'
					);
					await service.openWorkspace(
						browser.windowId,
						worktreePath,
						'project'
					);
					if (outcome === 'timeout') {
						browser.expireTimeouts(5000);
					} else {
						await commit.complete(outcome === 'done');
					}
					let settled = false;
					void closing.then(() => { settled = true; });
					await waitFor(
						() => settled || harness.questions.asked.length > 0,
						'expected the unload to settle or to ask'
					);
					results.push({
						outcome,
						states: await harness.getStates(),
						questions: harness.questions.operations,
					});
				}

				assert.deepStrictEqual(results, [
					{ outcome: 'done', states: [], questions: [] },
					{ outcome: 'timeout', states: [], questions: [] },
					{ outcome: 'refused', states: ['active'], questions: [] },
				]);
			});

		/** Opens a single-phase workbench that does not answer until told to. */
		async function openSilentLegacy() {
			const harness = await openHarness(true);
			const { browser, surface, instanceId, service } = harness;
			const { workbench } = connectLegacyChild(
				browser,
				surface,
				instanceId
			);
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);
			const shutdown = new DeferredPromise<void>();
			workbench.prepareUnloadGate = shutdown.p;
			const { retainedWorkbenches } = await service.getWindowState(
				browser.windowId
			);
			const workbenchId = retainedWorkbenches![0].id;
			return {
				...harness,
				legacy: workbench,
				shutdown,
				suspend: () => service.suspendWorkspace(
					browser.windowId,
					instanceId
				),
				dismiss: () => service.dismissRetainedWorkbench(
					browser.windowId,
					workbenchId
				),
				reopen: () => service.reopenWorkspaceInNormalWindow(
					browser.windowId,
					instanceId
				),
				async timeOutUntilAsked() {
					await workbench.prepareUnloadStarted.p;
					browser.expireTimeouts(5000);
					return waitForQuestion(harness);
				},
			};
		}

		type LegacyHarness = Awaited<ReturnType<typeof openSilentLegacy>>;
		const lateShutdowns: readonly {
			readonly name: string;
			/** Leaves a question open and returns what waits for it. */
			ask(harness: LegacyHarness): Promise<{
				readonly requests: Promise<unknown>;
				readonly question: HostedQuestions['asked'][number];
			}>;
			readonly expected: {
				readonly result?: boolean;
				readonly records: readonly string[];
				readonly openedWindows: number;
			};
		}[] = [{
			name: 'a suspend that a dismiss joined',
			ask: async harness => {
				const suspending = harness.suspend();
				const question = await harness.timeOutUntilAsked();
				return {
					requests: Promise.all([suspending, harness.dismiss()])
						.then(() => undefined),
					question,
				};
			},
			expected: { result: undefined, records: [], openedWindows: 0 },
		}, {
			name: 'a reopen in a normal window',
			ask: async harness => {
				const requests = harness.reopen();
				const question = await harness.timeOutUntilAsked();
				return { requests, question };
			},
			expected: { result: true, records: ['unloaded'], openedWindows: 1 },
		}, {
			name: 'a reopen after a cancelled dismiss',
			ask: async harness => {
				const dismissing = harness.dismiss();
				const cancelled = await harness.timeOutUntilAsked();
				await cancelled.answer.complete(false);
				await dismissing;
				const requests = harness.reopen();
				return {
					requests,
					question: await waitForQuestion(harness, 2),
				};
			},
			expected: { result: true, records: [], openedWindows: 1 },
		}];

		for (const { name, ask, expected } of lateShutdowns) {
			test(`a late single-phase shutdown completes ${name}`, async () => {
				const harness = await openSilentLegacy();
				const { service, browser, persistence } = harness;
				const { requests, question } = await ask(harness);
				await harness.getStates();
				const savesBefore = persistence.saveCalls;

				await harness.shutdown.complete();
				const result = await requests;
				const withdrawn = question.token.isCancellationRequested;
				await question.answer.complete(true);

				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					result,
					withdrawn,
					instances: state.instances,
					records: state.retainedWorkbenches?.map(
						record => record.desiredState
					),
					openedWindows: browser.openedUrls.length,
					saves: persistence.saveCalls - savesBefore,
					prepareCalls: harness.legacy.prepareUnloadCalls,
				}, {
					...expected,
					withdrawn: true,
					instances: [],
					saves: 1,
					prepareCalls: 1,
				});
			});
		}

		test('asks again about a single-phase workbench that is still silent',
			async () => {
				const results = [];
				for (const first of ['cancelled', 'failed'] as const) {
					const harness = await openSilentLegacy();
					const { service, browser, questions, legacy } = harness;
					const kept = harness.close();
					const { answer } = await harness.timeOutUntilAsked();
					if (first === 'cancelled') {
						await answer.complete(false);
					} else {
						await answer.error(new Error('no dialog'));
					}
					await kept;
					await service.shutdownWindowWorkspaces(browser.windowId, 1);
					const afterShutdown = {
						states: await harness.getStates(),
						questions: questions.asked.length,
					};

					const closing = harness.close();
					await (await waitForQuestion(harness, 2)).answer
						.complete(true);
					await closing;
					results.push({
						first,
						afterShutdown,
						objections: questions.objections,
						prepareCalls: legacy.prepareUnloadCalls,
						states: await harness.getStates(),
					});
				}

				const asked = {
					afterShutdown: { states: ['active'], questions: 1 },
					objections: ['unresponsive', 'unresponsive'],
					prepareCalls: 1,
					states: [],
				};
				assert.deepStrictEqual(results, [
					{ first: 'cancelled', ...asked },
					{ first: 'failed', ...asked },
				]);
			});

		test('never asks during a shutdown and recovers afterwards', async () => {
			const results = [];
			for (const scenario of [
				'refusal',
				'joined by a user request',
				'started while the user is asked',
			] as const) {
				const harness = await openConnected();
				const { service, browser, workbench, persistence } = harness;
				const preparation = new DeferredPromise<boolean>();
				workbench.prepareUnloadResult = preparation.p;
				const requests: Promise<unknown>[] = [];
				if (scenario === 'started while the user is asked') {
					requests.push(harness.close());
					await preparation.complete(false);
					await waitForQuestion(harness);
				}
				const shutdown = service.shutdownWindowWorkspaces(
					browser.windowId,
					1
				);
				if (scenario === 'joined by a user request') {
					requests.push(harness.close());
				}
				await preparation.complete(false);
				await Promise.all([shutdown, ...requests]);
				const afterShutdown = {
					// Only questions that nobody withdrew.
					openQuestions: harness.questions.asked.filter(
						({ token }) => !token.isCancellationRequested
					).length,
					prepareCalls: workbench.prepareUnloadCalls,
					states: await harness.getStates(),
				};

				let emissions = 0;
				disposables.add(service.onDidChangeWindowState(
					() => emissions++
				));
				const savesBefore = persistence.saveCalls;
				const closing = harness.close();
				await waitFor(
					() => harness.questions.asked.some(({ token }) =>
						!token.isCancellationRequested),
					'expected a later unload to ask again'
				);
				await harness.questions.asked.at(-1)!.answer.complete(true);
				await closing;

				results.push({
					scenario,
					...afterShutdown,
					emissions,
					saves: persistence.saveCalls - savesBefore,
				});
			}

			const recovered = {
				openQuestions: 0,
				prepareCalls: 1,
				states: ['active'],
				emissions: 1,
				saves: 1,
			};
			assert.deepStrictEqual(results, [
				{ scenario: 'refusal', ...recovered },
				{ scenario: 'joined by a user request', ...recovered },
				{ scenario: 'started while the user is asked', ...recovered },
			]);
		});

		test('keeps a document that connected during a close from the shell',
			async () => {
				const results = [];
				for (const phase of ['prepare', 'commit'] as const) {
					for (const answer of [true, false]) {
						const harness = await openConnected();
						const { workbench, browser, surface, instanceId } = harness;
						const gate = new DeferredPromise<boolean>();
						if (phase === 'prepare') {
							workbench.prepareUnloadResult = gate.p;
						} else {
							workbench.commitUnloadResult = gate.p;
						}
						const closing = harness.close();
						await waitFor(
							() => workbench.unloadPhases.at(-1) === phase,
							`expected the unload ${phase}`
						);
						const reloaded = connectChild(
							browser,
							surface,
							instanceId
						);
						await gate.complete(answer);
						await closing;
						results.push({
							phase,
							answer,
							kept: harness.isKept(),
							states: await harness.getStates(),
							questions: harness.questions.operations,
							askedNewDocument: reloaded.workbench.unloadPhases,
						});
					}
				}

				const kept = {
					kept: true,
					states: ['active'],
					questions: [],
					askedNewDocument: [],
				};
				assert.deepStrictEqual(results, [
					{ phase: 'prepare', answer: true, ...kept },
					{ phase: 'prepare', answer: false, ...kept },
					{ phase: 'commit', answer: true, ...kept },
					{ phase: 'commit', answer: false, ...kept },
				]);
			});

		test('replaces the question about a reload with that about an unload',
			async () => {
				const harness = await openConnected();
				const { workbench } = harness;
				workbench.prepareUnloadResult = false;
				await harness.reload();
				const reloadQuestion = await waitForQuestion(harness);
				const closing = harness.close();
				const closeQuestion = await waitForQuestion(harness, 2);

				await reloadQuestion.answer.complete(true);
				await harness.reload();
				await harness.getStates();
				const afterLateAnswer = {
					operations: harness.questions.operations,
					withdrawn: harness.questions.asked.map(
						({ token }) => token.isCancellationRequested
					),
					kept: harness.isKept(),
					prepareCalls: workbench.prepareUnloadCalls,
				};
				await closeQuestion.answer.complete(false);
				await closing;

				assert.deepStrictEqual({
					afterLateAnswer,
					kept: harness.isKept(),
					states: await harness.getStates(),
				}, {
					afterLateAnswer: {
						operations: ['reload', 'close'],
						withdrawn: [true, false],
						kept: true,
						prepareCalls: 2,
					},
					kept: true,
					states: ['active'],
				});
			});

		const withdrawals: readonly {
			readonly name: string;
			withdraw(harness: ConnectedHarness): Promise<unknown> | void;
			readonly states: readonly string[];
		}[] = [{
			name: 'the page reloads itself',
			withdraw: ({ browser, surface, instanceId }) => {
				connectChild(browser, surface, instanceId);
			},
			states: ['active'],
		}, {
			name: 'the workbench is replaced',
			withdraw: async ({ service, workbench, browser, instanceId }) => {
				await crashConnectedInstance(
					service,
					workbench,
					browser.windowId,
					instanceId
				);
				await service.openWorkspace(
					browser.windowId,
					worktreePath,
					'project'
				);
			},
			states: ['loading'],
		}, {
			name: 'the server has another version',
			withdraw: ({ browser, surface, instanceId }) =>
				markHostedCapabilityReady(
					browser,
					surface,
					instanceId,
					undefined,
					undefined,
					undefined,
					'another-build'
				),
			states: ['active'],
		}, {
			name: 'the shell is disposed',
			withdraw: ({ service }) => service.dispose(),
			states: ['active'],
		}];

		for (const { name, withdraw, states } of withdrawals) {
			test(`withdraws the question about an unload when ${name}`,
				async () => {
					const harness = await openConnected();
					harness.workbench.prepareUnloadResult = false;
					const closing = harness.close();
					const question = await waitForQuestion(harness);

					await withdraw(harness);
					await closing; // without an answer
					await question.answer.complete(true);

					assert.deepStrictEqual({
						withdrawn: question.token.isCancellationRequested,
						states: await harness.getStates(),
						questions: harness.questions.operations,
					}, { withdrawn: true, states, questions: ['close'] });
				});
		}

		test('returns focus after the last of several questions', async () => {
			const harness = await openConnected();
			const { browser, service, surface, workbench, original } = harness;
			const other = await service.openWorkspace(
				browser.windowId,
				`${worktreePath}-other`,
				'project'
			);
			assert.ok(other.activeInstanceId);
			const otherChild = connectChild(
				browser,
				surface,
				other.activeInstanceId
			);
			await waitForInstanceState(
				service,
				browser.windowId,
				other.activeInstanceId,
				'active'
			);
			const focused = getIframe(surface, other.activeInstanceId);
			workbench.prepareUnloadResult = false;
			otherChild.workbench.prepareUnloadResult = false;
			browser.activeIframe = focused;

			const firstClose = harness.close();
			const first = await waitForQuestion(harness);
			browser.activeIframe = undefined; // the dialog takes focus
			const secondClose = service.closeWorkspace(
				browser.windowId,
				other.activeInstanceId
			);
			const second = await waitForQuestion(harness, 2);
			await first.answer.complete(false); // the second dialog has focus
			await firstClose;
			const restoredEarly = browser.restoredIframeFocus.length;
			browser.activeIframe = focused; // the last dialog returns it
			await second.answer.complete(false);
			await secondClose;

			assert.deepStrictEqual({
				restoredEarly,
				restored: browser.restoredIframeFocus.map(
					iframe => iframe === focused
				),
				kept: original.isConnected && focused.isConnected,
			}, { restoredEarly: 0, restored: [true], kept: true });
		});
	});

	test('does not surface or revive crashed iframe instances', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;

		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		await crashInstance(service, browser, surface, windowId, instanceId);

		assert.strictEqual(
			await service.findHostedWorkspaceByPath('/tmp/hucode-worktree'),
			undefined
		);
		assert.strictEqual(
			await service.focusHostedWorkspaceByPath('/tmp/hucode-worktree'),
			false
		);
		assert.strictEqual(
			await service.reopenWorkspaceInNormalWindow(windowId, instanceId),
			false
		);
		assert.strictEqual(
			await service.runActionInWorkspace(windowId, {
				id: 'test.command',
				from: 'menu',
			}),
			false
		);

		const activeState = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree-two',
			'project'
		);
		const activeInstanceId = activeState.activeInstanceId;
		assert.ok(activeInstanceId);

		await service.notifyHostedWorkspaceReady(windowId, instanceId);
		markReady(browser, surface, instanceId);
		markFocused(browser, surface, instanceId);

		const nextState = await service.getWindowState(windowId);
		const crashedInstance = nextState.instances.find(
			instance => instance.instanceId === instanceId
		);
		assert.ok(crashedInstance);
		assert.strictEqual(nextState.activeInstanceId, activeInstanceId);
		assert.strictEqual(crashedInstance.state, 'crashed');
	});

	test('reopens hosted iframes as normal workbench URLs', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;
		const child = connectChild(browser, surface, instanceId);

		assert.strictEqual(
			await service.reopenWorkspaceInNormalWindow(windowId, instanceId),
			true
		);

		const openedUrl = browser.openedUrls.at(-1);
		assert.ok(openedUrl);
		const opened = new URL(openedUrl);
		assert.deepStrictEqual({
			pathname: opened.pathname,
			folder: opened.searchParams.get('folder'),
			hasPayload: opened.searchParams.has('payload'),
			unloads: child.workbench.prepareUnloadCalls,
			instances: (await service.getWindowState(windowId)).instances.length,
		}, {
			pathname: '/workbench',
			folder: '/tmp/hucode-worktree',
			hasPayload: false,
			unloads: 1,
			instances: 0,
		});
	});

	test('only the reopen that owns a concurrent close opens a normal window',
		async () => {
			const { service, surface, browser } = createService();
			const windowId = browser.windowId;
			const state = await service.openWorkspace(
				windowId,
				'/tmp/hucode-worktree',
				'project'
			);
			const instanceId = state.instances[0].instanceId;
			const child = connectChild(browser, surface, instanceId);
			const prepareGate = new DeferredPromise<boolean>();
			child.workbench.prepareUnloadResult = prepareGate.p;

			const first = service.reopenWorkspaceInNormalWindow(
				windowId,
				instanceId
			);
			await waitFor(
				() => child.workbench.prepareUnloadCalls === 1,
				'expected the first reopen to begin unloading'
			);
			const second = service.reopenWorkspaceInNormalWindow(
				windowId,
				instanceId
			);
			await prepareGate.complete(true);

			assert.deepStrictEqual(await Promise.all([first, second]), [true, false]);
			assert.strictEqual(browser.openedUrls.length, 1);
			assert.strictEqual(child.workbench.prepareUnloadCalls, 1);
		});

	test('ignores child messages from the wrong iframe source', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		const instanceId = state.instances[0].instanceId;

		postMessage(browser, surface, instanceId, {
			type: HucodeOmniWebChildMessageType.Ready,
		}, null);

		assert.deepStrictEqual({
			state: (await service.getWindowState(windowId)).instances[0].state,
			ports: browser.portMessages.length,
		}, {
			state: 'loading',
			ports: 0,
		});
	});

	test('ignores delayed focus from a hidden workbench', async () => {
		const { service, surface, browser } = createService();
		const windowId = browser.windowId;
		const first = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree-one',
			'project-one'
		);
		const firstInstanceId = first.instances[0].instanceId;
		markReady(browser, surface, firstInstanceId);

		const second = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree-two',
			'project-two'
		);
		const secondInstanceId = second.activeInstanceId;
		assert.ok(secondInstanceId);

		markFocused(browser, surface, firstInstanceId);

		const state = await service.getWindowState(windowId);
		assert.strictEqual(state.activeInstanceId, secondInstanceId);
		assert.strictEqual(
			state.instances.find(instance =>
				instance.instanceId === firstInstanceId
			)?.focused,
			false
		);
	});

	test('uses browser-limited native keybinding and paste behavior', async () => {
		const { service, browser } = createService();
		const windowId = browser.windowId;
		const state = await service.openWorkspace(
			windowId,
			'/tmp/hucode-worktree',
			'project'
		);
		assert.ok(state.activeInstanceId);
		assert.strictEqual(
			await service.runKeybindingInWorkspace(windowId, {
				userSettingsLabel: 'Ctrl+A',
			}),
			false
		);
		assert.strictEqual(
			await service.triggerPasteInWorkspace(windowId),
			false
		);

		assert.strictEqual(browser.contentFocusCalls, 2);
	});

	test('does not expose desktop-only screenshot or devtools APIs', async () => {
		const { service, browser } = createService();
		const windowId = browser.windowId;

		assert.strictEqual(
			await service.captureWorkspaceScreenshot(windowId),
			undefined
		);
		assert.strictEqual(await service.toggleWorkspaceDevTools(windowId), false);
	});

	test('unloads retained workbenches without dismissing them', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch').toJSON()
		);
		const workbenchId = opened.retainedWorkbenches?.[0].id;
		assert.ok(workbenchId);

		const beforeUnloadSaves = persistence.saveCalls;
		const unloaded = await service.unloadRetainedWorkbench(
			browser.windowId,
			workbenchId
		);
		assert.deepStrictEqual({
			instances: unloaded.instances.length,
			desiredState: unloaded.retainedWorkbenches?.[0].desiredState,
		}, {
			instances: 0,
			desiredState: 'unloaded',
		});
		assert.strictEqual(persistence.saveCalls, beforeUnloadSaves + 1);

		const beforeDismissSaves = persistence.saveCalls;
		const dismissed = await service.dismissRetainedWorkbench(
			browser.windowId,
			workbenchId
		);
		assert.deepStrictEqual(dismissed.retainedWorkbenches, []);
		assert.deepStrictEqual(persistence.state?.retainedWorkbenches, []);
		assert.strictEqual(persistence.saveCalls, beforeDismissSaves + 1);
	});

	test('preserves retained state when unload and dismiss are vetoed', async () => {
		const { service, surface, browser } = createService();
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-veto').toJSON()
		);
		const instanceId = opened.activeInstanceId;
		const workbenchId = opened.retainedWorkbenches?.[0].id;
		assert.ok(instanceId);
		assert.ok(workbenchId);
		const child = connectChild(browser, surface, instanceId);
		child.workbench.prepareUnloadResult = false;

		const unloaded = await service.unloadRetainedWorkbench(
			browser.windowId,
			workbenchId
		);
		const dismissed = await service.dismissRetainedWorkbench(
			browser.windowId,
			workbenchId
		);

		assert.deepStrictEqual({
			unloadedDesiredState:
				unloaded.retainedWorkbenches?.[0].desiredState,
			dismissedDesiredState:
				dismissed.retainedWorkbenches?.[0].desiredState,
			instanceIds: dismissed.instances.map(instance => instance.instanceId),
			iframeConnected: getIframe(surface, instanceId).isConnected,
			prepareUnloadCalls: child.workbench.prepareUnloadCalls,
		}, {
			unloadedDesiredState: 'loaded',
			dismissedDesiredState: 'loaded',
			instanceIds: [instanceId],
			iframeConnected: true,
			prepareUnloadCalls: 2,
		});
	});

	test('preserves retained state when unload times out', async () => {
		const browser = new ZeroDelayBrowserAdapter();
		const { service, surface } = createService(browser);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-timeout').toJSON()
		);
		const instanceId = opened.activeInstanceId;
		const workbenchId = opened.retainedWorkbenches?.[0].id;
		assert.ok(instanceId);
		assert.ok(workbenchId);
		const child = connectChild(browser, surface, instanceId);
		child.workbench.prepareUnloadResult = new Promise<boolean>(() => { });

		const state = await service.unloadRetainedWorkbench(
			browser.windowId,
			workbenchId
		);

		assert.deepStrictEqual({
			desiredState: state.retainedWorkbenches?.[0].desiredState,
			instanceIds: state.instances.map(instance => instance.instanceId),
			iframeConnected: getIframe(surface, instanceId).isConnected,
		}, {
			desiredState: 'loaded',
			instanceIds: [instanceId],
			iframeConnected: true,
		});
	});

	test('persists retained workbench reorder', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-one').toJSON()
		);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-two').toJSON()
		);
		const ids = opened.retainedWorkbenches?.map(record => record.id);
		assert.ok(ids);

		await service.moveRetainedWorkbench(
			browser.windowId,
			ids[1],
			ids[0]
		);

		assert.deepStrictEqual(
			persistence.state?.retainedWorkbenches.map(record => [
				record.id,
				record.order,
			]),
			[[ids[1], 0], [ids[0], 1]]
		);
	});

	test('sends one global move and ignores unknown session-only IDs',
		async () => {
			const moves: { id: string; beforeId: string | undefined }[] = [];
			const catalog: ProjectCatalogSnapshot = {
				epoch: 'move',
				revision: 1,
				projects: [],
				workbenches: [{
					id: 'first',
					folderUri: URI.file('/tmp/first'),
					order: 0,
				}, {
					id: 'second',
					folderUri: URI.file('/tmp/second'),
					order: 1,
				}],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => [],
				getCatalog: async () => catalog,
				importWorkbenches: async () => ({ catalog, outcomes: [] }),
				moveWorkbench: async (id, beforeId) => {
					moves.push({ id, beforeId });
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'none',
				undefined,
				undefined,
				undefined,
				manager
			);
			await service.getWindowState(browser.windowId);

			await service.moveRetainedWorkbench(
				browser.windowId,
				'second',
				'first'
			);
			await service.moveRetainedWorkbench(
				browser.windowId,
				'session-only',
				'first'
			);
			await service.moveRetainedWorkbench(
				browser.windowId,
				'first',
				'session-only'
			);

			assert.deepStrictEqual(moves, [{ id: 'second', beforeId: 'first' }]);
		}
	);

	test('persists retained workbench label changes', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-label').toJSON()
		);
		const workbenchId = opened.retainedWorkbenches?.[0].id;
		assert.ok(workbenchId);
		const beforeRenameSaves = persistence.saveCalls;

		const renamed = await service.setRetainedWorkbenchLabel(
			browser.windowId,
			workbenchId,
			'  Notes  '
		);
		const reset = await service.setRetainedWorkbenchLabel(
			browser.windowId,
			workbenchId,
			undefined
		);

		assert.deepStrictEqual({
			renamed: renamed.retainedWorkbenches?.[0].label,
			reset: reset.retainedWorkbenches?.[0].label,
			persisted: persistence.state?.retainedWorkbenches[0].label,
			saves: persistence.saveCalls - beforeRenameSaves,
		}, {
			renamed: 'Notes',
			reset: undefined,
			persisted: undefined,
			saves: 2,
		});
	});

	test('generic close persists one coherent retained unload state', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch-close').toJSON()
		);
		const beforeCloseSaves = persistence.saveCalls;

		const closed = await service.closeWorkspace(
			browser.windowId,
			opened.activeInstanceId
		);

		assert.strictEqual(persistence.saveCalls, beforeCloseSaves + 1);
		assert.strictEqual(
			closed.retainedWorkbenches?.[0].desiredState,
			'unloaded'
		);
	});

	test('restores the active retained workbench and keeps others dormant', async () => {
		const persistence = new FakePersistence({
			retainedWorkbenches: [{
				id: 'one',
				folderUri: URI.file('/tmp/one').toJSON(),
				desiredState: 'loaded',
				order: 0,
				lastActiveAt: 10,
			}, {
				id: 'two',
				folderUri: URI.file('/tmp/two').toJSON(),
				desiredState: 'loaded',
				order: 1,
				lastActiveAt: 20,
			}],
			residentWorkspaces: [],
			activeWorktreePath: '/tmp/one',
		});
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence,
			'active'
		);

		const state = await service.getWindowState(browser.windowId);
		assert.deepStrictEqual(
			state.instances.map(instance => [
				instance.worktreePath,
				instance.state,
			]),
			[['/tmp/one', 'loading'], ['/tmp/two', 'dormant']]
		);
		assert.strictEqual(surface.querySelectorAll('iframe').length, 1);

		const unloaded = await service.unloadRetainedWorkbench(
			browser.windowId,
			'two'
		);
		assert.strictEqual(
			unloaded.instances.some(instance =>
				instance.worktreePath === '/tmp/two'
			),
			false
		);
		assert.strictEqual(
			unloaded.retainedWorkbenches?.find(record => record.id === 'two')
				?.desiredState,
			'unloaded'
		);
	});

	test('removes a dormant workbench when its folder becomes missing',
		async () => {
			let folderExists = true;
			const persistence = new FakePersistence({
				retainedWorkbenches: [{
					id: 'dormant',
					folderUri: URI.file('/tmp/dormant').toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [],
			});
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none',
				{ exists: async () => folderExists }
			);
			const restored = await service.getWindowState(browser.windowId);
			assert.strictEqual(restored.instances[0].state, 'dormant');
			const beforeOpenSaves = persistence.saveCalls;

			folderExists = false;
			await assert.rejects(
				service.openWorkspace(browser.windowId, '/tmp/dormant'),
				/'\/tmp\/dormant'/
			);
			const missing = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				instances: missing.instances,
				folderStatus: missing.retainedWorkbenches?.[0].folderStatus,
				iframes: surface.querySelectorAll('iframe').length,
				saves: persistence.saveCalls - beforeOpenSaves,
			}, {
				instances: [],
				folderStatus: 'missing',
				iframes: 0,
				saves: 1,
			});
		}
	);

	test('coalesces concurrent workbench opens after folder preflight',
		async () => {
			const firstStat = new DeferredPromise<boolean>();
			const secondStat = new DeferredPromise<boolean>();
			let statCalls = 0;
			const browser = new FakeBrowserAdapter();
			const { service, surface } = createService(
				browser,
				undefined,
				'active',
				{
					exists: () => ++statCalls === 1
						? firstStat.p
						: secondStat.p,
				}
			);
			const first = service.openAndFocusWorkspace(
				browser.windowId,
				'/tmp/concurrent'
			);
			const second = service.openAndFocusWorkspace(
				browser.windowId,
				'/tmp/concurrent'
			);

			secondStat.complete(true);
			const secondState = await second;
			const secondInstanceId = secondState.activeInstanceId;
			assert.ok(secondInstanceId);
			firstStat.complete(true);
			await first;
			const state = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				activeInstanceId: state.activeInstanceId,
				instanceIds: state.instances.map(instance =>
					instance.instanceId
				),
				iframes: surface.querySelectorAll('iframe').length,
				focused: browser.iframeFocusCalls,
			}, {
				activeInstanceId: secondInstanceId,
				instanceIds: [secondInstanceId],
				iframes: 1,
				focused: ['/tmp/concurrent'],
			});
		}
	);

	test('reconciles a project open after folder preflight against the latest catalog',
		async () => {
			const folderStatStarted = new DeferredPromise<void>();
			const folderStat = new DeferredPromise<boolean>();
			const persistence = new FakePersistence();
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				{
					exists: () => {
						folderStatStarted.complete();
						return folderStat.p;
					},
				}
			);
			const opening = service.openWorkspace(
				browser.windowId,
				'/tmp/project-removed-during-stat',
				'removed-project'
			);
			await folderStatStarted.p;

			await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);
			folderStat.complete(true);
			const state = await opening;

			assert.strictEqual(state.instances.length, 1);
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.strictEqual(state.retainedWorkbenches?.length, 1);
			assert.deepStrictEqual(persistence.state?.residentWorkspaces, []);
			assert.deepStrictEqual(
				persistence.state?.retainedWorkbenches.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				['/tmp/project-removed-during-stat']
			);
		}
	);

	test('focus does not restore ownership removed from the latest catalog',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'removed-project',
					worktreePath: '/tmp/focus-removed-project',
				}],
			});
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none'
			);
			await service.getWindowState(browser.windowId);
			await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);

			assert.strictEqual(
				await service.focusHostedWorkspaceByPath(
					'/tmp/focus-removed-project',
					'removed-project'
				),
				true
			);
			const state = await service.getWindowState(browser.windowId);

			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.strictEqual(state.retainedWorkbenches?.length, 1);
			assert.deepStrictEqual(persistence.state?.residentWorkspaces, []);
		}
	);

	test('latest workspace open wins across different folder preflights',
		async () => {
			const alphaStat = new DeferredPromise<boolean>();
			const bravoStat = new DeferredPromise<boolean>();
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{
					exists: path => path.endsWith('alpha')
						? alphaStat.p
						: bravoStat.p,
				}
			);

			const alpha = service.openWorkspace(
				browser.windowId,
				'/tmp/alpha'
			);
			const bravo = service.openWorkspace(
				browser.windowId,
				'/tmp/bravo'
			);
			bravoStat.complete(true);
			await bravo;
			alphaStat.complete(true);
			await alpha;

			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(
				state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId
				)?.worktreePath,
				'/tmp/bravo'
			);
			assert.strictEqual(
				state.instances.find(instance =>
					instance.worktreePath === '/tmp/alpha'
				)?.lastActiveAt,
				undefined
			);
			assert.strictEqual(
				state.retainedWorkbenches?.find(record =>
					URI.revive(record.folderUri).fsPath === '/tmp/alpha'
				)?.lastActiveAt,
				undefined
			);
		});

	test('latest focused workspace open wins across folder preflights',
		async () => {
			const alphaStat = new DeferredPromise<boolean>();
			const bravoStat = new DeferredPromise<boolean>();
			const browser = new FakeBrowserAdapter();
			const { service } = createService(
				browser,
				undefined,
				'active',
				{
					exists: path => path.endsWith('alpha')
						? alphaStat.p
						: bravoStat.p,
				}
			);

			const alpha = service.openAndFocusWorkspace(
				browser.windowId,
				'/tmp/alpha'
			);
			const bravo = service.openAndFocusWorkspace(
				browser.windowId,
				'/tmp/bravo'
			);
			bravoStat.complete(true);
			await bravo;
			alphaStat.complete(true);
			await alpha;

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				active: state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId
				)?.worktreePath,
				focused: browser.iframeFocusCalls,
			}, {
				active: '/tmp/bravo',
				focused: ['/tmp/bravo'],
			});
		}
	);

	test('failed focused open restores focus to the active workbench',
		async () => {
			const browser = new FakeBrowserAdapter();
			const { service } = createService(
				browser,
				undefined,
				'active',
				{ exists: path => Promise.resolve(!path.endsWith('missing')) }
			);
			await service.openWorkspace(browser.windowId, '/tmp/current');
			browser.iframeFocusCalls.length = 0;

			await assert.rejects(
				service.openAndFocusWorkspace(browser.windowId, '/tmp/missing'),
				/'\/tmp\/missing'/
			);
			const state = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				active: state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId
				)?.worktreePath,
				focused: browser.iframeFocusCalls,
			}, {
				active: '/tmp/current',
				focused: ['/tmp/current'],
			});
		}
	);

	test('reports the missing folder an open found even if it reappears',
		async () => {
			const browser = new FakeBrowserAdapter();
			let checks = 0;
			const { service } = createService(
				browser,
				undefined,
				'active',
				{ exists: async () => checks++ > 0 }
			);

			await assert.rejects(
				service.openWorkspace(browser.windowId, '/tmp/reappeared'),
				isHucodeWorkspaceUnavailableError
			);
		}
	);

	test('does not report a missing folder for a dismissed open', async () => {
		const folderStatStarted = new DeferredPromise<void>();
		const folderStat = new DeferredPromise<boolean>();
		const browser = new FakeBrowserAdapter();
		const { service } = createService(browser, undefined, 'active', {
			exists: () => {
				folderStatStarted.complete();
				return folderStat.p;
			},
		});

		const opening = service.openWorkspace(browser.windowId, '/tmp/dismissed');
		await folderStatStarted.p;
		const pending = await service.getWindowState(browser.windowId);
		await service.dismissRetainedWorkbench(
			browser.windowId,
			pending.retainedWorkbenches![0].id
		);
		folderStat.complete(false);

		assert.deepStrictEqual((await opening).instances, []);
	});

	test('declined focused open restores focus to the active workbench',
		async () => {
			const folderStatStarted = new DeferredPromise<void>();
			const folderStat = new DeferredPromise<boolean>();
			const browser = new FakeBrowserAdapter();
			const { service } = createService(
				browser,
				undefined,
				'active',
				{
					exists: path => {
						if (path.endsWith('declined')) {
							folderStatStarted.complete();
							return folderStat.p;
						}
						return Promise.resolve(true);
					},
				}
			);
			await service.openWorkspace(browser.windowId, '/tmp/current');
			browser.iframeFocusCalls.length = 0;

			const opening = service.openAndFocusWorkspace(
				browser.windowId,
				'/tmp/declined'
			);
			await folderStatStarted.p;
			const pendingState = await service.getWindowState(browser.windowId);
			const pendingRecord = pendingState.retainedWorkbenches?.find(
				record => URI.revive(record.folderUri).fsPath === '/tmp/declined'
			);
			assert.ok(pendingRecord);
			await service.dismissRetainedWorkbench(
				browser.windowId,
				pendingRecord.id
			);
			folderStat.complete(true);
			const state = await opening;

			assert.deepStrictEqual({
				active: state.instances.find(instance =>
					instance.instanceId === state.activeInstanceId
				)?.worktreePath,
				focused: browser.iframeFocusCalls,
			}, {
				active: '/tmp/current',
				focused: ['/tmp/current'],
			});
		}
	);

	test('project ownership wins an overlapping arbitrary preflight',
		async () => {
			const projectStat = new DeferredPromise<boolean>();
			const arbitraryStat = new DeferredPromise<boolean>();
			let statCalls = 0;
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{
					exists: async () => ++statCalls === 1
						? projectStat.p
						: arbitraryStat.p,
				}
			);

			const projectOpen = service.openWorkspace(
				browser.windowId,
				'/tmp/promoted',
				'project'
			);
			await Promise.resolve();
			const arbitraryOpen = service.openWorkspace(
				browser.windowId,
				'/tmp/promoted'
			);
			projectStat.complete(true);
			await projectOpen;
			arbitraryStat.complete(true);
			const state = await arbitraryOpen;

			assert.deepStrictEqual({
				instances: state.instances.map(instance => ({
					projectId: instance.projectId,
					worktreePath: instance.worktreePath,
				})),
				retainedWorkbenches: state.retainedWorkbenches,
			}, {
				instances: [{
					projectId: 'project',
					worktreePath: '/tmp/promoted',
				}],
				retainedWorkbenches: [],
			});
		}
	);

	test('does not unload a workbench reactivated during its handshake',
		async () => {
			const { service, surface, browser } = createService();
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/reactivated').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			const workbenchId = opened.retainedWorkbenches?.[0].id;
			assert.ok(instanceId);
			assert.ok(workbenchId);
			const child = connectChild(browser, surface, instanceId);
			const unloadReady = new DeferredPromise<boolean>();
			child.workbench.prepareUnloadResult = unloadReady.p;

			const unloading = service.unloadRetainedWorkbench(
				browser.windowId,
				workbenchId
			);
			await Promise.resolve();
			await service.openWorkspace(browser.windowId, '/tmp/reactivated');
			unloadReady.complete(true);
			await unloading;

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instanceIds: state.instances.map(instance => instance.instanceId),
				desiredState: state.retainedWorkbenches?.[0].desiredState,
				iframeConnected: getIframe(surface, instanceId).isConnected,
			}, {
				instanceIds: [instanceId],
				desiredState: 'loaded',
				iframeConnected: true,
			});
		});

	test('does not resurrect a workbench dismissed during folder preflight',
		async () => {
			const folderStat = new DeferredPromise<boolean>();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{ exists: () => folderStat.p }
			);
			const opening = service.openWorkspace(
				browser.windowId,
				'/tmp/dismissed'
			);
			await Promise.resolve();
			const pending = await service.getWindowState(browser.windowId);
			const workbenchId = pending.retainedWorkbenches?.[0].id;
			assert.ok(workbenchId);

			await service.dismissRetainedWorkbench(
				browser.windowId,
				workbenchId
			);
			folderStat.complete(true);
			await opening;

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instances: state.instances,
				retained: state.retainedWorkbenches,
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instances: [],
				retained: [],
				iframes: 0,
			});
		}
	);

	test('does not resurrect a workbench unloaded during folder preflight',
		async () => {
			const folderStat = new DeferredPromise<boolean>();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{ exists: () => folderStat.p }
			);
			const opening = service.openWorkspace(
				browser.windowId,
				'/tmp/unloaded'
			);
			await Promise.resolve();
			const pending = await service.getWindowState(browser.windowId);
			const workbenchId = pending.retainedWorkbenches?.[0].id;
			assert.ok(workbenchId);

			await service.unloadRetainedWorkbench(
				browser.windowId,
				workbenchId
			);
			folderStat.complete(true);
			await opening;

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instances: state.instances,
				desiredState: state.retainedWorkbenches?.[0].desiredState,
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instances: [],
				desiredState: 'unloaded',
				iframes: 0,
			});
		}
	);

	suite('folder spelling on a server that ignores letter case', () => {
		const saved = '/repo/Saved';
		const savedAlias = '/repo/saved';
		const worktree = '/repo/Project';
		const caller = '/repo/caller';

		/** A server that knows two folders, and the backups of its workbenches. */
		function createServer() {
			const catalogs = disposables.add(new Emitter<ProjectCatalogSnapshot>());
			const backups = new Set<string>();
			const unreadable = new Set<string>();
			const lookups: (readonly string[])[] = [];
			const storage = new MemorySessionStorage();
			const project = navigationProjectRecord('project', worktree);
			let catalog: ProjectCatalogSnapshot = {
				epoch: 'spelling',
				revision: 0,
				projects: [project],
				workbenches: [
					{ id: 'saved', folderUri: URI.file(saved), order: 0 },
					{ id: 'caller', folderUri: URI.file(caller), order: 1 },
				],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => catalog.projects,
				getCatalog: async () => catalog,
				importWorkbenches: async () => ({ catalog, outcomes: [] }),
				ensureWorkbench: async uri => {
					const key = uri.fsPath.toLowerCase();
					if (key === worktree.toLowerCase()) {
						return {
							kind: 'projectWorktree',
							projectId: project.id,
							worktree: project.worktrees[0],
						};
					}
					const workbench = catalog.workbenches.find(candidate =>
						candidate.folderUri.fsPath.toLowerCase() === key);
					assert.ok(workbench);
					return { kind: 'workbench', created: false, workbench };
				},
				setLastActiveWorktree: async () => { },
			};
			const findBackups: FindFoldersWithBackups = async paths => {
				lookups.push(paths);
				return {
					found: new Set(paths.filter(path => backups.has(path))),
					unreadable: new Map(paths
						.filter(path => unreadable.has(path))
						.map(path => [path, new Error('unreadable')])),
				};
			};
			return {
				backups,
				unreadable,
				lookups,
				manager,
				storage,
				persisted: () => new SessionStorageWebHucodeShellPersistence(
					storage
				).load(),
				/** Another tab saves the workbench under this path instead. */
				respellSavedWorkbench: (path: string) => {
					catalog = {
						...catalog,
						revision: catalog.revision + 1,
						workbenches: catalog.workbenches.map(workbench =>
							workbench.id === 'saved'
								? { ...workbench, folderUri: URI.file(path) }
								: workbench),
					};
					catalogs.fire(catalog);
				},
				removeSavedWorkbench: () => {
					catalog = {
						...catalog,
						revision: catalog.revision + 1,
						workbenches: catalog.workbenches.filter(workbench =>
							workbench.id !== 'saved'),
					};
					catalogs.fire(catalog);
				},
				/** Loads the Omni page in the same tab. */
				loadPage: (
					restorePolicy: 'active' | 'all' | 'none' = 'none',
					findFoldersWithBackups = findBackups
				) => createService(
					new FakeBrowserAdapter(),
					new SessionStorageWebHucodeShellPersistence(storage),
					restorePolicy,
					undefined,
					undefined,
					undefined,
					manager,
					false,
					undefined,
					undefined,
					findFoldersWithBackups
				),
			};
		}

		/** Runs Open in New Window, and returns the folders that it opened. */
		async function openInNewWindow(
			service: ReturnType<typeof createService>['service'],
			worktreePath: string
		): Promise<string[]> {
			const opened: string[] = [];
			await openSelectionInStandaloneWindow(
				{ worktreePath },
				{
					openWindow: async (
						[{ folderUri }]: readonly { folderUri: URI }[]
					) => { opened.push(folderUri.path); },
				} as unknown as IHostService,
				new WebShellControllerServiceAdapter(service),
				{} as IProjectManagerService,
				{} as INotificationService,
				'Select first',
				{ id: 'saved' }
			);
			return opened;
		}

		/** The folders in the addresses of the hosted documents. */
		function hostedFolders(surface: HTMLElement): (string | null)[] {
			return Array.from(surface.querySelectorAll('iframe'), iframe =>
				new URL(iframe.src).searchParams.get('folder'));
		}

		for (const [kind, stored] of [
			['saved workbench', saved],
			['project worktree', worktree],
		] as const) {
			test(`opens a ${kind} under its stored spelling`, async () => {
				const requested = stored.toLowerCase();
				type Page = ReturnType<typeof createService>;
				const opens: ((page: Page) => Promise<unknown>)[] = [
					({ service, browser }) =>
						service.openWorkspace(browser.windowId, requested),
					({ service, browser }) => service.retainAndOpenWorkbench(
						browser.windowId,
						URI.file(requested).toJSON()
					),
					async ({ service, surface, browser }) => {
						const { activeInstanceId } = await service.openWorkspace(
							browser.windowId,
							caller
						);
						assert.ok(activeInstanceId);
						const child = connectCurrentChild(
							browser,
							surface,
							activeInstanceId
						);
						assert.strictEqual(await child.shell.navigateToFolder({
							folderUri: URI.file(requested).toJSON(),
						}), HucodeHostedShellOperationOutcome.Accepted);
					},
				];
				const folders = [];
				for (const open of opens) {
					const page = createServer().loadPage();
					await open(page);
					folders.push(hostedFolders(page.surface));
				}

				assert.deepStrictEqual(folders, [
					[stored],
					[stored],
					[caller, stored],
				]);
			});
		}

		test('opens the requested spelling when it has unsaved edits', async () => {
			const server = createServer();
			server.backups.add(savedAlias).add(saved);
			const { service, surface, browser } = server.loadPage();

			await service.openWorkspace(browser.windowId, savedAlias);

			assert.deepStrictEqual(hostedFolders(surface), [savedAlias]);
		});

		for (const closing of ['suspend', 'unload', 'reload', 'unload and reload'] as const) {
			test(`returns to unsaved edits under the most recent spelling after ${closing}`,
				async () => {
					const server = createServer();
					server.backups.add(savedAlias);
					let page = server.loadPage();
					const { activeInstanceId } = await page.service.openWorkspace(
						page.browser.windowId,
						savedAlias
					);
					assert.ok(activeInstanceId);
					connectChild(page.browser, page.surface, activeInstanceId);
					if (closing === 'suspend') {
						await page.service.suspendWorkspace(
							page.browser.windowId,
							activeInstanceId
						);
					} else if (closing !== 'reload') {
						await page.service.unloadRetainedWorkbench(
							page.browser.windowId,
							'saved'
						);
					}
					if (closing.endsWith('reload')) {
						page = server.loadPage();
					}
					const dormant = (await page.service.getWindowState(
						page.browser.windowId
					)).instances.map(instance => instance.worktreePath);

					const reopened = await page.service.openWorkspace(
						page.browser.windowId,
						saved
					);
					const withEdits = hostedFolders(page.surface);
					server.backups.clear();
					await page.service.closeWorkspace(
						page.browser.windowId,
						reopened.activeInstanceId
					);
					await page.service.openWorkspace(page.browser.windowId, saved);

					assert.deepStrictEqual({
						dormant,
						withEdits,
						afterSaving: hostedFolders(page.surface),
						remembered: server.persisted()?.hostedPaths,
					}, {
						dormant: closing.startsWith('unload') ? [] : [savedAlias],
						withEdits: [savedAlias],
						afterSaving: [saved],
						remembered: [saved, savedAlias],
					});
				});
		}

		for (const reload of [false, true]) {
			test('finds edits under a stored spelling that was replaced' +
				(reload ? ' before a page reload' : ''), async () => {
					const server = createServer();
					let page = server.loadPage();
					const hostedAndClosed = [];
					server.backups.add(savedAlias);
					for (const path of [savedAlias, saved]) {
						await page.service.openWorkspace(page.browser.windowId, path);
						hostedAndClosed.push(...hostedFolders(page.surface));
						await page.service.closeWorkspace(page.browser.windowId);
						server.backups.clear();
					}

					server.backups.add(saved);
					server.respellSavedWorkbench(savedAlias);
					if (reload) {
						page = server.loadPage();
					}
					const marked = await page.service.getWorkbenchesWithBackups(
						[savedAlias]
					);
					await page.service.openWorkspace(page.browser.windowId, savedAlias);

					assert.deepStrictEqual({
						hostedAndClosed,
						marked,
						reopened: hostedFolders(page.surface),
					}, {
						hostedAndClosed: [savedAlias, saved],
						marked: [savedAlias],
						reopened: [saved],
					});
				});
		}

		test('prefers the edits under the spelling that was hosted most recently',
			async () => {
				const server = createServer();
				const otherAlias = '/repo/SAVED';
				server.backups.add(savedAlias).add(otherAlias);
				let page = server.loadPage();
				const host = async (path: string) => {
					await page.service.openWorkspace(page.browser.windowId, path);
					const folders = hostedFolders(page.surface);
					await page.service.closeWorkspace(page.browser.windowId);
					return folders;
				};
				const reopened = [];
				for (const path of [savedAlias, otherAlias, savedAlias]) {
					await host(path);
					page = server.loadPage();
					reopened.push(...await host(saved));
				}

				assert.deepStrictEqual({
					reopened,
					remembered: server.persisted()?.hostedPaths,
				}, {
					reopened: [savedAlias, otherAlias, savedAlias],
					remembered: [savedAlias, otherAlias],
				});
			});

		test('shows the unsaved edits of the row before those of another spelling',
			async () => {
				const server = createServer();
				server.backups.add(savedAlias);
				const { service, surface, browser } = server.loadPage();
				const openSavedRow = async () => {
					const { activeInstanceId } = await service.openWorkspace(
						browser.windowId,
						saved
					);
					const folders = hostedFolders(surface);
					await service.closeWorkspace(browser.windowId, activeInstanceId);
					return folders;
				};
				await service.openWorkspace(browser.windowId, savedAlias);
				await service.closeWorkspace(browser.windowId);

				server.backups.add(saved);
				const both = await openSavedRow();
				server.backups.delete(saved);
				const other = await openSavedRow();

				assert.deepStrictEqual({ both, other }, {
					both: [saved],
					other: [savedAlias],
				});
			});

		test('restores the spelling that older session state names', async () => {
			const server = createServer();
			server.backups.add(savedAlias);
			new SessionStorageWebHucodeShellPersistence(server.storage).save({
				retainedWorkbenches: [{
					id: 'saved',
					folderUri: URI.file(saved).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [],
				activeWorktreePath: savedAlias,
			});
			const { service, surface, browser } = server.loadPage('active');
			await service.getWindowState(browser.windowId);

			assert.deepStrictEqual(hostedFolders(surface), [savedAlias]);
		});

		test('opens the requested spelling when the lookup fails', async () => {
			const { service, surface, browser, logService } = createServer()
				.loadPage('none', async () => { throw new Error('unreadable'); });

			await service.openWorkspace(browser.windowId, savedAlias);

			assert.deepStrictEqual({
				folders: hostedFolders(surface),
				warnings: logService.warnings.length,
			}, { folders: [savedAlias], warnings: 1 });
		});

		test('opens the requested spelling when a repeated lookup fails',
			async () => {
				const server = createServer();
				const respelled = '/repo/SAVED';
				const started = new DeferredPromise<void>();
				const release = new DeferredPromise<void>();
				const lookups: (readonly string[])[] = [];
				const { service, surface, browser, logService } = server.loadPage(
					'none',
					async paths => {
						lookups.push(paths);
						if (lookups.length > 1) {
							throw new Error('unreadable');
						}
						void started.complete();
						await release.p;
						return foundBackups(saved);
					}
				);
				const opening = service.openWorkspace(browser.windowId, savedAlias);
				await started.p;

				server.respellSavedWorkbench(respelled);
				void release.complete();
				await opening;

				assert.deepStrictEqual({
					folders: hostedFolders(surface),
					lookups,
					warnings: logService.warnings.length,
				}, {
					folders: [savedAlias],
					lookups: [[savedAlias, saved], [savedAlias, respelled]],
					warnings: 1,
				});
			});

		for (const change of ['another tab removes the record', 'the row is closed'] as const) {
			test(`opens nothing when ${change} during the lookup`, async () => {
				const server = createServer();
				const started = new DeferredPromise<void>();
				const found = new DeferredPromise<IWebFolderBackups>();
				const { service, surface, browser } = server.loadPage('none', () => {
					void started.complete();
					return found.p;
				});
				const opening = service.openWorkspace(browser.windowId, savedAlias);
				await started.p;

				if (change === 'the row is closed') {
					await service.unloadRetainedWorkbench(browser.windowId, 'saved');
				} else {
					server.removeSavedWorkbench();
				}
				void found.complete(foundBackups(savedAlias));

				assert.deepStrictEqual({
					instances: (await opening).instances,
					folders: hostedFolders(surface),
				}, { instances: [], folders: [] });
			});
		}

		test('restores several folders with one lookup', async () => {
			const server = createServer();
			server.backups.add(savedAlias);
			new SessionStorageWebHucodeShellPersistence(server.storage).save({
				retainedWorkbenches: [{
					id: 'saved',
					folderUri: URI.file(saved).toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [{
					projectId: 'project',
					worktreePath: worktree.toLowerCase(),
				}],
				activeWorktreePath: worktree.toLowerCase(),
				hostedPaths: [savedAlias],
			});
			const { service, surface, browser } = server.loadPage('all');
			await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				folders: hostedFolders(surface),
				lookups: server.lookups,
			}, {
				folders: [worktree, savedAlias],
				lookups: [[worktree.toLowerCase(), worktree, saved, savedAlias]],
			});
		});

		/**
		 * A page whose saved workbench is restored once the catalog recovers.
		 * The restore waits in its folder check or in its lookup.
		 */
		async function startRecoveryRestore(
			wait: 'folder check' | 'lookup',
			residentWorkspaces: IWebHucodeShellPersistedState[
				'residentWorkspaces'
			] = []
		) {
			let catalog: ProjectCatalogSnapshot = {
				epoch: 'spelling-recovery',
				revision: 1,
				projects: [],
				workbenches: [{ id: 'saved', folderUri: URI.file(saved), order: 0 }],
			};
			const imported = catalog;
			const catalogs = disposables.add(new Emitter<ProjectCatalogSnapshot>());
			const changeCatalog = (
				workbenches: ProjectCatalogSnapshot['workbenches']
			) => {
				catalog = { ...catalog, revision: catalog.revision + 1, workbenches };
				catalogs.fire(catalog);
			};
			const started = new DeferredPromise<void>();
			const release = new DeferredPromise<void>();
			let folderExists = true;
			/** Holds only the first call of the recovery. */
			const hold = async (call: typeof wait) => {
				const isHeld = call === wait && catalog.revision > 1 &&
					!started.isSettled;
				if (isHeld) {
					void started.complete();
					await release.p;
				}
				return isHeld;
			};
			const page = createService(
				new FakeBrowserAdapter(),
				new FakePersistence({
					retainedWorkbenches: [{
						id: 'legacy',
						folderUri: URI.file(savedAlias).toJSON(),
						desiredState: 'loaded',
						order: 0,
					}],
					residentWorkspaces,
				}),
				'all',
				{
					exists: async () =>
						!await hold('folder check') || folderExists,
				},
				undefined,
				undefined,
				{
					onDidChangeCatalog: catalogs.event,
					getProjects: async () => [],
					getCatalog: async () => catalog,
					importWorkbenches: async () => {
						if (catalog.revision === 1) {
							throw new Error('startup unavailable');
						}
						return {
							catalog: imported,
							outcomes: [{
								legacyId: 'legacy',
								kind: 'workbench',
								workbenchId: 'saved',
							}],
						};
					},
					removeWorkbench: async id => changeCatalog(
						catalog.workbenches.filter(workbench => workbench.id !== id)
					),
					setLastActiveWorktree: async () => { },
				},
				false,
				undefined,
				undefined,
				async () => {
					await hold('lookup');
					return foundBackups(savedAlias);
				}
			);
			await page.service.getWindowState(page.browser.windowId);
			changeCatalog(catalog.workbenches);
			await started.p;
			return {
				...page,
				/** Lets the restore finish and waits for the catalog after it. */
				finish: async (heldFolderExists = true) => {
					folderExists = heldFolderExists;
					changeCatalog([...catalog.workbenches, {
						id: 'later',
						folderUri: URI.file('/repo/later'),
						order: 1,
					}]);
					const finished = Event.toPromise(Event.filter(
						page.service.onDidChangeWindowState,
						({ state }) => !!state.retainedWorkbenches?.some(record =>
							record.id === 'later')
					));
					void release.complete();
					await finished;
				},
			};
		}

		test('a folder opened during the lookup of a recovery restore is hosted once',
			async () => {
				const { service, surface, browser, finish } =
					await startRecoveryRestore('lookup');

				const opened = await service.openWorkspace(browser.windowId, saved);
				await finish();

				assert.deepStrictEqual({
					instances: (await service.getWindowState(browser.windowId))
						.instances.map(instance => instance.instanceId),
					folders: hostedFolders(surface),
				}, {
					instances: [opened.activeInstanceId],
					folders: [savedAlias],
				});
			});

		for (const wait of ['folder check', 'lookup'] as const) {
			for (const closing of ['dismiss', 'unload', 'suspend'] as const) {
				test(`a recovery restore respects a ${closing} during its ${wait}`,
					async () => {
						// A workbench can be suspended only while it is hosted. This
						// one is, because its project was still known at startup.
						const { service, surface, browser, finish } =
							await startRecoveryRestore(wait, closing === 'suspend'
								? [{ projectId: 'gone', worktreePath: savedAlias }]
								: []);
						if (closing === 'suspend') {
							const { activeInstanceId } = await service.getWindowState(
								browser.windowId
							);
							assert.ok(activeInstanceId);
							connectChild(browser, surface, activeInstanceId);
							await service.suspendWorkspace(
								browser.windowId,
								activeInstanceId
							);
						} else if (closing === 'unload') {
							await service.unloadRetainedWorkbench(
								browser.windowId,
								'saved'
							);
						} else {
							await service.dismissRetainedWorkbench(
								browser.windowId,
								'saved'
							);
						}
						const savedRows = new Set<string | undefined>();
						disposables.add(service.onDidChangeWindowState(({ state }) =>
							savedRows.add(state.retainedWorkbenches?.find(record =>
								record.id === 'saved')?.desiredState)));
						await finish();
						const state = await service.getWindowState(browser.windowId);

						assert.deepStrictEqual({
							savedRows: [...savedRows],
							instances: state.instances.map(instance => instance.state),
							activeInstanceId: state.activeInstanceId,
							folders: hostedFolders(surface),
						}, {
							savedRows: [{
								dismiss: undefined,
								unload: 'unloaded',
								suspend: 'loaded',
							}[closing]],
							instances: closing === 'suspend' ? ['dormant'] : [],
							activeInstanceId: undefined,
							folders: [],
						});
					});
			}
		}

		test('a late folder check of a recovery restore leaves a reopened row alone',
			async () => {
				const { service, surface, browser, finish } =
					await startRecoveryRestore('folder check');
				await service.unloadRetainedWorkbench(browser.windowId, 'saved');
				await service.openWorkspace(browser.windowId, saved);

				await finish(false);

				const { retainedWorkbenches } = await service.getWindowState(
					browser.windowId
				);
				const record = retainedWorkbenches?.find(({ id }) => id === 'saved');
				assert.deepStrictEqual({
					desiredState: record?.desiredState,
					folderStatus: record?.folderStatus,
					folders: hostedFolders(surface),
				}, {
					desiredState: 'loaded',
					folderStatus: undefined,
					folders: [savedAlias],
				});
			});

		for (const lookup of ['finds nothing', 'fails'] as const) {
			test(`remembers a spelling when a lookup ${lookup}`, async () => {
				const server = createServer();
				let page = server.loadPage();
				const openSavedRow = async () => {
					const { activeInstanceId } = await page.service.openWorkspace(
						page.browser.windowId,
						saved
					);
					const folders = hostedFolders(page.surface);
					await page.service.closeWorkspace(
						page.browser.windowId,
						activeInstanceId
					);
					return folders;
				};
				server.backups.add(savedAlias);
				await page.service.openWorkspace(page.browser.windowId, savedAlias);
				await page.service.closeWorkspace(page.browser.windowId);
				server.backups.clear();
				if (lookup === 'fails') {
					server.unreadable.add(savedAlias);
				}
				const withoutEdits = await openSavedRow();

				server.unreadable.clear();
				server.backups.add(savedAlias);
				const withLaterEdits = await openSavedRow();
				page = server.loadPage();

				assert.deepStrictEqual({
					withoutEdits,
					withLaterEdits,
					afterReload: await openSavedRow(),
				}, {
					withoutEdits: [saved],
					withLaterEdits: [savedAlias],
					afterReload: [savedAlias],
				});
			});
		}

		test('remembers the stored spelling when the catalog reports another one',
			async () => {
				const server = createServer();
				server.backups.add(saved);
				const firstPage = server.loadPage();
				await firstPage.service.openWorkspace(
					firstPage.browser.windowId,
					saved
				);
				await firstPage.service.closeWorkspace(firstPage.browser.windowId);
				const { service, surface, browser } = server.loadPage();
				await service.getWindowState(browser.windowId);

				server.respellSavedWorkbench(savedAlias);
				await service.openWorkspace(browser.windowId, savedAlias);

				assert.deepStrictEqual(hostedFolders(surface), [saved]);
			});

		test('opens a new window under the spelling that has the unsaved edits',
			async () => {
				const server = createServer();
				server.backups.add(savedAlias);
				const { service, surface, browser } = server.loadPage();
				const host = async (path: string) => {
					const { activeInstanceId } = await service.openWorkspace(
						browser.windowId,
						path
					);
					assert.ok(activeInstanceId);
					connectChild(browser, surface, activeInstanceId);
					return activeInstanceId;
				};
				await host(savedAlias);
				const hosted = await openInNewWindow(service, saved);
				const unloaded = await openInNewWindow(service, saved);
				await service.suspendWorkspace(browser.windowId, await host(saved));
				server.backups.clear();
				const dormantWithoutEdits = await openInNewWindow(service, saved);
				server.backups.add(savedAlias);
				await host(savedAlias);
				server.backups.clear();
				const hostedWithoutEdits = await openInNewWindow(service, saved);

				assert.deepStrictEqual({
					hosted,
					unloaded,
					dormantWithoutEdits,
					hostedWithoutEdits,
				}, {
					hosted: [savedAlias],
					unloaded: [savedAlias],
					dormantWithoutEdits: [saved],
					hostedWithoutEdits: [savedAlias],
				});
			});

		for (const change of ['dismissed', 'unloaded', 'hosted'] as const) {
			test(`a new window respects a row that is ${change} during its lookup`,
				async () => {
					const started = new DeferredPromise<void>();
					const release = new DeferredPromise<void>();
					let lookups = 0;
					const { service, browser } = createServer().loadPage(
						'none',
						async () => {
							if (++lookups > 1) {
								return foundBackups(savedAlias);
							}
							void started.complete();
							await release.p;
							return foundBackups();
						}
					);
					const opening = openInNewWindow(service, savedAlias);
					await started.p;

					if (change === 'dismissed') {
						await service.dismissRetainedWorkbench(
							browser.windowId,
							'saved'
						);
					} else if (change === 'unloaded') {
						await service.unloadRetainedWorkbench(
							browser.windowId,
							'saved'
						);
					} else {
						await service.openWorkspace(browser.windowId, savedAlias);
					}
					void release.complete();

					assert.deepStrictEqual(
						await opening,
						change === 'hosted' ? [savedAlias] : []
					);
				});
		}

		test('Projects and Remove Worktree find edits under the remembered spelling',
			async () => {
				const server = createServer();
				const alias = worktree.toLowerCase();
				server.backups.add(alias);
				server.unreadable.add(caller);
				const { service, browser, logService } = server.loadPage();
				await service.openWorkspace(browser.windowId, alias);
				await service.closeWorkspace(browser.windowId);
				const adapter = new WebShellControllerServiceAdapter(service);
				const lookedUp = new DeferredPromise<void>();
				const dots = disposables.add(new ProjectSwitcherBackups(
					paths => adapter.getWorkbenchesWithBackups(paths),
					() => void lookedUp.complete(),
					new NullLogService()
				));

				dots.update([worktree, caller, saved].map(path => ({
					path,
					instanceId: undefined,
					state: undefined,
					hasUnsavedEdits: undefined,
				})));
				await lookedUp.p;

				assert.deepStrictEqual({
					dots: [...dots.workbenchesWithBackups],
					warnings: logService.warnings.length,
					remove: await hasUnsavedWorktreeEdits(
						worktree,
						adapter,
						logService,
						false
					),
				}, { dots: [worktree], warnings: 1, remove: true });
			});

		test('an unreadable spelling opens the folder as requested unless edits come first',
			async () => {
				const requested = '/repo/SAVED';
				const open = async (options: {
					readonly backups: readonly string[];
					readonly unreadable: readonly string[];
				}) => {
					const server = createServer();
					new SessionStorageWebHucodeShellPersistence(server.storage).save({
						retainedWorkbenches: [],
						residentWorkspaces: [],
						hostedPaths: [savedAlias],
					});
					const { service, surface, browser, logService } =
						server.loadPage();
					options.backups.forEach(path => server.backups.add(path));
					options.unreadable.forEach(path => server.unreadable.add(path));
					await service.openWorkspace(browser.windowId, requested);
					return [...hostedFolders(surface), logService.warnings.length];
				};

				assert.deepStrictEqual({
					unreadableBeforeEdits: await open({
						backups: [saved],
						unreadable: [savedAlias],
					}),
					editsBeforeUnreadable: await open({
						backups: [savedAlias],
						unreadable: [saved],
					}),
				}, {
					unreadableBeforeEdits: [requested, 1],
					editsBeforeUnreadable: [savedAlias, 1],
				});
			});

		test('restores the other folders by their edits when one is unreadable',
			async () => {
				const server = createServer();
				const alias = worktree.toLowerCase();
				server.backups.add(savedAlias);
				server.unreadable.add(worktree);
				new SessionStorageWebHucodeShellPersistence(server.storage).save({
					retainedWorkbenches: [{
						id: 'saved',
						folderUri: URI.file(saved).toJSON(),
						desiredState: 'loaded',
						order: 0,
					}],
					residentWorkspaces: [{
						projectId: 'project',
						worktreePath: alias,
					}],
					activeWorktreePath: alias,
					hostedPaths: [savedAlias],
				});
				const { service, surface, browser, logService } =
					server.loadPage('all');
				await service.getWindowState(browser.windowId);

				assert.deepStrictEqual({
					folders: hostedFolders(surface),
					warnings: logService.warnings.length,
				}, { folders: [alias, savedAlias], warnings: 1 });
			});

		test('uses the spelling that a project stores during the lookup',
			async () => {
				const promoted = '/repo/SAVED';
				const started = new DeferredPromise<void>();
				const release = new DeferredPromise<void>();
				const lookups: (readonly string[])[] = [];
				const { service, surface, browser } = createServer().loadPage(
					'none',
					async paths => {
						lookups.push(paths);
						void started.complete();
						await release.p;
						return foundBackups();
					}
				);
				const opening = service.openWorkspace(browser.windowId, savedAlias);
				await started.p;

				await service.promoteRetainedWorkbenchProjectFolders(
					browser.windowId,
					[{ projectId: 'project', folderUri: URI.file(promoted).toJSON() }]
				);
				void release.complete();
				await opening;

				assert.deepStrictEqual({
					folders: hostedFolders(surface),
					lookups,
				}, {
					folders: [promoted],
					lookups: [[savedAlias, saved], [savedAlias, promoted]],
				});
			});

		test('looks nothing up while every known spelling is the same',
			async () => {
				const server = createServer();
				let page = server.loadPage('all');
				for (const path of [saved, worktree]) {
					await page.service.openWorkspace(page.browser.windowId, path);
				}
				page = server.loadPage('all');
				await page.service.getWindowState(page.browser.windowId);
				await page.service.closeWorkspace(page.browser.windowId);
				await page.service.getFolderPathToOpen(worktree);
				await page.service.openWorkspace(page.browser.windowId, worktree);

				assert.deepStrictEqual({
					folders: hostedFolders(page.surface).toSorted(),
					lookups: server.lookups,
				}, { folders: [worktree, saved], lookups: [] });
			});

		test('keeps the drive letter that the catalog reports', async () => {
			const exactPath = 'C:/Repo';
			const project = navigationProjectRecord('windows', exactPath);
			const catalog: ProjectCatalogSnapshot = {
				epoch: 'windows', revision: 0, projects: [project], workbenches: [],
			};
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'none',
				undefined,
				undefined,
				undefined,
				{
					getProjects: async () => catalog.projects,
					getCatalog: async () => catalog,
					importWorkbenches: async () => ({ catalog, outcomes: [] }),
					setLastActiveWorktree: async () => { },
				},
				false
			);
			await service.promoteRetainedWorkbenchProjectFolders(browser.windowId, [{
				projectId: project.id,
				folderUri: URI.file(exactPath).toJSON(),
			}]);

			await service.openWorkspace(browser.windowId, 'c:/repo');
			await service.openWorkspace(browser.windowId, 'c:\\repo');

			assert.deepStrictEqual(hostedFolders(surface), ['/C:/Repo']);
		});

		test('two spellings are two folders where letter case matters', async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [],
				activeWorktreePath: savedAlias,
				hostedPaths: [savedAlias],
			});
			let lookups = 0;
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				undefined,
				undefined,
				undefined,
				undefined,
				true,
				undefined,
				undefined,
				async () => {
					lookups++;
					return foundBackups();
				}
			);
			await service.openWorkspace(browser.windowId, saved);
			await service.openWorkspace(browser.windowId, savedAlias);

			assert.deepStrictEqual({
				folders: hostedFolders(surface),
				newWindow: await service.getFolderPathToOpen('/repo/SAVED'),
				lookups,
				remembered: persistence.state?.hostedPaths,
			}, {
				folders: [saved, savedAlias],
				newWindow: '/repo/SAVED',
				lookups: 0,
				remembered: undefined,
			});
		});
	});

	suite('closing the row of a waiting open', () => {
		const target = '/tmp/closed-while-opening';

		/**
		 * Folder checks that wait until a test settles them, in call order. The
		 * restore checks each saved folder first, and gets its answer at once.
		 */
		function createHeldFolderChecks(restoreChecks = 0) {
			const checks = Array.from({ length: 2 }, () => ({
				started: new DeferredPromise<void>(),
				exists: new DeferredPromise<boolean>(),
			}));
			let next = 0;
			return {
				checks,
				folderAccess: {
					exists: (path: string) => {
						if (path !== target || restoreChecks > 0) {
							restoreChecks--;
							return Promise.resolve(true);
						}
						const check = checks[next++];
						void check.started.complete();
						return check.exists.p;
					},
				},
			};
		}

		/** A project manager that saves `target` and can hold one of its calls. */
		function createProjectManager() {
			let catalog: ProjectCatalogSnapshot = {
				epoch: 'closed-row',
				revision: 0,
				projects: [],
				workbenches: [{ id: 'target', folderUri: URI.file(target), order: 0 }],
			};
			type HeldCall = 'getProjects' | 'getCatalog' | 'ensureWorkbench';
			let held: {
				readonly call: HeldCall;
				readonly started: DeferredPromise<void>;
				readonly release: DeferredPromise<void>;
			} | undefined;
			const wait = async (call: HeldCall) => {
				if (held?.call === call) {
					const { started, release } = held;
					held = undefined;
					void started.complete();
					await release.p;
				}
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => {
					await wait('getProjects');
					return [];
				},
				getCatalog: async () => {
					const snapshot = catalog;
					await wait('getCatalog');
					return snapshot;
				},
				importWorkbenches: async () => ({ catalog, outcomes: [] }),
				ensureWorkbench: async uri => {
					await wait('ensureWorkbench');
					let workbench = catalog.workbenches.find(candidate =>
						candidate.folderUri.fsPath === uri.fsPath);
					const created = !workbench;
					if (!workbench) {
						workbench = {
							id: `saved-${uri.fsPath}`,
							folderUri: uri,
							order: catalog.workbenches.length,
						};
						catalog = {
							...catalog,
							workbenches: [...catalog.workbenches, workbench],
						};
					}
					return { kind: 'workbench', created, workbench };
				},
				removeWorkbench: async id => {
					catalog = {
						...catalog,
						workbenches: catalog.workbenches.filter(candidate =>
							candidate.id !== id),
					};
				},
				setLastActiveWorktree: async () => { },
			};
			return {
				manager,
				hold: (call: HeldCall) => held = {
					call,
					started: new DeferredPromise<void>(),
					release: new DeferredPromise<void>(),
				},
				savedPaths: () => catalog.workbenches.map(workbench =>
					workbench.folderUri.fsPath),
			};
		}

		function rows(state: IHucodeHostedWorkspaceState) {
			return {
				instances: state.instances.map(instance => [
					instance.worktreePath,
					instance.state,
				]),
				retained: state.retainedWorkbenches?.map(record => [
					URI.revive(record.folderUri).fsPath,
					record.desiredState,
					record.folderStatus,
				]),
			};
		}

		for (const wait of ['project list', 'saved catalog', 'folder check'] as const) {
			test(`a dismissal drops a hosted navigation during its ${wait}`,
				async () => {
					const caller = '/tmp/closed-while-opening-caller';
					const { checks, folderAccess } = createHeldFolderChecks();
					const projects = createProjectManager();
					const { service, surface, browser } = createService(
						new FakeBrowserAdapter(),
						undefined,
						'none',
						folderAccess,
						undefined,
						undefined,
						projects.manager
					);
					const opened = await service.openWorkspace(browser.windowId, caller);
					assert.ok(opened.activeInstanceId);
					const child = connectCurrentChild(
						browser,
						surface,
						opened.activeInstanceId
					);
					const held = wait === 'folder check'
						? undefined
						: projects.hold(wait === 'project list'
							? 'getProjects'
							: 'getCatalog');
					const navigation = child.shell.navigateToFolder({
						folderUri: URI.file(target).toJSON(),
					});
					await (held?.started ?? checks[0].started).p;

					await service.dismissRetainedWorkbench(browser.windowId, 'target');
					void held?.release.complete();
					void checks[0].exists.complete(true);

					assert.deepStrictEqual({
						outcome: await navigation,
						saved: projects.savedPaths(),
						paths: rows(await service.getWindowState(browser.windowId))
							.retained?.map(([path]) => path),
						iframes: surface.querySelectorAll('iframe').length,
					}, {
						outcome: HucodeHostedShellOperationOutcome.Superseded,
						saved: [caller],
						paths: [caller],
						iframes: 1,
					});
				});
		}

		test('a dismissal drops an added workbench during its catalog wait',
			async () => {
				const { checks, folderAccess } = createHeldFolderChecks();
				void checks[0].exists.complete(true);
				const projects = createProjectManager();
				const { service, browser } = createService(
					new FakeBrowserAdapter(),
					undefined,
					'none',
					folderAccess,
					undefined,
					undefined,
					projects.manager
				);
				await service.getWindowState(browser.windowId);
				const held = projects.hold('getCatalog');
				const opening = service.retainAndOpenWorkbench(
					browser.windowId,
					URI.file(target).toJSON()
				);
				await held.started.p;

				await service.dismissRetainedWorkbench(browser.windowId, 'target');
				void held.release.complete();

				assert.deepStrictEqual({
					...rows(await opening),
					saved: projects.savedPaths(),
				}, { instances: [], retained: [], saved: [] });
			});

		for (const entryPoint of ['open', 'add', 'navigate'] as const) {
			for (const call of ['ensureWorkbench', 'getCatalog'] as const) {
				for (const dismissed of [true, false]) {
					test(`a failing ${call} ${dismissed ? 'is ignored after a dismissal' : 'fails a current request'} (${entryPoint})`,
						async () => {
							const caller = '/tmp/closed-while-opening-caller';
							const projects = createProjectManager();
							const { service, surface, browser } = createService(
								new FakeBrowserAdapter(),
								undefined,
								'none',
								{ exists: async () => true },
								undefined,
								undefined,
								projects.manager
							);
							const opened = await service.openWorkspace(
								browser.windowId,
								caller
							);
							assert.ok(opened.activeInstanceId);
							const child = connectCurrentChild(
								browser,
								surface,
								opened.activeInstanceId
							);
							if (entryPoint === 'open') {
								// Only a folder without a row asks the catalog.
								await service.dismissRetainedWorkbench(
									browser.windowId,
									'target'
								);
							}
							const held = projects.hold(call);
							const request = entryPoint === 'navigate'
								? child.shell.navigateToFolder({
									folderUri: URI.file(target).toJSON(),
								})
								: entryPoint === 'add'
									? service.retainAndOpenWorkbench(
										browser.windowId,
										URI.file(target).toJSON()
									)
									: service.openWorkspace(browser.windowId, target);
							await held.started.p;

							if (dismissed) {
								if (entryPoint === 'open') {
									// A second request adds the row that is closed.
									await service.retainAndOpenWorkbench(
										browser.windowId,
										URI.file(target).toJSON()
									);
								}
								const state = await service.getWindowState(browser.windowId);
								const row = state.retainedWorkbenches?.find(record =>
									URI.revive(record.folderUri).fsPath === target);
								assert.ok(row);
								const dismissal = service.dismissRetainedWorkbench(
									browser.windowId,
									row.id
								);
								const instance = state.instances.find(candidate =>
									candidate.worktreePath === target);
								if (instance) {
									connectChild(browser, surface, instance.instanceId);
								}
								await dismissal;
							}
							void held.release.error(new Error('catalog unavailable'));
							const result = await request.then(
								value => typeof value === 'string' ? value : 'resolved',
								error => error.message
							);

							assert.deepStrictEqual({
								result,
								hasRow: rows(await service.getWindowState(browser.windowId))
									.retained?.some(([path]) => path === target),
							}, {
								result: entryPoint === 'navigate'
									? dismissed
										? HucodeHostedShellOperationOutcome.Superseded
										: HucodeHostedShellOperationOutcome.Rejected
									: dismissed ? 'resolved' : 'catalog unavailable',
								hasRow: !dismissed && entryPoint !== 'open',
							});
						});
				}
			}
		}

		for (const order of ['older first', 'newer first'] as const) {
			test(`an unload drops only the opens before it (${order})`, async () => {
				const { checks, folderAccess } = createHeldFolderChecks();
				const { service, surface, browser } = createService(
					new FakeBrowserAdapter(),
					undefined,
					'active',
					folderAccess
				);
				const older = service.openWorkspace(browser.windowId, target);
				await checks[0].started.p;
				const pending = await service.getWindowState(browser.windowId);
				await service.unloadRetainedWorkbench(
					browser.windowId,
					pending.retainedWorkbenches![0].id
				);
				const newer = service.openWorkspace(browser.windowId, target);
				await checks[1].started.p;

				// The folder came back between the two checks.
				const settleOlder = async () => {
					void checks[0].exists.complete(false);
					await older;
				};
				const settleNewer = async () => {
					void checks[1].exists.complete(true);
					await newer;
				};
				if (order === 'older first') {
					await settleOlder();
					await settleNewer();
				} else {
					await settleNewer();
					await settleOlder();
				}

				assert.deepStrictEqual({
					...rows(await service.getWindowState(browser.windowId)),
					iframes: surface.querySelectorAll('iframe').length,
				}, {
					instances: [[target, 'loading']],
					retained: [[target, 'loaded', undefined]],
					iframes: 1,
				});
			});
		}

		test('unloading a dormant project worktree drops its open', async () => {
			const { checks, folderAccess } = createHeldFolderChecks(1);
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				new FakePersistence({
					retainedWorkbenches: [],
					residentWorkspaces: [{
						projectId: 'project',
						worktreePath: target,
					}],
				}),
				'none',
				folderAccess
			);
			const before = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(rows(before).instances, [[target, 'dormant']]);
			const opening = service.openWorkspace(
				browser.windowId,
				target,
				'project'
			);
			await checks[0].started.p;

			await service.closeWorkspace(
				browser.windowId,
				before.instances[0].instanceId
			);
			void checks[0].exists.complete(true);
			await opening;

			assert.deepStrictEqual({
				...rows(await service.getWindowState(browser.windowId)),
				iframes: surface.querySelectorAll('iframe').length,
			}, { instances: [], retained: [], iframes: 0 });
		});

		test('suspending a row drops an earlier open', async () => {
			const { checks, folderAccess } = createHeldFolderChecks();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				folderAccess
			);
			const earlier = service.openWorkspace(browser.windowId, target);
			await checks[0].started.p;
			void checks[1].exists.complete(true);
			const opened = await service.openWorkspace(browser.windowId, target);
			assert.ok(opened.activeInstanceId);
			connectChild(browser, surface, opened.activeInstanceId);

			await service.suspendWorkspace(
				browser.windowId,
				opened.activeInstanceId
			);
			void checks[0].exists.complete(true);
			await earlier;

			assert.deepStrictEqual({
				...rows(await service.getWindowState(browser.windowId)),
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instances: [[target, 'dormant']],
				retained: [[target, 'loaded', undefined]],
				iframes: 0,
			});
		});

		for (const dismissed of [true, false]) {
			test(`a failing folder check ${dismissed ? 'is ignored after a dismissal' : 'rejects a current open'}`,
				async () => {
					const { checks, folderAccess } = createHeldFolderChecks();
					const { service, browser } = createService(
						new FakeBrowserAdapter(),
						undefined,
						'active',
						folderAccess
					);
					const opening = service.openWorkspace(browser.windowId, target);
					await checks[0].started.p;
					if (dismissed) {
						const pending = await service.getWindowState(browser.windowId);
						await service.dismissRetainedWorkbench(
							browser.windowId,
							pending.retainedWorkbenches![0].id
						);
					}
					void checks[0].exists.error(new Error('provider unavailable'));

					if (dismissed) {
						assert.deepStrictEqual(rows(await opening), {
							instances: [],
							retained: [],
						});
					} else {
						await assert.rejects(opening, /provider unavailable/);
					}
				});
		}

		test('focusing a workbench reports a row closed during its folder check as handled',
			async () => {
				const { checks, folderAccess } = createHeldFolderChecks(1);
				const { service, browser } = createService(
					new FakeBrowserAdapter(),
					new FakePersistence({
						retainedWorkbenches: [{
							id: 'target',
							folderUri: URI.file(target).toJSON(),
							desiredState: 'loaded',
							order: 0,
						}],
						residentWorkspaces: [],
					}),
					'none',
					folderAccess
				);
				await service.getWindowState(browser.windowId);
				const focusing = service.focusHostedWorkspaceByPath(target);
				await checks[0].started.p;

				await service.dismissRetainedWorkbench(browser.windowId, 'target');
				void checks[0].exists.complete(true);

				// `false` would make the caller open the folder.
				assert.strictEqual(await focusing, true);
				assert.deepStrictEqual(
					rows(await service.getWindowState(browser.windowId)),
					{ instances: [], retained: [] }
				);
			});

		for (const close of ['unload', 'dismiss'] as const) {
			test(`a focus request during startup does not reopen a row closed after it (${close})`,
				async () => {
					const { checks, folderAccess } = createHeldFolderChecks();
					const { service, browser } = createService(
						new FakeBrowserAdapter(),
						new FakePersistence({
							retainedWorkbenches: [{
								id: 'target',
								folderUri: URI.file(target).toJSON(),
								desiredState: 'loaded',
								order: 0,
							}],
							residentWorkspaces: [],
						}),
						'none',
						folderAccess
					);
					await checks[0].started.p;
					const focusing = service.focusHostedWorkspaceByPath(target);
					const closing = close === 'unload'
						? service.unloadRetainedWorkbench(browser.windowId, 'target')
						: service.dismissRetainedWorkbench(browser.windowId, 'target');
					void checks[1].exists.complete(true);

					void checks[0].exists.complete(true);
					await closing;

					assert.deepStrictEqual({
						focused: await focusing,
						checkedAgain: checks[1].started.isSettled,
						...rows(await service.getWindowState(browser.windowId)),
					}, {
						focused: true,
						checkedAgain: false,
						instances: [],
						retained: close === 'unload'
							? [[target, 'unloaded', undefined]]
							: [],
					});
				});
		}

		test('a dropped focus request does not activate a newer workbench',
			async () => {
				const other = '/tmp/closed-while-opening-other';
				const { checks, folderAccess } = createHeldFolderChecks(1);
				const { service, browser } = createService(
					new FakeBrowserAdapter(),
					new FakePersistence({
						retainedWorkbenches: [{
							id: 'target',
							folderUri: URI.file(target).toJSON(),
							desiredState: 'loaded',
							order: 0,
						}],
						residentWorkspaces: [],
					}),
					'none',
					folderAccess
				);
				await service.getWindowState(browser.windowId);
				const focusing = service.focusHostedWorkspaceByPath(target);
				await checks[0].started.p;
				await service.unloadRetainedWorkbench(browser.windowId, 'target');
				void checks[1].exists.complete(true);
				await service.openWorkspace(browser.windowId, target);
				await service.openWorkspace(browser.windowId, other);

				void checks[0].exists.complete(true);

				assert.strictEqual(await focusing, true);
				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					active: state.instances.find(instance =>
						instance.instanceId === state.activeInstanceId)?.worktreePath,
					paths: state.instances.map(instance => instance.worktreePath).sort(),
				}, { active: other, paths: [target, other] });
			});
	});

	test('retains missing folders without creating restored iframes', async () => {
		let existsCalls = 0;
		const persistence = new FakePersistence({
			retainedWorkbenches: [{
				id: 'missing',
				folderUri: URI.file('/tmp/missing').toJSON(),
				desiredState: 'loaded',
				order: 0,
			}],
			residentWorkspaces: [],
			activeWorktreePath: '/tmp/missing',
		});
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence,
			'active',
			{
				exists: async () => {
					existsCalls++;
					return false;
				}
			}
		);

		const state = await service.getWindowState(browser.windowId);
		assert.deepStrictEqual({
			instances: state.instances,
			desiredState: state.retainedWorkbenches?.[0].desiredState,
			folderStatus: state.retainedWorkbenches?.[0].folderStatus,
			iframes: surface.querySelectorAll('iframe').length,
		}, {
			instances: [],
			desiredState: 'unloaded',
			folderStatus: 'missing',
			iframes: 0,
		});

		const restored = createService(
			new FakeBrowserAdapter(),
			persistence,
			'active',
			{
				exists: async () => {
					existsCalls++;
					return false;
				}
			}
		);
		await restored.service.getWindowState(restored.browser.windowId);
		assert.strictEqual(existsCalls, 1);
	});

	test('falls back to an available workbench when active restore is missing',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [{
					id: 'missing',
					folderUri: URI.file('/tmp/missing').toJSON(),
					desiredState: 'loaded',
					order: 0,
				}, {
					id: 'available',
					folderUri: URI.file('/tmp/available').toJSON(),
					desiredState: 'loaded',
					order: 1,
					lastActiveAt: 20,
				}],
				residentWorkspaces: [],
				activeWorktreePath: '/tmp/missing',
			});
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				{ exists: async path => path === '/tmp/available' }
			);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				instances: state.instances.map(instance => [
					instance.worktreePath,
					instance.state,
				]),
				missingStatus: state.retainedWorkbenches?.[0].folderStatus,
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instances: [['/tmp/available', 'loading']],
				missingStatus: 'missing',
				iframes: 1,
			});
		}
	);

	test('project restore metadata wins retained path overlap', async () => {
		const persistence = new FakePersistence({
			retainedWorkbenches: [{
				id: 'retained-project',
				folderUri: URI.file('/tmp/project').toJSON(),
				desiredState: 'loaded',
				order: 0,
			}],
			residentWorkspaces: [{
				projectId: 'project',
				worktreePath: '/tmp/project',
			}],
			activeWorktreePath: '/tmp/project',
		});
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence,
			'active',
			{ exists: async () => true }
		);

		const state = await service.getWindowState(browser.windowId);

		assert.strictEqual(state.instances[0].projectId, 'project');
		const instanceId = state.instances[0].instanceId;
		const child = connectChild(browser, surface, instanceId);
		await crashConnectedInstance(
			service,
			child.workbench,
			browser.windowId,
			instanceId
		);
		const crashed = await service.getWindowState(browser.windowId);
		assert.strictEqual(
			crashed.retainedWorkbenches?.[0].desiredState,
			'unloaded'
		);
	});

	test('rejects an explicit missing folder before iframe creation', async () => {
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			undefined,
			'active',
			{ exists: async () => false }
		);

		await assert.rejects(
			service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/missing').toJSON()
			),
			/'\/tmp\/missing'/
		);
		const state = await service.getWindowState(browser.windowId);
		assert.deepStrictEqual({
			instances: state.instances,
			folderStatus: state.retainedWorkbenches?.[0].folderStatus,
			iframes: surface.querySelectorAll('iframe').length,
		}, {
			instances: [],
			folderStatus: 'missing',
			iframes: 0,
		});
	});

	test('preserves retained restore intent after a transient stat failure',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [{
					id: 'scratch',
					folderUri: URI.file('/tmp/scratch').toJSON(),
					desiredState: 'loaded',
					order: 0,
				}],
				residentWorkspaces: [],
				activeWorktreePath: '/tmp/scratch',
			});
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				{ exists: async () => { throw new Error('offline'); } }
			);

			const state = await service.getWindowState(browser.windowId);

			assert.deepStrictEqual({
				instances: state.instances,
				desiredState: state.retainedWorkbenches?.[0].desiredState,
				folderStatus: state.retainedWorkbenches?.[0].folderStatus,
			}, {
				instances: [],
				desiredState: 'loaded',
				folderStatus: undefined,
			});
		}
	);

	test('reuses an available workbench without repeating folder preflight',
		async () => {
			let folderExists = true;
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'active',
				{ exists: async () => folderExists }
			);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/loading').toJSON()
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);

			folderExists = false;
			const reused = await service.openWorkspace(
				browser.windowId,
				'/tmp/loading'
			);

			assert.deepStrictEqual({
				instanceIds: reused.instances.map(instance => instance.instanceId),
				folderStatus: reused.retainedWorkbenches?.[0].folderStatus,
				iframes: surface.querySelectorAll('iframe').length,
			}, {
				instanceIds: [instanceId],
				folderStatus: undefined,
				iframes: 1,
			});
		}
	);

	test('persists one complete snapshot after restoring all workbenches',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'one',
					worktreePath: '/tmp/one',
					lastActiveAt: 20,
				}, {
					projectId: 'two',
					worktreePath: '/tmp/two',
					lastActiveAt: 10,
				}],
				activeWorktreePath: '/tmp/one',
			});
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'all'
			);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(
				state.instances.map(instance => instance.worktreePath),
				['/tmp/one', '/tmp/two']
			);
			assert.strictEqual(persistence.saveCalls, 1);
			assert.deepStrictEqual(
				persistence.state?.residentWorkspaces.map(
					entry => entry.worktreePath
				),
				['/tmp/one', '/tmp/two']
			);
		}
	);

	test('ignores retained reconciliation for another window', async () => {
		const persistence = new FakePersistence({
			retainedWorkbenches: [{
				id: 'retained',
				folderUri: URI.file('/tmp/promoted').toJSON(),
				desiredState: 'loaded',
				order: 0,
			}],
			residentWorkspaces: [],
		});
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence,
			'none'
		);

		const state = await service
			.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
				browser.windowId + 1,
				[{
					projectId: 'project',
					folderUris: [URI.file('/tmp/promoted').toJSON()],
				}]
			);

		assert.strictEqual(state.retainedWorkbenches?.length, 1);
		assert.strictEqual(state.instances[0].projectId, undefined);
	});

	test('promotes a live retained workbench and persists project ownership',
		async () => {
			const persistence = new FakePersistence();
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			const opened = await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/promoted-live').toJSON()
			);
			assert.ok(opened.activeInstanceId);
			connectChild(browser, surface, opened.activeInstanceId);
			await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);

			const promoted = await service
				.promoteRetainedWorkbenchProjectFolders(
					browser.windowId,
					[{
						projectId: 'project',
						folderUri: URI.file('/tmp/promoted-live').toJSON(),
					}]
				);

			assert.strictEqual(promoted.instances[0].projectId, 'project');
			assert.deepStrictEqual(promoted.retainedWorkbenches, []);
			assert.deepStrictEqual(persistence.state?.retainedWorkbenches, []);
			assert.deepStrictEqual(
				persistence.state?.residentWorkspaces.map(entry => ({
					projectId: entry.projectId,
					worktreePath: entry.worktreePath,
				})),
				[{
					projectId: 'project',
					worktreePath: '/tmp/promoted-live',
				}]
			);

			const suspended = await service.suspendWorkspace(
				browser.windowId,
				opened.activeInstanceId
			);
			assert.strictEqual(suspended.instances[0].state, 'dormant');
			assert.strictEqual(suspended.instances[0].projectId, 'project');
			assert.deepStrictEqual(suspended.retainedWorkbenches, []);

			const reopened = await service.openWorkspace(
				browser.windowId,
				'/tmp/promoted-live',
				'project'
			);
			assert.strictEqual(reopened.instances[0].projectId, 'project');
			assert.deepStrictEqual(reopened.retainedWorkbenches, []);
		}
	);

	test('ignores retained promotion for another window', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/wrong-window-promotion').toJSON()
		);
		const savesBeforePromotion = persistence.saveCalls;

		const state = await service.promoteRetainedWorkbenchProjectFolders(
			browser.windowId + 1,
			[{
				projectId: 'project',
				folderUri: URI.file('/tmp/wrong-window-promotion').toJSON(),
			}]
		);

		assert.strictEqual(state.instances[0].projectId, undefined);
		assert.deepStrictEqual(
			state.retainedWorkbenches?.map(record => record.id),
			opened.retainedWorkbenches?.map(record => record.id)
		);
		assert.strictEqual(persistence.saveCalls, savesBeforePromotion);
	});

	test('adopts active, loaded, and dormant orphaned project workbenches',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'removed-dormant',
					worktreePath: '/tmp/dormant',
					lastActiveAt: 10,
				}],
			});
			const { service, surface, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none'
			);
			await service.getWindowState(browser.windowId);

			const alpha = await service.openWorkspace(
				browser.windowId,
				'/tmp/alpha',
				'removed-alpha'
			);
			assert.ok(alpha.activeInstanceId);
			connectChild(browser, surface, alpha.activeInstanceId);
			await waitForInstanceState(
				service,
				browser.windowId,
				alpha.activeInstanceId,
				'active'
			);

			const bravo = await service.openWorkspace(
				browser.windowId,
				'/tmp/bravo',
				'removed-bravo'
			);
			assert.ok(bravo.activeInstanceId);
			connectChild(browser, surface, bravo.activeInstanceId);
			await waitForInstanceState(
				service,
				browser.windowId,
				bravo.activeInstanceId,
				'active'
			);

			const state = await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);

			assert.deepStrictEqual(
				state.instances.map(instance => ({
					path: instance.worktreePath,
					state: instance.state,
					projectId: instance.projectId,
				})).toSorted((a, b) => a.path.localeCompare(b.path)),
				[
					{
						path: '/tmp/alpha',
						state: 'loaded',
						projectId: undefined,
					},
					{
						path: '/tmp/bravo',
						state: 'active',
						projectId: undefined,
					},
					{
						path: '/tmp/dormant',
						state: 'dormant',
						projectId: undefined,
					},
				]
			);
			assert.strictEqual(state.retainedWorkbenches?.length, 3);
			assert.deepStrictEqual(persistence.state?.residentWorkspaces, []);
			assert.deepStrictEqual(
				persistence.state?.retainedWorkbenches.map(record =>
					URI.revive(record.folderUri).fsPath
				).toSorted(),
				['/tmp/alpha', '/tmp/bravo', '/tmp/dormant']
			);
		}
	);

	test('adopts a pre-fix project snapshot during initial reconciliation',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'removed-project',
					worktreePath: '/tmp/restored-orphan',
				}],
			});
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none'
			);

			const state = await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);

			assert.strictEqual(state.instances.length, 1);
			assert.strictEqual(state.instances[0].state, 'dormant');
			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.deepStrictEqual(persistence.state?.residentWorkspaces, []);
			const persistedRetained =
				persistence.state?.retainedWorkbenches[0];
			assert.ok(persistedRetained);
			assert.strictEqual(
				URI.revive(persistedRetained.folderUri).fsPath,
				'/tmp/restored-orphan'
			);
		}
	);

	test('uses complete project identity and keeps partial promotion safe',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'old-owner',
					worktreePath: '/tmp/readded',
				}, {
					projectId: 'still-live',
					worktreePath: '/tmp/live-without-worktrees',
				}, {
					projectId: 'removed-owner',
					worktreePath: '/tmp/orphan',
				}],
			});
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none'
			);

			const afterPartial = await service
				.promoteRetainedWorkbenchProjectFolders(
					browser.windowId,
					[{
						projectId: 'unrelated',
						folderUri: URI.file('/tmp/unrelated').toJSON(),
					}]
				);
			assert.deepStrictEqual(
				afterPartial.instances.map(instance => instance.projectId),
				['old-owner', 'still-live', 'removed-owner']
			);

			const state = await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[{
						projectId: 'replacement-owner',
						folderUris: [URI.file('/tmp/readded').toJSON()],
					}, {
						projectId: 'still-live',
						folderUris: [],
					}]
				);

			assert.deepStrictEqual(
				state.instances.map(instance => ({
					path: instance.worktreePath,
					projectId: instance.projectId,
				})).toSorted((a, b) => a.path.localeCompare(b.path)),
				[
					{
						path: '/tmp/live-without-worktrees',
						projectId: 'still-live'
					},
					{ path: '/tmp/orphan', projectId: undefined },
					{
						path: '/tmp/readded',
						projectId: 'replacement-owner'
					},
				]
			);
			assert.deepStrictEqual(
				state.retainedWorkbenches?.map(record =>
					URI.revive(record.folderUri).fsPath
				),
				['/tmp/orphan']
			);
		}
	);

	test('adopts a loading orphan before it becomes ready', async () => {
		const { service, browser } = createService();
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/loading-orphan',
			'removed-owner'
		);
		assert.strictEqual(opened.instances[0].state, 'loading');

		const state = await service
			.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
				browser.windowId,
				[]
			);

		assert.strictEqual(state.instances[0].projectId, undefined);
		const retained = state.retainedWorkbenches?.[0];
		assert.ok(retained);
		assert.strictEqual(
			URI.revive(retained.folderUri).fsPath,
			'/tmp/loading-orphan'
		);
	});

	test('persists and retries orphan adoption without another catalog event',
		async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const persistence = new FakePersistence();
			let ensureCalls = 0;
			let workbenchId: string | undefined;
			const project = navigationProjectRecord(
				'removed-project',
				'/tmp/retry-orphan'
			);
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => [project],
				getCatalog: async () => ({
					epoch: 'test',
					revision: workbenchId ? 1 : 0,
					projects: workbenchId ? [] : [project],
					workbenches: workbenchId ? [{
						id: workbenchId,
						folderUri: URI.file('/tmp/retry-orphan'),
						order: 0,
					}] : [],
				}),
				importWorkbenches: async () => ({
					catalog: await manager.getCatalog!(),
					outcomes: [],
				}),
				ensureWorkbench: async uri => {
					ensureCalls++;
					if (ensureCalls === 1) {
						throw new Error('temporary write failure');
					}
					workbenchId = 'global-orphan';
					return {
						kind: 'workbench',
						created: true,
						workbench: {
							id: workbenchId,
							folderUri: uri,
							order: 0,
						},
					};
				},
				setLastActiveWorktree: async () => { },
			};
			const { service } = createService(
				browser,
				persistence,
				'active',
				undefined,
				undefined,
				undefined,
				manager
			);
			await service.openWorkspace(
				browser.windowId,
				'/tmp/retry-orphan',
				'removed-project'
			);

			await service.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
				browser.windowId,
				[]
			);
			assert.strictEqual(ensureCalls, 1);
			assert.strictEqual(
				persistence.state?.pendingWorkbenchAdoptions?.[0].worktreePath,
				'/tmp/retry-orphan'
			);

			browser.expireTimeouts(1000);
			await waitFor(() => ensureCalls === 2, 'expected adoption retry');
			await waitFor(
				() => !persistence.state?.pendingWorkbenchAdoptions?.length,
				'expected pending adoption to clear'
			);
			const state = await service.getWindowState(browser.windowId);
			assert.strictEqual(state.retainedWorkbenches?.[0].id, 'global-orphan');
		}
	);

	test('adopts project orphans from an authoritative catalog event',
		async () => {
			const worktreePath = '/tmp/catalog-event-orphan';
			const project = navigationProjectRecord('removed', worktreePath);
			const catalogs = new Emitter<ProjectCatalogSnapshot>();
			disposables.add(catalogs);
			let ensureCalls = 0;
			let catalog: ProjectCatalogSnapshot = {
				epoch: 'orphan',
				revision: 0,
				projects: [project],
				workbenches: [],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => catalog.projects,
				getCatalog: async () => catalog,
				importWorkbenches: async () => ({ catalog, outcomes: [] }),
				ensureWorkbench: async uri => {
					ensureCalls++;
					return {
						kind: 'workbench',
						created: true,
						workbench: {
							id: 'adopted',
							folderUri: uri,
							order: 0,
						},
					};
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				undefined,
				'none',
				undefined,
				undefined,
				undefined,
				manager
			);
			await service.getWindowState(browser.windowId);
			await service.openWorkspace(browser.windowId, worktreePath, project.id);

			catalog = { ...catalog, revision: 1, projects: [] };
			catalogs.fire(catalog);
			await waitFor(() => ensureCalls === 1, 'expected orphan adoption');

			assert.strictEqual(
				(await service.getWindowState(browser.windowId)).instances[0].projectId,
				undefined
			);
		}
	);

	test('preserves pending adoption lifecycle through reload hydration',
		async () => {
			const worktreePath = '/tmp/reloaded-pending-adoption';
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				pendingWorkbenchAdoptions: [{
					worktreePath,
					desiredState: 'loaded',
					lastActiveAt: 73,
				}],
				residentWorkspaces: [],
			});
			const ensureStarted = new DeferredPromise<void>();
			const ensureRelease = new DeferredPromise<void>();
			let adopted = false;
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => [],
				getCatalog: async () => ({
					epoch: 'reload',
					revision: adopted ? 1 : 0,
					projects: [],
					workbenches: adopted ? [{
						id: 'global-reloaded',
						folderUri: URI.file(worktreePath),
						order: 0,
					}] : [],
				}),
				importWorkbenches: async () => ({
					catalog: await manager.getCatalog!(),
					outcomes: [],
				}),
				ensureWorkbench: async uri => {
					ensureStarted.complete();
					await ensureRelease.p;
					adopted = true;
					return {
						kind: 'workbench',
						created: true,
						workbench: {
							id: 'global-reloaded',
							folderUri: uri,
							order: 0,
						},
					};
				},
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'none',
				undefined,
				undefined,
				undefined,
				manager
			);
			await ensureStarted.p;

			const pending = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(pending.retainedWorkbenches?.map(record => ({
				desiredState: record.desiredState,
				lastActiveAt: record.lastActiveAt,
				sessionOnly: !!record.sessionOnly,
			})), [{
				desiredState: 'loaded',
				lastActiveAt: 73,
				sessionOnly: true,
			}]);

			ensureRelease.complete();
			await waitFor(
				() => !persistence.state?.pendingWorkbenchAdoptions?.length,
				'expected reloaded adoption to complete'
			);
			const complete = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(complete.retainedWorkbenches?.map(record => ({
				id: record.id,
				desiredState: record.desiredState,
				lastActiveAt: record.lastActiveAt,
				sessionOnly: !!record.sessionOnly,
			})), [{
				id: 'global-reloaded',
				desiredState: 'loaded',
				lastActiveAt: 73,
				sessionOnly: false,
			}]);
			assert.deepStrictEqual(
				Array.from((service as unknown as {
					instancesById: Map<string, { retainedWorkbenchId?: string }>;
				}).instancesById.values(), instance => instance.retainedWorkbenchId),
				['global-reloaded']
			);
		}
	);

	test('does not retry adoption after its observed workbench is dismissed',
		async () => {
			const worktreePath = '/tmp/dismissed-pending-adoption';
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				pendingWorkbenchAdoptions: [{
					worktreePath,
					desiredState: 'loaded',
					lastActiveAt: 101,
				}],
				residentWorkspaces: [],
			});
			const browser = new ManualTimeoutBrowserAdapter();
			const catalogs = new Emitter<ProjectCatalogSnapshot>();
			disposables.add(catalogs);
			const ensureStarted = new DeferredPromise<void>();
			const commitEnsure = new DeferredPromise<void>();
			const dismissWorkbench = new DeferredPromise<void>();
			let ensureCalls = 0;
			const emptyCatalog: ProjectCatalogSnapshot = {
				epoch: 'dismissal',
				revision: 0,
				projects: [],
				workbenches: [],
			};
			const manager: IWebHucodeHostedNavigationProjectManager = {
				onDidChangeCatalog: catalogs.event,
				getProjects: async () => [],
				getCatalog: async () => emptyCatalog,
				importWorkbenches: async () => ({
					catalog: emptyCatalog,
					outcomes: [],
				}),
				ensureWorkbench: async () => {
					ensureCalls++;
					ensureStarted.complete();
					await commitEnsure.p;
					catalogs.fire({
						...emptyCatalog,
						revision: 1,
						workbenches: [{
							id: 'global-dismissed',
							folderUri: URI.file(worktreePath),
							order: 0,
						}],
					});
					await dismissWorkbench.p;
					catalogs.fire({ ...emptyCatalog, revision: 2 });
					throw new Error('ensure response lost');
				},
				setLastActiveWorktree: async () => { },
			};
			const { service } = createService(
				browser,
				persistence,
				'none',
				undefined,
				undefined,
				undefined,
				manager
			);
			await ensureStarted.p;

			commitEnsure.complete();
			await waitFor(
				() => persistence.state?.pendingWorkbenchAdoptions?.[0]
					.observedWorkbenchId === 'global-dismissed',
				'expected observed adoption to persist'
			);
			dismissWorkbench.complete();
			await waitFor(
				() => !persistence.state?.pendingWorkbenchAdoptions?.length,
				'expected dismissal to clear pending adoption'
			);

			browser.expireTimeouts(1000);
			await Promise.resolve();
			assert.strictEqual(ensureCalls, 1);
			const dismissed = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(dismissed.retainedWorkbenches?.map(record => ({
				id: record.id,
				sessionOnly: record.sessionOnly,
			})), [{ id: 'global-dismissed', sessionOnly: true }]);
			assert.strictEqual(dismissed.instances.length, 1);

			const unloaded = await service.unloadRetainedWorkbench(
				browser.windowId,
				'global-dismissed'
			);
			assert.deepStrictEqual(unloaded.retainedWorkbenches, []);
			assert.deepStrictEqual(unloaded.instances, []);
		}
	);

	test('migrates loaded legacy project outcomes into resident restore state',
		async () => {
			const worktreePath = '/tmp/legacy-project-worktree';
			const project = navigationProjectRecord('project', worktreePath);
			const persistence = new FakePersistence({
				retainedWorkbenches: [{
					id: 'legacy-project',
					folderUri: URI.file(worktreePath).toJSON(),
					desiredState: 'loaded',
					order: 0,
					lastActiveAt: 91,
				}],
				residentWorkspaces: [],
				activeWorktreePath: worktreePath,
			});
			const manager: IWebHucodeHostedNavigationProjectManager = {
				getProjects: async () => [project],
				getCatalog: async () => ({
					epoch: 'migration',
					revision: 1,
					projects: [project],
					workbenches: [],
				}),
				importWorkbenches: async entries => ({
					catalog: await manager.getCatalog!(),
					outcomes: entries.map(entry => ({
						legacyId: entry.legacyId,
						kind: 'projectWorktree' as const,
						projectId: project.id,
						worktreePath,
					})),
				}),
				setLastActiveWorktree: async () => { },
			};
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				{ exists: async () => true },
				undefined,
				undefined,
				manager
			);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(state.instances.map(instance => ({
				projectId: instance.projectId,
				worktreePath: instance.worktreePath,
			})), [{
				projectId: project.id,
				worktreePath,
			}]);
			assert.ok((state.instances[0].lastActiveAt ?? 0) >= 91);
			assert.deepStrictEqual(
				persistence.state?.residentWorkspaces.map(resident => ({
					projectId: resident.projectId,
					worktreePath: resident.worktreePath,
				})),
				[{ projectId: project.id, worktreePath }]
			);
			assert.ok(
				(persistence.state?.residentWorkspaces[0].lastActiveAt ?? 0) >= 91
			);
			assert.strictEqual(
				persistence.state?.activeWorktreePath,
				worktreePath
			);
		}
	);

	test('leaves existing retained workbenches out of orphan adoption',
		async () => {
			const persistence = new FakePersistence();
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence
			);
			await service.retainAndOpenWorkbench(
				browser.windowId,
				URI.file('/tmp/already-retained').toJSON()
			);
			const savesBeforeReconcile = persistence.saveCalls;

			const state = await service
				.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
					browser.windowId,
					[]
				);

			assert.strictEqual(state.instances[0].projectId, undefined);
			assert.strictEqual(state.retainedWorkbenches?.length, 1);
			assert.strictEqual(persistence.saveCalls, savesBeforeReconcile);
		}
	);

	test('leaves crashed project workbenches out of orphan adoption', async () => {
		const persistence = new FakePersistence();
		const { service, surface, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		const opened = await service.openWorkspace(
			browser.windowId,
			'/tmp/crashed-orphan',
			'removed-project'
		);
		assert.ok(opened.activeInstanceId);
		await crashInstance(
			service,
			browser,
			surface,
			browser.windowId,
			opened.activeInstanceId
		);
		const savesBeforeReconcile = persistence.saveCalls;

		const state = await service
			.reconcileRetainedWorkbenchesWithCompleteProjectCatalog(
				browser.windowId,
				[]
			);

		assert.strictEqual(state.instances[0].state, 'crashed');
		assert.strictEqual(state.instances[0].projectId, 'removed-project');
		assert.deepStrictEqual(state.retainedWorkbenches, []);
		assert.strictEqual(persistence.saveCalls, savesBeforeReconcile);
	});

	test('drops malformed resident persistence entries during startup', async () => {
		const persistence = new FakePersistence({
			retainedWorkbenches: [],
			residentWorkspaces: [{
				projectId: 'invalid',
			} as unknown as IWebHucodeShellPersistedState[
			'residentWorkspaces'
			][number], {
				projectId: 'valid',
				worktreePath: '/tmp/valid',
			}],
			activeWorktreePath: 42 as unknown as string,
			hostedPaths: [42 as unknown as string, ''],
		});
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence,
			'none',
			undefined,
			undefined,
			undefined,
			undefined,
			false
		);

		const state = await service.getWindowState(browser.windowId);
		assert.deepStrictEqual(
			state.instances.map(instance => instance.worktreePath),
			['/tmp/valid']
		);
		assert.strictEqual(state.instances[0].state, 'dormant');
	});

	test('page shutdown preserves the desired restore snapshot', async () => {
		const persistence = new FakePersistence();
		const { service, browser } = createService(
			new FakeBrowserAdapter(),
			persistence
		);
		await service.retainAndOpenWorkbench(
			browser.windowId,
			URI.file('/tmp/scratch').toJSON()
		);
		const beforeShutdown = structuredClone(persistence.state);

		await service.shutdownWindowWorkspaces(browser.windowId, 1);

		assert.deepStrictEqual(
			structuredClone(persistence.load()),
			beforeShutdown
		);
	});

	test('page shutdown cancels a stalled restore before its teardown batch',
		async () => {
			const persistence = new FakePersistence({
				retainedWorkbenches: [],
				residentWorkspaces: [{
					projectId: 'project',
					worktreePath: '/tmp/stalled-restore',
				}],
				activeWorktreePath: '/tmp/stalled-restore',
			});
			const restoreStarted = new DeferredPromise<void>();
			const releaseRestore = new DeferredPromise<boolean>();
			const { service, browser } = createService(
				new FakeBrowserAdapter(),
				persistence,
				'active',
				{
					async exists() {
						if (!restoreStarted.isSettled) {
							await restoreStarted.complete();
						}
						return releaseRestore.p;
					},
				}
			);
			await restoreStarted.p;

			const shutdown = service.shutdownWindowWorkspaces(
				browser.windowId,
				1
			);
			const settledBeforeRestore = await raceTimeout(
				shutdown.then(() => true),
				100
			);
			if (!settledBeforeRestore) {
				await releaseRestore.complete(true);
				await shutdown;
			}
			assert.strictEqual(settledBeforeRestore, true);

			await releaseRestore.complete(true);
			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual(state.instances, []);
		});

	suite('hosted load watchdog', () => {
		const loadDeadlineMs = 30000;

		interface IReloadMarkers {
			readonly pendingReloadConnectionGeneration?: number;
			readonly pendingReloadIframe?: HTMLIFrameElement;
			readonly pendingReloadIframeReplaced?: boolean;
		}

		function getReloadMarkers(
			service: WebHucodeShellController,
			instanceId: string
		): IReloadMarkers {
			const internals = service as unknown as {
				readonly instancesById: Map<string, IReloadMarkers>;
			};
			const instance = internals.instancesById.get(instanceId);
			assert.ok(instance);
			return { ...instance };
		}

		/** Snapshots the reload markers, comparing the iframe by identity. */
		function describeReloadMarkers(
			markers: IReloadMarkers,
			expectedIframe: HTMLIFrameElement | undefined
		) {
			return {
				connectionGeneration: markers.pendingReloadConnectionGeneration,
				iframeIsExpected: markers.pendingReloadIframe === expectedIframe,
				replaced: markers.pendingReloadIframeReplaced,
			};
		}

		async function openStalledWorkspace(
			browser: ManualTimeoutBrowserAdapter,
			persistence?: IWebHucodeShellPersistenceAdapter
		) {
			const harness = createService(browser, persistence);
			const opened = await harness.service.openWorkspace(
				browser.windowId,
				'/tmp/stalled-load',
				'project'
			);
			const instanceId = opened.activeInstanceId;
			assert.ok(instanceId);
			return { ...harness, instanceId };
		}

		/** Reloads a workbench that agrees, up to its unconnected replacement. */
		async function reloadConnected(
			browser: FakeBrowserAdapter,
			service: WebHucodeShellController,
			surface: HTMLElement,
			instanceId: string
		): Promise<void> {
			const original = getIframe(surface, instanceId);
			await service.reloadWorkspace(browser.windowId);
			await waitFor(
				() => getIframe(surface, instanceId) !== original,
				'expected the reload to replace the iframe'
			);
		}

		test('replaces a stalled iframe with the same instance and document',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, logService, instanceId } =
					await openStalledWorkspace(browser);
				const stalled = getIframe(surface, instanceId);
				const armedBeforeExpiry = browser.timeoutCount(loadDeadlineMs);

				browser.expireTimeouts(loadDeadlineMs);

				const replacement = getIframe(surface, instanceId);
				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					armedBeforeExpiry,
					replaced: replacement !== stalled,
					stalledConnected: stalled.isConnected,
					src: replacement.src,
					instances: state.instances.map(instance => ({
						instanceId: instance.instanceId,
						state: instance.state,
					})),
					armedAfterReplacement: browser.timeoutCount(loadDeadlineMs),
					warnings: logService.warnings,
				}, {
					armedBeforeExpiry: 1,
					replaced: true,
					stalledConnected: false,
					src: stalled.src,
					instances: [{ instanceId, state: 'loading' }],
					armedAfterReplacement: 1,
					warnings: [
						'[hucode] Hosted workbench for /tmp/stalled-load did not ' +
						'connect within 30000 ms; replacing its iframe ' +
						'(attempt 1 of 2).',
					],
				});
			});

		test('connects a replacement iframe that sends Ready', async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface, instanceId } =
				await openStalledWorkspace(browser);
			browser.expireTimeouts(loadDeadlineMs);

			connectChild(browser, surface, instanceId);
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);

			assert.strictEqual(browser.timeoutCount(loadDeadlineMs), 0);
		});

		test('marks a workbench crashed after two stalled replacements',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const persistence = new FakePersistence();
				const { service, surface, logService } = createService(
					browser,
					persistence
				);
				const opened = await service.retainAndOpenWorkbench(
					browser.windowId,
					URI.file('/tmp/stalled-retained').toJSON()
				);
				const instanceId = opened.activeInstanceId;
				assert.ok(instanceId);
				const emitted: string[] = [];
				disposables.add(service.onDidChangeWindowState(change => {
					emitted.push(change.state.instances[0]?.state ?? 'none');
				}));

				browser.expireTimeouts(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);
				const lastReplacement = getIframe(surface, instanceId);
				browser.expireTimeouts(loadDeadlineMs);

				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					instances: state.instances.map(instance => ({
						instanceId: instance.instanceId,
						state: instance.state,
					})),
					lastReplacementConnected: lastReplacement.isConnected,
					surfaceIframes: surface.querySelectorAll('iframe').length,
					emitted,
					desiredState: state.retainedWorkbenches?.[0].desiredState,
					persistedDesiredState:
						persistence.state?.retainedWorkbenches[0].desiredState,
					armed: browser.timeoutCount(loadDeadlineMs),
					warnings: logService.warnings.length,
				}, {
					instances: [{ instanceId, state: 'crashed' }],
					lastReplacementConnected: false,
					surfaceIframes: 0,
					emitted: ['crashed'],
					desiredState: 'unloaded',
					persistedDesiredState: 'unloaded',
					armed: 0,
					warnings: 3,
				});
			});

		test('reopens a load-crashed workbench with a fresh retry budget',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				for (let attempt = 0; attempt < 3; attempt++) {
					browser.expireTimeouts(loadDeadlineMs);
				}

				const reopened = await service.openWorkspace(
					browser.windowId,
					'/tmp/stalled-load',
					'project'
				);
				const reopenedId = reopened.activeInstanceId;
				assert.ok(reopenedId);
				const armedAfterReopen = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);

				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					freshInstance: reopenedId !== instanceId,
					armedAfterReopen,
					instances: state.instances.map(instance => ({
						instanceId: instance.instanceId,
						state: instance.state,
					})),
					iframeConnected: isIframeConnected(surface, reopenedId),
				}, {
					freshInstance: true,
					armedAfterReopen: 1,
					instances: [{ instanceId: reopenedId, state: 'loading' }],
					iframeConnected: true,
				});
			});

		test('disarms the deadline once Ready is accepted', async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface, instanceId } =
				await openStalledWorkspace(browser);
			const iframe = getIframe(surface, instanceId);

			connectChild(browser, surface, instanceId);
			const armedAfterReady = browser.timeoutCount(loadDeadlineMs);
			browser.expireTimeouts(loadDeadlineMs);
			await waitForInstanceState(
				service,
				browser.windowId,
				instanceId,
				'active'
			);

			assert.deepStrictEqual({
				armedAfterReady,
				sameIframe: getIframe(surface, instanceId) === iframe,
			}, {
				armedAfterReady: 0,
				sameIframe: true,
			});
		});

		test('does not replace a closed loading workbench', async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service, surface, instanceId } =
				await openStalledWorkspace(browser);

			const closed = await service.closeWorkspace(
				browser.windowId,
				instanceId
			);
			const armedAfterClose = browser.timeoutCount(loadDeadlineMs);
			browser.expireTimeouts(loadDeadlineMs);

			assert.deepStrictEqual({
				instances: closed.instances.length,
				armedAfterClose,
				surfaceIframes: surface.querySelectorAll('iframe').length,
			}, {
				instances: 0,
				armedAfterClose: 0,
				surfaceIframes: 0,
			});
		});

		test('does not replace a workbench while its unload is pending',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				const original = getIframe(surface, instanceId);
				const child = connectChild(browser, surface, instanceId);
				await waitForInstanceState(
					service,
					browser.windowId,
					instanceId,
					'active'
				);
				const prepareStarted = new DeferredPromise<void>();
				child.workbench.onPrepareUnload = () => {
					void prepareStarted.complete();
				};
				child.workbench.prepareUnloadResult = new Promise<boolean>(
					() => { }
				);
				const closing = service.closeWorkspace(
					browser.windowId,
					instanceId
				);
				await prepareStarted.p;

				await service.reloadWorkspace(browser.windowId);
				const armedAfterReload = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);
				const keptWhilePending =
					getIframe(surface, instanceId) === original;

				// Preparation fails closed on timeout and keeps the workbench,
				// so the reload that waited for it asks for itself.
				child.workbench.onPrepareUnload = undefined;
				child.workbench.prepareUnloadResult = true;
				browser.expireTimeouts(5000);
				await closing;
				await waitFor(
					() => getIframe(surface, instanceId) !== original,
					'expected the waiting reload to replace the iframe'
				);
				assert.deepStrictEqual({
					armedAfterReload,
					keptWhilePending,
					armedAfterSwap: browser.timeoutCount(loadDeadlineMs),
					phases: child.workbench.unloadPhases,
				}, {
					armedAfterReload: 0,
					keptWhilePending: true,
					armedAfterSwap: 1,
					phases: ['prepare', 'prepare', 'commit'],
				});
			});

		test('refocuses a watchdog replacement only when the stalled iframe holds focus',
			async () => {
				interface IStalledLoad {
					readonly surface: HTMLElement;
					readonly instanceId: string;
				}
				const cases: readonly {
					readonly name: string;
					readonly stall: (
						browser: ManualTimeoutBrowserAdapter
					) => Promise<IStalledLoad>;
				}[] = [{
					name: 'focused active load',
					stall: async browser => {
						const { service, surface } = createService(browser);
						const opened = await service.openAndFocusWorkspace(
							browser.windowId,
							'/tmp/focused-load',
							'project'
						);
						assert.ok(opened.activeInstanceId);
						return { surface, instanceId: opened.activeInstanceId };
					},
				}, {
					name: 'focus left a reloaded workbench',
					stall: async browser => {
						const { service, surface } = createService(browser);
						const opened = await service.openAndFocusWorkspace(
							browser.windowId,
							'/tmp/reloaded-load',
							'project'
						);
						const instanceId = opened.activeInstanceId;
						assert.ok(instanceId);
						connectChild(browser, surface, instanceId);
						await waitForInstanceState(
							service,
							browser.windowId,
							instanceId,
							'active'
						);
						markFocused(browser, surface, instanceId);
						await reloadConnected(browser, service, surface, instanceId);
						// The user moves to Projects; the reload replacement
						// never booted, so no Focus message clears the flag.
						browser.activeIframe = undefined;
						return { surface, instanceId };
					},
				}, {
					name: 'hidden load holding focus',
					stall: async browser => {
						const { service, surface } = createService(browser);
						const hidden = await service.openWorkspace(
							browser.windowId,
							'/tmp/hidden-load',
							'project'
						);
						const instanceId = hidden.activeInstanceId;
						assert.ok(instanceId);
						await service.openAndFocusWorkspace(
							browser.windowId,
							'/tmp/visible-load',
							'project-visible'
						);
						browser.activeIframe = getIframe(surface, instanceId);
						return { surface, instanceId };
					},
				}];

				const results = [];
				for (const testCase of cases) {
					const browser = new ManualTimeoutBrowserAdapter();
					const { surface, instanceId } = await testCase.stall(browser);
					const stalled = getIframe(surface, instanceId);
					browser.focusedIframes.length = 0;
					browser.contentFocusedIframes.length = 0;

					browser.expireTimeouts(loadDeadlineMs);

					const replacement = getIframe(surface, instanceId);
					results.push({
						name: testCase.name,
						replaced: replacement !== stalled,
						focusedReplacement: browser.focusedIframes.includes(
							replacement
						),
						contentFocusedReplacement:
							browser.contentFocusedIframes.includes(replacement),
					});
				}

				assert.deepStrictEqual(results, [{
					name: 'focused active load',
					replaced: true,
					focusedReplacement: true,
					contentFocusedReplacement: true,
				}, {
					name: 'focus left a reloaded workbench',
					replaced: true,
					focusedReplacement: false,
					contentFocusedReplacement: false,
				}, {
					name: 'hidden load holding focus',
					replaced: true,
					focusedReplacement: false,
					contentFocusedReplacement: false,
				}]);
			});

		test('supervises a reload whose waiting unload is abandoned',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				const original = getIframe(surface, instanceId);
				const child = connectChild(browser, surface, instanceId);
				await waitForInstanceState(
					service,
					browser.windowId,
					instanceId,
					'active'
				);
				const commit = new DeferredPromise<boolean>();
				child.workbench.commitUnloadResult = commit.p;
				await service.reloadWorkspace(browser.windowId);
				await waitFor(
					() => child.workbench.commitUnloadCalls === 1,
					'expected a pending reload commit'
				);
				const closing = service.closeWorkspace(
					browser.windowId,
					instanceId
				);
				// Opening the folder again supersedes the close, which leaves
				// the replacement of the reload loading.
				await service.openWorkspace(
					browser.windowId,
					'/tmp/stalled-load',
					'project'
				);

				await commit.complete(true);
				const closed = await closing;
				const replacement = getIframe(surface, instanceId);
				const armedAfterClose = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);

				assert.deepStrictEqual({
					states: closed.instances.map(instance => instance.state),
					reloaded: replacement !== original,
					armedAfterClose,
					replacedAfterExpiry:
						getIframe(surface, instanceId) !== replacement,
				}, {
					states: ['loading'],
					reloaded: true,
					armedAfterClose: 1,
					replacedAfterExpiry: true,
				});
			});

		test('resumes supervision of loads held by a recovered page shutdown',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, logService, instanceId: reloadedId } =
					await openStalledWorkspace(browser);
				const child = connectChild(browser, surface, reloadedId);
				await waitForInstanceState(
					service,
					browser.windowId,
					reloadedId,
					'active'
				);
				const commit = new DeferredPromise<boolean>();
				child.workbench.commitUnloadResult = commit.p;
				await service.reloadWorkspace(browser.windowId);
				await waitFor(
					() => child.workbench.commitUnloadCalls === 1,
					'expected a pending reload commit'
				);
				const shutdown = service.shutdownWindowWorkspaces(
					browser.windowId,
					1
				);

				// A reload swap and a new attachment, both refused an arming
				// while the shutdown holds the page. Opening the reloading
				// folder again keeps it, so that the shutdown is not complete.
				await service.openWorkspace(
					browser.windowId,
					'/tmp/stalled-load',
					'project'
				);
				const opened = await service.openWorkspace(
					browser.windowId,
					'/tmp/opened-during-shutdown',
					'project-opened'
				);
				const openedId = opened.instances.find(
					instance => instance.instanceId !== reloadedId
				)?.instanceId;
				assert.ok(openedId);
				const armedDuringShutdown = browser.timeoutCount(loadDeadlineMs);
				// Reachable flows reset the budget before a claim can hold a
				// loading workbench, so seed a spent attempt to observe that
				// resuming supervision keeps it.
				const internals = service as unknown as {
					readonly instancesById: Map<
						string,
						{ loadWatchdogReplacements: number }
					>;
				};
				const openedInstance = internals.instancesById.get(openedId);
				assert.ok(openedInstance);
				openedInstance.loadWatchdogReplacements = 1;

				await commit.complete(true);
				await shutdown;
				const armedAfterRecovery = browser.timeoutCount(loadDeadlineMs);
				const warningsBefore = logService.warnings.length;
				browser.expireTimeouts(loadDeadlineMs);
				const firstExpiryWarnings =
					logService.warnings.slice(warningsBefore);
				browser.expireTimeouts(loadDeadlineMs);
				const state = await service.getWindowState(browser.windowId);

				assert.deepStrictEqual({
					armedDuringShutdown,
					armedAfterRecovery,
					firstExpiryWarnings,
					states: Object.fromEntries(state.instances.map(instance => [
						instance.instanceId === reloadedId ? 'reloaded' : 'opened',
						instance.state,
					])),
				}, {
					armedDuringShutdown: 0,
					armedAfterRecovery: 2,
					firstExpiryWarnings: [
						'[hucode] Hosted workbench for /tmp/stalled-load did not ' +
						'connect within 30000 ms; replacing its iframe ' +
						'(attempt 1 of 2).',
						'[hucode] Hosted workbench for /tmp/opened-during-shutdown ' +
						'did not connect within 30000 ms; replacing its iframe ' +
						'(attempt 2 of 2).',
					],
					states: { reloaded: 'loading', opened: 'crashed' },
				});
			});

		test('restarts the deadline and retry budget for an explicit reload',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				browser.expireTimeouts(loadDeadlineMs);
				const claimed = getIframe(surface, instanceId);

				await service.reloadWorkspace(browser.windowId);
				const reloadReplacement = getIframe(surface, instanceId);
				const armedAfterSwap = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);
				const afterTwoReplacements = await service.getWindowState(
					browser.windowId
				);
				browser.expireTimeouts(loadDeadlineMs);
				const afterBudget = await service.getWindowState(
					browser.windowId
				);

				assert.deepStrictEqual({
					reloadSwapped: reloadReplacement !== claimed,
					armedAfterSwap,
					afterTwoReplacements: afterTwoReplacements.instances[0].state,
					afterBudget: afterBudget.instances[0].state,
				}, {
					reloadSwapped: true,
					armedAfterSwap: 1,
					afterTwoReplacements: 'loading',
					afterBudget: 'crashed',
				});
			});

		test('keeps reload markers when a stalled reload replacement is replaced',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				connectChild(browser, surface, instanceId);
				await waitForInstanceState(
					service,
					browser.windowId,
					instanceId,
					'active'
				);
				await reloadConnected(browser, service, surface, instanceId);
				const stalledReload = getIframe(surface, instanceId);
				const stalledWindow = stalledReload.contentWindow;
				const reloadGeneration = getReloadMarkers(service, instanceId)
					.pendingReloadConnectionGeneration;

				browser.expireTimeouts(loadDeadlineMs);
				const replacement = getIframe(surface, instanceId);
				const markersAfterReplacement = describeReloadMarkers(
					getReloadMarkers(service, instanceId),
					replacement
				);
				const portMessages = browser.portMessages.length;
				postMessage(browser, surface, instanceId, {
					type: HucodeOmniWebChildMessageType.Ready,
					connectionBootstrap: { id: 'stalled-reload', attempt: 1 },
					buildIdentity,
					protocolVersion: HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION,
					hostedShellProtocolVersion: HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
					hostedShellCapabilities: HUCODE_HOSTED_SHELL_CAPABILITIES,
				}, stalledWindow);
				const staleReadyPorts = browser.portMessages.length - portMessages;
				connectChild(browser, surface, instanceId);
				await waitForInstanceState(
					service,
					browser.windowId,
					instanceId,
					'active'
				);

				assert.deepStrictEqual({
					replaced: replacement !== stalledReload,
					markersAfterReplacement,
					staleReadyPorts,
					markersAfterReady: describeReloadMarkers(
						getReloadMarkers(service, instanceId),
						undefined
					),
					armed: browser.timeoutCount(loadDeadlineMs),
				}, {
					replaced: true,
					markersAfterReplacement: {
						connectionGeneration: reloadGeneration,
						iframeIsExpected: true,
						replaced: true,
					},
					staleReadyPorts: 0,
					markersAfterReady: {
						connectionGeneration: undefined,
						iframeIsExpected: true,
						replaced: undefined,
					},
					armed: 0,
				});
			});

		test('arms a detached iframe only once the host surface attaches it',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const surfaces = disposables.add(
					new Emitter<HTMLElement | undefined>()
				);
				const surface = document.createElement('div');
				disposables.add(toDisposable(() => surface.remove()));
				const service = disposables.add(new WebHucodeShellController(
					{
						workbenchRoute: '/workbench',
						hostedWorkbenchRoute: '/omni/workbench',
						serverPathCaseSensitive: true,
					},
					{ async executeCommand<T>() { return undefined as T; } },
					{
						onDidChangeSurface: surfaces.event,
						getSurface: () => surface.isConnected ? surface : undefined,
					},
					browser
				));
				const opened = await service.openWorkspace(
					browser.windowId,
					'/tmp/late-surface',
					'project'
				);
				const instanceId = opened.activeInstanceId;
				assert.ok(instanceId);
				const armedWhileDetached = browser.timeoutCount(loadDeadlineMs);

				document.body.append(surface);
				surfaces.fire(surface);
				const attached = getIframe(surface, instanceId);
				const armedAfterAttach = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);

				assert.deepStrictEqual({
					armedWhileDetached,
					armedAfterAttach,
					replaced: getIframe(surface, instanceId) !== attached,
				}, {
					armedWhileDetached: 0,
					armedAfterAttach: 1,
					replaced: true,
				});
			});

		test('replaces a hidden loading workbench without focusing it',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId: hiddenId } =
					await openStalledWorkspace(browser);
				const visible = await service.openAndFocusWorkspace(
					browser.windowId,
					'/tmp/visible-load',
					'project'
				);
				const visibleId = visible.activeInstanceId;
				assert.ok(visibleId);
				connectChild(browser, surface, visibleId);
				await waitForInstanceState(
					service,
					browser.windowId,
					visibleId,
					'active'
				);
				const stalled = getIframe(surface, hiddenId);
				browser.focusedIframes.length = 0;
				browser.contentFocusedIframes.length = 0;

				browser.expireTimeouts(loadDeadlineMs);

				const replacement = getIframe(surface, hiddenId);
				const state = await service.getWindowState(browser.windowId);
				assert.deepStrictEqual({
					replaced: replacement !== stalled,
					hidden: replacement.classList.contains('hidden'),
					focusedIframes: browser.focusedIframes.length,
					contentFocusedIframes: browser.contentFocusedIframes.length,
					activeInstanceId: state.activeInstanceId,
				}, {
					replaced: true,
					hidden: true,
					focusedIframes: 0,
					contentFocusedIframes: 0,
					activeInstanceId: visibleId,
				});
			});

		test('clears load deadlines when a version mismatch blocks the shell',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const { service, surface, instanceId } =
					await openStalledWorkspace(browser);
				const other = await service.openWorkspace(
					browser.windowId,
					'/tmp/other-load',
					'project'
				);
				const otherId = other.activeInstanceId;
				assert.ok(otherId);
				const iframes = [
					getIframe(surface, instanceId),
					getIframe(surface, otherId),
				];
				const armedBeforeMismatch = browser.timeoutCount(loadDeadlineMs);

				markHostedCapabilityReady(
					browser,
					surface,
					otherId,
					HUCODE_HOSTED_SHELL_PROTOCOL_VERSION,
					HUCODE_HOSTED_SHELL_CAPABILITIES,
					undefined,
					'stable-different'
				);
				const armedAfterMismatch = browser.timeoutCount(loadDeadlineMs);
				browser.expireTimeouts(loadDeadlineMs);

				assert.deepStrictEqual({
					versionMismatchCount: browser.versionMismatchCount,
					armedBeforeMismatch,
					armedAfterMismatch,
					iframesKept: [
						getIframe(surface, instanceId),
						getIframe(surface, otherId),
					].every((iframe, index) => iframe === iframes[index]),
				}, {
					versionMismatchCount: 1,
					armedBeforeMismatch: 2,
					armedAfterMismatch: 0,
					iframesKept: true,
				});
			});

		test('dispose clears load deadlines and arms nothing afterwards',
			async () => {
				const browser = new ManualTimeoutBrowserAdapter();
				const folderCheckStarted = new DeferredPromise<void>();
				const folderCheck = new DeferredPromise<boolean>();
				const { service, surface } = createService(
					browser,
					undefined,
					'active',
					{
						exists: worktreePath => {
							if (worktreePath !== '/tmp/late-open') {
								return Promise.resolve(true);
							}
							void folderCheckStarted.complete();
							return folderCheck.p;
						},
					}
				);
				const stalled = await service.openWorkspace(
					browser.windowId,
					'/tmp/stalled-load',
					'project'
				);
				const stalledId = stalled.activeInstanceId;
				assert.ok(stalledId);
				const armedBeforeDispose = browser.timeoutCount(loadDeadlineMs);
				const opening = service.openWorkspace(
					browser.windowId,
					'/tmp/late-open',
					'project-late'
				);
				await folderCheckStarted.p;
				service.dispose();
				const armedAfterDispose = browser.timeoutCount(loadDeadlineMs);
				await folderCheck.complete(true);
				await opening;

				assert.deepStrictEqual({
					armedBeforeDispose,
					armedAfterDispose,
					armedAfterLateOpen: browser.timeoutCount(loadDeadlineMs),
					lateIframeAttached:
						surface.querySelectorAll('iframe').length === 2,
				}, {
					armedBeforeDispose: 1,
					armedAfterDispose: 0,
					armedAfterLateOpen: 0,
					lateIframeAttached: true,
				});
			});

		test('page shutdown clears load deadlines', async () => {
			const browser = new ManualTimeoutBrowserAdapter();
			const { service } = await openStalledWorkspace(browser);
			const armedBeforeShutdown = browser.timeoutCount(loadDeadlineMs);

			await service.shutdownWindowWorkspaces(browser.windowId, 1);

			const state = await service.getWindowState(browser.windowId);
			assert.deepStrictEqual({
				armedBeforeShutdown,
				armedAfterShutdown: browser.timeoutCount(loadDeadlineMs),
				instances: state.instances.length,
			}, {
				armedBeforeShutdown: 1,
				armedAfterShutdown: 0,
				instances: 0,
			});
		});
	});
});

function navigationProjectRecord(id: string, path: string): ProjectRecord {
	return {
		id,
		label: basename(path),
		rootUri: URI.file(path),
		pinned: false,
		order: 0,
		worktreeState: 'current',
		worktrees: [{
			path,
			label: basename(path),
			isMain: true,
			isDetached: false,
		}],
	};
}

class FakePersistence implements IWebHucodeShellPersistenceAdapter {
	saveCalls = 0;
	constructor(public state?: IWebHucodeShellPersistedState) { }

	load(): IWebHucodeShellPersistedState | undefined {
		return this.state;
	}

	save(state: IWebHucodeShellPersistedState): void {
		this.saveCalls++;
		this.state = structuredClone(state);
	}
}

class MemorySessionStorage {
	private readonly values: Map<string, string>;

	constructor(values: ReadonlyMap<string, string> = new Map()) {
		this.values = new Map(values);
	}

	getItem(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setItem(key: string, value: string): void {
		this.values.set(key, value);
	}

	copy(): MemorySessionStorage {
		return new MemorySessionStorage(this.values);
	}
}

class ThrowOncePersistence extends FakePersistence {
	throwNextSave = false;

	override save(state: IWebHucodeShellPersistedState): void {
		if (this.throwNextSave) {
			this.throwNextSave = false;
			throw new Error('recovery save failed');
		}
		super.save(state);
	}
}

class FakeHostedWorkbench implements IHucodeOmniWebWorkbenchClient {
	runCommandResult: boolean | Promise<boolean> = true;
	runCommandRejects = false;
	openFilesResult = true;
	prepareUnloadResult: boolean | Promise<boolean> = true;
	prepareUnloadCalls = 0;
	readonly prepareUnloadReasons: ('reload' | undefined)[] = [];
	readonly unloadDeadlines: (number | undefined)[] = [];
	legacyPrepareUnloadCalls = 0;
	prepareUnloadRejects = false;
	onPrepareUnload: (() => void) | undefined;
	commitUnloadResult: boolean | Promise<boolean> = true;
	commitUnloadCalls = 0;
	commitUnloadRejects = false;
	readonly unloadPhases: string[] = [];
	readonly commands: {
		readonly commandId: string;
		readonly args: readonly unknown[];
	}[] = [];

	async runCommand(
		commandId: string,
		args: readonly unknown[]
	): Promise<boolean> {
		this.commands.push({ commandId, args });
		if (this.runCommandRejects) {
			throw new Error('hosted workbench connection lost');
		}
		return this.runCommandResult;
	}

	async openFiles(_request: INativeOpenFileRequest): Promise<boolean> {
		return this.openFilesResult;
	}

	async prepareUnload(): Promise<boolean> {
		this.legacyPrepareUnloadCalls++;
		this.unloadPhases.push('legacy-prepare');
		if (this.prepareUnloadRejects) {
			throw new Error('hosted workbench connection lost');
		}
		return this.prepareUnloadResult;
	}

	async prepareUnloadForCommit(
		reason?: 'reload',
		deadline?: number
	): Promise<boolean> {
		this.prepareUnloadCalls++;
		this.prepareUnloadReasons.push(reason);
		this.unloadDeadlines.push(deadline);
		this.unloadPhases.push('prepare');
		this.onPrepareUnload?.();
		if (this.prepareUnloadRejects) {
			throw new Error('hosted workbench connection lost');
		}
		return this.prepareUnloadResult;
	}

	async commitUnload(deadline?: number): Promise<boolean> {
		this.commitUnloadCalls++;
		this.unloadPhases.push('commit');
		this.unloadDeadlines.push(deadline);
		if (this.commitUnloadRejects) {
			throw new Error('hosted workbench connection lost');
		}
		return this.commitUnloadResult;
	}
}

/**
 * Workbench as it existed before the unload handshake was split in two:
 * `prepareUnload` shuts the workbench down and there is no commit phase, so
 * calling one rejects the way any unknown channel command does.
 */
class LegacyHostedWorkbench {
	prepareUnloadCalls = 0;
	shutDown = false;
	prepareUnloadGate: Promise<unknown> | undefined;
	vetoesUnload = false;
	readonly prepareUnloadStarted = new DeferredPromise<void>();

	async runCommand(): Promise<boolean> {
		return !this.shutDown;
	}

	async openFiles(): Promise<boolean> {
		return true;
	}

	async prepareUnload(): Promise<boolean> {
		this.prepareUnloadCalls++;
		if (!this.prepareUnloadStarted.isSettled) {
			await this.prepareUnloadStarted.complete();
		}
		await this.prepareUnloadGate;
		if (this.vetoesUnload) {
			return false;
		}
		// A workbench of this vintage shuts down inside its preparation:
		// there is no second call and no way back from this point.
		this.shutDown = true;
		return true;
	}
}

/** Records what the shell logged, so lossy paths can be asserted on. */
class RecordingLogService {
	readonly infos: string[] = [];
	readonly warnings: string[] = [];

	info(message: string): void {
		this.infos.push(message);
	}

	warn(message: string): void {
		this.warnings.push(message);
	}
}

/**
 * Hosted workbench that answers the unload handshake through the production
 * coordinator running against a real `BrowserLifecycleService`, so a veto has
 * to come from an actual `onBeforeShutdown` listener and a commit has to be a
 * real lifecycle shutdown.
 */
class LifecycleBackedHostedWorkbench implements IHucodeOmniWebWorkbenchClient {
	prepareUnloadCalls = 0;
	legacyPrepareUnloadCalls = 0;
	commitUnloadCalls = 0;
	prepareUnloadGate: Promise<unknown> | undefined;
	commitUnloadGate: Promise<unknown> | undefined;
	onPrepareUnload: (() => void) | undefined;
	readonly prepareUnloadStarted = new DeferredPromise<void>();
	readonly repeatPrepareUnloadStarted = new DeferredPromise<void>();
	readonly commitUnloadStarted = new DeferredPromise<void>();
	readonly commitUnloadSettled = new DeferredPromise<boolean>();
	readonly commands: {
		readonly commandId: string;
		readonly args: readonly unknown[];
	}[] = [];

	private readonly coordinator: HucodeHostedOmniWebUnloadCoordinator;

	constructor(
		private readonly lifecycleService: BrowserLifecycleService
	) {
		this.coordinator = new HucodeHostedOmniWebUnloadCoordinator(
			lifecycleService,
			new NullLogService(),
			async () => true
		);
	}

	async runCommand(
		commandId: string,
		args: readonly unknown[]
	): Promise<boolean> {
		this.commands.push({ commandId, args });
		// A workbench whose lifecycle has shut down can no longer service
		// commands, so this doubles as the "still interactive" answer.
		return !this.lifecycleService.willShutdown;
	}

	async openFiles(_request: INativeOpenFileRequest): Promise<boolean> {
		return true;
	}

	async prepareUnload(): Promise<boolean> {
		this.legacyPrepareUnloadCalls++;
		await this.beginPreparation();
		return this.coordinator.prepareUnload();
	}

	async prepareUnloadForCommit(): Promise<boolean> {
		this.prepareUnloadCalls++;
		this.onPrepareUnload?.();
		await this.beginPreparation();
		return this.coordinator.prepareUnloadForCommit();
	}

	private async beginPreparation(): Promise<void> {
		if (this.prepareUnloadStarted.isSettled) {
			if (!this.repeatPrepareUnloadStarted.isSettled) {
				await this.repeatPrepareUnloadStarted.complete();
			}
		} else {
			await this.prepareUnloadStarted.complete();
		}
		await this.prepareUnloadGate;
	}

	async commitUnload(): Promise<boolean> {
		this.commitUnloadCalls++;
		if (!this.commitUnloadStarted.isSettled) {
			await this.commitUnloadStarted.complete();
		}
		await this.commitUnloadGate;
		const committed = await this.coordinator.commitUnload();
		if (!this.commitUnloadSettled.isSettled) {
			await this.commitUnloadSettled.complete(committed);
		}
		return committed;
	}
}

interface IPostedPortMessage {
	readonly instanceId: string;
	readonly connectionBootstrap: {
		readonly id: string;
		readonly attempt: number;
	};
	readonly hostedShellProtocolVersion: number;
	readonly buildIdentity: string;
	readonly hostedShellCapabilities: readonly string[];
	readonly port: MessagePort;
}

class FakeBrowserAdapter implements IWebHucodeShellBrowserAdapter {
	readonly windowId = 1;
	readonly origin = location.origin;
	readonly openedUrls: string[] = [];
	readonly portMessages: IPostedPortMessage[] = [];
	readonly iframeFocusCalls: string[] = [];
	readonly focusedIframes: HTMLIFrameElement[] = [];
	readonly restoredIframeFocus: HTMLIFrameElement[] = [];
	readonly contentFocusedIframes: HTMLIFrameElement[] = [];
	/**
	 * Iframe that owns focus in the shell document. Focusing an iframe sets
	 * it; a test clears it to model focus moving elsewhere in the shell.
	 */
	activeIframe: HTMLIFrameElement | undefined;
	contentFocusCalls = 0;
	versionMismatchCount = 0;
	private pageFocused = true;
	private readonly onDidChangePageFocus = new Emitter<void>();

	private readonly listeners = new Set<(event: MessageEvent) => void>();

	createIframe(): HTMLIFrameElement {
		return document.createElement('iframe');
	}

	addMessageListener(listener: (event: MessageEvent) => void): IDisposable {
		this.listeners.add(listener);
		return toDisposable(() => this.listeners.delete(listener));
	}

	setTimeout(
		callback: () => void,
		timeout: number
	): ReturnType<typeof setTimeout> {
		return setTimeout(callback, timeout);
	}

	clearTimeout(handle: ReturnType<typeof setTimeout>): void {
		clearTimeout(handle);
	}

	showVersionMismatch(): void {
		this.versionMismatchCount++;
	}

	open(url: string): void {
		this.openedUrls.push(url);
	}

	focusIframe(iframe: HTMLIFrameElement): void {
		this.iframeFocusCalls.push(iframe.title);
		this.focusedIframes.push(iframe);
		this.activeIframe = iframe;
	}

	isIframeFocused(iframe: HTMLIFrameElement): boolean {
		return this.activeIframe === iframe && iframe.isConnected;
	}

	hasPageFocus(): boolean {
		return this.pageFocused;
	}

	addPageFocusListener(listener: () => void): IDisposable {
		return this.onDidChangePageFocus.event(listener);
	}

	setPageFocused(focused: boolean): void {
		this.setPageFocusedSilently(focused);
		this.onDidChangePageFocus.fire();
	}

	setPageFocusedSilently(focused: boolean): void {
		this.pageFocused = focused;
	}

	captureIframeFocus(iframe: HTMLIFrameElement): () => void {
		return () => this.restoredIframeFocus.push(iframe);
	}

	focusIframeContent(iframe: HTMLIFrameElement): void {
		this.contentFocusCalls++;
		this.contentFocusedIframes.push(iframe);
	}

	createMessageChannel(): MessageChannel {
		return new MessageChannel();
	}

	postPortMessage(
		_iframe: HTMLIFrameElement,
		message: object,
		port: MessagePort
	): void {
		const portMessage = message as {
			readonly instanceId: string;
			readonly connectionBootstrap: {
				readonly id: string;
				readonly attempt: number;
			};
			readonly buildIdentity: string;
			readonly hostedShellProtocolVersion: number;
			readonly hostedShellCapabilities: readonly string[];
		};
		this.portMessages.push({
			instanceId: portMessage.instanceId,
			connectionBootstrap: portMessage.connectionBootstrap,
			buildIdentity: portMessage.buildIdentity,
			hostedShellProtocolVersion:
				portMessage.hostedShellProtocolVersion,
			hostedShellCapabilities: portMessage.hostedShellCapabilities,
			port,
		});
	}

	emitMessage(data: object, source?: MessageEventSource | null): void {
		const event = new MessageEvent('message', {
			origin: this.origin,
			source,
			data,
		});
		for (const listener of this.listeners) {
			listener(event);
		}
	}
}

class ZeroDelayBrowserAdapter extends FakeBrowserAdapter {
	override setTimeout(
		callback: () => void,
		_timeout: number
	): ReturnType<typeof setTimeout> {
		return setTimeout(callback, 0);
	}
}

class ManualTimeoutBrowserAdapter extends FakeBrowserAdapter {
	private nextHandle = 0;
	private readonly timeouts = new Map<
		number,
		{ readonly callback: () => void; readonly timeout: number }
	>();

	override setTimeout(
		callback: () => void,
		timeout: number
	): ReturnType<typeof setTimeout> {
		const handle = ++this.nextHandle;
		this.timeouts.set(handle, { callback, timeout });
		return handle as unknown as ReturnType<typeof setTimeout>;
	}

	override clearTimeout(handle: ReturnType<typeof setTimeout>): void {
		this.timeouts.delete(handle as unknown as number);
	}

	expireTimeouts(timeout: number): void {
		for (const [handle, pending] of [...this.timeouts]) {
			if (pending.timeout === timeout) {
				this.timeouts.delete(handle);
				pending.callback();
			}
		}
	}

	timeoutCount(timeout: number): number {
		return [...this.timeouts.values()].filter(
			pending => pending.timeout === timeout
		).length;
	}
}

/**
 * Adapter whose timers can be collapsed to zero part-way through a test, so a
 * later protocol phase times out while the earlier ones complete normally.
 */
class CollapsibleTimeoutBrowserAdapter extends FakeBrowserAdapter {
	collapseTimeouts = false;

	override setTimeout(
		callback: () => void,
		timeout: number
	): ReturnType<typeof setTimeout> {
		return super.setTimeout(callback, this.collapseTimeouts ? 0 : timeout);
	}
}
