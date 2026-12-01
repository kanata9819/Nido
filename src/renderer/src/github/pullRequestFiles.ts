import type {
	PullRequestDetails,
	PullRequestDiffTarget,
	PullRequestFile
} from '../../../shared/github';
import { splitDiff } from '../git/diff/splitDiff';

// The changed files listed for an opened pull request.

/** The patch of each file, read for one head commit against one base. */
export interface PullRequestDiffSnapshot {
	head: string;
	target: PullRequestDiffTarget;
	files: Map<string, string>;
}

/** A listed file; `historical` marks one known only from a review thread. */
export type DisplayedPullRequestFile = PullRequestFile & { historical?: true };

export interface DisplayedPullRequest extends PullRequestDetails {
	files: DisplayedPullRequestFile[];
}

/** The snapshot when it was read for the pull request's current head and base. */
export function currentDiff(
	details: PullRequestDetails,
	snapshot: PullRequestDiffSnapshot | undefined
): PullRequestDiffSnapshot | undefined {
	return snapshot &&
		snapshot.head === details.headRefOid &&
		snapshot.target.url === details.url &&
		snapshot.target.baseRefName === details.baseRefName &&
		snapshot.target.baseRefOid === details.baseRefOid
		? snapshot
		: undefined;
}

/** Count the added and removed lines of a patch. */
function countChanges(patch: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const row of splitDiff(patch)) {
		if (row.after?.changed) {
			additions += 1;
		}
		if (row.before?.changed) {
			deletions += 1;
		}
	}
	return { additions, deletions };
}

/**
 * The files to list: those GitHub reports, then those only the diff has, then (without a
 * current diff) the previously selected file, and last the files that only review threads
 * mention.
 */
export function displayedFiles(
	details: PullRequestDetails,
	diff: PullRequestDiffSnapshot | undefined,
	previousFile: DisplayedPullRequestFile | undefined
): DisplayedPullRequestFile[] {
	const files: DisplayedPullRequestFile[] = [...details.files];
	const listed = new Set(files.map((file) => file.path));
	if (diff) {
		for (const [path, patch] of diff.files) {
			if (listed.has(path)) {
				continue;
			}
			files.push({ path, ...countChanges(patch) });
			listed.add(path);
		}
	}
	// The selected file can be known only from the previous patch. Keep its view mounted
	// while the patch is unavailable so an open draft stays accessible.
	if (!diff && previousFile && !previousFile.historical && !listed.has(previousFile.path)) {
		files.push(previousFile);
		listed.add(previousFile.path);
	}
	for (const thread of details.threads) {
		if (thread.path && !listed.has(thread.path)) {
			files.push({ path: thread.path, additions: 0, deletions: 0, historical: true });
			listed.add(thread.path);
		}
	}
	return files;
}
