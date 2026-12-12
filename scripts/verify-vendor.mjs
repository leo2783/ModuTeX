import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import process from 'node:process';

import {
	downloadVerifiedArtifact,
	importVerifiedArchive,
	VendorVerificationError,
	verifyArchiveDirectory,
	verifyCachedArtifact
} from './vendor/vendor-artifact.mjs';
import { validateVendorManifest } from './vendor/vendor-manifest.mjs';

const root = resolve(import.meta.dirname, '..');
const manifestPath = resolve(root, 'vendor', 'vendor-lock.json');

export const verifyRetainedVendor = async (repositoryRoot = root) => {
	// Validate the exact reviewed manifest before touching the retained installation.
	const manifest = validateVendorManifest(JSON.parse(await readFile(resolve(repositoryRoot, 'vendor', 'vendor-lock.json'), 'utf8')));
	if (manifest.artifacts['tectonic-windows-x64'].notice !== 'vendor/notices/TECTONIC-NOTICE.md') {
		throw new VendorVerificationError('tectonic-windows-x64: reviewed notice path mismatch');
	}
	let tectonic;
	try {
		const { verifyTectonicInstallation } = await import('./vendor/tectonic-vendor.mjs');
		tectonic = await verifyTectonicInstallation(repositoryRoot);
	} catch (error) {
		throw new VendorVerificationError(error?.name === 'TectonicVendorError' ? error.message : 'tectonic: retained validator unavailable');
	}
	return [
		{
			status: 'verified',
			artifact: 'tectonic-windows-x64',
			source: 'retained-installation',
			version: manifest.artifacts['tectonic-windows-x64'].version,
			archiveSha256: manifest.artifacts['tectonic-windows-x64'].sha256,
			archiveEvidence: 'reviewed-manifest',
			installation: tectonic
		}
	];
};

const parseArguments = (arguments_) => {
	const options = { download: false };
	for (let index = 0; index < arguments_.length; index += 1) {
		const argument = arguments_[index];
		if (argument === '--download') {
			if (options.download) throw new VendorVerificationError('duplicate --download option');
			options.download = true;
			continue;
		}
		if (!['--archive-dir', '--cache-dir', '--artifact'].includes(argument)) {
			throw new VendorVerificationError('unknown command-line option');
		}
		const value = arguments_[index + 1];
		if (!value || value.startsWith('--')) throw new VendorVerificationError(`${argument} requires a value`);
		const key = argument === '--archive-dir' ? 'archiveDirectory' : argument === '--cache-dir' ? 'cacheDirectory' : 'artifact';
		if (options[key]) throw new VendorVerificationError(`duplicate ${argument} option`);
		options[key] = value;
		index += 1;
	}
	if (!options.archiveDirectory && !options.cacheDirectory) {
		throw new VendorVerificationError('at least one verification directory is required');
	}
	if (options.download && !options.cacheDirectory) {
		throw new VendorVerificationError('--download requires --cache-dir');
	}
	if (options.download && options.archiveDirectory) {
		throw new VendorVerificationError('--download cannot be combined with --archive-dir');
	}
	return options;
};

const publicResult = (artifact, entry, result) => ({
	status: 'verified',
	artifact,
	version: entry.version,
	archive: entry.archive,
	sha256: result.sha256,
	source: result.source,
	provenanceSource: result.provenanceSource,
	provenance: entry.provenance
});

const run = async () => {
	if (process.argv.length === 2) {
		for (const report of await verifyRetainedVendor()) console.log(JSON.stringify(report));
		return;
	}
	const options = parseArguments(process.argv.slice(2));
	const manifest = validateVendorManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
	const artifacts = options.artifact ? [options.artifact] : Object.keys(manifest.artifacts).sort();
	for (const artifact of artifacts) {
		const entry = manifest.artifacts[artifact];
		if (!entry) throw new VendorVerificationError('unknown artifact identifier');
		let result;
		if (options.archiveDirectory && options.cacheDirectory) {
			result = await importVerifiedArchive(artifact, entry, options.archiveDirectory, options.cacheDirectory);
		} else if (options.archiveDirectory) {
			result = await verifyArchiveDirectory(artifact, entry, options.archiveDirectory);
		} else if (options.download) {
			result = await downloadVerifiedArtifact(artifact, entry, options.cacheDirectory);
		} else {
			result = await verifyCachedArtifact(artifact, entry, options.cacheDirectory);
		}
		console.log(JSON.stringify(publicResult(artifact, entry, result)));
	}
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
	try {
		await run();
	} catch (error) {
		const message = error instanceof VendorVerificationError ? error.message : 'unexpected vendor verification failure';
		console.error(`Vendor verification failed: ${message}`);
		process.exitCode = 1;
	}
}
