import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Lightbulb, Sparkles, X } from 'lucide-react';
import { onNidoEvent } from '../../nidoEvents';
import { useI18n } from '../../i18n';
import type { CodeActionItem } from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor } from '../../ui/popupPosition';
import styles from './CodeActionsMenu.module.css';

interface CodeActionsMenuState {
	generation: number;
	items: CodeActionItem[];
}

function firstEnabledIndex(items: CodeActionItem[]): number {
	const index = items.findIndex((item) => !item.disabled);
	return index >= 0 ? index : 0;
}

function stepEnabledIndex(items: CodeActionItem[], current: number, delta: -1 | 1): number {
	if (items.length === 0) {
		return 0;
	}
	for (let step = 1; step <= items.length; step++) {
		const next = (current + delta * step + items.length) % items.length;
		if (!items[next].disabled) {
			return next;
		}
	}
	return current;
}

/**
 * Quick Fix / Code Action card (Ctrl+. / gra) and cursor-line lightbulb button.
 */
const CodeActionsMenu = memo(function CodeActionsMenu({
	id,
	input,
	onError,
	hidden = false
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	onError: (message: string) => void;
	hidden?: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	const [menu, setMenu] = useState<CodeActionsMenuState>();
	const [selected, setSelected] = useState(0);
	const [hint, setHint] = useState<{ available: boolean; preferred: boolean }>({
		available: false,
		preferred: false
	});
	const [lightbulbTop, setLightbulbTop] = useState<number>();
	const [previousHidden, setPreviousHidden] = useState(hidden);
	if (hidden !== previousHidden) {
		setPreviousHidden(hidden);
		if (hidden) {
			setMenu(undefined);
			setHint({ available: false, preferred: false });
		}
	}

	const card = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const openRef = useRef(false);

	useEffect(() => {
		if (hidden && openRef.current) {
			openRef.current = false;
			void window.nido.clearCodeActions(id).catch(() => {});
		}
	}, [hidden, id]);

	const close = (): void => {
		openRef.current = false;
		setMenu(undefined);
		input.current?.focus();
		void window.nido.clearCodeActions(id).catch(() => {});
	};

	const applyItem = (item: CodeActionItem): void => {
		if (!menu || item.disabled) {
			return;
		}
		const generation = menu.generation;
		openRef.current = false;
		setMenu(undefined);
		input.current?.focus();
		void window.nido
			.applyCodeAction(id, item.index, generation)
			.catch((e) => onError(String(e)));
	};

	useEffect(() => {
		if (hidden) {
			return;
		}
		return onNidoEvent((event) => {
			if (event.id !== id) {
				return;
			}
			if (event.type === 'codeActionHint') {
				setHint({ available: event.available, preferred: event.preferred });
				return;
			}
			if (event.type === 'codeActions') {
				if (event.items.length === 0) {
					openRef.current = false;
					if (card.current?.contains(document.activeElement)) {
						input.current?.focus();
					}
					setMenu(undefined);
				} else {
					openRef.current = true;
					setMenu({ generation: event.generation, items: event.items });
					setSelected(firstEnabledIndex(event.items));
				}
			}
		});
	}, [id, hidden, input]);

	useLayoutEffect(() => {
		const anchor = input.current;
		if (hidden || !hint.available || menu || !anchor) {
			return;
		}
		const host = anchor.parentElement;
		const updateTop = (): void => {
			const top = anchor.offsetTop;
			if (top < 0 || (host && top >= host.clientHeight)) {
				setLightbulbTop(undefined);
			} else {
				setLightbulbTop(Math.max(4, top));
			}
		};
		updateTop();
		const observer = new MutationObserver(updateTop);
		observer.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		return () => observer.disconnect();
	}, [hint.available, menu, hidden, input]);

	useLayoutEffect(() => {
		const element = card.current;
		const anchor = input.current;
		if (hidden || !menu || !element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const position = (): void => placeNearCursor(element, anchor, host);
		position();
		list.current?.focus();
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		const anchorObserver = new MutationObserver(position);
		anchorObserver.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		const outside = (event: PointerEvent): void => {
			if (!element.contains(event.target as Node)) {
				openRef.current = false;
				setMenu(undefined);
				void window.nido.clearCodeActions(id).catch(() => {});
			}
		};
		document.addEventListener('pointerdown', outside, true);
		return () => {
			observer.disconnect();
			anchorObserver.disconnect();
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [id, menu, input, hidden]);

	useEffect(() => {
		if (!menu || !list.current) {
			return;
		}
		const active = list.current.querySelector<HTMLElement>('[data-selected="true"]');
		active?.scrollIntoView({ block: 'nearest' });
	}, [menu, selected]);

	if (hidden) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}

	if (!menu) {
		if (!hint.available || lightbulbTop === undefined) {
			return <OverlayPresence>{null}</OverlayPresence>;
		}
		return (
			<OverlayPresence>
				<button
					type="button"
					className={styles.lightbulb}
					style={{ top: `${lightbulbTop}px` }}
					data-code-action-lightbulb
					data-preferred={hint.preferred}
					aria-label={t('Quick Fix (Ctrl+.)')}
					title={t('Quick Fix (Ctrl+.)')}
					onMouseDown={(event) => event.preventDefault()}
					onClick={(event) => {
						event.stopPropagation();
						input.current?.focus();
						void window.nido.codeActions(id).catch((e) => onError(String(e)));
					}}
				>
					<Lightbulb size={13} />
				</button>
			</OverlayPresence>
		);
	}

	return (
		<OverlayPresence>
			<div
				ref={card}
				className={styles.card}
				role="dialog"
				aria-label={t('Code actions')}
				data-code-actions
				onClick={(event) => event.stopPropagation()}
				onWheel={(event) => event.stopPropagation()}
				onKeyDown={(event) => {
					event.stopPropagation();
					const key = event.key;
					const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
					if (key === 'Escape' || (ctrl && key.toLowerCase() === 'c')) {
						event.preventDefault();
						close();
						return;
					}
					if (
						!event.ctrlKey &&
						!event.altKey &&
						!event.metaKey &&
						!event.nativeEvent.isComposing
					) {
						if (key === 'ArrowDown' || key === 'j') {
							event.preventDefault();
							setSelected((current) => stepEnabledIndex(menu.items, current, 1));
						} else if (key === 'ArrowUp' || key === 'k') {
							event.preventDefault();
							setSelected((current) => stepEnabledIndex(menu.items, current, -1));
						} else if (key === 'Home') {
							event.preventDefault();
							setSelected(firstEnabledIndex(menu.items));
						} else if (key === 'End') {
							event.preventDefault();
							const last = menu.items.length - 1;
							setSelected(
								menu.items[last] && !menu.items[last].disabled
									? last
									: stepEnabledIndex(menu.items, 0, -1)
							);
						} else if (key === 'Enter' || key === ' ') {
							if ((event.target as HTMLElement | null)?.closest('header button')) {
								return;
							}
							event.preventDefault();
							const item = menu.items[selected];
							if (item) {
								applyItem(item);
							}
						} else if (/^[1-9]$/.test(key)) {
							const item = menu.items[Number(key) - 1];
							if (item && !item.disabled) {
								event.preventDefault();
								applyItem(item);
							}
						}
					}
				}}
			>
				<header>
					<Lightbulb size={15} />
					<strong>{t('Code actions')}</strong>
					<button
						type="button"
						aria-label={t('Close')}
						title={t('Close')}
						onClick={close}
					>
						<X size={14} />
					</button>
				</header>
				<div
					ref={list}
					className={styles.list}
					tabIndex={0}
					role="listbox"
					aria-label={t('Code actions')}
				>
					{menu.items.map((item, idx) => (
						<button
							key={item.index}
							type="button"
							tabIndex={-1}
							role="option"
							aria-selected={idx === selected}
							className={styles.item}
							data-selected={idx === selected}
							disabled={Boolean(item.disabled)}
							title={item.disabled || item.title}
							onMouseEnter={() => {
								if (!item.disabled) {
									setSelected(idx);
								}
							}}
							onClick={() => applyItem(item)}
						>
							<span className={styles.index}>{idx < 9 ? idx + 1 : ''}</span>
							<span className={styles.title}>{item.title}</span>
							{item.isPreferred && (
								<span className={styles.badge}>
									<Sparkles size={9} /> {t('Preferred')}
								</span>
							)}
						</button>
					))}
				</div>
				<footer>
					<span>j / k</span>
					<span>Enter · {t('Apply')}</span>
					<span>Esc</span>
				</footer>
			</div>
		</OverlayPresence>
	);
});

export default CodeActionsMenu;
