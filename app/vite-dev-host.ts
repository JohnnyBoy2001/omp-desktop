/**
 * Dev-only Vite plugin: lets the UI run in a plain browser at http://localhost:<dev port> (no Tauri) by serving what the
 * Tauri commands provide. Endpoints answer same-origin requests only, so other local pages cannot read the token.
 *   GET /__omp/host-endpoint → { pid, port, token, startedAt } of a live host (never launches one)
 *   GET /__omp/profiles      → ["default", ...~/.omp/profiles/<p> with an agent dir]
 *   GET /__omp/temp-dir      → { path } of os.tmpdir() without trailing separator
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Plugin } from "vite";

type HostFile = { v: number; pid: number; port: number; token: string; startedAt?: number };

function hostFilePath(): string {
  const override = process.env.OMP_DESKTOP_HOST_FILE;
  if (override) return override;
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(local, "OmpDesktop", "host.json");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function portOpen(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const socket = net.connect({ host: "127.0.0.1", port });
  const done = (ok: boolean) => {
    socket.destroy();
    resolve(ok);
  };
  socket.setTimeout(300, () => done(false));
  socket.once("connect", () => done(true));
  socket.once("error", () => done(false));
  return promise;
}

async function readEndpoint(): Promise<HostFile | null> {
  let file: HostFile;
  try {
    file = JSON.parse(await fs.promises.readFile(hostFilePath(), "utf8")) as HostFile;
  } catch {
    return null;
  }
  if (file.v !== 1 || !file.port || !file.token || !pidAlive(file.pid)) return null;
  return (await portOpen(file.port)) ? file : null;
}

function listProfiles(): string[] {
  const root = path.join(os.homedir(), ".omp", "profiles");
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "default")
      .filter((entry) => fs.existsSync(path.join(root, entry.name, "agent")))
      .map((entry) => entry.name)
      .sort();
  } catch {
    // no profiles directory
  }
  return ["default", ...names];
}

/** Rejects cross-site and DNS-rebinding requests: Host must be the dev server, and Origin (if any) must match it. */
function sameOrigin(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host ?? "";
  if (host !== `localhost:${port}` && host !== `127.0.0.1:${port}`) return false;
  const origin = req.headers.origin;
  if (origin && origin !== `http://${host}`) return false;
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin" || site === "none";
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

export function ompDevHost(): Plugin {
  return {
    name: "omp-dev-host",
    apply: "serve",
    configureServer(server) {
      const port = server.config.server.port ?? 1420;
      server.middlewares.use(async (req, res, next) => {
        const url = req.url ?? "";
        if (!url.startsWith("/__omp/")) return next();
        if (req.method !== "GET" || !sameOrigin(req, port)) return sendJson(res, 403, { error: "forbidden" });
        if (url === "/__omp/host-endpoint") {
          const file = await readEndpoint();
          if (!file) return sendJson(res, 503, { error: "OMP Desktop host is not running" });
          return sendJson(res, 200, { pid: file.pid, port: file.port, token: file.token, startedAt: file.startedAt ?? 0 });
        }
        if (url === "/__omp/profiles") return sendJson(res, 200, listProfiles());
        if (url === "/__omp/temp-dir") {
          const trimmed = os.tmpdir().replace(/[\\/]+$/, "");
          const dir = /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
          return sendJson(res, 200, { path: dir });
        }
        return sendJson(res, 404, { error: "not found" });
      });
    },
  };
}
