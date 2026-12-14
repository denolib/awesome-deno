import {
  extractLinks,
  githubRepo,
  headersFor,
  isAcceptedStatus,
  isExcluded,
  isHttpUrl,
  isSuccessStatus,
  isTransientStatus,
  plan,
  requestUrl,
  retryDelayMs,
} from "./check_links.ts";

function assert(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new Error(message ?? "assertion failed");
}

function assertEquals(actual: unknown, expected: unknown): void {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) {
    throw new Error(`expected ${right}\n     got ${left}`);
  }
}

const SAMPLE =
  `# Awesome Deno [![Awesome](https://awesome.re/badge.svg)](https://awesome.re)

[<img src="deno-logo.png" align="right" width="100">](https://deno.land)

- [Docs](#docs)
- [Mail](mailto:hi@example.com)
- See https://example.com/bare.
- Inline \`https://example.com/code\` is an example.

\`\`\`
https://example.com/fenced
\`\`\`

- [Titled](https://example.com/titled "a title")
- [Angle](<https://example.com/angle>)
`;

Deno.test("extracts markdown links, html src, and bare URLs once", () => {
  const urls = extractLinks(SAMPLE, "README.md").map((item) => item.url);
  assertEquals(urls, [
    "https://awesome.re/badge.svg",
    "https://awesome.re",
    "https://deno.land",
    "#docs",
    "mailto:hi@example.com",
    "https://example.com/titled",
    "https://example.com/angle",
    "deno-logo.png",
    "https://example.com/bare",
  ]);
  assert(!urls.includes("https://example.com/code"));
  assert(!urls.includes("https://example.com/fenced"));
});

Deno.test("skips anchors, relative paths, and non-http schemes", () => {
  const planned = plan(extractLinks(SAMPLE, "README.md"));
  assertEquals(planned.check.map((link) => link.url), [
    "https://awesome.re/badge.svg",
    "https://awesome.re",
    "https://deno.land",
    "https://example.com/bare",
    "https://example.com/titled",
    "https://example.com/angle",
  ]);
  assertEquals(planned.skipped.map((link) => link.url), [
    "deno-logo.png",
    "#docs",
    "mailto:hi@example.com",
  ]);
});

Deno.test("dedupes a repeated URL and keeps every line", () => {
  const markdown = "[a](https://example.com/a)\n[b](https://example.com/a)\n";
  const planned = plan(extractLinks(markdown, "README.md"));
  assertEquals(planned.check.length, 1);
  assertEquals(planned.check[0].occurrences.map((item) => item.line), [1, 2]);
});

Deno.test("applies the lychee exclusion list", () => {
  assert(isExcluded("https://medium.com/@kitsonk/develop-with-deno"));
  assert(isExcluded("https://segmentfault.com/a/1190000015151287"));
  assert(isExcluded("https://www.mycompiler.io/new/deno"));
  assert(isExcluded("https://zhuanlan.zhihu.com/p/37637923"));
  assert(isExcluded("https://www.bilibili.com/video/av52038617"));
  assert(isExcluded("https://mp.weixin.qq.com/s/7XAiYw18c8YZc-fXk0-wrw"));
  assert(!isExcluded("https://github.com/denoland/deno"));
  assert(!isExcluded("https://segmentfault.com/a/1190000015151288"));
  assert(!isHttpUrl("#docs"));
  assert(!isHttpUrl("deno-logo.png"));
  assert(isHttpUrl("https://jsr.io/@std"));
});

Deno.test("sends text/html, and */* only for jsr.io", () => {
  assertEquals(
    headersFor("https://github.com/denoland/deno").get("Accept"),
    "text/html",
  );
  assertEquals(headersFor("https://jsr.io/@std").get("Accept"), "*/*");
  assertEquals(
    headersFor("https://jsr.io/@std").get("User-Agent"),
    "lychee/0.24.2",
  );
  assertEquals(
    headersFor("https://www.jsr.io/@std").get("Accept"),
    "text/html",
  );
});

Deno.test("accepts lychee status codes and retries transient ones", () => {
  assert(isSuccessStatus(200));
  assert(isSuccessStatus(204));
  assert(isSuccessStatus(103));
  assert(!isSuccessStatus(404));
  assert(!isSuccessStatus(429));
  assert(isAcceptedStatus(429));
  assert(isAcceptedStatus(200));
  assert(!isAcceptedStatus(404));
  assert(!isAcceptedStatus(500));
  assert(isTransientStatus(429));
  assert(isTransientStatus(503));
  assert(isTransientStatus(408));
  assert(!isTransientStatus(404));
  assert(!isTransientStatus(403));
  assertEquals(retryDelayMs(0), 2000);
  assertEquals(retryDelayMs(1), 4000);
  assertEquals(retryDelayMs(2), 8000);
});

Deno.test("rewrites YouTube links to thumbnails and strips fragments", () => {
  assertEquals(
    requestUrl("https://www.youtube.com/watch?v=M3BM9TB-8yA"),
    "https://img.youtube.com/vi/M3BM9TB-8yA/0.jpg",
  );
  assertEquals(
    requestUrl("https://youtu.be/V_kpUTJSd9c"),
    "https://img.youtube.com/vi/V_kpUTJSd9c/0.jpg",
  );
  assertEquals(
    requestUrl("https://github.com/denoland/deno#readme"),
    "https://github.com/denoland/deno",
  );
  assertEquals(
    requestUrl("https://www.youtube.com/channel/UCaYhcUwRBNscFNUKTjgPFiA"),
    "https://www.youtube.com/channel/UCaYhcUwRBNscFNUKTjgPFiA",
  );
});

Deno.test("parses GitHub repository links the way lychee's API fallback does", () => {
  assertEquals(githubRepo("https://github.com/denoland/deno"), {
    owner: "denoland",
    repo: "deno",
  });
  assertEquals(githubRepo("https://github.com/denoland/deno/"), {
    owner: "denoland",
    repo: "deno",
  });
  assertEquals(githubRepo("https://github.com/denoland/deno.git"), {
    owner: "denoland",
    repo: "deno",
  });
  assertEquals(
    githubRepo(
      "https://github.com/bare-devcontainer/templates/tree/main/src/deno",
    ),
    null,
  );
  assertEquals(githubRepo("https://github.com/features/actions"), null);
  assertEquals(githubRepo("https://gist.github.com/mizchi/abc"), null);
});

Deno.test("README link set matches the files lychee checked", async () => {
  const text = await Deno.readTextFile("README.md");
  const planned = plan(extractLinks(text, "README.md"));
  const markdownHttp = new Set<string>();
  for (const match of text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)) {
    markdownHttp.add(match[1]);
  }
  const checked = new Set(planned.check.map((link) => link.url));
  for (const url of markdownHttp) {
    assert(
      checked.has(url) || planned.excluded.some((link) => link.url === url),
      `missing ${url}`,
    );
  }
  assertEquals(planned.excluded.length, 11);
  assert(planned.skipped.some((link) => link.url === "#docs"));
  assert(planned.skipped.some((link) => link.url === "deno-logo.png"));
  assertEquals(
    planned.check.length,
    markdownHttp.size - planned.excluded.length,
  );
});
