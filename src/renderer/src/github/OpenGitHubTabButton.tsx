import { useI18n } from '../i18n';

export default function OpenGitHubTabButton({
	open,
	busy
}: {
	open: (() => void) | undefined;
	busy: boolean;
}): React.JSX.Element | null {
	const t = useI18n();
	return open ? (
		<button disabled={busy} aria-keyshortcuts="t" onClick={open}>
			{t('Open in editor tab')} <kbd>t</kbd>
		</button>
	) : null;
}
