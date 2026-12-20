import { useRef, useState, useLayoutEffect, type ReactNode, type KeyboardEvent } from 'react';
import type { DebugState } from '../../../shared/types';
import type { Action } from './DebugPanel';
import { useI18n } from '../i18n';
import styles from './DebugPanel.module.css';

function Section({
	shortcut,
	label,
	children,
	count,
	primary = false
}: {
	shortcut: 'v' | 'w' | 's' | 'b';
	label: string;
	children: ReactNode;
	count: number;
	primary?: boolean;
}): React.JSX.Element {
	const [open, setOpen] = useState(true);
	const keyDown = (event: KeyboardEvent<HTMLElement>): void => {
		const target = event.target as HTMLElement;
		if (
			event.ctrlKey ||
			event.altKey ||
			event.metaKey ||
			event.shiftKey ||
			target.matches('input,[data-debug-variable]')
		) {
			return;
		}
		const heading = event.currentTarget.querySelector('button')!;
		const rows = Array.from(
			event.currentTarget.querySelectorAll<HTMLElement>(
				'button:not(:disabled):not([type="submit"]), input, [data-debug-variable]'
			)
		);
		const index = rows.indexOf(target);
		switch (event.key) {
			case 'ArrowDown':
			case 'j':
				if (!open) {
					setOpen(true);
				} else {
					rows[index + 1]?.focus();
				}
				break;
			case 'ArrowUp':
			case 'k':
				rows[index - 1]?.focus();
				break;
			case 'ArrowRight':
			case 'l':
				if (open) {
					rows[1]?.focus();
				} else {
					setOpen(true);
				}
				break;
			case 'ArrowLeft':
			case 'h':
				heading.focus();
				setOpen(false);
				break;
			default:
				return;
		}
		event.preventDefault();
	};
	return (
		<div
			className={styles.section}
			data-debug-section={shortcut}
			data-primary={primary || undefined}
			data-open={open}
			onKeyDown={keyDown}
		>
			<button
				className={styles.debugHeading}
				aria-keyshortcuts={shortcut}
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				<strong>
					<span aria-hidden="true">{open ? '▾' : '▸'} </span>
					{label} <kbd aria-hidden="true">{shortcut}</kbd>
				</strong>
				<small aria-hidden="true">{count}</small>
			</button>
			{open && children}
		</div>
	);
}

function Watches({ state, action }: { state: DebugState; action: Action }): React.JSX.Element {
	const t = useI18n();
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className={styles.list}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					const field = input.current!;
					if (field.value.trim()) {
						action('watch', field.value.trim());
						field.value = '';
					}
					field.focus();
				}}
			>
				<input
					ref={input}
					data-watch-input
					type="text"
					maxLength={1024}
					aria-label={t('Watch expression')}
					placeholder={t('Watch expression')}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) {
							return;
						}
						if (event.key === 'ArrowDown') {
							event.preventDefault();
							event.currentTarget
								.closest('form')
								?.nextElementSibling?.querySelector('button')
								?.focus();
						}
					}}
				/>
				<button type="submit" tabIndex={-1} aria-label={t('Add watch')}>
					＋
				</button>
			</form>
			{state.watches?.map((item, i) => (
				<div key={item.expression} className={styles.watch}>
					<span>
						{item.expression} ={' '}
						<span className={styles.debugValue}>{item.error ?? item.value ?? '—'}</span>
					</span>
					<button
						aria-label={t('Remove watch {name}', { name: item.expression })}
						tabIndex={-1}
						onClick={() => {
							input.current?.focus();
							action('unwatch', i + 1);
						}}
					>
						×
					</button>
				</div>
			))}
		</div>
	);
}

function Breakpoints({ state, action }: { state: DebugState; action: Action }): React.JSX.Element {
	const t = useI18n();
	const input = useRef<HTMLInputElement>(null);
	return (
		<div className={styles.list}>
			{state.breakpoints?.map((point, i) => (
				<button
					key={point.path + ':' + point.line}
					tabIndex={-1}
					title={point.condition ? `${point.path} (if ${point.condition})` : point.path}
					onClick={() => action('gotoBreakpoint', i + 1)}
				>
					<span>
						● {point.path.split(/[\\/]/).pop()}
						{point.condition ? ` · if ${point.condition}` : ''}
					</span>
					<small>{point.line}</small>
				</button>
			))}
			{!state.breakpoints?.length && <p>{t('F9 · Toggle breakpoint')}</p>}
			<form
				onSubmit={(event) => {
					event.preventDefault();
					const field = input.current!;
					action('conditionalBreakpoint', field.value.trim());
					field.value = '';
					field.focus();
				}}
			>
				<input
					ref={input}
					data-breakpoint-condition-input
					tabIndex={-1}
					type="text"
					maxLength={1024}
					aria-label={t('Breakpoint condition at cursor')}
					placeholder={t('Breakpoint condition at cursor')}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing) {
							return;
						}
						if (event.key === 'Escape') {
							event.preventDefault();
							event.stopPropagation();
							(
								event.currentTarget
									.closest('[data-debug-section]')
									?.querySelector('button') as HTMLButtonElement | null
							)?.focus();
						}
					}}
				/>
			</form>
		</div>
	);
}

export default function DebugInspector({
	state,
	action,
	children
}: {
	state: DebugState;
	action: Action;
	children: ReactNode;
}): React.JSX.Element {
	const t = useI18n();
	const inspector = useRef<HTMLElement>(null);
	const [width, setWidth] = useState(360);
	const resize = (value: number): void => setWidth(Math.max(240, Math.min(640, value)));
	useLayoutEffect(() => {
		const host = inspector.current?.parentElement?.parentElement;
		host?.style.setProperty('--debug-width', 'min(' + width + 'px, 42vw)');
		return () => {
			host?.style.removeProperty('--debug-width');
		};
	}, [width]);
	return (
		<aside
			ref={inspector}
			className={styles.inspector}
			data-debug-inspector
			aria-label={t('Debug inspector')}
		>
			<div className={styles.hint}>Ctrl+L · Tab / ⇧Tab · j k · h l · Esc</div>
			<Section shortcut="v" label={t('Variables')} count={state.variables.length} primary>
				{children}
			</Section>
			<Section shortcut="w" label={t('Watch')} count={state.watches?.length ?? 0}>
				<Watches state={state} action={action} />
			</Section>
			<Section shortcut="s" label={t('Call stack')} count={state.frames?.length ?? 0}>
				<div className={styles.list}>
					{state.frames?.map((frame, i) => (
						<button
							key={i}
							tabIndex={-1}
							aria-current={frame.current}
							title={frame.path}
							onClick={() => action('frame', i + 1)}
						>
							<span>
								{frame.current ? '▶ ' : ''}
								{frame.name}
							</span>
							<small>
								{frame.path?.split(/[\\/]/).pop()}{' '}
								{frame.line > 0 ? frame.line : ''}
							</small>
						</button>
					))}
					{!state.frames?.length && <p>{t('No stack frames')}</p>}
				</div>
			</Section>
			<Section shortcut="b" label={t('Breakpoints')} count={state.breakpoints?.length ?? 0}>
				<Breakpoints state={state} action={action} />
			</Section>
			<div
				className={styles.splitter}
				role="separator"
				aria-label={t('Inspector width')}
				aria-orientation="vertical"
				aria-valuenow={width}
				aria-valuemin={240}
				aria-valuemax={640}
				tabIndex={0}
				onPointerDown={(event) => {
					event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onPointerMove={(event) => {
					if (event.currentTarget.hasPointerCapture(event.pointerId)) {
						resize(window.innerWidth - event.clientX);
					}
				}}
				onKeyDown={(event) => {
					if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
						event.preventDefault();
						resize(width + (event.key === 'ArrowLeft' ? 24 : -24));
					}
				}}
			/>
		</aside>
	);
}
