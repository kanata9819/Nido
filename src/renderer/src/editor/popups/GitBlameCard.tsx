import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Check, Copy, GitCommit, X } from 'lucide-react';
import { onNidoEvent } from '../../nidoEvents';
import { useI18n } from '../../i18n';
import type { GitBlameCardState } from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor, placeNearPoint } from '../../ui/popupPosition';
import styles from './GitBlameCard.module.css';

/**
 * Commit detail card shown on inline Git blame hover or `gB`.
 */
export default function GitBlameCard({
	id,
	input,
	onError,
	getHoverAnchor,
	onCardPointerEnter,
	onCardPointerLeave,
	hidden = false
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	onError: (message: string) => void;
	getHoverAnchor?: () => { left: number; top: number; height: number } | undefined;
	onCardPointerEnter?: () => void;
	onCardPointerLeave?: (cardFocused: boolean) => void;
	hidden?: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	const [cardState, setCardState] = useState<GitBlameCardState>();
	const [copied, setCopied] = useState(false);
	const [previousHidden, setPreviousHidden] = useState(hidden);
	if (hidden !== previousHidden) {
		setPreviousHidden(hidden);
		if (hidden) {
			setCardState(undefined);
			setCopied(false);
		}
	}

	const cardRef = useRef<HTMLDivElement>(null);

	const close = (): void => {
		setCardState(undefined);
		setCopied(false);
		input.current?.focus();
		void window.nido.clearGitBlameCard(id).catch(() => {});
	};

	const copyHash = (): void => {
		if (!cardState || cardState.info.uncommitted || !cardState.info.hash) {
			return;
		}
		void window.nido
			.writeClipboard(cardState.info.hash)
			.then(() => setCopied(true))
			.catch((e) => onError(String(e)));
	};

	useEffect(() => {
		if (hidden) {
			return;
		}
		return onNidoEvent((event) => {
			if (event.id !== id || event.type !== 'gitBlameCard') {
				return;
			}
			setCopied(false);
			if (!event.card) {
				if (cardRef.current?.contains(document.activeElement)) {
					input.current?.focus();
				}
				setCardState(undefined);
			} else {
				setCardState(event.card);
			}
		});
	}, [id, hidden, input]);

	useLayoutEffect(() => {
		const element = cardRef.current;
		const anchor = input.current;
		if (hidden || !cardState || !element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const position = (): void => {
			const hoverPoint = cardState.source === 'mouse' ? getHoverAnchor?.() : null;
			if (hoverPoint) {
				placeNearPoint(element, hoverPoint, host);
			} else {
				placeNearCursor(element, anchor, host);
			}
		};
		position();
		if (cardState.focus) {
			element.focus();
		}
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		const outside = (event: PointerEvent): void => {
			if (!element.contains(event.target as Node)) {
				setCardState(undefined);
				setCopied(false);
				void window.nido.clearGitBlameCard(id).catch(() => {});
			}
		};
		document.addEventListener('pointerdown', outside, true);
		return () => {
			observer.disconnect();
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [id, cardState, input, hidden, getHoverAnchor]);

	if (hidden || !cardState) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}

	const { info, body, line } = cardState;
	return (
		<OverlayPresence>
			<div
				ref={cardRef}
				className={styles.card}
				role="dialog"
				aria-label={t('Git blame details')}
				data-git-blame-card
				tabIndex={-1}
				onClick={(event) => event.stopPropagation()}
				onWheel={(event) => event.stopPropagation()}
				onPointerEnter={() => onCardPointerEnter?.()}
				onPointerLeave={() =>
					onCardPointerLeave?.(cardRef.current?.contains(document.activeElement) === true)
				}
				onKeyDown={(event) => {
					if (event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						close();
						return;
					}
					if (
						event.key === 'c' &&
						!event.ctrlKey &&
						!event.metaKey &&
						!event.altKey &&
						!info.uncommitted
					) {
						event.preventDefault();
						event.stopPropagation();
						copyHash();
					}
				}}
			>
				<div className={styles.header}>
					<div className={styles.headerLeft}>
						{info.uncommitted ? (
							<span className={styles.uncommittedBadge}>{t('Uncommitted')}</span>
						) : (
							<span className={styles.hash}>
								<GitCommit
									size={11}
									style={{ verticalAlign: '-1px', marginRight: 4 }}
								/>
								{info.shortHash}
							</span>
						)}
						<span className={styles.lineLabel}>L{line}</span>
					</div>
					<div className={styles.actions}>
						{!info.uncommitted && info.hash && (
							<button
								type="button"
								className={styles.actionButton}
								title={t('Copy commit hash (c)')}
								onClick={copyHash}
							>
								{copied ? <Check size={12} /> : <Copy size={12} />}
								{copied ? t('Copied') : t('Copy hash')}
							</button>
						)}
						<button
							type="button"
							className={styles.iconButton}
							aria-label={t('Close')}
							title={t('Close (Esc)')}
							onClick={close}
						>
							<X size={14} />
						</button>
					</div>
				</div>
				<div className={styles.body}>
					{info.uncommitted ? (
						<div className={styles.uncommittedText}>
							{t('Not committed yet — modified in your working tree.')}
						</div>
					) : (
						<>
							<div className={styles.metaRow}>
								<span className={styles.author}>{info.author}</span>
								{info.relativeTime && <span>· {info.relativeTime}</span>}
								{info.date && <span>({info.date})</span>}
							</div>
							{info.summary && <div className={styles.summary}>{info.summary}</div>}
							{body && <pre className={styles.commitBody}>{body}</pre>}
						</>
					)}
				</div>
			</div>
		</OverlayPresence>
	);
}
