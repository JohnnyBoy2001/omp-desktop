// S3 spike: drive an OMP Desktop browser pane over CDP the way OMP's connected mode does.
// Usage: node cdp-check.mjs <cdpUrl> <outDir> [appOriginToProbe]
// Set APP_PID to also take a top-level window census (win-probe.ps1) while the CDP-created page exists.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import puppeteer from "puppeteer-core";

const windowCensus = () =>
  process.env.APP_PID
    ? execFileSync("pwsh", [
        "-NoProfile",
        "-File",
        path.join(import.meta.dirname, "win-probe.ps1"),
        "-Action",
        "windows",
        "-AppPid",
        process.env.APP_PID,
      ])
        .toString()
        .trim()
        .split(/\r?\n/)
    : "APP_PID unset";

const [cdpUrl, outDir, appOrigin = "http://tauri.localhost/"] = process.argv.slice(2);
if (!cdpUrl || !outDir) {
  console.error("usage: node cdp-check.mjs <cdpUrl> <outDir> [appOriginToProbe]");
  process.exit(2);
}
await fs.mkdir(outDir, { recursive: true });

const results = {};
const step = async (name, fn) => {
  const started = Date.now();
  try {
    results[name] = { ok: true, ms: 0, value: await fn() };
  } catch (err) {
    results[name] = { ok: false, ms: 0, error: String(err?.message ?? err) };
  }
  results[name].ms = Date.now() - started;
  console.log(`${name}: ${JSON.stringify(results[name])}`);
};
const listTargets = async () =>
  (await (await fetch(`${cdpUrl}/json/list`)).json()).map(({ type, url, title }) => ({ type, url, title }));

await step("jsonVersion", async () => {
  const v = await (await fetch(`${cdpUrl}/json/version`)).json();
  return { Browser: v.Browser, ProtocolVersion: v["Protocol-Version"], UserAgent: v["User-Agent"] };
});
await step("jsonListBefore", listTargets);

const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
let page;
await step("pages", async () => {
  const pages = await browser.pages();
  page = pages.find((p) => p.url().startsWith("https://example.")) ?? pages[0];
  return pages.map((p) => p.url());
});
await step("gotoExampleOrg", async () => {
  const response = await page.goto("https://example.org/", { waitUntil: "load" });
  return { status: response?.status(), url: page.url() };
});
await step("evaluate", () =>
  page.evaluate(() => ({
    title: document.title,
    h1: document.querySelector("h1")?.textContent,
    viewport: `${innerWidth}x${innerHeight}`,
    dpr: devicePixelRatio,
    visibility: document.visibilityState,
    hasTauriInternals: typeof window.__TAURI_INTERNALS__,
  })),
);
await step("screenshot", async () => {
  const file = path.join(outDir, "puppeteer-example-org.png");
  await page.screenshot({ path: file });
  return file;
});
await step("windowOpenRedirectsIntoPane", async () => {
  const navigation = page.waitForNavigation({ timeout: 10_000 });
  await page.evaluate(() => {
    window.open("https://www.iana.org/help/example-domains", "_blank");
  });
  await navigation;
  return { url: page.url(), pageCount: (await browser.pages()).length };
});
await step("appOriginBlocked", async () => {
  const before = page.url();
  let navError = null;
  try {
    await page.goto(appOrigin, { waitUntil: "load", timeout: 10_000 });
  } catch (err) {
    navError = String(err?.message ?? err);
  }
  return { before, after: page.url(), navError };
});
await step("newPage", async () => {
  const created = await Promise.race([
    browser.newPage(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("newPage timed out after 15s")), 15_000)),
  ]);
  const info = { url: created.url(), targets: await listTargets() };
  await created.goto("https://example.net/", { waitUntil: "load", timeout: 10_000 }).catch((e) => {
    info.gotoError = String(e.message);
  });
  info.title = await created.title().catch((e) => `title error: ${e.message}`);
  info.targetsAfterGoto = await listTargets();
  info.topLevelWindows = windowCensus();
  await created.close().catch((e) => {
    info.closeError = String(e.message);
  });
  return info;
});
await step("paneIpcRejected", () =>
  page.evaluate(async () => {
    const internals = window.__TAURI_INTERNALS__;
    if (!internals) return "no __TAURI_INTERNALS__";
    const attempt = (cmd, args) =>
      internals.invoke(cmd, args).then(
        (v) => `ACCEPTED ${JSON.stringify(v)}`,
        (e) => `rejected: ${e}`,
      );
    return {
      appCommand: await attempt("log_ui_diagnostics", { report: { fromPane: true } }),
      paneCommand: await attempt("close_browser_pane", { paneId: "spike" }),
      pluginCommand: await attempt("plugin:app|version", {}),
    };
  }),
);
await step("restoreExampleCom", async () => {
  await page.goto("https://example.com/", { waitUntil: "load" });
  return page.url();
});
await step("jsonListAfter", listTargets);
await browser.disconnect();

await fs.writeFile(path.join(outDir, "cdp-check.json"), JSON.stringify(results, null, 2));
