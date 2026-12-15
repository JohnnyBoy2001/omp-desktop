import assert from "node:assert/strict";
import test from "node:test";
import { imageSlot, imageSource, imageTag } from "./imageMarkup.ts";

const decode = (text: string) => text.replaceAll("&amp;", "&").replaceAll("&quot;", '"');

test("image tags preserve alt, src and safe dimensions without forwarding HTML or loading resources", () => {
	const html = imageTag(`<IMG width="55%" height=125 src='chart.png' alt='A &amp; B &quot;test&quot;' onerror="bad()" />`, decode)!;
	assert.match(html, /data-width="55%" data-height="125px"/);
	assert.match(html, />A &amp; B &quot;test&quot;<\/span>/);
	assert.doesNotMatch(html, /<img|\ssrc=|onerror|bad\(/);
	assert.doesNotMatch(imageSlot('a" onclick="x', "<span>", "5em;color:red"), / onclick="|<span>|color:red/);
	for (const raw of ['<img alt="incomplete">', '<img src="a.png" src="b.png">', '<img src="x"><script>'])
		assert.equal(imageTag(raw, decode), null);
});

test("cached references resolve in the current session only", () => {
	for (const root of ["C:\\one", "C:\\two"]) {
		assert.deepEqual(imageSource("./art/hello%20world.png?v=1", root), { kind: "workspace", root, path: "art/hello world.png" });
	}
	assert.equal(imageSource("file:///C:/one/shot.png", "c:\\one")?.kind, "workspace");
	for (const src of ["../a.png", "%2E%2E%2Fa.png", "C:/other/shot.png", "file:///C:/other/shot.png", "//host/share/x.jpg", "javascript:a.png", "data:text/html,hi", "oops%ZZ.png"])
		assert.equal(imageSource(src, "C:\\one"), null, src);
	assert.equal(imageSource("a.png", null), null);
});

test("only explicit HTTP(S) URLs offer remote loading; embedded images need no host", () => {
	assert.equal(imageSource("data:image/png;base64,iVBORw0KGgo=", null)?.kind, "data");
	assert.equal(imageSource("data:image/svg+xml,<svg/>", null), null);
	assert.equal(imageSource("https://user@example.org/path", null), null);
	for (const scheme of ["http", "https"]) {
		const url = `${scheme}://example.org/preview`;
		assert.deepEqual(imageSource(url, null), { kind: "remote", url, host: "example.org" });
	}
});
