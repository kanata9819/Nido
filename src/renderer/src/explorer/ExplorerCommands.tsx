import { useErrorMessage, useI18n } from '../i18n';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Command, X } from 'lucide-react';
import type { FileAction } from '../../../shared/types';
import styles from '../palette/Palette.module.css';
import OverlayPresence from '../ui/OverlayPresence';

/** A file operation waiting for the user to enter a path (or confirm a delete). */
export interface FileRequest {
	action: FileAction;
	path: string;
	/** The initial text of the path field. */
	value: string;
	title: string;
	/** Only a completed cut and paste consumes the clipboard. */
	pasteCut?: boolean;
}

/**
 * The explorer's command dialog. Without a `request` it lists file commands, each run by its
 * key; with a `request` it shows the form for that operation.
 */
export default function ExplorerCommands({
	visible = true,
	workspaceId,
	request,
	commands,
	onClose,
	onDone
}: {
	visible?: boolean;
	workspaceId: string;
	request?: FileRequest;
	commands: { title: string; key: string; disabled?: boolean; run: () => void }[];
	onClose: () => void;
	onDone: (path: string, request: FileRequest) => void;
}): React.JSX.Element {
	const t = useI18n();
	const errorMessage = useErrorMessage();
	const dialog = useRef<HTMLDialogElement>(null);
	const field = useRef<HTMLInputElement>(null);
	const [value, setValue] = useState(request?.value || '');
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState('');
	// Reset the form while rendering when the request changes or the dialog opens again.
	const [previousRequest, setPreviousRequest] = useState(request);
	const [previousVisible, setPreviousVisible] = useState(visible);
	if (request !== previousRequest || visible !== previousVisible) {
		setPreviousRequest(request);
		setPreviousVisible(visible);
		setValue(request?.value || '');
		setError('');
		if (visible && !previousVisible) {
			setBusy(false);
		}
	}
	useLayoutEffect(() => {
		const element = dialog.current;
		if (!visible || !element) {
			return;
		}
		element.showModal();
		return () => element.close();
	}, [visible]);
	useEffect(() => {
		if (!visible) {
			return;
		}
		field.current?.focus();
		if (request?.action === 'createFile' || request?.action === 'createDirectory') {
			// The prefilled directory is a prefix for the new name.
			const end = request.value.length;
			field.current?.setSelectionRange(end, end);
		} else {
			field.current?.select();
		}
	}, [request, visible]);
	const submitting = useRef(false);
	// Run the requested operation, then report the path to select.
	const submit = async (): Promise<void> => {
		if (!request || busy || submitting.current) {
			return;
		}
		submitting.current = true;
		setBusy(true);
		setError('');
		try {
			const creating =
				request.action === 'createFile' || request.action === 'createDirectory';
			const path = creating ? value : request.path;
			const renaming = request.title === 'Rename';
			if (renaming && /[\\/]/.test(value)) {
				throw new Error(t('Enter a name. Use Move to… to change folders.'));
			}
			// Renaming keeps the folder and replaces the name; moving and copying take a path.
			const target = renaming ? request.path.replace(/[^\\/]+$/, '') + value : value;
			const selected = await window.nido.fileAction(
				workspaceId,
				request.action,
				path,
				creating ? undefined : target
			);
			onDone(selected, request);
			onClose();
		} catch (e) {
			setError(String(e));
			setBusy(false);
			requestAnimationFrame(() => field.current?.focus());
		} finally {
			submitting.current = false;
		}
	};
	// Move focus to the next (1) or previous (-1) enabled command, wrapping around.
	const moveFocus = (step: 1 | -1): void => {
		const buttons = [
			...dialog.current!.querySelectorAll<HTMLButtonElement>(
				'[data-file-command]:not(:disabled)'
			)
		];
		const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
		// The close button has focus when the dialog opens.
		const start = index < 0 && step < 0 ? 0 : index;
		buttons[(start + step + buttons.length) % buttons.length]?.focus();
	};
	return createPortal(
		<OverlayPresence>
			{visible ? (
				<dialog
					ref={dialog}
					className={`${styles.palette} ${styles.explorerDialog}`}
					data-explorer-commands
					aria-label={t('Explorer commands')}
					onCancel={(event) => {
						event.preventDefault();
						if (!busy) {
							onClose();
						}
					}}
					onKeyDown={(event) => {
						event.stopPropagation();
						if (event.nativeEvent.isComposing) {
							return;
						}
						if (event.key === 'Escape') {
							event.preventDefault();
							if (!busy) {
								onClose();
							}
						}
						// In the command list, a command's key runs it, and j/k or the arrows move between them.
						if (!request && !event.ctrlKey && !event.altKey && !event.metaKey) {
							const command = commands.find(
								(item) => item.key === event.key && !item.disabled
							);
							if (command) {
								event.preventDefault();
								command.run();
							}
							if (['j', 'k', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
								event.preventDefault();
								moveFocus(['j', 'ArrowDown'].includes(event.key) ? 1 : -1);
							}
						}
					}}
				>
					<div className={styles.paletteHeading}>
						<Command size={17} />
						<span>{t(request?.title || 'Explorer commands')}</span>
						<button
							aria-label={t('Close explorer commands')}
							disabled={busy}
							onClick={onClose}
						>
							<X size={17} />
						</button>
					</div>
					{request ? (
						<form
							className={styles.explorerForm}
							onSubmit={(event) => {
								event.preventDefault();
								void submit();
							}}
						>
							{request.action === 'delete' ? (
								<p>
									{t('Move {path} to the recycle bin?', { path: request.path })}
								</p>
							) : (
								<>
									<label htmlFor="explorer-path">
										{request.title === 'Rename'
											? t('Name')
											: t('Workspace-relative path')}
									</label>
									<input
										id="explorer-path"
										ref={field}
										className={styles.paletteInput}
										value={value}
										disabled={busy}
										required
										autoFocus
										onChange={(event) => setValue(event.target.value)}
									/>
								</>
							)}
							{error && <p role="alert">{errorMessage(error)}</p>}
							<div className={styles.explorerActions}>
								<button type="button" disabled={busy} onClick={onClose}>
									{t('Cancel')}
								</button>
								<button
									type="submit"
									disabled={busy}
									autoFocus={request.action === 'delete'}
								>
									{busy
										? t('Working…')
										: request.action === 'delete'
											? t('Move to recycle bin')
											: t('Apply')}
								</button>
							</div>
						</form>
					) : (
						<div className={styles.paletteItems}>
							{commands.map((item) => (
								<button
									key={item.title}
									data-file-command
									disabled={item.disabled}
									onClick={item.run}
								>
									<span>
										<strong>{t(item.title)}</strong>
									</span>
									<kbd>{item.key}</kbd>
								</button>
							))}
						</div>
					)}
				</dialog>
			) : null}
		</OverlayPresence>,
		document.body
	);
}
