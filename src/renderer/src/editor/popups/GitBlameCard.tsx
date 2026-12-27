import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Check, Copy, GitCommit, History, X } from 'lucide-react';
import { onNidoEvent } from '../../nidoEvents';
import { useI18n } from '../../i18n';
import type { GitBlameCardState } from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor, placeNearPoint } from '../../ui/popupPosition';
import styles from './GitBlameCard.module.css';

/**
 * Commit detail card shown on inline Git blame hover or `gB`.
 */
const GitBlameCard = memo(function GitBlameCard({
	id,
	input,
	onError,
	getHoverAnchor,
	onHoverReset,
	onCardPointerEnter,
	onCardPointerLeave,
	onOpenFileHistory,
	hidden = false
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	onError: (message: string) => void;
	getHoverAnchor?: () => { left: number; top: number; height: number } | undefined;
	onHoverReset?: () => void;
	onCardPointerEnter?: () => void;
	onCardPointerLeave?: (cardFocused: boolean) => void;
	onOpenFileHistory?: (commitHash?: string) => void;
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
	const openSourceRef = useRef<'keyboard' | 'mouse' | null>(null);

	useEffect(() => {
		if (hidden && openSourceRef.current !== null) {
			const wasMouse = openSourceRef.current === 'mouse';
			openSourceRef.current = null;
			if (wasMouse) {
				onHoverReset?.();
			}
			void window.nido.clearGitBlameCard(id).catch(() => {});
		}
	}, [hidden, id, onHoverReset]);

	const close = (): void => {
		const wasMouse = openSourceRef.current === 'mouse';
		openSourceRef.current = null;
		setCardState(undefined);
		setCopied(false);
		if (wasMouse) {
			onHoverReset?.();
		}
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
				const wasMouse = openSourceRef.current === 'mouse';
				openSourceRef.current = null;
				if (wasMouse) {
					onHoverReset?.();
				}
				if (cardRef.current?.contains(document.activeElement)) {
					input.current?.focus();
				}
				setCardState(undefined);
			} else {
				openSourceRef.current = event.card.source;
				setCardState(event.card);
			}
		});
	}, [id, hidden, input, onHoverReset]);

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
		const anchorObserver =
			cardState.source === 'keyboard' ? new MutationObserver(position) : undefined;
		anchorObserver?.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		const outside = (event: PointerEvent): void => {
			if (!element.contains(event.target as Node)) {
				const wasMouse = openSourceRef.current === 'mouse';
				openSourceRef.current = null;
				setCardState(undefined);
				setCopied(false);
				if (wasMouse) {
					onHoverReset?.();
				}
				void window.nido.clearGitBlameCard(id).catch(() => {});
			}
		};
		document.addEventListener('pointerdown', outside, true);
		return () => {
			observer.disconnect();
			anchorObserver?.disconnect();
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [id, cardState, input, hidden, getHoverAnchor, onHoverReset]);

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
						return;
					}
					if (
						event.key === 'h' &&
						!event.ctrlKey &&
						!event.metaKey &&
						!event.altKey &&
						onOpenFileHistory
					) {
						event.preventDefault();
						event.stopPropagation();
						const hash = info.uncommitted ? undefined : info.hash;
						close();
						onOpenFileHistory(hash);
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
						{onOpenFileHistory && (
							<button
								type="button"
								className={styles.actionButton}
								title={t('File history (h)')}
								onClick={() => {
									const hash = info.uncommitted ? undefined : info.hash;
									close();
									onOpenFileHistory(hash);
								}}
							>
								<History size={12} />
								{t('History')}
							</button>
						)}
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
});

export default GitBlameCard;
