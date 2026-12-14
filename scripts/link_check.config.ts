/**
 * Link-check settings copied from the former `.github/lychee.toml`.
 *
 * Lychee also applies a few defaults that were not written in that file
 * (user agent, redirect limit, per-host concurrency). Those are set here so
 * the checker keeps the same request behavior.
 */
export const linkCheckConfig = {
  /** Checked when the command is run without file arguments. */
  files: ["README.md"],

  /**
   * URLs matching any of these regular expressions are not requested.
   * Patterns are the same strings lychee used.
   */
  exclude: [
    "^https://medium\\.com/",
    "^https://segmentfault\\.com/a/1190000015151287$",
    "^https://www\\.mycompiler\\.io/new/deno$",
    "^https://zhuanlan\\.zhihu\\.com/p/37637923$",
    "^https://www\\.bilibili\\.com/video/av52038617$",
    "^https://mp\\.weixin\\.qq\\.com/s/7XAiYw18c8YZc-fXk0-wrw$",
  ],

  /**
   * Status codes treated as success once retries are finished.
   * 429 is included, as in the lychee config, so a rate limit that survives
   * the retries does not fail the run.
   */
  accept: ["100..=103", "200..=299", "429"],

  /** Extra attempts after a transient failure. Lychee `max_retries`. */
  maxRetries: 3,

  /**
   * Initial wait between retries, in seconds. Each later wait doubles
   * (2s, 4s, 8s), which is lychee's exponential backoff from
   * `retry_wait_time`.
   */
  retryWaitSeconds: 2,

  /** Per-request timeout in seconds. Lychee `timeout`. */
  timeoutSeconds: 20,

  /** Lychee's default redirect limit. */
  maxRedirects: 10,

  /**
   * In-flight requests. Lychee defaults to 128 globally and 10 per host.
   * The global cap is lower so a run is less likely to trip rate limits;
   * the per-host cap matches lychee. 429 is still an accepted status.
   */
  maxConcurrency: 32,
  hostConcurrency: 10,

  /** Lychee 0.24's default user agent, which is what CI sent. */
  userAgent: "lychee/0.24.2",

  /** Default request headers. Lychee `[header]`. */
  headers: {
    Accept: "text/html",
  },

  /**
   * Per-host header overrides. Keys are hostnames.
   * jsr.io's Cloudflare returns 403 to `Accept: text/html`, including for
   * packages that do not exist, so accepting 403 would hide real 404s.
   * Live packages stay 200 and removed packages still 404.
   */
  hosts: {
    "jsr.io": {
      headers: {
        Accept: "*/*",
      },
    },
  },
} as const;

export type LinkCheckConfig = typeof linkCheckConfig;
