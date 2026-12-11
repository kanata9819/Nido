import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useI18n } from '../i18n';
import styles from './GitHub.module.css';

/**
 * A form for writing a comment, reply or review: a text area that sends with Ctrl+Enter, and
 * any `controls` (such as the kind of review) beside the send button. Esc cancels.
 */
export function Composer({
	label,
	submitLabel,
	busy,
	allowEmpty = false,
	ready = true,
	controls,
	onSubmit,
	onCancel,
	onEscape = onCancel,
	autoFocus = true,
	textareaRef
}: {
	label: string;
	submitLabel: string;
	busy: boolean;
	/** Whether sending without text is allowed, as for an approval. */
	allowEmpty?: boolean;
	/** Whether the form's other fields are complete; sending waits for them, cancelling does not. */
	ready?: boolean;
	controls?: ReactNode;
	/** Send the text; resolves to whether it was sent, so a failed send keeps the text. */
	onSubmit: (body: string) => Promise<boolean>;
	onCancel?: () => void;
	onEscape?: () => void;
	autoFocus?: boolean;
	textareaRef?: RefObject<HTMLTextAreaElement | null>;
}): React.JSX.Element {
	const t = useI18n();
	const [body, setBody] = useState('');
	const localArea = useRef<HTMLTextAreaElement>(null);
	const area = textareaRef ?? localArea;
	useEffect(() => {
		if (autoFocus) {
			area.current?.focus();
		}
	}, [area, autoFocus]);
	const canSend = !busy && ready && (allowEmpty || !!body.trim());
	const send = (): void => {
		if (canSend) {
			void onSubmit(body).then((sent) => sent && setBody(''));
		}
	};
	return (
		<form
			className={styles.composer}
			aria-label={label}
			onSubmit={(event) => {
				event.preventDefault();
				send();
			}}
			onKeyDown={(event) => {
				if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
					return;
				}
				if (event.key === 'Enter' && event.ctrlKey && !event.altKey && !event.metaKey) {
					event.preventDefault();
					if (!event.repeat) {
						send();
					}
				} else if (event.key === 'Escape' && onEscape) {
					event.preventDefault();
					event.stopPropagation();
					if (!busy || onEscape !== onCancel) {
						onEscape();
					}
				}
			}}
		>
			<textarea
				ref={area}
				aria-label={label}
				placeholder={label}
				value={body}
				readOnly={busy}
				onChange={(event) => setBody(event.target.value)}
			/>
			<div className={styles.composerControls}>
				{controls}
				<span />
				{onCancel && (
					<button type="button" disabled={busy} onClick={onCancel}>
						{t('Cancel (Esc)')}
					</button>
				)}
				<button
					type="submit"
					className={styles.primary}
					disabled={!canSend}
					aria-keyshortcuts="Control+Enter"
				>
					{submitLabel} <kbd>Ctrl+Enter</kbd>
				</button>
			</div>
		</form>
	);
}
