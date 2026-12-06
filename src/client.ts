/** Minimal boat API client: auth, retries with Retry-After, JSON and NDJSON. No dependencies. */

export const DEFAULT_BASE_URL = "https://boat.dev/api/v1";

export class BoatApiError extends Error {
  override readonly name = "BoatApiError";
  constructor(
    readonly status: number,
    /** boat error code, for example `rate_limited` or `sandbox_not_ready`. */
    readonly code: string,
    message: string,
    readonly body: unknown,
  ) {
    super(`boat API ${status} ${code}: ${message}`);
  }
}

export interface BoatClientOptions {
  /** boat API key. Default: `process.env.BOAT_API_KEY`. */
  readonly apiKey?: string;
  /** Default: `https://boat.dev/api/v1`. */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** Longest total time one request waits for retries. Default: 180000. */
  readonly maxRetryWaitMs?: number;
}

export interface RequestOptions {
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly query?: Record<string, string | number | boolean | undefined>;
}

type Json = Record<string, any>;

/** boat says that nothing ran. A retry is always safe. */
const NOTHING_RAN = new Set(["rate_limited", "IP_RATE_LIMIT_EXCEEDED", "no_ready_machine", "out_of_capacity", "idempotency_in_progress"]);
/** A wait does not help: the caller must stop a sandbox or change the plan. */
const NEVER_RETRY = new Set(["limit_reached", "member_limit_reached", "trial_compute_limit_reached"]);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The wait that the server asks for, in milliseconds. */
export function retryDelayMs(headers: Headers, body: unknown, attempt: number): number {
  const header = headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const json = (body ?? {}) as Json;
  const seconds = json.retryAfterSeconds ?? json.retryAfter ?? json.error?.retryAfterSeconds;
  if (typeof seconds === "number" && Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  return Math.min(30_000, 1000 * 2 ** attempt);
}

export class BoatClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  /** The fetch that the client uses. Also for signed file URLs, which take no Authorization header. */
  readonly fetch: typeof fetch;
  private readonly maxRetryWaitMs: number;

  constructor(options: BoatClientOptions = {}) {
    const apiKey = options.apiKey ?? process.env.BOAT_API_KEY;
    if (!apiKey) throw new Error("BoatSandbox needs a boat API key: set BOAT_API_KEY or pass apiKey.");
    this.apiKey = apiKey;
    this.baseUrl = (options.baseUrl ?? process.env.BOAT_API_BASE ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetch = options.fetch ?? fetch;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 180_000;
  }

  /**
   * Sends one request and returns the open response. Retries when boat says that
   * nothing ran (429, 503, `retryable: true`), and on other 5xx and network errors
   * only when the request is safe to repeat: not a POST, or a POST with an
   * `Idempotency-Key`. A command is never sent twice.
   */
  async send(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
    const headers: Record<string, string> = { Authorization: `Bearer ${this.apiKey}`, ...options.headers };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = { method, headers };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    if (options.signal) init.signal = options.signal;
    const repeatable = method !== "POST" || "Idempotency-Key" in headers;

    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      let failure: unknown;
      let delay = 1000;
      let response: Response | undefined;
      try {
        response = await this.fetch(url, init);
      } catch (error) {
        // Network error. An abort is final.
        if (options.signal?.aborted || !repeatable) throw error;
        failure = error;
        delay = Math.min(30_000, 1000 * 2 ** attempt);
      }
      if (response) {
        if (response.ok) return response;
        const text = await response.text();
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        const json = (typeof body === "object" && body !== null ? body : {}) as Json;
        const code = String(json.code ?? json.error?.code ?? json.error ?? `http_${response.status}`);
        const message = String(json.message ?? json.error?.message ?? (text.slice(0, 200) || response.statusText));
        failure = new BoatApiError(response.status, code, message, body);
        const retry = !NEVER_RETRY.has(code) && (NOTHING_RAN.has(code) || json.retryable === true
          || (repeatable && [429, 502, 503, 504].includes(response.status)));
        if (!retry) throw failure;
        delay = retryDelayMs(response.headers, body, attempt);
      }
      if (waited + delay > this.maxRetryWaitMs) throw failure;
      waited += delay;
      await sleep(delay, options.signal);
    }
  }

  async request<T = Json>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options);
    const text = await response.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  /** Reads a newline-delimited JSON response, one object per line. */
  async *ndjson(path: string, options: RequestOptions = {}): AsyncGenerator<Json> {
    const response = await this.send("GET", path, options);
    if (!response.body) return;
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) yield JSON.parse(line) as Json;
      }
    }
    if (buffer.trim()) yield JSON.parse(buffer) as Json;
  }
}
