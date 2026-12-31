/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { BroadcastDataChannel } from '../../../../base/browser/broadcast.js';
import { IndexedDB } from '../../../../base/browser/indexedDB.js';
import { DeferredPromise } from '../../../../base/common/async.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Event } from '../../../../base/common/event.js';
import { Schemas } from '../../../../base/common/network.js';
import { joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { IndexedDBFileSystemProvider } from
	'../../browser/indexedDBFileSystemProvider.js';
import {
	FileChangeType,
	FileSystemProviderErrorCode,
	FileType,
} from '../../common/files.js';

suite('Hucode IndexedDBFileSystemProvider with a cached file tree', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const store = 'files';
	const writeOptions = {
		create: true,
		overwrite: true,
		unlock: false,
		atomic: false,
	} as const;
	const deleteOptions = {
		recursive: true,
		useTrash: false,
		atomic: false,
	} as const;
	const resource = (path: string) =>
		URI.from({ scheme: Schemas.vscodeUserData, path });
	const content = VSBuffer.fromString('content').buffer;

	let databases: IndexedDB[] = [];

	/** Creates a provider the way that each page and hosted iframe does. */
	async function createProvider(): Promise<IndexedDBFileSystemProvider> {
		const database = await IndexedDB.create('hucode-files-test', 1, [store]);
		databases.push(database);
		return disposables.add(new IndexedDBFileSystemProvider(
			Schemas.vscodeUserData,
			database,
			store,
			true
		));
	}

	/** Resolves when the provider reports a change of exactly this resource. */
	function changeOf(
		provider: IndexedDBFileSystemProvider,
		{ path }: URI,
		type?: FileChangeType
	): Promise<unknown> {
		return Event.toPromise(Event.filter(
			provider.onDidChangeFile,
			changes => changes.some(change => change.resource.path === path &&
				(type === undefined || change.type === type))
		));
	}

	function channelOf(
		provider: IndexedDBFileSystemProvider
	): BroadcastDataChannel<unknown> {
		return Reflect.get(provider, 'changesBroadcastChannel');
	}

	/** Holds the messages of a page back until the returned function runs. */
	function holdMessages(provider: IndexedDBFileSystemProvider): () => void {
		const channel = channelOf(provider);
		const postData = channel.postData.bind(channel);
		const held: unknown[] = [];
		channel.postData = data => { held.push(data); };
		return () => {
			channel.postData = postData;
			held.forEach(data => postData(data));
		};
	}

	/** Runs a step right before the next transaction of a page starts. */
	function beforeNextTransaction(
		database: IndexedDB,
		step: () => Promise<unknown>
	): void {
		const runInTransaction = database.runInTransaction.bind(database);
		database.runInTransaction = (async (
			...args: Parameters<typeof runInTransaction>
		) => {
			database.runInTransaction = runInTransaction;
			await step();
			return runInTransaction(...args);
		}) as typeof runInTransaction;
	}

	/** Runs one of the steps before each transaction that a page starts. */
	function beforeTransactions(
		database: IndexedDB,
		steps: (() => Promise<unknown>)[]
	): void {
		const [step, ...rest] = steps;
		beforeNextTransaction(database, async () => {
			try {
				await step();
			} finally {
				if (rest.length) {
					beforeTransactions(database, rest);
				}
			}
		});
	}

	/** Everything that a page lists, folders with a trailing slash. */
	async function list(
		provider: IndexedDBFileSystemProvider,
		folder = resource('/')
	): Promise<string[]> {
		const entries: string[] = [];
		for (const [name, type] of await provider.readdir(folder)) {
			const child = joinPath(folder, name);
			if (type === FileType.Directory) {
				entries.push(`${child.path}/`, ...await list(provider, child));
			} else {
				entries.push(child.path);
			}
		}
		return entries.sort();
	}

	/** Creates three pages with a cached tree that know the same files. */
	async function createPages(...files: readonly URI[]) {
		const deleting = await createProvider();
		const deletingDatabase = databases[databases.length - 1];
		for (const file of files) {
			await deleting.writeFile(file, content, writeOptions);
		}
		const writing = await createProvider();
		const third = await createProvider();
		const lists = async () => ({
			deleting: await list(deleting),
			writing: await list(writing),
			third: await list(third),
			// A page that opens now lists what the store has.
			store: await list(await createProvider()),
		});
		await lists();
		return { deleting, deletingDatabase, writing, third, lists };
	}

	/** What `lists` returns if every page lists the same. */
	const everywhere = (...entries: string[]) => ({
		deleting: entries,
		writing: entries,
		third: entries,
		store: entries,
	});

	teardown(async () => {
		await databases[0]?.runInTransaction(
			store,
			'readwrite',
			objectStore => objectStore.clear()
		);
		databases.forEach(database => database.close());
		databases = [];
	});

	test('follows writes and deletes of another page', async () => {
		const shell = await createProvider();
		const workbench = await createProvider();
		const folder = resource('/Backups/folder/file');
		const beforeWrite = await shell.readdir(folder);

		const backup = resource('/Backups/folder/file/backup');
		let changed = changeOf(shell, backup);
		await workbench.writeFile(backup, content, writeOptions);
		await changed;
		const afterWrite = await shell.readdir(folder);

		changed = changeOf(shell, resource('/Backups/folder'));
		await workbench.delete(resource('/Backups/folder'), deleteOptions);
		await changed;

		assert.deepStrictEqual({
			beforeWrite,
			afterWrite,
			afterDelete: await shell.readdir(resource('/Backups')),
		}, {
			beforeWrite: [],
			afterWrite: [['backup', FileType.File]],
			afterDelete: [],
		});
	});

	test('a delete settles while another page changes the same folder',
		async () => {
			const shell = await createProvider();
			const workbench = await createProvider();
			const folder = resource('/Backups/folder');
			const backup = resource('/Backups/folder/file/backup');
			const other = resource('/Backups/folder/file/other');
			const remote = resource('/Backups/folder/untitled/backup');
			await shell.writeFile(backup, content, writeOptions);
			await shell.writeFile(other, content, writeOptions);

			const written = changeOf(shell, remote);
			await Promise.all([
				shell.delete(other, deleteOptions),
				workbench.writeFile(remote, content, writeOptions),
				written,
			]);
			const afterWrite = await shell.readdir(folder);

			// The other page takes the whole parent away in the meantime.
			const removed = changeOf(shell, folder);
			beforeNextTransaction(databases[0], async () => {
				await workbench.delete(folder, deleteOptions);
				await removed;
			});
			await shell.delete(backup, deleteOptions);

			assert.deepStrictEqual({
				afterWrite,
				afterDelete: await shell.readdir(resource('/Backups')),
			}, {
				afterWrite: [
					['file', FileType.Directory],
					['untitled', FileType.Directory],
				],
				afterDelete: [],
			});
		});

	test('a late report of a delete keeps what was written after it',
		async () => {
			const file = resource('/folder/file');
			const seen: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [name, deleted, written] of [
				['file', file, file],
				['same file in folder', resource('/folder'), file],
				['new file in folder', resource('/folder'), resource('/folder/new')],
			] as const) {
				const { deleting, writing, third, lists } =
					await createPages(file);
				const releaseMessages = holdMessages(deleting);
				await deleting.delete(deleted, deleteOptions);
				const reports = [deleting, third].map(
					page => changeOf(page, written, FileChangeType.UPDATED));
				await writing.writeFile(written, content, writeOptions);
				await Promise.all(reports);
				const lateReports = [writing, third].map(
					page => changeOf(page, deleted, FileChangeType.DELETED));
				releaseMessages();
				await Promise.all(lateReports);

				seen[name] = await lists();
				expected[name] = everywhere('/folder/', written.path);
				await deleting.delete(resource('/'), deleteOptions);
			}

			assert.deepStrictEqual(seen, expected);
		});

	test('a recursive delete keeps a file that another page adds meanwhile',
		async () => {
			const folder = resource('/folder');
			const added = resource('/folder/nested/new');
			const { deleting, deletingDatabase, writing, third, lists } =
				await createPages(
					resource('/folder/file'),
					resource('/folder/nested/file')
				);
			const reports = [writing, third].map(
				page => changeOf(page, folder, FileChangeType.DELETED));
			beforeNextTransaction(deletingDatabase, async () => {
				const reported = changeOf(deleting, added);
				await writing.writeFile(added, content, writeOptions);
				await reported;
			});
			await deleting.delete(folder, deleteOptions);
			await Promise.all(reports);

			assert.deepStrictEqual(await lists(), everywhere(
				'/folder/',
				'/folder/nested/',
				added.path
			));
		});

	test('a folder rename keeps a file that another page adds meanwhile',
		async () => {
			const added = resource('/source/new');
			const { deleting: renaming, deletingDatabase, writing, third, lists } =
				await createPages(resource('/source/file'));
			const reports = [writing, third].map(page =>
				changeOf(page, resource('/source'), FileChangeType.DELETED));
			// The next transaction reads the files that the rename has listed.
			beforeNextTransaction(deletingDatabase, async () => {
				const reported = changeOf(renaming, added);
				await writing.writeFile(added, content, writeOptions);
				await reported;
			});
			await renaming.rename(
				resource('/source'),
				resource('/target'),
				{ overwrite: false }
			);
			await Promise.all(reports);

			assert.deepStrictEqual(await lists(), everywhere(
				'/source/',
				added.path,
				'/target/',
				'/target/file'
			));
		});

	test('a folder rename loses no file that another page writes meanwhile',
		async () => {
			const [changed, recreated] =
				['/source/changed', '/source/recreated'].map(resource);
			const { deleting: renaming, deletingDatabase, writing, lists } =
				await createPages(changed, recreated);
			const newer = VSBuffer.fromString('newer').buffer;
			let isWritten = false;
			const writeNewer = async () => {
				isWritten = true;
				await writing.writeFile(changed, newer, writeOptions);
				await writing.writeFile(recreated, newer, writeOptions);
			};
			// The renaming page learns of these changes only afterwards.
			const releaseMessages = holdMessages(writing);
			beforeTransactions(deletingDatabase, [
				() => writing.delete(recreated, deleteOptions),
				writeNewer,
			]);
			await renaming.rename(
				resource('/source'),
				resource('/target'),
				{ overwrite: false }
			);
			if (!isWritten) { // nothing came between copying and deleting
				await writeNewer();
			}
			const reported = changeOf(renaming, recreated, FileChangeType.UPDATED);
			releaseMessages();
			await reported;

			const { store, deleting: renamed } = await lists();
			const text = async (path: string) => VSBuffer.wrap(
				await writing.readFile(resource(path))).toString();
			assert.deepStrictEqual({
				store,
				renamed,
				contents: await Promise.all([
					'/source/changed', '/source/recreated', '/target/changed',
				].map(text)),
			}, {
				store: [
					'/source/', '/source/changed', '/source/recreated',
					'/target/', '/target/changed',
				],
				renamed: [
					'/source/', '/source/changed', '/source/recreated',
					'/target/', '/target/changed',
				],
				contents: ['newer', 'newer', 'content'],
			});
		});

	test('a rename keeps files that another page created at its target',
		async () => {
			const cases = {
				file: ['/source', '/target', '/target'],
				'file in folder': ['/source/file', '/target', '/target/file'],
				'trailing slash': ['/source/file', '/target/', '/target/file'],
				'folder over file': ['/source/file', '/target', '/target'],
				'file over folder': ['/source', '/target', '/target/file'],
			};
			const seen: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [name, [file, target, other]] of Object.entries(cases)) {
				const { deleting: renaming, writing } =
					await createPages(resource(file));
				// The renaming page does not know yet that its target exists.
				const releaseMessages = holdMessages(writing);
				await writing.writeFile(
					resource(other),
					VSBuffer.fromString('other').buffer,
					writeOptions
				);
				const error = await renaming.rename(
					resource('/source'),
					resource(target),
					{ overwrite: false }
				).then(() => undefined, error => error.code);
				const reported = changeOf(renaming, resource(other));
				releaseMessages();
				await reported;

				const text = async (path: string) => VSBuffer.wrap(
					await writing.readFile(resource(path))).toString();
				seen[name] = {
					error,
					contents: [await text(file), await text(other)],
					listed: await list(renaming),
				};
				expected[name] = {
					error: FileSystemProviderErrorCode.FileExists,
					contents: ['content', 'other'],
					listed: await list(await createProvider()),
				};
				await renaming.delete(resource('/'), deleteOptions);
			}

			assert.deepStrictEqual(seen, expected);
		});

	test('a folder rename that fails changes nothing and can be repeated',
		async () => {
			const { deleting: renaming, deletingDatabase } =
				await createPages(resource('/source/nested/file'));
			const rename = () => renaming.rename(
				resource('/source'),
				resource('/target'),
				{ overwrite: false }
			);
			beforeNextTransaction(deletingDatabase, async () => {
				throw new Error('failed');
			});
			const error = await rename().then(() => undefined, String);
			const failed = await list(renaming);
			await rename();

			assert.deepStrictEqual({
				error,
				failed,
				repeated: await list(renaming),
			}, {
				error: 'Error: failed',
				failed: ['/source/', '/source/nested/', '/source/nested/file'],
				repeated: ['/target/', '/target/nested/', '/target/nested/file'],
			});
		});

	test('lists a folder that replaced a file before its delete is reported',
		async () => {
			const [file, child] = ['/path', '/path/child'].map(resource);
			const seen: Record<string, unknown> = {};
			const expected: Record<string, unknown> = {};
			for (const [name, before, after] of [
				['folder over file', file, child],
				['file over folder', child, file],
			] as const) {
				const { deleting, third } = await createPages(before);
				const releaseMessages = holdMessages(deleting);
				await deleting.delete(before, deleteOptions);
				const replacing = await createProvider();
				const reported = changeOf(third, after);
				await replacing.writeFile(after, content, writeOptions);
				await reported;
				const early = await list(third);
				const lateReport = changeOf(third, before, FileChangeType.DELETED);
				releaseMessages();
				await lateReport;

				const stored = await list(await createProvider());
				seen[name] = { early, late: await list(third) };
				expected[name] = { early: stored, late: stored };
				await replacing.delete(resource('/'), deleteOptions);
			}

			assert.deepStrictEqual(seen, expected);
		});

	test('a late report of a write does not bring back a deleted file',
		async () => {
			const file = resource('/folder/file');
			const { deleting, writing, third, lists } =
				await createPages(file, resource('/folder/other'));
			const releaseMessages = holdMessages(writing);
			await writing.writeFile(file, content, writeOptions);
			const reports = [writing, third].map(
				page => changeOf(page, file, FileChangeType.DELETED));
			await deleting.delete(file, deleteOptions);
			await Promise.all(reports);
			const lateReports = [deleting, third].map(
				page => changeOf(page, file, FileChangeType.UPDATED));
			releaseMessages();
			await Promise.all(lateReports);

			assert.deepStrictEqual(
				await lists(),
				everywhere('/folder/', '/folder/other')
			);
		});

	test('a recursive delete removes empty folders', async () => {
		const folder = resource('/folder');
		const { deleting, writing, third, lists } =
			await createPages(resource('/folder/file'));
		await deleting.mkdir(resource('/folder/empty'));
		await deleting.mkdir(resource('/folder/empty/nested'));
		const before = await list(deleting);
		const reports = [writing, third].map(page => changeOf(page, folder));
		await deleting.delete(folder, deleteOptions);
		await Promise.all(reports);

		assert.deepStrictEqual({ before, after: await lists() }, {
			before: [
				'/folder/',
				'/folder/empty/',
				'/folder/empty/nested/',
				'/folder/file',
			],
			after: everywhere(),
		});
	});

	test('keeps its files listed until the store can be read again',
		async () => {
			const known = resource('/known');
			const { deleting: writing, third } = await createPages(known);
			const thirdDatabase = databases[2];
			const fail = async () => { throw new Error('unreadable'); };
			beforeTransactions(thirdDatabase, [fail, fail]);
			const added = resource('/added');
			const reported = changeOf(third, added);
			await writing.writeFile(added, content, writeOptions);
			await reported;

			assert.deepStrictEqual({
				unreadable: await list(third),
				readable: await list(third),
			}, {
				unreadable: ['/known'],
				readable: ['/added', '/known'],
			});
		});

	test('reports changes in order, also when the store cannot be read',
		async () => {
			const writing = await createProvider();
			const reading = await createProvider();
			const readingDatabase = databases[databases.length - 1];
			await list(reading);
			const reported: string[] = [];
			disposables.add(reading.onDidChangeFile(changes =>
				reported.push(...changes.map(change => change.resource.path))));
			const firstRead = new DeferredPromise<void>();
			beforeNextTransaction(readingDatabase, () => firstRead.p);

			const secondMessage = Event.toPromise(Event.filter(
				channelOf(reading).onDidReceiveData,
				data => JSON.stringify(data).includes('/second')
			));
			const secondReport = changeOf(reading, resource('/second'));
			await writing.writeFile(resource('/first'), content, writeOptions);
			await writing.writeFile(resource('/second'), content, writeOptions);
			await secondMessage;
			// The second message has to wait although its own read would work.
			await reading.readFile(resource('/second'));
			const whileReading = [...reported];
			void firstRead.error(new Error('unreadable'));
			await secondReport;

			assert.deepStrictEqual({
				whileReading,
				reported,
				listed: await list(reading),
			}, {
				whileReading: [],
				reported: ['/first', '/second'],
				listed: ['/first', '/second'],
			});
		});
});
