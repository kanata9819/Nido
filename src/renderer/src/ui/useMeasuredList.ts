import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

interface Measurements<T> {
	items: readonly T[];
	width: number;
	heights: Map<number, number>;
}

interface MeasuredList {
	height: number;
	rows: { index: number; top: number }[] | undefined;
	scrolled: (list: HTMLElement) => void;
}

/** Index of the row spanning a pixel offset, or the final row at the end. */
function rowAt(offsets: number[], top: number): number {
	let left = 0;
	let right = offsets.length - 1;
	while (left + 1 < right) {
		const mid = Math.floor((left + right) / 2);
		if (offsets[mid] <= top) {
			left = mid;
		} else {
			right = mid;
		}
	}
	return left;
}

/** Keep a large list's DOM bounded while allowing mounted rows to wrap to their natural height. */
export function useMeasuredList<T>(
	listRef: RefObject<HTMLElement | null>,
	items: readonly T[],
	selected: number,
	enabled: boolean,
	estimate: (item: T, index: number) => number
): MeasuredList {
	const [viewport, setViewport] = useState({ top: 0, height: 300 });
	const [measurements, setMeasurements] = useState<Measurements<T>>();
	const offsets = useMemo(() => {
		if (!enabled) {
			return [0];
		}
		const heights = measurements?.items === items ? measurements.heights : undefined;
		const positions = [0];
		for (const [index, item] of items.entries()) {
			positions.push(positions[index] + (heights?.get(index) ?? estimate(item, index)));
		}
		return positions;
	}, [enabled, items, measurements, estimate]);
	const first = Math.max(0, rowAt(offsets, viewport.top) - 6);
	const end = Math.min(items.length, rowAt(offsets, viewport.top + viewport.height) + 7);
	// Only an offscreen selection adds a node to the observed window.
	const extraRow =
		selected >= 0 && selected < items.length && (selected < first || selected >= end)
			? selected
			: undefined;

	const offsetsRef = useRef(offsets);
	const rangeRef = useRef({ first, end });
	useLayoutEffect(() => {
		offsetsRef.current = offsets;
		rangeRef.current = { first, end };
	}, [offsets, first, end]);

	// Re-render only when scrolling crosses a row boundary (or container resize changes the window).
	const scrolled = useCallback((list: HTMLElement): void => {
		const top = list.scrollTop;
		const height = list.clientHeight || 300;
		const currentOffsets = offsetsRef.current;
		const count = Math.max(0, currentOffsets.length - 1);
		const nextFirst = Math.max(0, rowAt(currentOffsets, top) - 6);
		const nextEnd = Math.min(count, rowAt(currentOffsets, top + height) + 7);
		if (nextFirst !== rangeRef.current.first || nextEnd !== rangeRef.current.end) {
			setViewport({ top, height });
		}
	}, []);

	useLayoutEffect(() => {
		const list = listRef.current;
		if (!enabled || !list) {
			return;
		}
		scrolled(list);
		const observer = new ResizeObserver(() => scrolled(list));
		observer.observe(list);
		return () => observer.disconnect();
	}, [enabled, listRef, scrolled]);

	useLayoutEffect(() => {
		const list = listRef.current;
		if (!enabled || !list) {
			return;
		}
		const nodes = Array.from(list.querySelectorAll<HTMLElement>('[data-virtual-row]'));
		function measure(): void {
			const width = list!.clientWidth;
			const rows = nodes.map((node): [number, number] => [
				Number(node.dataset.virtualRow),
				Math.ceil(node.getBoundingClientRect().height)
			]);
			setMeasurements((previous) => {
				const current =
					previous?.items === items && previous.width === width
						? previous.heights
						: undefined;
				if (
					current &&
					rows.every(([index, height]) => !height || current.get(index) === height)
				) {
					return previous;
				}
				const heights = new Map(current);
				for (const [index, height] of rows) {
					if (height > 0) {
						heights.set(index, height);
					}
				}
				return { items, width, heights };
			});
		}
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(list);
		for (const node of nodes) {
			observer.observe(node);
		}
		return () => observer.disconnect();
	}, [enabled, items, first, end, extraRow, listRef]);

	const rows = enabled
		? Array.from({ length: end - first }, (_, offset) => ({
				index: first + offset,
				top: offsets[first + offset]
			}))
		: undefined;
	if (rows && extraRow !== undefined) {
		rows.splice(extraRow < first ? 0 : rows.length, 0, {
			index: extraRow,
			top: offsets[extraRow]
		});
	}
	return { height: offsets[offsets.length - 1], rows, scrolled };
}
