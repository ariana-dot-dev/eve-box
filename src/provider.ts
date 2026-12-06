import { createHash, randomUUID } from "node:crypto";
import type { SandboxNetworkPolicy, SandboxProcess } from "eve/sandbox";
import {
  defineSandboxProvider,
  SANDBOX_AGENT_ENV,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
} from "eve/sandbox/provider";
import { BoatApiError, BoatClient, type BoatClientOptions } from "./client.js";
import { BoatUnsupportedError, toBoatNetworkPolicy } from "./network.js";

/** Commands start here and relative paths resolve from here. The boat file API serves `/home/user` and `/tmp`. */
export const BOAT_WORKSPACE_ROOT = "/home/user/workspace";

const SESSION_LABEL = "eve-session";
const RUNNING = new Set(["ready", "idle", "running"]);
/** `PUT /files` takes 5 MiB. Larger files go through an upload URL. */
const FILE_API_BYTES = 4 * 1024 * 1024;

export interface BoatEnvironmentOptions extends BoatClientOptions {
  /** Machine size. Default: `default`. */
  readonly type?: "small" | "default" | "large" | "xlarge";
  /**
   * Seconds without sandbox use before boat stops the sandbox. The adapter moves the
   * deadline at each use. `null` turns the auto-stop off. Default: 3600.
   */
  readonly ttlSeconds?: number | null;
  /** Variables for each sandbox. Code in the sandbox can read them. */
  readonly env?: Readonly<Record<string, string>>;
  /** `true` gives the sandbox none of the secrets of your boat account. Use it when other people control the agent. */
  readonly noEnv?: boolean;
  /** Name of the boat environment. Default: your default environment. */
  readonly environment?: string;
  /** Name of a saved snapshot. Each sandbox, and the build of the Eve template, starts from it. */
  readonly from?: string;
  /** Prefix of the sandbox names. Default: `eve`. */
  readonly name?: string;
  /** Labels for each sandbox. */
  readonly labels?: Readonly<Record<string, string>>;
}

/** Options of `environment.open()`. They apply only when the call creates the sandbox. */
export interface BoatOpenOptions {
  /** Outbound network policy. Default: the policy of the boat environment (`open` unless you changed it). */
  readonly networkPolicy?: SandboxNetworkPolicy;
  /** Variables for this sandbox, on top of the environment-level `env`. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Members that a boat sandbox adds to the Eve sandbox. */
export interface BoatSandboxExtensions {
  /** The boat sandbox id, for example `bx_f7k2q9hd`. */
  readonly sandboxId: string;
  /** Changes the outbound network policy of the running sandbox. The promise resolves when the host enforces it. */
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
}

/** The saved snapshot that `eve build` made, or `null` when there is nothing to prepare. */
type Artifact = { readonly snapshot: string | null };
type State = { readonly sandboxId: string };
type Json = Record<string, any>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const isCode = (error: unknown, ...codes: string[]): error is BoatApiError => error instanceof BoatApiError && codes.includes(error.code);
/** The sandbox answered that the path does not exist. A missing sandbox has the code `not_found`. */
const isMissingPath = (error: unknown) => isCode(error, "sandbox_direct_failed") && /ENOENT|No such file/i.test(error.message);

/** Lifecycle trace on stderr, when BOAT_EVE_DEBUG is set. */
const debug = (line: string) => { if (process.env.BOAT_EVE_DEBUG) console.error(`[boat-eve] ${line}`); };

/**
 * Waits until the host of the sandbox enforces its network policy. `pending` with the reason
 * `host` means that the previous rules still apply: never report such a policy as set.
 */
async function enforced(client: BoatClient, sandboxId: string, network?: Json): Promise<void> {
  for (const deadline = Date.now() + 60_000; ; await sleep(1000)) {
    network ??= (await client.request("GET", `/sandboxes/${sandboxId}/network`)).network;
    if (!(network?.status === "pending" && network.pendingReason === "host")) return;
    if (Date.now() > deadline) throw new Error(`boat did not enforce the network policy on ${sandboxId} in 60 s.`);
    network = undefined;
  }
}

/** Opens the byte-level connection to one running sandbox. */
function connect(client: BoatClient, sandboxId: string, ttlSeconds: number | null): SandboxConnection<BoatSandboxExtensions> {
  const base = `/sandboxes/${sandboxId}`;

  // boat counts the auto-stop from the last PATCH, not from the last use. Move it while Eve uses the sandbox.
  let touched = 0;
  const touch = () => {
    if (ttlSeconds === null || Date.now() - touched < 60_000) return;
    touched = Date.now();
    void client.request("PATCH", base, { body: { ttlSeconds } }).catch(() => undefined);
  };

  /** Runs a short command for the adapter itself and returns stdout. */
  async function exec(command: string, signal?: AbortSignal): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const options = signal ? { body: { command, timeoutSeconds: 120 }, signal } : { body: { command, timeoutSeconds: 120 } };
    const result = await client.request("POST", `${base}/commands`, options);
    if (result.stdoutTruncated) throw new Error(`boat cut the output of an adapter command on ${sandboxId}.`);
    return { exitCode: result.exitCode ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  async function writeFile(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
    const withSignal = signal ? { signal } : {};
    try {
      if (content.byteLength <= FILE_API_BYTES) {
        await client.request("PUT", `${base}/files`, { body: { path, content: Buffer.from(content).toString("base64"), encoding: "base64" }, ...withSignal });
        return;
      }
      const upload = await client.request("POST", `${base}/files/upload-url`, { body: { path }, ...withSignal });
      const response = await client.fetch(upload.url, { method: upload.method, body: content as unknown as BodyInit, ...withSignal });
      if (!response.ok) throw new Error(`boat upload of ${path} failed: ${response.status} ${await response.text()}`);
    } catch (error) {
      if (!isCode(error, "invalid_path")) throw error;
      // Outside /home/user and /tmp: upload to /tmp, then copy as root.
      const staged = `/tmp/.eve-upload-${randomUUID()}`;
      await writeFile(staged, content, signal);
      const directory = path.slice(0, path.lastIndexOf("/")) || "/";
      const copied = await exec(`sudo mkdir -p -- ${quote(directory)} && sudo cp -- ${quote(staged)} ${quote(path)}; rc=$?; rm -f -- ${quote(staged)}; exit $rc`, signal);
      if (copied.exitCode !== 0) throw new Error(`boat could not write ${path}: ${copied.stderr.trim()}`);
    }
  }

  async function setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> {
    const { network } = await client.request("PUT", `${base}/network`, { body: toBoatNetworkPolicy(policy) });
    await enforced(client, sandboxId, network);
  }

  return {
    workspaceRoot: BOAT_WORKSPACE_ROOT,
    extensions: { sandboxId, setNetworkPolicy },

    async spawn({ command, env, workingDirectory, signal, stdin }): Promise<SandboxProcess> {
      if (stdin) throw new BoatUnsupportedError("spawn with stdin", "the boat API has no stream to the standard input of a running command.");
      signal?.throwIfAborted();
      touch();
      // boat runs the command in a Bash login shell. `detached` has no time limit; the stream below replaces polling.
      const started = await client.request("POST", `${base}/commands`, { body: { command, cwd: workingDirectory, env: { ...SANDBOX_AGENT_ENV, ...env }, detached: true } });
      const stream = `${base}/commands/${started.processId}/stream`;
      const kill = async () => { await client.request("DELETE", `${base}/commands/${started.processId}`); };
      signal?.addEventListener("abort", () => void kill().catch(() => undefined), { once: true });

      const encoder = new TextEncoder();
      let out!: ReadableStreamDefaultController<Uint8Array>;
      let err!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(controller) { out = controller; } });
      const stderr = new ReadableStream<Uint8Array>({ start(controller) { err = controller; } });

      const exit = (async (): Promise<{ exitCode: number }> => {
        let stdoutOffset = 0;
        let stderrOffset = 0;
        for (let failures = 0; ; ) {
          try {
            // The stream ends with `reconnect` after 10 minutes. Open it again at the offsets: no gap, no repeat.
            for await (const frame of client.ndjson(stream, { query: { stdoutOffset, stderrOffset } })) {
              failures = 0;
              touch();
              if (frame.type === "stdout") { out.enqueue(encoder.encode(frame.data)); stdoutOffset = frame.nextOffset; }
              else if (frame.type === "stderr") { err.enqueue(encoder.encode(frame.data)); stderrOffset = frame.nextOffset; }
              else if (frame.type === "reconnect") { stdoutOffset = frame.stdoutOffset; stderrOffset = frame.stderrOffset; }
              else if (frame.type === "exit" && frame.status !== "lost") return { exitCode: frame.exitCode ?? 1 };
              else if (frame.type === "exit" || frame.type === "error") {
                failures = Infinity;
                throw new Error(frame.type === "exit"
                  ? `boat lost command ${started.processId} on ${sandboxId}: the sandbox stopped or restarted.`
                  : `boat command stream failed on ${sandboxId}: ${frame.error} ${frame.message ?? ""}`);
              }
            }
          } catch (error) {
            if (++failures > 5) throw error;
            await sleep(1000 * failures);
          }
        }
      })();
      exit.then(() => { out.close(); err.close(); }, (error) => { out.error(error); err.error(error); });

      return { pid: started.pid, stdout, stderr, wait: () => exit, kill };
    },

    async readFile({ path, signal }) {
      const withSignal = signal ? { signal } : {};
      try {
        const file = await client.request("GET", `${base}/files`, { query: { path, encoding: "base64" }, ...withSignal });
        return Buffer.from(file.content, "base64");
      } catch (error) {
        if (isMissingPath(error)) return null;
        if (isCode(error, "file_too_large")) {
          const download = await client.request("POST", `${base}/files/download-url`, { body: { path }, ...withSignal });
          const response = await client.fetch(download.url, withSignal);
          if (!response.ok || !response.body) throw new Error(`boat download of ${path} failed: ${response.status}`);
          return response.body as ReadableStream<Uint8Array>;
        }
        if (!isCode(error, "invalid_path")) throw error;
        // Outside /home/user and /tmp: read as root. A command returns 8 MiB at most.
        const read = await exec(`sudo base64 -w0 -- ${quote(path)}`, signal);
        if (read.exitCode === 0) return Buffer.from(read.stdout, "base64");
        if (/No such file/.test(read.stderr)) return null;
        throw new Error(`boat could not read ${path}: ${read.stderr.trim()}`);
      }
    },

    async writeFiles({ files, signal }) {
      touch();
      const queue = [...files];
      const worker = async () => {
        for (let file = queue.shift(); file; file = queue.shift()) await writeFile(file.path, file.content, signal);
      };
      await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
    },

    async removePath({ path, force, recursive, signal }) {
      try {
        await client.request("DELETE", `${base}/files`, { query: { path, recursive: recursive ? true : undefined }, ...(signal ? { signal } : {}) });
      } catch (error) {
        if (isMissingPath(error) && force) return;
        if (!isCode(error, "invalid_path")) throw error;
        const removed = await exec(`sudo rm ${force ? "-f " : ""}${recursive ? "-r " : ""}-- ${quote(path)}`, signal);
        if (removed.exitCode !== 0) throw new Error(`boat could not remove ${path}: ${removed.stderr.trim()}`);
      }
    },

    async stop() {
      debug(`stop sandbox=${sandboxId}`);
      await stopIfRunning(client, sandboxId);
    },
    async close() {
      debug(`close sandbox=${sandboxId}`);
    },
  };
}

/** Stops a running sandbox. boat saves the disk first. Does nothing for a stopped or deleted sandbox. */
async function stopIfRunning(client: BoatClient, sandboxId: string, signal?: AbortSignal): Promise<void> {
  const withSignal = signal ? { signal } : {};
  try {
    let { sandbox } = await client.request("GET", `/sandboxes/${sandboxId}`, withSignal);
    if (!RUNNING.has(sandbox.state)) return;
    await client.request("POST", `/sandboxes/${sandboxId}/stop`, { body: {}, ...withSignal });
    // Return when the state shows the stop, so a reopen at once resumes the sandbox and does not use a machine that stops.
    for (const deadline = Date.now() + 60_000; RUNNING.has(sandbox.state) && Date.now() < deadline; await sleep(500)) {
      ({ sandbox } = await client.request("GET", `/sandboxes/${sandboxId}`, withSignal));
    }
  } catch (error) {
    if (!isCode(error, "not_found")) throw error;
  }
}

/** Deletes a sandbox and its snapshots. Succeeds when it is already gone. */
async function remove(client: BoatClient, sandboxId: string, signal?: AbortSignal): Promise<void> {
  try {
    await client.request("DELETE", `/sandboxes/${sandboxId}`, { headers: { "X-Ascii-Confirm-Delete": sandboxId }, ...(signal ? { signal } : {}) });
  } catch (error) {
    if (!isCode(error, "not_found")) throw error;
  }
}

/** Waits until the sandbox runs. Resumes a stopped sandbox. Throws `SandboxSessionGoneError` when it no longer exists. */
async function running(client: BoatClient, sandboxId: string, ttlSeconds: number | null): Promise<void> {
  let resumed = false;
  for (const deadline = Date.now() + 300_000; ; await sleep(1000)) {
    let sandbox: Json;
    try {
      ({ sandbox } = await client.request("GET", `/sandboxes/${sandboxId}`));
    } catch (error) {
      if (isCode(error, "not_found")) throw new SandboxSessionGoneError(`boat sandbox ${sandboxId} is gone.`);
      throw error;
    }
    if (sandbox.dataExpiredAt) throw new SandboxSessionGoneError(`boat deleted the data of the stopped sandbox ${sandboxId}.`);
    if (RUNNING.has(sandbox.state)) return;
    if (sandbox.state === "error") throw new Error(`boat sandbox ${sandboxId} is in the state error: ${sandbox.error ?? "no detail"}`);
    if (sandbox.state === "archived" && !resumed) {
      resumed = true;
      try {
        await client.request("POST", `/sandboxes/${sandboxId}/resume`, { body: ttlSeconds === null ? {} : { ttlSeconds } });
      } catch (error) {
        if (isCode(error, "snapshot_data_expired")) throw new SandboxSessionGoneError(`boat deleted the data of the stopped sandbox ${sandboxId}.`);
        throw error;
      }
    }
    if (Date.now() > deadline) throw new Error(`boat sandbox ${sandboxId} did not start in 300 s. Its state is ${sandbox.state}.`);
  }
}

/**
 * Eve sandbox provider for boat. Each Eve session gets one boat sandbox: a full Ubuntu VM.
 *
 * ```ts
 * export const environment = BoatSandbox.environment({ ttlSeconds: 3600 });
 * export default defineSandbox(() => environment.open({ networkPolicy: "deny-all" }));
 * ```
 */
export const BoatSandbox = defineSandboxProvider<BoatEnvironmentOptions, BoatOpenOptions | undefined, Artifact, State, BoatSandboxExtensions>({
  name: "boat",
  environment(options) {
    // Created at the first use, so `eve build` can load the file before BOAT_API_KEY is set.
    let cached: BoatClient | undefined;
    const client = () => (cached ??= new BoatClient(options));
    const ttlSeconds = options.ttlSeconds === undefined ? 3600 : options.ttlSeconds;
    const prefix = options.name ?? "eve";
    const createBody = (extra: Json) => ({
      ttlSeconds,
      type: options.type,
      noEnv: options.noEnv,
      environment: options.environment,
      ...extra,
      env: { ...SANDBOX_AGENT_ENV, ...options.env, ...extra.env },
    });

    /** The sandbox identity comes from the session id only, never from the options. */
    const sessionKey = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
    const sessionSandboxes = async (key: string, signal?: AbortSignal): Promise<Json[]> => {
      const list = await client().request("GET", "/sandboxes", { query: { label: `${SESSION_LABEL}=${key}` }, ...(signal ? { signal } : {}) });
      return (list.sandboxes as Json[]).filter((sandbox) => !sandbox.dataExpiredAt).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    };

    return {
      // boat stops a kept sandbox at `ttlSeconds` and deletes a stopped disk after 14 days.
      toolSessions: true,

      async prepare(ctx) {
        const from = options.from ?? null;
        if (ctx.isEmpty) return { snapshot: from };
        const name = `eve-${ctx.templateKey({ from, type: options.type, noEnv: options.noEnv, environment: options.environment, version: 1 }).slice(0, 40)}`;
        const saved = async (): Promise<string | undefined> => {
          try {
            return (await client().request("GET", `/saved-snapshots/${name}`)).snapshot.status;
          } catch (error) {
            if (error instanceof BoatApiError && error.status === 404) return undefined;
            throw error;
          }
        };
        if ((await saved()) === "ready") {
          ctx.log(`boat: saved snapshot ${name} exists.`);
          return { snapshot: name };
        }
        const { sandbox } = await client().request("POST", "/sandboxes", {
          body: createBody({ name: `${name}-build`, ttlSeconds: 3600, from: from ?? undefined, labels: { ...options.labels, "eve-prepare": name } }),
        });
        try {
          ctx.log(`boat: build the template in sandbox ${sandbox.id}.`);
          debug(`prepare snapshot=${name} sandbox=${sandbox.id}`);
          await running(client(), sandbox.id, null);
          await client().request("POST", `/sandboxes/${sandbox.id}/files/folder`, { body: { path: BOAT_WORKSPACE_ROOT } });
          await ctx.populate(connect(client(), sandbox.id, null));
          await client().request("POST", "/saved-snapshots", { body: { sandboxId: sandbox.id, name } });
          for (const deadline = Date.now() + 1_800_000; ; await sleep(3000)) {
            const status = await saved();
            if (status === "ready") break;
            if (status !== "saving") throw new Error(`boat could not save the snapshot ${name}: status ${status}.`);
            if (Date.now() > deadline) throw new Error(`boat did not save the snapshot ${name} in 30 minutes.`);
          }
          ctx.log(`boat: saved snapshot ${name}.`);
          return { snapshot: name };
        } finally {
          await remove(client(), sandbox.id);
        }
      },

      async start(ctx, open, artifact) {
        const key = sessionKey(ctx.session.id);
        const createSandbox = async (): Promise<string> => {
          const body = createBody({
            name: `${prefix}-${key.slice(0, 12)}`,
            from: artifact.snapshot ?? undefined,
            labels: { ...options.labels, [SESSION_LABEL]: key },
            env: open?.env,
            network: open?.networkPolicy === undefined ? undefined : toBoatNetworkPolicy(open.networkPolicy),
          });
          const create = async (idempotencyKey: string): Promise<string> =>
            (await client().request("POST", "/sandboxes", { body, headers: { "Idempotency-Key": idempotencyKey } })).sandbox.id;
          try {
            // Two calls for one session send the same key: boat creates one sandbox.
            return await create(`eve-${key}`);
          } catch (error) {
            if (isCode(error, "snapshot_not_found") && artifact.snapshot) {
              throw new SandboxTemplateNotProvisionedError({ providerName: "boat", templateKey: artifact.snapshot, reason: `The saved snapshot "${artifact.snapshot}" does not exist on boat.` });
            }
            if (!isCode(error, "idempotency_key_reused")) throw error;
            // Another call with other options holds the key. Use its sandbox, or create one if it is deleted.
            return (await sessionSandboxes(key))[0]?.id ?? (await create(`eve-${key}-${randomUUID()}`));
          }
        };
        const sandboxId: string = (await sessionSandboxes(key))[0]?.id ?? (await createSandbox());
        debug(`start session=${ctx.session.id} kind=${ctx.kind} sandbox=${sandboxId}`);
        await running(client(), sandboxId, ttlSeconds);
        if (open?.networkPolicy !== undefined) await enforced(client(), sandboxId);
        await client().request("POST", `/sandboxes/${sandboxId}/files/folder`, { body: { path: BOAT_WORKSPACE_ROOT } });
        return { connection: connect(client(), sandboxId, ttlSeconds), state: { sandboxId } };
      },

      async resume(_ctx, _artifact, state) {
        if (typeof state?.sandboxId !== "string") throw new SandboxSessionGoneError("The saved boat sandbox state has no sandbox id.");
        debug(`resume sandbox=${state.sandboxId}`);
        await running(client(), state.sandboxId, ttlSeconds);
        return connect(client(), state.sandboxId, ttlSeconds);
      },

      async onSessionIdle(ctx, state, { signal }) {
        const sandboxId = state?.sandboxId ?? (await sessionSandboxes(sessionKey(ctx.session.id), signal))[0]?.id;
        debug(`idle session=${ctx.session.id} sandbox=${sandboxId}`);
        if (sandboxId) await stopIfRunning(client(), sandboxId, signal);
      },

      async onSessionEnd(ctx, state, { signal }) {
        const ids = new Set<string>((await sessionSandboxes(sessionKey(ctx.session.id), signal)).map((sandbox) => sandbox.id));
        if (state?.sandboxId) ids.add(state.sandboxId);
        debug(`end session=${ctx.session.id} sandboxes=${[...ids].join(",")}`);
        await Promise.all([...ids].map((sandboxId) => remove(client(), sandboxId, signal)));
      },
    };
  },
});
