// S3 spike: does CDP automation keep working while the pane is hidden (webview.hide())?
// Usage: node hidden-check.mjs <cdpUrl> <outDir>
import path from "node:path";
import puppeteer from "puppeteer-core";

const [cdpUrl, outDir] = process.argv.slice(2);
const browser = await puppeteer.connect({ browserURL: cdpUrl, defaultViewport: null });
const [page] = await browser.pages();
const out = {};
const timed = async (name, fn, ms = 10_000) => {
  try {
    out[name] = await Promise.race([
      fn(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
    ]);
  } catch (err) {
    out[name] = `ERROR ${err.message}`;
  }
};
await timed("state", () => page.evaluate(() => ({ visibility: document.visibilityState, hidden: document.hidden, url: location.href })));
await timed("goto", async () => (await page.goto("https://example.net/", { waitUntil: "load" }))?.status());
await timed("evaluate", () => page.evaluate(() => document.title));
await timed("screenshot", async () => {
  const file = path.join(outDir, "hidden-pane-screenshot.png");
  await page.screenshot({ path: file });
  return file;
});
console.log(JSON.stringify(out, null, 2));
await browser.disconnect();
