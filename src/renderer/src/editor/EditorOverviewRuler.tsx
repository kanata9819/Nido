import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { onNidoEvent } from '../nidoEvents';
import { useI18n } from '../i18n';
import type { EditorOverviewState } from '../../../shared/types';
import styles from './EditorOverviewRuler.module.css';

interface EditorOverviewRulerProps {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	onError: (message: string) => void;
	hidden?: boolean;
}

function diagnosticMarkerClass(severity: 1 | 2 | 3 | 4): string {
	if (severity === 1) {
		return styles.diagError;
	}
	if (severity === 2) {
		return styles.diagWarn;
	}
	return styles.diagInfo;
}

function diagnosticMarkerKey(severity: 1 | 2 | 3 | 4): string {
	if (severity === 1) {
		return 'diagnostic-error';
	}
	if (severity === 2) {
		return 'diagnostic-warn';
	}
	return 'diagnostic-info';
}

function gitHunkClass(kind: 'added' | 'changed' | 'deleted'): string {
	if (kind === 'added') {
		return styles.gitAdded;
	}
	if (kind === 'changed') {
		return styles.gitChanged;
	}
	return styles.gitDeleted;
}

function sameNumberList(a: number[], b: number[]): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) {
			return false;
		}
	}
	return true;
}

function sameDiagnostics(
	a: EditorOverviewState['diagnostics'],
	b: EditorOverviewState['diagnostics']
): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i].line !== b[i].line || a[i].severity !== b[i].severity) {
			return false;
		}
	}
	return true;
}

function sameGitHunks(
	a: EditorOverviewState['gitHunks'],
	b: EditorOverviewState['gitHunks']
): boolean {
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i].start !== b[i].start || a[i].end !== b[i].end || a[i].kind !== b[i].kind) {
			return false;
		}
	}
	return true;
}

const OverviewMarkers = memo(function OverviewMarkers({
	totalLines,
	gitHunks,
	searchLines,
	diagnostics
}: {
	totalLines: number;
	gitHunks: EditorOverviewState['gitHunks'];
	searchLines: number[];
	diagnostics: EditorOverviewState['diagnostics'];
}): React.JSX.Element {
	return (
		<>
			{gitHunks.map((hunk, index) => {
				const topPct = ((Math.max(1, hunk.start) - 1) / totalLines) * 100;
				const heightPct = (Math.max(1, hunk.end - hunk.start + 1) / totalLines) * 100;
				return (
					<div
						key={`git-${index}-${hunk.start}-${hunk.kind}`}
						className={`${styles.marker} ${gitHunkClass(hunk.kind)}`}
						data-overview-marker={`git-${hunk.kind}`}
						style={{
							top: `${topPct}%`,
							height: `max(2px, ${heightPct}%)`
						}}
					/>
				);
			})}
			{searchLines.map((line) => (
				<div
					key={`search-${line}`}
					className={`${styles.marker} ${styles.search}`}
					data-overview-marker="search"
					style={{ top: `${((line - 0.5) / totalLines) * 100}%` }}
				/>
			))}
			{diagnostics.map((diag) => (
				<div
					key={`diag-${diag.line}`}
					className={`${styles.marker} ${diagnosticMarkerClass(diag.severity)}`}
					data-overview-marker={diagnosticMarkerKey(diag.severity)}
					style={{ top: `${((diag.line - 0.5) / totalLines) * 100}%` }}
				/>
			))}
		</>
	);
});

/**
 * Right-edge vertical scrollbar and overview ruler showing diagnostics, Git hunks,
 * search matches, and cursor position.
 */
const EditorOverviewRuler = memo(function EditorOverviewRuler({
	id,
	input,
	onError,
	hidden = false
}: EditorOverviewRulerProps): React.JSX.Element | null {
	const t = useI18n();
	const [overview, setOverview] = useState<EditorOverviewState>();
	const [trackHeight, setTrackHeight] = useState(0);
	const [dragThumbTop, setDragThumbTop] = useState<number>();

	const trackRef = useRef<HTMLDivElement>(null);
	const pendingOverviewRef = useRef<EditorOverviewState | undefined>(undefined);
	const rafRef = useRef<number | null>(null);
	const dragState = useRef<{
		pointerId: number;
		offsetY: number;
		inFlight: boolean;
		queuedLine?: number;
	} | null>(null);

	useEffect(() => {
		const flush = (): void => {
			rafRef.current = null;
			const next = pendingOverviewRef.current;
			if (!next) {
				return;
			}
			pendingOverviewRef.current = undefined;
			setOverview((prev) => {
				if (!prev) {
					return next;
				}
				return {
					...next,
					gitHunks: sameGitHunks(prev.gitHunks, next.gitHunks)
						? prev.gitHunks
						: next.gitHunks,
					searchLines: sameNumberList(prev.searchLines, next.searchLines)
						? prev.searchLines
						: next.searchLines,
					diagnostics: sameDiagnostics(prev.diagnostics, next.diagnostics)
						? prev.diagnostics
						: next.diagnostics
				};
			});
		};
		const stop = onNidoEvent((event) => {
			if (event.type === 'overview' && event.id === id) {
				pendingOverviewRef.current = event.state;
				if (rafRef.current === null) {
					rafRef.current = requestAnimationFrame(flush);
				}
			}
		});
		return () => {
			stop();
			if (rafRef.current !== null) {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = null;
			}
		};
	}, [id]);

	const totalLines = overview ? Math.max(1, overview.totalLines) : 1;
	const visibleLines = overview ? Math.max(1, overview.bottomLine - overview.topLine + 1) : 1;
	const maxTopLine = overview
		? (overview.maxTopLine ?? Math.max(1, totalLines - visibleLines + 1))
		: 1;
	const scrollable = overview ? maxTopLine > 1 || totalLines > visibleLines : false;
	const hasMarkers = overview
		? overview.diagnostics.length > 0 ||
			overview.gitHunks.length > 0 ||
			overview.searchLines.length > 0
		: false;
	const rulerVisible = !hidden && !!overview && (scrollable || hasMarkers);

	useLayoutEffect(() => {
		const element = trackRef.current;
		if (!rulerVisible || !element) {
			return;
		}
		const measure = (): void => {
			setTrackHeight(element.clientHeight);
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [rulerVisible]);

	useEffect(() => {
		if (!rulerVisible || !scrollable) {
			dragState.current = null;
			setDragThumbTop(undefined);
		}
	}, [rulerVisible, scrollable]);

	if (!rulerVisible || !overview) {
		return null;
	}

	const effectiveHeight = trackHeight > 0 ? trackHeight : 200;
	const thumbHeight = scrollable
		? Math.min(
				effectiveHeight,
				Math.max(24, Math.round((visibleLines / totalLines) * effectiveHeight))
			)
		: effectiveHeight;
	const scrollRatio = scrollable
		? Math.max(0, Math.min(1, (overview.topLine - 1) / Math.max(1, maxTopLine - 1)))
		: 0;
	const maxThumbTop = Math.max(0, effectiveHeight - thumbHeight);
	const thumbTop = dragThumbTop ?? Math.round(scrollRatio * maxThumbTop);

	const sendScroll = (line: number, center: boolean): void => {
		void window.nido.scrollToLine(id, line, center).catch((e) => onError(String(e)));
	};

	const flushDrag = (line: number): void => {
		const state = dragState.current;
		if (!state) {
			return;
		}
		if (state.inFlight) {
			state.queuedLine = line;
			return;
		}
		state.inFlight = true;
		state.queuedLine = undefined;
		void window.nido
			.scrollToLine(id, line, false)
			.catch((e) => onError(String(e)))
			.finally(() => {
				const current = dragState.current;
				if (!current) {
					return;
				}
				current.inFlight = false;
				if (current.queuedLine !== undefined) {
					const next = current.queuedLine;
					current.queuedLine = undefined;
					flushDrag(next);
				}
			});
	};

	const lineForThumbTop = (topPx: number): number => {
		if (!scrollable || maxThumbTop <= 0) {
			return 1;
		}
		const clamped = Math.max(0, Math.min(maxThumbTop, topPx));
		return Math.max(
			1,
			Math.min(maxTopLine, Math.round((clamped / maxThumbTop) * (maxTopLine - 1)) + 1)
		);
	};

	return (
		<div
			ref={trackRef}
			className={styles.ruler}
			data-overview-ruler
			role="scrollbar"
			aria-label={t('Editor scrollbar')}
			aria-orientation="vertical"
			aria-valuemin={1}
			aria-valuemax={totalLines}
			aria-valuenow={overview.topLine}
			onMouseDown={(event) => {
				event.preventDefault();
				input.current?.focus();
			}}
			onPointerDown={(event) => {
				if (event.button !== 0 || !trackRef.current) {
					return;
				}
				event.preventDefault();
				event.stopPropagation();
				input.current?.focus();
				const rect = trackRef.current.getBoundingClientRect();
				const y = event.clientY - rect.top;
				if (rect.height <= 0) {
					return;
				}
				const targetLine = Math.max(
					1,
					Math.min(totalLines, Math.round((y / rect.height) * totalLines))
				);
				sendScroll(targetLine, true);
			}}
		>
			{scrollable && (
				<div
					className={styles.thumb}
					data-overview-thumb
					data-dragging={dragThumbTop !== undefined}
					style={{ top: `${thumbTop}px`, height: `${thumbHeight}px` }}
					onPointerDown={(event) => {
						if (event.button !== 0 || !trackRef.current) {
							return;
						}
						event.preventDefault();
						event.stopPropagation();
						input.current?.focus();
						const rect = trackRef.current.getBoundingClientRect();
						dragState.current = {
							pointerId: event.pointerId,
							offsetY: event.clientY - rect.top - thumbTop,
							inFlight: false
						};
						setDragThumbTop(thumbTop);
						event.currentTarget.setPointerCapture(event.pointerId);
					}}
					onPointerMove={(event) => {
						const state = dragState.current;
						if (!state || state.pointerId !== event.pointerId || !trackRef.current) {
							return;
						}
						const rect = trackRef.current.getBoundingClientRect();
						const clampedTop = Math.max(
							0,
							Math.min(maxThumbTop, event.clientY - rect.top - state.offsetY)
						);
						setDragThumbTop(clampedTop);
						flushDrag(lineForThumbTop(clampedTop));
					}}
					onPointerUp={(event) => {
						if (dragState.current?.pointerId === event.pointerId) {
							const pending = dragState.current.queuedLine;
							dragState.current = null;
							setDragThumbTop(undefined);
							if (event.currentTarget.hasPointerCapture(event.pointerId)) {
								event.currentTarget.releasePointerCapture(event.pointerId);
							}
							if (pending !== undefined) {
								sendScroll(pending, false);
							}
						}
					}}
					onPointerCancel={(event) => {
						if (dragState.current?.pointerId === event.pointerId) {
							dragState.current = null;
							setDragThumbTop(undefined);
						}
					}}
					onLostPointerCapture={(event) => {
						if (dragState.current?.pointerId === event.pointerId) {
							const pending = dragState.current.queuedLine;
							dragState.current = null;
							setDragThumbTop(undefined);
							if (pending !== undefined) {
								sendScroll(pending, false);
							}
						}
					}}
				/>
			)}
			<OverviewMarkers
				totalLines={totalLines}
				gitHunks={overview.gitHunks}
				searchLines={overview.searchLines}
				diagnostics={overview.diagnostics}
			/>
			<div
				className={`${styles.marker} ${styles.cursor}`}
				data-overview-marker="cursor"
				style={{ top: `${((overview.cursorLine - 0.5) / totalLines) * 100}%` }}
			/>
		</div>
	);
});

export default EditorOverviewRuler;
