import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { buildSkillSections, classifySkillsLocal, trimQuickFact } from "./skillGroupsCore.ts";

describe("skillGroupsCore", () => {
	test("classifySkillsLocal groups by keywords and shared hyphen prefix", () => {
		const result = classifySkillsLocal([
			{ name: "skill:omp-atomic-update", description: "Safely update Windows OMP exe." },
			{ name: "skill:csr-cdn-pulse-release", description: "Run CSR CDN/Pulse release." },
			{ name: "skill:acme-alpha", description: "Internal acme helper one." },
			{ name: "skill:acme-beta", description: "Internal acme helper two." },
			{ name: "skill:misc", description: "Unrelated standalone helper." },
		]);
		assert.equal(result["skill:omp-atomic-update"]?.category, "OMP & Desktop");
		assert.equal(result["skill:csr-cdn-pulse-release"]?.category, "Releases & Deploy");
		assert.equal(result["skill:acme-alpha"]?.category, "Acme");
		assert.equal(result["skill:acme-beta"]?.category, "Acme");
		assert.equal(result["skill:misc"]?.category, "General");
	});

	test("buildSkillSections keeps groups while filtering and floats best-scoring group to top", () => {
		const items = [
			{
				value: "skill:csr-cdn-pulse-release",
				description: "Run CSR CDN release",
				command: { name: "skill:csr-cdn-pulse-release", aliases: [], description: "Run CSR CDN release", source: "skill" },
				score: 900,
			},
			{
				value: "skill:pr-pipeline-watch",
				description: "Watch PR pipelines",
				command: { name: "skill:pr-pipeline-watch", aliases: [], description: "Watch PR pipelines", source: "skill" },
				score: 400,
			},
			{
				value: "skill:release-train-wiki-green",
				description: "Advance release train",
				command: { name: "skill:release-train-wiki-green", aliases: [], description: "Advance release train", source: "skill" },
				score: 800,
			},
		];
		const entries = {
			"skill:csr-cdn-pulse-release": { category: "Releases", quickFact: "Run CSR releases", source: "llm" as const },
			"skill:release-train-wiki-green": { category: "Releases", quickFact: "Advance rollout train", source: "llm" as const },
			"skill:pr-pipeline-watch": { category: "Git & PRs", quickFact: "Watch PR checks", source: "llm" as const },
		};
		const built = buildSkillSections(items, entries, ["Git & PRs", "Releases"], true);
		assert.deepEqual(
			built.sections.map(s => s.category),
			["Releases", "Git & PRs"],
		);
		assert.deepEqual(
			built.flatItems.map(i => i.value),
			["skill:csr-cdn-pulse-release", "skill:release-train-wiki-green", "skill:pr-pipeline-watch"],
		);
		assert.equal(built.sections[0]?.items[0]?.flatIndex, 0);
		assert.equal(built.sections[0]?.items[1]?.flatIndex, 1);
		assert.equal(built.sections[1]?.items[0]?.flatIndex, 2);
	});

	test("trimQuickFact strips boilerplate lead-in and keeps first sentence", () => {
		const fact = trimQuickFact(
			"Use when the user wants to hide old models in OMP Desktop pickers. Proposes a policy for approval.",
		);
		assert.equal(fact, "hide old models in OMP Desktop pickers");
	});
});
