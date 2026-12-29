import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Check, Copy, RotateCcw, X } from 'lucide-react';
import { isAltGraph } from '../../keyboard/keyboard';
import { onNidoEvent } from '../../nidoEvents';
import { useI18n } from '../../i18n';
import type { GitHunkPreviewState } from '../../../../shared/types';
import OverlayPresence from '../../ui/OverlayPresence';
import { placeNearCursor } from '../../ui/popupPosition';
import styles from './GitHunkPreview.module.css';

function kindLabel(kind: GitHunkPreviewState['kind']): string {
	if (kind === 'added') {
		return 'Added';
	}
	if (kind === 'deleted') {
		return 'Deleted';
	}
	return 'Changed';
}

function lineRangeText(preview: GitHunkPreviewState): string {
	if (preview.lineCount <= 1) {
		return `L${preview.startLine}`;
	}
	return `L${preview.startLine}–${preview.startLine + preview.lineCount - 1}`;
}

/**
 * Inline Git hunk preview card opened via gutter bar click or `gh`.
 */
const GitHunkPreview = memo(function GitHunkPreview({
	id,
	input,
	fontFamily,
	onError,
	hidden = false
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	fontFamily: string;
	onError: (message: string) => void;
	hidden?: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	const [preview, setPreview] = useState<GitHunkPreviewState>();
	const [copied, setCopied] = useState(false);
	const [previousHidden, setPreviousHidden] = useState(hidden);
	if (hidden !== previousHidden) {
		setPreviousHidden(hidden);
		if (hidden) {
			setPreview(undefined);
			setCopied(false);
		}
	}

	const card = useRef<HTMLDivElement>(null);
	const openRef = useRef(false);

	useEffect(() => {
		if (hidden && openRef.current) {
			openRef.current = false;
			void window.nido.clearGitHunkPreview(id).catch(() => {});
		}
	}, [hidden, id]);

	const close = (): void => {
		openRef.current = false;
		setPreview(undefined);
		setCopied(false);
		input.current?.focus();
		void window.nido.clearGitHunkPreview(id).catch(() => {});
	};

	const stageHunk = (): void => {
		if (!preview || !preview.canStage) {
			return;
		}
		const { path, relativePath, startLine } = preview;
		openRef.current = false;
		setPreview(undefined);
		input.current?.focus();
		void window.nido
			.gitStageHunk(id, path || relativePath, startLine, false)
			.then(() => window.nido.clearGitHunkPreview(id))
			.catch((e) => onError(String(e)));
	};

	const revertHunk = (): void => {
		if (!preview) {
			return;
		}
		const { startLine } = preview;
		openRef.current = false;
		setPreview(undefined);
		input.current?.focus();
		void window.nido.revertGitHunk(id, startLine).catch((e) => onError(String(e)));
	};

	const copyOld = (): void => {
		if (!preview || preview.oldLines.length === 0) {
			return;
		}
		void window.nido
			.writeClipboard(preview.oldLines.join('\n'))
			.then(() => setCopied(true))
			.catch((e) => onError(String(e)));
	};

	const stepHunk = (delta: -1 | 1): void => {
		if (!preview || preview.total <= 1) {
			return;
		}
		void window.nido.stepGitHunkPreview(id, delta).catch((e) => onError(String(e)));
	};

	useEffect(() => {
		if (hidden) {
			return;
		}
		return onNidoEvent((event) => {
			if (event.id !== id || event.type !== 'gitHunkPreview') {
				return;
			}
			setCopied(false);
			if (!event.preview) {
				openRef.current = false;
				if (card.current?.contains(document.activeElement)) {
					input.current?.focus();
				}
				setPreview(undefined);
			} else {
				openRef.current = true;
				setPreview(event.preview);
			}
		});
	}, [id, hidden, input]);

	useLayoutEffect(() => {
		const element = card.current;
		const anchor = input.current;
		if (hidden || !preview || !element || !anchor) {
			return;
		}
		const host = element.parentElement!;
		const position = (): void => placeNearCursor(element, anchor, host);
		position();
		element.focus();
		const observer = new ResizeObserver(position);
		observer.observe(host);
		observer.observe(element);
		const anchorObserver = new MutationObserver(position);
		anchorObserver.observe(anchor, { attributes: true, attributeFilter: ['style'] });
		const outside = (event: PointerEvent): void => {
			if (!element.contains(event.target as Node)) {
				openRef.current = false;
				setPreview(undefined);
				setCopied(false);
				void window.nido.clearGitHunkPreview(id).catch(() => {});
			}
		};
		document.addEventListener('pointerdown', outside, true);
		return () => {
			observer.disconnect();
			anchorObserver.disconnect();
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [id, preview, input, hidden]);

	if (hidden || !preview) {
		return <OverlayPresence>{null}</OverlayPresence>;
	}

	return (
		<OverlayPresence>
			<div
				ref={card}
				className={styles.card}
				role="dialog"
				aria-label={t('Git hunk preview')}
				data-git-hunk-preview
				tabIndex={-1}
				onClick={(event) => event.stopPropagation()}
				onWheel={(event) => event.stopPropagation()}
				onKeyDown={(event) => {
					if (event.key === 'Escape') {
						event.preventDefault();
						event.stopPropagation();
						close();
						return;
					}
					if (
						isAltGraph(event.nativeEvent) ||
						(!event.ctrlKey && !event.metaKey && !event.altKey)
					) {
						if (event.key === ']') {
							event.preventDefault();
							event.stopPropagation();
							stepHunk(1);
						} else if (event.key === '[') {
							event.preventDefault();
							event.stopPropagation();
							stepHunk(-1);
						} else if (event.key === 'r') {
							event.preventDefault();
							event.stopPropagation();
							revertHunk();
						} else if (event.key === 's') {
							event.preventDefault();
							event.stopPropagation();
							stageHunk();
						} else if (event.key === 'c' && preview.oldLines.length > 0) {
							event.preventDefault();
							event.stopPropagation();
							copyOld();
						}
					}
				}}
			>
				<div className={styles.header}>
					<div className={styles.meta}>
						<span className={styles.badge} data-kind={preview.kind}>
							{t(kindLabel(preview.kind))}
						</span>
						<span className={styles.range}>
							{preview.index} / {preview.total} · {lineRangeText(preview)}
						</span>
					</div>
					<div className={styles.actions}>
						<button
							type="button"
							className={styles.iconButton}
							aria-label={t('Previous hunk')}
							title={t('Previous hunk ([)')}
							disabled={preview.total <= 1}
							onClick={() => stepHunk(-1)}
						>
							<ChevronUp size={14} />
						</button>
						<button
							type="button"
							className={styles.iconButton}
							aria-label={t('Next hunk')}
							title={t('Next hunk (])')}
							disabled={preview.total <= 1}
							onClick={() => stepHunk(1)}
						>
							<ChevronDown size={14} />
						</button>
						{preview.oldLines.length > 0 && (
							<button
								type="button"
								className={styles.actionButton}
								title={t('Copy old text (c)')}
								onClick={copyOld}
							>
								{copied ? <Check size={12} /> : <Copy size={12} />}
								{copied ? t('Copied') : t('Copy old')}
							</button>
						)}
						<button
							type="button"
							className={styles.actionButton}
							disabled={!preview.canStage}
							title={
								preview.canStage
									? t('Stage hunk (s)')
									: t('Save file to stage hunk')
							}
							onClick={stageHunk}
						>
							{t('Stage')}
						</button>
						<button
							type="button"
							className={`${styles.actionButton} ${styles.dangerButton}`}
							title={t('Revert hunk (r)')}
							onClick={revertHunk}
						>
							<RotateCcw size={12} />
							{t('Revert')}
						</button>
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
				<div className={styles.body} style={{ fontFamily }}>
					{preview.oldLines.map((line, index) => (
						<div key={`old-${index}`} className={styles.diffLine} data-sign="-">
							<span className={styles.sign}>-</span>
							<span className={styles.code}>{line || ' '}</span>
						</div>
					))}
					{preview.newLines.map((line, index) => (
						<div key={`new-${index}`} className={styles.diffLine} data-sign="+">
							<span className={styles.sign}>+</span>
							<span className={styles.code}>{line || ' '}</span>
						</div>
					))}
					{preview.oldLines.length === 0 && preview.newLines.length === 0 && (
						<div className={styles.empty}>{t('No textual changes.')}</div>
					)}
				</div>
			</div>
		</OverlayPresence>
	);
});

export default GitHunkPreview;
