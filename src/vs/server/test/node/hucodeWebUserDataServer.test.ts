/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { promises as fs, readFileSync } from 'fs';
import { createHash } from 'crypto';
import type * as http from 'http';
import { EventEmitter } from 'events';
import { tmpdir } from 'os';
import sinon from 'sinon';
import { Readable } from 'stream';
import { DeferredPromise } from '../../../base/common/async.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { Event } from '../../../base/common/event.js';
import { DisposableStore, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { join } from '../../../base/common/path.js';
import { Schemas } from '../../../base/common/network.js';
import { isWindows } from '../../../base/common/platform.js';
import { DefaultURITransformer } from '../../../base/common/uriIpc.js';
import { createURITransformer } from '../../../base/common/uriTransformer.js';
import { URI } from '../../../base/common/uri.js';
import { BufferReader, BufferWriter, deserialize, IServerChannel, serialize } from '../../../base/parts/ipc/common/ipc.js';
import { SQLiteStorageDatabase } from '../../../base/parts/storage/node/storage.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../base/test/common/utils.js';
import { TestConfigurationService } from '../../../platform/configuration/test/common/testConfigurationService.js';
import { FileService } from '../../../platform/files/common/fileService.js';
import { FileSystemProviderErrorCode, toFileSystemProviderErrorCode } from '../../../platform/files/common/files.js';
import { DiskFileSystemProvider } from '../../../platform/files/node/diskFileSystemProvider.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import product from '../../../platform/product/common/product.js';
import type { RemoteAgentConnectionContext } from '../../../platform/remote/common/remoteAgentEnvironment.js';
import { DidChangeProfilesEvent } from '../../../platform/userDataProfile/common/userDataProfile.js';
import { UriIdentityService } from '../../../platform/uriIdentity/common/uriIdentityService.js';
import { HucodeWebUserDataProfilesChannel, validateWebProfileCatalog } from '../../node/hucodeWebUserDataProfiles.js';
import { HUCODE_WEB_USER_DATA_API_PATH, HucodeWebUserDataMigration, HucodeWebUserDataServer, HucodeWebUserDataServerOptions, isHucodeWebUserDataNonGetRequestAllowed } from '../../node/hucodeWebUserDataServer.js';
import { RemoteAgentFileSystemProviderChannel } from '../../node/remoteFileSystemProviderServer.js';
import { ServerEnvironmentService } from '../../node/serverEnvironmentService.js';

/** Every step of a replacement when each entry on the server holds data. */
const REPLACEMENT_STEPS = ['record', ...['User', 'State', 'profiles.json'].flatMap(entry => [`back up ${entry}`, `install ${entry}`]), 'publish'];

const CONNECTION: RemoteAgentConnectionContext = { remoteAuthority: 'test', clientId: 'renderer' };

suite('HucodeWebUserDataServer', () => {
	let testHome: string;
	let fileService: FileService;
	let diskProvider: DiskFileSystemProvider;
	let server: HucodeWebUserDataServer;
	let logService: RecordingLogService;
	let uriIdentityService: UriIdentityService;

	teardown(async () => {
		await server.close();
		server.dispose();
		fileService.dispose();
		diskProvider.dispose();
		await fs.rm(testHome, { recursive: true, force: true });
	});

	const disposables = ensureNoDisposablesAreLeakedInTestSuite();

	setup(async () => {
		testHome = await fs.mkdtemp(join(tmpdir(), 'hucode-web-user-data-server-'));
		logService = new RecordingLogService();
		fileService = disposables.add(new FileService(logService));
		diskProvider = disposables.add(new DiskFileSystemProvider(logService));
		disposables.add(fileService.registerProvider(Schemas.file, diskProvider));
		uriIdentityService = disposables.add(new UriIdentityService(fileService));
		server = createServer();
	});

	function createServer(options: HucodeWebUserDataServerOptions = {}, mode: 'browser' | 'server' = 'server', home = testHome): HucodeWebUserDataServer {
		return disposables.add(new HucodeWebUserDataServer(
			home,
			mode,
			new ServerEnvironmentService({
				_: [],
				'user-data-dir': home,
			} as never, { _serviceBrand: undefined, ...product }),
			fileService,
			uriIdentityService,
			logService,
			options,
		));
	}

	async function reopenServer(options: HucodeWebUserDataServerOptions = {}): Promise<void> {
		await server.close();
		server.dispose();
		server = createServer(options);
	}

	/** Leaves the server without a manifest beside user data that a ready server wrote earlier. */
	async function createUserData(options: HucodeWebUserDataServerOptions = {}): Promise<void> {
		await server.close();
		server.dispose();
		await fs.rm(join(testHome, 'WebUser'), { recursive: true, force: true });
		server = createServer();
		assert.strictEqual((await invoke(server, 'POST', '/initialize', {})).status, 200);
		await fs.writeFile(join(server.userHome, 'settings.json'), 'old');
		const profile = await server.profilesService!.createProfile('work', 'Work');
		await server.profilesService!.setProfileForWorkspace({ id: 'workspace', uri: URI.file(join(testHome, 'workspace')) }, profile);
		await fs.writeFile(join(server.userHome, 'profiles', 'work', 'settings.json'), 'old work');
		const storage = server.storageChannel!;
		await storage.call(null as never, 'updateItems', { profile: undefined, workspace: undefined, insert: [['theme', 'old']] });
		await storage.call(null as never, 'updateItems', { profile: { id: 'work' }, workspace: undefined, insert: [['layout', 'old']] });
		await storage.call(null as never, 'updateItems', { profile: undefined, workspace: { id: 'workspace' }, insert: [['editors', 'old']] });
		await server.close();
		server.dispose();
		await fs.rm(join(testHome, 'WebUser', 'manifest.json'));
		server = createServer(options);
	}

	/** Claims the server and uploads a migration, ready for a commit with the returned lease. */
	async function stage(migration: HucodeWebUserDataMigration): Promise<{ owner: string; generation: number }> {
		const lease = (await invoke(server, 'POST', '/claim', {})).value as { owner: string; generation: number };
		assert.strictEqual((await invoke(server, 'POST', '/upload', { ...lease, migration })).status, 200);
		return lease;
	}

	/** Makes every attempt to put a new profile catalog in place fail until the returned function is called. */
	function failCatalogReplacement(): () => void {
		const rename = fs.rename.bind(fs);
		const stub = sinon.stub(fs, 'rename').callsFake(async (source, target) => {
			if (target === join(testHome, 'WebUser', 'profiles.json')) {
				throw Object.assign(new Error('catalog replacement failed'), { code: 'EBUSY' });
			}
			await rename(source, target);
		});
		return () => stub.restore();
	}

	/** Creates the file channel that serve-web uses, over the real disk provider. */
	function createDiskChannel(): RecordingDiskChannel {
		return new RecordingDiskChannel(disposables.add(new RemoteAgentFileSystemProviderChannel(
			logService,
			new ServerEnvironmentService({ _: [], 'user-data-dir': testHome } as never, { _serviceBrand: undefined, ...product }),
			new TestConfigurationService(),
		)));
	}

	async function readState(): Promise<Record<string, unknown>> {
		const storage = server.storageChannel!;
		return {
			application: await storage.call(null as never, 'getItems', { profile: undefined, workspace: undefined }),
			profile: await storage.call(null as never, 'getItems', { profile: { id: 'work' }, workspace: undefined }),
			workspace: await storage.call(null as never, 'getItems', { profile: undefined, workspace: { id: 'workspace' } }),
		};
	}

	test('first claimant commits one authoritative generation', async () => {
		const initial = await invoke(server, 'GET', '/bootstrap');
		assert.strictEqual(initial.status, 200);
		assert.strictEqual(initial.value.state, 'uninitialized');

		const first = await invoke(server, 'POST', '/claim', {});
		const losing = await invoke(server, 'POST', '/claim', {});
		assert.strictEqual(first.status, 200);
		assert.strictEqual(first.value.claimed, true);
		assert.strictEqual(losing.status, 409);
		assert.strictEqual(losing.value.claimed, false);

		const lease = first.value as { owner: string; generation: number };
		const renewed = await invoke(server, 'POST', '/renew', lease);
		assert.strictEqual(renewed.status, 200);
		assert.strictEqual(renewed.value.generation, lease.generation);
		const rejectedRenewal = await invoke(server, 'POST', '/renew', { ...lease, generation: lease.generation + 1 });
		assert.strictEqual(rejectedRenewal.status, 400);
		assert.match(String(rejectedRenewal.value.error), /lease or generation does not match/);
		const migration = {
			files: [{ path: '/User/settings.json', contents: Buffer.from('{"editor.fontSize":14}').toString('base64') }],
			profiles: [],
			associations: {},
			state: [{ id: 'global', items: [['theme', 'dark']] }],
		};
		const rejectedUpload = await invoke(server, 'POST', '/upload', {
			...lease,
			generation: lease.generation + 1,
			migration,
		});
		assert.strictEqual(rejectedUpload.status, 400);
		assert.match(String(rejectedUpload.value.error), /lease or generation does not match/);
		assert.strictEqual((await invoke(server, 'GET', '/bootstrap')).value.state, 'staging');
		const upload = await invoke(server, 'POST', '/upload', {
			...lease,
			migration,
		});
		assert.strictEqual(upload.status, 200);

		const rejectedCommit = await invoke(server, 'POST', '/commit', { ...lease, generation: lease.generation + 1 });
		assert.strictEqual(rejectedCommit.status, 400);
		assert.match(String(rejectedCommit.value.error), /lease or generation does not match/);
		assert.strictEqual((await invoke(server, 'GET', '/bootstrap')).value.state, 'staging');
		const committed = await invoke(server, 'POST', '/commit', lease);
		assert.strictEqual(committed.status, 200);
		assert.strictEqual(committed.value.committed, true);
		assert.strictEqual(await fs.readFile(join(testHome, 'WebUser', 'User', 'settings.json'), 'utf8'), '{"editor.fontSize":14}');

		const ready = await invoke(server, 'GET', '/bootstrap');
		assert.strictEqual(ready.value.state, 'ready');
		assert.strictEqual(ready.value.generation, lease.generation);
		const lateCommit = await invoke(server, 'POST', '/commit', lease);
		assert.strictEqual(lateCommit.status, 409);
		assert.strictEqual(lateCommit.value.committed, false);
	});

	test('rejects migration paths outside the web user namespace', async () => {
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };
		const upload = await invoke(server, 'POST', '/upload', {
			...lease,
			migration: {
				files: [{ path: '/User/../../outside', contents: '' }],
				profiles: [],
				associations: {},
				state: [],
			},
		});

		assert.strictEqual(upload.status, 400);
		assert.match(String(upload.value.error), /escapes the server namespace/);
		await assert.rejects(fs.stat(join(testHome, 'outside')), error => (error as NodeJS.ErrnoException).code === 'ENOENT');
		assert.strictEqual((await invoke(server, 'GET', '/bootstrap')).value.state, 'staging');
	});

	test('rejects non-string migrated state identifiers as request errors', async () => {
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };
		const upload = await invoke(server, 'POST', '/upload', {
			...lease,
			migration: {
				files: [],
				profiles: [],
				associations: {},
				state: [{ id: 42, items: [] }],
			},
		});

		assert.strictEqual(upload.status, 400);
		assert.strictEqual(upload.value.error, 'Invalid migrated workspace state identifier.');
	});

	test('rejects profile traversal before creating a folder', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = new HucodeWebUserDataProfilesChannel(server.profilesService!, () => DefaultURITransformer);

		await assert.rejects(
			channel.call(null, 'createProfile', ['../../escaped-profile', 'Escape']),
			/Invalid web user-data profile identifier/,
		);
		await assert.rejects(
			fs.stat(join(testHome, 'WebUser', 'escaped-profile')),
			error => (error as NodeJS.ErrnoException).code === 'ENOENT',
		);
	});

	test('rejects case-folded profile collisions before creating a folder', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = new HucodeWebUserDataProfilesChannel(server.profilesService!, () => DefaultURITransformer);
		await channel.call(null, 'createProfile', ['Foo', 'First']);

		await assert.rejects(
			channel.call(null, 'createProfile', ['foo', 'Second']),
			/Invalid web user-data profile identifier/,
		);
		assert.deepStrictEqual(await fs.readdir(join(testHome, 'WebUser', 'User', 'profiles')), ['Foo']);
	});

	test('revives workspace URIs before associating a profile', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = new HucodeWebUserDataProfilesChannel(
			server.profilesService!,
			() => createURITransformer('test')
		);
		const created = await channel.call<{ id: string }>(
			null,
			'createNamedProfile',
			['Diagnostic']
		);
		const folder = URI.file(join(testHome, 'workspace'));
		const workspaceIdentifier = {
			id: 'workspace',
			uri: folder.with({ scheme: Schemas.vscodeRemote, authority: 'test' }),
		};
		const serializedWorkspaceIdentifier = JSON.parse(JSON.stringify(workspaceIdentifier));
		delete serializedWorkspaceIdentifier.uri.$mid;
		const defaultProfileChange = Event.toPromise(
			channel.listen<DidChangeProfilesEvent>(null, 'onDidChangeProfiles')
		);

		await channel.call(null, 'setProfileForWorkspace', [
			serializedWorkspaceIdentifier,
			{ id: server.profilesService!.defaultProfile.id },
		]);
		await defaultProfileChange;

		const profileChange = Event.toPromise(
			channel.listen<DidChangeProfilesEvent>(null, 'onDidChangeProfiles')
		);
		const serializedArguments = [
			serializedWorkspaceIdentifier,
			{ id: created.id },
		];

		await channel.call(null, 'setProfileForWorkspace', serializedArguments);

		const change = await profileChange;
		assert.strictEqual(
			change.updated.some(profile => profile.id === created.id),
			true
		);
		assert.strictEqual(
			change.updated.some(profile => profile.id === server.profilesService!.defaultProfile.id),
			true
		);
		assert.strictEqual(
			server.profilesService!.getProfileForWorkspace({
				id: workspaceIdentifier.id,
				uri: folder,
			})?.id,
			created.id
		);
		assert.strictEqual(
			server.profilesService!.profiles.every(profile =>
				profile.workspaces?.every(URI.isUri) ?? true
			),
			true
		);
		const catalog = JSON.parse(await fs.readFile(
			join(testHome, 'WebUser', 'profiles.json'),
			'utf8'
		));
		assert.strictEqual(
			catalog.associations.workspaces[folder.toString()],
			created.id
		);
		assert.strictEqual(
			catalog.associations.emptyWindows?.workspace,
			undefined
		);
	});

	for (const kind of ['folder', 'empty window'] as const) {
		test(`creates a profile together with its ${kind} association`, async () => {
			await invoke(server, 'POST', '/initialize', {});
			const channel = server.createProfilesChannel(() => createURITransformer('test'));
			const folder = join(testHome, 'workspace');
			const readCatalog = async () => JSON.parse(await fs.readFile(join(testHome, 'WebUser', 'profiles.json'), 'utf8'));

			const created = await channel.call<{ id: string }>(null, 'createNamedProfile', [
				'Work',
				undefined,
				kind === 'folder' ? { id: 'window', uri: remoteUri(folder).toJSON() } : { id: 'window' },
			]);
			const catalogAfterCreate = await readCatalog();
			await reopenServer();
			await invoke(server, 'GET', '/bootstrap');
			const associated = server.profilesService!.getProfileForWorkspace(kind === 'folder' ? { id: 'window', uri: URI.file(folder) } : { id: 'window' });
			await server.createProfilesChannel(() => createURITransformer('test')).call(null, 'removeProfile', [{ id: created.id }]);

			assert.deepStrictEqual({
				catalogAfterCreate,
				associatedAfterRestart: associated?.id,
				catalogAfterRemove: await readCatalog(),
			}, {
				catalogAfterCreate: {
					profiles: [{ id: created.id, name: 'Work' }],
					associations: kind === 'folder'
						? { workspaces: { [URI.file(folder).toString()]: created.id }, emptyWindows: {} }
						: { workspaces: {}, emptyWindows: { window: created.id } },
				},
				associatedAfterRestart: created.id,
				catalogAfterRemove: { profiles: [], associations: { workspaces: {}, emptyWindows: {} } },
			});
		});
	}

	const failedCreations: { failure: string; options?: object; failWrite?: boolean; expected: (error: Error) => boolean }[] = [
		{ failure: 'before it is saved', options: { workspaces: [null] }, expected: error => error instanceof TypeError },
		{ failure: 'when its catalog is validated', options: { icon: 1 }, expected: error => error.message === 'Invalid stored profile icon.' },
		{ failure: 'when its catalog is written', failWrite: true, expected: error => (error as NodeJS.ErrnoException).code === 'EBUSY' },
	];
	for (const { failure, options, failWrite, expected } of failedCreations) {
		test(`a profile creation that fails ${failure} does not affect later changes`, async () => {
			await invoke(server, 'POST', '/initialize', {});
			const channel = server.createProfilesChannel(() => DefaultURITransformer);
			const folder = URI.file(join(testHome, 'workspace'));
			const restore = failWrite ? failCatalogReplacement() : () => { };

			try {
				await assert.rejects(channel.call(null, 'createNamedProfile', ['Work', options, { id: 'window' }]), expected);
			} finally {
				restore();
			}
			const associatedAfterFailure = server.profilesService!.getProfileForWorkspace({ id: 'window' });
			await channel.call(null, 'setProfileForWorkspace', [{ id: 'folder', uri: folder }, { id: '__default__profile__' }]);

			assert.deepStrictEqual({
				associatedAfterFailure,
				catalog: JSON.parse(await fs.readFile(join(testHome, 'WebUser', 'profiles.json'), 'utf8')),
			}, {
				associatedAfterFailure: undefined,
				catalog: { profiles: [], associations: { workspaces: { [folder.toString()]: '__default__profile__' }, emptyWindows: {} } },
			});
		});
	}

	test('a temporary profile that could not be saved keeps its files and window, and can be saved again', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = server.createProfilesChannel(() => DefaultURITransformer);
		const service = server.profilesService!;
		const created = await channel.call<{ id: string }>(null, 'createTransientProfile', [{ id: 'window' }]);
		const settingsPath = join(testHome, 'WebUser', 'User', 'profiles', created.id, 'settings.json');
		await fs.writeFile(settingsPath, '{}');
		const saveProfile = () => channel.call(null, 'updateProfile', [{ id: created.id }, { transient: false }]);
		const readState = () => ({
			profiles: service.profiles.filter(profile => !profile.isDefault).map(({ id, isTransient }) => ({ id, isTransient: !!isTransient })),
			associated: service.getProfileForWorkspace({ id: 'window' })?.id,
		});
		const events: DidChangeProfilesEvent[] = [];
		const listener = channel.listen<DidChangeProfilesEvent>(null, 'onDidChangeProfiles')(event => events.push(event));
		const restore = failCatalogReplacement();

		try {
			await assert.rejects(saveProfile(), error => (error as NodeJS.ErrnoException).code === 'EBUSY');
		} finally {
			listener.dispose();
			restore();
		}
		const afterFailure = readState();
		await channel.call(null, 'cleanUp');
		const settingsAfterCleanUp = await fs.readFile(settingsPath, 'utf8');
		await saveProfile();

		assert.deepStrictEqual({
			afterFailure,
			published: events.map(event => event.updated.map(({ id, isTransient }) => ({ id, isTransient: !!isTransient }))),
			settingsAfterCleanUp,
			afterRetry: readState(),
			catalog: JSON.parse(await fs.readFile(join(testHome, 'WebUser', 'profiles.json'), 'utf8')),
		}, {
			afterFailure: { profiles: [{ id: created.id, isTransient: true }], associated: created.id },
			published: [[{ id: created.id, isTransient: false }], [{ id: created.id, isTransient: true }]],
			settingsAfterCleanUp: '{}',
			afterRetry: { profiles: [{ id: created.id, isTransient: false }], associated: created.id },
			catalog: { profiles: [{ id: created.id, name: 'Temp 1' }], associations: { workspaces: {}, emptyWindows: { window: created.id } } },
		});
	});

	test('rejects case-folded migrated profile collisions before staging files', async () => {
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };
		const sentinel = join(testHome, 'WebUser', '.staging', lease.owner, 'sentinel');
		await fs.writeFile(sentinel, 'preserved');

		const upload = await invoke(server, 'POST', '/upload', {
			...lease,
			migration: {
				files: [{ path: '/User/profiles/Foo/settings.json', contents: '' }],
				profiles: [{ id: 'Foo', name: 'First' }, { id: 'foo', name: 'Second' }],
				associations: {},
				state: [],
			},
		});

		assert.strictEqual(upload.status, 400);
		assert.match(String(upload.value.error), /Invalid migrated profile identifier/);
		assert.strictEqual(await fs.readFile(sentinel, 'utf8'), 'preserved');
	});

	test('rejects all-dot migrated profile identifiers', async () => {
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };

		for (const id of ['.', '..', '...']) {
			const upload = await invoke(server, 'POST', '/upload', {
				...lease,
				migration: {
					files: [],
					profiles: [{ id, name: 'Escape' }],
					associations: {},
					state: [],
				},
			});

			assert.strictEqual(upload.status, 400);
			assert.match(String(upload.value.error), /Invalid migrated profile identifier/);
		}
	});

	test('validates every stored catalog field', () => {
		const invalidCatalogs = [
			{ profiles: [{ id: 'duplicate', name: 'One' }, { id: 'duplicate', name: 'Two' }], associations: {} },
			{ profiles: [{ id: 'Foo', name: 'One' }, { id: 'foo', name: 'Two' }], associations: {} },
			{ profiles: [{ id: '..', name: 'Unsafe' }], associations: {} },
			{ profiles: [{ id: 'valid', name: '' }], associations: {} },
			{ profiles: [{ id: 'valid', name: 'Valid' }], associations: { workspaces: [] } },
			{ profiles: [{ id: 'valid', name: 'Valid' }], associations: { emptyWindows: { window: '..' } } },
			{ profiles: [{ id: 'valid', name: 'Valid' }], associations: { workspaces: { workspace: 'missing' } } },
		];

		for (const catalog of invalidCatalogs) {
			assert.throws(() => validateWebProfileCatalog(catalog, 'stored'), /Invalid stored/);
		}
		assert.doesNotThrow(() => validateWebProfileCatalog({
			profiles: [{ id: 'valid', name: 'Valid' }],
			associations: { workspaces: { profile: 'valid', default: '__default__profile__' } },
		}, 'stored'));
	});

	test('ready restart rejects corrupt catalog without replacing it', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const catalogPath = join(testHome, 'WebUser', 'profiles.json');
		const corrupt = '{not json';
		await fs.writeFile(catalogPath, corrupt);
		await reopenServer();

		const bootstrap = await invoke(server, 'GET', '/bootstrap');
		const reset = await invoke(server, 'POST', '/reset', {});

		assert.strictEqual(bootstrap.status, 500);
		assert.strictEqual(bootstrap.value.error, 'Unable to complete the serve-web user-data request. The server log has the details.');
		assert.strictEqual(reset.status, 500);
		assert.strictEqual(reset.value.error, 'Unable to complete the serve-web user-data request. The server log has the details.');
		assert.strictEqual(await fs.readFile(catalogPath, 'utf8'), corrupt);
	});

	test('ready restart rejects malformed catalog without replacing it', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const catalogPath = join(testHome, 'WebUser', 'profiles.json');
		const malformed = JSON.stringify({ profiles: [], associations: { workspaces: [] } });
		await fs.writeFile(catalogPath, malformed);
		await reopenServer();

		const bootstrap = await invoke(server, 'GET', '/bootstrap');

		assert.strictEqual(bootstrap.status, 500);
		assert.strictEqual(bootstrap.value.error, 'Unable to complete the serve-web user-data request. The server log has the details.');
		assert.strictEqual(await fs.readFile(catalogPath, 'utf8'), malformed);
	});

	test('ready restart rejects a missing catalog without recreating it', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const catalogPath = join(testHome, 'WebUser', 'profiles.json');
		await fs.rm(catalogPath);
		await reopenServer();

		const bootstrap = await invoke(server, 'GET', '/bootstrap');

		assert.strictEqual(bootstrap.status, 500);
		assert.strictEqual(bootstrap.value.error, 'Unable to complete the serve-web user-data request. The server log has the details.');
		await assert.rejects(fs.stat(catalogPath), error => (error as NodeJS.ErrnoException).code === 'ENOENT');
	});

	test('does not publish an incomplete migration', async () => {
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };

		const commit = await invoke(server, 'POST', '/commit', lease);

		assert.strictEqual(commit.status, 400);
		assert.match(String(commit.value.error), /Migration upload is incomplete/);
		const status = await invoke(server, 'GET', '/bootstrap');
		assert.strictEqual(status.value.state, 'staging');
		assert.strictEqual(status.value.generation, lease.generation);
	});

	test('refuses to commit an upload whose catalog was cut off', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const lease = (await invoke(server, 'POST', '/claim', {})).value as { owner: string; generation: number };
		const writeFile = fs.writeFile.bind(fs);
		const cutOff = sinon.stub(fs, 'writeFile').callsFake(async (path, data, options) => {
			if (String(path).startsWith(join(server.webUserHome, '.staging', lease.owner, 'profiles.json'))) {
				await writeFile(path, String(data).slice(0, 5), options);
				throw new Error('cut off');
			}
			await writeFile(path, data, options);
		});
		let upload: { status: number };
		try {
			upload = await invoke(server, 'POST', '/upload', { ...lease, migration: newMigration() });
		} finally {
			cutOff.restore();
		}
		const commit = await invoke(server, 'POST', '/commit', lease);

		assert.deepStrictEqual({
			upload: upload.status,
			commit: { status: commit.status, error: commit.value.error },
			userData: await readUserData(server.webUserHome),
		}, {
			upload: 500,
			commit: { status: 400, error: 'Migration upload is incomplete.' },
			userData: original,
		});
	});

	test('refuses to commit when a repeated upload could not remove the first one', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const lease = await stage(newMigration());
		const staged = join(server.webUserHome, '.staging', lease.owner);
		const rm = fs.rm.bind(fs);
		const partial = sinon.stub(fs, 'rm').callsFake(async (path, options) => {
			if (path === staged) {
				await rm(join(staged, 'User', 'settings.json'));
				throw Object.assign(new Error('partly removed'), { code: 'EBUSY' });
			}
			await rm(path, options);
		});
		let repeated: { status: number };
		try {
			repeated = await invoke(server, 'POST', '/upload', { ...lease, migration: newMigration() });
		} finally {
			partial.restore();
		}
		const commit = await invoke(server, 'POST', '/commit', lease);

		assert.deepStrictEqual({
			repeated: repeated.status,
			commit: { status: commit.status, error: commit.value.error },
			userData: await readUserData(server.webUserHome),
		}, {
			repeated: 500,
			commit: { status: 400, error: 'Migration upload is incomplete.' },
			userData: original,
		});
	});

	test('refuses to commit a stage with a missing or unusable entry', async () => {
		const outcomes: Record<string, unknown> = {};
		const entries = ['User', 'State', 'profiles.json'];
		for (const entry of entries) {
			for (const kind of ['missing', 'unusable']) {
				await createUserData();
				const original = await readUserData(server.webUserHome);
				const lease = await stage(newMigration());
				const staged = join(server.webUserHome, '.staging', lease.owner, entry);
				await fs.rm(staged, { recursive: true });
				if (kind === 'unusable') {
					await (entry === 'profiles.json' ? fs.mkdir(staged) : fs.writeFile(staged, ''));
				}
				const commit = await invoke(server, 'POST', '/commit', lease);
				outcomes[`${kind} ${entry}`] = {
					status: commit.status,
					error: commit.value.error,
					state: (await invoke(server, 'GET', '/bootstrap')).value.state,
					preserved: JSON.stringify(await readUserData(server.webUserHome)) === JSON.stringify(original),
					backups: await listBackups(server.webUserHome),
				};
			}
		}

		const refused = { status: 400, error: 'Migration upload is incomplete.', state: 'staging', preserved: true, backups: [] };
		assert.deepStrictEqual(outcomes, Object.fromEntries(entries.flatMap(entry => [[`missing ${entry}`, refused], [`unusable ${entry}`, refused]])));
	});

	test('initializes an empty server once', async () => {
		const nonJson = await invoke(server, 'POST', '/initialize', {}, 'text/plain');
		assert.strictEqual(nonJson.status, 415);

		const before = await invoke(server, 'GET', '/bootstrap');
		const initialized = await invoke(server, 'POST', '/initialize', {});
		const repeated = await invoke(server, 'POST', '/initialize', {});

		assert.deepStrictEqual({
			before: { state: before.value.state, hasExistingData: before.value.hasExistingData },
			initialized: { status: initialized.status, committed: initialized.value.committed, profiles: profileIds(initialized) },
			repeated: { status: repeated.status, committed: repeated.value.committed, profiles: profileIds(repeated) },
			entries: (await fs.readdir(server.webUserHome)).sort(),
			userData: await readUserData(server.webUserHome),
		}, {
			before: { state: 'uninitialized', hasExistingData: false },
			initialized: { status: 200, committed: true, profiles: ['__default__profile__'] },
			repeated: { status: 409, committed: false, profiles: ['__default__profile__'] },
			entries: ['State', 'User', 'manifest.json', 'profiles.json'],
			userData: { 'profiles.json': JSON.stringify({ profiles: [], associations: {} }, undefined, 2) },
		});
	});

	test('setup keeps files that were placed on the server', async () => {
		await fs.mkdir(server.userHome, { recursive: true });
		await fs.writeFile(join(server.userHome, 'settings.json'), '{"editor.fontSize":14}');

		const before = await invoke(server, 'GET', '/bootstrap');
		const initialized = await invoke(server, 'POST', '/initialize', {});
		const after = await invoke(server, 'GET', '/bootstrap');

		assert.deepStrictEqual({
			before: { state: before.value.state, hasExistingData: before.value.hasExistingData },
			initialized: initialized.status,
			after: { state: after.value.state, hasExistingData: after.value.hasExistingData },
			settings: (await readUserData(server.webUserHome))['User/settings.json'],
			backups: await listBackups(server.webUserHome),
		}, {
			before: { state: 'uninitialized', hasExistingData: true },
			initialized: 200,
			after: { state: 'ready', hasExistingData: undefined },
			settings: '{"editor.fontSize":14}',
			backups: [],
		});
	});

	test('counts everything except missing entries and empty folders as existing data', async function () {
		if (isWindows) {
			this.skip(); // Creating links needs elevated rights.
		}
		const home = server.webUserHome;
		const hasExistingData = async () => (await invoke(server, 'GET', '/bootstrap')).value.hasExistingData;
		await fs.mkdir(join(home, 'User'), { recursive: true });
		await fs.mkdir(join(home, 'State'));
		const emptyFolders = await hasExistingData();
		await fs.rmdir(join(home, 'State'));
		await fs.symlink(join(testHome, 'missing'), join(home, 'State'));
		const danglingLink = await hasExistingData();
		const rejected = await invoke(server, 'POST', '/initialize', {});

		assert.deepStrictEqual({
			emptyFolders,
			danglingLink,
			rejected: rejected.status,
			link: await fs.readlink(join(home, 'State')),
			state: (await invoke(server, 'GET', '/bootstrap')).value.state,
		}, {
			emptyFolders: false,
			danglingLink: true,
			rejected: 500,
			link: join(testHome, 'missing'),
			state: 'uninitialized',
		});
	});

	test('setup adopts complete user data whose manifest is gone', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const workspace = URI.file(join(testHome, 'workspace'));
		const observe = async () => ({
			user: userFiles(await readUserData(server.webUserHome)),
			catalog: (await readUserData(server.webUserHome))['profiles.json'],
			profiles: server.profilesService!.profiles.map(profile => profile.name),
			associated: server.profilesService!.getProfileForWorkspace({ id: 'workspace', uri: workspace })?.id,
			state: await readState(),
		});
		const expected = {
			user: userFiles(original),
			catalog: original['profiles.json'],
			profiles: ['Default', 'Work'],
			associated: 'work',
			state: { application: [['theme', 'old']], profile: [['layout', 'old']], workspace: [['editors', 'old']] },
		};

		assert.strictEqual((await invoke(server, 'POST', '/initialize', {})).status, 200);
		await server.profilesService!.cleanUp();
		const adopted = await observe();
		await reopenServer();
		await invoke(server, 'GET', '/bootstrap');
		await server.profilesService!.cleanUp();

		assert.deepStrictEqual({ adopted, restarted: await observe() }, { adopted: expected, restarted: expected });
	});

	test('setup gives every profile folder a catalog entry', async () => {
		const now = Date.UTC(2026, 11, 25, 14, 3, 12, 531);
		const backup = '2026-12-25T14-03-12-531Z';
		const listed = { id: 'listed', name: 'Listed' };
		const recovered = (id: string) => ({ id, name: `Recovered profile (${id})` });
		const adopt = async (catalog: string | undefined) => {
			await server.close();
			server.dispose();
			const home = join(testHome, 'WebUser');
			await fs.rm(home, { recursive: true, force: true });
			for (const folder of ['listed', 'other', 'not a profile', 'agents', 'builtin']) {
				await fs.mkdir(join(home, 'User', 'profiles', folder), { recursive: true });
				await fs.writeFile(join(home, 'User', 'profiles', folder, 'settings.json'), folder);
			}
			await fs.mkdir(join(home, 'State', 'profiles', 'removed'), { recursive: true });
			if (catalog !== undefined) {
				await fs.writeFile(join(home, 'profiles.json'), catalog);
			}
			server = createServer({ now: () => now });
			const { status } = await invoke(server, 'POST', '/initialize', {});
			await server.profilesService!.cleanUp();
			const data = await readUserData(home);
			return {
				status,
				catalog: JSON.parse(data['profiles.json']),
				folders: userFiles(data),
				backups: await listBackups(home),
				backup: await readUserData(join(home, 'backups', backup)),
			};
		};
		const folders = (...names: string[]) => Object.fromEntries(names.map(name => [`User/profiles/${name}/settings.json`, name]));
		const result = {
			status: 200,
			folders: folders('builtin', 'listed', 'other'),
			backups: [backup],
			backup: folders('agents', 'not a profile'),
		};

		assert.deepStrictEqual({
			missing: await adopt(undefined),
			invalid: await adopt('{not json'),
			incomplete: await adopt(JSON.stringify({ profiles: [listed], associations: { workspaces: { 'file:///a': 'listed' } } })),
		}, {
			missing: { ...result, catalog: { profiles: [recovered('listed'), recovered('other')], associations: {} } },
			invalid: {
				...result,
				catalog: { profiles: [recovered('listed'), recovered('other')], associations: {} },
				backup: { ...result.backup, 'profiles.json': '{not json' },
			},
			incomplete: { ...result, catalog: { profiles: [listed, recovered('other')], associations: { workspaces: { 'file:///a': 'listed' } } } },
		});
	});

	test('setup keeps a linked catalog, or its link when the catalog has to change', async function () {
		if (isWindows) {
			this.skip(); // Creating links needs elevated rights.
		}
		const linked = join(testHome, 'linked.json');
		const catalog = JSON.stringify({ profiles: [{ id: 'listed', name: 'Listed' }], associations: {} });
		const adopt = async (folders: readonly string[], options: HucodeWebUserDataServerOptions = {}) => {
			await server.close();
			server.dispose();
			const home = join(testHome, 'WebUser');
			await fs.rm(home, { recursive: true, force: true });
			for (const folder of folders) {
				await fs.mkdir(join(home, 'User', 'profiles', folder), { recursive: true });
			}
			await fs.writeFile(linked, catalog);
			await fs.symlink(linked, join(home, 'profiles.json'));
			server = createServer(options);
			const { status } = await invoke(server, 'POST', '/initialize', {});
			const readLink = (path: string) => fs.readlink(path).catch(() => undefined);
			return {
				status,
				link: await readLink(join(home, 'profiles.json')),
				profiles: JSON.parse(await fs.readFile(join(home, 'profiles.json'), 'utf8')).profiles.map((profile: { id: string }) => profile.id),
				backups: await Promise.all((await listBackups(home)).map(backup => readLink(join(home, 'backups', backup, 'profiles.json')))),
				target: await fs.readFile(linked, 'utf8'),
			};
		};

		assert.deepStrictEqual({
			complete: await adopt(['listed']),
			incomplete: await adopt(['listed', 'other']),
			failedWrite: await adopt(['listed', 'other'], { beforeProfileCatalogWrite: async () => { throw new Error('write failed'); } }),
		}, {
			complete: { status: 200, link: linked, profiles: ['listed'], backups: [], target: catalog },
			incomplete: { status: 200, link: undefined, profiles: ['listed', 'other'], backups: [linked], target: catalog },
			failedWrite: { status: 500, link: linked, profiles: ['listed'], backups: [], target: catalog },
		});
	});

	test('setup that fails to replace a linked catalog keeps its profiles for the next attempt', async function () {
		if (isWindows) {
			this.skip(); // Creating links needs elevated rights.
		}
		const linked = join(testHome, 'linked.json');
		const catalog = { profiles: [{ id: 'listed', name: 'Listed' }], associations: { workspaces: { 'file:///a': 'listed' } } };
		const home = join(testHome, 'WebUser');
		for (const folder of ['listed', 'other']) {
			await fs.mkdir(join(home, 'User', 'profiles', folder), { recursive: true });
		}
		await fs.writeFile(linked, JSON.stringify(catalog));
		await fs.symlink(linked, join(home, 'profiles.json'));

		const restore = failCatalogReplacement();
		let failed: { status: number };
		let linkAfterFailure: string;
		try {
			failed = await invoke(server, 'POST', '/initialize', {});
			linkAfterFailure = await fs.readlink(join(home, 'profiles.json'));
		} finally {
			restore();
		}
		const retried = await invoke(server, 'POST', '/initialize', {});

		assert.deepStrictEqual({
			failed: failed.status,
			linkAfterFailure,
			retried: retried.status,
			catalog: JSON.parse(await fs.readFile(join(home, 'profiles.json'), 'utf8')),
			backups: await Promise.all((await listBackups(home)).map(backup => fs.readlink(join(home, 'backups', backup, 'profiles.json')))),
			target: await fs.readFile(linked, 'utf8'),
			entries: (await fs.readdir(home)).sort(),
		}, {
			failed: 500,
			linkAfterFailure: linked,
			retried: 200,
			catalog: { ...catalog, profiles: [...catalog.profiles, { id: 'other', name: 'Recovered profile (other)' }] },
			backups: [linked, linked],
			target: JSON.stringify(catalog),
			entries: ['State', 'User', 'backups', 'manifest.json', 'profiles.json'],
		});
	});

	test('setup does not write through a link beside the files that it replaces', async function () {
		if (isWindows) {
			this.skip(); // Creating links needs elevated rights.
		}
		const home = join(testHome, 'WebUser');
		const settings = join(home, 'User', 'settings.json');
		await fs.mkdir(join(home, 'User'), { recursive: true });
		await fs.writeFile(settings, 'mine');
		for (const name of ['profiles.json.tmp', 'manifest.json.tmp']) {
			await fs.symlink(settings, join(home, name));
		}

		const { status } = await invoke(server, 'POST', '/initialize', {});

		const isLink = async (name: string) => (await fs.lstat(join(home, name))).isSymbolicLink();
		assert.deepStrictEqual({
			status,
			settings: await fs.readFile(settings, 'utf8'),
			links: [await isLink('profiles.json'), await isLink('manifest.json')],
		}, { status: 200, settings: 'mine', links: [false, false] });
	});

	for (const [name, migration, settings] of [
		['an empty', emptyMigration(), undefined],
		['a populated', newMigration(), 'new'],
	] as const) {
		test(`replacing server data with ${name} migration moves it to one dated backup`, async () => {
			const now = Date.UTC(2026, 11, 25, 14, 3, 12, 531);
			await createUserData({ now: () => now });
			const original = await readUserData(server.webUserHome);
			// A folder with the same name must not be reused.
			await fs.mkdir(join(server.webUserHome, 'backups', '2026-12-25T14-03-12-531Z'), { recursive: true });

			const lease = await stage(migration);
			const committed = await invoke(server, 'POST', '/commit', lease);

			assert.deepStrictEqual({
				committed: { status: committed.status, profiles: profileIds(committed) },
				backups: await listBackups(server.webUserHome),
				backup: await readUserData(join(server.webUserHome, 'backups', '2026-12-25T14-03-12-531Z-2')),
				user: userFiles(await readUserData(server.webUserHome)),
				application: await server.storageChannel!.call(null as never, 'getItems', { profile: undefined, workspace: undefined }),
				entries: (await fs.readdir(server.webUserHome)).sort(),
			}, {
				committed: { status: 200, profiles: ['__default__profile__'] },
				backups: ['2026-12-25T14-03-12-531Z', '2026-12-25T14-03-12-531Z-2'],
				backup: original,
				user: settings ? { 'User/settings.json': settings } : {},
				application: settings ? [['theme', settings]] : [],
				entries: ['State', 'User', 'backups', 'manifest.json', 'profiles.json'],
			});
		});
	}

	test('a failed replacement puts the previous data back and can be repeated', async () => {
		let failAt: string | undefined;
		await createUserData({
			beforeReplacementStep: async step => {
				if (step === failAt) {
					throw Object.assign(new Error(`${step} failed`), { code: 'EBUSY' });
				}
			},
		});
		const original = await readUserData(server.webUserHome);
		const outcomes: Record<string, unknown> = {};
		for (failAt of REPLACEMENT_STEPS) {
			const lease = await stage(newMigration());
			const failed = await invoke(server, 'POST', '/commit', lease);
			outcomes[failAt] = {
				status: failed.status,
				error: failed.value.error,
				state: (await invoke(server, 'GET', '/bootstrap')).value.state,
				preserved: JSON.stringify(await readUserData(server.webUserHome)) === JSON.stringify(original),
				backups: await listBackups(server.webUserHome),
				entries: (await fs.readdir(server.webUserHome)).sort(),
			};
		}
		failAt = undefined;
		const repeated = await invoke(server, 'POST', '/commit', await stage(newMigration()));

		assert.deepStrictEqual({ outcomes, repeated: repeated.status }, {
			outcomes: Object.fromEntries(REPLACEMENT_STEPS.map(step => [step, {
				status: 500,
				error: `Unable to replace the server's user data (EBUSY). The server's data was not changed. The server log has the details.`,
				state: 'uninitialized',
				preserved: true,
				backups: [],
				entries: ['State', 'User', 'backups', 'profiles.json'],
			}])),
			repeated: 200,
		});
	});

	test('an unfinished replacement is settled before any other operation runs', async () => {
		const failures = new Set(['install State', 'restore User']);
		let queued: Promise<unknown[]> | undefined;
		const readApplication = () => server.storageChannel!.call(null as never, 'getItems', { profile: undefined, workspace: undefined })
			.then(items => items, error => (error as Error).message);
		await createUserData({
			beforeReplacementStep: async step => {
				if (failures.has(step)) {
					// Both queues are held here, so these wait for the commit.
					queued ??= Promise.all([readApplication(), invoke(server, 'GET', '/bootstrap')]);
					throw Object.assign(new Error(`${step} failed`), { code: 'EBUSY' });
				}
			},
		});
		const original = await readUserData(server.webUserHome);
		const message = `Unable to finish replacing the server's user data (EBUSY). Nothing was deleted. The server log has the details. Fix the problem on the server, then retry.`;

		const failed = await invoke(server, 'POST', '/commit', await stage(newMigration()));
		const [blockedState, blockedBootstrap] = await queued! as [unknown, { status: number; value: { error: string } }];
		failures.clear();
		const [application, bootstrap] = await Promise.all([readApplication(), invoke(server, 'GET', '/bootstrap')]);
		const backups = await listBackups(server.webUserHome);

		assert.deepStrictEqual({
			failed: { status: failed.status, error: failed.value.error },
			blockedState,
			blockedBootstrap: { status: blockedBootstrap.status, error: blockedBootstrap.value.error },
			application,
			state: bootstrap.value.state,
			backups: backups.length,
			backup: await readUserData(join(server.webUserHome, 'backups', backups[0])),
		}, {
			failed: { status: 500, error: message },
			blockedState: message,
			blockedBootstrap: { status: 500, error: message },
			application: [['theme', 'new']],
			state: 'ready',
			backups: 1,
			backup: original,
		});
	});

	test('recovers from a crash at every step of a replacement and its undo', async () => {
		// Copies of the directory just before each step, as a crash would leave it.
		const images = new Map<string, string>();
		const capture = async (step: string) => {
			if (step !== 'record') { // Before that, it is an ordinary live lease.
				const image = join(testHome, 'images', `${images.size}`);
				await fs.cp(join(testHome, 'WebUser'), join(image, 'WebUser'), { recursive: true });
				images.set(step, image);
			}
			if (step === 'publish') {
				throw new Error(`${step} failed`);
			}
		};
		await createUserData({ beforeReplacementStep: capture });
		const original = await readUserData(server.webUserHome);
		assert.strictEqual((await invoke(server, 'POST', '/commit', await stage(newMigration()))).status, 500);

		const recover = async (image: string, options: HucodeWebUserDataServerOptions) => {
			const home = `${image}-${options.beforeReplacementStep ? 'undone' : 'finished'}`;
			await fs.cp(image, home, { recursive: true });
			const recovered = createServer(options, 'server', home);
			const { value } = await invoke(recovered, 'GET', '/bootstrap');
			await recovered.close();
			const live = await readUserData(recovered.webUserHome);
			const backups = await listBackups(recovered.webUserHome);
			const isOriginal = (data: Record<string, string>) => JSON.stringify(data) === JSON.stringify(original);
			return {
				state: value.state,
				settings: live['User/settings.json'],
				application: await readDatabase(join(recovered.stateHome, 'application', 'state.vscdb')),
				catalog: JSON.parse(live['profiles.json']).profiles.map((profile: { id: string }) => profile.id),
				originalIsLive: isOriginal(live),
				originalInBackups: await Promise.all(backups.map(async backup => isOriginal(await readUserData(join(recovered.webUserHome, 'backups', backup))))),
				staged: (await fs.readdir(recovered.webUserHome)).includes('.staging'),
			};
		};
		const failToPublish = async (step: string) => {
			if (step === 'publish') {
				throw new Error('publish failed');
			}
		};
		const outcomes: Record<string, unknown> = {};
		for (const [step, image] of images) {
			outcomes[step] = {
				finished: await recover(image, {}),
				undone: await recover(image, { beforeReplacementStep: failToPublish }),
			};
		}
		// The undo removes the manifest first, so a crash can leave the stage behind.
		const orphaned = images.get('discard')!;
		await fs.rm(join(orphaned, 'WebUser', 'manifest.json'));
		const orphanServer = createServer({}, 'server', orphaned);
		const orphan = await invoke(orphanServer, 'GET', '/bootstrap');
		const claim = await invoke(orphanServer, 'POST', '/claim', {});
		await orphanServer.close();

		assert.deepStrictEqual({
			outcomes,
			orphan: {
				state: orphan.value.state,
				preserved: JSON.stringify(await readUserData(orphanServer.webUserHome)) === JSON.stringify(original),
				staged: await fs.readdir(join(orphanServer.webUserHome, '.staging')),
			},
		}, {
			outcomes: Object.fromEntries([
				...REPLACEMENT_STEPS.slice(1),
				...['User', 'State', 'profiles.json'].flatMap(entry => [`uninstall ${entry}`, `restore ${entry}`]),
				'discard',
			].map(step => [step, {
				finished: { state: 'ready', settings: 'new', application: [['theme', 'new']], catalog: [], originalIsLive: false, originalInBackups: [true], staged: false },
				undone: { state: 'uninitialized', settings: 'old', application: [['theme', 'old']], catalog: ['work'], originalIsLive: true, originalInBackups: [false], staged: false },
			}])),
			orphan: { state: 'uninitialized', preserved: true, staged: [claim.value.owner] },
		});
	});

	test('backs up data that appeared after a crash', async () => {
		const now = Date.UTC(2026, 11, 25, 14, 3, 12, 531);
		const appeared = '2026-12-25T14-03-12-531Z';
		const settle = async (name: string, backup: string | undefined, failAt?: string) => {
			// A crash before `User` was installed, then a new `User` at its path.
			const home = join(testHome, name, 'WebUser');
			const files = {
				'manifest.json': JSON.stringify({ version: 1, state: 'committing', generation: 1, createdAt: '', lease: { owner: 'owner', expiresAt: 0 }, backup }),
				'User/settings.json': 'late',
				'.staging/owner/User/settings.json': 'new',
				'.staging/owner/State/file': 'new',
				'.staging/owner/profiles.json': JSON.stringify({ profiles: [], associations: {} }),
				...backup ? { [`backups/${backup}/User/settings.json`]: 'old' } : {},
			};
			for (const [path, contents] of Object.entries(files)) {
				await fs.mkdir(join(home, path, '..'), { recursive: true });
				await fs.writeFile(join(home, path), contents);
			}
			logService.infos.length = 0;
			const recovered = createServer({
				now: () => now,
				beforeReplacementStep: async step => {
					if (step === failAt) {
						throw new Error(`${step} failed`);
					}
				},
			}, 'server', join(testHome, name));
			const { value } = await invoke(recovered, 'GET', '/bootstrap');
			await recovered.close();
			const backups: Record<string, string> = {};
			for (const folder of await listBackups(home)) {
				backups[folder] = (await readUserData(join(home, 'backups', folder)))['User/settings.json'];
			}
			return {
				state: value.state,
				settings: (await readUserData(home))['User/settings.json'],
				backups,
				logged: Object.keys(backups).filter(folder => logService.infos.some(info => info.includes(join(home, 'backups', folder)))),
			};
		};

		assert.deepStrictEqual({
			recorded: await settle('recorded', 'first'),
			recordedUndone: await settle('recorded-undone', 'first', 'publish'),
			unrecorded: await settle('unrecorded', undefined),
			unrecordedUndone: await settle('unrecorded-undone', undefined, 'publish'),
		}, {
			recorded: { state: 'ready', settings: 'new', backups: { [appeared]: 'late', first: 'old' }, logged: [appeared, 'first'] },
			recordedUndone: { state: 'uninitialized', settings: 'old', backups: { [appeared]: 'late', [`${appeared}-2`]: 'new' }, logged: [appeared, `${appeared}-2`] },
			unrecorded: { state: 'ready', settings: 'new', backups: { [appeared]: 'late' }, logged: [appeared] },
			unrecordedUndone: { state: 'uninitialized', settings: 'late', backups: { [`${appeared}-2`]: 'new' }, logged: [`${appeared}-2`] },
		});
	});

	test('undoing an interrupted replacement keeps files that were added to the new data', async () => {
		const outcomes: Record<string, unknown> = {};
		// The second failure, if any, interrupts the undo as well.
		for (const undoFailure of [undefined, 'uninstall User', 'restore User', 'keep', 'discard']) {
			let failing = new Set(['back up State', 'uninstall User']);
			const beforeReplacementStep = async (step: string) => {
				if (failing.has(step)) {
					throw new Error(`${step} failed`);
				}
			};
			await createUserData({ beforeReplacementStep });
			const original = await readUserData(server.webUserHome);
			await invoke(server, 'POST', '/commit', await stage(newMigration()));
			await fs.writeFile(join(server.userHome, 'added.json'), 'added');

			failing = new Set(['install State', ...undoFailure ? [undoFailure] : []]);
			await reopenServer({ beforeReplacementStep });
			await invoke(server, 'GET', '/bootstrap');
			failing = new Set(['back up User', 'install State']);
			await reopenServer({ beforeReplacementStep });
			const { value } = await invoke(server, 'GET', '/bootstrap');
			// Removes whatever is still staged.
			await invoke(server, 'POST', '/claim', {});

			outcomes[undoFailure ?? 'none'] = {
				state: value.state,
				preserved: JSON.stringify(await readUserData(server.webUserHome)) === JSON.stringify(original),
				backups: await Promise.all((await listBackups(server.webUserHome)).map(async backup =>
					userFiles(await readUserData(join(server.webUserHome, 'backups', backup))))),
			};
		}

		const kept = { state: 'uninitialized', preserved: true, backups: [{ 'User/added.json': 'added', 'User/settings.json': 'new' }] };
		assert.deepStrictEqual(outcomes, { none: kept, 'uninstall User': kept, 'restore User': kept, keep: kept, discard: kept });
	});

	test('rejects a replacement manifest with unsafe folder names', async () => {
		const manifestPath = join(server.webUserHome, 'manifest.json');
		await invoke(server, 'GET', '/bootstrap');
		const results: unknown[] = [];
		for (const [owner, backup] of [['..', 'backup'], ['owner', '../User']]) {
			const manifest = JSON.stringify({ version: 1, state: 'committing', generation: 1, createdAt: '', lease: { owner, expiresAt: 0 }, backup });
			await fs.writeFile(manifestPath, manifest);
			await reopenServer();
			const bootstrap = await invoke(server, 'GET', '/bootstrap');
			results.push({ status: bootstrap.status, unchanged: await fs.readFile(manifestPath, 'utf8') === manifest });
		}
		assert.deepStrictEqual(results, [{ status: 500, unchanged: true }, { status: 500, unchanged: true }]);
	});

	test('one setup decision wins when browsers compete', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const lease = await stage(newMigration());
		const duringClaim = await invoke(server, 'POST', '/initialize', {});
		await fs.writeFile(join(server.userHome, 'late.json'), 'late');
		const committed = await invoke(server, 'POST', '/commit', lease);
		const afterCommit = await invoke(server, 'POST', '/initialize', {});
		const [backup] = await listBackups(server.webUserHome);
		const backedUp = await readUserData(join(server.webUserHome, 'backups', backup));

		await createUserData();
		const adoptions = await Promise.all([invoke(server, 'POST', '/initialize', {}), invoke(server, 'POST', '/initialize', {})]);
		const claimAfterAdoption = await invoke(server, 'POST', '/claim', {});

		assert.deepStrictEqual({
			duringClaim: { status: duringClaim.status, profiles: duringClaim.value.profiles },
			committed: committed.status,
			afterCommit: { status: afterCommit.status, profiles: profileIds(afterCommit) },
			backedUp,
			adoptions: adoptions.map(adoption => ({ status: adoption.status, profiles: profileIds(adoption) })),
			claimAfterAdoption: claimAfterAdoption.status,
			settings: (await readUserData(server.webUserHome))['User/settings.json'],
		}, {
			duringClaim: { status: 409, profiles: undefined },
			committed: 200,
			afterCommit: { status: 409, profiles: ['__default__profile__'] },
			backedUp: { ...original, 'User/late.json': 'late' },
			adoptions: [{ status: 200, profiles: ['__default__profile__', 'work'] }, { status: 409, profiles: ['__default__profile__', 'work'] }],
			claimAfterAdoption: 409,
			settings: 'old',
		});
	});

	test('a state database that is open during a replacement moves with its values', async () => {
		const request = { profile: undefined, workspace: undefined };
		const events: unknown[] = [];
		disposables.add(server.storageChannel!.listen(null as never, 'onDidChangeStorage', request)(event => events.push(event)));
		await server.storageChannel!.call(null as never, 'updateItems', { ...request, insert: [['theme', 'old']] });

		assert.strictEqual((await invoke(server, 'POST', '/commit', await stage(emptyMigration()))).status, 200);
		await server.storageChannel!.call(null as never, 'updateItems', { ...request, insert: [['layout', 'new']] });
		await server.close();
		const [backup] = await listBackups(server.webUserHome);

		assert.deepStrictEqual({
			events,
			backup: await readDatabase(join(server.webUserHome, 'backups', backup, 'State', 'application', 'state.vscdb')),
			live: await readDatabase(join(server.stateHome, 'application', 'state.vscdb')),
		}, {
			events: [{ changed: [['theme', 'old']] }, { deleted: ['theme'] }, { changed: [['layout', 'new']] }],
			backup: [['theme', 'old']],
			live: [['layout', 'new']],
		});
	});

	test('a recovered replacement reports the closed state only when it installed the new state', async () => {
		const request = { profile: undefined, workspace: undefined };
		const failures = new Set<string>();
		const events: unknown[] = [];
		const recover = async (recoveryFailure?: string) => {
			events.length = 0;
			await createUserData({
				beforeReplacementStep: async step => {
					if (failures.has(step)) {
						throw new Error(`${step} failed`);
					}
				},
			});
			disposables.add(server.storageChannel!.listen(null as never, 'onDidChangeStorage', request)(event => events.push(event)));
			await server.storageChannel!.call(null as never, 'getItems', request);
			failures.add('install State').add('restore User');
			const failed = await invoke(server, 'POST', '/commit', await stage(emptyMigration()));
			const afterFailure = [...events];
			failures.clear();
			if (recoveryFailure) {
				failures.add(recoveryFailure);
			}
			const recovered = await invoke(server, 'GET', '/bootstrap');
			failures.clear();
			return { failed: failed.status, afterFailure, state: recovered.value.state, afterRecovery: [...events] };
		};

		const finished = await recover();
		const undone = await recover('install State');
		await invoke(server, 'POST', '/commit', await stage(emptyMigration()));

		assert.deepStrictEqual({ finished, undone, afterNextCommit: events }, {
			finished: { failed: 500, afterFailure: [], state: 'ready', afterRecovery: [{ deleted: ['theme'] }] },
			undone: { failed: 500, afterFailure: [], state: 'uninitialized', afterRecovery: [] },
			afterNextCommit: [{ deleted: ['theme'] }],
		});
	});

	test('a state database that cannot be closed stops a replacement before anything moves', async () => {
		await createUserData();
		await readState();
		const original = await readUserData(server.webUserHome);
		const lease = await stage(newMigration());
		const close = sinon.stub(SQLiteStorageDatabase.prototype, 'close').callsFake(async function (this: SQLiteStorageDatabase, ...args) {
			close.restore();
			await this.close(...args);
			throw Object.assign(new Error('close failed'), { code: 'SQLITE_BUSY' });
		});

		const failed = await invoke(server, 'POST', '/commit', lease);
		const bootstrap = await invoke(server, 'GET', '/bootstrap');
		const userData = await readUserData(server.webUserHome);
		const repeated = await invoke(server, 'POST', '/commit', await stage(newMigration()));

		assert.deepStrictEqual({
			failed: { status: failed.status, error: failed.value.error },
			state: bootstrap.value.state,
			userData,
			repeated: repeated.status,
		}, {
			failed: { status: 500, error: `Unable to replace the server's user data. The server's data was not changed. The server log has the details.` },
			state: 'uninitialized',
			userData: original,
			repeated: 200,
		});
	});

	test('an atomic rename that arrives during a replacement waits for its outcome', async () => {
		const disk = createDiskChannel();
		const source = join(testHome, 'source.json');
		await fs.writeFile(source, 'acknowledged');
		let renamed: Promise<unknown> | undefined;
		await createUserData({
			beforeReplacementStep: async step => {
				if (step === 'install State') {
					renamed = channel.call(CONNECTION, 'renameFileAtomic', [remoteUri(source), remoteUri(join(server.userHome, 'settings.json')), { overwrite: true }]);
					// Pending only when the rename did not wait for the replacement.
					await disk.lastCall;
					throw new Error('install failed');
				}
			},
		});
		const channel = server.createFileSystemChannel(disk, () => createURITransformer('test'));

		const failed = await invoke(server, 'POST', '/commit', await stage(newMigration()));
		await renamed;

		assert.deepStrictEqual(
			{ failed: failed.status, settings: (await readUserData(server.webUserHome))['User/settings.json'] },
			{ failed: 500, settings: 'acknowledged' },
		);
	});

	test('a handle from before a replacement cannot reach the new data', async () => {
		await createUserData();
		const disk = createDiskChannel();
		const channel = server.createFileSystemChannel(disk, () => createURITransformer('test'));
		const open = (name: string) => channel.call<number>(CONNECTION, 'open', [remoteUri(join(server.userHome, name)), { create: true }]);
		const use = (command: string, ...args: unknown[]) => channel.call(CONNECTION, command, args).then(() => 'accepted', error => (error as Error).message);
		const stale = await open('stale.txt');
		const [descriptor] = disk.descriptors;
		const committed = await invoke(server, 'POST', '/commit', await stage(emptyMigration()));
		// The operating system hands out the lowest free number, so this gets to the old one.
		const files: string[] = [];
		while (files.length <= descriptor && !disk.descriptors.includes(descriptor, 1)) {
			files.push(`${files.length}.txt`);
			await open(files.at(-1)!);
		}

		assert.deepStrictEqual({
			committed: committed.status,
			reused: disk.descriptors.includes(descriptor, 1),
			write: await use('write', stale, 0, VSBuffer.fromString('stale'), 0, 5),
			read: await use('read', stale, 0, 5),
			close: await use('close', stale),
			contents: (await Promise.all(files.map(file => fs.readFile(join(server.userHome, file), 'utf8')))).join(''),
		}, {
			committed: 200,
			reused: true,
			write: 'WebUser file handle is unavailable.',
			read: 'WebUser file handle is unavailable.',
			close: 'WebUser file handle is unavailable.',
			contents: '',
		});
	});

	test('a managed handle has a number of its own and hides the real one', async () => {
		const disk = createDiskChannel();
		const channel = server.createFileSystemChannel(disk, () => createURITransformer('test'));
		const managedPath = join(server.userHome, 'settings.json');
		const outsidePath = join(testHome, 'outside.json');
		await invoke(server, 'POST', '/initialize', {});
		const write = (handle: number, text: string) => channel.call(CONNECTION, 'write', [handle, 0, VSBuffer.fromString(text), 0, text.length])
			.then(() => 'accepted', error => (error as Error).message);
		const managed = await channel.call<number>(CONNECTION, 'open', [remoteUri(managedPath), { create: true }]);
		const outside = await channel.call<number>(CONNECTION, 'open', [remoteUri(outsidePath), { create: true }]);
		const [managedDescriptor, outsideDescriptor] = disk.descriptors;
		const writer = new BufferWriter();
		serialize(writer, managed);

		assert.deepStrictEqual({
			outsideIsUnchanged: outside === outsideDescriptor,
			managedIsUnchanged: managed === managedDescriptor,
			afterIpc: deserialize(new BufferReader(writer.buffer)),
			descriptor: await write(managedDescriptor, 'guess'),
			managed: await write(deserialize(new BufferReader(writer.buffer)), 'managed'),
			outside: await write(outside, 'outside'),
			closed: await Promise.all([managed, outside].map(handle => channel.call(CONNECTION, 'close', [handle]))),
			contents: [await fs.readFile(managedPath, 'utf8'), await fs.readFile(outsidePath, 'utf8')],
		}, {
			outsideIsUnchanged: true,
			managedIsUnchanged: false,
			afterIpc: managed,
			descriptor: 'WebUser file handle is unavailable.',
			managed: 'accepted',
			outside: 'accepted',
			closed: [undefined, undefined],
			contents: ['managed', 'outside'],
		});
	});

	test('a file handle that cannot be closed stops a replacement before anything moves', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const delegate = new RecordingFileSystemChannel<object>(95);
		delegate.handlers.set('close', () => { throw new Error('close failed'); });
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const settings = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.userHome, 'settings.json')).path });
		await channel.call({ remoteAuthority: 'test' }, 'open', [settings, {}]);

		const failed = await invoke(server, 'POST', '/commit', await stage(newMigration()));
		const bootstrap = await invoke(server, 'GET', '/bootstrap');
		const userData = await readUserData(server.webUserHome);
		const repeated = await invoke(server, 'POST', '/commit', await stage(newMigration()));

		assert.deepStrictEqual({
			failed: { status: failed.status, error: failed.value.error },
			state: bootstrap.value.state,
			userData,
			closed: delegate.closeHandles,
			repeated: repeated.status,
		}, {
			failed: { status: 500, error: `Unable to replace the server's user data. The server's data was not changed. The server log has the details.` },
			state: 'uninitialized',
			userData: original,
			closed: [95],
			repeated: 200,
		});
	});

	test('setup serves restored state although an earlier database is still open', async function () {
		if (isWindows) {
			this.skip(); // An open database cannot be deleted there.
		}
		const request = { profile: undefined, workspace: undefined };
		const restored = join(testHome, 'restored');
		await createUserData();
		await fs.cp(server.webUserHome, restored, { recursive: true });
		await invoke(server, 'POST', '/initialize', {});
		await server.storageChannel!.call(null as never, 'updateItems', { ...request, insert: [['theme', 'stale']] });

		await fs.rm(server.webUserHome, { recursive: true });
		await fs.cp(restored, server.webUserHome, { recursive: true });
		// SQLite refuses to write to a replaced file, which marks the open database as erroneous.
		await server.storageChannel!.call(null as never, 'updateItems', { ...request, insert: [['theme', 'lost']] });
		const initialized = await invoke(server, 'POST', '/initialize', {});

		assert.deepStrictEqual(
			{ status: initialized.status, state: await readState() },
			{ status: 200, state: { application: [['theme', 'old']], profile: [['layout', 'old']], workspace: [['editors', 'old']] } },
		);
	});

	test('a backup can be restored by moving its entries back', async () => {
		await createUserData();
		const original = await readUserData(server.webUserHome);
		const home = server.webUserHome;
		await invoke(server, 'POST', '/commit', await stage(newMigration()));
		await server.close();
		server.dispose();
		const [backup] = await listBackups(home);
		await fs.mkdir(join(testHome, 'aside'));
		for (const entry of ['User', 'State', 'profiles.json', 'manifest.json']) {
			await fs.rename(join(home, entry), join(testHome, 'aside', entry));
		}
		for (const entry of await fs.readdir(join(home, 'backups', backup))) {
			await fs.rename(join(home, 'backups', backup, entry), join(home, entry));
		}
		server = createServer();

		const before = await invoke(server, 'GET', '/bootstrap');
		const initialized = await invoke(server, 'POST', '/initialize', {});
		await server.profilesService!.cleanUp();

		assert.deepStrictEqual({
			hasExistingData: before.value.hasExistingData,
			profiles: profileIds(initialized),
			userData: await readUserData(home),
		}, {
			hasExistingData: true,
			profiles: ['__default__profile__', 'work'],
			userData: original,
		});
	});

	test('resets shared server data without returning to uninitialized state', async () => {
		const initialized = await invoke(server, 'POST', '/initialize', {});
		const initialGeneration = initialized.value.generation as number;
		await fs.writeFile(join(testHome, 'WebUser', 'User', 'settings.json'), '{}');
		await server.storageChannel!.call(null as never, 'updateItems', {
			profile: undefined,
			workspace: undefined,
			insert: [['layout', 'wide']],
		});
		await server.profilesService!.createNamedProfile('Work');

		const reset = await invoke(server, 'POST', '/reset', {});

		assert.strictEqual(reset.status, 200);
		assert.strictEqual(reset.value.reset, true);
		assert.strictEqual(reset.value.generation, initialGeneration + 1);
		await assert.rejects(fs.stat(join(testHome, 'WebUser', 'User', 'settings.json')), error => (error as NodeJS.ErrnoException).code === 'ENOENT');
		assert.deepStrictEqual(await server.storageChannel!.call(null as never, 'getItems', { profile: undefined, workspace: undefined }), []);
		assert.strictEqual(server.profilesService!.profiles.length, 1);
		const ready = await invoke(server, 'GET', '/bootstrap');
		assert.strictEqual(ready.value.state, 'ready');
	});

	test('serializes profile mutation with reset and holds operation leases while blocked', async () => {
		let activeLeases = 0;
		let acquiredLeases = 0;
		const acquireOperationLease = (): IDisposable => {
			activeLeases++;
			acquiredLeases++;
			return toDisposable(() => activeLeases--);
		};
		await reopenServer({ acquireOperationLease });
		await invoke(server, 'POST', '/initialize', {});
		const channel = server.createProfilesChannel(() => DefaultURITransformer);
		const createStarted = new DeferredPromise<void>();
		const allowCreate = new DeferredPromise<void>();
		disposables.add(server.profilesService!.onWillCreateProfile(event => {
			createStarted.complete();
			event.join(allowCreate.p);
		}));

		const create = channel.call(null, 'createProfile', ['race-profile', 'Race']);
		await createStarted.p;
		assert.strictEqual(activeLeases, 1);
		const reset = invoke(server, 'POST', '/reset', {});
		await new Promise(resolve => setImmediate(resolve));
		assert.strictEqual(activeLeases, 2, 'waiting reset must retain its operation lease');

		allowCreate.complete();
		await create;
		assert.strictEqual((await reset).status, 200);
		assert.strictEqual(activeLeases, 0);
		assert.deepStrictEqual(server.profilesService!.profiles.map(profile => profile.id), ['__default__profile__']);
		await assert.rejects(
			fs.stat(join(testHome, 'WebUser', 'User', 'profiles', 'race-profile')),
			error => (error as NodeJS.ErrnoException).code === 'ENOENT',
		);

		const beforeStorage = acquiredLeases;
		await server.storageChannel!.call(null as never, 'getItems', { profile: undefined, workspace: undefined });
		assert.strictEqual(acquiredLeases, beforeStorage + 1, 'state storage must acquire an operation lease');
		assert.strictEqual(activeLeases, 0);
	});

	test('holds an HTTP response lease until response settlement', async () => {
		let activeResponses = 0;
		await reopenServer({
			acquireResponseLease: () => {
				activeResponses++;
				return toDisposable(() => activeResponses--);
			},
		});
		const responseEvents = new EventEmitter();

		const bootstrap = await invoke(server, 'GET', '/bootstrap', undefined, 'application/json', responseEvents);

		assert.strictEqual(bootstrap.status, 200);
		assert.strictEqual(activeResponses, 1);
		responseEvents.emit('finish');
		assert.strictEqual(activeResponses, 0);
	});

	test('refreshes a lease after a long upload so queued renewal and commit succeed', async () => {
		let now = 0;
		const uploadStaged = new DeferredPromise<void>();
		const releaseUpload = new DeferredPromise<void>();
		await reopenServer({
			now: () => now,
			leaseMs: 10,
			beforeUploadLeaseRefresh: async () => {
				uploadStaged.complete();
				await releaseUpload.p;
			},
		});
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };
		const upload = invoke(server, 'POST', '/upload', {
			...lease,
			migration: { files: [], profiles: [], associations: {}, state: [] },
		});
		await uploadStaged.p;
		const renewal = invoke(server, 'POST', '/renew', lease);
		now = 11;
		releaseUpload.complete();

		assert.strictEqual((await upload).status, 200);
		const renewed = await renewal;
		assert.strictEqual(renewed.status, 200);
		assert.strictEqual(renewed.value.expiresAt, 21);
		assert.strictEqual((await invoke(server, 'POST', '/commit', lease)).status, 200);
	});

	test('runs a lease operation issued during a paused commit only after the commit', async () => {
		const commitPaused = new DeferredPromise<void>();
		const releaseCommit = new DeferredPromise<void>();
		const leaseWaiters: (() => void)[] = [];
		await reopenServer({
			acquireOperationLease: () => {
				leaseWaiters.shift()?.();
				return toDisposable(() => undefined);
			},
			beforeCommit: async () => {
				commitPaused.complete();
				await releaseCommit.p;
			},
		});
		const lease = (await invoke(server, 'POST', '/claim', {})).value as { owner: string; generation: number };
		assert.strictEqual((await invoke(server, 'POST', '/upload', {
			...lease,
			migration: { files: [], profiles: [], associations: {}, state: [] },
		})).status, 200);

		const commit = invoke(server, 'POST', '/commit', lease);
		await commitPaused.p;
		const renewalAdmitted = new DeferredPromise<void>();
		leaseWaiters.push(() => renewalAdmitted.complete());
		const renewal = invoke(server, 'POST', '/renew', lease);
		await renewalAdmitted.p;
		releaseCommit.complete();

		// A renewal that ran during the pause would still see the staging lease
		// and succeed; after the commit, the manifest no longer holds that lease.
		const committed = await commit;
		const renewed = await renewal;
		assert.deepStrictEqual({
			commit: { status: committed.status, committed: committed.value.committed },
			renewal: { status: renewed.status, error: renewed.value.error },
		}, {
			commit: { status: 200, committed: true },
			renewal: { status: 400, error: 'Migration lease or generation does not match.' },
		});
	});

	test('operations wait for WebUser initialization and surface its failure', async () => {
		await server.close();
		server.dispose();
		const webUserHome = join(testHome, 'WebUser');
		await fs.rm(webUserHome, { recursive: true, force: true });
		const initializationStarted = new DeferredPromise<void>();
		const releaseInitialization = new DeferredPromise<void>();
		const failure = new Error('initialization failed');
		let initializations = 0;
		server = createServer({
			beforeInitialize: async () => {
				if (++initializations === 1) {
					initializationStarted.complete();
					await releaseInitialization.p;
					throw failure;
				}
			},
		});
		await initializationStarted.p;

		const bootstrap = invoke(server, 'GET', '/bootstrap');
		const storage = server.storageChannel!.call(null as never, 'getItems', { profile: undefined, workspace: undefined })
			.then(() => undefined, error => error);
		releaseInitialization.complete();

		assert.strictEqual((await bootstrap).status, 500);
		assert.strictEqual(await storage, failure);
		assert.ok(logService.errors.some(args => args.includes(failure)), 'the initialization failure must be logged');
		const retried = await invoke(server, 'GET', '/bootstrap');
		assert.deepStrictEqual({
			status: retried.status,
			state: retried.value.state,
			initializations,
			isDirectory: (await fs.stat(webUserHome)).isDirectory(),
		}, {
			status: 200,
			state: 'uninitialized',
			initializations: 2,
			isDirectory: true,
		});
	});

	test('serves profile hooks from the catalog loaded before first use', async () => {
		await invoke(server, 'POST', '/initialize', {});
		await server.createProfilesChannel(() => DefaultURITransformer).call(null, 'createProfile', ['work', 'Work']);
		await reopenServer();
		assert.strictEqual((await invoke(server, 'GET', '/bootstrap')).value.state, 'ready');

		await fs.writeFile(join(testHome, 'WebUser', 'profiles.json'), '{not json');
		server.profilesService!.init();

		assert.deepStrictEqual(server.profilesService!.profiles.map(profile => profile.id), ['__default__profile__', 'work']);
		await server.storageChannel!.call(null as never, 'updateItems', {
			profile: { id: 'work' },
			workspace: undefined,
			insert: [['theme', 'dark']],
		});
	});

	test('resolves a profile change only after its catalog write is durable', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = server.createProfilesChannel(() => DefaultURITransformer);
		const catalogPath = join(testHome, 'WebUser', 'profiles.json');
		let catalogAtResolution: { profiles: { id: string }[] } | undefined;

		// Read synchronously when the call resolves, before any further I/O runs.
		await channel.call(null, 'createProfile', ['work', 'Work']).then(() => {
			catalogAtResolution = JSON.parse(readFileSync(catalogPath, 'utf8'));
		});

		assert.deepStrictEqual(catalogAtResolution?.profiles.map(profile => profile.id), ['work']);
	});

	test('rejects and reverts a profile change whose catalog write fails', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const channel = server.createProfilesChannel(() => DefaultURITransformer);
		const catalogPath = join(testHome, 'WebUser', 'profiles.json');
		const events: DidChangeProfilesEvent[] = [];
		const listener = channel.listen<DidChangeProfilesEvent>(null, 'onDidChangeProfiles')(event => events.push(event));
		const restore = failCatalogReplacement();

		try {
			await assert.rejects(
				channel.call(null, 'createProfile', ['work', 'Work']),
				error => (error as NodeJS.ErrnoException).code === 'EBUSY',
			);
		} finally {
			listener.dispose();
			restore();
		}

		const ids = (profiles: readonly { id: string }[] | undefined) => profiles?.map(profile => profile.id);
		assert.deepStrictEqual({
			published: events.map(event => ({ added: ids(event.added), removed: ids(event.removed) })),
			subscriberProfiles: ids(events.at(-1)?.all),
			cachedProfiles: ids(server.profilesService!.profiles),
			knownProfile: server.profilesService!.isKnownProfile('work'),
			diskProfiles: ids(JSON.parse(await fs.readFile(catalogPath, 'utf8')).profiles),
		}, {
			published: [{ added: ['work'], removed: [] }, { added: [], removed: ['work'] }],
			subscriberProfiles: ['__default__profile__'],
			cachedProfiles: ['__default__profile__'],
			knownProfile: false,
			diskProfiles: [],
		});
	});

	test('accepts a profile change whose catalog write also persists an earlier change that failed to write', async () => {
		let failNextWrite = false;
		let catalogWrites = 0;
		await reopenServer({
			beforeProfileCatalogWrite: async () => {
				catalogWrites++;
				if (failNextWrite) {
					failNextWrite = false;
					throw new Error('transient catalog write failure');
				}
			},
		});
		await invoke(server, 'POST', '/initialize', {});
		const channel = server.createProfilesChannel(() => DefaultURITransformer);
		const events: DidChangeProfilesEvent[] = [];
		const listener = channel.listen<DidChangeProfilesEvent>(null, 'onDidChangeProfiles')(event => events.push(event));
		const writesBefore = catalogWrites;
		// A direct service call does not wait for its write. That write fails,
		// but the write of the next change persists the complete catalog.
		failNextWrite = true;
		await server.profilesService!.createProfile('earlier', 'Earlier');

		const outcome = await channel.call(null, 'createProfile', ['work', 'Work'])
			.then(() => 'resolved', error => (error as Error).message);
		listener.dispose();

		const ids = (profiles: readonly { id: string }[] | undefined) => profiles?.map(profile => profile.id);
		assert.deepStrictEqual({
			outcome,
			catalogWrites: catalogWrites - writesBefore,
			published: events.map(event => ({ added: ids(event.added), removed: ids(event.removed) })),
			cachedProfiles: ids(server.profilesService!.profiles),
			diskProfiles: ids(JSON.parse(await fs.readFile(join(testHome, 'WebUser', 'profiles.json'), 'utf8')).profiles),
		}, {
			outcome: 'resolved',
			catalogWrites: 2,
			published: [{ added: ['earlier'], removed: [] }, { added: ['work'], removed: [] }],
			cachedProfiles: ['__default__profile__', 'earlier', 'work'],
			diskProfiles: ['earlier', 'work'],
		});
	});

	test('close waits for a pending catalog write and reports its failure', async () => {
		await invoke(server, 'POST', '/initialize', {});
		const restore = failCatalogReplacement();
		try {
			// A direct service call is not flushed by a channel call, so its write
			// is still pending when close starts.
			await server.profilesService!.createNamedProfile('Work');

			await assert.rejects(
				server.close(),
				error => error instanceof AggregateError &&
					error.errors.some(cause => (cause as NodeJS.ErrnoException).code === 'EBUSY'),
			);
		} finally {
			restore();
		}
		assert.deepStrictEqual(server.profilesService!.profiles.map(profile => profile.id), ['__default__profile__']);
		server.dispose();
		server = createServer();
	});

	test('logs unexpected failures without exposing host paths', async () => {
		const failure = new Error(`ENOENT: unable to open ${join(testHome, 'private', 'state.vscdb')}`);
		await reopenServer({ beforeUploadLeaseRefresh: async () => { throw failure; } });
		const claim = await invoke(server, 'POST', '/claim', {});
		const lease = claim.value as { owner: string; generation: number };

		const upload = await invoke(server, 'POST', '/upload', {
			...lease,
			migration: { files: [], profiles: [], associations: {}, state: [] },
		});

		assert.strictEqual(upload.status, 500);
		assert.strictEqual(upload.value.error, 'Unable to complete the serve-web user-data request. The server log has the details.');
		assert.ok(!JSON.stringify(upload.value).includes(testHome));
		assert.ok(logService.errors.some(args => args.includes(failure)), 'the original failure must be logged server-side');
	});

	test('allows user-data methods only in server storage mode', () => {
		assert.strictEqual(isHucodeWebUserDataNonGetRequestAllowed('server', `${HUCODE_WEB_USER_DATA_API_PATH}/reset`), true);
		assert.strictEqual(isHucodeWebUserDataNonGetRequestAllowed('browser', `${HUCODE_WEB_USER_DATA_API_PATH}/reset`), false);
		assert.strictEqual(isHucodeWebUserDataNonGetRequestAllowed(undefined, `${HUCODE_WEB_USER_DATA_API_PATH}/reset`), false);
		assert.strictEqual(isHucodeWebUserDataNonGetRequestAllowed('server', '/unrelated'), false);
	});

	test('recovers an idle staging lease after expiry', async () => {
		let now = 0;
		await reopenServer({ now: () => now, leaseMs: 10 });
		assert.strictEqual((await invoke(server, 'POST', '/claim', {})).status, 200);

		now = 11;
		const bootstrap = await invoke(server, 'GET', '/bootstrap');

		assert.strictEqual(bootstrap.status, 200);
		assert.strictEqual(bootstrap.value.state, 'uninitialized');
	});

	test('close prevents late operation admission', async () => {
		const closing = server.close();

		const rejected = await invoke(server, 'GET', '/bootstrap');

		assert.strictEqual(rejected.status, 503);
		assert.match(String(rejected.value.error), /server is shutting down/);
		await closing;
	});

	test('server disposal drains admitted remote WebUser writes and rejects late ones', async () => {
		let acquiredLeases = 0;
		let activeLeases = 0;
		await reopenServer({
			acquireOperationLease: () => {
				acquiredLeases++;
				activeLeases++;
				return toDisposable(() => activeLeases--);
			},
		});
		const writeStarted = new DeferredPromise<void>();
		const releaseWrite = new DeferredPromise<void>();
		let blockWrite = true;
		let delegatedCalls = 0;
		const delegate: IServerChannel<null> = {
			async call<T>(_context: null, command: string): Promise<T> {
				delegatedCalls++;
				if (command === 'open') {
					return 7 as T;
				}
				if (command === 'writeFile' && blockWrite) {
					blockWrite = false;
					writeStarted.complete();
					await releaseWrite.p;
				}
				return undefined as T;
			},
			listen: () => Event.None,
		};
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const remote = (path: string) => URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(path).path });
		const managed = remote(join(server.webUserHome, 'User', 'settings.json')).with({ query: 'cache=1' });
		const outside = remote(join(testHome, 'outside.json'));

		await channel.call(null, 'copy', [outside, managed, {}]);
		await channel.call(null, 'rename', [managed, outside, {}]);
		const handle = await channel.call<number>(null, 'open', [managed, {}]);
		await channel.call(null, 'write', [handle, 0, VSBuffer.fromString('{}'), 0, 2]);
		await channel.call(null, 'close', [handle]);
		assert.strictEqual(acquiredLeases, 5, 'resource endpoints and open handles must recognize WebUser paths');
		assert.strictEqual(activeLeases, 0);

		const write = channel.call(null, 'writeFile', [managed, VSBuffer.fromString('{}'), {}]);
		await writeStarted.p;
		assert.strictEqual(activeLeases, 1);

		const setupDisposed = new DeferredPromise<void>();
		const setupServices = new DisposableStore();
		setupServices.add(toDisposable(() => setupDisposed.complete()));
		const serverServices = server.createServerServicesDisposal(setupServices);
		serverServices.dispose();
		assert.strictEqual(setupDisposed.isSettled, false, 'setup services must remain available while an admitted write is blocked');
		await assert.rejects(channel.call(null, 'writeFile', [managed, VSBuffer.fromString('{}'), {}]), /server is shutting down/);
		await channel.call(null, 'writeFile', [outside, VSBuffer.fromString('{}'), {}]);
		assert.strictEqual(delegatedCalls, 7, 'late non-WebUser operations remain outside Hucode admission');

		releaseWrite.complete();
		await write;
		await setupDisposed.p;
		assert.strictEqual(activeLeases, 0);
	});

	test('disconnect closes only the managed handles owned by that connection', async () => {
		const delegate = new RecordingFileSystemChannel<object>(41);
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const remote = (path: string) => URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(path).path });
		const firstContext = { remoteAuthority: 'test', clientId: 'renderer' };
		const secondContext = { remoteAuthority: 'test', clientId: 'renderer' };
		const firstHandle = await channel.call<number>(firstContext, 'open', [remote(join(server.webUserHome, 'User', 'settings.json')), {}]);
		const secondHandle = await channel.call<number>(secondContext, 'open', [remote(join(server.webUserHome, 'User', 'keybindings.json')), {}]);

		for (const command of ['read', 'write', 'close']) {
			await assert.rejects(
				channel.call(secondContext, command, [firstHandle, 0, 1]),
				error => toFileSystemProviderErrorCode(error as Error) === FileSystemProviderErrorCode.Unknown,
			);
		}
		await channel.releaseConnection(firstContext);

		assert.deepStrictEqual(
			delegate.calls.filter(call => call.command === 'close').map(call => ({ context: call.context, handle: (call.arg as [number])[0] })),
			[{ context: firstContext, handle: 41 }],
		);
		await channel.call(secondContext, 'read', [secondHandle, 0, 1]);
	});

	test('disconnect queues behind a delayed open before taking its handle snapshot', async () => {
		const openStarted = new DeferredPromise<void>();
		const releaseOpen = new DeferredPromise<void>();
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(51);
		delegate.handlers.set('open', async () => {
			openStarted.complete();
			await releaseOpen.p;
			return 51;
		});
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const managed = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', 'settings.json')).path });

		const opening = channel.call<number>(context, 'open', [managed, {}]);
		await openStarted.p;
		const cleanup = channel.releaseConnection(context);
		releaseOpen.complete();

		await opening;
		await cleanup;
		assert.deepStrictEqual(delegate.closeHandles, [51]);
	});

	test('queued reads and writes recheck a handle claimed by close', async () => {
		const blockerStarted = new DeferredPromise<void>();
		const releaseBlocker = new DeferredPromise<void>();
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(61);
		delegate.handlers.set('writeFile', async () => {
			blockerStarted.complete();
			await releaseBlocker.p;
		});
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const managed = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', 'settings.json')).path });
		const handle = await channel.call<number>(context, 'open', [managed, {}]);
		const blocker = channel.call(context, 'writeFile', [managed, VSBuffer.fromString('{}'), {}]);
		await blockerStarted.p;
		const close = channel.call(context, 'close', [handle]);
		const read = channel.call(context, 'read', [handle, 0, 1]);
		const write = channel.call(context, 'write', [handle, 0, VSBuffer.fromString('x'), 0, 1]);
		const cleanup = channel.releaseConnection(context);

		releaseBlocker.complete();
		await blocker;
		await close;
		await assert.rejects(read, error => toFileSystemProviderErrorCode(error as Error) === FileSystemProviderErrorCode.Unknown);
		await assert.rejects(write, error => toFileSystemProviderErrorCode(error as Error) === FileSystemProviderErrorCode.Unknown);
		await cleanup;
		assert.deepStrictEqual(delegate.calls.filter(call => call.command === 'read' || call.command === 'write'), []);
		assert.deepStrictEqual(delegate.closeHandles, [61]);
	});

	test('disconnect cleanup and a captured explicit close share one failed provider close', async () => {
		const blockerStarted = new DeferredPromise<void>();
		const releaseBlocker = new DeferredPromise<void>();
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const closeFailure = new Error('shared close failed');
		const delegate = new RecordingFileSystemChannel<object>(66);
		delegate.handlers.set('writeFile', async () => {
			blockerStarted.complete();
			await releaseBlocker.p;
		});
		delegate.handlers.set('close', () => { throw closeFailure; });
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const managed = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', 'settings.json')).path });
		const handle = await channel.call<number>(context, 'open', [managed, {}]);
		const blocker = channel.call(context, 'writeFile', [managed, VSBuffer.fromString('{}'), {}]);
		await blockerStarted.p;
		const cleanupResult = channel.releaseConnection(context).then(() => undefined, error => error as AggregateError);
		const explicitCloseResult = channel.call(context, 'close', [handle]).then(() => undefined, error => error as Error);

		releaseBlocker.complete();
		await blocker;
		const cleanupError = await cleanupResult;
		const explicitCloseError = await explicitCloseResult;

		assert.ok(cleanupError instanceof AggregateError);
		assert.strictEqual((cleanupError.errors[0] as AggregateError).errors[0], closeFailure);
		assert.strictEqual(explicitCloseError, closeFailure);
		assert.deepStrictEqual(delegate.closeHandles, [66]);
	});

	test('disconnect attempts every owned close once when one fails', async () => {
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(71);
		delegate.handlers.set('close', (_context, arg) => {
			if ((arg as [number])[0] === 71) {
				throw new Error('close failed');
			}
		});
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const remote = (name: string) => URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', name)).path });
		await channel.call(context, 'open', [remote('settings.json'), {}]);
		await channel.call(context, 'open', [remote('keybindings.json'), {}]);

		await assert.rejects(channel.releaseConnection(context), error => error instanceof AggregateError && error.errors.length === 1);
		await channel.releaseConnection(context);

		assert.deepStrictEqual(delegate.closeHandles, [71, 72]);
	});

	test('server close drains a delayed open and closes its handle without a disconnect event', async () => {
		const openStarted = new DeferredPromise<void>();
		const releaseOpen = new DeferredPromise<void>();
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(81);
		delegate.handlers.set('open', async () => {
			openStarted.complete();
			await releaseOpen.p;
			return 81;
		});
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const managed = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', 'settings.json')).path });
		const opening = channel.call<number>(context, 'open', [managed, {}]);
		await openStarted.p;
		const closing = server.close();
		releaseOpen.complete();

		await opening;
		await closing;
		await channel.releaseConnection(context);
		assert.deepStrictEqual(delegate.closeHandles, [81]);
	});

	test('server disposal attempts every tracked close and logs aggregate failures before teardown', async () => {
		const secondCloseStarted = new DeferredPromise<void>();
		const releaseSecondClose = new DeferredPromise<void>();
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(86);
		delegate.handlers.set('close', async (_context, arg) => {
			if ((arg as [number])[0] === 86) {
				throw new Error('first close failed');
			}
			secondCloseStarted.complete();
			await releaseSecondClose.p;
		});
		const channel = server.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const remote = (name: string) => URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(server.webUserHome, 'User', name)).path });
		await channel.call(context, 'open', [remote('settings.json'), {}]);
		await channel.call(context, 'open', [remote('keybindings.json'), {}]);
		const setupDisposed = new DeferredPromise<void>();
		const setupServices = new DisposableStore();
		setupServices.add(toDisposable(() => setupDisposed.complete()));

		server.createServerServicesDisposal(setupServices).dispose();
		await secondCloseStarted.p;
		assert.strictEqual(setupDisposed.isSettled, false, 'provider-backed services must remain available for every close attempt');
		releaseSecondClose.complete();
		await setupDisposed.p;
		const closeHandles = delegate.closeHandles;
		const loggedFailure = logService.errors.find(args => args[0] === 'Unable to drain serve-web user data before server disposal.');
		server.dispose();
		server = createServer();

		assert.deepStrictEqual(closeHandles, [86, 87]);
		assert.ok(loggedFailure?.[1] instanceof AggregateError);
	});

	test('browser-backed mode leaves remote filesystem handles untracked', async () => {
		const browserServer = createServer({}, 'browser');
		const context = { remoteAuthority: 'test', clientId: 'renderer' };
		const delegate = new RecordingFileSystemChannel<object>(91);
		const channel = browserServer.createFileSystemChannel(delegate, () => createURITransformer('test'));
		const resource = URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(join(browserServer.webUserHome, 'User', 'settings.json')).path });
		const handle = await channel.call<number>(context, 'open', [resource, {}]);

		await channel.releaseConnection(context);
		assert.deepStrictEqual(delegate.closeHandles, []);
		await channel.call(context, 'close', [handle]);
		assert.deepStrictEqual(delegate.closeHandles, [91]);
		await browserServer.close();
	});

	test('disposal initiates close admission before synchronous teardown', async () => {
		server.dispose();

		const rejected = await invoke(server, 'GET', '/bootstrap');

		assert.strictEqual(rejected.status, 503);
		assert.match(String(rejected.value.error), /server is shutting down/);
		await server.close();
	});
});

class RecordingLogService extends NullLogService {
	readonly errors: unknown[][] = [];
	readonly infos: string[] = [];

	override error(message: string | Error, ...args: unknown[]): void {
		this.errors.push([message, ...args]);
	}

	override info(message: string): void {
		this.infos.push(message);
	}
}

/** Records the file descriptors that the real provider hands out. */
class RecordingDiskChannel implements IServerChannel<RemoteAgentConnectionContext> {
	readonly descriptors: number[] = [];
	lastCall: Promise<unknown> | undefined;

	constructor(private readonly channel: RemoteAgentFileSystemProviderChannel) { }

	async call<T>(context: RemoteAgentConnectionContext, command: string, arg?: unknown): Promise<T> {
		const result = this.channel.call<T>(context, command, arg as unknown[]);
		this.lastCall = result;
		if (command === 'open') {
			this.descriptors.push(await result as number);
		}
		return result;
	}

	listen<T>(context: RemoteAgentConnectionContext, event: string, arg?: unknown): Event<T> {
		return this.channel.listen<T>(context, event, arg as unknown[]);
	}
}

class RecordingFileSystemChannel<TContext> implements IServerChannel<TContext> {
	readonly calls: { context: TContext; command: string; arg: unknown }[] = [];
	readonly handlers = new Map<string, (context: TContext, arg: unknown) => unknown | Promise<unknown>>();
	private nextHandle: number;

	constructor(firstHandle: number) {
		this.nextHandle = firstHandle;
	}

	get closeHandles(): number[] {
		return this.calls.filter(call => call.command === 'close').map(call => (call.arg as [number])[0]);
	}

	async call<T>(context: TContext, command: string, arg?: unknown): Promise<T> {
		this.calls.push({ context, command, arg });
		const handler = this.handlers.get(command);
		if (handler) {
			return await handler(context, arg) as T;
		}
		if (command === 'open') {
			return this.nextHandle++ as T;
		}
		return undefined as T;
	}

	listen<T>(): Event<T> {
		return Event.None;
	}
}

/** Returns the URI that a client connected to the authority `test` uses for a path on the server. */
function remoteUri(path: string): URI {
	return URI.from({ scheme: Schemas.vscodeRemote, authority: 'test', path: URI.file(path).path });
}

function emptyMigration(): HucodeWebUserDataMigration {
	return { files: [], profiles: [], associations: {}, state: [] };
}

function newMigration(): HucodeWebUserDataMigration {
	return {
		...emptyMigration(),
		files: [{ path: '/User/settings.json', contents: Buffer.from('new').toString('base64') }],
		state: [{ id: 'global', items: [['theme', 'new']] }],
	};
}

/** Reads every file of `User`, `State` and `profiles.json` below a folder. Databases are represented by a hash. */
async function readUserData(root: string): Promise<Record<string, string>> {
	const result: Record<string, string> = {};
	const read = async (relativePath: string): Promise<void> => {
		const path = join(root, relativePath);
		const stat = await fs.stat(path).catch(() => undefined);
		if (stat?.isDirectory()) {
			for (const child of (await fs.readdir(path)).sort()) {
				await read(`${relativePath}/${child}`);
			}
		} else if (stat) {
			const contents = await fs.readFile(path);
			result[relativePath] = relativePath.startsWith('State/') ? createHash('sha256').update(contents).digest('hex') : contents.toString();
		}
	};
	for (const entry of ['User', 'State', 'profiles.json']) {
		await read(entry);
	}
	return result;
}

function userFiles(data: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(data).filter(([path]) => path.startsWith('User/')));
}

async function listBackups(webUserHome: string): Promise<string[]> {
	return (await fs.readdir(join(webUserHome, 'backups')).catch(() => [])).sort();
}

async function readDatabase(path: string): Promise<[string, string][]> {
	const database = new SQLiteStorageDatabase(path);
	try {
		return [...await database.getItems()];
	} finally {
		await database.close();
	}
}

function profileIds(response: { value: Record<string, unknown> }): string[] | undefined {
	return (response.value.profiles as { id: string }[] | undefined)?.map(profile => profile.id);
}

async function invoke(
	server: HucodeWebUserDataServer,
	method: 'GET' | 'POST',
	operation: string,
	body?: unknown,
	contentType = 'application/json',
	responseEvents?: EventEmitter,
): Promise<{ status: number; value: Record<string, unknown> }> {
	const request = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as http.IncomingMessage;
	request.method = method;
	request.headers = method === 'POST' ? { 'content-type': contentType } : {};
	let status = 0;
	let responseBody = '';
	const response = Object.assign(responseEvents ?? {}, {
		writeHead(value: number) { status = value; },
		end(value?: string) { responseBody = value ?? ''; },
	}) as unknown as http.ServerResponse;

	assert.strictEqual(await server.handle(request, response, `${HUCODE_WEB_USER_DATA_API_PATH}${operation}`), true);
	return { status, value: JSON.parse(responseBody) };
}
