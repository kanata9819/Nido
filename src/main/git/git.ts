import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
	GitBlameInfo,
	GitChange,
	GitStatus,
	GitCommitEntry,
	GitBranchEntry,
	GitWorktreeEntry,
	GitRemoteAction,
	GitRemoteInfo,
	GitStashEntry,
	GitSyncState
} from '../../shared/types';
import { editorPath, hostPath, parseWslPath, relativeToRoot, wslHostPath } from '../../shared/wsl';
import { gitInvocation } from './gitProcess';

// Git commands for the Git panel and Git browser. Every command runs the git executable, or
// git inside WSL for a WSL workspace, and returns parsed results.
const exec = promisify(execFile);
// The preview parser needs the leading space on unchanged blank lines in a unified diff.
const diffConfig = ['-c', 'diff.suppressBlankEmpty=false'];
const knownWorkTrees = new Map<string, { config: string; root: string; checked: number }>();

/** The top folder of the repository containing `cwd`. */
export async function gitRoot(cwd: string): Promise<string> {
	const remote = parseWslPath(cwd);
	const output = await git(cwd, ['rev-parse', '--show-toplevel']);
	// Remove Git's line ending without dropping whitespace in the directory name.
	const root = output.replace(!remote && process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
	return remote ? wslHostPath(remote.distribution, root) : root;
}

/** Reuse a verified native repository root while its Git configuration stays current. */
export async function gitWorkTreeRoot(cwd: string): Promise<string> {
	if (
		parseWslPath(cwd) ||
		process.env.GIT_DIR ||
		process.env.GIT_WORK_TREE ||
		process.env.GIT_COMMON_DIR
	) {
		return gitRoot(cwd);
	}
	// Linked worktrees, nested workspace folders and non-Git folders still use Git discovery.
	const dotGit = join(cwd, '.git');
	const info = await stat(join(dotGit, 'config')).catch(() => undefined);
	if (!info?.isFile()) {
		return gitRoot(cwd);
	}
	const overrides = Object.entries(process.env).filter(([name]) =>
		name.startsWith('GIT_CONFIG_')
	);
	const environment = createHash('sha256').update(JSON.stringify(overrides)).digest('hex');
	const config = `${info.ino}:${info.ctimeMs}:${info.mtimeMs}:${info.size}:${environment}`;
	const cached = knownWorkTrees.get(cwd);
	if (cached?.config === config && Date.now() - cached.checked < 60_000) {
		return cached.root;
	}
	const root = await gitRoot(cwd);
	knownWorkTrees.delete(cwd);
	knownWorkTrees.set(cwd, { config, root, checked: Date.now() });
	if (knownWorkTrees.size > 64) {
		knownWorkTrees.delete(knownWorkTrees.keys().next().value!);
	}
	return root;
}

/** One page and the total for `anchor` (the first page's HEAD), or the current HEAD. */
export async function gitHistory(
	cwd: string,
	skip: number,
	anchor?: string
): Promise<{ commits: GitCommitEntry[]; total: number }> {
	if (!Number.isSafeInteger(skip) || skip < 0) {
		throw new Error('Invalid history offset.');
	}
	// An unborn repository has no commits, but other Git errors must still be reported.
	const headRequest =
		anchor === undefined
			? git(cwd, ['rev-parse', '--verify', 'HEAD']).then(
					(value) => value.trim(),
					() => undefined
				)
			: undefined;
	const refs = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
	if (refs.trim() !== 'true') {
		throw new Error('Open a Git working tree.');
	}
	let head: string;
	if (anchor !== undefined) {
		head = commitHash(anchor);
	} else {
		const resolved = await headRequest;
		if (!resolved) {
			return { commits: [], total: 0 };
		}
		head = resolved;
	}
	const [output, count] = await Promise.all([
		git(cwd, [
			'log',
			'-z',
			'--max-count=100',
			`--skip=${skip}`,
			'--format=%H%x00%an%x00%aI%x00%s',
			head,
			'--'
		]),
		git(cwd, ['rev-list', '--count', head, '--'])
	]);
	const fields = output.split('\0');
	const commits: GitCommitEntry[] = [];
	for (let i = 0; i + 3 < fields.length; i += 4) {
		commits.push({
			hash: fields[i],
			author: fields[i + 1],
			date: fields[i + 2],
			subject: fields[i + 3]
		});
	}
	return { commits, total: Number(count.trim()) };
}

/** `hash` when it is a full SHA-1 or SHA-256 commit hash; throws otherwise. */
function commitHash(hash: string): string {
	if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) {
		throw new Error('Invalid commit.');
	}
	return hash;
}

async function commitFilesInRoot(root: string, hash: string): Promise<string[]> {
	return (
		await git(root, [
			'show',
			'--format=',
			'--first-parent',
			'--no-renames',
			'--name-only',
			'-z',
			commitHash(hash),
			'--'
		])
	)
		.split('\0')
		.filter(Boolean);
}

// Keep only the last explicitly opened commit. Opening it again refreshes the list.
let listedCommit: { root: string; hash: string; paths: Set<string> } | undefined;

/** Paths of the files a commit changed. */
export async function gitCommitFiles(cwd: string, hash: string): Promise<string[]> {
	const root = await gitWorkTreeRoot(cwd);
	const files = await commitFilesInRoot(root, hash);
	listedCommit = { root, hash, paths: new Set(files) };
	return files;
}

/** A literal path also matches descendants when a file becomes a directory or vice versa. */
function previewPath(path: string): string[] {
	return [`:(literal)${path}`, `:(exclude,literal)${path}/`];
}

/** The diff of one file in a commit, with the whole file as context for the preview. */
export async function gitCommitDiff(cwd: string, hash: string, path: string): Promise<string> {
	const root = await gitWorkTreeRoot(cwd);
	const listed =
		listedCommit?.root === root && listedCommit.hash === hash && listedCommit.paths.has(path);
	if (!listed && !(await commitFilesInRoot(root, hash)).includes(path)) {
		throw new Error('File is not part of this commit.');
	}
	return git(root, [
		...diffConfig,
		'--no-literal-pathspecs',
		'show',
		'--format=',
		'--first-parent',
		'--no-renames',
		'--no-ext-diff',
		'--no-textconv',
		'--no-color',
		'--unified=2147483647',
		commitHash(hash),
		'--',
		...previewPath(path)
	]);
}

async function repoRelativeFile(
	cwd: string,
	filePath: string
): Promise<{ root: string; relative: string }> {
	const root = await gitWorkTreeRoot(cwd);
	const isAbs = isAbsolute(filePath) || filePath.startsWith('/') || filePath.startsWith('\\\\');
	const target = isAbs ? hostPath(cwd, filePath) : resolve(root, filePath);
	const [realRoot, realTarget] = await Promise.all([canonicalPath(root), canonicalPath(target)]);
	const isWsl = Boolean(parseWslPath(realRoot) || parseWslPath(realTarget));
	const rel = (
		isWsl
			? relativeToRoot(realRoot, realTarget)
			: (relativeToRoot(realRoot, realTarget) ??
				relative(realRoot, realTarget).replaceAll('\\', '/'))
	)?.replaceAll('\\', '/');
	if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
		throw new Error('File is outside the Git repository.');
	}
	return { root, relative: rel };
}

/** Commit history of a single file (following renames). */
export async function gitFileHistory(
	cwd: string,
	filePath: string,
	skip = 0
): Promise<{ path: string; commits: GitCommitEntry[]; total: number }> {
	if (!Number.isSafeInteger(skip) || skip < 0) {
		throw new Error('Invalid history offset.');
	}
	const { root, relative: rel } = await repoRelativeFile(cwd, filePath);
	const head = await git(root, ['rev-parse', '--verify', 'HEAD']).then(
		(value) => value.trim(),
		() => undefined
	);
	if (!head) {
		return { path: rel, commits: [], total: 0 };
	}
	const [output, hashes] = await Promise.all([
		git(root, [
			'log',
			'-z',
			'--follow',
			'--name-only',
			'--max-count=100',
			`--skip=${skip}`,
			'--format=%x1e%H%x00%an%x00%aI%x00%s',
			head,
			'--',
			rel
		]),
		git(root, ['log', '--follow', '--format=%H', head, '--', rel])
	]);
	const commits: GitCommitEntry[] = [];
	for (const record of output.split('\x1e')) {
		if (!record) {
			continue;
		}
		const parts = record.split('\0');
		const hash = parts[0]?.trim() ?? '';
		if (!hash) {
			continue;
		}
		const author = parts[1] ?? '';
		const date = parts[2] ?? '';
		const subject = parts[3] ?? '';
		const commitFilePath = parts
			.slice(4)
			.map((p) => p.replace(/^\r?\n+|\r?\n+$/g, ''))
			.find(Boolean);
		commits.push({
			hash,
			author,
			date,
			subject,
			...(commitFilePath ? { filePath: commitFilePath } : {})
		});
	}
	const total = hashes ? hashes.split(/\r?\n/).filter(Boolean).length : 0;
	return { path: rel, commits, total };
}

/**
 * Validate a historical commit path without running `realpath` on relative Git tree paths.
 * On case-insensitive filesystems (Windows), `realpath` rewrites historical paths to the
 * working tree's current casing, breaking Git's case-sensitive tree/blob lookups after a
 * case-only rename.
 */
async function repoCommitPath(root: string, filePath: string): Promise<string> {
	if (isAbsolute(filePath) || filePath.startsWith('/') || filePath.startsWith('\\\\')) {
		return (await repoRelativeFile(root, filePath)).relative;
	}
	const normalized = posix.normalize(filePath.replaceAll('\\', '/')).replace(/\/+$/, '');
	if (
		!normalized ||
		normalized === '.' ||
		normalized === '..' ||
		normalized.startsWith('../') ||
		normalized.startsWith('/') ||
		/^[A-Za-z]:/.test(normalized)
	) {
		throw new Error('File is outside the Git repository.');
	}
	return normalized;
}

/** Diff of a single file at `hash` (or between `hash` and the working tree). */
export async function gitFileCommitDiff(
	cwd: string,
	hash: string,
	filePath: string,
	againstWorkingTree = false,
	commitPath?: string
): Promise<string> {
	const { root, relative: rel } = await repoRelativeFile(cwd, filePath);
	const targetRel = commitPath ? await repoCommitPath(root, commitPath) : rel;
	const commit = commitHash(hash);
	if (againstWorkingTree) {
		if (targetRel !== rel) {
			return git(root, [
				...diffConfig,
				'diff',
				'-M',
				'--no-ext-diff',
				'--no-textconv',
				'--no-color',
				'--unified=2147483647',
				commit,
				'--',
				targetRel,
				rel
			]);
		}
		return git(root, [
			...diffConfig,
			'--no-literal-pathspecs',
			'diff',
			'--no-ext-diff',
			'--no-textconv',
			'--no-color',
			'--unified=2147483647',
			commit,
			'--',
			...previewPath(rel)
		]);
	}
	return git(root, [
		...diffConfig,
		'show',
		'--format=',
		'--first-parent',
		'--follow',
		'--no-ext-diff',
		'--no-textconv',
		'--no-color',
		'--unified=2147483647',
		commit,
		'--',
		targetRel
	]);
}

/** File contents at `hash` (resolving renames along `--follow` if needed). */
export async function gitFileShow(
	cwd: string,
	hash: string,
	filePath: string,
	commitPath?: string
): Promise<string> {
	const { root, relative: rel } = await repoRelativeFile(cwd, filePath);
	const targetRel = commitPath ? await repoCommitPath(root, commitPath) : rel;
	const commit = commitHash(hash);
	let data: Buffer;
	try {
		data = await gitBytes(root, ['cat-file', 'blob', `${commit}:${targetRel}`]);
	} catch {
		if (commitPath) {
			throw new Error('File does not exist in this commit.');
		}
		const logOutput = await git(root, [
			'log',
			'-z',
			'--follow',
			'--name-only',
			'--format=%x1e%H',
			'HEAD',
			'--',
			rel
		]);
		let renamed: string | undefined;
		for (const record of logOutput.split('\x1e')) {
			if (!record) {
				continue;
			}
			const parts = record.split('\0');
			if (parts[0]?.trim() === commit) {
				renamed = parts
					.slice(1)
					.map((p) => p.replace(/^\r?\n+|\r?\n+$/g, ''))
					.find(Boolean);
				break;
			}
		}
		if (!renamed) {
			throw new Error('File does not exist in this commit.');
		}
		data = await gitBytes(root, ['cat-file', 'blob', `${commit}:${renamed}`]);
	}
	// Match Nido's fileencodings order. Neovim handles the BOM separately on save.
	const bom = data.subarray(0, 2).toString('hex');
	const utf16 = bom === 'fffe' ? 'utf-16le' : bom === 'feff' ? 'utf-16be' : undefined;
	for (const encoding of utf16 ? [utf16] : ['utf-8', 'shift_jis', 'latin1']) {
		let text: string;
		try {
			text =
				encoding === 'latin1'
					? data.toString('latin1')
					: new TextDecoder(encoding, { fatal: true }).decode(data);
		} catch {
			continue;
		}
		if (text.includes('\0')) {
			break;
		}
		return text;
	}
	throw new Error('Cannot restore a binary Git revision as text.');
}

/** Local and remote branches. Symbolic refs such as origin/HEAD are left out. */
export async function gitBranches(cwd: string): Promise<GitBranchEntry[]> {
	const output = await git(cwd, [
		'for-each-ref',
		'--sort=refname',
		'--format=%(refname)%00%(HEAD)%00%(symref)',
		'refs/heads',
		'refs/remotes'
	]);
	return output
		.split('\n')
		.filter(Boolean)
		.flatMap((line) => {
			const [ref, head, symbolic] = line.split('\0');
			if (symbolic?.trim()) {
				return [];
			}
			return [
				{
					name: ref.replace(/^refs\/(heads|remotes)\//, ''),
					current: head === '*',
					remote: ref.startsWith('refs/remotes/')
				}
			];
		});
}

/** Check a literal branch name, rejecting shorthand such as @{-1} that Git expands. */
export async function gitValidBranchName(cwd: string, name: string): Promise<boolean> {
	if (!name || name.startsWith('-')) {
		return false;
	}
	try {
		const checked = await git(cwd, ['check-ref-format', '--branch', name]);
		return checked.replace(/\r?\n$/, '') === name;
	} catch (error) {
		if ((error as Error).message.startsWith('Git is not installed')) {
			throw error;
		}
		return false;
	}
}

/**
 * Switch branches. With `create`, `name` is a new branch name; otherwise it is the full ref of
 * an existing branch, and a remote branch is checked out as a new tracking branch.
 */
export async function gitSwitch(cwd: string, name: string, create: boolean): Promise<void> {
	if (!name || name.startsWith('-') || name.length > 1000) {
		throw new Error('Invalid branch name.');
	}
	if (create) {
		try {
			await git(cwd, ['check-ref-format', `refs/heads/${name}`]);
		} catch (error) {
			// Git rejects the name without a message; the failed command line is no help.
			throw (error as Error).message.startsWith('Git is not installed')
				? error
				: new Error('Invalid branch name.');
		}
		await git(cwd, ['switch', '-c', name]);
		return;
	}
	const branches = await gitBranches(cwd);
	const branch = branches.find(
		(item) => `refs/${item.remote ? 'remotes' : 'heads'}/${item.name}` === name
	);
	if (!branch) {
		throw new Error('Branch no longer exists. Refresh the list.');
	}
	if (!branch.remote && branch.name.startsWith('-')) {
		throw new Error('Invalid branch name.');
	}
	await git(
		cwd,
		branch.remote ? ['switch', '--track', name] : ['switch', '--no-guess', branch.name]
	);
}

/**
 * Publish the checked-out branch under its own name. An explicit push remote takes precedence
 * over the upstream remote and origin. Keep the fetch upstream when publishing to a different
 * remote. Return the published branch and remote for the pull request's head.
 */
export async function gitPushBranch(
	cwd: string,
	base?: string,
	expectedBranch?: string
): Promise<{ branch: string; remote: string }> {
	const { branch, remote, upstream } = await branchDestination(cwd);
	if (!branch) {
		throw new Error('Check out a branch first.');
	}
	if (expectedBranch !== undefined && branch !== expectedBranch) {
		throw new Error('The checked-out branch changed. Reopen the GitHub panel and try again.');
	}
	if (base && branch === base) {
		throw new Error('Switch to a branch other than the base first.');
	}
	if (upstream && (!remote || !upstream.startsWith('refs/heads/'))) {
		throw new Error('Invalid branch name.');
	}
	const [branchPushRemote, defaultPushRemote] = await Promise.all([
		git(cwd, ['config', '--get', `branch.${branch}.pushRemote`], true),
		git(cwd, ['config', '--get', 'remote.pushDefault'], true)
	]);
	const trackingRemote = remote && remote !== '.' ? remote : '';
	const configuredRemote =
		branchPushRemote.replace(/\r?\n$/, '') || defaultPushRemote.replace(/\r?\n$/, '');
	const pushRemote = configuredRemote || trackingRemote || 'origin';
	const ref = `refs/heads/${branch}`;
	const target = {
		branch,
		remote: pushRemote,
		// A ref here supplies the push destination without rewriting the fetch upstream.
		upstream:
			upstream && trackingRemote && (upstream === ref || pushRemote !== trackingRemote)
				? ref
				: ''
	};
	await pushBranch(cwd, target);
	return { branch, remote: target.remote };
}

export async function gitPushRemoteUrl(cwd: string, remote: string): Promise<string> {
	return (await git(cwd, ['remote', 'get-url', '--push', '--', remote])).trim();
}

/** Delete just this remote branch, if its tip still matches the merged commit. */
export async function gitDeleteBranchAtHead(
	cwd: string,
	remote: string,
	branch: string,
	expectedHead: string
): Promise<void> {
	const ref = `refs/heads/${branch}`;
	await git(cwd, [
		'-c',
		'credential.helper=',
		'-c',
		'credential.helper=!gh auth git-credential',
		'push',
		'--no-follow-tags',
		`--force-with-lease=${ref}:${expectedHead}`,
		'--',
		remote,
		`:${ref}`
	]);
}

async function branchDestination(cwd: string): Promise<GitRemoteInfo & { tracking: string }> {
	const branch = (await git(cwd, ['branch', '--show-current'])).replace(/\r?\n$/, '');
	if (!branch) {
		return { branch: '', remote: '', upstream: '', tracking: '' };
	}
	const record = (
		await git(cwd, [
			'for-each-ref',
			'--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)',
			`refs/heads/${branch}`
		])
	).replace(/\r?\n$/, '');
	const [remote = '', upstream = '', tracking = ''] = record.split('\0');
	return { branch: record ? branch : '', remote, upstream, tracking };
}

async function pushBranch(cwd: string, { branch, remote, upstream }: GitRemoteInfo): Promise<void> {
	if (!branch) {
		throw new Error('Check out a branch first.');
	}
	const ref = `refs/heads/${branch}`;
	const destination = upstream
		? ['--', remote, `${ref}:${upstream}`]
		: ['--set-upstream', '--', remote, `${ref}:${ref}`];
	await git(cwd, ['push', '--no-follow-tags', ...destination]);
}

async function readRemoteInfo(
	cwd: string
): Promise<{ info: GitRemoteInfo; tracking: string } | undefined> {
	// Both are independent reads; run their Git processes together.
	const destination = branchDestination(cwd);
	destination.catch(() => {});
	const remotes = (await git(cwd, ['remote'])).split(/\r?\n/).filter(Boolean);
	if (!remotes.length) {
		return undefined;
	}
	const { tracking, ...target } = await destination;
	if (target.upstream && target.upstream !== `refs/heads/${target.branch}`) {
		target.upstream = '';
	}
	const remote =
		target.remote ||
		(remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '');
	const usable = !target.upstream || (target.remote && target.upstream.startsWith('refs/heads/'));
	return {
		info: { ...target, remote: usable && remotes.includes(remote) ? remote : '' },
		tracking
	};
}

/**
 * The remote controls for this working tree. An ambiguous publishing destination stays unset.
 * A branch that tracks a remote branch of another name (such as one made from origin/main)
 * counts as unpublished: like Git's default push, Push must not update that other branch, so
 * it publishes the branch under its own name instead.
 */
export async function gitRemoteInfo(cwd: string): Promise<GitRemoteInfo | undefined> {
	return (await readRemoteInfo(cwd))?.info;
}

/**
 * How the branch of `info` compares with the remote branch it pushes to and pulls from, as of
 * the last fetch. Undefined while the branch is unpublished or its remote branch is not fetched.
 */
export async function gitSyncState(
	cwd: string,
	info: GitRemoteInfo | undefined,
	knownTracking?: string
): Promise<GitSyncState | undefined> {
	if (!info?.branch || !info.remote || !info.upstream) {
		return undefined;
	}
	const local = `refs/heads/${info.branch}`;
	const tracking =
		knownTracking ??
		(await git(cwd, ['for-each-ref', '--format=%(upstream)', local])).replace(/\r?\n$/, '');
	if (!tracking.startsWith('refs/remotes/')) {
		return undefined;
	}
	let head: string;
	try {
		head = (
			await git(cwd, ['rev-parse', '--verify', '--quiet', `${tracking}^{commit}`])
		).trim();
	} catch {
		return undefined;
	}
	const [counts, outgoing] = await Promise.all([
		git(cwd, ['rev-list', '--left-right', '--count', `${local}...${head}`, '--']),
		git(cwd, ['rev-list', '--max-count=1000', `${head}..${local}`, '--'])
	]);
	const [ahead = 0, behind = 0] = counts.trim().split(/\s+/).map(Number);
	return {
		upstream: tracking.replace(/^refs\/remotes\//, ''),
		head,
		ahead,
		behind,
		outgoing: outgoing.split(/\s+/).filter(Boolean)
	};
}

/** Remote controls and sync state together, reusing the single upstream lookup. */
export async function gitRemoteAndSync(
	cwd: string
): Promise<{ remote: GitRemoteInfo | undefined; sync: GitSyncState | undefined }> {
	const result = await readRemoteInfo(cwd);
	if (!result) {
		return { remote: undefined, sync: undefined };
	}
	return {
		remote: result.info,
		sync: await gitSyncState(cwd, result.info, result.tracking)
	};
}

/** Run a remote action, returning the number of commits added to the branch by a pull. */
export async function gitRemoteAction(
	cwd: string,
	action: GitRemoteAction,
	expected: GitRemoteInfo
): Promise<number | undefined> {
	if (action === 'fetch') {
		await git(cwd, ['fetch', '--all']);
		return undefined;
	}
	const target = await gitRemoteInfo(cwd);
	if (
		!target ||
		target.branch !== expected.branch ||
		target.remote !== expected.remote ||
		target.upstream !== expected.upstream
	) {
		throw new Error('The Git branch or remote changed. Refresh and try again.');
	}
	if (!target.branch || !target.remote || (action === 'pull' && !target.upstream)) {
		throw new Error('Choose a branch with a remote first.');
	}
	if (action === 'push') {
		await pushBranch(cwd, target);
		return undefined;
	}
	const branch = `refs/heads/${target.branch}`;
	const before = (await git(cwd, ['rev-parse', '--verify', '--quiet', branch], true)).trim();
	await git(cwd, [
		'pull',
		'--ff-only',
		'--no-rebase',
		'--no-autostash',
		'--',
		target.remote,
		target.upstream
	]);
	if (before) {
		// The pull has already changed the branch. Refresh the editor even if counting fails.
		const count = await git(cwd, ['rev-list', '--count', `${before}..${branch}`, '--']).catch(
			() => undefined
		);
		return count === undefined ? undefined : Number(count.trim());
	}
	return undefined;
}

/**
 * Run git and return its stdout. Never prompts for credentials. `allowExitOne` treats exit
 * status 1 as success (git diff --no-index and check-ignore use it for "differences found" and
 * "nothing ignored"). `input` is written to git's stdin.
 */
async function git(
	cwd: string,
	args: string[],
	allowExitOne = false,
	input?: string
): Promise<string> {
	return (await gitBytes(cwd, args, allowExitOne, input)).toString('utf8');
}

async function gitBytes(
	cwd: string,
	args: string[],
	allowExitOne = false,
	input?: string | Buffer
): Promise<Buffer> {
	try {
		// Background reads must not compete with staging for an optional index refresh.
		// Git mutations still acquire their required locks.
		const command = gitInvocation(cwd, args);
		const task = exec(command.file, command.args, {
			...command.options,
			encoding: 'buffer',
			maxBuffer: 4 * 1024 * 1024,
			timeout: 60_000
		});
		if (input !== undefined) {
			// Git can exit before it has read all of its input, such as outside a repository.
			// Its exit status reports that; an unhandled pipe error would crash the app.
			task.child.stdin?.on('error', () => {});
			task.child.stdin?.end(input);
		}
		const { stdout } = await task;
		return stdout;
	} catch (error) {
		const failure = error as Error & {
			code?: number | string;
			stdout?: Buffer;
			stderr?: Buffer;
		};
		if (allowExitOne && failure.code === 1) {
			return failure.stdout ?? Buffer.alloc(0);
		}
		throw new Error(
			failure.code === 'ENOENT'
				? 'Git is not installed or is not on PATH.'
				: failure.stderr?.toString('utf8').trim() || failure.message
		);
	}
}

/** The paths among `paths` that .gitignore excludes. */
export async function gitIgnored(cwd: string, paths: string[]): Promise<Set<string>> {
	if (!paths.length) {
		return new Set();
	}
	const remote = parseWslPath(cwd);
	const normalized = remote ? paths.map((path) => path.replaceAll('\\', '/')) : paths;
	const output = await git(
		cwd,
		['--no-literal-pathspecs', 'check-ignore', '-z', '--stdin'],
		true,
		`${normalized.join('\0')}\0`
	);
	const ignored = new Set(output.split('\0').filter(Boolean));
	return new Set(paths.filter((_path, index) => ignored.has(normalized[index])));
}

/**
 * The branch and changed files. A file changed both in the index and in the work tree appears
 * twice: once staged and once unstaged.
 */
export async function gitStatus(cwd: string): Promise<GitStatus> {
	return readStatus(await gitWorkTreeRoot(cwd));
}

/**
 * The number of space-separated fields before the path in each porcelain v2 record type:
 * ordinary changes, renames or copies, and unmerged entries.
 */
const statusFieldCounts = new Map([
	['1 ', 8],
	['2 ', 9],
	['u ', 10]
]);

async function readStatus(root: string, paths?: string[]): Promise<GitStatus> {
	// The merge check is a separate Git process; run it alongside the status, not after it.
	const merging = paths ? undefined : mergeInProgress(root);
	merging?.catch(() => {});
	const output = await git(root, [
		'status',
		'--porcelain=v2',
		...(!paths ? ['--branch', '--no-ahead-behind'] : []),
		'-z',
		'--untracked-files=all',
		...(paths ? ['--', ...paths] : [])
	]);
	const records = output.split('\0');
	const changes: GitChange[] = [];
	let branch = '';
	for (let i = 0; i < records.length; i++) {
		const record = records[i];
		if (record.startsWith('# branch.head ')) {
			branch = record.slice('# branch.head '.length);
			continue;
		}
		if (record.startsWith('? ')) {
			changes.push({ path: record.slice(2), status: '?', staged: false });
			continue;
		}
		// Fixed fields precede the path, which can itself contain spaces, tabs or newlines.
		const fields = statusFieldCounts.get(record.slice(0, 2));
		if (!fields) {
			continue;
		}
		let start = 0;
		for (let field = 0; field < fields; field++) {
			start = record.indexOf(' ', start) + 1;
		}
		const status = record.slice(2, 4);
		const path = record.slice(start);
		if (record[0] === 'u') {
			// An unresolved conflict is one change, in the work tree: staging the file resolves it.
			// Its XY letters name each side of the merge, not a staged and an unstaged change.
			// Listing a staged side would offer an unstage, whose reset drops the conflict from
			// the index while the markers stay in the file.
			changes.push({ path, status: 'U', staged: false });
			continue;
		}
		const original = record[0] === '2' ? records[++i] : undefined;
		if (status[0] !== '.') {
			changes.push({
				path,
				original: /[RC]/.test(status[0]) ? original : undefined,
				status: status[0],
				staged: true
			});
		}
		if (status[1] !== '.') {
			// The second path belongs to the side that renamed/copied the file. Later
			// edits at its new name must not stage the old name as well.
			changes.push({
				path,
				original: /[RC]/.test(status[1]) ? original : undefined,
				status: status[1],
				staged: false
			});
		}
	}
	if (branch === '(detached)') {
		// Porcelain also prints this sentinel for a branch literally named "(detached)".
		branch = await gitCurrentBranch(root);
	}
	if (await merging) {
		return { root, branch, changes, merging: true };
	}
	return { root, branch, changes };
}

/** The checked-out branch name (or "<short-sha> (detached)"), without scanning the working tree. */
export async function gitCurrentBranch(cwd: string): Promise<string> {
	// --short can return heads/name when a tag shares the branch name.
	return git(cwd, ['symbolic-ref', 'HEAD']).then(
		(value) => value.replace(/^refs\/heads\//, '').replace(/\r?\n$/, ''),
		async () => `${(await git(cwd, ['rev-parse', '--short', 'HEAD'])).trim()} (detached)`
	);
}

/** Whether a merge waits for its commit: MERGE_HEAD names the commit being merged. */
async function mergeInProgress(root: string): Promise<boolean> {
	if (!parseWslPath(root) && !process.env.GIT_DIR && !process.env.GIT_COMMON_DIR) {
		const dotGit = join(root, '.git');
		const dotGitInfo = await stat(dotGit).catch(() => undefined);
		if (dotGitInfo?.isDirectory()) {
			const mergeHead = await stat(join(dotGit, 'MERGE_HEAD')).then(
				() => 'exists' as const,
				(error: NodeJS.ErrnoException) =>
					error.code === 'ENOENT' ? ('missing' as const) : ('unknown' as const)
			);
			if (mergeHead === 'missing') {
				return false;
			}
		}
	}
	return !!(await git(root, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'], true)).trim();
}

/** The change for `path` on the chosen side; throws when it is gone since the list was shown. */
async function selectedChange(
	cwd: string,
	path: string,
	staged: boolean,
	recent?: GitStatus
): Promise<{ root: string; change: GitChange }> {
	const root = await (recent ? gitWorkTreeRoot(cwd) : gitRoot(cwd));
	const find = ({ changes }: GitStatus): GitChange | undefined =>
		changes.find((item) => item.path === path && item.staged === staged);
	const previous = recent?.root === root ? find(recent) : undefined;
	// A recent list supplies both sides of a rename. Refresh just those paths for previews;
	// fall back to the full status if the selected entry has changed since the list was read.
	const scoped = previous
		? find(await readStatus(root, previous.original ? [path, previous.original] : [path]))
		: undefined;
	const change =
		scoped && scoped.status === previous?.status && scoped.original === previous.original
			? scoped
			: find(await readStatus(root));
	if (!change) {
		throw new Error('This change no longer exists. Refresh the changes list.');
	}
	return { root, change };
}

/** The diff of one change, with the whole file as context. Untracked files diff against nothing. */
export async function gitDiff(
	cwd: string,
	path: string,
	staged: boolean,
	recent?: GitStatus
): Promise<string> {
	const { root, change } = await selectedChange(cwd, path, staged, recent);
	const options = ['--no-ext-diff', '--no-textconv', '--no-color', '--unified=2147483647'];
	if (change.status === '?') {
		return git(
			root,
			[...diffConfig, 'diff', ...options, '--no-index', '--', '/dev/null', change.path],
			true
		);
	}
	// A rename into its own former path needs both names, but not added or deleted siblings.
	const original = change.status === 'R' ? change.original : undefined;
	const nested = original && (path.startsWith(original + '/') || original.startsWith(path + '/'));
	return git(root, [
		...diffConfig,
		'--no-literal-pathspecs',
		'diff',
		...options,
		// The side-by-side viewer needs one baseline. Compare unresolved paths with HEAD,
		// since the index has multiple stages and Git would emit a combined diff.
		...(change.status === 'U' ? ['HEAD'] : staged ? ['--cached'] : []),
		...(nested
			? [
					'--find-renames',
					'--diff-filter=R',
					'--',
					`:(literal)${path}`,
					`:(literal)${original}`
				]
			: ['--', ...previewPath(path), ...(original ? previewPath(original) : [])])
	]);
}

/**
 * Stage an unstaged change, or unstage a staged one (`staged` true). Before the first commit
 * there is no HEAD to reset to, so unstaging removes the file from the index instead.
 */
export async function gitStage(
	cwd: string,
	path: string,
	staged: boolean,
	recent?: GitStatus
): Promise<void> {
	const { root, change } = await selectedChange(cwd, path, staged, recent);
	const paths =
		change.status === 'R' && change.original ? [change.path, change.original] : [change.path];
	if (!staged) {
		// Adding a file can implicitly remove an index entry at a parent or child path.
		if (
			change.status === '?' &&
			(await git(root, ['ls-files', '--killed', '-z', '--', path]))
		) {
			throw new Error('Stage the deletion before adding the replacement file or folder.');
		}
		// A deleted file may now be a folder. Only update its tracked index entry.
		await git(root, ['add', change.status === 'D' ? '-u' : '-A', '--', ...paths]);
		return;
	}
	if (change.status === 'A' || change.status === 'C') {
		// Resetting a new file to HEAD could also restore a whole directory at that path.
		await git(root, ['rm', '--cached', '-f', '--', path]);
		return;
	}
	const restored = change.status === 'D' ? path : change.original;
	if (restored) {
		const stagedPaths = await git(root, [
			'diff',
			'--cached',
			'--no-renames',
			'--name-only',
			'--diff-filter=d',
			'-z',
			'--'
		]);
		for (const other of stagedPaths.split('\0')) {
			if (other === path) {
				continue;
			}
			if (other.startsWith(restored + '/') || restored.startsWith(other + '/')) {
				throw new Error(
					'Unstage the replacement file or folder before restoring the deleted path.'
				);
			}
		}
	}
	await git(root, ['reset', 'HEAD', '--', ...paths]);
}

/** Stage every change in the repository. */
export async function gitStageAll(cwd: string): Promise<void> {
	const root = await gitRoot(cwd);
	await git(root, ['add', '-A', '--', '.']);
}

/** Commit the staged changes and return git's output. */
export async function gitCommit(cwd: string, message: string): Promise<string> {
	if (!message.trim() || message.length > 10_000) {
		throw new Error('Enter a commit message (up to 10,000 characters).');
	}
	const status = await gitStatus(cwd);
	// A merge resolved to HEAD's content stages nothing new, but its commit still records the
	// merge. Git itself refuses while conflicts remain unresolved.
	if (!status.merging && !status.changes.some((change) => change.staged)) {
		throw new Error('Stage changes before committing.');
	}
	return git(status.root, ['commit', '-m', message.trim()]);
}

function stashRef(value: string): string {
	const match = value.trim().match(/^stash@\{(\d+)\}$/);
	if (!match) {
		throw new Error('Invalid stash reference.');
	}
	return `stash@{${match[1]}}`;
}

/** List all saved Git stashes in the repository, newest first. */
export async function gitStashes(cwd: string): Promise<GitStashEntry[]> {
	const root = await gitWorkTreeRoot(cwd);
	const output = await git(root, ['stash', 'list', '--format=%gd%x00%aI%x00%gs']);
	const entries: GitStashEntry[] = [];
	for (const line of output.split(/\r?\n/)) {
		if (!line) {
			continue;
		}
		const [ref, date, ...rest] = line.split('\0');
		const match = ref?.match(/^stash@\{(\d+)\}$/);
		if (!match) {
			continue;
		}
		entries.push({
			ref,
			index: Number(match[1]),
			date: date ?? '',
			message: rest.join('\0')
		});
	}
	return entries;
}

/** Save uncommitted and untracked changes to a new Git stash. */
export async function gitStashPush(cwd: string, message?: string): Promise<void> {
	const root = await gitWorkTreeRoot(cwd);
	const trimmed = message?.trim();
	const args = ['stash', 'push', '--include-untracked', ...(trimmed ? ['-m', trimmed] : [])];
	await git(root, args);
}

/** Apply (or pop when `pop` is true) a Git stash by reference. */
export async function gitStashApply(cwd: string, ref: string, pop: boolean): Promise<void> {
	const root = await gitWorkTreeRoot(cwd);
	await git(root, ['stash', pop ? 'pop' : 'apply', '--', stashRef(ref)]);
}

/** Drop a Git stash by reference. */
export async function gitStashDrop(cwd: string, ref: string): Promise<void> {
	const root = await gitWorkTreeRoot(cwd);
	await git(root, ['stash', 'drop', '--', stashRef(ref)]);
}

/**
 * Extract a single-hunk unified diff patch containing `line` (1-based) on the index/working-tree
 * (`+`) side, or `null` if no hunk covers `line`.
 */
export function extractHunkPatch(diff: string, line: number, staged = false): string | null {
	if (!diff || line < 1) {
		return null;
	}
	const lines = diff.split('\n');
	const firstHunk = lines.findIndex((entry) => entry.startsWith('@@ '));
	if (firstHunk < 0) {
		return null;
	}
	const header = lines.slice(0, firstHunk).join('\n');
	const hunks: string[][] = [];
	for (let i = firstHunk; i < lines.length; i++) {
		if (lines[i].startsWith('@@ ')) {
			hunks.push([lines[i]]);
		} else if (hunks.length > 0) {
			hunks[hunks.length - 1].push(lines[i]);
		}
	}
	let fallback: { hunk: string[]; match: RegExpMatchArray; start: number; count: number } | null =
		null;
	let selected: { hunk: string[]; match: RegExpMatchArray; start: number; count: number } | null =
		null;
	for (const hunk of hunks) {
		const match = hunk[0].match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
		if (!match) {
			continue;
		}
		const start = Number(match[3]);
		const countRaw = match[4];
		const count = countRaw === undefined ? 1 : Number(countRaw);
		const end = count === 0 ? start : start + count - 1;
		if (count === 0 ? line === start : line >= start && line <= end) {
			selected = { hunk, match, start, count };
			break;
		}
		if (count === 0 && line === start + 1 && !fallback) {
			fallback = { hunk, match, start, count };
		}
	}
	const chosen = selected ?? fallback;
	if (!chosen) {
		return null;
	}
	const { hunk, match, start, count } = chosen;
	// Omitted hunks no longer shift the output. Empty ranges point before the edit.
	const oldStart = Number(match[1]);
	const delta = Number(match[2] === '0') - Number(count === 0);
	hunk[0] = staged
		? hunk[0].replace(/^@@ -\d+/, '@@ -' + (start - delta))
		: hunk[0].replace(/\+\d+/, '+' + (oldStart + delta));
	while (hunk.length > 1 && hunk[hunk.length - 1] === '') {
		hunk.pop();
	}
	return `${header}\n${hunk.join('\n')}\n`;
}

/** Binary-safe single-hunk extractor that preserves non-UTF-8 file bytes losslessly. */
function extractHunkPatchBytes(diff: Buffer, line: number, staged = false): Buffer | null {
	if (!diff.length || line < 1) {
		return null;
	}
	const patch = extractHunkPatch(diff.toString('latin1'), line, staged);
	return patch === null ? null : Buffer.from(patch, 'latin1');
}

async function canonicalPath(filePath: string): Promise<string> {
	const missing: string[] = [];
	let current = filePath;
	for (;;) {
		try {
			const resolved = await realpath(current);
			return missing.length ? join(resolved, ...missing.reverse()) : resolved;
		} catch {
			const parent = dirname(current);
			if (parent === current) {
				return filePath;
			}
			missing.push(basename(current));
			current = parent;
		}
	}
}

async function resolveGitFileTarget(
	cwd: string,
	filePath: string
): Promise<{ root: string; relPath: string }> {
	if (isAbsolute(filePath) || filePath.startsWith('/') || filePath.startsWith('\\\\')) {
		const targetHost = hostPath(cwd, filePath);
		const root = await gitWorkTreeRoot(dirname(targetHost));
		const [realRoot, realTarget] = await Promise.all([
			canonicalPath(root),
			canonicalPath(targetHost)
		]);
		const relPath =
			relativeToRoot(realRoot, realTarget) ??
			relative(realRoot, realTarget).replaceAll('\\', '/');
		return { root, relPath };
	}
	const root = await gitWorkTreeRoot(cwd);
	return { root, relPath: filePath.replaceAll('\\', '/') };
}

/** Stage (`staged = false`) or unstage (`staged = true`) the single Git hunk at `line`. */
export async function gitStageHunk(
	cwd: string,
	path: string,
	line: number,
	staged: boolean
): Promise<void> {
	const { root, relPath } = await resolveGitFileTarget(cwd, path);
	const diff = await gitBytes(root, [
		...diffConfig,
		'-c',
		'diff.noprefix=false',
		'diff',
		'--no-ext-diff',
		'--no-textconv',
		'--no-color',
		'-U0',
		'--inter-hunk-context=0',
		...(staged ? ['--cached'] : []),
		'--',
		relPath
	]);
	const patch = extractHunkPatchBytes(diff, line, staged);
	if (!patch) {
		throw new Error('No Git hunk found at the current line.');
	}
	const args = [
		'apply',
		'--cached',
		...(staged ? ['--reverse'] : []),
		'--whitespace=nowarn',
		'--unidiff-zero',
		'-'
	];
	await gitBytes(root, args, false, patch);
}

/** Blame metadata for `line` (1-based) in `path`. */
export async function gitBlameLine(cwd: string, path: string, line: number): Promise<GitBlameInfo> {
	const { root, relPath } = await resolveGitFileTarget(cwd, path);
	const output = await git(root, ['blame', '--porcelain', `-L${line},${line}`, '--', relPath]);
	const lines = output.split(/\r?\n/);
	const hash = lines[0]?.split(/\s+/)[0] ?? '';
	const uncommitted = /^0+$/.test(hash);
	let author = '';
	let summary = '';
	let date = '';
	for (const entry of lines) {
		if (entry.startsWith('author ')) {
			author = entry.slice('author '.length).trim();
		} else if (entry.startsWith('author-time ')) {
			const seconds = Number(entry.slice('author-time '.length).trim());
			if (Number.isFinite(seconds) && seconds > 0) {
				date = new Date(seconds * 1000).toISOString().slice(0, 10);
			}
		} else if (entry.startsWith('summary ')) {
			summary = entry.slice('summary '.length).trim();
		}
	}
	return {
		hash,
		shortHash: uncommitted ? '0000000' : hash.slice(0, 7),
		author,
		date,
		summary,
		uncommitted
	};
}

function normalizeWorktreePath(value: string): string {
	const wsl = parseWslPath(value);
	if (wsl) {
		const normalized = wsl.path.replace(/\/+$/, '') || '/';
		return `wsl://${wsl.distribution.toLowerCase()}${normalized}`;
	}
	const resolved = resolve(value);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** List all Git worktrees for the repository containing `cwd`. */
export async function gitWorktrees(cwd: string): Promise<GitWorktreeEntry[]> {
	const remote = parseWslPath(cwd);
	const output = await git(cwd, ['worktree', 'list', '--porcelain']);
	const entries: GitWorktreeEntry[] = [];
	const blocks = output.trim().split(/\r?\n\r?\n+/);
	for (const block of blocks) {
		if (!block.trim()) {
			continue;
		}
		const lines = block.split(/\r?\n/);
		let worktreePath = '';
		let head = '';
		let branch = '';
		let bare = false;
		let detached = false;
		let locked = false;
		let prunable = false;
		for (const line of lines) {
			if (line.startsWith('worktree ')) {
				const rawPath = line.slice('worktree '.length);
				worktreePath = remote
					? wslHostPath(remote.distribution, rawPath)
					: resolve(rawPath);
			} else if (line.startsWith('HEAD ')) {
				head = line.slice('HEAD '.length).trim();
			} else if (line.startsWith('branch ')) {
				branch = line
					.slice('branch '.length)
					.trim()
					.replace(/^refs\/heads\//, '');
			} else if (line === 'bare') {
				bare = true;
			} else if (line === 'detached') {
				detached = true;
			} else if (line === 'locked' || line.startsWith('locked ')) {
				locked = true;
			} else if (line === 'prunable' || line.startsWith('prunable ')) {
				prunable = true;
			}
		}
		if (worktreePath) {
			entries.push({
				path: worktreePath,
				head,
				branch,
				bare,
				detached,
				main: entries.length === 0,
				locked,
				prunable
			});
		}
	}
	return entries;
}

/** Create a sibling worktree directory for `branch` (or a new branch when `createBranch` is true). */
export async function gitWorktreeAdd(
	cwd: string,
	branch: string,
	createBranch: boolean
): Promise<{ path: string }> {
	const name = branch.trim();
	if (!name || name.startsWith('-') || name.length > 1000) {
		throw new Error('Invalid branch name.');
	}
	if (createBranch && !(await gitValidBranchName(cwd, name))) {
		throw new Error('Invalid branch name.');
	}
	const worktrees = await gitWorktrees(cwd);
	const mainWorktree = worktrees[0];
	if (!mainWorktree) {
		throw new Error('Open a Git working tree.');
	}
	const safeBranch = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worktree';
	const parent = dirname(mainWorktree.path);
	const baseName = `${basename(mainWorktree.path)}-${safeBranch}`;
	let targetPath = join(parent, baseName);
	let suffix = 2;
	while (existsSync(targetPath) && suffix < 100) {
		targetPath = join(parent, `${baseName}-${suffix}`);
		suffix++;
	}
	if (existsSync(targetPath)) {
		throw new Error('Could not find an available worktree directory.');
	}
	const remote = parseWslPath(cwd);
	const gitTarget = editorPath(cwd, targetPath);
	if (createBranch) {
		await git(cwd, ['worktree', 'add', '-b', name, gitTarget]);
	} else {
		await git(cwd, ['worktree', 'add', gitTarget, name]);
	}
	return { path: remote ? targetPath : resolve(targetPath) };
}

/** Remove a non-main Git worktree after verifying it belongs to the repository. */
export async function gitWorktreeRemove(
	cwd: string,
	worktreePath: string,
	force = false
): Promise<void> {
	const targetNorm = normalizeWorktreePath(worktreePath);
	const worktrees = await gitWorktrees(cwd);
	const match = worktrees.find((entry) => normalizeWorktreePath(entry.path) === targetNorm);
	if (!match) {
		throw new Error('Worktree not found.');
	}
	if (match.main) {
		throw new Error('Cannot remove the main worktree.');
	}
	const args = ['worktree', 'remove'];
	if (force) {
		args.push('--force');
	}
	args.push(editorPath(cwd, match.path));
	await git(cwd, args);
}
