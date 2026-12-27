import { onNidoEvent } from '../../nidoEvents';
import { useErrorMessage, useI18n } from '../../i18n';
import {
	memo,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type RefObject
} from 'react';
import { Braces, CircleAlert, Info, Lightbulb, TriangleAlert, X } from 'lucide-react';
import styles from './TypeInformation.module.css';
import proseStyles from '../../ui/Prose.module.css';
import type { NidoEvent } from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor, placeNearPoint, type PopupAnchorPoint } from '../../ui/popupPosition';
import { vimKey } from '../../keyboard/keyboard';
import { cycleFocus, lineKeys, scrollLines, scrollPage } from '../../ui/popupKeys';
import HoverMarkdown from './hover/HoverMarkdown';

const severities = [
	{ label: 'Error', name: 'error', icon: CircleAlert },
	{ label: 'Warning', name: 'warning', icon: TriangleAlert },
	{ label: 'Information', name: 'info', icon: Info },
	{ label: 'Hint', name: 'hint', icon: Lightbulb }
] as const;

const copyMotions = {
	h: ['backward', 'character'],
	j: ['forward', 'line'],
	k: ['backward', 'line'],
	l: ['forward', 'character']
} as const;

function CopyText({
	text,
	label,
	close
}: {
	text: string;
	label: string;
	close: () => void;
}): React.JSX.Element {
	const field = useRef<HTMLDivElement>(null);
	const selecting = useRef(false);
	useLayoutEffect(() => {
		const element = field.current!;
		const preventEdits = (event: Event): void => event.preventDefault();
		element.addEventListener('beforeinput', preventEdits);
		element.focus();
		window.getSelection()?.setPosition(element, 0);
		element.parentElement!.scrollTop = 0;
		return () => element.removeEventListener('beforeinput', preventEdits);
	}, []);

	return (
		<div
			ref={field}
			className={styles.copyText}
			role="textbox"
			aria-label={label}
			aria-multiline="true"
			aria-readonly="true"
			contentEditable="plaintext-only"
			spellCheck={false}
			suppressContentEditableWarning
			onInput={(event) => {
				// Some IME input cannot be cancelled with beforeinput.
				const element = event.currentTarget;
				if (element.textContent !== text) {
					element.textContent = text;
					selecting.current = false;
					window.getSelection()?.setPosition(element.firstChild ?? element, 0);
				}
			}}
			onPointerDown={() => (selecting.current = false)}
			onKeyDown={(event) => {
				if (event.key === 'Tab') {
					return;
				}
				event.stopPropagation();
				if (event.key === 'Escape') {
					event.preventDefault();
					close();
					return;
				}
				if (
					event.ctrlKey ||
					event.altKey ||
					event.metaKey ||
					event.nativeEvent.isComposing
				) {
					return;
				}
				const element = event.currentTarget;
				const selection = window.getSelection();
				if (!selection || !element.contains(selection.focusNode)) {
					return;
				}
				if (event.key === 'v') {
					event.preventDefault();
					if (event.repeat) {
						return;
					}
					selection.collapse(selection.focusNode, selection.focusOffset);
					selecting.current = !selecting.current;
				} else if (Object.hasOwn(copyMotions, event.key)) {
					event.preventDefault();
					const [direction, granularity] =
						copyMotions[event.key as keyof typeof copyMotions];
					selection.modify(selecting.current ? 'extend' : 'move', direction, granularity);
					if (!selection.focusNode) {
						return;
					}
					const caret = document.createRange();
					caret.setStart(selection.focusNode, selection.focusOffset);
					caret.collapse(true);
					const { top, bottom } = caret.getBoundingClientRect();
					if (top || bottom) {
						const viewport = element.parentElement!;
						const bounds = viewport.getBoundingClientRect();
						viewport.scrollTop +=
							Math.min(0, top - bounds.top) + Math.max(0, bottom - bounds.bottom);
					}
				}
			}}
		>
			{text}
		</div>
	);
}

/** The first code block or table in view that is wider than the card, to scroll sideways. */
function wideBlockInView(body: HTMLElement): HTMLElement | undefined {
	const bounds = body.getBoundingClientRect();
	return [...body.querySelectorAll<HTMLElement>('pre, table')].find((node) => {
		const rect = node.getBoundingClientRect();
		return (
			node.scrollWidth > node.clientWidth &&
			rect.bottom > bounds.top &&
			rect.top < bounds.bottom
		);
	});
}

/**
 * The preview's keys: Esc or Ctrl+C close, Ctrl+D/U/F/B scroll, h/l scroll wide code
 * sideways, Tab cycles focus, and j/k and the page keys scroll. Any other key closes the card
 * and goes on to the editor, like moving away from a hover.
 */
function hoverKeyDown(
	event: React.KeyboardEvent,
	{
		body,
		card,
		close,
		send
	}: { body: HTMLElement; card: HTMLElement; close: () => void; send: (keys: string) => void }
): void {
	event.stopPropagation();
	const key = event.key.toLowerCase();
	const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
	if (ctrl && key === 'c') {
		const selection = window.getSelection();
		if (
			selection &&
			!selection.isCollapsed &&
			body.contains(selection.anchorNode) &&
			body.contains(selection.focusNode)
		) {
			return;
		}
	}
	if (event.key === 'Escape' || (ctrl && key === 'c')) {
		event.preventDefault();
		close();
	} else if (ctrl && ['d', 'u', 'f', 'b'].includes(key)) {
		event.preventDefault();
		scrollPage(body, key);
	} else if (
		!event.ctrlKey &&
		!event.altKey &&
		!event.metaKey &&
		!event.nativeEvent.isComposing &&
		['h', 'l', 'ArrowLeft', 'ArrowRight'].includes(event.key)
	) {
		event.preventDefault();
		const block = wideBlockInView(body);
		if (block) {
			block.scrollLeft += ['l', 'ArrowRight'].includes(event.key) ? 48 : -48;
		}
	} else if (event.key === 'Tab') {
		event.preventDefault();
		cycleFocus(
			[
				body.querySelector<HTMLElement>('[contenteditable]') ?? body,
				...card.querySelectorAll<HTMLElement>('button, a[href]')
			],
			event.shiftKey
		);
	} else if (!event.ctrlKey && !event.altKey && !event.metaKey && lineKeys.includes(event.key)) {
		event.preventDefault();
		scrollLines(body, key);
	} else if (
		!event.defaultPrevented &&
		!event.nativeEvent.isComposing &&
		event.nativeEvent.keyCode !== 229 &&
		// Enter and Space still activate a focused link or the close button.
		!(
			['Enter', ' '].includes(event.key) &&
			(event.target as HTMLElement).closest('a[href], button')
		)
	) {
		const keys = vimKey(event.nativeEvent);
		if (keys) {
			event.preventDefault();
			close();
			send(keys);
		}
	}
}

/**
 * The hover card (K or mouse hover in the editor): the language server's Markdown documentation
 * for the symbol under the cursor or pointer, with code blocks highlighted like the editor.
 * Keyboard hover opens unfocused first; a second K focuses it so it can be scrolled with the
 * keyboard, and a third K enters text selection. Esc returns to the editor.
 */
const TypeInformation = memo(function TypeInformation({
	id,
	input,
	fontFamily,
	hidden = false,
	getHoverAnchor,
	onHoverReset,
	onCardPointerEnter,
	onCardPointerLeave,
	dismissHoverRef
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	fontFamily: string;
	hidden?: boolean;
	getHoverAnchor?: () => PopupAnchorPoint | undefined;
	onHoverReset?: () => void;
	onCardPointerEnter?: () => void;
	onCardPointerLeave?: (focused: boolean) => void;
	dismissHoverRef?: RefObject<
		((dismissUnfocusedKeyboard?: boolean, hadPendingMouse?: boolean) => void) | null
	>;
}): React.JSX.Element | null {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [info, setInfo] = useState<Extract<NidoEvent, { type: 'hover' }>>();
	const [mouseAnchor, setMouseAnchor] = useState<PopupAnchorPoint>();
	const [focused, setFocused] = useState(false);
	const [linkError, setLinkError] = useState('');
	const [copyText, setCopyText] = useState<string>();
	// Grows when the card closes or changes, so a slow link opened from an older card is ignored.
	const linkRequest = useRef({ generation: 0 });
	const openRef = useRef(false);
	// Hiding the editor (for example behind a dialog) closes the card.
	const [previousHidden, setPreviousHidden] = useState(hidden);
	if (hidden !== previousHidden) {
		setPreviousHidden(hidden);
		if (hidden) {
			setInfo(undefined);
			setMouseAnchor(undefined);
			setFocused(false);
		}
	}
	const card = useRef<HTMLDivElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const prose = useRef<HTMLDivElement>(null);
	const close = (): void => {
		linkRequest.current.generation++;
		openRef.current = false;
		setInfo(undefined);
		setMouseAnchor(undefined);
		setFocused(false);
		onHoverReset?.();
		input.current?.focus();
		void window.nido.clearHover(id).catch(() => {});
	};

	useEffect(() => {
		if (hidden && openRef.current) {
			openRef.current = false;
			linkRequest.current.generation++;
			onHoverReset?.();
			void window.nido.clearHover(id).catch(() => {});
		}
	}, [hidden, id, onHoverReset]);

	useEffect(() => {
		if (!dismissHoverRef) {
			return;
		}
		dismissHoverRef.current = (dismissUnfocusedKeyboard = false, hadPendingMouse = false) => {
			if (info?.source === 'mouse' || (dismissUnfocusedKeyboard && info && !focused)) {
				linkRequest.current.generation++;
				openRef.current = false;
				setInfo(undefined);
				setMouseAnchor(undefined);
				setFocused(false);
				onHoverReset?.();
				void window.nido.clearHover(id).catch(() => {});
			} else if (!info && hadPendingMouse) {
				void window.nido.clearHover(id).catch(() => {});
			}
		};
		return () => {
			dismissHoverRef.current = null;
		};
	}, [dismissHoverRef, focused, id, info, onHoverReset]);

	// Show hover results for this workspace. A diagnostics popup replaces the card.
	useEffect(() => {
		if (hidden) {
			return;
		}
		const requests = linkRequest.current;
		const unsubscribe = onNidoEvent((event) => {
			if (event.type === 'diagnostics' && event.id === id && event.items.length) {
				requests.generation++;
				if (!event.focus && card.current?.contains(document.activeElement)) {
					input.current?.focus();
				}
				openRef.current = false;
				setInfo(undefined);
				setMouseAnchor(undefined);
				setFocused(false);
				onHoverReset?.();
				return;
			}
			if (event.type !== 'hover' || event.id !== id) {
				return;
			}
			requests.generation++;
			setLinkError('');
			setCopyText(undefined);
			const hasContent = Boolean(event.markdown || event.diagnostics?.length);
			if (!hasContent) {
				if (card.current?.contains(document.activeElement)) {
					input.current?.focus();
				}
				openRef.current = false;
				setInfo(undefined);
				setMouseAnchor(undefined);
				setFocused(false);
				onHoverReset?.();
				return;
			}
			openRef.current = true;
			if (event.source === 'mouse') {
				setMouseAnchor(getHoverAnchor?.());
			} else {
				setMouseAnchor(undefined);
				onHoverReset?.();
			}
			setInfo(event);
		});
		return () => {
			requests.generation++;
			unsubscribe();
		};
	}, [id, input, hidden, getHoverAnchor, onHoverReset]);

	// Position the card, focus it when requested, and close it on a click outside.
	useLayoutEffect(() => {
		const element = card.current;
		const anchor = input.current;
		if (hidden || !info || !element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const useMouseAnchor = info.source === 'mouse' && mouseAnchor !== undefined;
		const position = (): void => {
			if (useMouseAnchor) {
				placeNearPoint(element, mouseAnchor, host);
			} else {
				placeNearCursor(element, anchor, host);
			}
		};
		position();
		if (info.focus) {
			body.current?.focus();
		}
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		let cursorObserver: MutationObserver | undefined;
		if (!useMouseAnchor) {
			cursorObserver = new MutationObserver(position);
			cursorObserver.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		}
		const outside = (event: PointerEvent): void => {
			if (!element.contains(event.target as Node)) {
				linkRequest.current.generation++;
				openRef.current = false;
				setInfo(undefined);
				setMouseAnchor(undefined);
				setFocused(false);
				onHoverReset?.();
				void window.nido.clearHover(id).catch(() => {});
			}
		};
		document.addEventListener('pointerdown', outside, true);
		return () => {
			observer.disconnect();
			cursorObserver?.disconnect();
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [id, info, input, hidden, mouseAnchor, onHoverReset]);

	// When unfocused, any non-modifier editor key (except a 2nd K for keyboard hover) closes the card.
	useEffect(() => {
		const anchor = input.current;
		if (hidden || !info || focused || !anchor) {
			return;
		}
		const onKeyDown = (event: KeyboardEvent): void => {
			const key = vimKey(event);
			if (key === null && !event.isComposing && event.keyCode !== 229) {
				return;
			}
			if (info.source !== 'mouse' && key === 'K') {
				return;
			}
			linkRequest.current.generation++;
			openRef.current = false;
			setInfo(undefined);
			setMouseAnchor(undefined);
			setFocused(false);
			onHoverReset?.();
			void window.nido.clearHover(id).catch(() => {});
		};
		anchor.addEventListener('keydown', onKeyDown);
		return () => anchor.removeEventListener('keydown', onKeyDown);
	}, [id, info, focused, hidden, input, onHoverReset]);

	/** Open a documentation link; a failure shows only while the card stays as it is. */
	const openLink = useCallback((href: string): void => {
		const request = ++linkRequest.current.generation;
		void window.nido.openDocumentation(href).catch((error) => {
			if (request === linkRequest.current.generation) {
				setLinkError(String(error));
			}
		});
	}, []);

	if (!info || hidden) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}
	const diagnosticsOnly = !info.markdown && Boolean(info.diagnostics?.length);
	return (
		<OverlayPresence>
			<div
				ref={card}
				className={styles.card}
				// Code blocks and inline code follow the editor font setting.
				style={{ '--editor-font': fontFamily } as React.CSSProperties}
				role="dialog"
				aria-label={diagnosticsOnly ? t('Diagnostics') : t('Type information')}
				data-type-information
				onClick={(event) => event.stopPropagation()}
				onWheel={(event) => event.stopPropagation()}
				onFocus={() => setFocused(true)}
				onBlur={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node)) {
						setFocused(false);
					}
				}}
				onPointerEnter={onCardPointerEnter}
				onPointerLeave={() => onCardPointerLeave?.(focused)}
				onKeyDown={(event) => {
					if (
						!event.ctrlKey &&
						!event.altKey &&
						!event.metaKey &&
						event.shiftKey &&
						event.key === 'K' &&
						!event.nativeEvent.isComposing
					) {
						event.preventDefault();
						event.stopPropagation();
						if (event.repeat) {
							return;
						}
						if (copyText === undefined && prose.current) {
							setCopyText(prose.current.innerText);
						} else {
							body.current?.querySelector<HTMLElement>('[contenteditable]')?.focus();
						}
						return;
					}
					hoverKeyDown(event, {
						body: body.current!,
						card: card.current!,
						close,
						send: (keys) => void window.nido.input(id, keys).catch(() => {})
					});
				}}
			>
				<header>
					{diagnosticsOnly ? <CircleAlert size={15} /> : <Braces size={15} />}
					<strong>{diagnosticsOnly ? t('Diagnostics') : t('Type information')}</strong>
					<span>{info.filetype}</span>
					<button
						aria-label={t('Close type information')}
						title={t('Close type information')}
						onClick={close}
					>
						<X size={14} />
					</button>
				</header>
				<div
					ref={body}
					className={styles.body}
					tabIndex={copyText === undefined ? 0 : undefined}
					aria-label={copyText === undefined ? t('Type information content') : undefined}
				>
					{copyText !== undefined ? (
						<CopyText
							text={copyText}
							label={t('Type information content')}
							close={close}
						/>
					) : (
						<div ref={prose} className={proseStyles.prose}>
							{info.diagnostics && info.diagnostics.length > 0 && (
								<div className={styles.diagnostics}>
									{info.diagnostics.map((item, index) => {
										const sev = severities[item.severity - 1] ?? severities[0];
										const Icon = sev.icon;
										return (
											<div
												key={index}
												className={styles.diagnosticItem}
												data-severity={sev.name}
											>
												<div className={styles.diagnosticMeta}>
													<span className={styles.diagnosticSeverity}>
														<Icon size={12} />
														{t(sev.label)}
													</span>
													{item.source && <span>{item.source}</span>}
													{item.code && <code>{item.code}</code>}
												</div>
												<p className={styles.diagnosticMessage}>
													{item.message}
												</p>
											</div>
										);
									})}
								</div>
							)}
							{info.diagnostics && info.diagnostics.length > 0 && info.markdown && (
								<hr className={styles.diagnosticDivider} />
							)}
							{info.markdown && (
								<HoverMarkdown
									markdown={info.markdown}
									codeBlocks={info.codeBlocks}
									openLink={openLink}
								/>
							)}
						</div>
					)}
					{linkError && <p role="alert">{errorMessage(linkError)}</p>}
				</div>
				<footer>
					{copyText !== undefined ? (
						<>
							<span>{t('h j k l · Move · v · Select · Ctrl+C · Copy')}</span>
							<span>Esc</span>
						</>
					) : focused ? (
						<>
							<span
								title={t(
									'h/l / ← →: horizontal · j/k / ↑ ↓: line · Ctrl+D/U: half page · Ctrl+F/B: page · Other keys: close and continue in the editor'
								)}
							>
								{t('h j k l · Scroll · Other keys · Close')}
							</span>
							<span>{t('Shift+K · Select text')}</span>
							<span>Esc</span>
						</>
					) : info.source !== 'mouse' ? (
						<>
							<span>{t('Shift+K · Focus')}</span>
							<span>Esc</span>
						</>
					) : (
						<span>Esc</span>
					)}
				</footer>
			</div>
		</OverlayPresence>
	);
});

export default TypeInformation;
