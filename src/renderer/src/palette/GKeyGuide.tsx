import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';
import { onNidoEvent } from '../nidoEvents';
import styles from './KeyboardGuide.module.css';

/** Neovim owns the pending g. Send only the second key and keep the input focused. */
const GKeyGuide = memo(function GKeyGuide({
	id,
	input,
	hidden,
	onError
}: {
	id: string;
	input: RefObject<HTMLTextAreaElement | null>;
	hidden: boolean;
	onError: (message: string) => void;
}): React.JSX.Element | null {
	const t = useI18n();
	const [guide, setGuide] = useState<{ rust: boolean; lsp: boolean }>();
	const waiting = useRef(false);
	const send = useCallback(
		(key: string): void => {
			if (!waiting.current) {
				return;
			}
			waiting.current = false;
			setGuide(undefined);
			void window.nido.input(id, key).catch((error) => onError(String(error)));
		},
		[id, onError]
	);
	useEffect(
		() =>
			onNidoEvent((event) => {
				if (event.type === 'gGuide' && event.id === id) {
					waiting.current = event.visible;
					setGuide(event.visible ? event : undefined);
				}
			}),
		[id]
	);
	useEffect(() => {
		if (!guide) {
			return;
		}
		const anchor = input.current;
		const cancel = (): void => send('<Esc>');
		// Focus may already have moved during the mapping timeout.
		if (hidden || document.activeElement !== anchor) {
			cancel();
			return;
		}
		const outside = (event: PointerEvent): void => {
			if (!(event.target as Element).closest('[data-g-guide]')) {
				cancel();
			}
		};
		anchor?.addEventListener('blur', cancel);
		document.addEventListener('pointerdown', outside, true);
		return () => {
			anchor?.removeEventListener('blur', cancel);
			document.removeEventListener('pointerdown', outside, true);
		};
	}, [guide, hidden, input, send]);

	if (!guide || hidden) {
		return null;
	}
	const keys = [
		['g', t('First line')],
		['f', t('Open file under cursor')],
		['v', t('Reselect last selection')],
		['i', t('Resume insertion')],
		['O', t('File symbols')],
		['l', t('Show diagnostic')],
		['h', t('Preview Git hunk')],
		['B', t('Git blame details')]
	];
	if (guide.lsp) {
		keys.push(
			['d', t('Go to definition')],
			['r', t('Find references')],
			['I', t('Go to implementation')],
			['y', t('Go to type definition')],
			['T', t('Type hierarchy')],
			['=', t('Format file')]
		);
	}
	if (guide.rust) {
		keys.push(['R', t('Run Rust at cursor')], ['D', t('Debug Rust at cursor')]);
	}
	return (
		<div
			className={styles.leader + ' ' + styles.gGuide}
			data-g-guide
			role="dialog"
			aria-label={t('g commands')}
			onMouseDown={(event) => event.preventDefault()}
		>
			<div className={styles.leaderTitle}>
				<kbd>g</kbd>
				<span>{t('Where to?')}</span>
				<button aria-label={t('Dismiss commands')} onClick={() => send('<Esc>')}>
					<X size={14} />
				</button>
			</div>
			<div className={styles.leaderGrid}>
				{keys.map(([key, title]) => (
					<button key={key} onClick={() => send(key)}>
						<kbd>{/^[A-Z]$/.test(key) ? 'Shift+' + key : key}</kbd>
						{title}
					</button>
				))}
			</div>
			<footer>{t('Esc to dismiss')}</footer>
		</div>
	);
});

export default GKeyGuide;
