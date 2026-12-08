import { useI18n } from '../i18n';
import { X } from 'lucide-react';
import type { Item } from '../types';
import { leaderKeyLabel, type LeaderKey } from '../keyboard/customKeybindings';
import styles from './KeyboardGuide.module.css';
import OverlayPresence from '../ui/OverlayPresence';

/** The leader keys the guide lists; Space again opens the full command palette. */
const guideKeys = ['w', 'f', 'o', 'b', 'e', 'n', ',', 's', 'x', 'g', 'G', 'D', '-', '+', 'q'];

/** The guide shown after pressing Space in the editor: the most used leader commands. */
export default function KeyboardGuide({
	visible,
	commands,
	leaderKey = ' ',
	focusEditor
}: {
	visible: boolean;
	commands: Item[];
	leaderKey?: LeaderKey;
	focusEditor: () => void;
}): React.JSX.Element {
	const t = useI18n();
	const label = leaderKeyLabel(leaderKey);
	return (
		<OverlayPresence>
			{visible ? (
				<div className={styles.leader} role="dialog" aria-label={t('Keyboard commands')}>
					<div className={styles.leaderTitle}>
						<kbd>{label}</kbd>
						<span>{t('Where to?')}</span>
						<button aria-label={t('Dismiss commands')} onClick={focusEditor}>
							<X size={14} />
						</button>
					</div>
					<div className={styles.leaderGrid}>
						{commands
							.filter(
								(c) =>
									Boolean(c.key) &&
									c.key !== leaderKey &&
									(guideKeys.includes(c.key) ||
										(c.title === 'Settings' && c.key === '.'))
							)
							.map((c) => (
								<button key={c.key} onClick={c.run}>
									<kbd>{/^[A-Z]$/.test(c.key) ? `Shift+${c.key}` : c.key}</kbd>
									{c.title}
								</button>
							))}
					</div>
					<footer>
						<span>
							{t('{leader} again for all commands', {
								leader: leaderKey === ' ' ? 'Space' : leaderKey
							})}
						</span>
						<span>{t('Esc to dismiss')}</span>
					</footer>
				</div>
			) : null}
		</OverlayPresence>
	);
}
