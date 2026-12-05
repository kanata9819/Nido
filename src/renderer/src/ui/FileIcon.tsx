import { memo } from 'react';
import {
	BookOpen,
	Braces,
	Container,
	Database,
	FileArchive,
	FileCode2,
	FileCog,
	FileImage,
	FileKey,
	FileLock,
	FileMusic,
	FileSpreadsheet,
	FileTerminal,
	FileText,
	FileType,
	FileVideoCamera,
	GitBranch,
	Package,
	ScrollText,
	type LucideIcon
} from 'lucide-react';
import rust from '../assets/file-icons/rust.svg';
import typescript from '../assets/file-icons/typescript.svg';
import javascript from '../assets/file-icons/javascript.svg';
import react from '../assets/file-icons/react.svg';
import python from '../assets/file-icons/python.svg';
import go from '../assets/file-icons/go.svg';
import c from '../assets/file-icons/c.svg';
import cpp from '../assets/file-icons/cplusplus.svg';
import csharp from '../assets/file-icons/csharp.svg';
import html from '../assets/file-icons/html5.svg';
import css from '../assets/file-icons/css3.svg';
import lua from '../assets/file-icons/lua.svg';

/** Language logos by file extension. */
const icons: Record<string, string> = {
	rs: rust,
	ts: typescript,
	mts: typescript,
	cts: typescript,
	js: javascript,
	mjs: javascript,
	cjs: javascript,
	tsx: react,
	jsx: react,
	py: python,
	pyw: python,
	pyi: python,
	go,
	c,
	h: c,
	cpp,
	cc: cpp,
	cxx: cpp,
	hpp: cpp,
	hxx: cpp,
	hh: cpp,
	cs: csharp,
	html,
	htm: html,
	css,
	scss: css,
	sass: css,
	less: css,
	lua
};

/**
 * Well-known file names and extensions, each with its icon and color. These take precedence
 * over the language logos; the first matching pattern wins.
 */
const fileKinds: [RegExp, LucideIcon, string][] = [
	[/^(readme|changelog|license|licence|copying|authors)(\..+)?$/, BookOpen, '#80b9d9'],
	[/^\.git(ignore|attributes|modules|keep)?$/, GitBranch, '#e59277'],
	[/^\.env(\..+)?$/, FileKey, '#dcdcaa'],
	[/^(dockerfile(\..+)?|compose\.(ya?ml)|docker-compose(\..+)?\.ya?ml)$/, Container, '#80b9d9'],
	[
		/^(cargo\.(toml|lock)|package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|go\.(mod|sum))$/,
		Package,
		'#d9b777'
	],
	[/^\.(editorconfig|npmrc|nvmrc|prettierrc|eslintrc)(\..+)?$/, FileCog, '#b6a2d8'],
	[/\.(log(\.\d+)?|trace)$/, ScrollText, '#dcdcaa'],
	[/\.(jsonc?|jsonl|ndjson)$/, Braces, '#dcdcaa'],
	[/\.(toml|ya?ml|ini|conf|cfg|properties)$/, FileCog, '#b6a2d8'],
	[/\.(lock|pem|key|crt|pfx)$/, FileLock, '#d9b777'],
	[/\.(sh|bash|zsh|fish|ps1|psm1|psd1|bat|cmd)$/, FileTerminal, '#80b9d9'],
	[/\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/, FileImage, '#b6a2d8'],
	[/\.(mp3|wav|ogg|flac|m4a|aac)$/, FileMusic, '#d89ab6'],
	[/\.(mp4|webm|mkv|mov|avi)$/, FileVideoCamera, '#d89ab6'],
	[/\.(zip|7z|rar|tar|gz|bz2|xz|zst)$/, FileArchive, '#d9b777'],
	[/\.(db|sqlite3?|sql)$/, Database, '#80b9d9'],
	[/\.(csv|tsv|xlsx?|ods)$/, FileSpreadsheet, '#9fc68e'],
	[/\.(mdx?|txt|rst|adoc)$/, FileText, '#80b9d9'],
	[/\.(pdf|docx?|odt)$/, FileType, '#e59b96']
];

type ResolvedFileIcon = { src: string } | { Icon: LucideIcon; color: string };

const iconCache = new Map<string, ResolvedFileIcon>();

function resolveFileIcon(name: string): ResolvedFileIcon {
	const cached = iconCache.get(name);
	if (cached) {
		return cached;
	}
	const kind = fileKinds.find(([pattern]) => pattern.test(name));
	let resolved: ResolvedFileIcon;
	if (kind) {
		resolved = { Icon: kind[1], color: kind[2] };
	} else {
		const dot = name.lastIndexOf('.');
		const ext = dot >= 0 ? name.slice(dot + 1) : name;
		const src = icons[ext];
		resolved = src ? { src } : { Icon: FileCode2, color: '#83b7d2' };
	}
	if (iconCache.size >= 1000) {
		iconCache.clear();
	}
	iconCache.set(name, resolved);
	return resolved;
}

/** The icon of a file: a well-known kind, a language logo, or a generic code file icon. */
export default memo(function FileIcon({
	path,
	className
}: {
	path: string;
	className?: string;
}): React.JSX.Element {
	const name = path.split(/[\\/]/).pop()?.toLowerCase() || '';
	const resolved = resolveFileIcon(name);
	if ('src' in resolved) {
		return (
			<img
				src={resolved.src}
				alt=""
				aria-hidden="true"
				width={16}
				height={16}
				className={className}
				style={{ flexShrink: 0 }}
			/>
		);
	}
	const Icon = resolved.Icon;
	return (
		<Icon
			size={16}
			aria-hidden="true"
			className={className}
			style={{ color: resolved.color, flexShrink: 0 }}
		/>
	);
});
