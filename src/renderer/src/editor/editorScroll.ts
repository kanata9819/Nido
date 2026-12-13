import type { Grid } from '../grid/grid';
import { ScrollQueue, scrollOffset } from './scroll';
import { HorizontalScroll } from './horizontalScroll';

/** What an EditorScroll needs from its editor. */
interface Options {
	id: string;
	grid: Grid;
	/** Whether the editor may scroll now (it is active and not behind a dialog). */
	enabled: () => boolean;
	/** Request a repaint on the next animation frame. */
	schedule: () => void;
	onError: (error: unknown) => void;
	/** Receives every scroll request, so a sticky-scroll jump can wait for them. */
	onCompletion: (promise: Promise<void>) => void;
}

/**
 * Scrolling of one editor. Wheel input is shown at once by moving the drawn grid
 * (`scrollPreview`), while the matching scroll is sent to Neovim, one request at a time
 * (ScrollQueue). When Neovim's redraw arrives the preview shrinks by the scrolled amount.
 * Rows above and below the viewport are prefetched so the preview has something to show.
 *
 * Wheel scrolling can also be eased: the gesture's distance is spread over a few frames.
 */
export class EditorScroll {
	private readonly queue = new ScrollQueue();
	private readonly horizontal = new HorizontalScroll();
	// Whether the rows beyond the viewport need refilling; `down` is the last scroll direction.
	private prefetchNeeded = true;
	private down = false;
	private fetching = false;
	private disposed = false;
	private paused = false;
	// Grows on reset, so replies to requests from before it are ignored.
	private generation = 0;
	// Shortly after scrolling stops, a fractional horizontal offset is settled to whole columns.
	private settleTimer?: ReturnType<typeof setTimeout>;
	private settleAt = 0;
	// Settling keeps the sideways gesture's cursor behavior, so a following cursor is not detached.
	private horizontalFollow = false;
	// Input waiting for the scroll requests in flight to finish (stopForInput).
	private idleWaiters: (() => void)[] = [];
	// Eased vertical wheel movement, in lines, advanced on animation frames.
	private wheelMotion?: {
		distance: number;
		remaining: number;
		start: number;
		follow: boolean;
		duration: number;
	};
	// Eased sideways wheel movement, in columns, advanced on animation frames.
	private horizontalMotion?: {
		distance: number;
		remaining: number;
		start: number;
		follow: boolean;
		duration: number;
	};

	constructor(private readonly options: Options) {}

	/** Whether a scroll request is waiting for Neovim. */
	get pending(): boolean {
		return this.queue.pending;
	}

	/** The sideways pixel offset drawn ahead of Neovim's horizontal scroll. */
	get horizontalOffset(): number {
		return this.horizontal.offset;
	}

	/** The first column Neovim shows (its leftcol). */
	get horizontalColumn(): number {
		return this.horizontal.native;
	}

	get horizontalActive(): boolean {
		return this.horizontal.active;
	}

	/** Neovim reported its leftcol after something else than a wheel scrolled sideways. */
	observeHorizontal(column: number): void {
		if (this.horizontal.acknowledge(column, 0)) {
			this.queue.cancelHorizontal();
		}
	}

	/** Apply the rest of an eased sideways gesture now, e.g. before switching axes. */
	finishHorizontalMotion(): void {
		const motion = this.horizontalMotion;
		this.horizontalMotion = undefined;
		if (motion?.remaining) {
			this.shiftHorizontal(
				motion.remaining,
				motion.follow,
				true,
				Math.abs(motion.distance) / 4
			);
		}
	}

	/** Stop sideways scrolling where it is. */
	stopHorizontal(): void {
		this.horizontalMotion = undefined;
		this.horizontal.stop(this.queue.pendingColumns);
		this.queue.cancelHorizontal();
	}

	/** Settle a sideways offset to whole columns. Returns whether one was still unsettled. */
	alignHorizontal(): boolean {
		if (
			!this.horizontal.active ||
			(Math.abs(this.horizontal.offset) <= 1 && Math.abs(this.queue.pendingColumns) <= 1)
		) {
			return false;
		}
		if (!this.pending) {
			const columns = this.horizontal.settle();
			if (columns) {
				this.move(0, this.horizontalFollow, columns);
			}
		}
		return true;
	}

	discardHorizontalFrame(): void {
		this.horizontal.discardFrame();
	}

	/** Whether a prefetch request is running. */
	get prefetchPending(): boolean {
		return this.fetching;
	}

	/** Whether an eased wheel gesture is still moving. */
	get animating(): boolean {
		return this.wheelMotion !== undefined || this.horizontalMotion !== undefined;
	}

	/** Whether the preview has run out of prefetched rows in its direction. */
	get needsPrefetch(): boolean {
		return (
			this.prefetchNeeded &&
			// An exhausted preview must send native movement immediately, even below one line.
			((this.queue.preview < 0 && this.options.grid.canPreviewUpwardScroll) ||
				(this.queue.preview > 0 && this.options.grid.canPreviewDownwardScroll))
		);
	}

	/** Whether a prefetch should start now. */
	get canPrefetch(): boolean {
		return this.needsPrefetch && !this.fetching && !this.pending && this.options.enabled();
	}

	/** The prefetched rows no longer match, for example after an edit. */
	invalidatePrefetch(): void {
		this.prefetchNeeded = true;
	}

	/** Forget everything in flight, for example after the grid was cleared. */
	reset(): void {
		this.generation++;
		this.queue.reset();
		this.horizontal.reset();
		this.fetching = false;
		this.prefetchNeeded = true;
		this.stop();
		this.resolveIdle();
	}

	/** Drop queued scrolling while the editor is disabled, and settle again once enabled. */
	pauseIfDisabled(): void {
		if (!this.options.enabled()) {
			this.paused = true;
			this.wheelMotion = undefined;
			this.horizontalMotion = undefined;
			this.queue.cancelQueued();
			this.horizontal.stop(this.queue.pendingColumns, true);
			this.options.grid.scrollPreview = 0;
			this.resolveIdle();
		} else if (this.paused) {
			this.paused = false;
			if (this.horizontal.active) {
				this.deferSettle();
			}
		}
	}

	/**
	 * Stop for editing input. A following cursor may sit on columns scrolled ahead of the shown
	 * view, so Neovim is first scrolled back to it; the returned promise settles once it has.
	 */
	stopForInput(): Promise<void> | undefined {
		const { grid } = this.options;
		const shown =
			this.horizontalFollow && this.horizontal.active
				? Math.round(this.horizontal.native - this.horizontal.offset)
				: undefined;
		const wasScrolling =
			grid.scrolling || !!grid.scrollPreview || this.horizontal.active || this.animating;
		this.stop(false, wasScrolling);
		const columns = shown === undefined ? 0 : this.horizontal.moveTo(shown);
		if (!columns || !this.options.enabled()) {
			return undefined;
		}
		// A lost reply must not hold typing back for long.
		const idle = new Promise<void>((resolve) => {
			this.idleWaiters.push(resolve);
			setTimeout(resolve, 500);
		});
		this.move(0, true, columns);
		return idle;
	}

	private resolveIdle(): void {
		if (this.pending || this.queue.hasQueued) {
			return;
		}
		for (const resolve of this.idleWaiters.splice(0)) {
			resolve();
		}
	}

	/** Stop all motion and the preview; `preserveHorizontal` keeps the sideways position. */
	stop(preserveHorizontal = false, repaint = true): void {
		this.wheelMotion = undefined;
		this.horizontalMotion = undefined;
		this.queue.cancelQueued();
		this.horizontal.stop(this.queue.pendingColumns, preserveHorizontal);
		this.options.grid.scrollPreview = 0;
		this.options.grid.scrolling = false;
		clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
		if (preserveHorizontal && this.horizontal.active) {
			this.deferSettle();
		}
		if (repaint) {
			this.options.schedule();
		}
	}

	private deferSettle(): void {
		this.settleAt = performance.now() + 160;
		this.settleTimer ??= setTimeout(this.settle, 160);
	}

	private settle = (): void => {
		this.settleTimer = undefined;
		const remaining = this.settleAt - performance.now();
		if (remaining > 0) {
			this.settleTimer = setTimeout(this.settle, remaining);
			return;
		}
		if (this.animating || this.pending || this.queue.hasQueued || this.fetching) {
			this.settleTimer = setTimeout(this.settle, 40);
			return;
		}
		const columns = this.options.enabled() ? this.horizontal.settle() : 0;
		if (columns) {
			this.move(0, this.horizontalFollow, columns);
			return;
		}
		this.options.grid.scrolling = false;
		this.options.schedule();
	};

	/**
	 * Scroll by `lines` (fractional with pixel scrolling). With a `duration` the movement is
	 * eased over that many milliseconds; `follow` moves the cursor with the viewport.
	 */
	request(lines: number, follow: boolean, duration = 0, now = performance.now()): void {
		this.horizontal.invalidateLimit();
		// Retarget from the current position, preserving unconsumed distance through wheel bursts.
		if (duration) {
			const motion = this.wheelMotion;
			const offset = motion
				? scrollOffset(motion.distance, now - motion.start, motion.duration)
				: 0;
			// Keep the gesture's speed near file edges. Clamp each rendered step,
			// rather than easing over the shorter distance left to the boundary.
			const distance = offset + lines;
			const remaining = (motion?.remaining ?? 0) + lines;
			// Native requests are dispatched by paints, even if several inputs arrive per frame.
			this.wheelMotion = this.options.grid.limitScroll(remaining)
				? { distance, remaining, start: now, follow, duration }
				: undefined;
			this.options.schedule();
		} else {
			this.advance(now, false);
			const distance = this.options.grid.limitScroll(this.screenLines(lines));
			if (distance) {
				this.move(distance, follow);
			}
		}
	}

	/** Move eased gestures to where they are at `now`; without `animate` they finish at once. */
	advance(now: number, animate: boolean): void {
		const sideways = this.horizontalMotion;
		if (sideways) {
			const offset = animate
				? scrollOffset(sideways.distance, now - sideways.start, sideways.duration)
				: 0;
			const remaining = Math.abs(offset) < 0.001 ? 0 : offset;
			const columns = sideways.remaining - remaining;
			sideways.remaining = remaining;
			if (!remaining) {
				this.horizontalMotion = undefined;
			}
			if (columns) {
				// Size the native lookahead by the whole gesture, not this frame's sliver.
				this.shiftHorizontal(
					columns,
					sideways.follow,
					true,
					Math.abs(sideways.distance) / 4
				);
			}
		}
		const motion = this.wheelMotion;
		if (!motion) {
			return;
		}
		const offset = animate
			? scrollOffset(motion.distance, now - motion.start, motion.duration)
			: 0;
		const remaining = Math.abs(offset) < 0.001 ? 0 : offset;
		const delta = motion.remaining - remaining;
		const distance = this.screenLines(delta);
		const lines = this.options.grid.limitScroll(distance);
		motion.remaining = remaining;
		if (!remaining || lines !== distance) {
			this.wheelMotion = undefined;
		}
		if (lines) {
			this.move(lines, motion.follow);
		}
	}

	/**
	 * Convert a distance in standard rows into grid rows. Rows can differ in height (for example
	 * with virtual lines), so the distance is measured in pixels from the current position.
	 */
	private screenLines(lines: number): number {
		const grid = this.options.grid;
		const height = grid.cellHeight;
		if (!grid.pixelScrollEnabled || !grid.hasCodeLens || !height || !lines || grid.rows < 2) {
			return lines;
		}
		grid.prepareLayout(grid.contentHeight, grid.cellWidth, height);
		const position = grid.scrollFraction + grid.scrollPreview;
		let low = -grid.historyRows.length;
		let high = grid.rows - 1 + grid.futureRows.length;
		const minimum = grid.rowTop(low);
		const maximum = grid.rowTop(high);
		const origin =
			position < low
				? minimum + (position - low) * height
				: position > high
					? maximum + (position - high) * height
					: grid.rowTop(position);
		const target = origin + lines * height;
		// shortcut: unseen rows use standard height until their geometry is cached.
		if (target < minimum) {
			return low + (target - minimum) / height - position;
		}
		if (target >= maximum) {
			return high + (target - maximum) / height - position;
		}
		while (high - low > 1) {
			const middle = Math.floor((low + high) / 2);
			if (grid.rowTop(middle) <= target) {
				low = middle;
			} else {
				high = middle;
			}
		}
		const top = grid.rowTop(low);
		return low + (target - top) / (grid.rowTop(low + 1) - top) - position;
	}

	/** Scroll sideways by `columns`, eased with a `duration` like vertical wheel scrolling. */
	requestHorizontal(
		columns: number,
		follow: boolean,
		preview = true,
		duration = 0,
		now = performance.now()
	): void {
		if (!duration || !preview) {
			this.horizontalMotion = undefined;
			this.shiftHorizontal(columns, follow, preview);
			return;
		}
		// Retarget from the eased position, like vertical wheel bursts.
		const motion = this.horizontalMotion;
		const offset = motion
			? scrollOffset(motion.distance, now - motion.start, motion.duration)
			: 0;
		this.horizontalMotion = {
			distance: offset + columns,
			remaining: (motion?.remaining ?? 0) + columns,
			start: now,
			follow,
			duration
		};
		this.deferSettle();
		this.options.schedule();
	}

	/** Move sideways in the preview at once, asking Neovim to scroll some columns ahead. */
	private shiftHorizontal(
		columns: number,
		follow: boolean,
		preview: boolean,
		/** The eased gesture's speed; undefined when the movement is not eased. */
		easedSpeed?: number
	): void {
		this.deferSettle();
		// Keep both cached edges overlapping when a fast gesture reverses.
		const maxAhead = Math.max(
			1,
			Math.floor((this.options.grid.columns - this.options.grid.horizontalGutter - 1) / 2)
		);
		// An eased gesture shows fractional columns between Neovim's replies, so it needs drawn
		// columns ahead even when the cursor follows. Neovim keeps a cursor pushed by lookahead
		// at its starting column, so settling back returns it to where the gesture alone would.
		const speed = easedSpeed ?? Math.abs(columns);
		const ahead =
			preview &&
			!this.wheelMotion &&
			!this.queue.verticalPending &&
			(!follow || easedSpeed !== undefined)
				? Math.min(maxAhead, 32, Math.max(8, Math.ceil(speed * 4)))
				: 1;
		this.horizontalFollow = follow;
		const movement = this.horizontal.request(columns, ahead);
		if (movement) {
			this.move(0, follow, movement);
		} else {
			this.options.schedule();
		}
	}

	/** Preview a movement now and queue it for Neovim. */
	private move(lines: number, follow: boolean, columns = 0): void {
		const { grid, schedule } = this.options;
		grid.scrolling = true;
		this.deferSettle();
		this.queue.enqueue(lines, follow, columns);
		if (lines) {
			this.down = lines > 0;
		}
		grid.scrollPreview = this.queue.preview;
		if (
			columns ||
			(!this.fetching && (lines < 0 ? grid.needsUpperRows : grid.needsLowerRows))
		) {
			this.prefetchNeeded = true;
		}
		// Start native movement during input; paints stay coalesced on animation frames.
		if (columns || !this.needsPrefetch) {
			this.flush();
			// A cold fast gesture still needs a cache; send native movement first.
			if (lines && this.prefetchNeeded && !this.fetching && this.options.enabled()) {
				this.prefetch();
			}
		}
		schedule();
	}

	/**
	 * Called for each viewport change Neovim reports. `direct` ones answer our own scroll
	 * request; others (such as a jump) make the queued wheel movement obsolete.
	 */
	acknowledge(direct: boolean, column?: number): void {
		if (
			column !== undefined &&
			this.horizontal.acknowledge(column, direct ? this.queue.pendingColumns : 0)
		) {
			this.queue.cancelHorizontal();
		}
		if (direct && this.pending) {
			this.queue.acknowledge();
			this.options.grid.scrollPreview = this.queue.preview;
		} else if (!direct && !this.pending) {
			this.queue.cancelQueued();
			this.options.grid.scrollPreview = 0;
		}
	}

	/** The request in flight has both its reply and its redraw; send the next one. */
	finish(): void {
		if (!this.queue.finish()) {
			return;
		}
		if (this.queue.hasQueued) {
			// Dispatch after both the reply and redraw, without adding a frame of latency.
			if (!this.needsPrefetch) {
				this.flush();
			}
			this.options.schedule();
		}
		this.resolveIdle();
	}

	/** Send the queued movement to Neovim, unless a request is already in flight. */
	flush(): void {
		if (!this.options.enabled()) {
			return;
		}
		const command = this.queue.start();
		if (!command) {
			return;
		}
		const { id, grid, onError, onCompletion, schedule } = this.options;
		const generation = this.generation;
		const request = command.columns
			? window.nido.scroll(id, command.lines, command.follow, true, command.columns)
			: window.nido.scroll(id, command.lines, command.follow, true);
		onCompletion(
			request
				.then((result) => {
					if (result !== false || this.disposed || generation !== this.generation) {
						return;
					}
					// Neovim ignored this request while waiting for a key, so no redraw is coming.
					this.acknowledge(true);
					if (command.columns) {
						this.stopHorizontal();
					}
					schedule();
				})
				.catch((error) => {
					if (this.disposed || generation !== this.generation) {
						return;
					}
					this.queue.fail();
					this.horizontal.stop();
					this.wheelMotion = undefined;
					this.horizontalMotion = undefined;
					grid.scrollPreview = 0;
					onError(error);
					schedule();
				})
				.finally(() => {
					if (this.disposed || generation !== this.generation) {
						return;
					}
					this.queue.complete();
					this.finish();
				})
		);
	}

	/**
	 * Fill the caches above and below while nothing else is in flight, so the first wheel
	 * gesture after a jump has rows to preview instead of waiting for Neovim. Returns false
	 * when scrolling or a refill is still busy, so the caller can try again later.
	 */
	warm(): boolean {
		if (this.fetching || this.pending || this.queue.hasQueued || this.animating) {
			return false;
		}
		const { grid } = this.options;
		if (grid.needsLowerRows) {
			this.prefetch(true, grid.needsUpperRows);
		} else if (grid.needsUpperRows) {
			this.prefetch(false);
		}
		return true;
	}

	/**
	 * Ask Neovim to draw rows beyond the viewport, by default in the last scroll direction.
	 * With `both` Neovim alternates strips in both directions.
	 */
	prefetch(down = this.down, both = false): void {
		const generation = this.generation;
		this.prefetchNeeded = false;
		this.fetching = true;
		this.options.onCompletion(
			window.nido
				.prefetchScroll(this.options.id, down, this.options.grid.scrolling, both)
				.catch((error) => {
					if (!this.disposed && generation === this.generation) {
						this.options.onError(error);
					}
				})
				.finally(() => {
					if (this.disposed || generation !== this.generation) {
						return;
					}
					this.fetching = false;
					// Warm the final direction even if input stopped during the previous refill.
					if (
						down !== this.down &&
						(!both || this.options.grid.scrolling) &&
						this.options.enabled() &&
						(down ? this.options.grid.needsUpperRows : this.options.grid.needsLowerRows)
					) {
						this.prefetch(!down);
					}
					if (this.queue.hasQueued) {
						this.options.schedule();
					}
				})
		);
	}

	/** Stop all motion when the editor goes away. */
	dispose(): void {
		this.disposed = true;
		for (const resolve of this.idleWaiters.splice(0)) {
			resolve();
		}
		this.wheelMotion = undefined;
		this.horizontalMotion = undefined;
		clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
		this.options.grid.scrollPreview = 0;
		this.options.grid.scrolling = false;
	}
}
