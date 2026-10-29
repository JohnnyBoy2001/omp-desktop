import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import process from "node:process";
import { ompDevHost } from "./vite-dev-host.ts";

const host = process.env.TAURI_DEV_HOST;
// Run a second dev GUI next to the default one with OMP_DESKTOP_DEV_PORT (`npm run tauri dev` passes it to Tauri too).
const port = Number(process.env.OMP_DESKTOP_DEV_PORT || 1420);

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), ompDevHost()],
  build: {
    // Skips gzipping every chunk (about 21 MB) just to print sizes: scripts/build-release.ps1 waits for this build.
    reportCompressedSize: false,
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: port + 1,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
