/**
 * Markdown link checker used in CI in place of lychee.
 *
 * Extracts http(s) links from the files passed on the command line (README.md
 * by default), skips anchors, relative paths, and other non-http schemes the
 * way a web check should, and requests the rest with the same exclusions,
 * accepted statuses, timeout, retries, and headers as `.github/lychee.toml`.
 */
import { linkCheckConfig } from "./link_check.config.ts";

export type Occurrence = {
  file: string;
  line: number;
  url: string;
};

export type PlannedLink = {
  url: string;
  occurrences: Occurrence[];
};

export type Plan = {
  check: PlannedLink[];
  excluded: PlannedLink[];
  skipped: PlannedLink[];
};

type Probe = {
  status?: number;
  error?: string;
  transient: boolean;
  method: "HEAD" | "GET";
};

type CheckResult = {
  link: PlannedLink;
  ok: boolean;
  status?: number;
  error?: string;
  requestUrl: string;
  via?: string;
};

const excludePatterns = linkCheckConfig.exclude.map((pattern) =>
  new RegExp(pattern)
);

const GITHUB_API_EXCLUDED_OWNERS = new Set([
  "about",
  "collections",
  "events",
  "explore",
  "features",
  "issues",
  "marketplace",
  "new",
  "notifications",
  "pricing",
  "pulls",
  "sponsors",
  "topics",
  "watching",
]);

export function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

/** Hide fenced and inline code so example URLs are not checked. */
export function maskVerbatim(markdown: string): string {
  const fenced = markdown.replace(
    /```[\s\S]*?```/g,
    (block) => block.replace(/[^\n]/g, " "),
  );
  return fenced.replace(
    /`[^`\n]+`/g,
    (span) => span.replace(/[^\n]/g, " "),
  );
}

function stripTrailingPunctuation(url: string): string {
  return url.replace(/[.,;:!?]+$/g, "").replace(
    /\)+$/g,
    (trailing, offset, source) => {
      const kept = source.slice(0, offset);
      const opens = (kept.match(/\(/g) ?? []).length;
      const closes = (kept.match(/\)/g) ?? []).length;
      const extra = closes + trailing.length - opens;
      return extra > 0 ? trailing.slice(0, trailing.length - extra) : trailing;
    },
  );
}

export function extractLinks(markdown: string, file: string): Occurrence[] {
  const masked = maskVerbatim(markdown);
  const found: Occurrence[] = [];
  const seenAt = new Set<string>();

  const push = (raw: string, index: number) => {
    const url = raw.trim();
    if (!url) return;
    const line = lineAt(masked, index);
    // A markdown destination is also a bare URL on the same line. Keep one.
    const key = `${line}\0${url}`;
    if (seenAt.has(key)) return;
    seenAt.add(key);
    found.push({ file, line, url });
  };

  const markdownLink =
    /\]\(\s*(<[^>\n]+>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  for (const match of masked.matchAll(markdownLink)) {
    let url = match[1];
    if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1);
    push(url, match.index ?? 0);
  }

  const htmlAttr = /\b(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  for (const match of masked.matchAll(htmlAttr)) {
    push(match[1] ?? match[2], match.index ?? 0);
  }

  const bare = /https?:\/\/[^\s<>\[\]"'`]+/g;
  for (const match of masked.matchAll(bare)) {
    push(stripTrailingPunctuation(match[0]), match.index ?? 0);
  }

  return found;
}

export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function isExcluded(url: string): boolean {
  return excludePatterns.some((pattern) => pattern.test(url));
}

function groupByUrl(occurrences: Occurrence[]): PlannedLink[] {
  const grouped = new Map<string, Occurrence[]>();
  for (const occurrence of occurrences) {
    const existing = grouped.get(occurrence.url);
    if (existing) existing.push(occurrence);
    else grouped.set(occurrence.url, [occurrence]);
  }
  return [...grouped.entries()]
    .map(([url, items]) => ({
      url,
      occurrences: items.sort((a, b) =>
        a.line - b.line || a.file.localeCompare(b.file)
      ),
    }))
    .sort((a, b) => a.occurrences[0].line - b.occurrences[0].line);
}

export function plan(occurrences: Occurrence[]): Plan {
  const check: Occurrence[] = [];
  const excluded: Occurrence[] = [];
  const skipped: Occurrence[] = [];
  for (const occurrence of occurrences) {
    if (!isHttpUrl(occurrence.url)) skipped.push(occurrence);
    else if (isExcluded(occurrence.url)) excluded.push(occurrence);
    else check.push(occurrence);
  }
  return {
    check: groupByUrl(check),
    excluded: groupByUrl(excluded),
    skipped: groupByUrl(skipped),
  };
}

/** True for 1xx informational and 2xx, before the 429 exception is applied. */
export function isSuccessStatus(status: number): boolean {
  return (status >= 100 && status <= 103) || (status >= 200 && status <= 299);
}

export function isAcceptedStatus(status: number): boolean {
  return linkCheckConfig.accept.some((spec) => {
    const range = spec.match(/^(\d+)\.\.=(\d+)$/);
    if (range) {
      return status >= Number(range[1]) && status <= Number(range[2]);
    }
    return status === Number(spec);
  });
}

/** Network failures are handled by the caller. These statuses are worth retrying. */
export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function retryDelayMs(attempt: number): number {
  return linkCheckConfig.retryWaitSeconds * 1000 * 2 ** attempt;
}

export function headersFor(url: string): Headers {
  const headers = new Headers();
  headers.set("User-Agent", linkCheckConfig.userAgent);
  headers.set("Accept", linkCheckConfig.headers.Accept);
  const host = new URL(url).hostname.toLowerCase();
  const override =
    linkCheckConfig.hosts[host as keyof typeof linkCheckConfig.hosts];
  if (override) {
    for (const [name, value] of Object.entries(override.headers)) {
      headers.set(name, value);
    }
  }
  return headers;
}

/**
 * Lychee checks a YouTube watch or short link by requesting its public
 * thumbnail. The watch page often stays 200 after a video is removed, while
 * the thumbnail 404s.
 */
export function requestUrl(url: string): string {
  const withoutHash = url.split("#")[0];
  let parsed: URL;
  try {
    parsed = new URL(withoutHash);
  } catch {
    return withoutHash;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtube.com" || host === "youtube-nocookie.com") {
    let id: string | null = null;
    if (parsed.pathname === "/watch") id = parsed.searchParams.get("v");
    else if (parsed.pathname.startsWith("/embed/")) {
      id = parsed.pathname.slice("/embed/".length).split("/")[0] || null;
    }
    if (id) return `https://img.youtube.com/vi/${encodeURIComponent(id)}/0.jpg`;
  }
  if (host === "youtu.be") {
    const id = parsed.pathname.split("/").filter(Boolean)[0];
    if (id) return `https://img.youtube.com/vi/${encodeURIComponent(id)}/0.jpg`;
  }
  return withoutHash;
}

/** `owner/repo` only. File paths stay on the normal HTTP check. */
export function githubRepo(
  url: string,
): { owner: string; repo: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  if (GITHUB_API_EXCLUDED_OWNERS.has(parts[0].toLowerCase())) return null;
  const repo = parts[1].replace(/\.git$/, "");
  if (!repo) return null;
  return { owner: parts[0], repo };
}

function formatError(error: unknown): string {
  if (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  ) {
    return `timeout after ${linkCheckConfig.timeoutSeconds}s`;
  }
  if (error instanceof Error) return error.message.replace(/\s+/g, " ").trim();
  return String(error);
}

async function probe(url: string, method: "HEAD" | "GET"): Promise<Probe> {
  const signal = AbortSignal.timeout(linkCheckConfig.timeoutSeconds * 1000);
  let current = url;
  let currentMethod = method;
  try {
    for (let hop = 0; hop <= linkCheckConfig.maxRedirects; hop++) {
      const response = await fetch(current, {
        method: currentMethod,
        headers: headersFor(current),
        redirect: "manual",
        signal,
      });
      const status = response.status;
      const location = response.headers.get("location");
      try {
        await response.body?.cancel();
      } catch {
        // The status is already known. A truncated body is not a failed check.
      }
      const redirecting = status >= 300 && status < 400 && location !== null &&
        location !== "";
      if (!redirecting) {
        return {
          status,
          transient: isTransientStatus(status),
          method: currentMethod,
        };
      }
      if (hop === linkCheckConfig.maxRedirects) {
        return {
          error: `too many redirects (max ${linkCheckConfig.maxRedirects})`,
          transient: false,
          method: currentMethod,
        };
      }
      current = new URL(location, current).href;
      // 303 must be followed with GET. HEAD stays HEAD across 301/302/307/308;
      // a server that rejects that HEAD is retried with GET by checkOnce.
      if (status === 303) currentMethod = "GET";
    }
    return {
      error: "too many redirects",
      transient: false,
      method: currentMethod,
    };
  } catch (error) {
    return { error: formatError(error), transient: true, method };
  }
}

/**
 * HEAD first. When the server rejects HEAD (or the probe fails), try GET
 * before deciding the link is dead.
 */
async function checkOnce(target: string): Promise<Probe> {
  const head = await probe(target, "HEAD");
  if (head.status !== undefined && isSuccessStatus(head.status)) {
    return { ...head, transient: false };
  }
  const get = await probe(target, "GET");
  if (get.status !== undefined && isSuccessStatus(get.status)) {
    return { ...get, transient: false };
  }
  if (get.status !== undefined && !isTransientStatus(get.status)) {
    return { ...get, transient: false };
  }
  if (head.status !== undefined && !isTransientStatus(head.status)) {
    return { ...head, transient: false };
  }
  if (get.status !== undefined) return { ...get, transient: true };
  if (head.status !== undefined) return { ...head, transient: true };
  return {
    error: get.error ?? head.error ?? "request failed",
    transient: true,
    method: "GET",
  };
}

function githubToken(): string | undefined {
  const token = Deno.env.get("GITHUB_TOKEN") || Deno.env.get("GH_TOKEN");
  return token && token.length > 0 ? token : undefined;
}

/**
 * Lychee, when CI gives it a token, rechecks a failed github.com/owner/repo
 * link through the API. A 200 means the repository exists. Missing files are
 * not rescued this way: those URLs have extra path segments.
 */
async function githubRepoStatus(
  repo: { owner: string; repo: string },
  token: string,
): Promise<number | undefined> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(repo.owner)}/${
        encodeURIComponent(repo.repo)
      }`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": linkCheckConfig.userAgent,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(linkCheckConfig.timeoutSeconds * 1000),
      },
    );
    try {
      await response.body?.cancel();
    } catch {
      // Status is enough.
    }
    return response.status;
  } catch {
    return undefined;
  }
}

async function checkLink(
  link: PlannedLink,
  token: string | undefined,
): Promise<CheckResult> {
  const target = requestUrl(link.url);
  let last: Probe = { transient: true, method: "GET", error: "no attempt" };
  for (let attempt = 0; attempt <= linkCheckConfig.maxRetries; attempt++) {
    last = await checkOnce(target);
    if (last.status !== undefined && isSuccessStatus(last.status)) {
      return { link, ok: true, status: last.status, requestUrl: target };
    }
    if (!last.transient) break;
    if (attempt < linkCheckConfig.maxRetries) {
      await delay(retryDelayMs(attempt));
    }
  }

  if (last.status !== undefined && isAcceptedStatus(last.status)) {
    return { link, ok: true, status: last.status, requestUrl: target };
  }

  const repo = githubRepo(link.url);
  if (repo && token) {
    const apiStatus = await githubRepoStatus(repo, token);
    if (apiStatus !== undefined && isSuccessStatus(apiStatus)) {
      return {
        link,
        ok: true,
        status: apiStatus,
        requestUrl: target,
        via: "GitHub API",
      };
    }
  }

  return {
    link,
    ok: false,
    status: last.status,
    error: last.error,
    requestUrl: target,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Semaphore {
  private permits: number;
  private waiters: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = permits;
  }

  acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.permits++;
  }
}

class RequestLimiter {
  private readonly global = new Semaphore(linkCheckConfig.maxConcurrency);
  private readonly hosts = new Map<string, Semaphore>();

  async run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    let hostSemaphore = this.hosts.get(host);
    if (!hostSemaphore) {
      hostSemaphore = new Semaphore(linkCheckConfig.hostConcurrency);
      this.hosts.set(host, hostSemaphore);
    }
    await hostSemaphore.acquire();
    try {
      await this.global.acquire();
      try {
        return await fn();
      } finally {
        this.global.release();
      }
    } finally {
      hostSemaphore.release();
    }
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function printReport(
  results: CheckResult[],
  planResult: Plan,
  elapsedMs: number,
): number {
  const failed = results.filter((result) => !result.ok)
    .sort((a, b) => a.link.occurrences[0].line - b.link.occurrences[0].line);
  const viaApi = results.filter((result) => result.ok && result.via).length;
  const acceptedRateLimit =
    results.filter((result) => result.ok && result.status === 429).length;

  for (const result of failed) {
    const detail = result.status !== undefined
      ? `HTTP ${result.status}`
      : (result.error ?? "request failed");
    console.log(`FAIL  ${result.link.url}`);
    console.log(`      ${detail}`);
    if (result.requestUrl !== result.link.url) {
      console.log(`      request: ${result.requestUrl}`);
    }
    for (const occurrence of result.link.occurrences) {
      console.log(`      ${occurrence.file}:${occurrence.line}`);
    }
  }

  if (failed.length > 0) console.log("");
  const seconds = (elapsedMs / 1000).toFixed(1);
  const notes: string[] = [];
  if (viaApi > 0) notes.push(`${viaApi} verified via GitHub API`);
  if (acceptedRateLimit > 0) {
    notes.push(`${acceptedRateLimit} accepted with HTTP 429`);
  }
  const suffix = notes.length > 0 ? ` (${notes.join(", ")})` : "";
  console.log(
    `${results.length - failed.length} passed, ${failed.length} failed, ` +
      `${planResult.excluded.length} excluded, ${planResult.skipped.length} skipped ` +
      `in ${seconds}s${suffix}`,
  );
  return failed.length > 0 ? 1 : 0;
}

async function readFile(path: string): Promise<string> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      console.error(`File not found: ${path}`);
      Deno.exit(1);
    }
    throw error;
  }
}

function parseArgs(args: string[]): { files: string[]; dryRun: boolean } {
  const files: string[] = [];
  let dryRun = false;
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: deno task check-links [--dry-run] [files...]");
      console.log("");
      console.log(
        "Checks http(s) links in markdown files. Defaults to README.md.",
      );
      Deno.exit(0);
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown option: ${arg}`);
      Deno.exit(1);
    } else {
      files.push(arg);
    }
  }
  return {
    files: files.length > 0 ? files : [...linkCheckConfig.files],
    dryRun,
  };
}

export async function run(args: string[]): Promise<number> {
  const { files, dryRun } = parseArgs(args);
  const occurrences: Occurrence[] = [];
  for (const file of files) {
    const text = await readFile(file);
    occurrences.push(...extractLinks(text, file));
  }
  if (occurrences.length === 0) {
    console.error(`No links found in ${files.join(", ")}.`);
    return 1;
  }

  const planned = plan(occurrences);
  if (dryRun) {
    for (const link of planned.check) {
      const where = link.occurrences.map((item) => `${item.file}:${item.line}`)
        .join(", ");
      console.log(`${link.url}  (${where})`);
    }
    console.log(
      `${planned.check.length} to check, ${planned.excluded.length} excluded, ${planned.skipped.length} skipped`,
    );
    return 0;
  }

  const token = githubToken();
  const limiter = new RequestLimiter();
  const started = performance.now();
  let finished = 0;
  console.error(
    `Checking ${planned.check.length} links ` +
      `(${planned.excluded.length} excluded, ${planned.skipped.length} skipped)...`,
  );
  const results = await Promise.all(
    planned.check.map((link) =>
      limiter.run(hostOf(requestUrl(link.url)), async () => {
        const result = await checkLink(link, token);
        finished++;
        if (finished % 25 === 0 || finished === planned.check.length) {
          console.error(`  ${finished}/${planned.check.length}`);
        }
        return result;
      })
    ),
  );
  return printReport(results, planned, performance.now() - started);
}

if (import.meta.main) {
  Deno.exit(await run(Deno.args));
}
