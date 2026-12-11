import { memo } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useI18n } from '../i18n';
import prose from '../ui/Prose.module.css';

/**
 * GitHub Markdown (a description or a comment), without HTML or images. Links open in the
 * browser. An empty text shows a dimmed note instead.
 */
export const GitHubMarkdown = memo(function GitHubMarkdown({
	source,
	baseUrl,
	className
}: {
	source: string;
	baseUrl?: string;
	className?: string;
}): React.JSX.Element {
	const t = useI18n();
	const classes = className ? `${prose.prose} ${className}` : prose.prose;
	if (!source.trim()) {
		return <p className={classes}>{t('No description provided.')}</p>;
	}
	return (
		<div className={classes}>
			<Markdown
				remarkPlugins={[remarkGfm]}
				skipHtml
				components={{
					img: ({ alt }) => <span>{alt}</span>,
					a: ({ href, children }) => {
						const link = href ? URL.parse(href, baseUrl) : null;
						return link && (link.protocol === 'https:' || link.protocol === 'http:') ? (
							<a
								href={link.href}
								onClick={(event) => {
									event.preventDefault();
									void window.nido.openDocumentation(link.href);
								}}
							>
								{children}
							</a>
						) : (
							<span>{children}</span>
						);
					}
				}}
			>
				{source}
			</Markdown>
		</div>
	);
});
