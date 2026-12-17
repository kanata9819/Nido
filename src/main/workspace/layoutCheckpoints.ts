import type { BrowserWindow } from 'electron';
import { writeLayout, type SavedLayout } from './persistence';
import { WorkspaceCheckpoints } from './workspaceCheckpoints';
import type { WorkspaceRegistry } from './workspaceRegistry';
import type { AppState } from '../ipc/handlers';
import type { NidoEvent, SavedWorkspace } from '../../shared/types';
import { untitledRecoveryLimitMessage } from '../../shared/recovery';

/** How often the layout is saved in the background, in milliseconds. */
const checkpointInterval = 5000;

/**
 * Saves the open workspaces' layout while the app runs, so a crash loses little, and once
 * more at shutdown. Background saves start only once workspaces were restored or created.
 */
export class LayoutCheckpoints {
	private ready = false;
	// The next write replaces the backup too, so closed drafts do not come back from it.
	private replaceBackup?: object;
	// The close request captured when the current write's layout was collected.
	private collectedBackup?: object;
	private lastSnapshots = new Map<string, SavedWorkspace>();
	private readonly checkpoints: WorkspaceCheckpoints;

	constructor(
		private readonly window: BrowserWindow,
		private readonly state: AppState,
		private readonly registry: WorkspaceRegistry,
		private readonly layoutPath: string,
		send: (event: NidoEvent) => void
	) {
		this.checkpoints = new WorkspaceCheckpoints(
			() => this.collect(),
			(layout) => this.write(layout),
			(error) =>
				send({
					type: 'notification',
					id: state.active,
					title: 'Workspace recovery',
					message: String(error).includes(untitledRecoveryLimitMessage)
						? untitledRecoveryLimitMessage
						: String(error),
					severity: 'error'
				}),
			() => this.replaceBackup !== undefined
		);
		const timer = setInterval(() => void this.checkpoints.save(), checkpointInterval);
		timer.unref();
		window.once('closed', () => {
			clearInterval(timer);
			this.checkpoints.dispose();
		});
	}

	/** Allow background saves: there is a layout worth keeping now. */
	start(restored: [string, SavedWorkspace][] = []): void {
		if (restored.length) {
			this.state.githubTabs = new Map(
				restored.flatMap(([id, saved]) =>
					saved.githubTabs ? [[id, saved.githubTabs]] : []
				)
			);
		}
		for (const [id, saved] of restored) {
			this.lastSnapshots.set(id, saved);
		}
		this.ready = true;
	}

	/** Pause background saves until workspaces are restored or created again. */
	reset(): void {
		this.ready = false;
		this.replaceBackup = undefined;
		this.collectedBackup = undefined;
		this.lastSnapshots.clear();
		this.checkpoints.reset();
	}

	/** Save now, also replacing the backup (after a workspace was closed on purpose). */
	async saveReplacingBackup(): Promise<void> {
		const token = {};
		this.replaceBackup = token;
		for (
			let attempt = 0;
			attempt < 5 && this.replaceBackup === token && this.canCheckpoint();
			attempt++
		) {
			await this.checkpoints.save();
		}
	}

	/**
	 * Write the layout one last time before quitting, after any background write. Before any
	 * workspace was restored or created, the saved layout is left as it is: quitting then (as
	 * right after a crash restart) must not replace the recovery data with an empty layout.
	 */
	async saveFinal(): Promise<void> {
		if (!this.ready) {
			return;
		}
		await this.checkpoints.idle();
		const ids = this.registry.orderedIds();
		// The window as it was when quitting began; it can change or close during the snapshots.
		const window = this.windowLayout();
		const workspaces = await Promise.all(
			ids.map((id) => this.registry.snapshotOf(id, { includeUntitled: false }))
		);
		await writeLayout(
			this.layoutPath,
			this.layout(ids, this.state.active, workspaces, window),
			{ replaceBackup: true }
		);
	}

	private canCheckpoint(): boolean {
		const { state } = this;
		return this.ready && !state.prompting && !state.closing && !this.window.isDestroyed();
	}

	private windowLayout(): NonNullable<SavedLayout['window']> {
		const bounds = this.window.getNormalBounds();
		return { width: bounds.width, height: bounds.height, maximized: this.window.isMaximized() };
	}

	private layout(
		ids: string[],
		active: string,
		workspaces: SavedWorkspace[],
		window = this.windowLayout()
	): SavedLayout {
		return {
			version: 1,
			window,
			workspaces: workspaces.map((workspace, index) => ({
				...workspace,
				githubTabs: this.state.githubTabs?.get(ids[index])
			})),
			active: Math.max(0, ids.indexOf(active))
		};
	}

	/** The current layout, or undefined when it should not be saved right now. */
	private async collect(): Promise<SavedLayout | undefined> {
		if (!this.canCheckpoint()) {
			return;
		}
		const { registry, state } = this;
		const ids = registry.orderedIds();
		const active = state.active;
		const replace = this.replaceBackup;
		const workspaces = await this.snapshots(ids);
		// The layout may have changed while the snapshots were taken; the next save sees it.
		if (
			!workspaces ||
			!this.canCheckpoint() ||
			(!replace && active !== state.active) ||
			JSON.stringify(ids) !== JSON.stringify(registry.orderedIds())
		) {
			return;
		}
		this.lastSnapshots = new Map(ids.map((id, index) => [id, workspaces[index]]));
		this.collectedBackup = replace;
		return this.layout(ids, state.active, workspaces);
	}

	/** Reuse the last snapshot only for workspaces waiting for Neovim input. */
	private async snapshots(ids: string[]): Promise<SavedWorkspace[] | undefined> {
		const { registry, state } = this;
		const running = ids.filter((id) => registry.sessions.has(id));
		const current = running.map((id) => registry.sessions.get(id)!);
		try {
			// Fast mode queries remain available while Vim waits for a prompt or a key.
			const modes = await Promise.all(
				current.map((s) => s.client.request('nvim_get_mode', []))
			);
			const blocked = new Set(
				running.filter((_, index) => {
					const mode = modes[index] as { mode?: string; blocking: boolean };
					// Reply prompts (r/rm/r?) can report blocking=false while waiting for input.
					return mode.blocking || Boolean(mode.mode?.startsWith('r'));
				})
			);
			return await Promise.all(
				ids.map((id) => {
					if (blocked.has(id)) {
						const saved = this.lastSnapshots.get(id);
						if (saved) {
							// History may have been turned off since: keep its drafts out then.
							return state.historyEnabled === false
								? { ...saved, untitled: undefined, currentUntitled: undefined }
								: saved;
						}
						const { root, kind, terminalId } = registry.describe(id);
						// New workspaces may not have a checkpoint yet. Keep at least their tab.
						return {
							root,
							kind,
							...(terminalId ? { terminal: true } : {}),
							files: [],
							current: ''
						};
					}
					return registry.snapshotOf(id, {
						restoreScroll: false,
						includeUntitled: state.historyEnabled !== false
					});
				})
			);
		} catch (error) {
			// A workspace closed or put to sleep meanwhile cancels its requests. The next
			// checkpoint sees the new layout, so this one is skipped instead of reported.
			if (
				current.some((s) => !s.running || registry.sessions.get(s.workspace.id) !== s) ||
				!ids.every((id) => registry.known(id))
			) {
				return;
			}
			throw error;
		}
	}

	private async write(layout: SavedLayout): Promise<void> {
		// Use the close request captured with this snapshot. A newer close needs another write.
		const replace = this.collectedBackup;
		await writeLayout(this.layoutPath, layout, { replaceBackup: replace !== undefined });
		// A close during this write requested another backup replacement.
		if (this.replaceBackup === replace) {
			this.replaceBackup = undefined;
		}
	}
}
