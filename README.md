# @boatdev/eve

Eve sandbox provider for [boat](https://boat.dev). Each Eve session runs on its own boat sandbox: a full Ubuntu VM.

Needs Eve 1.1 or later and Node 24 or later. For Eve 0.x, use the old package `@asciidev/eve-box`.

## Install

```bash
npm install @boatdev/eve
```

Set the boat API key where the Eve server runs:

```bash
BOAT_API_KEY=boat_your_key
```

## Use

```ts
// agent/sandbox.ts
import { defineSandbox } from "eve/sandbox";
import { BoatSandbox } from "@boatdev/eve";

export const environment = BoatSandbox.environment({ ttlSeconds: 3600 });

export default defineSandbox(() => environment.open());
```

`boat(options)` is a short form of `BoatSandbox.environment(options)`.

## Environment options

| Option | Default | Effect |
|---|---|---|
| `apiKey` | `BOAT_API_KEY` | The boat API key. |
| `ttlSeconds` | `3600` | boat stops the sandbox after this time without use. `null` turns the auto-stop off. |
| `type` | `default` | Machine size: `small`, `default`, `large`, `xlarge`. |
| `env` | none | Variables for each sandbox. |
| `noEnv` | `false` | `true` gives the sandbox none of the secrets of your boat account. |
| `environment` | your default | Name of the boat environment. |
| `from` | none | Name of a saved snapshot. Each sandbox starts from it. |
| `name`, `labels` | `eve` | Name prefix and labels of the sandboxes. |
| `prepare`, `idleTimeoutMs` | Eve defaults | Standard Eve options. |

`environment.open()` takes `networkPolicy` and `env`. They apply when the call creates the sandbox.

## What each Eve operation does on boat

| Eve | boat |
|---|---|
| New session | Creates one sandbox. The label `eve-session` and an idempotency key make it one per session. |
| Session continues | Uses the same sandbox. Resumes it if it is stopped. |
| `sandbox.stop()`, idle timeout | Stops the sandbox. boat saves the disk. |
| `sandbox.delete()`, session end | Deletes the sandbox. |
| `run()`, `spawn()` | A Bash login shell as `user`. Output streams while the command runs. No time limit. |
| `kill()`, abort signal | Stops the command. |
| File read, write, remove | Any path, any bytes. The workspace root is `/home/user/workspace`. |
| Workspace seeds, skills, `prepare` | Built once into a saved snapshot named `eve-<template key>`. Each new sandbox starts from it. |
| `networkPolicy`, `setNetworkPolicy()` | Enforced by the host of the sandbox. See below. |

## Network policy

```ts
export default defineSandbox(() => environment.open({ networkPolicy: { allow: ["api.github.com", "*.npmjs.org"] } }));

// In a tool:
const sandbox = await ctx.getSandbox(environment);
await sandbox.setNetworkPolicy("deny-all");
```

| Eve policy | boat |
|---|---|
| `"allow-all"` | `open` |
| `"deny-all"` | `deny` |
| `{ allow: [domains] }`, `subnets.allow` | `allow` with the domains and the CIDRs |
| `subnets.deny` | Throws `BoatUnsupportedError`. boat has no deny list. |
| Rules with `transform`, `forwardURL`, `match` | Throws `BoatUnsupportedError`. boat does not change requests. |

The API key needs the action `network.write` to set a policy. The key preset `admin` has it. The preset `ci` does not: boat answers 403.

## Limits

- `spawn({ stdin: true })` throws. boat has no stream to the standard input of a running command.
- Command output is text. Bytes that are not UTF-8 arrive as U+FFFD. Write binary output to a file and read the file.
- A domain in an allow-list opens TCP ports 443 and 80. An IP or a CIDR opens all ports.
- Eve never ends a keyed MCP tool session, and refuses `sandbox.delete()` in it. boat stops that sandbox at `ttlSeconds` and keeps its disk for the next call.
- Eve 1.9.0 fails to end the session of an MCP tool call that has no session key (`Context key "eve.session" is not set`). Its sandbox runs until `ttlSeconds`, then stops. Delete such sandboxes with the label `eve-session`.
- Under a closed policy, plain HTTP to a bare IP address (`http://1.2.3.4`) gets an HTTP 200 answer with the boat page. No traffic reaches the address. Do not use the HTTP status of such a request to test a policy.

## Test

```bash
cp .env.example .env   # set BOAT_API_KEY
npm install
npm run e2e
```

The test starts a real Eve app (`e2e/app`) and runs every operation on real boat sandboxes. It deletes each sandbox that it made.
