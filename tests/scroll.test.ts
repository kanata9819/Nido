import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScrollQueue, editorWheelMotion, scrollOffset } from '../src/renderer/src/editor/scroll';
import { EditorScroll } from '../src/renderer/src/editor/editorScroll';
import { Grid } from '../src/renderer/src/grid/grid';
import type { Redraw } from '../src/shared/types';

test('zero-duration motion settles even before the first clock tick', () => {
	assert.equal(scrollOffset(12, 0, 0), 0);
	assert.equal(scrollOffset(0, 0, 0), 0);
	assert.equal(Math.abs(scrollOffset(-12, 0, 0)), 0);
});

test('fast gestures keep their speed until the actual file boundary in both directions', () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const sent: number[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (_id: string, lines: number): Promise<void> => {
					sent.push(lines);
				},
				prefetchScroll: async (): Promise<void> => {}
			}
		}
	});
	try {
		for (const direction of [-1, 1]) {
			sent.length = 0;
			const grid = new Grid();
			grid.apply([
				['grid_resize', [1, 20, 12]],
				['nido_scroll_cache', [direction < 0, false, direction > 0, true]],
				['flush']
			]);
			grid.apply([
				['nido_scroll', [1, 0, 11, 0, 20, -direction * 8, 0, false]],
				['grid_scroll', [1, 0, 11, 0, 20, -direction * 8, 0]],
				['flush']
			]);
			assert.equal(grid.limitScroll(direction * 60), direction * 8);
			const scrolling = new EditorScroll({
				id: 'alpha',
				grid,
				enabled: () => true,
				schedule: () => {},
				onError: (error) => {
					throw error;
				},
				onCompletion: () => {}
			});
			try {
				scrolling.request(direction * 60, true, 120, 0);
				scrolling.request(direction * 60, true, 120, 8);
				scrolling.advance(24, true);
				scrolling.flush();
				assert.equal(
					sent.reduce((total, lines) => total + lines, 0),
					direction * 8,
					'A fast gesture must reach the edge without easing over the shorter distance'
				);
				assert.equal(
					scrolling.animating,
					false,
					'Motion stops as soon as it hits the edge'
				);
				scrolling.request(direction * 0.25, true, 0);
				assert.equal(grid.scrollPreview, direction * 8);
				scrolling.request(-direction * 0.25, true, 0);
				assert.equal(grid.scrollPreview, direction * 7.75);
			} finally {
				scrolling.dispose();
			}
		}
	} finally {
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('animated wheel steps interpolate distance, coalesce reversals and finish immediately when disabled', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const sent: number[] = [];
	const completions: Promise<void>[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (_id: string, lines: number): Promise<void> => {
					sent.push(lines);
				},
				prefetchScroll: async (): Promise<void> => {}
			}
		}
	});
	const grid = new Grid();
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => {
			throw error;
		},
		onCompletion: (promise) => {
			completions.push(promise);
		}
	});
	const step = async (now: number, animate = true): Promise<void> => {
		scrolling.advance(now, animate);
		scrolling.flush();
		scrolling.acknowledge(true);
		await Promise.all(completions);
	};
	const distance = (): number => sent.reduce((sum, lines) => sum + lines, 0);
	try {
		scrolling.request(1, true, 120, 0);
		assert.equal(sent.length, 0, 'A wheel detent must not jump a whole line during input');
		await step(16);
		assert.ok(
			distance() > 0 && distance() < 1,
			'The first paint advances a fraction of a line'
		);
		const first = distance();
		await step(32);
		assert.ok(distance() > first && distance() < 1);
		await step(120);
		assert.equal(distance(), 1, 'Easing preserves the exact wheel distance');
		assert.equal(scrolling.animating, false);

		scrolling.request(3, true, 120, 200);
		await step(224);
		const beforeReversal = distance();
		scrolling.request(-3, true, 120, 224);
		await step(240);
		assert.ok(distance() < beforeReversal, 'An opposite detent reverses the remaining motion');
		await step(344);
		assert.ok(Math.abs(distance() - 1) < 1e-10, 'Retargeting never loses queued distance');

		scrolling.request(2, false, 120, 400);
		await step(416);
		await step(432, false);
		assert.ok(
			Math.abs(distance() - 3) < 1e-10,
			'Disabling animation commits the remaining distance'
		);
		assert.equal(scrolling.animating, false);

		scrolling.request(2, true, 120, 500);
		await step(516);
		scrolling.stop();
		const stopped = distance();
		await step(700);
		assert.equal(distance(), stopped, 'Editing or clicking cancels unpainted wheel movement');

		grid.apply([['nido_pixel_scroll', [0, true, undefined, true]], ['flush']]);
		scrolling.request(-20, true, 120, 800);
		scrolling.request(1, true, 120, 801);
		await step(817);
		assert.ok(
			distance() > stopped,
			'At BOF, an outward detent must not swallow the reverse gesture'
		);
		await step(921);
		assert.ok(Math.abs(distance() - stopped - 1) < 1e-10);

		scrolling.stop();
		grid.apply([
			['grid_resize', [1, 20, 4]],
			['nido_scroll_cache', [undefined, false, true, true]],
			['flush']
		]);
		const atEnd = distance();
		scrolling.request(20, true, 120, 1000);
		scrolling.request(-1, true, 120, 1001);
		await step(1017);
		assert.ok(distance() < atEnd, 'At EOF, reverse input also responds immediately');
		await step(1121);
		assert.ok(Math.abs(distance() - atEnd + 1) < 1e-10);
	} finally {
		scrolling.dispose();
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('touchpad interpolation fills input gaps and stays responsive while native replies are delayed', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	try {
		for (const direction of [-1, 1]) {
			let applied = 0;
			const pending: { lines: number; resolve: () => void }[] = [];
			const completions: Promise<void>[] = [];
			Object.defineProperty(globalThis, 'window', {
				configurable: true,
				value: {
					nido: {
						scroll: (_id: string, lines: number): Promise<void> =>
							new Promise((resolve) => pending.push({ lines, resolve })),
						prefetchScroll: async (): Promise<void> => {}
					}
				}
			});
			const grid = new Grid();
			const scrolling = new EditorScroll({
				id: 'alpha',
				grid,
				enabled: () => true,
				schedule: () => {},
				onError: (error) => {
					throw error;
				},
				onCompletion: (promise) => {
					completions.push(promise);
				}
			});
			const frames: number[] = [];
			const inputs = [0, 24, 56, 80, 120, 152, 176];
			const position = (): number => applied + grid.scrollPreview;
			try {
				for (let now = 0; now <= 216; now += 8) {
					if (inputs.includes(now)) scrolling.request(direction * 0.3, true, 40, now);
					scrolling.advance(now, true);
					scrolling.flush();
					const before = position();
					if (now && now % 64 === 0 && pending.length) {
						const reply = pending.shift()!;
						applied += reply.lines;
						grid.scrollFraction = applied;
						scrolling.acknowledge(true);
						reply.resolve();
						await Promise.all(completions.slice());
						assert.ok(
							Math.abs(position() - before) < 1e-10,
							'a delayed acknowledgement must not jump'
						);
					}
					frames.push(direction * position());
				}
				assert.ok(
					frames[1] > 0 && frames[1] < 0.3,
					'the first frame must respond without jumping'
				);
				assert.ok(
					frames[2] > frames[1],
					'paint frames between touchpad inputs must keep moving'
				);
				for (let index = 1; index < frames.length; index++) {
					assert.ok(
						frames[index] >= frames[index - 1] - 1e-10,
						'delayed replies must not reverse motion'
					);
					assert.ok(
						frames[index] - frames[index - 1] < 0.25,
						'input bursts must not become whole steps'
					);
				}
				assert.ok(
					Math.abs(frames.at(-1)! - inputs.length * 0.3) < 1e-10,
					'touchpad motion settles within 40ms of the last input'
				);
				assert.equal(scrolling.animating, false);
			} finally {
				scrolling.dispose();
				while (pending.length) {
					pending.shift()!.resolve();
					await Promise.all(completions.slice());
				}
			}
		}
	} finally {
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('pixel gestures preserve their distance across compact CodeLens rows in both directions', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	try {
		for (const height of [18, 23]) {
			for (const direction of [-1, 1]) {
				const grid = new Grid();
				grid.pixelScrollEnabled = true;
				grid.apply([
					['grid_resize', [1, 20, 16]],
					['hl_attr_define', [1, {}, {}, [{ hi_name: 'NidoCodeLens' }]]],
					...[1, 5, 9].map((row): Redraw[number] => [
						'grid_line',
						[1, row, 0, [['Run Tests', 1]]]
					]),
					['flush']
				]);
				grid.prepareLayout(180, 8, height);
				grid.scrollFraction = direction < 0 ? 8 : 0;
				const origin = grid.rowTop(grid.scrollFraction);
				const completions: Promise<void>[] = [];
				Object.defineProperty(globalThis, 'window', {
					configurable: true,
					value: {
						nido: {
							scroll: async (_id: string, lines: number): Promise<void> => {
								grid.scrollFraction += lines;
							},
							prefetchScroll: async (): Promise<void> => {}
						}
					}
				});
				const scrolling = new EditorScroll({
					id: 'alpha',
					grid,
					enabled: () => true,
					schedule: () => {},
					onError: (error) => assert.fail(String(error)),
					onCompletion: (promise) => completions.push(promise)
				});
				try {
					for (let step = 1; step <= 20; step++) {
						scrolling.request((direction * 4.5) / height, false);
						scrolling.flush();
						scrolling.acknowledge(true);
						await Promise.all(completions.splice(0));
						assert.ok(
							Math.abs(
								grid.rowTop(grid.scrollFraction) - origin - direction * step * 4.5
							) < 1e-8,
							'compact annotations must not change physical input distance'
						);
					}
				} finally {
					scrolling.dispose();
				}
			}
		}
	} finally {
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('non-pixel gestures retain native row distances and the reserved command row', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const sent: number[] = [];
	const completions: Promise<void>[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (_id: string, lines: number): Promise<void> => {
					sent.push(lines);
				},
				prefetchScroll: async (): Promise<void> => {}
			}
		}
	});
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 20, 12]], ['flush']]);
	grid.prepareLayout(180, 8, 18);
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => assert.fail(String(error)),
		onCompletion: (promise) => completions.push(promise)
	});
	try {
		for (let step = 0; step < 3; step++) {
			scrolling.request(0.25, true);
			scrolling.flush();
			scrolling.acknowledge(true);
			await Promise.all(completions.splice(0));
			assert.equal(grid.contentHeight, 162, 'scroll input must not shrink the viewport');
		}
		assert.deepEqual(sent, [0.25, 0.25, 0.25]);
	} finally {
		scrolling.dispose();
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('cold gestures send movement first and refill the final direction after reversing', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const calls: (string | boolean | undefined)[][] = [];
	const completions: Promise<void>[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (): Promise<void> => {
					calls.push(['scroll']);
				},
				prefetchScroll: async (_id: string, down?: boolean): Promise<void> => {
					calls.push(['prefetch', down]);
				}
			}
		}
	});
	try {
		for (const [first, second] of [
			[-7, -7],
			[7, 7],
			[-7, 7],
			[-0.25, -0.25],
			[0.25, 0.25],
			[-0.25, 0.25]
		]) {
			calls.length = 0;
			completions.length = 0;
			const grid = new Grid();
			// A sub-line gesture can exhaust the preview at a fractional boundary too.
			if (Math.abs(first) < 1 && first > 0) grid.scrollFraction = 0.99;
			const scrolling = new EditorScroll({
				id: 'alpha',
				grid,
				enabled: () => true,
				schedule: () => {},
				onError: (error) => {
					throw error;
				},
				onCompletion: (promise) => {
					completions.push(promise);
				}
			});
			try {
				scrolling.request(first, true);
				scrolling.request(second, true);
				assert.deepEqual(calls, [['scroll'], ['prefetch', first > 0]]);
				await Promise.all(completions);
				assert.deepEqual(
					calls,
					first === second
						? [['scroll'], ['prefetch', first > 0]]
						: [['scroll'], ['prefetch', first > 0], ['prefetch', second > 0]]
				);
				await Promise.all(completions);
			} finally {
				scrolling.dispose();
			}
		}
	} finally {
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('warming fills both empty caches, below first, and waits while scrolling is busy', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const calls: (string | boolean | undefined)[][] = [];
	const completions: Promise<void>[] = [];
	let replyScroll = (): void => {};
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: (): Promise<void> => {
					calls.push(['scroll']);
					return new Promise((resolve) => (replyScroll = resolve));
				},
				prefetchScroll: async (
					_id: string,
					down?: boolean,
					_scrolling?: boolean,
					both?: boolean
				): Promise<void> => {
					calls.push(['prefetch', down, both]);
				}
			}
		}
	});
	const grid = new Grid();
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => {
			throw error;
		},
		onCompletion: (promise) => {
			completions.push(promise);
		}
	});
	try {
		// A jump left nothing cached on either side.
		assert.equal(grid.needsLowerRows && grid.needsUpperRows, true);
		assert.equal(scrolling.warm(), true);
		await Promise.all(completions);
		assert.deepEqual(calls, [['prefetch', true, true]]);
		// A scroll in flight would race the refill; warming reports that it must wait.
		calls.length = 0;
		completions.length = 0;
		scrolling.request(-0.25, true);
		await Promise.all(completions.slice(1));
		const prefetched = calls.filter(([name]) => name === 'prefetch').length;
		assert.equal(scrolling.pending, true);
		assert.equal(scrolling.warm(), false);
		assert.equal(calls.filter(([name]) => name === 'prefetch').length, prefetched);
		replyScroll();
	} finally {
		scrolling.dispose();
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('horizontal gestures without lookahead defer prefetch until vertical input needs it', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const calls: unknown[][] = [];
	const completions: Promise<void>[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (
					_id: string,
					lines: number,
					_follow: boolean,
					_pixel: boolean,
					columns?: number
				): Promise<void> => {
					calls.push(['scroll', lines, columns]);
				},
				prefetchScroll: async (_id: string, down?: boolean): Promise<void> => {
					calls.push(['prefetch', down]);
				}
			}
		}
	});
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 20, 12]], ['flush']]);
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => {
			throw error;
		},
		onCompletion: (promise) => completions.push(promise)
	});
	try {
		for (const columns of [2, 2, -4]) {
			scrolling.requestHorizontal(columns, false, false);
			scrolling.acknowledge(true);
			await Promise.all(completions.splice(0));
		}
		assert.deepEqual(calls, [
			['scroll', 0, 2],
			['scroll', 0, 2],
			['scroll', 0, -4]
		]);
		scrolling.request(2, false);
		scrolling.acknowledge(true);
		await Promise.all(completions.splice(0));
		assert.deepEqual(calls.slice(3), [
			['scroll', 2, undefined],
			['prefetch', true]
		]);
	} finally {
		scrolling.dispose();
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('animated cursor-following horizontal input looks ahead and settles on its destination', async () => {
	const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
	let native = 0;
	const targets: number[] = [];
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: {
			nido: {
				scroll: async (
					_id: string,
					_lines: number,
					follow: boolean,
					_pixel: boolean,
					columns: number
				) => {
					assert.ok(follow);
					native += columns;
					targets.push(native);
				}
			}
		}
	});
	const grid = new Grid();
	grid.apply([['grid_resize', [1, 80, 20]], ['flush']]);
	let completion: Promise<void> | undefined;
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => assert.fail(String(error)),
		onCompletion: (promise) => {
			completion = promise;
		}
	});
	try {
		for (const delta of [16, -16]) {
			targets.length = 0;
			scrolling.requestHorizontal(delta, true, true, 120, 0);
			for (let time = 4; time <= 120; time += 4) {
				scrolling.advance(time, true);
				scrolling.acknowledge(true, native);
				await completion;
			}
			// Lookahead keeps the shown position within drawn columns during the gesture.
			assert.ok(targets.length < 4);
			assert.equal(
				scrolling.horizontalColumn - scrolling.horizontalOffset,
				delta > 0 ? 16 : 0
			);
			// Once it stops, Neovim settles on the destination, so a following cursor ends there.
			scrolling.alignHorizontal();
			scrolling.acknowledge(true, native);
			await completion;
			assert.equal(native, delta > 0 ? 16 : 0);
			assert.ok(targets.every((target) => target >= 0));
		}
	} finally {
		scrolling.dispose();
		if (previous) Object.defineProperty(globalThis, 'window', previous);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('late replies from a previous buffer cannot complete a new scroll or refill', async () => {
	const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
	const replies: (() => void)[] = [];
	const completions: Promise<void>[] = [];
	const deferred = (): Promise<void> => new Promise((resolve) => replies.push(resolve));
	Object.defineProperty(globalThis, 'window', {
		configurable: true,
		value: { nido: { scroll: deferred, prefetchScroll: deferred } }
	});
	const grid = new Grid();
	const scrolling = new EditorScroll({
		id: 'alpha',
		grid,
		enabled: () => true,
		schedule: () => {},
		onError: (error) => {
			throw error;
		},
		onCompletion: (promise) => completions.push(promise)
	});
	try {
		scrolling.request(-7, true);
		assert.equal(replies.length, 2);
		scrolling.reset();
		scrolling.request(7, true);
		assert.equal(replies.length, 4);
		replies[0]();
		replies[1]();
		await Promise.all(completions.slice(0, 2));
		assert.equal(scrolling.pending, true);
		assert.equal(scrolling.prefetchPending, true);
		assert.equal(grid.scrollPreview, 7);
		scrolling.acknowledge(true);
		replies[2]();
		replies[3]();
		await Promise.all(completions);
		assert.equal(scrolling.pending, false);
		assert.equal(scrolling.prefetchPending, false);
	} finally {
		replies.forEach((reply) => reply());
		scrolling.dispose();
		if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
		else Reflect.deleteProperty(globalThis, 'window');
	}
});

test('horizontal wheel bursts coalesce with vertical movement without adding vertical preview', () => {
	const queue = new ScrollQueue();
	queue.enqueue(0, false, 2);
	assert.deepEqual(queue.start(), { lines: 0, follow: false, columns: 2 });
	assert.equal(queue.preview, 0);
	queue.enqueue(1.5, false, 2500);
	queue.enqueue(0.5, false, -3);
	assert.equal(queue.start(), undefined);
	queue.acknowledge();
	queue.complete();
	assert.equal(queue.finish(), true);
	let columns = 0;
	let lines = 0;
	while (queue.hasQueued) {
		const command = queue.start()!;
		assert.ok(Math.abs(command.columns ?? 0) <= 1000);
		columns += command.columns ?? 0;
		lines += command.lines;
		queue.acknowledge();
		queue.complete();
		queue.finish();
	}
	assert.equal(columns, 2497);
	assert.equal(lines, 2);
	queue.enqueue(0, false, 5);
	queue.cancelQueued();
	assert.equal(queue.hasQueued, false);
	assert.equal(queue.preview, 0);
});

for (const first of ['reply', 'redraw'] as const) {
	test(`wheel input waits for both reply and redraw when ${first} arrives first`, () => {
		const queue = new ScrollQueue();
		queue.enqueue(0.25, true);
		assert.deepEqual(queue.start(), { lines: 0.25, follow: true });
		queue.enqueue(0.5, false);

		if (first === 'reply') queue.complete();
		else queue.acknowledge();
		assert.equal(queue.finish(), false);
		assert.equal(queue.start(), undefined);
		assert.equal(queue.preview, first === 'reply' ? 0.75 : 0.5);

		if (first === 'reply') queue.acknowledge();
		else queue.complete();
		assert.equal(queue.finish(), true);
		assert.equal(queue.preview, 0.5);
		assert.deepEqual(queue.start(), { lines: 0.5, follow: false });
	});
}

test('large wheel bursts preserve distance across bounded commands in both directions', () => {
	for (const distance of [2500.25, -2500.25]) {
		const queue = new ScrollQueue();
		queue.enqueue(distance, false);
		let total = 0;
		let commands = 0;
		while (queue.hasQueued) {
			const command = queue.start()!;
			assert.ok(Math.abs(command.lines) <= 1000);
			assert.equal(command.follow, false);
			total += command.lines;
			commands++;
			queue.acknowledge();
			queue.complete();
			assert.equal(queue.finish(), true);
		}
		assert.equal(total, distance);
		assert.equal(commands, 3);
		assert.equal(queue.preview, 0);
		assert.equal(queue.pending, false);
	}
});

test('reversing direction while a command is pending previews each movement once', () => {
	const queue = new ScrollQueue();
	queue.enqueue(1.5, true);
	queue.start();
	queue.enqueue(-2, true);
	queue.enqueue(0.25, false);
	assert.equal(queue.preview, -0.25);
	queue.acknowledge();
	assert.equal(queue.preview, -1.75);
	queue.complete();
	queue.finish();
	assert.deepEqual(queue.start(), { lines: -1.75, follow: false });
});

test('canceling queued input retains the outstanding command until its redraw arrives', () => {
	const queue = new ScrollQueue();
	queue.enqueue(0.5, true);
	queue.start();
	queue.enqueue(3, true);
	queue.cancelQueued();
	assert.equal(queue.preview, 0.5);
	assert.equal(queue.hasQueued, false);
	queue.complete();
	assert.equal(queue.finish(), false);
	queue.acknowledge();
	assert.equal(queue.preview, 0);
	assert.equal(queue.finish(), true);
	assert.equal(queue.start(), undefined);
});

test('a failed command clears its preview and allows the next gesture without a redraw', () => {
	const queue = new ScrollQueue();
	queue.enqueue(2, true);
	queue.start();
	queue.enqueue(3, true);
	queue.fail();
	assert.equal(queue.preview, 0);
	queue.complete();
	assert.equal(queue.finish(), true);
	queue.enqueue(-0.5, false);
	assert.deepEqual(queue.start(), { lines: -0.5, follow: false });
});

test('editor wheel motion separates touchpad pixels, wheel notches and sideways gestures', () => {
	const surface = { clientWidth: 800, clientHeight: 400 };
	const view = { surface, lineHeight: 20, cellWidth: 10 };
	const idle = { remainder: 0, time: 0 };
	const wheel = (
		deltaX: number,
		deltaY: number,
		deltaMode = 0,
		shiftKey = false
	): Parameters<typeof editorWheelMotion>[0] => ({ deltaX, deltaY, deltaMode, shiftKey });

	// Touchpad pixels move by fractional rows without counting as a notch.
	assert.deepEqual(editorWheelMotion(wheel(0, 10), view, idle, 1000), {
		horizontalWheel: idle,
		motion: { lines: 0.25, columns: 0, discrete: false }
	});
	// A line-mode notch moves whole rows at once.
	assert.deepEqual(editorWheelMotion(wheel(0, 3, 1), view, idle, 1000).motion, {
		lines: 1.5,
		columns: 0,
		discrete: true
	});
	// Shift+wheel scrolls sideways by columns.
	assert.deepEqual(editorWheelMotion(wheel(0, 100, 0, true), view, idle, 1000), {
		horizontalWheel: { remainder: 0, time: 1000 },
		motion: { lines: 0, columns: 5, discrete: true }
	});
	// Mostly vertical diagonal gestures carry their sideways remainder to the next event.
	const diagonal = editorWheelMotion(wheel(12, 40), view, idle, 1000);
	assert.deepEqual(diagonal.horizontalWheel, { remainder: 6, time: 1000 });
	assert.equal(diagonal.motion?.lines, 1);
	assert.equal(diagonal.motion?.columns, 0);
	// Repeated cross-axis noise during a vertical gesture must never accumulate a column.
	let previous = diagonal.horizontalWheel;
	for (let step = 0; step < 20; step++) {
		const result = editorWheelMotion(wheel(2, 16), view, previous, 1010 + step * 8);
		assert.deepEqual(result.motion, { lines: 0.4, columns: 0, discrete: false });
		assert.equal(result.horizontalWheel.remainder, 0);
		previous = result.horizontalWheel;
	}
	assert.equal(
		editorWheelMotion(wheel(12, 40), view, diagonal.horizontalWheel, 1100).motion?.columns,
		1
	);
	// The remainder is dropped after 200ms without wheel input.
	assert.equal(
		editorWheelMotion(wheel(12, 40), view, diagonal.horizontalWheel, 1300).motion?.columns,
		0
	);
	// A zero delta moves nothing.
	assert.equal(editorWheelMotion(wheel(0, 0), view, idle, 1000).motion, undefined);
});

test('editor wheel motion reads the surface size only for page deltas', () => {
	let reads = 0;
	const surface = {
		get clientWidth() {
			reads++;
			return 800;
		},
		get clientHeight() {
			reads++;
			return 400;
		}
	};
	const view = { surface, lineHeight: 20, cellWidth: 10 };
	editorWheelMotion(
		{ deltaX: 0, deltaY: 10, deltaMode: 0, shiftKey: false },
		view,
		{ remainder: 0, time: 0 },
		0
	);
	assert.equal(reads, 0);
	reads = 0;
	editorWheelMotion(
		{ deltaX: 0, deltaY: 1, deltaMode: 2, shiftKey: false },
		view,
		{ remainder: 0, time: 0 },
		0
	);
	assert.equal(reads, 3);
});

test('Grid clears scroll caches instead of caching partial-height horizontal split scrolls', () => {
	const grid = new Grid();
	grid.apply([
		['grid_resize', [1, 20, 12]],
		['nido_scroll', [1, 0, 11, 0, 20, 2, 0, false]],
		['grid_scroll', [1, 0, 11, 0, 20, 2, 0]],
		['flush']
	]);
	assert.equal(grid.historyRows.length, 2);

	// Scrolling only the top pane of a horizontal split (bottom = 5 < rows - 1 = 11) must clear
	// scroll caches rather than treating the split as a full-viewport vertical scroll.
	grid.apply([
		['nido_scroll', [1, 0, 5, 0, 20, 1, 0, false]],
		['grid_scroll', [1, 0, 5, 0, 20, 1, 0]],
		['flush']
	]);
	assert.equal(grid.historyRows.length, 0);
	assert.equal(grid.futureRows.length, 0);
});
