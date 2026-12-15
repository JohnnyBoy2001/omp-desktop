import { escapeHtml } from "../lib/format.ts";

export const IMAGE_SLOT = "tr-image-slot";

function size(value?: string): string {
	if (!value || !/^(?:\d+(?:\.\d+)?|\.\d+)(?:px|%|vw|vh|ch|em)?$/i.test(value)) return "";
	return /\d$/.test(value) ? `${value}px` : value;
}

/** Inert even while streaming. Never put message-supplied paths into browser src attributes. */
export function imageSlot(src: string, alt: string, width?: string, height?: string): string {
	const label = alt.trim() || (/^data:/i.test(src) ? "Image" : src);
	const w = size(width);
	const h = size(height);
	return `<span class="${IMAGE_SLOT}" data-src="${escapeHtml(src)}" data-width="${w}" data-height="${h}">${escapeHtml(label)}</span>`;
}

/** Parse only image attributes. No browser HTML parser (even detached documents may fetch resources). */
export function imageTag(text: string, decode: (text: string) => string): string | null {
	if (!/^<img\s/i.test(text) || !text.endsWith(">")) return null;
	const attrs = new Map<string, string>();
	const attr = /\s+([\w:-]+)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'<>`]+))/gy;
	let pos = 4;
	while (pos < text.length) {
		attr.lastIndex = pos;
		const match = attr.exec(text);
		if (!match) break;
		const name = match[1].toLowerCase();
		if (attrs.has(name)) return null;
		attrs.set(name, decode(match[2] ?? match[3] ?? match[4]));
		pos = attr.lastIndex;
	}
	const src = attrs.get("src")?.trim();
	if (!src || !/^\s*\/?\s*>$/.test(text.slice(pos))) return null;
	return imageSlot(src, attrs.get("alt") ?? "", attrs.get("width"), attrs.get("height"));
}

/** The cached markup has no workspace identity. Resolve it only against the current pane. */
export function imageSource(src: string, root: string | null) {
	if (/^data:image\/(?:png|jpeg|gif|webp)(?:;base64)?,/i.test(src)) return { kind: "data", src } as const;
	try {
		if (/^https?:\/\//i.test(src)) {
			const url = new URL(src);
			if (url.username || url.password) return null;
			return { kind: "remote", url: url.href, host: url.host } as const;
		}
		if (!root) return null;
		let path = decodeURIComponent(src.split(/[?#]/, 1)[0]).replaceAll("\\", "/");
		if (/^file:\/\/\/[a-z]:\//i.test(path)) path = path.slice(8);
		const prefix = root.replaceAll("\\", "/").replace(/\/?$/, "/");
		if (path.toLowerCase().startsWith(prefix.toLowerCase())) path = path.slice(prefix.length);
		path = path.replace(/^(?:\.\/)+/, "");
		if (/^\/|:|(?:^|\/)\.\.(?:\/|$)/.test(path) || !/\.(?:png|jpe?g|gif|webp)$/i.test(path)) return null;
		return { kind: "workspace", root, path } as const;
	} catch {
		return null; // Malformed URL or percent escape.
	}
}
