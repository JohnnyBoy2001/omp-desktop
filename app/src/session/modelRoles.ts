/**
 * Model hub presentation data: role grouping, colours (omp TUI theme tokens → GUI tokens), one-line descriptions of
 * omp's built-in roles, provider labels and the hub's merged role view over `model.list` (`roleInfo` + `resolvedRoles`).
 */
import type { ModelListResult, ResolvedRole, RoleInfo } from "./bridge";

export type RoleGroup = "chat" | "capability" | "custom";

/** Display order and labels: `menu` heads the header role menu, `label`/`long` the assign view. */
export const ROLE_GROUPS: { id: RoleGroup; menu: string; label: string; long: string }[] = [
	{ id: "chat", menu: "Chat roles", label: "Chat", long: "Chat role" },
	{ id: "capability", menu: "Capability roles", label: "Capability", long: "Capability role" },
	{ id: "custom", menu: "Custom roles", label: "Custom", long: "Custom role" },
];

/**
 * What omp uses each built-in role for (omp has no per-role description; written from its role semantics, see
 * omp `docs/models.md` "Model roles"). Custom roles have none.
 */
const ROLE_DESCRIPTIONS: Record<string, string> = {
	default: "The main conversation model; new sessions start on it.",
	smol: "Fast, lightweight model for quick side work.",
	slow: "Strong reasoning model for hard problems.",
	vision: "Chat model for image analysis, such as reading screenshots.",
	plan: "Model used while plan mode is active.",
	commit: "Writes commit messages.",
	tiny: "Background chores such as session titles; falls back to @smol when unset.",
	memory: "Session memory work; falls back to @tiny when unset.",
	task: "Model for Task subagents.",
	advisor: "Second-opinion advisor; uses @slow when that is set.",
	image: "Image generation (generate_image).",
	web: "Web search and grounded chat.",
	speech: "Text-to-speech.",
	dictation: "Speech-to-text.",
	judge: "Judgment runner for scoring and decisions.",
};

/** omp TUI theme colour tokens → GUI colour tokens. */
const TOKEN_COLOR: Record<string, string> = {
	success: "var(--success)",
	warning: "var(--warn)",
	accent: "var(--accent)",
	error: "var(--danger)",
	muted: "var(--text-muted)",
	dim: "var(--text-faint)",
	text: "var(--text)",
	thinkingText: "var(--text-muted)",
	border: "var(--border-strong)",
	borderAccent: "var(--accent)",
	borderMuted: "var(--text-faint)",
};

/** Fallback for tokens without a GUI equivalent: picked by a stable hash of the role id. */
const FALLBACK_COLORS = ["var(--accent)", "var(--success)", "var(--warn)", "var(--danger)", "var(--info)", "var(--text-muted)"];

/** CSS colour for a role's dot: its omp colour token mapped to a GUI token, else a colour derived from the role id. */
export function roleColor(role: string, token: string | null): string {
	if (token !== null && Object.hasOwn(TOKEN_COLOR, token)) return TOKEN_COLOR[token];
	let hash = 0;
	for (const char of role) hash = (hash * 31 + char.charCodeAt(0)) | 0;
	return FALLBACK_COLORS[Math.abs(hash) % FALLBACK_COLORS.length];
}

const PROVIDER_LABEL: Record<string, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex",
	google: "Google",
	"google-vertex": "Google Vertex",
	"github-copilot": "GitHub Copilot",
	xai: "xAI",
	deepseek: "DeepSeek",
	mistral: "Mistral",
	openrouter: "OpenRouter",
	"amazon-bedrock": "Amazon Bedrock",
	"azure-openai": "Azure OpenAI",
	groq: "Groq",
	cerebras: "Cerebras",
	ollama: "Ollama",
};

/** Display name of a provider id; the id itself when unknown. */
export function providerLabel(provider: string): string {
	return PROVIDER_LABEL[provider] ?? provider;
}

/** `provider/id`: the key models, favorites and role targets are compared by. */
export function modelKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

/** Token count as `84K` / `1M`; `—` when unknown. */
export function fmtCtx(tokens: number | null): string {
	if (tokens === null) return "—";
	if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
	return String(tokens);
}

/** One role as the hub shows it: omp metadata, its resolution and GUI presentation. */
export interface HubRole {
	role: string;
	/** omp display name (`Fast` for `smol`). */
	name: string;
	group: RoleGroup;
	builtin: boolean;
	color: string;
	/** Built-in roles only. */
	description: string | null;
	resolved: ResolvedRole;
}

/** Visible roles (omp order, hidden ones dropped), each with its resolution (unset when the bridge sent none). */
export function hubRoles(list: ModelListResult, roleInfo: RoleInfo[]): HubRole[] {
	return roleInfo
		.filter(info => !info.hidden)
		.map(info => ({
			role: info.role,
			name: info.name,
			group: !info.builtin ? "custom" : info.section === "kind" ? "capability" : "chat",
			builtin: info.builtin,
			color: roleColor(info.role, info.color),
			description: info.builtin ? (ROLE_DESCRIPTIONS[info.role] ?? null) : null,
			resolved: list.resolvedRoles.find(entry => entry.role === info.role) ?? {
				role: info.role,
				selector: null,
				model: null,
				thinkingLevel: null,
				source: null,
			},
		}));
}

/** Roles in display order, grouped (chat → capability → custom); empty groups dropped. */
export function byGroup<T extends { group: RoleGroup }>(items: readonly T[]): { group: (typeof ROLE_GROUPS)[number]; items: T[] }[] {
	return ROLE_GROUPS.map(group => ({ group, items: items.filter(item => item.group === group.id) })).filter(
		entry => entry.items.length > 0,
	);
}
