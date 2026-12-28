const MAX_PENDING_EVENTS = 256;

export interface EventBuffer<T> {
	emit: (event: T) => void;
	subscribe: (listener: (event: T) => void) => () => void;
}

/**
 * Buffers events that arrive before any renderer subscriber attaches (such as startup CLI targets
 * or update-recovery notifications emitted on did-finish-load) and flushes them in FIFO order on a
 * microtask so sibling effects mounted in the same commit all receive them.
 */
export function createEventBuffer<T>(maxPending = MAX_PENDING_EVENTS): EventBuffer<T> {
	let pending: T[] = [];
	const listeners = new Set<(event: T) => void>();
	let flushScheduled = false;

	const deliver = (event: T): void => {
		for (const listener of [...listeners]) {
			if (listeners.has(listener)) {
				listener(event);
			}
		}
	};

	const scheduleFlush = (): void => {
		if (flushScheduled) {
			return;
		}
		flushScheduled = true;
		queueMicrotask(() => {
			flushScheduled = false;
			if (listeners.size === 0 || pending.length === 0) {
				return;
			}
			const queued = pending;
			pending = [];
			for (const event of queued) {
				deliver(event);
			}
		});
	};

	return {
		emit: (event) => {
			if (listeners.size === 0 || pending.length > 0) {
				if (pending.length < maxPending) {
					pending.push(event);
				}
				if (listeners.size > 0) {
					scheduleFlush();
				}
				return;
			}
			deliver(event);
		},
		subscribe: (listener) => {
			listeners.add(listener);
			if (pending.length > 0) {
				scheduleFlush();
			}
			return () => {
				listeners.delete(listener);
			};
		}
	};
}
