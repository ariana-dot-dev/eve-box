// End-to-end test of @boatdev/eve. It starts the Eve app in e2e/app with `eve dev`, and drives it
// over HTTP. Every sandbox is a real boat sandbox, opened by Eve through the provider.
//
//   npm run e2e                 all steps (about 20 minutes: one command runs for 630 s)
//   E2E_SKIP_LONG=1 npm run e2e without the 630 s command
//
// Needs BOAT_API_KEY with the action `network.write` (preset `admin`). BOAT_API_KEY_CI (preset
// `ci`) is optional: it proves the 403 for a key that cannot set a network policy.
// The script deletes every sandbox and saved snapshot that it made, by recorded id.
import { spawn } from "node:child_process";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BoatClient, BoatSandbox, boat, asciiBox, toBoatNetworkPolicy } from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "app");
const runId = `r${Date.now().toString(36)}`;
const idsFile = join(here, ".sandbox-ids.log");
const eveBin = join(dirname(createRequire(import.meta.url).resolve("eve/package.json")), "bin", "eve.js");
const api = new BoatClient();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const started = Date.now();
const log = (line) => console.log(`[${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s] ${line}`);

const results = [];
const sandboxIds = new Set();
const snapshots = new Set();
function record(claim, ok, evidence) {
  results.push({ claim, ok, evidence });
  log(`${ok ? "PASS" : "FAIL"} ${claim} :: ${evidence}`);
}
function recordSandbox(id, note) {
  if (!id || sandboxIds.has(id)) return;
  sandboxIds.add(id);
  appendFileSync(idsFile, `${new Date().toISOString()} ${runId} ${id} ${note}\n`);
}
/** Finds the sandboxes of this run by its label, so an id is recorded even when a step fails. */
async function sweep(note) {
  const { sandboxes } = await api.request("GET", "/sandboxes", { query: { label: `e2e-run=${runId}` } });
  for (const sandbox of sandboxes) recordSandbox(sandbox.id, note);
  return sandboxes;
}
const stateOf = async (id) => {
  try {
    return (await api.request("GET", `/sandboxes/${id}`)).sandbox.state;
  } catch (error) {
    if (error.code === "not_found") return "deleted";
    throw error;
  }
};
async function waitState(id, wanted, seconds) {
  let state;
  for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; await sleep(2000)) {
    state = await stateOf(id);
    if (wanted.includes(state)) return state;
  }
  return state;
}

/** POST with no client timeout: one tool call can run for 11 minutes. */
function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { text += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, text }));
    });
    request.on("error", reject);
    request.end(payload);
  });
}

let rpcId = 0;
/** Calls the `e2e` tool over the Eve MCP channel. `session` keeps one sandbox across calls. */
async function tool(port, step, session, extra = {}) {
  const keyed = session
    ? { _meta: { "dev.eve/tool-session": session, "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "boat-eve-e2e", version: "1" }, "io.modelcontextprotocol/clientCapabilities": { extensions: { "dev.eve/tool-sessions": {} } } } }
    : {};
  const response = await post(port, "/eve/v1/mcp", { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "e2e", arguments: { step, ...extra }, ...keyed } },
    { Accept: "application/json, text/event-stream", ...(session ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "e2e" } : { "MCP-Protocol-Version": "2025-11-25" }) });
  const messages = response.text.trim().startsWith("{")
    ? [JSON.parse(response.text)]
    : response.text.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)));
  const reply = messages.find((message) => message.result || message.error);
  const output = reply?.result?.structuredContent ?? (reply?.result?.content?.[0]?.text ? (() => { try { return JSON.parse(reply.result.content[0].text); } catch { return undefined; } })() : undefined);
  if (!output?.checks || reply.result.isError) {
    record(`step ${step} ran`, false, `HTTP ${response.status} ${response.text.replace(/\s+/g, " ").slice(0, 600)}`);
    await sweep(step);
    return undefined;
  }
  recordSandbox(output.sandboxId, step);
  for (const check of output.checks) record(check.claim, check.ok, `${output.sandboxId} ${check.evidence}`);
  return output;
}

async function startEve(port, variant) {
  const child = spawn(process.execPath, [eveBin, "dev", "--no-ui", "--host", "127.0.0.1", "--port", String(port)], {
    cwd: app,
    env: { ...process.env, E2E_RUN: runId, E2E_VARIANT: variant, BOAT_EVE_DEBUG: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const kill = () => (process.platform === "win32" ? spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]) : child.kill("SIGTERM"));
  // The provider traces every sandbox and saved snapshot that it makes: record each one.
  const collect = (chunk) => {
    output += chunk;
    for (const [, id] of output.matchAll(/\[boat-eve\] .*sandbox=(bx_[a-z0-9]+)/g)) recordSandbox(id, variant);
    for (const [, name] of output.matchAll(/\[boat-eve\] prepare snapshot=(\S+)/g)) snapshots.add(name);
    writeFileSync(join(here, `.eve-dev-${variant}.log`), output);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  for (const deadline = Date.now() + 120_000; ; await sleep(500)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      kill();
      throw new Error(`eve dev did not start:\n${output.slice(-3000)}`);
    }
    if (!output.includes("ready at")) continue; // a request before this line can hang
    try {
      if ((await fetch(`http://127.0.0.1:${port}/eve/v1/health`, { signal: AbortSignal.timeout(5000) })).ok) break;
    } catch { /* not up yet */ }
  }
  log(`eve dev (${variant}) is up on port ${port}`);
  return {
    output: () => output,
    stop: async () => {
      kill();
      await sleep(1500);
    },
  };
}

/** A real agent run: the scripted model calls the built-in `bash` tool, which runs on the sandbox. */
async function conversation(port) {
  const marker = `agent-${runId}`;
  const send = async (path, body) => {
    const response = await post(port, path, body);
    try { return { status: response.status, ...JSON.parse(response.text) }; } catch { return { status: response.status, text: response.text }; }
  };
  const settled = async (sessionId, text) => {
    for (const deadline = Date.now() + 240_000; Date.now() < deadline; await sleep(2000)) {
      const stream = await (await fetch(`http://127.0.0.1:${port}/eve/v1/session/${sessionId}/stream?follow=false`)).text();
      if (stream.includes(text)) return stream;
    }
    return "";
  };
  const created = await send("/eve/v1/session", { message: `run: echo ${marker}-1 | tee note.txt && cat seed.txt && hostname` });
  if (!created.sessionId) return record("Eve agent run starts", false, JSON.stringify(created).slice(0, 300));
  const first = await settled(created.sessionId, "TOOL_RESULT");
  record("a real Eve agent turn runs the built-in bash tool on a boat sandbox (scripted model, no model key)", first.includes(`${marker}-1`) && first.includes("seed-from-eve-template"), `session ${created.sessionId}; tool output has ${marker}-1 and the seed file: ${first.includes(`${marker}-1`) && first.includes("seed-from-eve-template")}`);
  const agentSandbox = await findNew("agent");
  if (agentSandbox) {
    const idle = await waitState(agentSandbox, ["archived", "archiving"], 90);
    record("idleTimeoutMs: 0 stops the sandbox when the session waits (onSessionIdle)", ["archived", "archiving"].includes(idle), `${agentSandbox} state ${idle}`);
    await send(`/eve/v1/session/${created.sessionId}`, { message: `run: cat note.txt && echo ${marker}-2` });
    const second = await settled(created.sessionId, `${marker}-2`);
    record("the next message resumes the stopped sandbox, with its files", second.includes(`${marker}-2`) && second.split(`${marker}-1`).length > 2, `${agentSandbox} second turn printed note.txt: ${second.split(`${marker}-1`).length > 2}`);
    const ended = await send(`/eve/v1/session/${created.sessionId}/end`, { reason: "e2e done" });
    const gone = await waitState(agentSandbox, ["deleted"], 120);
    record("session end deletes the sandbox (onSessionEnd)", gone === "deleted", `${agentSandbox} end HTTP ${ended.status}; GET sandbox -> ${gone}`);
  } else {
    record("the agent sandbox is found by label", false, "none");
  }
}
const known = new Set();
async function findNew(note) {
  const sandboxes = await sweep(note);
  const fresh = sandboxes.filter((entry) => !known.has(entry.id));
  for (const entry of sandboxes) known.add(entry.id);
  return fresh[0]?.id;
}

async function offline() {
  record("exports: BoatSandbox, boat(), deprecated asciiBox()", typeof BoatSandbox.environment === "function" && typeof boat === "function" && asciiBox === boat, "ok");
  const map = (policy) => { try { return JSON.stringify(toBoatNetworkPolicy(policy)); } catch (error) { return error.name; } };
  const mapped = [map("allow-all"), map("deny-all"), map({ allow: ["a.com"], subnets: { allow: ["1.2.3.0/24"] } }), map({ allow: ["*"] }), map({}), map({ subnets: { deny: ["1.2.3.4/32"] } }), map({ allow: { "a.com": [{ transform: [] }] } }), map({ allow: { "a.com": [] } })];
  record("network policy mapping", mapped.join(" ") === '{"mode":"open"} {"mode":"deny"} {"mode":"allow","allow":["a.com","1.2.3.0/24"]} {"mode":"open"} {"mode":"deny"} BoatUnsupportedError BoatUnsupportedError {"mode":"allow","allow":["a.com"]}', mapped.join(" "));

  // Retry rules, against a scripted fetch (no network).
  const scripted = (responses, calls = []) => ({ calls, fetch: async (url, init) => { calls.push({ at: Date.now(), key: init.headers["Idempotency-Key"] }); const next = responses.shift(); if (next instanceof Error) throw next; return new Response(JSON.stringify(next.body ?? {}), { status: next.status, headers: next.headers ?? {} }); } });
  const a = scripted([{ status: 429, headers: { "Retry-After": "1" }, body: { code: "rate_limited" } }, { status: 503, body: { code: "no_ready_machine", retryAfterSeconds: 1 } }, { status: 200, body: { ok: 1 } }]);
  await new BoatClient({ apiKey: "k", fetch: a.fetch }).request("POST", "/sandboxes", { body: {}, headers: { "Idempotency-Key": "same" } });
  const gaps = a.calls.slice(1).map((call, index) => call.at - a.calls[index].at);
  record("429 and 503 are retried after Retry-After / retryAfterSeconds, with the same Idempotency-Key", a.calls.length === 3 && gaps.every((gap) => gap >= 950 && gap < 2500) && a.calls.every((call) => call.key === "same"), `3 calls, waits ${gaps.join(" and ")} ms`);
  const b = scripted([{ status: 502, body: {} }, { status: 200 }]);
  const notRepeated = await new BoatClient({ apiKey: "k", fetch: b.fetch }).request("POST", "/sandboxes/x/commands", { body: {} }).then(() => "sent twice", (error) => error.code);
  const c = scripted([{ status: 429, body: { code: "limit_reached" } }, { status: 200 }]);
  const limit = await new BoatClient({ apiKey: "k", fetch: c.fetch }).request("POST", "/sandboxes", { body: {}, headers: { "Idempotency-Key": "k" } }).then(() => "retried", (error) => error.code);
  record("a command is never sent twice after a 502; limit_reached is not retried", notRepeated === "http_502" && b.calls.length === 1 && limit === "limit_reached" && c.calls.length === 1, `${notRepeated}, ${limit}`);
}

async function cleanup() {
  await sweep("cleanup").catch(() => undefined);
  for (const id of sandboxIds) {
    await api.request("DELETE", `/sandboxes/${id}`, { headers: { "X-Ascii-Confirm-Delete": id } }).catch((error) => { if (error.code !== "not_found") log(`delete ${id}: ${error.message}`); });
  }
  if (!process.env.E2E_KEEP_SNAPSHOT) {
    for (const name of snapshots) await api.request("DELETE", `/saved-snapshots/${name}`).catch((error) => { if (error.status !== 404) log(`delete snapshot ${name}: ${error.message}`); });
  }
  const states = [];
  for (const id of sandboxIds) states.push(`${id}=${await waitState(id, ["deleted"], 120)}`);
  const left = (await api.request("GET", "/sandboxes", { query: { label: `e2e-run=${runId}` } })).sandboxes.map((sandbox) => sandbox.id);
  const snapshotsLeft = [];
  if (!process.env.E2E_KEEP_SNAPSHOT) for (const name of snapshots) if (await api.request("GET", `/saved-snapshots/${name}`).then(() => true, () => false)) snapshotsLeft.push(name);
  record("zero sandboxes and zero saved snapshots are left", left.length === 0 && states.every((state) => state.endsWith("=deleted")) && snapshotsLeft.length === 0, `${states.join(" ")}; label list: ${left.length}; saved snapshots made ${[...snapshots].join(",") || "none"}, left ${snapshotsLeft.length}`);
}

let eve;
try {
  log(`run ${runId}`);
  rmSync(join(app, ".eve"), { recursive: true, force: true });
  await offline();

  if (process.env.BOAT_API_KEY_CI) {
    const refused = await new BoatClient({ apiKey: process.env.BOAT_API_KEY_CI }).request("POST", "/sandboxes", { body: { ttlSeconds: 300, labels: { "e2e-run": runId }, network: { mode: "deny" } } })
      .then((body) => { recordSandbox(body.sandbox?.id, "ci-key"); return "created"; }, (error) => `${error.status} ${error.code}`);
    record("a key without network.write cannot set a network policy: boat refuses the create", refused === "403 api_key_action_forbidden", refused);
  }

  // Variant main: one kept sandbox for the operations, one for the long command, one agent session.
  eve = await startEve(4317, "main");
  const first = await tool(4317, "run", "main");
  await findNew("main");
  const long = process.env.E2E_SKIP_LONG ? undefined : tool(4317, "long", "long", { seconds: 630 });
  await tool(4317, "files", "main");
  await tool(4317, "spawn", "main");
  await tool(4317, "network", "main");
  await tool(4317, "mark", "main");
  await tool(4317, "stop", "main");
  if (first) {
    const state = await waitState(first.sandboxId, ["archived"], 120);
    record("stop() stops the sandbox", state === "archived", `${first.sandboxId} state ${state}`);
  }
  const resumed = await tool(4317, "after-stop", "main");
  record("the session keeps one sandbox across calls, stop and resume", Boolean(first && resumed && first.sandboxId === resumed.sandboxId), `${first?.sandboxId} -> ${resumed?.sandboxId}`);
  await findNew("long");
  await conversation(4317);
  await long;
  await tool(4317, "delete", "main");
  // Eve never ends a keyed tool session: the sandbox stays, and boat stops it at ttlSeconds. The cleanup deletes it by id.
  if (first) record("the sandbox of a keyed tool session stays after its calls", (await stateOf(first.sandboxId)) !== "deleted", `${first.sandboxId} GET -> ${await stateOf(first.sandboxId)}`);
  if (!process.env.E2E_SKIP_LONG) await tool(4317, "delete", "long");
  await eve.stop();

  // Variant locked: noEnv, deny-all from the start. A call with no session key ends its session at once.
  eve = await startEve(4318, "locked");
  const locked = await tool(4318, "locked");
  if (locked) {
    const { sandbox } = await api.request("GET", `/sandboxes/${locked.sandboxId}`).catch(() => ({}));
    const gone = await waitState(locked.sandboxId, ["deleted"], 30);
    // Eve 1.9.0 fails to end the session of such a call, with its own error, before it calls the provider.
    const eveBug = /failed to release a call's sandbox[\s\S]*Context key "eve\.session" is not set/.test(eve.output());
    if (gone !== "deleted" && eveBug) record("Eve limitation: Eve 1.9.0 fails to end the session of a tool call with no session key, so the sandbox stays until ttlSeconds", true, `${locked.sandboxId} GET -> ${gone}; Eve logs: Context key "eve.session" is not set`);
    else record("a tool call with no session key deletes its sandbox when the call ends (onSessionEnd)", gone === "deleted", `${locked.sandboxId} GET -> ${gone}${sandbox ? ` (was ${sandbox.state})` : ""}`);
  }
  await eve.stop();
  eve = undefined;
} catch (error) {
  record("the run completed", false, String(error?.stack ?? error).slice(0, 1500));
} finally {
  if (eve) { log(eve.output().slice(-2000)); await eve.stop(); }
  await cleanup().catch((error) => record("cleanup", false, String(error)));
  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, sandboxes ${[...sandboxIds].join(" ")}`);
  for (const result of failed) console.log(`FAILED ${result.claim} :: ${result.evidence}`);
  process.exit(failed.length ? 1 : 0);
}
