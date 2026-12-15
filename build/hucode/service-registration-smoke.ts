/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hucode contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Readable } from 'stream';
import { StringDecoder } from 'string_decoder';

// The instantiation service warns with the first form; strict workbenches also
// throw it, and a missing direct dependency throws the second form.
const serviceRegistrationErrorPattern =
	/depends on \S+ which is NOT registered|depends on UNKNOWN service/;
// The same message without Chromium's per-line log prefix, so one failure
// logged many times, as a warning and as a thrown error, reports once.
const serviceRegistrationMessagePattern =
	/(?:\S+ )?depends on (?:\S+ which is NOT registered|UNKNOWN service(?: [^\s"',]+)?)/;

/**
 * Returns whether text reports a service dependency that the instantiation
 * service could not resolve.
 */
export function isServiceRegistrationError(text: string): boolean {
	return serviceRegistrationErrorPattern.test(text);
}

/**
 * Returns the service-registration failure an output line reports, without
 * its log prefix, or `undefined` when the line reports none.
 */
function getServiceRegistrationError(line: string): string | undefined {
	if (!isServiceRegistrationError(line)) {
		return undefined;
	}
	const message = serviceRegistrationMessagePattern.exec(line)?.[0];
	return message?.replace(/\.$/, '') ?? line.trim();
}

/**
 * Returns the unique service-registration failures in the application's
 * renderer console output.
 */
export function findServiceRegistrationErrors(output: string): string[] {
	const errors = new Set<string>();
	for (const line of output.split('\n')) {
		const error = getServiceRegistrationError(line);
		if (error) {
			errors.add(error);
		}
	}
	return [...errors];
}

/**
 * Scans application output line by line for service-registration failures.
 *
 * Each attached stream keeps its own decoder and partial line, so chunk
 * boundaries, split multibyte characters, and interleaved stdout and stderr
 * cannot break or join lines. Matches are kept for the whole run, independent
 * of any capped diagnostics buffer.
 */
export class ServiceRegistrationOutputScanner {
	private readonly foundErrors = new Set<string>();
	private readonly lineListeners = new Set<(line: string) => void>();
	private readonly streamEnds: Promise<void>[] = [];
	private readonly streamFinishers: (() => void)[] = [];

	/**
	 * Unique failure messages in first-seen order.
	 */
	get errors(): readonly string[] {
		return [...this.foundErrors];
	}

	/**
	 * Scans every complete line the stream emits, and its trailing unterminated
	 * line once the stream ends or closes, or the scanner stops.
	 */
	attach(stream: Readable): void {
		const decoder = new StringDecoder('utf8');
		let partialLine = '';
		let ended = false;
		let resolveEnd!: () => void;
		this.streamEnds.push(new Promise<void>(resolve => resolveEnd = resolve));

		const consume = (text: string): void => {
			const lines = (partialLine + text).split('\n');
			partialLine = lines.pop() ?? '';
			for (const line of lines) {
				this.acceptLine(line);
			}
		};
		const onData = (chunk: Buffer | string): void => {
			consume(typeof chunk === 'string' ? chunk : decoder.write(chunk));
		};
		const finish = (): void => {
			if (ended) {
				return;
			}
			ended = true;
			stream.off('data', onData);
			stream.off('end', finish);
			stream.off('close', finish);
			consume(decoder.end());
			if (partialLine) {
				this.acceptLine(partialLine);
				partialLine = '';
			}
			resolveEnd();
		};
		this.streamFinishers.push(finish);

		stream.on('data', onData);
		stream.once('end', finish);
		stream.once('close', finish);
		if (stream.readableEnded || stream.destroyed) {
			finish();
		}
	}

	/**
	 * Stops scanning every stream attached so far, as if each had ended: scans
	 * its pending unterminated line once, ignores its later output, and lets
	 * {@link whenAttachedStreamsEnd} resolve. Streams that already ended are
	 * unaffected, and calling it again does nothing.
	 */
	stop(): void {
		for (const finish of this.streamFinishers) {
			finish();
		}
	}

	/**
	 * Calls the listener with every complete line from any attached stream.
	 * Returns a function that stops delivery.
	 */
	onLine(listener: (line: string) => void): () => void {
		this.lineListeners.add(listener);
		return () => this.lineListeners.delete(listener);
	}

	/**
	 * Resolves once every attached stream, including any attached while
	 * waiting, has ended or closed.
	 */
	async whenAttachedStreamsEnd(): Promise<void> {
		let awaited: number;
		do {
			awaited = this.streamEnds.length;
			await Promise.all(this.streamEnds);
		} while (awaited !== this.streamEnds.length);
	}

	private acceptLine(line: string): void {
		const error = getServiceRegistrationError(line);
		if (error) {
			this.foundErrors.add(error);
		}
		for (const listener of [...this.lineListeners]) {
			listener(line);
		}
	}
}
