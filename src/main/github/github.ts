import type {
	GitHubStatus,
	IssueDetails,
	IssueFilter,
	IssueSummary,
	LineComment,
	MergeMethod,
	PullRequestDetails,
	PullRequestDiffTarget,
	PullRequestDraft,
	PullRequestFilter,
	PullRequestMergeResult,
	PullRequestSummary,
	ReviewEvent
} from '../../shared/github';
import {
	gitCurrentBranch,
	gitDeleteBranchAtHead,
	gitPushBranch,
	gitPushRemoteUrl,
	gitValidBranchName
} from '../git/git';
import { gh, GhError, ghGraphql, ghJson } from './gh';
import {
	parseIssueDetails,
	parseIssueSummary,
	parsePullRequestDetails,
	parsePullRequestSummary,
	splitPullRequestDiff
} from './parse';

// Pull requests and issues of a workspace's GitHub repository, through gh. gh finds the
// repository from the folder's Git remotes, and {owner}/{repo} in `gh api` paths stands for it.

const summaryFields =
	'number,title,author,state,isDraft,headRefName,baseRefName,reviewDecision,statusCheckRollup,updatedAt,url,labels';
const detailFields = `${summaryFields},body,headRefOid,baseRefOid,isCrossRepository,mergeable,additions,deletions,createdAt,files,comments,reviews`;
const issueFields = 'number,title,author,state,updatedAt,url,labels,comments';

/** A positive pull request or issue number; throws otherwise. */
export function issueNumber(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
		throw new Error('Invalid pull request or issue number.');
	}
	return value;
}

/** A review thread's node id from GitHub's GraphQL API; throws otherwise. */
function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function nodeId(value: string): string {
	if (!/^[A-Za-z0-9_=-]{1,200}$/.test(value)) {
		throw new Error('Invalid review thread.');
	}
	return value;
}

/** Text for gh, refusing empty text where GitHub needs some. */
function requiredText(value: string, what: string): string {
	if (!value.trim()) {
		throw new Error(`Write a ${what} first.`);
	}
	return value;
}

/** Whether gh failed because it is not signed in (exit status 4, or GitHub answered 401). */
function signedOut(error: GhError): boolean {
	return error.exitCode === 4 || /\b401\b|gh auth login|not logged in/i.test(error.message);
}

/** Whether gh is installed and signed in, and the repository and branch of `cwd`. */
export async function githubStatus(cwd: string): Promise<GitHubStatus> {
	repositories.delete(cwd);
	// Start repo view and current branch lookup in parallel, then check auth against the
	// repository's host so GitHub Enterprise Server workspaces query their own user.
	const branchRequest = gitCurrentBranch(cwd).catch(() => undefined);
	const repositoryResult = ghJson<{
		nameWithOwner?: string;
		url?: string;
		defaultBranchRef?: { name?: string };
	}>(cwd, ['repo', 'view', '--json', 'nameWithOwner,url,defaultBranchRef']).then(
		(repository) => ({ repository, error: undefined }),
		(error: unknown) => ({ repository: undefined, error })
	);
	const { repository, error: repositoryError } = await repositoryResult;
	let host: string | undefined;
	if (repository?.url) {
		try {
			const parsed = new URL(repository.url);
			if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname) {
				host = parsed.hostname;
			}
		} catch {
			// Ignore malformed URLs and fall back to gh's default host.
		}
	}
	let user: string;
	try {
		const args = [
			'api',
			'user',
			'--jq',
			'.login',
			...(host && host !== 'github.com' ? [`--hostname=${host}`] : [])
		];
		user = (await gh(cwd, args)).trim();
	} catch (error) {
		if (error instanceof GhError && error.missing) {
			return { installed: false, authenticated: false, message: error.message };
		}
		// Offline, a proxy or a rate limit is not fixed by signing in again.
		if (error instanceof GhError && !signedOut(error)) {
			return {
				installed: true,
				authenticated: false,
				unreachable: true,
				message: error.message
			};
		}
		return {
			installed: true,
			authenticated: false,
			message: 'Sign in with `gh auth login`, then refresh.'
		};
	}
	if (repositoryError !== undefined || !repository) {
		return {
			installed: true,
			authenticated: true,
			user,
			message: errorText(repositoryError)
		};
	}
	const branch = await branchRequest;
	const [owner, name] = (repository.nameWithOwner ?? '').split('/');
	if (owner && name) {
		repositories.set(cwd, Promise.resolve({ owner, name }));
	}
	return {
		installed: true,
		authenticated: true,
		user,
		repository: repository.nameWithOwner,
		url: repository.url,
		defaultBranch: repository.defaultBranchRef?.name,
		branch: branch && !branch.endsWith(' (detached)') ? branch : undefined
	};
}

/** Up to 100 pull requests: open ones, the user's, those awaiting their review, or closed. */
export async function listPullRequests(
	cwd: string,
	filter: PullRequestFilter
): Promise<PullRequestSummary[]> {
	const args = ['pr', 'list', '--limit', '100', '--json', summaryFields];
	if (filter === 'mine') {
		args.push('--author', '@me');
	} else if (filter === 'review') {
		args.push('--search', 'review-requested:@me');
	} else if (filter === 'closed') {
		args.push('--state', 'closed');
	}
	return (await ghJson<unknown[]>(cwd, args)).map(parsePullRequestSummary);
}

const commentFields = 'id author { login } body createdAt url';
const pageFields = 'pageInfo { hasNextPage endCursor }';
const threadQuery = `query ReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes {
          id isResolved isOutdated path line originalLine diffSide
          comments(first: 100) { nodes { ${commentFields} } ${pageFields} }
        }
        ${pageFields}
      }
    }
  }
}`;

const threadCommentsQuery = `query ReviewThreadComments($thread: ID!, $after: String!) {
  node(id: $thread) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) { nodes { ${commentFields} } ${pageFields} }
    }
  }
}`;

interface ReviewPage<T> {
	nodes?: (T | null)[];
	pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
}

interface ReviewThreadNode {
	id: string;
	comments?: ReviewPage<unknown>;
}

function nextReviewPage(
	page: ReviewPage<unknown> | undefined,
	previous?: string
): string | undefined {
	if (!page?.pageInfo?.hasNextPage) {
		return undefined;
	}
	const cursor = page.pageInfo.endCursor;
	if (!cursor || cursor === previous) {
		throw new GhError('GitHub CLI returned an unexpected reply.');
	}
	return cursor;
}

async function readReviewThreads(
	cwd: string,
	host: string,
	owner: string,
	name: string,
	number: number
): Promise<ReviewThreadNode[]> {
	const threads: ReviewThreadNode[] = [];
	let after: string | undefined;
	do {
		const data = await ghGraphql<{
			repository?: { pullRequest?: { reviewThreads?: ReviewPage<ReviewThreadNode> } };
		}>(cwd, threadQuery, { owner, name, number, ...(after ? { after } : {}) }, host);
		const page = data.repository?.pullRequest?.reviewThreads;
		for (const thread of page?.nodes ?? []) {
			if (thread) {
				threads.push(thread);
			}
		}
		after = nextReviewPage(page, after);
	} while (after);

	for (const thread of threads) {
		let after = nextReviewPage(thread.comments);
		if (!after) {
			continue;
		}
		const comments = [...(thread.comments?.nodes ?? [])];
		do {
			const data = await ghGraphql<{ node?: { comments?: ReviewPage<unknown> } }>(
				cwd,
				threadCommentsQuery,
				{ thread: nodeId(thread.id), after },
				host
			);
			comments.push(...(data.node?.comments?.nodes ?? []));
			after = nextReviewPage(data.node?.comments, after);
		} while (after);
		thread.comments = { nodes: comments };
	}

	return threads;
}

/** The host, owner and name of a pull request's page. */
function pullRequestRepository(url: string): { host: string; owner: string; name: string } {
	const { hostname: host, pathname } = new URL(url);
	const [, owner, name] = pathname.split('/');
	return { host, owner, name };
}

/** A pull request with its files, checks, conversation and review threads. */
export async function pullRequest(
	cwd: string,
	number: number,
	url?: string
): Promise<PullRequestDetails> {
	const target = conversationTarget('pr', number, url);
	const reading = ghJson<{ url?: string }>(cwd, ['pr', 'view', target, '--json', detailFields]);
	// With the page known, read the threads alongside the details instead of after them.
	const displayed = url === undefined ? undefined : pullRequestRepository(target);
	const early = displayed
		? readReviewThreads(cwd, displayed.host, displayed.owner, displayed.name, number)
		: undefined;
	// Report a failure to read the pull request itself rather than its threads.
	early?.catch(() => {});
	const details = await reading;
	const canonical = pullRequestRepository(
		conversationTarget('pr', number, details.url ?? url ?? '')
	);
	// A renamed or moved repository answers under its new name; read its threads there.
	const threads =
		early &&
		displayed?.host === canonical.host &&
		displayed.owner === canonical.owner &&
		displayed.name === canonical.name
			? await early
			: await readReviewThreads(cwd, canonical.host, canonical.owner, canonical.name, number);
	return parsePullRequestDetails(details, threads);
}

/** The repository used as the base when creating a pull request. */
const repositories = new Map<string, Promise<{ owner: string; name: string }>>();

/** The owner and name of the workspace's repository. */
function repositoryName(cwd: string): Promise<{ owner: string; name: string }> {
	let pending = repositories.get(cwd);
	if (!pending) {
		pending = ghJson<{ nameWithOwner?: string }>(cwd, [
			'repo',
			'view',
			'--json',
			'nameWithOwner'
		]).then(({ nameWithOwner }) => {
			const [owner, name] = (nameWithOwner ?? '').split('/');
			if (!owner || !name) {
				throw new GhError('This folder has no GitHub repository.');
			}
			return { owner, name };
		});
		repositories.set(cwd, pending);
		// A failed read is tried again next time.
		pending.catch(() => {
			if (repositories.get(cwd) === pending) {
				repositories.delete(cwd);
			}
		});
	}
	return pending;
}

async function requirePullRequestHead(
	cwd: string,
	number: number,
	expectedHead: string,
	target?: PullRequestDiffTarget,
	url = target?.url
): Promise<void> {
	if (
		!/^[a-f\d]{40}$/i.test(expectedHead) ||
		(target && (!target.baseRefName || !/^[a-f\d]{40}$/i.test(target.baseRefOid)))
	) {
		throw new Error('Refresh the pull request to get its current diff.');
	}
	const { headRefOid, baseRefName, baseRefOid } = await ghJson<Partial<PullRequestDetails>>(cwd, [
		'pr',
		'view',
		conversationTarget('pr', number, url),
		'--json',
		target ? 'headRefOid,baseRefName,baseRefOid' : 'headRefOid'
	]);
	if (headRefOid !== expectedHead) {
		throw new Error('The pull request head changed. Refresh it to get the current diff.');
	}
	if (target && (baseRefName !== target.baseRefName || baseRefOid !== target.baseRefOid)) {
		throw new Error('The pull request base changed. Refresh it to get the current diff.');
	}
}

/** The pull request's diff, one entry per changed file, as [path, diff] pairs. */
export async function pullRequestDiff(
	cwd: string,
	number: number,
	expectedHead: string,
	target?: PullRequestDiffTarget
): Promise<[string, string][]> {
	await requirePullRequestHead(cwd, number, expectedHead, target);
	const diff = await gh(cwd, [
		'pr',
		'diff',
		conversationTarget('pr', number, target?.url),
		'--color',
		'never'
	]);
	await requirePullRequestHead(cwd, number, expectedHead, target);
	return [...splitPullRequestDiff(diff)];
}

/** Check out the pull request's branch into the working tree. */
export async function checkoutPullRequest(
	cwd: string,
	number: number,
	url?: string
): Promise<void> {
	await gh(cwd, ['pr', 'checkout', conversationTarget('pr', number, url)]);
}

/** The `gh api` repository path and host flags for the pull request at `url`. */
function pullRequestApi(number: number, url?: string): { repository: string; host: string[] } {
	const target = url === undefined ? undefined : new URL(conversationTarget('pr', number, url));
	return target
		? {
				repository: target.pathname.split('/').slice(1, 3).join('/'),
				host: [`--hostname=${target.hostname}`]
			}
		: { repository: '{owner}/{repo}', host: [] };
}

/** Add a comment to the pull request's or issue's conversation. */
export async function addComment(
	cwd: string,
	kind: 'pr' | 'issue',
	number: number,
	body: string,
	url?: string
): Promise<void> {
	await gh(
		cwd,
		[kind, 'comment', conversationTarget(kind, number, url), '--body-file', '-'],
		requiredText(body, 'comment')
	);
}

function conversationTarget(kind: 'pr' | 'issue', number: number, value?: string): string {
	if (value === undefined) {
		return String(number);
	}
	const url = URL.parse(value);
	const segments = url?.pathname.replace(/\/$/, '').split('/');
	if (
		!url ||
		(url.protocol !== 'https:' && url.protocol !== 'http:') ||
		url.username ||
		url.password ||
		segments?.length !== 5 ||
		!segments[1] ||
		!segments[2] ||
		segments[3] !== (kind === 'issue' ? 'issues' : 'pull') ||
		segments[4] !== String(number)
	) {
		throw new Error('Invalid GitHub request.');
	}
	return url.origin + url.pathname;
}

/** Approve, request changes on, or comment on a pull request as a review. */
export async function reviewPullRequest(
	cwd: string,
	number: number,
	event: ReviewEvent,
	body: string,
	head: string,
	url?: string
): Promise<void> {
	if (event !== 'approve' && event !== 'request-changes' && event !== 'comment') {
		throw new Error('Invalid review.');
	}
	if (event !== 'approve') {
		requiredText(body, 'review');
	}
	await requirePullRequestHead(cwd, number, head, undefined, url);
	const { repository, host } = pullRequestApi(number, url);
	const reviewEvents = {
		approve: 'APPROVE',
		'request-changes': 'REQUEST_CHANGES',
		comment: 'COMMENT'
	} as const;
	await gh(
		cwd,
		[
			'api',
			'--method',
			'POST',
			`repos/${repository}/pulls/${number}/reviews`,
			...host,
			'--input',
			'-'
		],
		JSON.stringify({ commit_id: head, event: reviewEvents[event], body })
	);
}

function pullRequestHost(pullRequestUrl?: string): string | undefined {
	if (!pullRequestUrl) {
		return undefined;
	}
	let parsed: URL;
	try {
		parsed = new URL(pullRequestUrl);
	} catch {
		throw new Error('Invalid pull request URL.');
	}
	if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.hostname) {
		throw new Error('Invalid pull request URL.');
	}
	return parsed.hostname;
}

/** Reply to a review thread. */
export async function replyToThread(
	cwd: string,
	thread: string,
	body: string,
	pullRequestUrl?: string
): Promise<void> {
	await ghGraphql(
		cwd,
		`mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) {
    comment { id }
  }
}`,
		{ thread: nodeId(thread), body: requiredText(body, 'reply') },
		pullRequestHost(pullRequestUrl)
	);
}

/** Resolve a review thread, or with `resolved` false, reopen it. */
export async function resolveThread(
	cwd: string,
	thread: string,
	resolved: boolean,
	pullRequestUrl?: string
): Promise<void> {
	const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
	await ghGraphql(
		cwd,
		`mutation($thread: ID!) { ${mutation}(input: { threadId: $thread }) { thread { id } } }`,
		{ thread: nodeId(thread) },
		pullRequestHost(pullRequestUrl)
	);
}

/** Start a review thread on a line of the displayed diff. */
export async function commentOnLine(
	cwd: string,
	number: number,
	comment: LineComment
): Promise<void> {
	if (!Number.isSafeInteger(comment.line) || comment.line <= 0) {
		throw new Error('Choose a line to comment on.');
	}
	if (comment.side !== 'LEFT' && comment.side !== 'RIGHT') {
		throw new Error('Invalid diff side.');
	}
	if (!comment.path || comment.path.startsWith('-')) {
		throw new Error('Invalid file.');
	}
	const body = requiredText(comment.body, 'comment');
	await requirePullRequestHead(cwd, number, comment.head, comment.target);
	const { repository, host } = pullRequestApi(number, comment.target?.url);
	if (body.length > 8000) {
		await gh(
			cwd,
			[
				'api',
				'--method',
				'POST',
				`repos/${repository}/pulls/${number}/comments`,
				...host,
				'--input',
				'-'
			],
			JSON.stringify({
				body,
				commit_id: comment.head,
				path: comment.path,
				line: comment.line,
				side: comment.side
			})
		);
	} else {
		await gh(cwd, [
			'api',
			'--method',
			'POST',
			`repos/${repository}/pulls/${number}/comments`,
			...host,
			'-f',
			`body=${body}`,
			'-f',
			`commit_id=${comment.head}`,
			'-f',
			`path=${comment.path}`,
			'-F',
			`line=${comment.line}`,
			'-f',
			`side=${comment.side}`
		]);
	}
}

/**
 * Open a pull request from the checked-out branch. The draft is checked first, then `publish`
 * (pushing the branch) runs, so an invalid draft pushes nothing.
 */
export async function createPullRequest(
	cwd: string,
	draft: PullRequestDraft,
	publish: () => Promise<string> = () => publishPullRequestBranch(cwd, draft)
): Promise<string> {
	if (!(await gitValidBranchName(cwd, draft.base))) {
		throw new Error('Choose a base branch.');
	}
	requiredText(draft.title, 'title');
	if (!draft.head || draft.head === draft.base) {
		throw new Error('Switch to a branch other than the base first.');
	}
	const head = await publish();
	const args = [
		'pr',
		'create',
		'--title',
		requiredText(draft.title, 'title'),
		'--base',
		draft.base,
		'--head',
		head,
		'--body-file',
		'-'
	];
	if (draft.draft) {
		args.push('--draft');
	}
	// gh prints the new pull request's address.
	return (await gh(cwd, args, draft.body)).trim().split('\n').pop() ?? '';
}

async function publishPullRequestBranch(cwd: string, draft: PullRequestDraft): Promise<string> {
	const { branch, remote } = await gitPushBranch(cwd, draft.base, draft.head);
	const [url, base] = await Promise.all([gitPushRemoteUrl(cwd, remote), repositoryName(cwd)]);
	const path = url.includes('://') ? new URL(url).pathname : (url.split(':').at(-1) ?? '');
	const match = /^\/?([^/]+)\/([^/]+?)\/?$/.exec(path);
	if (!match) {
		throw new Error('Could not identify the GitHub push repository.');
	}
	const [, owner, name] = match;
	const repo = `${owner}/${name.replace(/\.git$/i, '')}`.toLowerCase();
	return repo === `${base.owner}/${base.name}`.toLowerCase() ? branch : `${owner}:${branch}`;
}

/**
 * The HTTPS clone URL of the repository a pull request belongs to, read from the pull
 * request's own URL so the branch is deleted where the pull request lives.
 */
function pullRequestRemote(pullRequestUrl: string | undefined): string {
	const url = URL.parse(pullRequestUrl ?? '');
	if (
		!url ||
		url.protocol !== 'https:' ||
		url.username ||
		url.password ||
		!/^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(url.pathname)
	) {
		throw new Error('Could not identify the GitHub repository for branch deletion.');
	}
	return url.origin + url.pathname.split('/').slice(0, 3).join('/') + '.git';
}

/**
 * Merge a pull request. With `deleteBranch`, the head branch is deleted on GitHub only; the
 * local checkout is left alone, so unsaved editor changes and the working tree are safe.
 * A branch that cannot be deleted does not undo the merge: its error is returned instead.
 */
export async function mergePullRequest(
	cwd: string,
	number: number,
	method: MergeMethod,
	deleteBranch: boolean,
	expectedHead: string,
	expectedBase?: string,
	displayedUrl?: string
): Promise<PullRequestMergeResult> {
	if (method !== 'squash' && method !== 'merge' && method !== 'rebase') {
		throw new Error('Invalid merge method.');
	}
	if (!/^[a-f\d]{40}$/i.test(expectedHead)) {
		throw new Error('Refresh the pull request before merging.');
	}
	const {
		headRefName,
		isCrossRepository,
		baseRefName,
		url: pullRequestUrl
	} = await ghJson<{
		headRefName?: string;
		isCrossRepository?: boolean;
		baseRefName?: string;
		url?: string;
	}>(cwd, [
		'pr',
		'view',
		conversationTarget('pr', number, displayedUrl),
		'--json',
		'headRefName,isCrossRepository,baseRefName,url'
	]);
	if (expectedBase !== undefined && (!expectedBase || expectedBase !== baseRefName)) {
		throw new Error('The pull request base branch changed. Refresh it before merging.');
	}
	const selector = pullRequestUrl ?? String(number);
	await gh(cwd, ['pr', 'merge', selector, `--${method}`, '--match-head-commit', expectedHead]);
	try {
		const { state } = await ghJson<{ state?: string }>(cwd, [
			'pr',
			'view',
			selector,
			'--json',
			'state'
		]);
		if (state !== 'MERGED') {
			return { merged: false };
		}
	} catch (error) {
		return {
			merged: false,
			confirmationError: errorText(error)
		};
	}
	if (deleteBranch && headRefName && !isCrossRepository) {
		try {
			const remote = pullRequestRemote(pullRequestUrl);
			await gitDeleteBranchAtHead(cwd, remote, headRefName, expectedHead);
		} catch (error) {
			return {
				merged: true,
				branchError: errorText(error)
			};
		}
	}
	return { merged: true };
}

/** Up to 100 issues: open ones, those assigned to the user, the user's, or closed. */
export async function listIssues(cwd: string, filter: IssueFilter): Promise<IssueSummary[]> {
	const args = ['issue', 'list', '--limit', '100', '--json', issueFields];
	if (filter === 'assigned') {
		args.push('--assignee', '@me');
	} else if (filter === 'mine') {
		args.push('--author', '@me');
	} else if (filter === 'closed') {
		args.push('--state', 'closed');
	}
	return (await ghJson<unknown[]>(cwd, args)).map(parseIssueSummary);
}

export async function issue(cwd: string, number: number, url?: string): Promise<IssueDetails> {
	return parseIssueDetails(
		await ghJson(cwd, [
			'issue',
			'view',
			conversationTarget('issue', number, url),
			'--json',
			`${issueFields},body,createdAt,assignees`
		])
	);
}

/** Close an open issue, or reopen a closed one. */
export async function setIssueOpen(
	cwd: string,
	number: number,
	open: boolean,
	url?: string
): Promise<void> {
	await gh(cwd, ['issue', open ? 'reopen' : 'close', conversationTarget('issue', number, url)]);
}
