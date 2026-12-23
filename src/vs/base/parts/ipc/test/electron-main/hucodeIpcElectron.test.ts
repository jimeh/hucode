/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { EventEmitter } from 'events';
import sinon from 'sinon';
import type { WebContents } from 'electron';
import { VSBuffer } from '../../../../common/buffer.js';
import { Emitter, Event } from '../../../../common/event.js';
import { DisposableStore, IDisposable } from '../../../../common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../test/common/utils.js';
import { IChannel, IPCClient } from '../../common/ipc.js';
import { Server } from '../../electron-main/ipc.electron.js';
import { validatedIpcMain } from '../../electron-main/ipcMain.js';

const serverClients = (Server as unknown as { readonly Clients: ReadonlyMap<number, IDisposable> }).Clients;

/**
 * Stands in for a renderer whose document can be replaced while its web
 * contents, and therefore its sender id, stay the same.
 */
class TestRenderer {

	private static nextId = 1;

	readonly id = TestRenderer.nextId++;
	private readonly documentStore = new DisposableStore();
	private readonly connectionStore = new DisposableStore();
	private onMessage: Emitter<VSBuffer> | undefined;

	private readonly webContents = {
		id: this.id,
		isDestroyed: () => false,
		send: (_channel: string, message: Buffer) => {
			// Deliver asynchronously, as Electron does, to the current document.
			const onMessage = this.onMessage;
			queueMicrotask(() => onMessage?.fire(VSBuffer.wrap(message)));
		},
	} as unknown as WebContents;

	constructor(private readonly ipcMain: EventEmitter) { }

	/** Loads a new document, optionally letting the previous one disconnect. */
	load(options: { readonly disconnect: boolean }): IChannel {
		if (options.disconnect) {
			this.disconnect();
		}
		this.documentStore.clear();

		const onMessage = this.onMessage = this.documentStore.add(new Emitter<VSBuffer>());
		this.sayHello();
		const client = this.documentStore.add(new IPCClient({
			onMessage: onMessage.event,
			send: message => this.ipcMain.emit('vscode:message', { sender: this.webContents }, message.buffer),
		}, 'window:1'));

		return client.getChannel('test');
	}

	/** Starts a connection without the first message that completes it. */
	sayHello(): void {
		this.ipcMain.emit('vscode:hello', { sender: this.webContents });
		// The server drops this handle without disposing it when the renderer
		// disconnects, so release it with the renderer.
		this.connectionStore.add(serverClients.get(this.id)!);
	}

	disconnect(): void {
		this.ipcMain.emit('vscode:disconnect', { sender: this.webContents }, null);
	}

	dispose(): void {
		this.connectionStore.dispose();
		this.documentStore.dispose();
	}
}

suite('Hucode Electron IPC Server', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let ipcMain: EventEmitter;
	let server: Server;
	let serverEvent: Emitter<string>;
	let calls: string[];
	let removedConnections: number;

	setup(() => {
		ipcMain = new EventEmitter();
		sinon.stub(validatedIpcMain, 'on').callsFake((channel, listener) => {
			ipcMain.on(channel, listener);
			return validatedIpcMain;
		});
		sinon.stub(validatedIpcMain, 'removeListener').callsFake((channel, listener) => {
			ipcMain.removeListener(channel, listener);
			return validatedIpcMain;
		});

		calls = [];
		removedConnections = 0;
		serverEvent = store.add(new Emitter<string>());
		server = store.add(new Server());
		store.add(server.onDidRemoveConnection(() => removedConnections++));
		server.registerChannel('test', {
			call: async <T>(_context: string, command: string) => {
				calls.push(command);
				return undefined as T;
			},
			listen: <T>() => serverEvent.event as Event<unknown> as Event<T>,
		});
	});

	teardown(() => sinon.restore());

	for (const disconnect of [false, true]) {
		test(`serves only the current document after reloads ${disconnect ? 'with' : 'without'} a disconnect`, async () => {
			const renderer = store.add(new TestRenderer(ipcMain));
			renderer.load({ disconnect: false });

			for (let reload = 1; reload <= 3; reload++) {
				const channel = renderer.load({ disconnect });

				const received: string[] = [];
				const listener = channel.listen<string>('read')(chunk => received.push(chunk));
				calls = [];
				await channel.call(`before ${reload}`);
				serverEvent.fire(`chunk ${reload}`);
				// Replies arrive in order, so every copy of the chunk precedes this one.
				await channel.call(`after ${reload}`);
				listener.dispose();

				assert.deepStrictEqual(
					{ connections: server.connections.length, removedConnections, calls, received },
					{ connections: 1, removedConnections: reload, calls: [`before ${reload}`, `after ${reload}`], received: [`chunk ${reload}`] }
				);
			}
		});
	}

	test('ignores a document that ended before its first message', async () => {
		const renderer = store.add(new TestRenderer(ipcMain));
		renderer.sayHello();

		await renderer.load({ disconnect: false }).call('call');

		assert.deepStrictEqual(
			{ connections: server.connections.length, calls },
			{ connections: 1, calls: ['call'] }
		);
	});

	test('reloading one renderer keeps the connection of another', async () => {
		const reloaded = store.add(new TestRenderer(ipcMain));
		const other = store.add(new TestRenderer(ipcMain));
		reloaded.load({ disconnect: false });
		const otherChannel = other.load({ disconnect: false });

		reloaded.load({ disconnect: false });
		await otherChannel.call('other');

		assert.deepStrictEqual(
			{ connections: server.connections.length, removedConnections, calls },
			{ connections: 2, removedConnections: 1, calls: ['other'] }
		);
	});

	test('forgets a renderer that disconnected after a reload', () => {
		const countListeners = () => ['vscode:hello', 'vscode:message', 'vscode:disconnect'].map(channel => ipcMain.listenerCount(channel));
		const before = countListeners();
		const renderer = store.add(new TestRenderer(ipcMain));
		renderer.load({ disconnect: false });
		renderer.load({ disconnect: false });

		renderer.disconnect();

		assert.deepStrictEqual({ connections: server.connections, tracked: serverClients.has(renderer.id), listeners: countListeners() }, { connections: [], tracked: false, listeners: before });
	});
});
