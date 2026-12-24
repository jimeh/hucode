/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../base/browser/window.js';
import { Emitter, Event } from '../../base/common/event.js';
import { IDisposable } from '../../base/common/lifecycle.js';
import { generateUuid } from '../../base/common/uuid.js';
import { ipcMessagePort, ipcRenderer } from
	'../../base/parts/sandbox/electron-browser/globals.js';

interface IMessageChannelResult {
	nonce: string;
	port: MessagePort;
	source: unknown;
}

/** One cancellable renderer-side MessagePort acquisition. */
export interface IMessagePortAcquisition extends IDisposable {
	readonly promise: Promise<MessagePort | undefined>;
}

/** Tells when the other side of an acquired port closed it. */
export interface IMessagePortLifetime extends IDisposable {
	readonly onDidClose: Event<void>;
	/** Also set when the port closed before anyone listened. */
	readonly closed: boolean;
}

/** Observes the lifetime of a port from now on until it is disposed. */
export function observeMessagePortClose(
	port: Pick<MessagePort, 'addEventListener' | 'removeEventListener'>
): IMessagePortLifetime {
	const closeEmitter = new Emitter<void>();
	let closed = false;
	const onClose = (): void => {
		closed = true;
		closeEmitter.fire();
	};
	port.addEventListener('close', onClose);
	return {
		onDidClose: closeEmitter.event,
		get closed() { return closed; },
		dispose: () => {
			port.removeEventListener('close', onClose);
			closeEmitter.dispose();
		},
	};
}

/** Injectable browser/preload boundary used by focused acquisition tests. */
export interface IMessagePortAcquisitionHost {
	addMessageListener(listener: (event: MessageEvent) => void): void;
	removeMessageListener(listener: (event: MessageEvent) => void): void;
	acquire(responseChannel: string, nonce: string): void;
	cancel(responseChannel: string, nonce: string): void;
	send(requestChannel: string, nonce: string): void;
}

const defaultAcquisitionHost: IMessagePortAcquisitionHost = {
	addMessageListener: listener => mainWindow.addEventListener('message', listener),
	removeMessageListener: listener =>
		mainWindow.removeEventListener('message', listener),
	acquire: (responseChannel, nonce) =>
		ipcMessagePort.acquire(responseChannel, nonce),
	cancel: (responseChannel, nonce) =>
		ipcMessagePort.cancel(responseChannel, nonce),
	send: (requestChannel, nonce) => ipcRenderer.send(requestChannel, nonce),
};

/** Acquires a MessagePort while preserving a denied result as `undefined`. */
export async function acquirePortOrUndefined(
	requestChannel: string | undefined,
	responseChannel: string,
	nonce = generateUuid()
): Promise<MessagePort | undefined> {
	const acquisition = acquirePortOrUndefinedCancellable(
		requestChannel,
		responseChannel,
		nonce
	);
	try {
		return await acquisition.promise;
	} finally {
		acquisition.dispose();
	}
}

/**
 * Starts a MessagePort acquisition whose renderer and preload listeners can be
 * released together. A denial is represented by a matching response without a
 * transferred port.
 */
export function acquirePortOrUndefinedCancellable(
	requestChannel: string | undefined,
	responseChannel: string,
	nonce = generateUuid(),
	host: IMessagePortAcquisitionHost = defaultAcquisitionHost
): IMessagePortAcquisition {
	let settled = false;
	let resolvePromise: (port: MessagePort | undefined) => void;
	const promise = new Promise<MessagePort | undefined>(resolve => {
		resolvePromise = resolve;
	});
	const cleanup = (): void => {
		host.removeMessageListener(onMessage);
		host.cancel(responseChannel, nonce);
	};
	const finish = (port: MessagePort | undefined): void => {
		if (settled) {
			port?.close();
			return;
		}
		settled = true;
		cleanup();
		resolvePromise(port);
	};
	const onMessage = (event: MessageEvent): void => {
		const result: IMessageChannelResult = {
			nonce: event.data,
			port: event.ports[0],
			source: event.source,
		};
		if (result.nonce === nonce && result.source === mainWindow) {
			finish(result.port);
		}
	};

	host.addMessageListener(onMessage);
	try {
		host.acquire(responseChannel, nonce);
		if (typeof requestChannel === 'string') {
			host.send(requestChannel, nonce);
		}
	} catch (error) {
		settled = true;
		cleanup();
		throw error;
	}

	return {
		promise,
		dispose: () => finish(undefined),
	};
}
