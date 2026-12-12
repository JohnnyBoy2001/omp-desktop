#!/usr/bin/env node
/**
 * Packages `app/dist` into a verified `.tar.bz2` bundle containing:
 *   - `manifest.json` ({ version: 1, commit, appVersion?, files: [{ path, size, sha256 }] })
 *   - `dist/<files...>`
 *
 * Usage:
 *   node scripts/package-web-bundle.mjs --commit <40-hex> [--app-version <ver>] --dist <path> --out <archive.tar.bz2>
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith("--")) {
      args[key.slice(2)] = argv[++i];
    }
  }
  return args;
}

function walkFiles(root, dir = root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, out);
    } else if (entry.isFile()) {
      const rel = path.relative(root, full).split(path.sep).join("/");
      const buf = fs.readFileSync(full);
      const sha256 = createHash("sha256").update(buf).digest("hex");
      out.push({ path: rel, size: buf.length, sha256, full });
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const commit = (args.commit || "").trim().toLowerCase();
let appVersion = (args["app-version"] || "").trim();
if (!appVersion && fs.existsSync("release-notes.json")) {
  try {
    const notes = JSON.parse(fs.readFileSync("release-notes.json", "utf8"));
    appVersion = String(notes?.releases?.[0]?.version || "").trim();
  } catch {}
}
const distDir = path.resolve(args.dist || "app/dist");
const outArchive = path.resolve(args.out || "omp-desktop-web.tar.bz2");
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error(`Invalid --commit (expected 40 hex): ${commit}`);
  process.exit(1);
}
if (!fs.existsSync(path.join(distDir, "index.html"))) {
  console.error(`Missing index.html in ${distDir}`);
  process.exit(1);
}

const files = walkFiles(distDir).sort((a, b) => a.path.localeCompare(b.path));
const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-web-pkg-"));
try {
  const stageDist = path.join(stageDir, "dist");
  for (const f of files) {
    const dest = path.join(stageDist, f.path.split("/").join(path.sep));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.full, dest);
  }
  const manifest = {
    version: 1,
    commit,
    ...(appVersion ? { appVersion } : {}),
    files: files.map(({ path: p, size, sha256 }) => ({ path: p, size, sha256 })),
  };
  fs.writeFileSync(path.join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.mkdirSync(path.dirname(outArchive), { recursive: true });
  execFileSync("tar", ["-cjf", outArchive, "-C", stageDir, "manifest.json", "dist"], { stdio: "inherit" });
  const archiveBuf = fs.readFileSync(outArchive);
  const sha256 = createHash("sha256").update(archiveBuf).digest("hex");
  console.log(JSON.stringify({ name: path.basename(outArchive), size: archiveBuf.length, sha256 }));
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
