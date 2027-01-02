import { useI18n } from '../i18n';
import { flushSync } from 'react-dom';
import { scrollPreview } from '../ui/scrollPreview';
import type { DebugAction, DebugState, DebugVariable } from '../../../shared/types';
import {
	memo,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
	type RefObject
} from 'react';
import DebugInspector from './DebugInspector';
import styles from './DebugPanel.module.css';

export type Action = (value: DebugAction, target?: number | string) => void;

// Keys that move between buttons and variables (Vim keys and arrows).
const navigationKeys = ['h', 'j', 'k', 'l', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
const variableSelector = '[data-debug-variable]';

/** A key pressed without modifiers. */
function isPlain(event: KeyboardEvent): boolean {
	return !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
}

/** Ctrl+D or Ctrl+U. */
function isHalfPage(event: KeyboardEvent): boolean {
	return (
		event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey &&
		!event.metaKey &&
		['d', 'u'].includes(event.key.toLowerCase())
	);
}

/** Expand before focusing so the destination exists even when its section was closed. */
function jumpToSection(panel: HTMLElement, key: string): void {
	const section = panel.querySelector<HTMLElement>(`[data-debug-section="${key}"]`);
	const heading = section?.querySelector('button');
	if (!section || !heading) {
		return;
	}
	if (heading.getAttribute('aria-expanded') === 'false') {
		flushSync(() => heading.click());
	}
	const target =
		section.querySelector<HTMLElement>('[aria-selected="true"], [aria-current="true"]') ??
		section.querySelector<HTMLElement>('input, pre, :scope > div button') ??
		heading;
	target.focus();
}

/** Ctrl+D/U moves half a page through the variables, or scrolls the console. */
function moveHalfPage(event: KeyboardEvent, variableList: HTMLElement | null): void {
	const target = event.target as HTMLElement;
	const direction = event.key.toLowerCase() === 'd' ? 1 : -1;
	const row = target.closest<HTMLElement>(variableSelector);
	if (row && variableList) {
		event.preventDefault();
		event.stopPropagation();
		const rows = Array.from(variableList.querySelectorAll<HTMLElement>(variableSelector));
		const rowHeight = row.getBoundingClientRect().height;
		const step =
			rowHeight > 0 ? Math.max(1, Math.floor(variableList.clientHeight / rowHeight / 2)) : 1;
		rows[Math.max(0, Math.min(rows.length - 1, rows.indexOf(row) + direction * step))]?.focus();
	} else if (target.tagName === 'PRE') {
		event.preventDefault();
		event.stopPropagation();
		// Chromium snaps scroll positions to device pixels. Use the same integer
		// distance in both directions, even at fractional display scales.
		const scale = window.devicePixelRatio;
		const pixels = Math.max(1, Math.floor((target.clientHeight * scale) / 2));
		target.scrollTop += (direction * pixels) / scale;
	}
}

/**
 * j/k move between variables. l expands a variable or enters its first child; h collapses it
 * or returns to its parent. Expanding and collapsing are only possible while paused.
 */
function adjacentVariable(
	key: string,
	variables: DebugVariable[],
	index: number,
	paused: boolean,
	action: Action
): DebugVariable {
	const value = variables[index];
	if (['j', 'ArrowDown'].includes(key)) {
		return variables[index + 1] || value;
	}
	if (['k', 'ArrowUp'].includes(key)) {
		return variables[index - 1] || value;
	}
	if (['l', 'ArrowRight'].includes(key)) {
		if (value.expandable && !value.expanded && paused) {
			action('variable', value.id);
		} else if (value.expanded && variables[index + 1]?.parent === value.id) {
			return variables[index + 1];
		}
		return value;
	}
	if (value.expanded && paused) {
		action('variable', value.id);
		return value;
	}
	return variables.find((item) => item.id === value.parent) || value;
}

/** h/j/k/l and the arrow keys cycle through the enabled buttons outside the variable list. */
function focusAdjacentButton(event: KeyboardEvent, panel: HTMLElement | null): void {
	const buttons = Array.from(
		panel?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || []
	);
	const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
	const direction = ['h', 'k', 'ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
	event.preventDefault();
	buttons[(index + direction + buttons.length) % buttons.length]?.focus();
}

/**
 * Run and Debug places controls above the editor, output below and paused state alongside
 * the editor. Regular runs keep the compact bottom panel.
 */
export default function DebugPanel({
	blocked = false,
	state,
	action,
	focusTick,
	onFocusHandled,
	onClose
}: {
	blocked?: boolean;
	state?: DebugState;
	focusTick: number;
	onFocusHandled?: () => void;
	onClose: () => void;
	action: Action;
}): React.JSX.Element {
	const t = useI18n();
	const panel = useRef<HTMLElement>(null);
	const variableList = useRef<HTMLDivElement>(null);
	const evalInput = useRef<HTMLInputElement>(null);
	const closePrefix = useRef(false);
	const focused = useRef(false);
	const awaitingVariables = useRef(false);
	const [selected, setSelected] = useState<number>();
	useFocusRestoration(
		panel,
		focused,
		awaitingVariables,
		focusTick,
		state?.variables,
		onFocusHandled
	);
	const paused = state?.status === 'paused';
	const [showPausedConsole, setShowPausedConsole] = useState(false);
	const docked = state?.kind === 'debug' && !['idle', 'finished', 'error'].includes(state.status);
	const [hideOutput, setHideOutput] = useState(false);
	const consoleExpanded = docked ? !hideOutput : !paused || showPausedConsole;
	const variables = useMemo(() => state?.variables || [], [state?.variables]);
	const variableScopes = useMemo(() => {
		const groups = new Map<string, DebugVariable[]>();
		for (const value of variables) {
			let list = groups.get(value.scope);
			if (!list) {
				list = [];
				groups.set(value.scope, list);
			}
			list.push(value);
		}
		return [...groups.entries()];
	}, [variables]);
	const handleVariableFocus = useCallback((id: number): void => setSelected(id), []);
	const handleVariableClick = useCallback(
		(value: DebugVariable): void => {
			if (paused && value.expandable) {
				action('variable', value.id);
			}
		},
		[paused, action]
	);
	const selectedId = variables.some((value) => value.id === selected)
		? selected
		: variables[0]?.id;

	/** Space then d closes the panel, as it does elsewhere in Nido. */
	const handleClosePrefix = (event: KeyboardEvent): boolean => {
		const plain = isPlain(event);
		if (plain && event.key === ' ') {
			event.preventDefault();
			closePrefix.current = true;
			return true;
		}
		const closing = closePrefix.current && plain && event.key === 'd';
		closePrefix.current = false;
		if (closing) {
			event.preventDefault();
			onClose();
		}
		return closing;
	};

	const moveInVariables = (event: KeyboardEvent, row: HTMLElement): void => {
		const index = variables.findIndex(
			(value) => value.id === Number(row.dataset.debugVariable)
		);
		if (!variables[index]) {
			return;
		}
		event.preventDefault();
		const next = adjacentVariable(event.key, variables, index, paused, action);
		panel.current?.querySelector<HTMLElement>(`[data-debug-variable="${next.id}"]`)?.focus();
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
		if (
			event.nativeEvent.isComposing ||
			event.defaultPrevented ||
			(event.target as HTMLElement).matches('input') ||
			handleClosePrefix(event)
		) {
			return;
		}
		if (isHalfPage(event)) {
			moveHalfPage(event, variableList.current);
			return;
		}
		const target = event.target as HTMLElement;
		if (docked && isPlain(event) && /^[vwsbc]$/.test(event.key)) {
			event.preventDefault();
			jumpToSection(event.currentTarget, event.key);
			return;
		}
		if (target.tagName === 'PRE') {
			if (scrollPreview(event.nativeEvent, target)) {
				event.stopPropagation();
			}
			return;
		}
		if (event.ctrlKey || event.altKey || event.metaKey || !navigationKeys.includes(event.key)) {
			return;
		}
		const row = target.closest<HTMLElement>(variableSelector);
		if (row) {
			if (
				docked &&
				['k', 'ArrowUp'].includes(event.key) &&
				row.dataset.debugVariable === String(variables[0]?.id)
			) {
				event.preventDefault();
				row.closest('[data-primary]')?.querySelector('button')?.focus();
			} else {
				moveInVariables(event, row);
			}
		} else {
			if (!target.closest('[data-debug-inspector]')) {
				focusAdjacentButton(
					event,
					target.closest<HTMLElement>('[data-debug-toolbar],[data-targets]') ??
						panel.current
				);
			}
		}
	};

	const tree = (
		<div className={styles.debugVariables} aria-label={t('Debug variables')}>
			{!docked && (
				<div className={styles.debugHeading}>
					<strong>{t('Variables')}</strong>
					<small>
						{t(
							'Ctrl+J Focus · Ctrl+K Editor · Ctrl+D/U Half page · j/k Move · h/l Expand'
						)}
					</small>
				</div>
			)}
			<div className={styles.debugColumns} aria-hidden="true">
				<span>{t('Name')}</span>
				<span>{t('Value')}</span>
				<span>{t('Type')}</span>
			</div>
			<div ref={variableList} className={styles.debugVariableScroll}>
				{variableScopes.map(([scope, items]) => (
					<div key={scope}>
						<div className={styles.debugScope}>{scope}</div>
						<div role="tree" aria-label={scope}>
							{items.map((value) => (
								<VariableRow
									key={value.id}
									value={value}
									selected={selectedId === value.id}
									onFocus={handleVariableFocus}
									onClick={handleVariableClick}
								/>
							))}
						</div>
					</div>
				))}
				{!variables.length && (
					<p>
						{paused
							? t('No local variables')
							: t('Pause at a breakpoint to inspect variables.')}
					</p>
				)}
			</div>
		</div>
	);
	return (
		<section
			ref={panel}
			inert={blocked}
			tabIndex={-1}
			className={styles.debugPanel}
			data-debug-panel
			data-debug-docked={docked || undefined}
			aria-label={t('Debugger')}
			onFocusCapture={(event) => {
				focused.current = true;
				if (
					(event.target as HTMLElement).closest(
						'[data-debug-inspector],[data-debug-console]'
					)
				) {
					awaitingVariables.current = false;
				}
			}}
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
					// Removing a focused variable row can blur without an outside focus target.
					if (event.relatedTarget) {
						focused.current = false;
						awaitingVariables.current = false;
					}
					closePrefix.current = false;
				}
			}}
			onKeyDown={handleKeyDown}
		>
			{docked && (
				<DebugInspector state={state} action={action}>
					{tree}
				</DebugInspector>
			)}
			<DebugToolbar state={state} action={action} onClose={onClose} />
			{state?.status === 'select' && (
				<div data-targets>
					{t('Choose an executable:')}{' '}
					{state.targets.map((target, i) => (
						<button
							data-debug-target
							key={`${target.name}:${target.path}:${i}`}
							onClick={() => {
								panel.current?.focus();
								action('launch', i + 1);
							}}
						>
							{target.name}
						</button>
					))}
				</div>
			)}
			{state?.location && <div className={styles.debugLocation}>{state.location}</div>}
			<div className={styles.debugDetails} data-compact={!consoleExpanded || undefined}>
				{!docked && state?.kind !== 'run' && tree}
				<div data-debug-console data-debug-section="c" className={styles.debugConsole}>
					{paused || docked ? (
						<button
							className={styles.debugHeading}
							aria-expanded={consoleExpanded}
							aria-keyshortcuts={docked ? 'c' : undefined}
							onClick={() =>
								docked
									? setHideOutput(!hideOutput)
									: setShowPausedConsole(!showPausedConsole)
							}
						>
							<strong>
								<span aria-hidden="true">{consoleExpanded ? '▾' : '▸'} </span>
								{t('Console')} {docked && <kbd aria-hidden="true">c</kbd>}
							</strong>
						</button>
					) : (
						<div className={styles.debugHeading}>
							<strong>{t('Console')}</strong>
						</div>
					)}
					<pre hidden={!consoleExpanded} aria-label={t('Debug output')} tabIndex={0}>
						{state?.output ||
							t('CodeLLDB · Save files, set a breakpoint and press F5.')}
						{state?.terminal && `\n${state.terminal}`}
					</pre>
					{consoleExpanded && paused && (
						<form
							className={styles.debugEvalForm}
							onSubmit={(event) => {
								event.preventDefault();
								const field = evalInput.current!;
								const expr = field.value.trim();
								if (expr) {
									action('eval', expr);
									field.value = '';
								}
								field.focus();
							}}
						>
							<span aria-hidden="true">&gt;</span>
							<input
								ref={evalInput}
								data-debug-eval-input
								type="text"
								maxLength={4096}
								aria-label={t('Evaluate expression')}
								placeholder={t('Evaluate expression')}
							/>
						</form>
					)}
				</div>
			</div>
		</section>
	);
}

/**
 * Focus the panel when asked (focusTick changes). DAP replaces variable IDs after stepping, so
 * restore focus after the old row disappears, while allowing the user to move back to the editor
 * during an update.
 */
function useFocusRestoration(
	panelRef: RefObject<HTMLElement | null>,
	focusedRef: RefObject<boolean>,
	awaitingVariablesRef: RefObject<boolean>,
	focusTick: number,
	variables: DebugVariable[] | undefined,
	onFocusHandled?: () => void
): void {
	const lastFocusTick = useRef(0);
	useEffect(() => {
		const onFocusIn = (event: FocusEvent): void => {
			if (!panelRef.current?.contains(event.target as Node | null)) {
				focusedRef.current = false;
				awaitingVariablesRef.current = false;
			}
		};
		document.addEventListener('focusin', onFocusIn);
		return () => document.removeEventListener('focusin', onFocusIn);
	}, [panelRef, focusedRef, awaitingVariablesRef]);
	useEffect(() => {
		const requested = focusTick > 0 && focusTick !== lastFocusTick.current;
		lastFocusTick.current = focusTick;
		if (requested) {
			awaitingVariablesRef.current = !variables?.length;
			onFocusHandled?.();
		}
		const active = document.activeElement;
		const focusLost =
			active === null || active === document.body || active === document.documentElement;
		if (
			requested ||
			(focusedRef.current && (awaitingVariablesRef.current || focusLost) && variables?.length)
		) {
			(
				panelRef.current?.querySelector<HTMLButtonElement>('[data-debug-target]') ||
				panelRef.current?.querySelector<HTMLButtonElement>(
					'[data-debug-variable][aria-selected="true"]'
				) ||
				panelRef.current?.querySelector<HTMLButtonElement>(
					'[data-debug-toolbar] button:not(:disabled)'
				)
			)?.focus();
			if (variables?.length) {
				awaitingVariablesRef.current = false;
			}
		}
	}, [panelRef, focusedRef, awaitingVariablesRef, focusTick, variables, onFocusHandled]);
}

/** The panel's buttons: run, debug, step and stop, enabled to match the debugger's state. */
function DebugToolbar({
	state,
	action,
	onClose
}: {
	state?: DebugState;
	action: Action;
	onClose: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const busy = state?.status === 'building' || state?.status === 'starting';
	const paused = state?.status === 'paused';
	return (
		<div data-debug-toolbar className={styles.debugToolbar}>
			<strong>
				{state?.kind === 'run' ? t('Run') : t('Debug')} · {t(state?.status || 'idle')}
			</strong>
			<button disabled={busy || state?.status === 'running'} onClick={() => action('start')}>
				▶ {paused ? t('Continue') : t('Start')} <kbd>F5</kbd>
			</button>
			<button onClick={() => action('breakpoint')}>
				{t('● Breakpoint')} <kbd>F9</kbd>
			</button>
			<button disabled={!paused} onClick={() => action('over')}>
				{t('Step over')} <kbd>F10</kbd>
			</button>
			<button disabled={!paused} onClick={() => action('into')}>
				{t('Step into')} <kbd>F11</kbd>
			</button>
			<button disabled={!paused} onClick={() => action('out')}>
				{t('Step out')} <kbd>Shift F11</kbd>
			</button>
			<button
				disabled={state?.kind === 'run' || state?.status !== 'running'}
				onClick={() => action('pause')}
			>
				{t('Pause')}
			</button>
			<button
				disabled={!state || ['idle', 'finished', 'error'].includes(state.status)}
				onClick={() => action('stop')}
			>
				{t('Stop')} <kbd>Shift F5</kbd>
			</button>
			<button aria-label={t('Hide debugger')} onClick={onClose}>
				{t('× Close')} <kbd>Space d</kbd>
			</button>
		</div>
	);
}

/** One row of the variables tree; expandable rows expand on Enter or click. */
const VariableRow = memo(function VariableRow({
	value,
	selected,
	onFocus,
	onClick
}: {
	value: DebugVariable;
	selected: boolean;
	onFocus: (id: number) => void;
	onClick: (value: DebugVariable) => void;
}): React.JSX.Element {
	const t = useI18n();
	return (
		<button
			role="treeitem"
			data-debug-variable={value.id}
			data-changed={value.changed || undefined}
			aria-level={value.depth + 1}
			aria-expanded={value.expandable ? value.expanded : undefined}
			aria-selected={selected}
			aria-label={`${value.name} = ${value.value}${value.type ? ` (${value.type})` : ''}${value.changed ? t(', changed') : ''}`}
			aria-busy={value.loading}
			tabIndex={selected ? 0 : -1}
			className={styles.debugVariable}
			onFocus={() => onFocus(value.id)}
			onClick={() => onClick(value)}
		>
			<span
				className={styles.debugName}
				style={{
					paddingLeft: value.depth * 16 + 6
				}}
				title={value.name}
			>
				<span aria-hidden="true">
					{value.expandable ? (value.expanded ? '▾' : '▸') : '·'}
				</span>{' '}
				{value.name}
			</span>
			<span className={styles.debugValue} title={value.error || value.value}>
				{value.changed && <span aria-label={t('Changed')}>● </span>}
				{value.value}
				{value.loading ? ' …' : ''}
				{value.error ? ` · ${value.error}` : ''}
			</span>
			<span className={styles.debugType} title={value.type}>
				{value.type}
			</span>
		</button>
	);
});
