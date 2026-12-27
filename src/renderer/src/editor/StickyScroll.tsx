import { useI18n } from '../i18n';
import {
	memo,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type CSSProperties,
	type RefObject
} from 'react';
import type { StickyScrollState } from '../../../shared/types';
import type { StickyScrollCoverage } from '../../../shared/nidoApi';
import type { Grid } from '../grid/grid';
import { stickyRows, type StickyRow } from './stickyHeaders';
import styles from './StickyScroll.module.css';
import { listIndex } from '../ui/listNavigation';

/** Structural state of the sticky header; per-frame animation offsets are applied via refs. */
interface Model {
	state: StickyScrollState;
	rows: StickyRow[];
	top: number;
	left: number;
	width: number;
	height: number;
	lineHeight: number;
	cellWidth: number;
	background: string;
	horizontalX: number;
}

interface MotionState {
	height: number;
	horizontalX: number;
	offsets: number[];
}

interface LayoutInputs {
	state: StickyScrollState;
	rowGeometryVersion: number;
	motionOffset: number;
	surfaceTop: number;
	surfaceLeft: number;
	cellWidth: number;
	background: string;
	horizontalOffset: number;
}

type StickySpan = StickyScrollState['scopes'][number]['text'][number];

function sameSpans(a: StickySpan[], b: StickySpan[]): boolean {
	if (a === b) {
		return true;
	}
	if (a.length !== b.length) {
		return false;
	}
	for (let i = 0; i < a.length; i++) {
		if (a[i].text !== b[i].text || a[i].color !== b[i].color || a[i].cells !== b[i].cells) {
			return false;
		}
	}
	return true;
}

/** Whether the rendered sticky headers and layout match, differing only in scroll offsets. */
function sameStructure(
	previous: Model,
	state: StickyScrollState,
	rows: StickyRow[],
	top: number,
	left: number,
	width: number,
	cellWidth: number,
	lineHeight: number,
	background: string
): boolean {
	if (
		previous.top !== top ||
		previous.left !== left ||
		previous.width !== width ||
		previous.cellWidth !== cellWidth ||
		previous.lineHeight !== lineHeight ||
		previous.background !== background ||
		previous.rows.length !== rows.length
	) {
		return false;
	}
	const prevState = previous.state;
	if (prevState !== state) {
		if (
			prevState.window !== state.window ||
			prevState.buffer !== state.buffer ||
			prevState.gutter !== state.gutter ||
			prevState.tabstop !== state.tabstop ||
			prevState.relativeTo !== state.relativeTo
		) {
			return false;
		}
	}
	for (let i = 0; i < rows.length; i++) {
		const a = previous.rows[i].scope;
		const b = rows[i].scope;
		if (a === b) {
			continue;
		}
		if (
			a.line !== b.line ||
			a.ending !== b.ending ||
			!sameSpans(a.text, b.text) ||
			!sameSpans(a.endText, b.endText)
		) {
			return false;
		}
	}
	return true;
}

/**
 * Sticky scroll: the header lines of the scopes that contain the top of the window, pinned
 * above the editor. Clicking a header jumps to it; holding Shift over one shows its end line.
 */
const StickyScroll = memo(function StickyScroll({
	id,
	grid,
	paintRef,
	coverageRef,
	input,
	scrollCompletion,
	maxLines,
	fontSize,
	fontWeight = 400,
	fontFamily,
	onError
}: {
	id: string;
	grid: RefObject<Grid>;
	paintRef: RefObject<(motionOffset: number) => void>;
	coverageRef: RefObject<StickyScrollCoverage | undefined>;
	input: RefObject<HTMLTextAreaElement | null>;
	scrollCompletion: RefObject<Promise<void>>;
	maxLines: number;
	fontSize: number;
	fontWeight?: number;
	fontFamily: string;
	onError: (message: string) => void;
}): React.JSX.Element | null {
	const t = useI18n();
	const [model, setModel] = useState<Model>();
	const modelRef = useRef<Model | undefined>(undefined);
	const containerRef = useRef<HTMLDivElement>(null);
	const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
	const motionRef = useRef<MotionState>({ height: 0, horizontalX: 0, offsets: [] });
	// The header whose end line is shown instead, while Shift is held over it.
	const [peek, setPeek] = useState<number>();
	const hovered = useRef<number>(undefined);
	// Pressing or releasing Shift over a header switches it between its first and end line.
	useEffect(() => {
		const keyDown = (event: KeyboardEvent): void => {
			if (event.key === 'Shift') {
				setPeek(hovered.current);
			}
		};
		const keyUp = (event: KeyboardEvent): void => {
			if (event.key === 'Shift') {
				setPeek(undefined);
			}
		};
		const blur = (): void => {
			hovered.current = undefined;
			setPeek(undefined);
		};
		window.addEventListener('keydown', keyDown);
		window.addEventListener('keyup', keyUp);
		window.addEventListener('blur', blur);
		return () => {
			window.removeEventListener('keydown', keyDown);
			window.removeEventListener('keyup', keyUp);
			window.removeEventListener('blur', blur);
		};
	}, []);
	// Follow scroll frames, reusing the model's inputs across unrelated cursor paints.
	useLayoutEffect(() => {
		let last: LayoutInputs | null | undefined;
		const update = (motionOffset: number): void => {
			const surface = grid.current;
			const {
				stickyScroll: state,
				rowGeometryVersion,
				cellHeight,
				cellWidth,
				surfaceTop,
				surfaceLeft,
				background,
				horizontalOffset
			} = surface;
			if (!state || !cellHeight) {
				coverageRef.current = undefined;
				if (last !== null) {
					last = null;
					modelRef.current = undefined;
					setModel(undefined);
				}
				return;
			}
			if (
				last?.state === state &&
				last.rowGeometryVersion === rowGeometryVersion &&
				last.motionOffset === motionOffset &&
				last.surfaceTop === surfaceTop &&
				last.surfaceLeft === surfaceLeft &&
				last.cellWidth === cellWidth &&
				last.background === background &&
				last.horizontalOffset === horizontalOffset
			) {
				return;
			}
			last = {
				state,
				rowGeometryVersion,
				motionOffset,
				surfaceTop,
				surfaceLeft,
				cellWidth,
				background,
				horizontalOffset
			};
			const top = surface.rowTop(state.top);
			const rows = stickyRows(
				state,
				(row) => surface.rowY(row),
				top,
				cellHeight,
				maxLines,
				motionOffset
			);
			const coveredHeight = rows.length * cellHeight + (rows.at(-1)?.offset ?? 0);
			let coveredRows = 0;
			// The cursor resumes on grid rows with the fractional wheel offset cleared.
			while (
				coveredRows < state.height - 1 &&
				surface.rowTop(state.top + coveredRows) - top < coveredHeight - 0.0001
			) {
				coveredRows++;
			}
			const prevCoverage = coverageRef.current;
			if (coveredRows) {
				if (
					!prevCoverage ||
					prevCoverage.window !== state.window ||
					prevCoverage.buffer !== state.buffer ||
					prevCoverage.rows !== coveredRows
				) {
					coverageRef.current = {
						window: state.window,
						buffer: state.buffer,
						rows: coveredRows
					};
				}
			} else if (prevCoverage) {
				coverageRef.current = undefined;
			}
			const horizontalX = -state.leftcol * cellWidth + horizontalOffset;
			const nextTop = top + surfaceTop;
			const nextLeft = state.left * cellWidth + surfaceLeft;
			const nextWidth = state.width * cellWidth;
			const previous = modelRef.current;
			const prevMotion = motionRef.current;
			if (
				previous &&
				rows.length > 0 &&
				sameStructure(
					previous,
					state,
					rows,
					nextTop,
					nextLeft,
					nextWidth,
					cellWidth,
					cellHeight,
					background
				)
			) {
				const container = containerRef.current;
				if (container) {
					if (prevMotion.height !== coveredHeight) {
						container.style.height = `${coveredHeight}px`;
					}
					if (prevMotion.horizontalX !== horizontalX) {
						container.style.setProperty('--sticky-x', `${horizontalX}px`);
					}
				}
				prevMotion.height = coveredHeight;
				prevMotion.horizontalX = horizontalX;
				prevMotion.offsets.length = rows.length;
				for (let index = 0; index < rows.length; index++) {
					const offset = rows[index].offset;
					if (prevMotion.offsets[index] !== offset) {
						const button = buttonRefs.current[index];
						if (button) {
							button.style.transform = `translateY(${offset}px)`;
						}
						prevMotion.offsets[index] = offset;
					}
				}
				return;
			}
			const next: Model | undefined = rows.length
				? {
						state,
						rows,
						top: nextTop,
						left: nextLeft,
						width: nextWidth,
						height: coveredHeight,
						lineHeight: cellHeight,
						cellWidth,
						background,
						horizontalX
					}
				: undefined;
			motionRef.current = {
				height: coveredHeight,
				horizontalX,
				offsets: rows.map((row) => row.offset)
			};
			modelRef.current = next;
			setModel(next);
		};
		paintRef.current = update;
		const frame = requestAnimationFrame(() => update(0));
		return () => {
			cancelAnimationFrame(frame);
			paintRef.current = () => {};
			coverageRef.current = undefined;
		};
	}, [grid, paintRef, coverageRef, maxLines]);

	// Re-apply latest imperative animation offsets after any structural or peek render.
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!container || !model) {
			return;
		}
		buttonRefs.current.length = model.rows.length;
		const motion = motionRef.current;
		container.style.height = `${motion.height}px`;
		container.style.setProperty('--sticky-x', `${motion.horizontalX}px`);
		for (let index = 0; index < model.rows.length; index++) {
			const button = buttonRefs.current[index];
			if (button) {
				button.style.transform = `translateY(${motion.offsets[index] ?? 0}px)`;
			}
		}
	}, [model, peek]);

	// Clear stale hover state when a hovered header scrolls away or unmounts without pointerleave.
	useEffect(() => {
		if (
			hovered.current !== undefined &&
			!model?.rows.some((row) => row.scope.line === hovered.current)
		) {
			hovered.current = undefined;
			setPeek(undefined);
		}
	}, [model]);
	if (!model) {
		return null;
	}
	// Jump to a header's line (or its end line), after any scroll in progress has finished.
	const jump = (scope: StickyRow['scope'], ending: boolean): void => {
		hovered.current = undefined;
		setPeek(undefined);
		const state = model.state;
		void (async () => {
			await scrollCompletion.current;
			await window.nido.jumpSticky(
				id,
				state.window,
				state.buffer,
				ending ? scope.ending : scope.line
			);
			input.current?.focus();
		})().catch((error) => onError(String(error)));
	};
	return (
		<div
			ref={containerRef}
			className={styles.sticky}
			data-sticky-scroll={id}
			role="navigation"
			aria-label={t('Sticky Scroll')}
			style={
				{
					top: model.top,
					left: model.left,
					width: model.width,
					height: model.height,
					background: model.background,
					fontSize,
					fontWeight,
					fontFamily,
					lineHeight: `${model.lineHeight}px`,
					tabSize: model.state.tabstop,
					'--sticky-x': `${model.horizontalX}px`
				} as CSSProperties
			}
			// With focus in the headers (Alt+Shift+S), j/k move between them and Esc returns.
			onKeyDown={(event) => {
				const buttons = [
					...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')
				];
				const index = buttons.indexOf(event.target as HTMLButtonElement);
				if (event.key === 'Escape') {
					event.preventDefault();
					event.stopPropagation();
					input.current?.focus();
				} else if (['j', 'k', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
					event.preventDefault();
					event.stopPropagation();
					buttons[listIndex(event.key, index, buttons.length)]?.focus();
				}
			}}
		>
			{model.rows.map(({ scope, offset }, index) => {
				const ending = peek === scope.line;
				const line = ending ? scope.ending : scope.line;
				const relativeTo = model.state.relativeTo;
				const spans = ending ? scope.endText : scope.text;
				const positioned = spans.every((span) => span.cells !== undefined);
				let column = 0;
				return (
					<div
						key={scope.line}
						className={styles.row}
						style={{ top: index * model.lineHeight, height: model.lineHeight }}
					>
						<button
							ref={(node) => {
								buttonRefs.current[index] = node;
							}}
							type="button"
							style={{
								height: model.lineHeight,
								transform: `translateY(${offset}px)`
							}}
							data-source-line={scope.line}
							aria-label={t('Go to line {line}', {
								line: ending ? scope.ending : scope.line
							})}
							title={t(
								'Jump to this scope · Shift: ending line · Alt+Shift+S: focus headers'
							)}
							onPointerEnter={(event) => {
								hovered.current = scope.line;
								setPeek(event.shiftKey ? scope.line : undefined);
							}}
							onPointerMove={(event) =>
								setPeek(event.shiftKey ? scope.line : undefined)
							}
							onPointerLeave={() => {
								hovered.current = undefined;
								setPeek(undefined);
							}}
							onClick={(event) => jump(scope, event.shiftKey)}
						>
							<span
								className={styles.number}
								style={{
									width: model.state.gutter * model.cellWidth,
									paddingRight: model.cellWidth
								}}
							>
								{relativeTo && line !== relativeTo
									? Math.abs(line - relativeTo)
									: line}
							</span>
							<span className={styles.code}>
								<span
									style={{
										transform: 'translateX(var(--sticky-x, 0px))'
									}}
								>
									{spans.map((span, i) => {
										// Use the total column so fractional CSS widths cannot accumulate rounding errors.
										const left = column * model.cellWidth;
										column += span.cells ?? 0;
										return (
											<span
												key={i}
												style={{
													color: span.color,
													position: positioned ? 'absolute' : undefined,
													top: positioned ? 0 : undefined,
													left: positioned ? left : undefined,
													width: positioned
														? span.cells! * model.cellWidth
														: undefined
												}}
											>
												{positioned && span.text === '\t' ? ' ' : span.text}
											</span>
										);
									})}
								</span>
							</span>
						</button>
					</div>
				);
			})}
		</div>
	);
});

export default StickyScroll;
