/**
 * Node runner for the relay loopback self-test: `npx tsx scripts/loopback-cli.ts [--relay <url>]`.
 * Exit 0 when every protocol check passed.
 */

import { parseArgs } from "node:util";
import { DEFAULT_RELAY_URL } from "../src/wire.ts";
import { runLoopback } from "./loopback.ts";

const { values: args } = parseArgs({ options: { relay: { type: "string", default: DEFAULT_RELAY_URL } } });
const result = await runLoopback(args.relay);
for (const c of result.checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
console.log(`${result.passed ? "LOOPBACK PASS" : "LOOPBACK FAIL"} in ${result.elapsedMs} ms (node ${process.version})`);
setTimeout(() => process.exit(result.passed ? 0 : 1), 100);
