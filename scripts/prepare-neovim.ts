// Prepare the pinned Neovim release for development and tests on Linux and macOS, the way
// scripts/prepare-neovim.ps1 does on Windows: download it once, check its SHA256, and unpack
// it into resources/<folder>. Packaged builds are Windows only and use prepare-neovim.ps1.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

export const neovimVersion = '0.11.7';

/** Release archives by platform and architecture, as process.platform and process.arch name them. */
export const neovimReleases: Record<string, { folder: string; sha256: string }> = {
	'linux-x64': {
		folder: 'nvim-linux-x86_64',
		sha256: '38a7c6317f94503841096c00e8fde05ef04b9472fc9d7d62b6e033cecd6f7991'
	},
	'linux-arm64': {
		folder: 'nvim-linux-arm64',
		sha256: '99bb3c53604e83ce18fc0b459e34cf1a5e212f4e5fbe2eb136b3c18092ae9905'
	},
	'darwin-arm64': {
		folder: 'nvim-macos-arm64',
		sha256: '9c84686ce84bbab725ff3d88ca3ac1d6da5a72128b68d9dd8094e34d4049a126'
	},
	'darwin-x64': {
		folder: 'nvim-macos-x86_64',
		sha256: '014649c0c75e188fd70d40f787ee7cb83e7c2926264cd4e72c300d0198922371'
	}
};

async function sha256(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk);
	}
	return hash.digest('hex');
}

const complete = (bundle: string): boolean =>
	existsSync(join(bundle, 'bin/nvim')) && existsSync(join(bundle, 'share/nvim/runtime/doc'));

export async function prepareNeovim(
	root: string,
	platform: string = process.platform,
	arch: string = process.arch
): Promise<string> {
	const release = neovimReleases[`${platform}-${arch}`];
	if (!release) {
		throw new Error(
			`No Neovim release is pinned for ${platform} ${arch}. On Windows, run pnpm prepare:neovim.`
		);
	}
	const resources = join(root, 'resources');
	const bundle = join(resources, release.folder);
	const marker = join(bundle, 'nido-version.txt');
	if (
		existsSync(marker) &&
		(await readFile(marker, 'utf8')).trim() === release.sha256 &&
		complete(bundle)
	) {
		return bundle;
	}
	const downloads = join(root, '.downloads');
	await mkdir(downloads, { recursive: true });
	const archive = join(downloads, `${release.folder}-${neovimVersion}.tar.gz`);
	if (!existsSync(archive)) {
		const url = `https://github.com/neovim/neovim/releases/download/v${neovimVersion}/${release.folder}.tar.gz`;
		const response = await fetch(url);
		if (!response.ok) {
			throw new Error(`Could not download ${url}: ${response.status}`);
		}
		await writeFile(`${archive}.tmp`, Buffer.from(await response.arrayBuffer()));
		await rename(`${archive}.tmp`, archive);
	}
	if ((await sha256(archive)) !== release.sha256) {
		await rm(archive, { force: true });
		throw new Error(`Neovim archive checksum mismatch: ${archive}`);
	}
	const temporary = join(resources, `.nvim-${randomUUID()}`);
	const backup = join(resources, `.nvim-backup-${randomUUID()}`);
	try {
		await mkdir(temporary, { recursive: true });
		execFileSync('tar', ['-xzf', archive, '-C', temporary]);
		const prepared = join(temporary, release.folder);
		if (!complete(prepared)) {
			throw new Error('Neovim archive is missing required editor resources.');
		}
		await writeFile(join(prepared, 'nido-version.txt'), `${release.sha256}\n`);
		if (existsSync(bundle)) {
			await rename(bundle, backup);
		}
		try {
			await rename(prepared, bundle);
		} catch (error) {
			if (existsSync(backup)) {
				await rename(backup, bundle);
			}
			throw error;
		}
		await rm(backup, { recursive: true, force: true });
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
	return bundle;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) {
	void prepareNeovim(dirname(__dirname)).then(
		(bundle) => console.log(`Bundled Neovim ${neovimVersion} in ${bundle}, SHA256 verified.`),
		(error: unknown) => {
			console.error(error instanceof Error ? error.message : error);
			process.exitCode = 1;
		}
	);
}
