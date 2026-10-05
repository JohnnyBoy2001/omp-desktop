/**
 * Bundled syntax highlighter for transcript code blocks and tool output.
 * highlight.js core plus a curated language set (synchronous, no workers); language
 * aliases (`ts`, `sh`, `ps1`, `py`, `rs`, `yml`, `md`, `html`, `cs`, …) come from each grammar.
 */
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

for (const [name, grammar] of Object.entries({
	bash,
	c,
	cpp,
	csharp,
	css,
	diff,
	go,
	ini,
	java,
	javascript,
	json,
	kotlin,
	markdown,
	powershell,
	python,
	rust,
	scss,
	shell,
	sql,
	swift,
	typescript,
	xml,
	yaml,
})) {
	hljs.registerLanguage(name, grammar);
}
// Fence names the bundled grammars don't alias themselves.
hljs.registerAliases(["jsonl", "ndjson"], { languageName: "json" });

export { hljs };
