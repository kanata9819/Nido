import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useErrorMessage, useI18n } from '../i18n';
import type { EditorSettings } from './useEditorSettings';
import styles from './SettingsPanel.module.css';
import { settingsKeyDown } from './settingsKeyboard';
import TerminalSettings from './TerminalSettings';
import { Choice, Hint, NumberField, Toggle } from './fields/SettingFields';
import {
	defaultLeaderKey,
	parseCustomGlobalShortcuts,
	parseCustomLeaderBindings,
	validateCustomGlobalShortcuts,
	validateCustomLeaderBindings
} from '../keyboard/customKeybindings';
import { exportSettingsSnapshot, importSettingsSnapshot } from './settingsExport';

/** Every editor setting with its setter, except the sidebar width, which is set by dragging. */
export type SettingsPanelProps = Omit<EditorSettings, 'sidebarWidth' | 'resizeSidebar'>;

/** Returns whether a setting matches the user's filter query (checked in English and translated text). */
function matchesFilter(query: string, texts: string[], t: (key: string) => string): boolean {
	const needle = query.trim().toLowerCase();
	if (!needle) {
		return true;
	}
	return texts.some(
		(text) => text.toLowerCase().includes(needle) || t(text).toLowerCase().includes(needle)
	);
}

/** The settings panel. Each control reads and writes one setting from useEditorSettings. */
export default function SettingsPanel(settings: SettingsPanelProps): React.JSX.Element {
	const t = useI18n();
	const version = useAppVersion();
	const [filter, setFilter] = useState('');
	const panelRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		panelRef.current?.querySelector<HTMLElement>('section select')?.focus();
	}, []);
	const sections = [
		<GeneralSettings key="general" {...settings} filter={filter} />,
		<AppearanceSettings key="appearance" {...settings} filter={filter} />,
		<InteractionSettings key="interaction" {...settings} filter={filter} />,
		<KeyboardSettings key="keyboard" {...settings} filter={filter} />,
		<SavingSettings key="saving" {...settings} filter={filter} />,
		matchesFilter(
			filter,
			['Terminal', 'Terminal shell', 'Shell', 'Terminal font size', 'Match editor font size'],
			t
		) ? (
			<TerminalSettings
				key="terminal"
				terminalShell={settings.terminalShell}
				setTerminalShell={settings.setTerminalShell}
				fontSize={settings.fontSize}
				terminalFontSize={settings.terminalFontSize}
				setTerminalFontSize={settings.setTerminalFontSize}
			/>
		) : null,
		<PortabilitySettings key="portability" filter={filter} />
	];
	return (
		<div ref={panelRef} className={styles.settings} onKeyDown={settingsKeyDown}>
			<div className={styles.filterBar}>
				<input
					type="search"
					data-settings-filter
					className={styles.filterInput}
					value={filter}
					placeholder={t('Filter settings… (/ to focus)')}
					aria-label={t('Filter settings')}
					onChange={(event) => setFilter(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === 'Escape' && filter) {
							event.preventDefault();
							event.stopPropagation();
							setFilter('');
						}
					}}
				/>
			</div>
			{sections}
			<p>
				{t(
					'Tab / ↑ ↓ / j k: Move · ← →: Adjust · Space / Enter: Toggle · / Filter · Esc: Close'
				)}
				<br />
				{t(
					'Nido includes its own Neovim and editor settings. Personal Neovim config is not loaded.'
				)}
				{version && (
					<>
						<br />
						<span data-testid="app-version">
							{t('Nido version {version}', { version })}
						</span>
					</>
				)}
			</p>
		</div>
	);
}

/** The running version, shown at the bottom of the panel. */
function useAppVersion(): string {
	const [version, setVersion] = useState('');
	useEffect(() => {
		let active = true;
		void window.nido
			.updateState()
			.then((state) => {
				if (active) {
					setVersion(state.currentVersion);
				}
			})
			.catch(() => undefined);
		return () => {
			active = false;
		};
	}, []);
	return version;
}

type SectionProps = SettingsPanelProps & { filter: string };

function FilteredSection({
	id,
	heading,
	filter,
	items
}: {
	id: string;
	heading: string;
	filter: string;
	items: { keywords: string[]; node: ReactNode }[];
}): React.JSX.Element | null {
	const t = useI18n();
	const visible = matchesFilter(filter, [heading], t)
		? items
		: items.filter((item) => matchesFilter(filter, item.keywords, t));
	if (visible.length === 0) {
		return null;
	}
	return (
		<section aria-labelledby={id}>
			<h3 id={id}>{t(heading)}</h3>
			{visible.map((item) => (
				<div key={item.keywords[0]}>{item.node}</div>
			))}
		</section>
	);
}

function GeneralSettings(s: SectionProps): React.JSX.Element | null {
	return (
		<FilteredSection
			id="settings-general"
			heading="General and layout"
			filter={s.filter}
			items={[
				{
					keywords: ['Language', 'English', '日本語'],
					node: (
						<>
							<Choice
								label="Language"
								value={s.language}
								translate={false}
								options={[
									['en', 'English'],
									['ja', '日本語']
								]}
								onChange={s.setLanguage}
							/>
							<Hint text="Choose English or Japanese. The selection is saved." />
						</>
					)
				},
				{
					keywords: ['Theme', 'Dark Modern', 'Neon', 'Sumi Ink', 'Midnight'],
					node: (
						<>
							<Choice
								label="Theme"
								value={s.theme}
								options={[
									['dark', 'Dark Modern'],
									['acrylic', 'Dark Modern (Acrylic)'],
									['comfort', 'Dark Comfort'],
									['neon', 'Neon Noir'],
									['neon-glass', 'Neon Glass'],
									['sumi', 'Sumi Ink'],
									['midnight', 'Midnight']
								]}
								onChange={s.setTheme}
							/>
							<Hint text="Dark Modern colors with frosted surfaces or Comfort’s clearer panels, Neon Noir’s glowing cyan-to-violet look (also as Neon Glass over a frosted, see-through window), Sumi Ink’s matte ink-and-vermilion look, or Midnight’s low-glare near-black for dark rooms, editor included. The selection is saved." />
						</>
					)
				},
				{
					keywords: [
						'Syntax highlighting',
						'Azami',
						'Tokyo Night',
						'Catppuccin',
						'Monokai',
						'Nord',
						'Gruvbox'
					],
					node: (
						<>
							<Choice
								label="Syntax highlighting"
								value={s.syntaxTheme}
								translate={false}
								options={[
									['azami', 'Azami'],
									['tokyo-night', 'Tokyo Night'],
									['catppuccin', 'Catppuccin Mocha'],
									['monokai', 'Monokai'],
									['nord', 'Nord'],
									['gruvbox', 'Gruvbox']
								]}
								onChange={s.setSyntaxTheme}
							/>
							<Hint text="Code token colors in the editor. Azami is Nido's default; background surfaces still follow the UI theme. The selection is saved." />
						</>
					)
				},
				{
					keywords: ['Show file explorer', 'sidebar'],
					node: (
						<Toggle
							label="Show file explorer"
							checked={s.sidebar}
							onChange={s.setSidebar}
						/>
					)
				},
				{
					keywords: ['Activity bar position', 'Left edge', 'Top of explorer'],
					node: (
						<>
							<Choice
								label="Activity bar position"
								value={s.activityBarPosition}
								options={[
									['left', 'Left edge'],
									['top', 'Top of explorer']
								]}
								onChange={s.setActivityBarPosition}
							/>
							<Hint text="Place navigation icons on the left edge or above the file explorer." />
						</>
					)
				},
				{
					keywords: ['Compact mode'],
					node: (
						<>
							<Toggle
								label="Compact mode"
								checked={s.compactMode}
								onChange={s.setCompactMode}
							/>
							<Hint text="Reduce session tabs, file tabs and the status bar. All sessions stay visible; Alt+Shift+W focuses session tabs." />
						</>
					)
				},
				{
					keywords: ['UI animations'],
					node: (
						<Toggle
							label="UI animations"
							checked={s.animations}
							onChange={s.setAnimations}
						/>
					)
				}
			]}
		/>
	);
}

function AppearanceSettings(s: SectionProps): React.JSX.Element | null {
	const t = useI18n();
	return (
		<FilteredSection
			id="settings-appearance"
			heading="Editor appearance"
			filter={s.filter}
			items={[
				{
					keywords: ['Font family'],
					node: (
						<label className={styles.fontFamilyField}>
							{t('Font family')}
							<input
								type="text"
								value={s.fontFamily}
								placeholder={t('Default editor font')}
								spellCheck={false}
								autoComplete="off"
								onChange={(event) => s.setFontFamily(event.target.value)}
							/>
						</label>
					)
				},
				{
					keywords: ['Editor font size'],
					node: (
						<NumberField
							label="Editor font size"
							value={s.fontSize}
							min={8}
							max={24}
							step={0.5}
							unit="px"
							onChange={s.setFontSize}
						/>
					)
				},
				{
					keywords: ['Editor font weight'],
					node: (
						<>
							<NumberField
								label="Editor font weight"
								value={s.fontWeight}
								min={100}
								max={900}
								step={50}
								onChange={s.setFontWeight}
							/>
							<Hint text="350 is lighter; 400 is standard. Supported weights depend on the font." />
						</>
					)
				},
				{
					keywords: ['Editor line height'],
					node: (
						<NumberField
							label="Editor line height"
							value={s.lineHeight}
							min={8}
							max={80}
							step={1}
							unit="px"
							onChange={s.setLineHeight}
						/>
					)
				},
				{
					keywords: ['Editor letter spacing'],
					node: (
						<>
							<NumberField
								label="Editor letter spacing"
								value={s.letterSpacing}
								min={-4}
								max={10}
								step={0.5}
								unit="px"
								onChange={s.setLetterSpacing}
							/>
							<Hint text="Extra horizontal space between characters in pixels. 0 uses the font's natural width." />
						</>
					)
				},
				{
					keywords: ['Relative line numbers'],
					node: (
						<>
							<Toggle
								label="Relative line numbers"
								checked={s.relativeLineNumbers}
								onChange={s.setRelativeLineNumbers}
							/>
							<Hint text="Off: absolute line numbers. On: distance from the cursor, with the current line shown as an absolute number." />
						</>
					)
				},
				{
					keywords: ['Word wrap'],
					node: (
						<>
							<Toggle
								label="Word wrap"
								checked={s.wordWrap}
								onChange={s.setWordWrap}
							/>
							<Hint text="Wrap long lines at the editor width. The selection is saved." />
						</>
					)
				},
				{
					keywords: ['Method separators'],
					node: (
						<>
							<Toggle
								label="Method separators"
								checked={s.methodSeparators}
								onChange={s.setMethodSeparators}
							/>
							<Hint text="Show horizontal lines above functions and methods. The selection is saved." />
						</>
					)
				},
				{
					keywords: ['Inlay hints', 'LSP'],
					node: (
						<>
							<Toggle
								label="Inlay hints"
								checked={s.inlayHints}
								onChange={s.setInlayHints}
							/>
							<Hint text="Show inline type and parameter hints from language servers. The selection is saved." />
						</>
					)
				},
				{
					keywords: ['Inline Git blame', 'Git blame'],
					node: (
						<>
							<Toggle
								label="Inline Git blame"
								checked={s.inlineGitBlame}
								onChange={s.setInlineGitBlame}
							/>
							<Hint text="Show commit author and summary at the end of the current line. Hover or press gB for details." />
						</>
					)
				},
				{
					keywords: ['Sticky Scroll', 'Sticky Scroll maximum lines'],
					node: (
						<>
							<Toggle
								label="Sticky Scroll"
								checked={s.stickyScroll}
								onChange={s.setStickyScroll}
							/>
							<Hint text="Keep enclosing scopes visible. Click to jump; Shift-hover shows the ending. Alt+Shift+S focuses the headers." />
							<NumberField
								label="Sticky Scroll maximum lines"
								className={styles.subsetting}
								value={s.stickyScrollMaxLines}
								min={1}
								max={10}
								step={1}
								onChange={s.setStickyScrollMaxLines}
							/>
						</>
					)
				}
			]}
		/>
	);
}

function KeyboardSettings(s: SectionProps): React.JSX.Element | null {
	const t = useI18n();
	const serialized = Object.keys(s.customLeaderBindings).length
		? JSON.stringify(s.customLeaderBindings)
		: '';
	const [draft, setDraft] = useState(serialized);
	const error = validateCustomLeaderBindings(draft);
	const serializedGlobal = Object.keys(s.customGlobalShortcuts).length
		? JSON.stringify(s.customGlobalShortcuts)
		: '';
	const [globalDraft, setGlobalDraft] = useState(serializedGlobal);
	const globalError = validateCustomGlobalShortcuts(globalDraft);
	return (
		<FilteredSection
			id="settings-keyboard"
			heading="Keyboard"
			filter={s.filter}
			items={[
				{
					keywords: ['Leader key', 'Space', 'Comma', 'Backslash'],
					node: (
						<>
							<Choice
								label="Leader key"
								value={s.leaderKey}
								options={[
									[' ', 'Space'],
									[',', 'Comma (,)'],
									['\\', 'Backslash (\\)']
								]}
								onChange={s.setLeaderKey}
							/>
							<Hint text="Key pressed in Normal mode to open the leader menu. Press twice to open all commands." />
						</>
					)
				},
				{
					keywords: ['Custom leader bindings (JSON)', 'Reset keybindings'],
					node: (
						<>
							<label className={styles.fontFamilyField}>
								{t('Custom leader bindings (JSON)')}
								<input
									type="text"
									value={draft}
									placeholder='{"Find file": "p"}'
									spellCheck={false}
									autoComplete="off"
									onChange={(event) => {
										const next = event.target.value;
										setDraft(next);
										if (!validateCustomLeaderBindings(next)) {
											s.setCustomLeaderBindings(
												parseCustomLeaderBindings(next)
											);
										}
									}}
								/>
							</label>
							{error ? (
								<small role="alert" className={styles.validationError}>
									{t(error)}
								</small>
							) : (
								<Hint text="Map English command titles to a single leader key, or an empty string to unbind." />
							)}
							{(s.leaderKey !== defaultLeaderKey ||
								Object.keys(s.customLeaderBindings).length > 0 ||
								Object.keys(s.customGlobalShortcuts).length > 0) && (
								<button
									type="button"
									className={styles.resetButton}
									onClick={() => {
										s.setLeaderKey(defaultLeaderKey);
										s.setCustomLeaderBindings({});
										s.setCustomGlobalShortcuts({});
										setDraft('');
										setGlobalDraft('');
									}}
								>
									{t('Reset keybindings')}
								</button>
							)}
						</>
					)
				},
				{
					keywords: ['Custom global shortcuts', 'keybindings'],
					node: (
						<>
							<label className={styles.fontFamilyField}>
								<span>{t('Custom global shortcuts')}</span>
								<input
									type="text"
									value={globalDraft}
									placeholder='{"Run task": "Ctrl+Alt+T"}'
									spellCheck={false}
									autoComplete="off"
									onChange={(event) => {
										const next = event.target.value;
										setGlobalDraft(next);
										if (!validateCustomGlobalShortcuts(next)) {
											s.setCustomGlobalShortcuts(
												parseCustomGlobalShortcuts(next)
											);
										}
									}}
								/>
							</label>
							{globalError ? (
								<small role="alert" className={styles.validationError}>
									{t(globalError)}
								</small>
							) : (
								<Hint text="Map English command titles to modifier shortcuts such as Ctrl+Alt+T." />
							)}
						</>
					)
				}
			]}
		/>
	);
}

function InteractionSettings(s: SectionProps): React.JSX.Element | null {
	return (
		<FilteredSection
			id="settings-interaction"
			heading="Cursor and interaction"
			filter={s.filter}
			items={[
				{
					keywords: ['Smooth cursor movement'],
					node: (
						<Toggle
							label="Smooth cursor movement"
							checked={s.smoothCursor}
							onChange={s.setSmoothCursor}
						/>
					)
				},
				{
					keywords: ['Smooth cursor blink'],
					node: (
						<Toggle
							label="Smooth cursor blink"
							checked={s.smoothBlink}
							onChange={s.setSmoothBlink}
						/>
					)
				},
				{
					keywords: ['Cursor follows scrolling'],
					node: (
						<Toggle
							label="Cursor follows scrolling"
							checked={s.scrollFollowCursor}
							onChange={s.setScrollFollowCursor}
						/>
					)
				},
				{
					keywords: ['Share system clipboard'],
					node: (
						<>
							<Toggle
								label="Share system clipboard"
								checked={s.clipboardSharing}
								onChange={s.setClipboardSharing}
							/>
							<Hint text="Sync Vim copy, cut and paste (yy / dd / p) with the system clipboard." />
						</>
					)
				}
			]}
		/>
	);
}

function SavingSettings(s: SectionProps): React.JSX.Element | null {
	return (
		<FilteredSection
			id="settings-saving"
			heading="Saving and history"
			filter={s.filter}
			items={[
				{
					keywords: ['Format on save'],
					node: (
						<Toggle
							label="Format on save"
							checked={s.formatOnSave}
							onChange={s.setFormatOnSave}
						/>
					)
				},
				{
					keywords: ['Auto save', 'On focus change', 'After delay'],
					node: (
						<>
							<Choice
								label="Auto save"
								value={s.autoSave}
								options={[
									['off', 'Off'],
									['onFocusChange', 'On focus change'],
									['afterDelay', 'After delay']
								]}
								onChange={s.setAutoSave}
							/>
							<Hint text="Automatically save modified named files when the window loses focus or after a short pause." />
						</>
					)
				},
				{
					keywords: ['Use EditorConfig'],
					node: (
						<>
							<Toggle
								label="Use EditorConfig"
								checked={s.editorConfig}
								onChange={s.setEditorConfig}
							/>
							<Hint text="Apply the project's .editorconfig to indentation, line endings and save rules." />
						</>
					)
				},
				{
					keywords: ['Automatic edit history', 'Time Machine'],
					node: (
						<>
							<Toggle
								label="Automatic edit history"
								checked={s.historyEnabled}
								onChange={s.setHistoryEnabled}
							/>
							<Hint text="Time Machine keeps recent edits on this computer, including unsaved drafts. Ctrl+Shift+H to recover." />
						</>
					)
				}
			]}
		/>
	);
}

function PortabilitySettings({ filter }: { filter: string }): React.JSX.Element | null {
	return (
		<FilteredSection
			id="settings-portability"
			heading="Backup and sync"
			filter={filter}
			items={[
				{
					keywords: ['Export settings', 'Import settings', 'JSON', 'Backup'],
					node: <SettingsPortability />
				}
			]}
		/>
	);
}

function SettingsPortability(): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const [status, setStatus] = useState('');
	const [error, setError] = useState('');
	return (
		<>
			<div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
				<button
					type="button"
					className={styles.resetButton}
					onClick={() => {
						setError('');
						setStatus('');
						const snapshot = exportSettingsSnapshot(localStorage);
						void window.nido
							.exportSettings(snapshot)
							.then((saved) => {
								if (saved) {
									setStatus(t('Settings exported.'));
								}
							})
							.catch((err) => setError(errorMessage(err)));
					}}
				>
					{t('Export settings')}
				</button>
				<button
					type="button"
					className={styles.resetButton}
					onClick={() => {
						setError('');
						setStatus('');
						void window.nido
							.importSettings()
							.then((raw) => {
								if (raw === null) {
									return;
								}
								const count = importSettingsSnapshot(raw, localStorage);
								if (count === 0) {
									setError('No valid Nido settings found in this file.');
									return;
								}
								window.location.reload();
							})
							.catch((err) => setError(errorMessage(err)));
					}}
				>
					{t('Import settings')}
				</button>
			</div>
			{error ? (
				<small role="alert" className={styles.validationError}>
					{t(error)}
				</small>
			) : status ? (
				<small>{status}</small>
			) : (
				<Hint text="Export or import your Nido settings as JSON. Workspace overrides live in .nido/settings.json." />
			)}
		</>
	);
}
