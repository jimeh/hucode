/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { IndexedDB } from '../../../../base/browser/indexedDB.js';
import { VSBuffer } from '../../../../base/common/buffer.js';
import { Event } from '../../../../base/common/event.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../../base/test/common/utils.js';
import { IndexedDBFileSystemProvider } from
	'../../browser/indexedDBFileSystemProvider.js';
import { FileType } from '../../common/files.js';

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
		{ path }: URI
	): Promise<unknown> {
		return Event.toPromise(Event.filter(
			provider.onDidChangeFile,
			changes => changes.some(change => change.resource.path === path)
		));
	}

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
			const databaseOfShell = databases[0];
			const runInTransaction =
				databaseOfShell.runInTransaction.bind(databaseOfShell);
			const removed = changeOf(shell, folder);
			databaseOfShell.runInTransaction = (async (
				...args: Parameters<typeof runInTransaction>
			) => {
				databaseOfShell.runInTransaction = runInTransaction;
				await workbench.delete(folder, deleteOptions);
				await removed;
				return runInTransaction(...args);
			}) as typeof runInTransaction;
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
});
