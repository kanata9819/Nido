// One editor per workspace. Text is painted on a <canvas> from the Grid (grid/grid.ts).
// Keys arrive through a hidden <textarea> so IME composition works (useEditorInput.ts).
// useEditorRendering.ts applies Neovim events and repaints.
import { useI18n } from '../i18n';
import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Grid } from '../grid/grid';
import { useEditorRendering } from './useEditorRendering';
import { useEditorInput } from './useEditorInput';
import { useCompositionReset, useEditorWheel } from './useEditorWheel';
import { useEditorHover } from './useEditorHover';
import { useCtrlDefinition } from './useCtrlDefinition';
import {
	clickCell,
	clickedCell,
	focusEditorPart,
	queueEditorClick,
	testLensAt,
	type TestLensHit
} from './editorClick';
import styles from './Editor.module.css';
import TypeInformation from './popups/TypeInformation';
import SignatureHelp from './popups/SignatureHelp';
import DiagnosticInformation from './popups/DiagnosticInformation';
import CodeActionsMenu from './popups/CodeActionsMenu';
import GitHunkPreview from './popups/GitHunkPreview';
import GitBlameCard from './popups/GitBlameCard';
import CompletionMenu from './popups/CompletionMenu';
import EditorOverviewRuler from './EditorOverviewRuler';
import GKeyGuide from '../palette/GKeyGuide';
import StickyScroll from './StickyScroll';
import NeovimUI from '../neovim/NeovimUI';
import { glassThemes, type UITheme, type SessionState } from '../../../shared/types';
import type { StickyScrollCoverage } from '../../../shared/nidoApi';
import { defaultFontWeight } from '../settings/useEditorSettings';

/** Settings and callbacks of one editor; `blocked` is true while a dialog covers it. */
interface Props {
	split?: SessionState['split'];
	theme: UITheme;
	scrollFollowCursor?: boolean;
	stickyScroll?: boolean;
	stickyScrollMaxLines?: number;
	terminal?: boolean;
	/** Shown beside the main editor (the terminal panel): see useEditorRendering. */
	panel?: boolean;
	children?: ReactNode;
	id: string;
	active: boolean;
	fontSize: number;
	fontWeight?: number;
	lineHeight: number;
	letterSpacing?: number;
	animations: boolean;
	smoothCursor: boolean;
	smoothBlink: boolean;
	blocked: boolean;
	focusTick: number;
	fontFamily: string;
	onError: (message: string) => void;
	onReady?: (id: string) => void;
	onOpenFileHistory?: (commitHash?: string) => void;
}

export default memo(Editor);

function Editor({
	split,
	theme,
	scrollFollowCursor = true,
	stickyScroll = true,
	stickyScrollMaxLines = 5,
	terminal = false,
	panel = false,
	children,
	id,
	active,
	fontSize,
	fontWeight = defaultFontWeight,
	lineHeight,
	letterSpacing = 0,
	animations,
	smoothCursor,
	smoothBlink,
	blocked,
	focusTick,
	fontFamily,
	onError,
	onReady,
	onOpenFileHistory
}: Props): React.JSX.Element {
	const t = useI18n();
	const host = useRef<HTMLDivElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	const input = useRef<HTMLTextAreaElement>(null);
	const [editorGrid] = useState(() => new Grid());
	const grid = useRef(editorGrid);
	const composing = useRef(false);
	const pressedLens = useRef<TestLensHit | undefined>(undefined);
	const lensHoverTitle = useRef('');
	const dismissHoverRef = useRef<
		((dismissUnfocusedKeyboard?: boolean, hadPendingMouse?: boolean) => void) | null
	>(null);
	const attached = useRef(false);
	// Functions the renderer installs: repaint, the sticky scroll repaint, and scroll.
	const paint = useRef<() => void>(() => {});
	const stickyPaint = useRef<(motionOffset: number) => void>(() => {});
	const stickyCoverage = useRef<StickyScrollCoverage>(undefined);
	const scroll = useRef<
		(lines: number, follow: boolean, discrete: boolean, columns?: number) => void
	>(() => {});
	// The latest scroll request; clicks and sticky jumps wait for it so they hit the right row.
	const scrollCompletion = useRef<Promise<void>>(Promise.resolve());
	const error = useRef(onError);

	const send = (promise: Promise<unknown>): void => {
		void promise.catch((e) => error.current(String(e)));
	};
	const wheelScroll = useEditorWheel({
		split,
		id,
		terminal,
		lineHeight,
		scrollFollowCursor,
		gridRef: grid,
		scrollRef: scroll,
		send: (request) => {
			scrollCompletion.current = request
				.then(() => {})
				.catch((e) => error.current(String(e)));
		},
		reset: [active, blocked, lineHeight, fontSize, fontFamily, letterSpacing, split]
	});
	useCompositionReset(input, composing, active && !blocked);

	useEffect(() => {
		error.current = onError;
	}, [onError]);

	useEditorRendering({
		backgroundOpacity: glassThemes.includes(theme) ? 0.5 : 1,
		animations,
		smoothCursor: !terminal && smoothCursor,
		smoothBlink,
		id,
		fontSize,
		fontWeight,
		lineHeight,
		letterSpacing,
		blocked,
		active,
		focusTick,
		panel,
		onError,
		onReady,
		errorRef: error,
		hostRef: host,
		canvasRef: canvas,
		inputRef: input,
		gridRef: grid,
		attachedRef: attached,
		paintRef: paint,
		afterPaintRef: stickyPaint,
		scrollRef: scroll,
		scrollCompletionRef: scrollCompletion,
		fontFamily: fontFamily,
		pixelScroll: !terminal
	});

	const {
		getHoverAnchor,
		onHoverReset,
		onPointerMove: hoverPointerMove,
		onPointerLeave: hoverPointerLeave,
		onDismissImmediate: dismissHoverImmediate,
		onCardPointerEnter: hoverCardPointerEnter,
		onCardPointerLeave: hoverCardPointerLeave
	} = useEditorHover({
		id,
		active,
		blocked,
		terminal,
		composingRef: composing,
		gridRef: grid,
		hostRef: host,
		canvasRef: canvas,
		dismissHover: (dismissUnfocusedKeyboard, hadMouseHover) =>
			dismissHoverRef.current?.(dismissUnfocusedKeyboard, hadMouseHover)
	});

	const inputHandlers = useEditorInput({
		id,
		blocked: blocked || !active,
		composingRef: composing,
		paintRef: paint,
		stickyCoverage,
		onError
	});

	const clearLensHover = (surface: HTMLCanvasElement | null = canvas.current): void => {
		pressedLens.current = undefined;
		lensHoverTitle.current = '';
		if (surface && (surface.style.cursor || surface.title)) {
			surface.style.cursor = '';
			surface.title = '';
		}
	};

	useEffect(() => {
		if (!active || blocked || terminal) {
			clearLensHover();
		}
	}, [active, blocked, terminal]);

	const lensAt = (event: React.PointerEvent): TestLensHit | undefined => {
		if (
			!active ||
			blocked ||
			terminal ||
			composing.current ||
			event.target !== canvas.current
		) {
			return;
		}
		const { offsetX, offsetY } = event.nativeEvent;
		return testLensAt(grid.current, offsetX, offsetY, fontSize, fontFamily, fontWeight);
	};

	const { ctrlLinkActive, onCtrlPointerMove, onCtrlPointerLeave, clearCtrlLink } =
		useCtrlDefinition({
			id,
			active,
			blocked,
			terminal,
			composingRef: composing,
			gridRef: grid,
			canvasRef: canvas,
			hasTestLensAt: (clientX, clientY) => {
				const surface = canvas.current;
				if (!surface || !active || blocked || terminal || composing.current) {
					return false;
				}
				const bounds = surface.getBoundingClientRect();
				return Boolean(
					testLensAt(
						grid.current,
						clientX - bounds.left,
						clientY - bounds.top,
						fontSize,
						fontFamily,
						fontWeight
					)
				);
			}
		});

	useEffect(() => {
		const surface = canvas.current;
		if (!surface || lensHoverTitle.current) {
			return;
		}
		const cursor = ctrlLinkActive ? 'pointer' : '';
		const title = ctrlLinkActive ? t('Go to definition (Ctrl+Click)') : '';
		if (surface.style.cursor !== cursor || surface.title !== title) {
			surface.style.cursor = cursor;
			surface.title = title;
		}
	}, [ctrlLinkActive, t]);

	/** A click moves Neovim's cursor unless it belongs to a test action. */
	const pointerDown = (event: React.PointerEvent<HTMLDivElement>): void => {
		pressedLens.current = undefined;
		if (blocked || !active || event.target !== canvas.current) {
			return;
		}
		dismissHoverImmediate(false);
		if (event.button !== 0) {
			event.preventDefault();
			input.current?.focus();
			return;
		}
		if (composing.current) {
			// Let the browser finish composition, then keep editor focus off document.body.
			requestAnimationFrame(() => {
				if (active && !blocked) {
					input.current?.focus();
				}
			});
			return;
		}
		event.preventDefault();
		input.current?.focus();
		if (terminal) {
			return;
		}
		pressedLens.current = lensAt(event);
		if (pressedLens.current) {
			return;
		}
		const cell = clickedCell(grid.current, canvas.current, event.clientX, event.clientY);
		if (
			event.ctrlKey &&
			!event.altKey &&
			!event.metaKey &&
			!event.shiftKey &&
			cell &&
			cell.body
		) {
			const row = grid.current.rowAt(cell.y);
			if (row >= 0 && cell.column >= cell.gutter && cell.column < grid.current.columns) {
				clearCtrlLink();
				send(queueEditorClick(id, () => window.nido.definitionAt(id, row, cell.column)));
				return;
			}
		}
		clearCtrlLink();
		if (cell) {
			const scrolling = scrollCompletion.current;
			send(
				queueEditorClick(id, () =>
					clickCell(id, grid.current, cell, scrolling, () => !!host.current)
				)
			);
		}
	};

	return (
		<div
			ref={host}
			className={styles.editor}
			hidden={!active}
			onKeyDownCapture={(event) => {
				if (!blocked) {
					focusEditorPart(event, host.current);
				}
			}}
			onPointerDown={pointerDown}
			onWheel={(event) => {
				if (
					blocked ||
					!active ||
					event.ctrlKey ||
					composing.current ||
					(event.target as Element).closest(
						'[data-type-information], [data-diagnostic-information], [data-code-actions], [data-git-hunk-preview], [data-git-blame-card], [data-completion-menu], [data-g-guide], [data-neovim-ui]'
					)
				) {
					return;
				}
				pressedLens.current = undefined;
				dismissHoverImmediate(true);
				wheelScroll(event);
			}}
		>
			<canvas
				key={glassThemes.includes(theme) ? 'glass' : 'opaque'}
				ref={canvas}
				className={styles.canvas}
				aria-label={terminal ? t('Terminal display') : t('Neovim editor display')}
				onPointerMove={(event) => {
					const hit = lensAt(event);
					const surface = event.currentTarget;
					const lensTitle = hit ? (hit.debug ? t('Debug') : t('Run Test')) : '';
					lensHoverTitle.current = lensTitle;
					if (lensTitle) {
						if (surface.title !== lensTitle || surface.style.cursor !== 'pointer') {
							surface.style.cursor = 'pointer';
							surface.title = lensTitle;
						}
					} else if (!ctrlLinkActive && (surface.title || surface.style.cursor)) {
						surface.style.cursor = '';
						surface.title = '';
					}
					onCtrlPointerMove(event, Boolean(hit));
					hoverPointerMove(event, Boolean(hit));
				}}
				onPointerLeave={(event) => {
					clearLensHover(event.currentTarget);
					onCtrlPointerLeave();
					hoverPointerLeave();
				}}
				onPointerCancel={(event) => {
					clearLensHover(event.currentTarget);
					onCtrlPointerLeave();
					hoverPointerLeave();
				}}
				onPointerUp={(event) => {
					const pressed = pressedLens.current;
					pressedLens.current = undefined;
					if (!pressed || event.button !== 0) {
						return;
					}
					const hit = lensAt(event);
					if (
						!hit ||
						hit.row !== pressed.row ||
						hit.column !== pressed.column ||
						hit.debug !== pressed.debug
					) {
						return;
					}
					send(
						queueEditorClick(id, () =>
							window.nido.runTest(id, hit.row, hit.column, hit.debug)
						)
					);
				}}
			/>
			{children}
			{!terminal && (
				<GKeyGuide id={id} input={input} hidden={!active || blocked} onError={onError} />
			)}
			<NeovimUI
				id={id}
				grid={grid}
				input={input}
				paint={paint}
				fontFamily={fontFamily}
				hidden={blocked || !active}
				onError={onError}
			/>
			{!terminal && active && stickyScroll && (
				<StickyScroll
					id={id}
					grid={grid}
					paintRef={stickyPaint}
					coverageRef={stickyCoverage}
					input={input}
					scrollCompletion={scrollCompletion}
					maxLines={stickyScrollMaxLines}
					fontSize={fontSize}
					fontWeight={fontWeight}
					fontFamily={fontFamily}
					onError={onError}
				/>
			)}
			{!terminal && (
				<CompletionMenu
					id={id}
					grid={grid}
					input={input}
					fontFamily={fontFamily}
					onError={onError}
					hidden={blocked || !active}
				/>
			)}
			{!terminal && (
				<>
					<TypeInformation
						id={id}
						input={input}
						fontFamily={fontFamily}
						hidden={!active || blocked}
						getHoverAnchor={getHoverAnchor}
						onHoverReset={onHoverReset}
						onCardPointerEnter={hoverCardPointerEnter}
						onCardPointerLeave={hoverCardPointerLeave}
						dismissHoverRef={dismissHoverRef}
					/>
					<SignatureHelp
						id={id}
						input={input}
						fontFamily={fontFamily}
						hidden={!active || blocked}
					/>
					<DiagnosticInformation
						id={id}
						input={input}
						fontFamily={fontFamily}
						onError={onError}
						hidden={!active || blocked}
					/>
					<CodeActionsMenu
						id={id}
						input={input}
						onError={onError}
						hidden={!active || blocked}
					/>
					<GitHunkPreview
						id={id}
						input={input}
						fontFamily={fontFamily}
						onError={onError}
						hidden={!active || blocked}
					/>
					<EditorOverviewRuler
						id={id}
						input={input}
						onError={onError}
						hidden={!active || blocked}
					/>
					<GitBlameCard
						id={id}
						input={input}
						onError={onError}
						getHoverAnchor={getHoverAnchor}
						onHoverReset={onHoverReset}
						onCardPointerEnter={hoverCardPointerEnter}
						onCardPointerLeave={hoverCardPointerLeave}
						onOpenFileHistory={onOpenFileHistory}
						hidden={!active || blocked}
					/>
				</>
			)}
			<textarea
				ref={input}
				className={styles.editorInput}
				style={{
					fontFamily,
					fontSize,
					fontWeight,
					lineHeight: `${lineHeight}px`,
					height: lineHeight
				}}
				data-editor-input={terminal ? 'terminal' : 'editor'}
				aria-label={terminal ? t('Terminal input') : t('Neovim input')}
				spellCheck={false}
				autoCapitalize="off"
				autoComplete="off"
				wrap="off"
				{...inputHandlers}
			/>
		</div>
	);
}
