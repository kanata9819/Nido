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
	setViewport
}: {
	menu: Menu | undefined;
	hidden: boolean;
	listId: string;
	gridRef: RefObject<Grid>;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	cardRef: RefObject<HTMLDivElement | null>;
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
		const element = cardRef.current;
		const list = element?.querySelector<HTMLElement>('[role="listbox"]');
		if (!list) {
			return;
		}
		const top = list.scrollTop;
		const height = list.clientHeight;
		setViewport((previous) =>
			previous.top === top && previous.height === height ? previous : { top, height }
		);
	}, [cardRef, setViewport]);

	const position = useCallback((): void => {
		const element = cardRef.current;
		const anchor = inputRef.current;
		if (!element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const list = element.querySelector<HTMLElement>('[role="listbox"]')!;
		const { cellWidth, cellHeight, horizontalGutter, horizontalOffset, surfaceLeft } =
			gridRef.current;
		const top = anchor.offsetTop + cellHeight + 6;
		if (placement.current?.element !== element) {
			placement.current = {
				element,
				above: top + element.offsetHeight > host.clientHeight - cellHeight,
				height: list.offsetHeight
			};
		}
		placement.current.height = Math.max(placement.current.height, list.offsetHeight);
		list.style.minHeight = `${placement.current.height}px`;
		const anchorLeft =
			surfaceLeft +
			menuColumn.current * cellWidth +
			(menuColumn.current >= horizontalGutter ? horizontalOffset : 0);
		element.style.left = `${Math.max(6, Math.min(anchorLeft, host.clientWidth - element.offsetWidth - 6))}px`;
		element.style.top = `${Math.max(
			6,
			Math.min(
				placement.current.above ? anchor.offsetTop - element.offsetHeight - 6 : top,
				host.clientHeight - element.offsetHeight - 6
			)
		)}px`;
		updateViewport();
	}, [cardRef, inputRef, gridRef, updateViewport]);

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
		return () => {
			observer.disconnect();
			cursorObserver.disconnect();
			anchor.removeAttribute('aria-autocomplete');
			anchor.removeAttribute('aria-controls');
			anchor.removeAttribute('aria-activedescendant');
			placement.current = undefined;
			const list = element.querySelector<HTMLElement>('[role="listbox"]');
			if (list) {
				list.style.minHeight = '';
			}
		};
	}, [open, listId, cardRef, inputRef, position]);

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
