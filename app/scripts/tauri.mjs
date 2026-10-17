// `npm run tauri -- <args>`: the Tauri CLI. With OMP_DESKTOP_DEV_PORT set, `dev` also gets a config overlay pointing
// devUrl at that port (vite.config.ts serves there; devCsp already allows ws://localhost:*), so a second dev GUI can
// run next to one on the default 1420.
import cli from "@tauri-apps/cli";

const args = process.argv.slice(2);
const port = process.env.OMP_DESKTOP_DEV_PORT;
if (port && args[0] === "dev") {
  const overlay = JSON.stringify({ build: { devUrl: `http://localhost:${port}` } });
  console.log(`OMP_DESKTOP_DEV_PORT: tauri ${args[0]} --config ${overlay}`);
  args.splice(1, 0, "--config", overlay);
}
cli.run(args, "npm run tauri").catch((err) => {
  cli.logError(err.message);
  process.exit(1);
});
