/**
 * Vendor mark of a model: omp's `model.identity.class` (bridge `vendor`) → a bundled Artificial Analysis logo
 * (`../assets/provider-logos/`) on a small rounded tile. Marks drawn dark on a transparent background get a light
 * backing so they read on dark surfaces too. Unmapped classes (`unknown`, new lineages) and older bridges without
 * `vendor` fall back to the generic `Cpu` icon.
 */
import { Cpu } from "lucide-react";
import type { ReactNode } from "react";
import ai21 from "../assets/provider-logos/ai21.svg";
import alibaba from "../assets/provider-logos/alibaba.svg";
import anthropic from "../assets/provider-logos/anthropic.svg";
import aws from "../assets/provider-logos/aws.svg";
import baidu from "../assets/provider-logos/baidu.svg";
import bytedance from "../assets/provider-logos/bytedance.svg";
import cohere from "../assets/provider-logos/cohere.svg";
import deepseek from "../assets/provider-logos/deepseek.svg";
import google from "../assets/provider-logos/google.svg";
import kimi from "../assets/provider-logos/kimi.jpg";
import meta from "../assets/provider-logos/meta.svg";
import minimax from "../assets/provider-logos/minimax.svg";
import mistral from "../assets/provider-logos/mistral.svg";
import openai from "../assets/provider-logos/openai.svg";
import spacexai from "../assets/provider-logos/spacexai.svg";
import stepfun from "../assets/provider-logos/stepfun.svg";
import xiaomi from "../assets/provider-logos/xiaomi.svg";
import zai from "../assets/provider-logos/zai.svg";

interface Logo {
	src: string;
	label: string;
	/** Dark mark on a transparent background: needs the light tile. */
	backed?: boolean;
}

const LOGOS: Record<string, Logo> = {
	anthropic: { src: anthropic, label: "Anthropic" },
	openai: { src: openai, label: "OpenAI" },
	"gpt-oss": { src: openai, label: "OpenAI" },
	gemini: { src: google, label: "Google" },
	gemma: { src: google, label: "Google" },
	xai: { src: spacexai, label: "xAI" },
	kimi: { src: kimi, label: "Moonshot AI" },
	deepseek: { src: deepseek, label: "DeepSeek" },
	mimo: { src: xiaomi, label: "Xiaomi" },
	glm: { src: zai, label: "Z.ai" },
	qwen: { src: alibaba, label: "Alibaba" },
	meta: { src: meta, label: "Meta" },
	mistral: { src: mistral, label: "Mistral AI", backed: true },
	minimax: { src: minimax, label: "MiniMax" },
	amazon: { src: aws, label: "Amazon" },
	baidu: { src: baidu, label: "Baidu", backed: true },
	bytedance: { src: bytedance, label: "ByteDance", backed: true },
	cohere: { src: cohere, label: "Cohere", backed: true },
	stepfun: { src: stepfun, label: "StepFun" },
	ai21: { src: ai21, label: "AI21 Labs" },
};

/** Display name of a vendor lineage (`Google` for `gemini`); the raw class when it has no logo. */
export function vendorLabel(vendor: string): string {
	return Object.hasOwn(LOGOS, vendor) ? LOGOS[vendor].label : vendor;
}

/**
 * `vendor` = bridge `vendor` (omp identity class); null/undefined (no model, older bridge) → generic icon.
 * `label` replaces the vendor name as the logo's alt text and tooltip, and names the generic icon (otherwise hidden).
 */
export function VendorLogo({
	vendor,
	size = 16,
	label,
}: {
	vendor: string | null | undefined;
	size?: number;
	label?: string;
}): ReactNode {
	const logo = vendor && Object.hasOwn(LOGOS, vendor) ? LOGOS[vendor] : undefined;
	if (!logo) {
		return (
			<span
				className="sv-vendor sv-vendor--generic"
				style={{ width: size, height: size }}
				role={label ? "img" : undefined}
				aria-label={label}
				aria-hidden={label ? undefined : true}
				title={label}
			>
				<Cpu size={size - 2} />
			</span>
		);
	}
	return (
		<img
			className={`sv-vendor${logo.backed ? " sv-vendor--backed" : ""}`}
			src={logo.src}
			alt={label ?? logo.label}
			title={label ?? logo.label}
			width={size}
			height={size}
			draggable={false}
		/>
	);
}
