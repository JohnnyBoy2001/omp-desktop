// `npm run tauri -- <args>`: the Tauri CLI. With OMP_DESKTOP_DEV_PORT set, `dev` also gets a config overlay pointing
// devUrl at that port (vite.config.ts serves there; devCsp already allows ws://localhost:*), so a second dev GUI can
// run next to one on the default 1420. `dev` and `build` compile the GUI, so they first run
// scripts/sherpa-onnx-libs.ps1 (the verified speech-to-text static libraries; a no-op once in place).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import cli from "@tauri-apps/cli";

const args = process.argv.slice(2);
const port = process.env.OMP_DESKTOP_DEV_PORT;
// The root subcommand follows the CLI's global options (`-v`/`--verbose`, repeatable; `-h`; `-V`), none of which takes
// a value, so it is the first argument that is not an option; a `--` before it means there is none.
const command = args.findIndex(arg => arg === "--" || !arg.startsWith("-"));
if (port && args[command] === "dev") {
  const overlay = JSON.stringify({ build: { devUrl: `http://localhost:${port}` } });
  console.log(`OMP_DESKTOP_DEV_PORT: tauri dev --config ${overlay}`);
  args.splice(command + 1, 0, "--config", overlay);
}
if (args[command] === "dev" || args[command] === "build") {
  const script = fileURLToPath(new URL("../../scripts/sherpa-onnx-libs.ps1", import.meta.url));
  const run = spawnSync("pwsh", ["-NoProfile", "-File", script], { stdio: "inherit" });
  if (run.status !== 0) {
    cli.logError(`${script} failed${run.error ? `: ${run.error.message}` : ` (exit ${run.status})`}`);
    process.exit(1);
  }
}
cli.run(args, "npm run tauri").catch((err) => {
  cli.logError(err.message);
  process.exit(1);
});
