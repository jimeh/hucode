/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import type * as http from 'http';
import { createHash } from 'crypto';
import { Queue } from '../../base/common/async.js';
import { CancellationToken } from '../../base/common/cancellation.js';
import { Event } from '../../base/common/event.js';
import { Disposable, IDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { join, normalize } from '../../base/common/path.js';
import { URI, UriComponents } from '../../base/common/uri.js';
import { generateUuid } from '../../base/common/uuid.js';
import { IURITransformer } from '../../base/common/uriIpc.js';
import { SQLiteStorageDatabase } from '../../base/parts/storage/node/storage.js';
import { IEnvironmentService } from '../../platform/environment/common/environment.js';
import { createFileSystemProviderError, FileSystemProviderErrorCode, IFileService } from '../../platform/files/common/files.js';
import { createDecorator } from '../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../platform/log/common/log.js';
import { IServerChannel } from '../../base/parts/ipc/common/ipc.js';
import type { RemoteAgentConnectionContext } from '../../platform/remote/common/remoteAgentEnvironment.js';
import { IUriIdentityService } from '../../platform/uriIdentity/common/uriIdentity.js';
import type { IUserDataProfile } from '../../platform/userDataProfile/common/userDataProfile.js';
import { HucodeWebUserDataProfilesChannel, HucodeWebUserDataProfilesService, validateWebProfileCatalog } from './hucodeWebUserDataProfiles.js';
import { backupPath, copyLinkToBackup, holdsUserData, inspectEntry, installStagedData, isInBackup, isStageComplete, moveStageToBackup, moveToBackup, replaceFile, reserveBackupFolder, restorePreviousData } from './hucodeWebUserDataSetupFiles.js';
import { HucodeWebUserDataStorageHost, isSafeProfileId as isSafePathSegment } from './hucodeWebUserDataStorage.js';

export const HUCODE_WEB_USER_DATA_API_PATH = '/_hucode/user-data';
const MANIFEST_VERSION = 1;
const DEFAULT_LEASE_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/** File descriptors are 32-bit integers, so no handle from here on can be one. */
const FIRST_MANAGED_HANDLE = 2 ** 32;

export interface HucodeWebUserDataManifest {
	readonly version: number;
	/**
	 * `committing` means that staged data is replacing the live data. The
	 * layout on disk shows how far that got, and it is settled before any other
	 * operation runs.
	 */
	readonly state: 'staging' | 'committing' | 'ready';
	readonly generation: number;
	readonly createdAt: string;
	readonly lastMigrationAt?: string;
	readonly lease?: {
		readonly owner: string;
		readonly expiresAt: number;
	};
	/** While `committing`, the name of the backup folder for the replaced data. */
	readonly backup?: string;
}

export interface HucodeWebUserDataMigration {
	readonly files: readonly { readonly path: string; readonly contents: string }[];
	readonly profiles: readonly {
		readonly id: string;
		readonly name: string;
		readonly icon?: string;
		readonly useDefaultFlags?: object;
	}[];
	readonly associations: object;
	readonly state: readonly {
		readonly id: string;
		readonly items: readonly [string, string][];
	}[];
}

export interface HucodeWebUserDataServerOptions {
	readonly acquireOperationLease?: () => IDisposable;
	readonly acquireResponseLease?: () => IDisposable;
	/** Internal test override for deterministic lease expiry coverage. */
	readonly now?: () => number;
	/** Internal test override for deterministic lease expiry coverage. */
	readonly leaseMs?: number;
	/** Internal test hook for pausing a fully staged upload before its lease refresh. */
	readonly beforeUploadLeaseRefresh?: () => Promise<void>;
	/** Internal test hook for pausing a commit after its lease and upload checks, before it changes anything. */
	readonly beforeCommit?: () => Promise<void>;
	/** Internal test hook for failing or observing the disk before each step of a replacement. */
	readonly beforeReplacementStep?: (step: string) => Promise<void>;
	/** Internal test hook for pausing or failing WebUser directory initialization. */
	readonly beforeInitialize?: () => Promise<void>;
	/** Internal test hook for failing individual profile catalog writes. */
	readonly beforeProfileCatalogWrite?: () => Promise<void>;
}

export const IHucodeWebUserDataServer = createDecorator<IHucodeWebUserDataServer>('hucodeWebUserDataServer');

export interface IHucodeWebUserDataServer extends IDisposable {
	readonly _serviceBrand: undefined;
	readonly enabled: boolean;
	readonly userHome: string;
	readonly profilesService: HucodeWebUserDataProfilesService | undefined;
	readonly storageChannel: IServerChannel<RemoteAgentConnectionContext> | undefined;
	createProfilesChannel<TContext>(getUriTransformer: (context: TContext) => IURITransformer): IServerChannel<TContext>;
	createFileSystemChannel<TContext>(channel: IServerChannel<TContext>, getUriTransformer: (context: TContext) => IURITransformer): IHucodeWebUserDataFileSystemChannel<TContext>;
	createServerServicesDisposal(serverServices: IDisposable): IDisposable;
	handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean>;
	close(): Promise<void>;
}

/** A filesystem channel that can release the WebUser handles owned by a connection. */
export interface IHucodeWebUserDataFileSystemChannel<TContext> extends IServerChannel<TContext> {
	/** Closes every tracked WebUser handle owned by the removed connection. */
	releaseConnection(context: TContext): Promise<void>;
	/** Closes every remaining tracked WebUser handle during server shutdown. */
	closeTrackedHandles(): Promise<void>;
}

/** Returns whether a path targets the authenticated serve-web user-data API. */
export function isHucodeWebUserDataApiPath(pathname: string): boolean {
	return pathname === HUCODE_WEB_USER_DATA_API_PATH || pathname.startsWith(`${HUCODE_WEB_USER_DATA_API_PATH}/`);
}

/** Returns whether a non-GET request may enter the serve-web user-data API. */
export function isHucodeWebUserDataNonGetRequestAllowed(mode: 'browser' | 'server' | undefined, pathname: string): boolean {
	return mode === 'server' && isHucodeWebUserDataApiPath(pathname);
}

/**
 * Owns the authoritative WebUser manifest, migration staging, profile catalog, and state host.
 */
export class HucodeWebUserDataServer extends Disposable implements IHucodeWebUserDataServer {
	declare readonly _serviceBrand: undefined;
	readonly enabled: boolean;
	readonly webUserHome: string;
	readonly userHome: string;
	readonly stateHome: string;
	readonly profilesService: HucodeWebUserDataProfilesService | undefined;
	readonly storageChannel: IServerChannel<RemoteAgentConnectionContext> | undefined;

	private readonly manifestPath: string;
	private readonly stagingHome: string;
	private readonly operations = new Queue<unknown>();
	private readonly closeFileSystemChannels: (() => Promise<void>)[] = [];
	private readonly storageHost: HucodeWebUserDataStorageHost | undefined;
	private closing = false;
	private closed = false;
	private disposeStarted = false;
	private closePromise: Promise<void> | undefined;
	private initialized = false;
	private initialization: Promise<void> | undefined;

	constructor(
		userDataPath: string,
		mode: 'browser' | 'server',
		environmentService: IEnvironmentService,
		fileService: IFileService,
		private readonly uriIdentityService: IUriIdentityService,
		private readonly logService: ILogService,
		private readonly options: HucodeWebUserDataServerOptions = {},
	) {
		super();
		this.enabled = mode === 'server';
		this.webUserHome = join(userDataPath, 'WebUser');
		this.userHome = join(this.webUserHome, 'User');
		this.stateHome = join(this.webUserHome, 'State');
		this.manifestPath = join(this.webUserHome, 'manifest.json');
		this.stagingHome = join(this.webUserHome, '.staging');

		if (this.enabled) {
			// Neither constructor touches the filesystem. Every operation that
			// does awaits whenInitialized(), which creates the WebUser directory.
			this.profilesService = this._register(new HucodeWebUserDataProfilesService(
				this.webUserHome,
				environmentService,
				fileService,
				uriIdentityService,
				logService,
				options.beforeProfileCatalogWrite,
			));
			this.storageHost = this._register(new HucodeWebUserDataStorageHost(
				this.stateHome,
				id => this.profilesService!.isKnownProfile(id),
				logService,
				options.acquireOperationLease,
				() => this.whenStorageReady(),
			));
			this.storageChannel = this.storageHost.createChannel<RemoteAgentConnectionContext>();
			// Start initialization now so the catalog cache is usually warm before
			// the first synchronous storage listener. Failures surface, and are
			// retried, through the operations that await it.
			void this.whenInitialized().catch(() => undefined);
		}
	}

	createProfilesChannel<TContext>(getUriTransformer: (context: TContext) => IURITransformer): IServerChannel<TContext> {
		if (!this.profilesService) {
			throw new Error('Server user-data storage is disabled.');
		}
		return new HucodeWebUserDataProfilesChannel(
			this.profilesService,
			getUriTransformer,
			operation => this.queueOperation(operation),
		);
	}

	createFileSystemChannel<TContext>(channel: IServerChannel<TContext>, getUriTransformer: (context: TContext) => IURITransformer): IHucodeWebUserDataFileSystemChannel<TContext> {
		const fileSystemChannel = new HucodeWebUserDataFileSystemChannel(
			channel,
			getUriTransformer,
			resource => this.isManagedResource(resource),
			(resources, operation) => this.runFileOperation(resources, operation),
			operation => this.queueCleanup(operation),
		);
		this.closeFileSystemChannels.push(() => fileSystemChannel.closeTrackedHandles());
		return fileSystemChannel;
	}

	createServerServicesDisposal(serverServices: IDisposable): IDisposable {
		if (!this.enabled) {
			return serverServices;
		}
		return toDisposable(() => {
			void this.close().then(
				() => serverServices.dispose(),
				error => {
					this.logService.error('Unable to drain serve-web user data before server disposal.', error);
					serverServices.dispose();
				},
			);
		});
	}

	async handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<boolean> {
		if (!isHucodeWebUserDataApiPath(pathname)) {
			return false;
		}
		if (!this.enabled) {
			respondJson(res, 404, { error: 'Server user-data storage is disabled.' });
			return true;
		}
		if (req.method === 'POST' && !hasJsonContentType(req.headers)) {
			respondJson(res, 415, { error: 'Content-Type must be application/json.' });
			return true;
		}

		const releaseUntrackedResponseLease = holdResponseLease(res, this.options.acquireResponseLease?.());
		try {
			try {
				if (req.method === 'GET' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/bootstrap`) {
					const result = await this.queueOperation(async () => {
						await this.recoverExpiredLease();
						const manifest = await this.readManifest();
						if (manifest?.state === 'ready') {
							await this.profilesService!.ensureCatalogReady();
						}
						return {
							state: manifest?.state ?? 'uninitialized',
							generation: manifest?.generation ?? 0,
							leaseExpiresAt: manifest?.lease?.expiresAt,
							profiles: manifest?.state === 'ready' ? this.profilesService!.profiles : undefined,
							hasExistingData: manifest ? undefined : await holdsUserData(this.webUserHome),
						};
					});
					respondJson(res, 200, result);
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/claim`) {
					const result = await this.queueOperation(() => this.claim());
					respondJson(res, result.claimed ? 200 : 409, result);
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/upload`) {
					const body = await readJsonBody<{ owner?: unknown; generation?: unknown; migration?: HucodeWebUserDataMigration }>(req);
					await this.queueOperation(() => this.upload(body.owner, body.generation, body.migration));
					respondJson(res, 200, { uploaded: true });
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/renew`) {
					const body = await readJsonBody<{ owner?: unknown; generation?: unknown }>(req);
					const result = await this.queueOperation(() => this.renew(body.owner, body.generation));
					respondJson(res, 200, result);
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/commit`) {
					const body = await readJsonBody<{ owner?: unknown; generation?: unknown }>(req);
					const result = await this.queueOperation(() => this.commit(body.owner, body.generation));
					respondJson(res, result.committed ? 200 : 409, result);
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/initialize`) {
					const result = await this.queueOperation(() => this.initialize());
					respondJson(res, result.committed ? 200 : 409, result);
					return true;
				}

				if (req.method === 'POST' && pathname === `${HUCODE_WEB_USER_DATA_API_PATH}/reset`) {
					const result = await this.queueOperation(() => this.reset());
					respondJson(res, 200, result);
					return true;
				}

				respondJson(res, 404, { error: 'Unknown serve-web user-data operation.' });
			} catch (error) {
				if (error instanceof HucodeWebUserDataServerClosingError) {
					respondJson(res, 503, { error: error.message });
				} else if (error instanceof HucodeWebUserDataRequestError) {
					respondJson(res, 400, { error: error.message });
				} else if (error instanceof HucodeWebUserDataReplacementError) {
					this.logService.error(error.message, error.cause);
					respondJson(res, 500, { error: error.message });
				} else {
					this.logService.error('Unexpected serve-web user-data request failure.', error);
					respondJson(res, 500, { error: 'Unable to complete the serve-web user-data request. The server log has the details.' });
				}
			}
			return true;
		} finally {
			releaseUntrackedResponseLease();
		}
	}

	async close(): Promise<void> {
		if (!this.closePromise) {
			this.closing = true;
			this.closePromise = (async () => {
				await this.operations.whenIdle();
				await this.initialization?.catch(() => undefined);
				const errors = await this.closeTrackedFileHandles();
				try {
					await this.storageHost?.close();
				} catch (error) {
					errors.push(error);
				}
				try {
					await this.profilesService?.flushCatalogWrites();
				} catch (error) {
					errors.push(error);
				}
				this.closed = true;
				if (errors.length > 0) {
					throw new AggregateError(errors, 'Unable to close serve-web user data.');
				}
			})();
		}
		await this.closePromise;
	}

	override dispose(): void {
		if (this.disposeStarted) {
			return;
		}
		this.disposeStarted = true;
		if (this.closed) {
			super.dispose();
			return;
		}
		void this.close().then(
			() => super.dispose(),
			error => {
				this.logService.error('Unable to close serve-web user data.', error);
				super.dispose();
			},
		);
	}

	/** Closes every tracked WebUser file handle and returns the failures. */
	private async closeTrackedFileHandles(): Promise<unknown[]> {
		const results = await Promise.allSettled(this.closeFileSystemChannels.map(close => close()));
		return results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
	}

	private queueOperation<T>(operation: () => Promise<T>): Promise<T> {
		if (this.closing) {
			return Promise.reject(new HucodeWebUserDataServerClosingError());
		}
		const lease = this.options.acquireOperationLease?.();
		return this.operations.queue(async () => {
			try {
				await this.whenInitialized();
				return await operation();
			} finally {
				lease?.dispose();
			}
		}) as Promise<T>;
	}

	/**
	 * Creates the WebUser directory, settles an unfinished replacement and warms
	 * the profile catalog cache. A failure of the first two rejects the waiting
	 * operation and is retried by the next one; a missing or unreadable catalog
	 * is reported by the operations that need it.
	 */
	private whenInitialized(): Promise<void> {
		if (this.initialized) {
			return Promise.resolve();
		}
		this.initialization ??= (async () => {
			try {
				await this.options.beforeInitialize?.();
				await fs.promises.mkdir(this.webUserHome, { recursive: true, mode: 0o700 });
				if (this.enabled) {
					await this.recoverReplacement();
				}
				this.initialized = true;
			} finally {
				if (!this.initialized) {
					this.initialization = undefined;
				}
			}
			await this.profilesService?.loadCatalog().catch(() => undefined);
		})();
		return this.initialization;
	}

	/**
	 * Readiness for state storage operations. Profile databases are validated
	 * synchronously against the catalog cache, so retry a catalog load that has
	 * not succeeded yet.
	 */
	private async whenStorageReady(): Promise<void> {
		await this.whenInitialized();
		await this.profilesService?.loadCatalog().catch(() => undefined);
	}

	private runFileOperation<T>(resources: readonly URI[], operation: () => Promise<T>): Promise<T> {
		if (!resources.some(resource => this.isManagedResource(resource))) {
			return operation();
		}
		return this.queueOperation(operation);
	}

	private isManagedResource(resource: URI): boolean {
		return this.enabled && this.uriIdentityService.extUri.isEqualOrParent(
			resource.with({ query: null, fragment: null }),
			URI.file(this.webUserHome),
		);
	}

	private queueCleanup(operation: () => Promise<void>): Promise<void> {
		if (this.closing) {
			return Promise.resolve();
		}
		return this.queueOperation(operation);
	}

	private async claim(): Promise<{ claimed: boolean; owner?: string; generation: number; expiresAt?: number }> {
		await this.recoverExpiredLease();
		const current = await this.readManifest();
		if (current) {
			return { claimed: false, generation: current.generation, expiresAt: current.lease?.expiresAt };
		}
		const owner = generateUuid();
		const generation = 1;
		const expiresAt = this.now() + this.leaseMs;
		// Without a manifest, whatever is staged belongs to an abandoned setup.
		await this.removeStage();
		await fs.promises.mkdir(join(this.stagingHome, owner), { recursive: true, mode: 0o700 });
		await this.writeManifest({
			version: MANIFEST_VERSION,
			state: 'staging',
			generation,
			createdAt: new Date().toISOString(),
			lease: { owner, expiresAt },
		});
		return { claimed: true, owner, generation, expiresAt };
	}

	private async upload(owner: unknown, generation: unknown, migration: HucodeWebUserDataMigration | undefined): Promise<void> {
		const manifest = await this.assertLease(owner, generation);
		if (!migration || !Array.isArray(migration.files) || !Array.isArray(migration.profiles) || !Array.isArray(migration.state)) {
			throw new HucodeWebUserDataRequestError('Invalid migration payload.');
		}
		let catalog: ReturnType<typeof validateWebProfileCatalog>;
		try {
			catalog = validateWebProfileCatalog({
				profiles: migration.profiles,
				associations: migration.associations ?? {},
			}, 'migrated');
		} catch (error) {
			throw new HucodeWebUserDataRequestError(error instanceof Error ? error.message : 'Invalid migrated profile catalog.');
		}
		const profileIds = new Set(catalog.profiles.map(profile => profile.id));
		const stage = join(this.stagingHome, manifest.lease!.owner);
		const catalogPath = join(stage, 'profiles.json');
		// Removed first, because its presence proves that an upload is complete
		// and removing the rest of an earlier one can fail halfway.
		await fs.promises.rm(catalogPath, { force: true });
		await fs.promises.rm(stage, { recursive: true, force: true });
		await fs.promises.mkdir(join(stage, 'User'), { recursive: true, mode: 0o700 });
		await fs.promises.mkdir(join(stage, 'State'), { recursive: true, mode: 0o700 });

		for (const file of migration.files) {
			const relative = validateMigratedFilePath(file.path);
			const target = confinedJoin(join(stage, 'User'), relative);
			await fs.promises.mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
			await fs.promises.writeFile(target, Buffer.from(file.contents, 'base64'), { mode: 0o600 });
		}

		for (const state of migration.state) {
			const databasePath = resolveMigratedStatePath(join(stage, 'State'), state.id, profileIds);
			await fs.promises.mkdir(join(databasePath, '..'), { recursive: true, mode: 0o700 });
			const database = new SQLiteStorageDatabase(databasePath);
			try {
				const items = new Map<string, string>();
				for (const item of state.items as readonly unknown[]) {
					if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
						items.set(item[0], item[1]);
					}
				}
				await database.updateItems({ insert: items });
				if (await database.isInMemory()) {
					throw new Error(`Unable to persist migrated state database ${state.id}.`);
				}
			} finally {
				await database.close();
			}
		}

		// Put in place last and in one step, because its presence proves that
		// the upload is complete.
		await replaceFile(catalogPath, JSON.stringify(catalog, undefined, 2));

		await this.options.beforeUploadLeaseRefresh?.();
		const current = await this.readManifest();
		if (current?.state !== 'staging' || !current.lease || current.generation !== manifest.generation || current.lease.owner !== manifest.lease?.owner) {
			throw new HucodeWebUserDataRequestError('Migration lease or generation does not match.');
		}
		await this.writeManifest({
			...current,
			lease: { owner: current.lease.owner, expiresAt: this.now() + this.leaseMs },
		});
	}

	private async renew(owner: unknown, generation: unknown): Promise<{ generation: number; expiresAt: number }> {
		const manifest = await this.assertLease(owner, generation);
		const expiresAt = this.now() + this.leaseMs;
		await this.writeManifest({ ...manifest, lease: { owner: manifest.lease!.owner, expiresAt } });
		return { generation: manifest.generation, expiresAt };
	}

	/**
	 * Replaces the server's user data with the staged upload. Data that is
	 * already in place moves to a dated backup folder, so this never deletes it.
	 */
	private async commit(owner: unknown, generation: unknown): Promise<{ committed: boolean; generation: number; profiles?: readonly IUserDataProfile[] }> {
		// Every caller runs inside queueOperation, so no other lease operation
		// can interleave between the lease assertion and the moves below.
		const manifest = await this.readManifest();
		if (manifest?.state === 'ready') {
			await this.profilesService!.ensureCatalogReady();
			return { committed: false, generation: manifest.generation, profiles: this.profilesService!.profiles };
		}
		const claimed = await this.assertLease(owner, generation);
		if (!await isStageComplete(join(this.stagingHome, claimed.lease!.owner))) {
			throw new HucodeWebUserDataRequestError('Migration upload is incomplete.');
		}
		await this.options.beforeCommit?.();

		try {
			await this.storageHost!.replaceState(async () => {
				const errors = await this.closeTrackedFileHandles();
				if (errors.length > 0) {
					throw new AggregateError(errors, 'Unable to close open WebUser files.');
				}
				try {
					await this.settleReplacement(claimed);
				} catch (error) {
					if (error instanceof HucodeWebUserDataReplacementError && !error.undone) {
						// Cleared while the storage queue is still held, so that
						// recovery runs before any other operation.
						this.initialized = false;
						this.initialization = undefined;
					}
					throw error;
				}
				await this.reloadCatalog();
			});
		} catch (error) {
			if (error instanceof HucodeWebUserDataReplacementError) {
				throw error;
			}
			// An open file or database could not be closed, so nothing has moved.
			await this.discardClaim();
			throw new HucodeWebUserDataReplacementError(true, error);
		}
		await this.profilesService!.ensureCatalogReady();
		return { committed: true, generation: claimed.generation, profiles: this.profilesService!.profiles };
	}

	/**
	 * Finishes a replacement, or puts everything back when that fails. Both
	 * directions read only the disk and the recorded backup name, so this serves
	 * a new commit as well as one that was interrupted at any point. Rejects
	 * with a {@link HucodeWebUserDataReplacementError} unless the new data is in
	 * place.
	 */
	private async settleReplacement(claimed: HucodeWebUserDataManifest): Promise<void> {
		const stage = join(this.stagingHome, claimed.lease!.owner);
		const interrupted = claimed.state === 'committing';
		const beforeStep = async (step: string) => this.options.beforeReplacementStep?.(step);
		let manifest = claimed;
		let additionalBackup: string | undefined;
		try {
			if (manifest.state !== 'committing') {
				manifest = {
					...manifest,
					state: 'committing',
					backup: await holdsUserData(this.webUserHome) ? await this.reserveBackupFolder() : undefined,
				};
				await beforeStep('record');
				await this.writeManifest(manifest);
			}
			await installStagedData(this.webUserHome, stage, async entry => {
				if (!manifest.backup) {
					// Recorded before the first move, because undoing looks there.
					manifest = { ...manifest, backup: await this.reserveBackupFolder() };
					await this.writeManifest(manifest);
				} else if (await isInBackup(this.webUserHome, manifest.backup, entry)) {
					// The entry appeared after its predecessor was backed up.
					additionalBackup ??= await this.reserveBackupFolder();
					return additionalBackup;
				}
				return manifest.backup!;
			}, beforeStep);
			await beforeStep('publish');
			await this.writeManifest({
				version: MANIFEST_VERSION,
				state: 'ready',
				generation: manifest.generation,
				createdAt: manifest.createdAt,
				lastMigrationAt: new Date().toISOString(),
			});
		} catch (error) {
			throw await this.undoReplacement(stage, interrupted, manifest.backup, additionalBackup, error);
		}
		// The replacement is final from here on, so nothing below may undo it.
		await this.removeStage();
		for (const backup of [manifest.backup, additionalBackup]) {
			if (backup) {
				this.logBackup(backup);
			}
		}
	}

	private logBackup(backup: string): void {
		this.logService.info(`Moved the previous serve-web user data to ${backupPath(this.webUserHome, backup)}.`);
	}

	/** Puts the previous data back in place and returns the error to report. */
	private async undoReplacement(stage: string, interrupted: boolean, backup: string | undefined, additionalBackup: string | undefined, error: unknown): Promise<HucodeWebUserDataReplacementError> {
		const beforeStep = async (step: string) => this.options.beforeReplacementStep?.(step);
		if (additionalBackup) {
			// Undoing restores only from the recorded folder, so data in this one
			// stays there. The folder is empty when the move into it failed.
			await fs.promises.rmdir(backupPath(this.webUserHome, additionalBackup)).catch(() => this.logBackup(additionalBackup));
		}
		try {
			await restorePreviousData(this.webUserHome, stage, backup, beforeStep);
			if (interrupted) {
				// The staged data was live while nothing guarded it, so the user
				// can have added files to it. This is the last move, so a missing
				// stage tells recoverReplacement() that everything is back.
				await beforeStep('keep');
				const kept = await moveStageToBackup(this.webUserHome, stage, this.now());
				this.logService.info(`Kept the data of an undone serve-web replacement in ${backupPath(this.webUserHome, kept)}.`);
			}
			await beforeStep('discard');
			await this.discardClaim();
		} catch (undoError) {
			return new HucodeWebUserDataReplacementError(false, undoError, error);
		}
		await this.removeEmptiedBackup(backup);
		return new HucodeWebUserDataReplacementError(true, error);
	}

	/** Removes the backup folder of an undone replacement. Anything that is still in there makes this fail. */
	private async removeEmptiedBackup(backup: string | undefined): Promise<void> {
		if (backup) {
			await fs.promises.rmdir(backupPath(this.webUserHome, backup)).catch(error => this.logService.warn('Unable to remove an unused serve-web backup folder.', error));
		}
	}

	/**
	 * Settles a replacement that a crash or a failed undo left unfinished. Runs
	 * during initialization, which every server and storage operation awaits, so
	 * it needs neither queue and must not wait for one.
	 */
	private async recoverReplacement(): Promise<void> {
		let manifest: HucodeWebUserDataManifest | undefined;
		try {
			manifest = await this.readManifest();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code) {
				// The file could not be read, so it may describe a replacement.
				throw error;
			}
			return; // Corrupt, which the operations that need it report.
		}
		if (manifest?.state !== 'committing') {
			return;
		}
		if (await inspectEntry(join(this.stagingHome, manifest.lease!.owner)) === 'absent') {
			// An undo stopped after its last move. Only the manifest is left.
			await this.discardClaim();
			await this.removeEmptiedBackup(manifest.backup);
			await this.reloadCatalog();
			return;
		}
		let replaced = true;
		try {
			await this.settleReplacement(manifest);
		} catch (error) {
			if (!(error instanceof HucodeWebUserDataReplacementError) || !error.undone) {
				throw error;
			}
			replaced = false;
			this.logService.warn('Undid an interrupted replacement of the serve-web user data.', error.cause);
		}
		await this.reloadCatalog();
		if (replaced) {
			this.storageHost!.reportStateReplaced();
		}
	}

	/**
	 * Sets up a server for a browser without data of its own. User data that is
	 * already on the server stays in place and becomes the active data.
	 */
	private async initialize(): Promise<{ committed: boolean; generation: number; profiles?: readonly IUserDataProfile[] }> {
		await this.recoverExpiredLease();
		const current = await this.readManifest();
		if (current) {
			if (current.state === 'ready') {
				await this.profilesService!.ensureCatalogReady();
			}
			return { committed: false, generation: current.generation, profiles: current.state === 'ready' ? this.profilesService!.profiles : undefined };
		}
		const generation = 1;
		// Every step can be repeated, so a crash before the manifest is
		// published only means that setup runs again.
		await this.storageHost!.runWithStateClosed(async () => {
			await fs.promises.mkdir(this.userHome, { recursive: true, mode: 0o700 });
			await fs.promises.mkdir(this.stateHome, { recursive: true, mode: 0o700 });
			let backup: string | undefined;
			await this.profilesService!.adoptCatalog(async relativePath => {
				backup ??= await this.reserveBackupFolder();
				await moveToBackup(this.webUserHome, backup, relativePath);
				this.logService.warn(`Moved serve-web user data that setup could not keep in place to ${backupPath(this.webUserHome, backup, relativePath)}.`);
			}, async relativePath => {
				backup ??= await this.reserveBackupFolder();
				await copyLinkToBackup(this.webUserHome, backup, relativePath);
				this.logService.info(`Copied a serve-web user data link that setup replaces to ${backupPath(this.webUserHome, backup, relativePath)}.`);
			});
			await this.writeManifest({
				version: MANIFEST_VERSION,
				state: 'ready',
				generation,
				createdAt: new Date().toISOString(),
			});
			await this.removeStage();
			await this.reloadCatalog();
		});
		await this.profilesService!.ensureCatalogReady();
		return { committed: true, generation, profiles: this.profilesService!.profiles };
	}

	/** Reloads the catalog. A failure is reported by the next operation that needs the catalog. */
	private async reloadCatalog(): Promise<void> {
		await this.profilesService!.reload().catch(() => undefined);
	}

	private reserveBackupFolder(): Promise<string> {
		return reserveBackupFolder(this.webUserHome, this.now());
	}

	/** Returns to the uninitialized state. Removing the manifest is the step that decides it. */
	private async discardClaim(): Promise<void> {
		await fs.promises.rm(this.manifestPath, { force: true });
		await this.removeStage();
	}

	/** Removes staged uploads. Leftovers are harmless, because the next claim removes them. */
	private async removeStage(): Promise<void> {
		await fs.promises.rm(this.stagingHome, { recursive: true, force: true })
			.catch(error => this.logService.warn('Unable to remove staged serve-web user data.', error));
	}

	private async reset(): Promise<{ reset: true; generation: number; profiles: readonly IUserDataProfile[] }> {
		const manifest = await this.readManifest();
		if (manifest?.state !== 'ready') {
			throw new HucodeWebUserDataRequestError('Server user data must be initialized before it can be reset.');
		}
		await this.profilesService!.ensureCatalogReady();
		await this.storageHost!.reset();
		await fs.promises.rm(this.userHome, { recursive: true, force: true });
		await fs.promises.mkdir(this.userHome, { recursive: true, mode: 0o700 });
		await this.profilesService!.importCatalog({ profiles: [], associations: {} });
		const generation = manifest.generation + 1;
		await this.writeManifest({
			version: MANIFEST_VERSION,
			state: 'ready',
			generation,
			createdAt: manifest.createdAt,
			lastMigrationAt: manifest.lastMigrationAt,
		});
		return { reset: true, generation, profiles: this.profilesService!.profiles };
	}

	private async assertLease(owner: unknown, generation: unknown): Promise<HucodeWebUserDataManifest> {
		const manifest = await this.readManifest();
		if (manifest?.state !== 'staging' || typeof owner !== 'string' || owner !== manifest.lease?.owner || generation !== manifest.generation) {
			throw new HucodeWebUserDataRequestError('Migration lease or generation does not match.');
		}
		if (manifest.lease.expiresAt <= this.now()) {
			throw new HucodeWebUserDataRequestError('Migration lease has expired.');
		}
		return manifest;
	}

	private async recoverExpiredLease(): Promise<void> {
		const manifest = await this.readManifest();
		if (manifest?.state !== 'staging' || (manifest.lease?.expiresAt ?? 0) > this.now()) {
			return;
		}
		await this.discardClaim();
	}

	/**
	 * Reads the manifest. Callers run inside queueOperation, which serializes
	 * every manifest reader and writer, or during the initialization that
	 * queueOperation awaits.
	 */
	private async readManifest(): Promise<HucodeWebUserDataManifest | undefined> {
		try {
			const manifest = JSON.parse(await fs.promises.readFile(this.manifestPath, 'utf8')) as HucodeWebUserDataManifest;
			if (manifest.version !== MANIFEST_VERSION || !['staging', 'committing', 'ready'].includes(manifest.state) || !Number.isSafeInteger(manifest.generation)) {
				throw new Error('Unsupported or corrupt serve-web user-data manifest.');
			}
			// Settling moves data to and from the folders with these names.
			if (manifest.state === 'committing' && (!isSafePathSegment(manifest.lease?.owner) || (manifest.backup !== undefined && !isSafePathSegment(manifest.backup)))) {
				throw new Error('Unsupported or corrupt serve-web user-data manifest.');
			}
			return manifest;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
				return undefined;
			}
			throw error;
		}
	}

	private async writeManifest(manifest: HucodeWebUserDataManifest): Promise<void> {
		await fs.promises.mkdir(this.webUserHome, { recursive: true, mode: 0o700 });
		await replaceFile(this.manifestPath, JSON.stringify(manifest, undefined, 2));
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private get leaseMs(): number {
		return this.options.leaseMs ?? DEFAULT_LEASE_MS;
	}
}

interface OpenWebUserHandle<TContext> {
	/** The number that the client uses for this handle. */
	readonly handle: number;
	/** The number that the provider uses, which is the file descriptor. */
	readonly descriptor: number;
	readonly resource: URI;
	readonly owner: TContext;
	closePromise: Promise<void> | undefined;
}

/** Shared by every channel, so that no managed handle is issued twice in this process. */
let nextManagedHandle = FIRST_MANAGED_HANDLE;

class HucodeWebUserDataFileSystemChannel<TContext> implements IHucodeWebUserDataFileSystemChannel<TContext> {
	// Setup closes handles that clients still hold, and the operating system
	// reuses the descriptor of a closed file. Clients therefore get a number
	// that is never reused, so that a late request cannot reach another file.
	private readonly handles = new Map<number, OpenWebUserHandle<TContext>>();
	/** The managed handles whose descriptor is open. Clients never learn those numbers and must not use them. */
	private readonly handlesByDescriptor = new Map<number, OpenWebUserHandle<TContext>>();
	private readonly handlesByOwner = new Map<TContext, Set<OpenWebUserHandle<TContext>>>();

	constructor(
		private readonly channel: IServerChannel<TContext>,
		private readonly getUriTransformer: (context: TContext) => IURITransformer,
		private readonly isManagedResource: (resource: URI) => boolean,
		private readonly runOperation: <T>(resources: readonly URI[], operation: () => Promise<T>) => Promise<T>,
		private readonly queueCleanup: (operation: () => Promise<void>) => Promise<void>,
	) { }

	listen<T>(context: TContext, event: string, arg?: unknown): Event<T> {
		return this.channel.listen(context, event, arg);
	}

	releaseConnection(context: TContext): Promise<void> {
		return this.queueCleanup(async () => {
			await this.closeEntries(
				[...this.handlesByOwner.get(context) ?? []],
				'Unable to release disconnected WebUser file handles.',
			);
		});
	}

	closeTrackedHandles(): Promise<void> {
		return this.closeEntries(
			[...this.handles.values()],
			'Unable to close tracked WebUser file handles.',
		);
	}

	call<T>(context: TContext, command: string, arg?: unknown, cancellationToken?: CancellationToken): Promise<T> {
		const args = (arg ?? []) as unknown[];
		const invoke = () => this.channel.call<T>(context, command, arg, cancellationToken);
		if (command === 'open') {
			const resource = this.transformIncoming(context, args[0] as UriComponents, true);
			return this.runOperation([resource], async () => {
				const descriptor = await this.channel.call<number>(context, command, arg, cancellationToken);
				if (!this.isManagedResource(resource)) {
					// Whichever managed file had this descriptor is closed by now.
					this.handlesByDescriptor.delete(descriptor);
					return descriptor as T;
				}
				const entry: OpenWebUserHandle<TContext> = { handle: nextManagedHandle++, descriptor, resource, owner: context, closePromise: undefined };
				this.handles.set(entry.handle, entry);
				this.handlesByDescriptor.set(descriptor, entry);
				let ownerHandles = this.handlesByOwner.get(context);
				if (!ownerHandles) {
					ownerHandles = new Set();
					this.handlesByOwner.set(context, ownerHandles);
				}
				ownerHandles.add(entry);
				return entry.handle as T;
			});
		}
		if (command === 'close') {
			const handle = args[0] as number;
			const entry = this.handles.get(handle);
			if (!entry) {
				return this.isUnmanagedHandle(handle) ? invoke() : Promise.reject(this.createUnavailableHandleError());
			}
			if (entry.owner !== context) {
				return Promise.reject(this.createUnavailableHandleError());
			}
			return this.runOperation([entry.resource], () => this.closeEntry(entry)) as Promise<T>;
		}
		if (command === 'read' || command === 'write') {
			const handle = args[0] as number;
			const entry = this.handles.get(handle);
			if (!entry) {
				return this.isUnmanagedHandle(handle) ? invoke() : Promise.reject(this.createUnavailableHandleError());
			}
			if (entry.owner !== context) {
				return Promise.reject(this.createUnavailableHandleError());
			}
			return this.runOperation([entry.resource], () => {
				if (entry.closePromise) {
					return Promise.reject(this.createUnavailableHandleError());
				}
				return this.channel.call<T>(context, command, [entry.descriptor, ...args.slice(1)], cancellationToken);
			});
		}
		return this.runOperation(this.getResources(context, command, args), invoke);
	}

	private closeEntry(entry: OpenWebUserHandle<TContext>): Promise<void> {
		if (entry.closePromise) {
			return entry.closePromise;
		}
		if (this.handles.get(entry.handle) === entry) {
			this.handles.delete(entry.handle);
		}
		const ownerHandles = this.handlesByOwner.get(entry.owner);
		ownerHandles?.delete(entry);
		if (ownerHandles?.size === 0) {
			this.handlesByOwner.delete(entry.owner);
		}
		entry.closePromise = Promise.resolve().then(() => this.channel.call<void>(entry.owner, 'close', [entry.descriptor])).finally(() => {
			// The descriptor can already belong to a file that was opened since.
			if (this.handlesByDescriptor.get(entry.descriptor) === entry) {
				this.handlesByDescriptor.delete(entry.descriptor);
			}
		});
		return entry.closePromise;
	}

	/** Returns whether a number that is not in {@link handles} can belong to a file outside the WebUser directory. */
	private isUnmanagedHandle(handle: number): boolean {
		return handle < FIRST_MANAGED_HANDLE && !this.handlesByDescriptor.has(handle);
	}

	private async closeEntries(entries: readonly OpenWebUserHandle<TContext>[], message: string): Promise<void> {
		const results = await Promise.allSettled(entries.map(entry => this.closeEntry(entry)));
		const errors: unknown[] = [];
		for (let index = 0; index < results.length; index++) {
			const result = results[index];
			if (result.status === 'rejected') {
				errors.push(new AggregateError([result.reason], `Unable to close WebUser file handle ${entries[index].handle}.`));
			}
		}
		if (errors.length > 0) {
			throw new AggregateError(errors, message);
		}
	}

	private createUnavailableHandleError(): Error {
		return createFileSystemProviderError('WebUser file handle is unavailable.', FileSystemProviderErrorCode.Unknown);
	}

	private getResources(context: TContext, command: string, args: readonly unknown[]): readonly URI[] {
		const transform = (index: number, supportVSCodeResource = false) => this.transformIncoming(context, args[index] as UriComponents, supportVSCodeResource);
		switch (command) {
			case 'stat':
			case 'realpath':
			case 'readFile': return [transform(0, true)];
			case 'readdir':
			case 'writeFile':
			case 'mkdir':
			case 'delete': return [transform(0)];
			case 'rename':
			case 'renameFileAtomic':
			case 'copy':
			case 'cloneFile': return [transform(0), transform(1)];
			case 'watch': return [transform(2)];
			default: return [];
		}
	}

	private transformIncoming(context: TContext, resource: UriComponents, supportVSCodeResource = false): URI {
		if (supportVSCodeResource && resource.path === '/vscode-resource' && resource.query) {
			const requestResourcePath = JSON.parse(resource.query).requestResourcePath;
			return URI.from({ scheme: 'file', path: requestResourcePath });
		}
		return URI.revive(this.getUriTransformer(context).transformIncoming(resource));
	}
}

class HucodeWebUserDataServerClosingError extends Error {
	constructor() {
		super('Serve-web user-data server is shutting down.');
	}
}

class HucodeWebUserDataRequestError extends Error { }

/** Reports a failed replacement of the server's user data. The message reaches the browser, so it names no path. */
class HucodeWebUserDataReplacementError extends Error {
	constructor(
		/** Whether the previous data is back in place. */
		readonly undone: boolean,
		error: unknown,
		/** The failure that the attempt to undo followed, when that failed too. */
		originalError?: unknown,
	) {
		const code = (error as NodeJS.ErrnoException).code;
		const detail = code ? ` (${code})` : '';
		super(
			undone
				? `Unable to replace the server's user data${detail}. The server's data was not changed. The server log has the details.`
				: `Unable to finish replacing the server's user data${detail}. Nothing was deleted. The server log has the details. Fix the problem on the server, then retry.`,
			{ cause: originalError === undefined ? error : new AggregateError([error, originalError], 'Replacing and restoring serve-web user data both failed.') },
		);
	}
}

function validateMigratedFilePath(path: string): string {
	if (typeof path !== 'string' || !path.startsWith('/User/')) {
		throw new HucodeWebUserDataRequestError('Migrated user-data file is outside /User.');
	}
	return path.slice('/User/'.length);
}

function confinedJoin(root: string, relative: string): string {
	const target = normalize(join(root, relative));
	const normalizedRoot = normalize(root);
	if (target !== normalizedRoot && !target.startsWith(`${normalizedRoot}/`) && !target.startsWith(`${normalizedRoot}\\`)) {
		throw new HucodeWebUserDataRequestError('User-data path escapes the server namespace.');
	}
	return target;
}

function resolveMigratedStatePath(root: string, id: string, profileIds: ReadonlySet<string>): string {
	if (typeof id !== 'string' || !id || id.length > 4096 || id.includes('\0')) {
		throw new HucodeWebUserDataRequestError('Invalid migrated workspace state identifier.');
	}
	if (id === 'global') { return join(root, 'application', 'state.vscdb'); }
	if (id === 'global-shared') { return join(root, 'application-shared', 'state.vscdb'); }
	if (id.startsWith('global-')) {
		const profileId = id.slice('global-'.length);
		if (!profileIds.has(profileId)) { throw new HucodeWebUserDataRequestError('Migration references an unknown profile.'); }
		return join(root, 'profiles', profileId, 'state.vscdb');
	}
	const digest = createHash('sha256').update(id).digest('hex');
	return join(root, 'workspaces', digest, 'state.vscdb');
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.byteLength;
		if (size > MAX_BODY_BYTES) { throw new HucodeWebUserDataRequestError('User-data migration payload is too large.'); }
		chunks.push(buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
	} catch {
		throw new HucodeWebUserDataRequestError('Invalid JSON request body.');
	}
}

function respondJson(res: http.ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
	res.end(JSON.stringify(value));
}

function holdResponseLease(res: http.ServerResponse, lease: IDisposable | undefined): () => void {
	if (!lease) {
		return () => undefined;
	}
	if (typeof res.on !== 'function' || typeof res.removeListener !== 'function') {
		return () => lease.dispose();
	}
	let released = false;
	const release = () => {
		if (released) {
			return;
		}
		released = true;
		res.removeListener('finish', release);
		res.removeListener('close', release);
		res.removeListener('error', release);
		lease.dispose();
	};
	res.on('finish', release);
	res.on('close', release);
	res.on('error', release);
	return () => undefined;
}

function hasJsonContentType(headers: http.IncomingHttpHeaders | undefined): boolean {
	const contentType = headers?.['content-type'];
	return typeof contentType === 'string' && contentType.split(';')[0].trim().toLowerCase() === 'application/json';
}
