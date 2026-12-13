import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import type { Grid } from '../../../grid/grid';
import type { ListViewport } from '../../../ui/virtualRows';
import type { Menu } from './useCompletionMenu';

/**
 * Place the menu (`cardRef`) at the cursor, and report its list's scroll position for virtual
 * rendering. The menu opens above or below the cursor and keeps that side while it stays open,
 * so it does not jump as the items change. The input carries the menu for assistive technology.
 */
export function useMenuPlacement({
	menu,
	hidden,
	listId,
	gridRef,
	inputRef,
	cardRef,
	listRef,
	setViewport
}: {
	menu: Menu | undefined;
	hidden: boolean;
	listId: string;
	gridRef: RefObject<Grid>;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	cardRef: RefObject<HTMLDivElement | null>;
	listRef: RefObject<HTMLDivElement | null>;
	setViewport: (update: (previous: ListViewport) => ListViewport) => void;
}): void {
	const placement = useRef<
		{ element: HTMLDivElement; above: boolean; height: number } | undefined
	>(undefined);
	const menuColumn = useRef(0);
	const open = !!menu?.items.length && !hidden;
	const column = menu?.column;
	const row = menu?.row;
	const items = menu?.items;
	const selected = menu?.selected ?? -1;

	const updateViewport = useCallback((): void => {
		const list = listRef.current;
		if (!list) {
			return;
		}
		const top = list.scrollTop;
		const height = list.clientHeight;
		setViewport((previous) =>
			previous.top === top && previous.height === height ? previous : { top, height }
		);
	}, [listRef, setViewport]);

	const position = useCallback((): void => {
		const element = cardRef.current;
		const anchor = inputRef.current;
		const list = listRef.current;
		if (!element || !anchor || !list) {
			return;
		}
		const host = element.parentElement!;
		const { cellWidth, cellHeight, horizontalGutter, horizontalOffset, surfaceLeft } =
			gridRef.current;
		// Batch all DOM layout reads before style writes to avoid forced synchronous reflows.
		const anchorTop = anchor.offsetTop;
		const hostWidth = host.clientWidth;
		const hostHeight = host.clientHeight;
		const elementWidth = element.offsetWidth;
		const rawElementHeight = element.offsetHeight;
		const listHeight = list.offsetHeight;
		const scrollTop = list.scrollTop;
		const listClientHeight = list.clientHeight;

		const top = anchorTop + cellHeight + 6;
		const isNewPlacement = placement.current?.element !== element;
		if (isNewPlacement) {
			placement.current = {
				element,
				above: top + rawElementHeight > hostHeight - cellHeight,
				height: listHeight
			};
		}
		const previousMinHeight = placement.current!.height;
		const nextMinHeight = Math.max(previousMinHeight, listHeight);
		placement.current!.height = nextMinHeight;
		const growth = Math.max(0, nextMinHeight - listHeight);
		const elementHeight = rawElementHeight + growth;
		const anchorLeft =
			surfaceLeft +
			menuColumn.current * cellWidth +
			(menuColumn.current >= horizontalGutter ? horizontalOffset : 0);

		if (isNewPlacement || nextMinHeight !== previousMinHeight) {
			list.style.minHeight = `${nextMinHeight}px`;
		}
		element.style.left = `${Math.max(6, Math.min(anchorLeft, hostWidth - elementWidth - 6))}px`;
		element.style.top = `${Math.max(
			6,
			Math.min(
				placement.current!.above ? anchorTop - elementHeight - 6 : top,
				hostHeight - elementHeight - 6
			)
		)}px`;
		const viewportHeight = listClientHeight + growth;
		setViewport((previous) =>
			previous.top === scrollTop && previous.height === viewportHeight
				? previous
				: { top: scrollTop, height: viewportHeight }
		);
	}, [cardRef, inputRef, listRef, gridRef, setViewport]);

	// Keep observers and static ARIA attributes alive across selection changes.
	useLayoutEffect(() => {
		const element = cardRef.current;
		const anchor = inputRef.current;
		if (!open || !element || !anchor) {
			placement.current = undefined;
			return;
		}
		const host = element.parentElement!;
		anchor.setAttribute('aria-autocomplete', 'list');
		anchor.setAttribute('aria-controls', listId);
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		const cursorObserver = new MutationObserver(position);
		cursorObserver.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		const list = listRef.current;
		return () => {
			observer.disconnect();
			cursorObserver.disconnect();
			anchor.removeAttribute('aria-autocomplete');
			anchor.removeAttribute('aria-controls');
			anchor.removeAttribute('aria-activedescendant');
			placement.current = undefined;
			if (list) {
				list.style.minHeight = '';
			}
		};
	}, [open, listId, cardRef, inputRef, listRef, position]);

	// Reposition only when the menu's anchor or item list changes.
	useLayoutEffect(() => {
		if (!open || column === undefined) {
			return;
		}
		menuColumn.current = column;
		position();
	}, [open, column, row, items, position]);

	// Track active selection without recreating observers or recalculating popup placement.
	useLayoutEffect(() => {
		const element = cardRef.current;
		const anchor = inputRef.current;
		if (!open || !element || !anchor) {
			return;
		}
		if (selected >= 0) {
			anchor.setAttribute('aria-activedescendant', `${listId}-${selected}`);
		} else {
			anchor.removeAttribute('aria-activedescendant');
		}
		element.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
		updateViewport();
	}, [open, selected, items, listId, cardRef, inputRef, updateViewport]);
}
