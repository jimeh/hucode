/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../base/common/async.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import { Schemas } from '../../../base/common/network.js';
import { joinPath } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from
	'../../../base/test/common/utils.js';
import { WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX } from
	'../../../platform/backup/common/backup.js';
import { FileService } from '../../../platform/files/common/fileService.js';
import { InMemoryFileSystemProvider } from
	'../../../platform/files/common/inMemoryFilesystemProvider.js';
import { NullLogService } from '../../../platform/log/common/log.js';
import { getSingleFolderWorkspaceIdentifier } from
	'../../../platform/workspaces/common/workspaceIdentifier.js';
import { getWebFoldersWithBackups } from '../../browser/webWorkbenchBackups.js';

suite('getWebFoldersWithBackups', () => {
	const disposables = ensureNoDisposablesAreLeakedInTestSuite();
	const home = URI.from({ scheme: Schemas.vscodeUserData, path: '/User' });
	const authority = 'localhost:8080';

	/** The folder in which a workbench of this path keeps its backups. */
	const backupsOf = (path: string) => joinPath(
		home,
		'Backups',
		getSingleFolderWorkspaceIdentifier(URI.from({
			scheme: Schemas.vscodeRemote,
			authority,
			path,
		})).id
	);

	/** Runs `beforeRead` before each folder of the file service is read. */
	const interceptReads = (
		fileService: FileService,
		beforeRead: (resource: URI) => void | Promise<void>
	): Pick<FileService, 'getProvider'> => {
		const provider = fileService.getProvider(home.scheme);
		assert.ok(provider);
		const readdir = async (resource: URI) => {
			await beforeRead(resource);
			return provider.readdir(resource);
		};
		return {
			getProvider: () => new Proxy(provider, {
				get: (target, property) => property === 'readdir'
					? readdir
					: Reflect.get(target, property),
			}),
		};
	};

	function createFileService(): FileService {
		const fileService = disposables.add(
			new FileService(new NullLogService())
		);
		disposables.add(fileService.registerProvider(
			Schemas.vscodeUserData,
			disposables.add(new InMemoryFileSystemProvider())
		));
		return fileService;
	}

	test('finds only folders that hold a finished backup', async () => {
		const fileService = createFileService();
		const paths = ['/none', '/discarded', '/unfinished', '/file', '/untitled'];
		const lookup = () =>
			getWebFoldersWithBackups(fileService, home, paths, authority);
		const withoutBackupsFolder = await lookup();

		await fileService.createFolder(
			joinPath(backupsOf('/discarded'), Schemas.file)
		);
		for (const [path, scheme, name] of [
			['/unfinished', Schemas.file,
				`123${WORKING_COPY_BACKUP_TEMP_FILE_SUFFIX}`],
			['/file', Schemas.file, '123'],
			['/untitled', Schemas.untitled, '456'],
		]) {
			await fileService.writeFile(
				joinPath(backupsOf(path), scheme, name),
				VSBuffer.fromString('content')
			);
		}

		assert.deepStrictEqual({
			withoutBackupsFolder,
			withBackups: await lookup(),
		}, {
			withoutBackupsFolder: { found: new Set(), unreadable: new Map() },
			withBackups: {
				found: new Set(['/file', '/untitled']),
				unreadable: new Map(),
			},
		});
	});

	test('finds the backups of a folder on a Windows server', async () => {
		const fileService = createFileService();
		await fileService.writeFile(
			joinPath(backupsOf('/c:/Users/me/repo'), Schemas.file, '1'),
			VSBuffer.fromString('content')
		);
		const paths = [
			'c:\\Users\\me\\repo', 'C:/Users/me/repo', 'c:\\Users\\me\\other',
		];

		assert.deepStrictEqual(
			await getWebFoldersWithBackups(fileService, home, paths, authority),
			{ found: new Set(paths.slice(0, 2)), unreadable: new Map() }
		);
	});

	test('reads only the backup folders of the requested paths', async () => {
		const fileService = createFileService();
		for (let i = 0; i < 100; i++) {
			await fileService.writeFile(
				joinPath(backupsOf(`/other-${i}`), Schemas.file, '1'),
				VSBuffer.fromString('content')
			);
		}
		await fileService.writeFile(
			joinPath(backupsOf('/requested'), Schemas.file, '1'),
			VSBuffer.fromString('content')
		);
		const reads: string[] = [];

		const { found } = await getWebFoldersWithBackups(
			interceptReads(fileService, resource => {
				reads.push(resource.path);
			}),
			home,
			['/requested', ...Array.from({ length: 100 }, (_, i) => `/clean-${i}`)],
			authority
		);

		assert.deepStrictEqual({ found, reads }, {
			found: new Set(['/requested']),
			reads: [
				joinPath(home, 'Backups').path,
				backupsOf('/requested').path,
				joinPath(backupsOf('/requested'), Schemas.file).path,
			],
		});
	});

	test('reports an unreadable folder beside the others after every read',
		async () => {
			const fileService = createFileService();
			for (const path of ['/unreadable', '/slow']) {
				await fileService.writeFile(
					joinPath(backupsOf(path), Schemas.file, '1'),
					VSBuffer.fromString('content')
				);
			}
			const slowRead = new DeferredPromise<void>();
			const failure = new Error('unreadable');
			const events: string[] = [];
			const lookup = getWebFoldersWithBackups(
				interceptReads(fileService, async resource => {
					if (resource.path === backupsOf('/unreadable').path) {
						events.push('read failed');
						throw failure;
					}
					if (resource.path === backupsOf('/slow').path) {
						await slowRead.p;
						events.push('slow read ended');
					}
				}),
				home,
				['/unreadable', '/slow'],
				authority
			).finally(() => events.push('lookup ended'));
			await timeout(0); // lets a lookup that does not wait end
			void slowRead.complete();

			assert.deepStrictEqual({ backups: await lookup, events }, {
				backups: {
					found: new Set(['/slow']),
					unreadable: new Map([['/unreadable', failure]]),
				},
				events: ['read failed', 'slow read ended', 'lookup ended'],
			});
		});

	test('fails when the list of backups cannot be read', async () => {
		await assert.rejects(getWebFoldersWithBackups(
			interceptReads(createFileService(), () => {
				throw new Error('unreadable');
			}),
			home,
			['/repo'],
			authority
		), /unreadable/);
	});
});
