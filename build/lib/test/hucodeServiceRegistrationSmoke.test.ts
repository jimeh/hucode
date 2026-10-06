/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { once } from 'events';
import { suite, test } from 'node:test';
import { PassThrough } from 'stream';
import {
	findServiceRegistrationErrors,
	ServiceRegistrationOutputScanner,
} from '../../hucode/service-registration-smoke.ts';

const notRegistered =
	'[createInstance] Foo depends on IBarService which is NOT registered.';
const unknownService =
	'Unable to create workbench contribution \'baz\'. ' +
	'Error: [createInstance] Baz depends on UNKNOWN service ' +
	'IQuxService.';
const notRegisteredError = 'Foo depends on IBarService which is NOT registered';
const unknownServiceError = 'Baz depends on UNKNOWN service IQuxService';

function createScanner(streamCount: number): {
	readonly scanner: ServiceRegistrationOutputScanner;
	readonly streams: PassThrough[];
	readonly lines: string[];
} {
	const scanner = new ServiceRegistrationOutputScanner();
	const streams = Array.from({ length: streamCount }, () => new PassThrough());
	const lines: string[] = [];
	scanner.onLine(line => lines.push(line));
	for (const stream of streams) {
		scanner.attach(stream);
	}
	return { scanner, streams, lines };
}

async function endAll(
	scanner: ServiceRegistrationOutputScanner,
	streams: readonly PassThrough[]
): Promise<void> {
	for (const stream of streams) {
		stream.end();
	}
	await scanner.whenAttachedStreamsEnd();
}

suite('Hucode service registration smoke output', () => {
	test('finds both message forms as unique messages', () => {
		assert.deepStrictEqual(findServiceRegistrationErrors([
			`  ${notRegistered}  `,
			'unrelated output',
			unknownService,
			notRegistered,
		].join('\n')), [notRegisteredError, unknownServiceError]);
	});

	test('reports one message for repeated Chromium console lines', () => {
		assert.deepStrictEqual(findServiceRegistrationErrors([
			'[1:1215/012954.775370:INFO:CONSOLE:288] "[createInstance] ' +
			'Foo depends on IBarService which is NOT registered.", source: a.js (288)',
			'[1:1215/012954.778577:INFO:CONSOLE:116] "%c  ERR color: #f33 Error: ' +
			'[createInstance] Foo depends on IBarService which is NOT registered.", ' +
			'source: log.js (116)',
			'[1:1215/012954.046217:INFO:CONSOLE:116] "%c  ERR color: #f33 Error: ' +
			'[createInstance] Baz depends on UNKNOWN service IQuxService.", ' +
			'source: log.js (116)',
		].join('\n')), [notRegisteredError, unknownServiceError]);
	});

	test('joins a line split across chunks', async () => {
		const { scanner, streams, lines } = createScanner(1);
		streams[0].write(notRegistered.slice(0, 20));
		streams[0].write(`${notRegistered.slice(20)}\nnext\n`);
		await endAll(scanner, streams);

		assert.deepStrictEqual(
			{ lines, errors: scanner.errors },
			{ lines: [notRegistered, 'next'], errors: [notRegisteredError] }
		);
	});

	test('decodes a multibyte character split across buffers', async () => {
		const { scanner, streams, lines } = createScanner(1);
		const bytes = Buffer.from('café ✓\n', 'utf8');
		const splitAt = bytes.indexOf(0xe2) + 1;
		streams[0].write(bytes.subarray(0, splitAt));
		streams[0].write(bytes.subarray(splitAt));
		await endAll(scanner, streams);

		assert.deepStrictEqual(lines, ['café ✓']);
	});

	test('keeps partial lines from interleaved streams apart', async () => {
		const { scanner, streams, lines } = createScanner(2);
		const [stdout, stderr] = streams;
		stdout.write('[createInstance] Foo depends on IBarService ');
		stderr.write('stderr ');
		stdout.write('which is NOT registered.\n');
		stderr.write('line\n');
		await endAll(scanner, streams);

		assert.deepStrictEqual(
			{ lines, errors: scanner.errors },
			{
				lines: [notRegistered, 'stderr line'],
				errors: [notRegisteredError],
			}
		);
	});

	test('flushes trailing unterminated lines when streams end', async () => {
		const { scanner, streams, lines } = createScanner(2);
		streams[0].write(`first\n${notRegistered}`);
		streams[1].write(unknownService);
		await endAll(scanner, streams);

		assert.deepStrictEqual(
			{ lines, errors: scanner.errors },
			{
				lines: ['first', notRegistered, unknownService],
				errors: [notRegisteredError, unknownServiceError],
			}
		);
	});

	test('stop scans a pending match and ignores later output', async () => {
		const { scanner, streams, lines } = createScanner(1);
		const [stream] = streams;
		const partialDelivered = once(stream, 'data');
		stream.write(notRegistered);
		await partialDelivered;

		scanner.stop();
		assert.deepStrictEqual(scanner.errors, [notRegisteredError]);
		await scanner.whenAttachedStreamsEnd();

		const ended = once(stream, 'end');
		stream.resume();
		stream.end(`\n${unknownService}\n`);
		await ended;
		assert.deepStrictEqual(
			{ lines, errors: scanner.errors },
			{ lines: [notRegistered], errors: [notRegisteredError] }
		);
	});

	test('flushes the trailing line of a stream closed without end',
		async () => {
			const { scanner, streams, lines } = createScanner(1);
			const [stream] = streams;
			const partialDelivered = once(stream, 'data');
			stream.write(`first\n${notRegistered}`);
			await partialDelivered;
			stream.destroy();
			await scanner.whenAttachedStreamsEnd();

			assert.deepStrictEqual(
				{ lines, errors: scanner.errors, ended: stream.readableEnded },
				{
					lines: ['first', notRegistered],
					errors: [notRegisteredError],
					ended: false,
				}
			);
		}
	);

	test('reports unique matches in first-seen order', async () => {
		const { scanner, streams } = createScanner(1);
		streams[0].write([
			unknownService,
			'ordinary output',
			`  ${notRegistered}`,
			unknownService,
			notRegistered,
			'depends on IBarService which is registered',
			'',
		].join('\n'));
		await endAll(scanner, streams);

		assert.deepStrictEqual(
			scanner.errors,
			[unknownServiceError, notRegisteredError]
		);
	});

	test('reports a match after more than 64 KiB of other output', async () => {
		const { scanner, streams } = createScanner(1);
		streams[0].write(`${notRegistered}\n`);
		streams[0].write(`${'x'.repeat(1023)}\n`.repeat(80));
		await endAll(scanner, streams);

		assert.deepStrictEqual(scanner.errors, [notRegisteredError]);
	});

	test('stops delivering lines to a disposed listener', async () => {
		const { scanner, streams } = createScanner(1);
		const received: string[] = [];
		let firstLineDelivered!: () => void;
		const firstLine = new Promise<void>(resolve => {
			firstLineDelivered = resolve;
		});
		const dispose = scanner.onLine(line => {
			received.push(line);
			firstLineDelivered();
		});
		streams[0].write('before\n');
		await firstLine;
		dispose();
		streams[0].write('after\n');
		await endAll(scanner, streams);

		assert.deepStrictEqual(received, ['before']);
	});
});
