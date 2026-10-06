/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { dump, loadAll } from 'js-yaml';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface IPnpmLockfileDocument {
	importers?: Record<string, Record<string, JsonValue>>;
	readonly [key: string]: JsonValue | Record<string, Record<string, JsonValue>> | undefined;
}

/**
 * The YAML documents of a lockfile. pnpm 11 and later write the package manager's own
 * resolution as a separate document before the project's, unless the install root
 * pins no `packageManager`.
 */
type PnpmLockfile = IPnpmLockfileDocument[];

const ROOT = path.join(import.meta.dirname, '../../..');
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const LOCKFILE_NAME = 'pnpm-lock.yaml';
const IMPORTER_DEPENDENCY_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function jsonEquals(first: JsonValue | undefined, second: JsonValue | undefined): boolean {
	return JSON.stringify(first) === JSON.stringify(second);
}

function isRecord(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Seeds regeneration with the base lockfile, minus every importer dependency the PR
 * added or changed, so pnpm resolves those again while keeping the base resolution
 * of everything else.
 */
export function createLockfileRegenerationSeed(base: PnpmLockfile | undefined, submitted: PnpmLockfile): PnpmLockfile | undefined {
	if (!base) {
		return undefined;
	}

	// Match importer dependencies by importer and group, whichever document holds them.
	const submittedDependencies = new Map<string, { [name: string]: JsonValue }>();
	for (const document of submitted) {
		for (const [importerId, importer] of Object.entries(document.importers ?? {})) {
			for (const group of IMPORTER_DEPENDENCY_GROUPS) {
				const dependencies = importer[group];
				if (isRecord(dependencies)) {
					const key = JSON.stringify([importerId, group]);
					submittedDependencies.set(key, { ...submittedDependencies.get(key), ...dependencies });
				}
			}
		}
	}

	const seed = structuredClone(base);
	for (const document of seed) {
		for (const [importerId, importer] of Object.entries(document.importers ?? {})) {
			for (const group of IMPORTER_DEPENDENCY_GROUPS) {
				const dependencies = importer[group];
				if (!isRecord(dependencies)) {
					continue;
				}
				const submittedGroup = submittedDependencies.get(JSON.stringify([importerId, group]));
				for (const name of Object.keys(dependencies)) {
					if (!jsonEquals(dependencies[name], submittedGroup?.[name])) {
						delete dependencies[name];
					}
				}
			}
		}
	}

	return seed;
}

function normalizeForComparison(value: JsonValue, key?: string): JsonValue {
	// Registry mirrors can describe the same tarball with different integrity algorithms (for example, sha1 versus sha512).
	if (key === 'integrity') {
		return '<registry integrity>';
	}
	if (Array.isArray(value)) {
		return value.map(item => normalizeForComparison(item));
	}
	if (isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [childKey, normalizeForComparison(childValue, childKey)]));
	}
	return value;
}

function formatValue(value: JsonValue | undefined): string {
	return value === undefined ? '<missing>' : JSON.stringify(value);
}

export function findLockfileDifferences(expected: PnpmLockfile, submitted: PnpmLockfile, limit = 50): string[] {
	if (expected.length !== submitted.length) {
		return [`expected ${expected.length} YAML documents, submitted ${submitted.length}`];
	}

	const differences: string[] = [];

	function compare(expectedValue: JsonValue | undefined, submittedValue: JsonValue | undefined, propertyPath: string): void {
		if (differences.length >= limit || jsonEquals(expectedValue, submittedValue)) {
			return;
		}
		if (!isRecord(expectedValue) || !isRecord(submittedValue)) {
			differences.push(`${propertyPath}: expected ${formatValue(expectedValue)}, submitted ${formatValue(submittedValue)}`);
			return;
		}

		const keys = new Set([...Object.keys(expectedValue), ...Object.keys(submittedValue)]);
		for (const key of [...keys].sort()) {
			compare(expectedValue[key], submittedValue[key], propertyPath ? `${propertyPath}.${key}` : key);
		}
	}

	expected.forEach((expectedDocument, index) => {
		const documentPath = expected.length > 1 ? `document ${index + 1}` : '';
		compare(normalizeForComparison(expectedDocument as JsonValue), normalizeForComparison(submitted[index] as JsonValue), documentPath);
	});
	return differences;
}

export function parseLockfile(contents: string, filePath: string): PnpmLockfile {
	try {
		const documents = loadAll(contents) as JsonValue[];
		if (documents.length === 0) {
			throw new Error('no YAML documents');
		}
		for (const document of documents) {
			if (!isRecord(document)) {
				throw new Error('a YAML document is not a mapping');
			}
		}
		return documents as PnpmLockfile;
	} catch (error) {
		throw new Error(`Cannot parse ${filePath}: ${error}`);
	}
}

export function serializeLockfile(lockfile: PnpmLockfile): string {
	const documents = lockfile.map(document => dump(document, { lineWidth: -1 }));
	return documents.length === 1 ? documents[0] : documents.map(document => `---\n${document}`).join('\n');
}

function git(...args: string[]): string {
	return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function getBaseLockfile(baseRef: string, relativeLockPath: string): PnpmLockfile | undefined {
	try {
		const contents = git('show', `${baseRef}:${relativeLockPath}`);
		return parseLockfile(contents, `${baseRef}:${relativeLockPath}`);
	} catch {
		return undefined;
	}
}

function regenerateLockfile(lockPath: string, seed: PnpmLockfile | undefined): PnpmLockfile {
	const submittedContents = fs.readFileSync(lockPath, 'utf8');
	try {
		if (seed) {
			fs.writeFileSync(lockPath, serializeLockfile(seed));
		} else {
			fs.rmSync(lockPath);
		}
		execFileSync(PNPM, ['install', '--lockfile-only', '--ignore-scripts'], {
			cwd: path.dirname(lockPath),
			stdio: 'inherit',
			shell: process.platform === 'win32'
		});
		return parseLockfile(fs.readFileSync(lockPath, 'utf8'), lockPath);
	} finally {
		fs.writeFileSync(lockPath, submittedContents);
	}
}

function main(): void {
	const args = process.argv.slice(2);
	const baseRef = args.find(arg => !arg.startsWith('--')) ?? 'origin/main';
	const changedFiles = new Set(git('diff', '--name-only', `${baseRef}...HEAD`).split('\n'));
	if (args.includes('--include-working-tree')) {
		for (const file of git('diff', '--name-only').split('\n')) {
			changedFiles.add(file);
		}
	}
	const changedLockfiles = [...changedFiles].filter(file => file && path.basename(file) === LOCKFILE_NAME);

	if (changedLockfiles.length === 0) {
		console.log(`No changed ${LOCKFILE_NAME} files to validate.`);
		return;
	}

	let failed = false;
	for (const relativeLockPath of changedLockfiles) {
		const lockPath = path.join(ROOT, relativeLockPath);
		if (!fs.existsSync(lockPath)) {
			continue;
		}

		console.log(`Regenerating ${relativeLockPath} with pnpm ${process.env.npm_config_user_agent ?? ''}...`);
		const submitted = parseLockfile(fs.readFileSync(lockPath, 'utf8'), lockPath);
		const seed = createLockfileRegenerationSeed(getBaseLockfile(baseRef, relativeLockPath), submitted);
		const expected = regenerateLockfile(lockPath, seed);
		const differences = findLockfileDifferences(expected, submitted);

		if (differences.length === 0) {
			console.log(`Verified ${relativeLockPath}.`);
			continue;
		}

		failed = true;
		console.error(`\n${relativeLockPath} contains changes that are not produced by the repository's pnpm version:`);
		for (const difference of differences) {
			console.error(`  - ${difference}`);
		}
		console.error(`Regenerate ${relativeLockPath} with the pnpm version pinned in package.json and commit the resulting lockfile.`);
	}

	if (failed) {
		process.exit(1);
	}
}

if (import.meta.filename === process.argv[1]) {
	main();
}
