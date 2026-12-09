import { isDeepStrictEqual } from 'node:util';
import type { SavedLayout } from './persistence';

/**
 * Saves the workspace layout (open workspaces, files and cursors) in the background so it can
 * be restored on the next launch, even after a crash. Coalesces saves and lets shutdown finish
 * after any in-flight write.
 */
export class WorkspaceCheckpoints {
	private pending?: Promise<void>;
	private queued = false;
	// Snapshots keep immutable draft lines shared until Neovim's changedtick advances.
	private saved?: SavedLayout;
	private disposed = false;
	private reportedError = false;

	constructor(
		private readonly snapshot: () => Promise<SavedLayout | undefined>,
		private readonly write: (layout: SavedLayout) => Promise<void>,
		private readonly onError: (error: unknown) => void,
		private readonly shouldWriteUnchanged: () => boolean = () => false
	) {}

	/**
	 * Save a fresh snapshot. A save requested while another is running is queued, and all such
	 * requests share one follow-up save. Unchanged layouts are skipped unless a write is requested for another reason.
	 */
	save(): Promise<void> {
		if (this.disposed) {
			return Promise.resolve();
		}
		if (this.pending) {
			this.queued = true;
			return this.pending;
		}
		this.pending = (async () => {
			const layout = await this.snapshot();
			if (!layout || this.disposed) {
				return;
			}
			if (!this.shouldWriteUnchanged() && isDeepStrictEqual(layout, this.saved)) {
				return;
			}
			await this.write(layout);
			this.saved = layout;
			this.reportedError = false;
		})()
			.catch((error: unknown) => {
				if (!this.reportedError && !this.disposed) {
					this.onError(error);
				}
				this.reportedError = true;
			})
			.finally(() => {
				this.pending = undefined;
				if (this.queued && !this.disposed) {
					// Save requests received during I/O share one fresh snapshot. Returning
					// the follow-up also keeps idle() and the original callers waiting for it.
					this.queued = false;
					return this.save();
				}
				return undefined;
			});
		return this.pending;
	}

	/** Resolves once no save is running, so shutdown can wait for the last write. */
	idle(): Promise<void> {
		return this.pending ?? Promise.resolve();
	}

	/** Stop saving; later save() calls do nothing. */
	dispose(): void {
		this.disposed = true;
	}

	/** Forget the last saved snapshot so the next cycle after recovery writes freshly. */
	reset(): void {
		this.queued = false;
		this.saved = undefined;
		this.reportedError = false;
	}
}
