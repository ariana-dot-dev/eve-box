import { createHash } from "node:crypto";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { environment } from "../sandbox/sandbox";

type Check = { claim: string; ok: boolean; evidence: string };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const short = (value: unknown) => String(value).replace(/\s+/g, " ").trim().slice(0, 400);

async function drain(stream: ReadableStream<Uint8Array>, onChunk?: (text: string) => void): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    const piece = decoder.decode(chunk, { stream: true });
    text += piece;
    onChunk?.(piece);
  }
  return text;
}

async function fails(action: () => PromiseLike<unknown>): Promise<string | null> {
  try {
    await action();
    return null;
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
}

export default defineTool({
  description: "Runs one end-to-end step of @boatdev/eve on the session sandbox.",
  inputSchema: z.object({ step: z.string(), seconds: z.number().optional() }),
  async execute({ step, seconds }, ctx) {
    const sandbox = await ctx.getSandbox(environment);
    const checks: Check[] = [];
    const check = (claim: string, ok: boolean, evidence: unknown) => checks.push({ claim, ok, evidence: short(evidence) });
    const curl = async (url: string) =>
      (await sandbox.run({ command: `curl -sS -o /dev/null -m 8 -w '%{http_code}' ${url} 2>&1; echo " rc=$?"` })).stdout.trim();
    const shell = async (command: string) => (await sandbox.run({ command: `${command} 2>&1; echo " rc=$?"` })).stdout.replace(/\s+/g, " ").trim();
    /** HTTPS to a name, HTTPS to an address, DNS, and raw TCP on a port that is not 80, 443 or 53. */
    /** `name` must be a name that the sandbox did not resolve before: the resolver of the sandbox keeps answers. */
    const probes = async (name = "example.com") => [
      `https-name ${await curl("https://example.com")}`,
      `https-ip ${await curl("https://1.1.1.1")}`,
      `dns ${name} ${await shell(`getent hosts ${name} >/dev/null`)}`,
      `tcp-853 ${await shell("timeout 6 bash -c '</dev/tcp/1.1.1.1/853'")}`,
    ];
    const noneOpen = (lines: string[]) => lines.every((line) => !/ rc=0$/.test(line));
    /**
     * boat platform limitation: under a closed policy, the outbound proxy of the node answers plain
     * HTTP to a bare address with the boat page. It is not egress: the target's content never arrives.
     * This check fails when the platform refuses the request: then assert a refusal here.
     */
    const plainHttpToAddress = async () => {
      const line = await shell(`B=$(curl -sS -m 8 -i http://1.1.1.1 2>&1); echo "boat=$(echo "$B" | grep -ic boat) target=$(echo "$B" | grep -icE '^location:.*(1\\.1\\.1\\.1|one\\.one)') $(echo "$B" | head -1)"`);
      return { ok: !/boat=0 /.test(line) && /target=0 /.test(line), line };
    };

    if (step === "run") {
      const root = sandbox.resolvePath(".");
      check("resolvePath('.') is the workspace root", root === "/home/user/workspace", root);
      check("resolvePath('a/b.txt') is under the root", sandbox.resolvePath("a/b.txt") === `${root}/a/b.txt`, sandbox.resolvePath("a/b.txt"));
      const pwd = await sandbox.run({ command: "pwd; echo $AI_AGENT; shopt -q login_shell && echo login; whoami" });
      check("run() starts in the workspace root, as a login shell, with AI_AGENT=eve", pwd.exitCode === 0 && pwd.stdout === `${root}\neve\nlogin\nuser\n`, pwd.stdout);
      const env = await sandbox.run({ command: 'echo "$E2E_ONE|$E2E_TWO"', env: { E2E_ONE: "one two", E2E_TWO: "it's $HOME" } });
      check("run() passes env for one call, verbatim", env.stdout === "one two|it's $HOME\n", env.stdout);
      const gone = await sandbox.run({ command: 'echo "[$E2E_ONE]"' });
      check("env of one call does not reach the next call", gone.stdout === "[]\n", gone.stdout);
      const cwd = await sandbox.run({ command: "pwd", workingDirectory: "/tmp" });
      check("run() honours workingDirectory", cwd.stdout === "/tmp\n", cwd.stdout);
      const bad = await sandbox.run({ command: "echo out; echo err >&2; exit 7" });
      check("run() returns exit code, stdout and stderr apart", bad.exitCode === 7 && bad.stdout === "out\n" && bad.stderr === "err\n", JSON.stringify(bad));
      const seed = await sandbox.readTextFile({ path: "seed.txt" });
      const prepared = await sandbox.readTextFile({ path: "prepared.txt" });
      check("a new sandbox starts from the template: workspace seed and prepare() output are present", seed === "seed-from-eve-template\n" && prepared === "prepared-by-eve\n", `${seed}|${prepared}`);
      const names = await sandbox.run({ command: "env | cut -d= -f1 | sort | sha256sum | cut -c1-12; env | wc -l; echo ${E2E_OPEN_ENV:-unset}" });
      check("environment variable names: hash, count, E2E_OPEN_ENV", names.exitCode === 0, names.stdout);
    }

    if (step === "files") {
      await sandbox.writeTextFile({ path: "deep/er/hello.txt", content: "héllo\nline2\nline3\n" });
      check("writeTextFile creates parent folders; readTextFile returns the text", (await sandbox.readTextFile({ path: "deep/er/hello.txt" })) === "héllo\nline2\nline3\n", "deep/er/hello.txt");
      const lines = await sandbox.readTextFile({ path: "deep/er/hello.txt", startLine: 2, endLine: 2 });
      check("readTextFile reads a line range", lines?.trim() === "line2", JSON.stringify(lines));
      const all = Uint8Array.from({ length: 256 * 8 }, (_, index) => index % 256);
      await sandbox.writeBinaryFile({ path: "bin/all-bytes.bin", content: all });
      const back = await sandbox.readBinaryFile({ path: "bin/all-bytes.bin" });
      const onDisk = await sandbox.run({ command: "sha256sum bin/all-bytes.bin | cut -c1-16" });
      check("binary file with every byte value survives write and read", back !== null && sha(back) === sha(all) && onDisk.stdout.trim() === sha(all), `sent ${sha(all)} disk ${onDisk.stdout.trim()} read ${back && sha(back)}`);
      const big = new Uint8Array(6 * 1024 * 1024);
      for (let index = 0; index < big.length; index += 4096) big[index] = (index / 4096) % 251;
      await sandbox.writeBinaryFile({ path: "bin/big.bin", content: big });
      const bigBack = await sandbox.readBinaryFile({ path: "bin/big.bin" });
      check("6 MiB binary file (over the 5 MiB file API limit) survives write and read", bigBack !== null && bigBack.length === big.length && sha(bigBack) === sha(big), `sent ${sha(big)} read ${bigBack && sha(bigBack)} bytes ${bigBack?.length}`);
      const streamed = await sandbox.readFile({ path: "bin/all-bytes.bin" });
      check("readFile returns a byte stream", streamed !== null && sha(new Uint8Array(await new Response(streamed).arrayBuffer())) === sha(all), "stream sha matches");
      await sandbox.writeFile({ path: "bin/from-stream.bin", content: new Response(all).body! });
      check("writeFile takes a byte stream", sha((await sandbox.readBinaryFile({ path: "bin/from-stream.bin" }))!) === sha(all), "sha matches");
      check("read of a missing file returns null", (await sandbox.readTextFile({ path: "nope/missing.txt" })) === null && (await sandbox.readBinaryFile({ path: "missing.bin" })) === null, "null");
      const batch = Array.from({ length: 20 }, (_, index) => ({ path: sandbox.resolvePath(`batch/f${index}.txt`), content: new TextEncoder().encode(`file ${index}`) }));
      await sandbox.writeFiles({ files: batch });
      const count = await sandbox.run({ command: "cat batch/f*.txt | wc -c; ls batch | wc -l" });
      check("writeFiles writes 20 files in one call", count.stdout === "130\n20\n", count.stdout);
      await sandbox.removePath({ path: "deep/er/hello.txt" });
      check("removePath removes a file", (await sandbox.readTextFile({ path: "deep/er/hello.txt" })) === null, "null after remove");
      const notRecursive = await fails(() => sandbox.removePath({ path: "batch" }));
      check("removePath of a folder without recursive throws", notRecursive !== null, notRecursive);
      await sandbox.removePath({ path: "batch", recursive: true });
      const left = await sandbox.run({ command: "test -e batch; echo $?" });
      check("removePath recursive removes a folder", left.stdout === "1\n", left.stdout);
      const missing = await fails(() => sandbox.removePath({ path: "never-there.txt" }));
      const forced = await fails(() => sandbox.removePath({ path: "never-there.txt", force: true }));
      check("removePath of a missing path throws; with force it does not", missing !== null && forced === null, `no force: ${missing} | force: ${forced}`);
      await sandbox.writeTextFile({ path: "/opt/e2e/outside.txt", content: "outside" });
      const outside = await sandbox.readTextFile({ path: "/opt/e2e/outside.txt" });
      const owner = await sandbox.run({ command: "cat /opt/e2e/outside.txt" });
      await sandbox.removePath({ path: "/opt/e2e", recursive: true });
      const outsideGone = await sandbox.readTextFile({ path: "/opt/e2e/outside.txt" });
      check("write, read and remove work outside /home/user and /tmp", outside === "outside" && owner.stdout === "outside" && outsideGone === null, `${outside}|${owner.stdout}|${outsideGone}`);
      await sandbox.writeTextFile({ path: "/tmp/e2e-tmp.txt", content: "tmp" });
      check("absolute path under /tmp", (await sandbox.readTextFile({ path: "/tmp/e2e-tmp.txt" })) === "tmp", "tmp");
    }

    if (step === "spawn") {
      const started = Date.now();
      const arrivals: number[] = [];
      const child = await sandbox.spawn({ command: "for i in 1 2 3 4; do echo tick $i; sleep 3; done; echo to-stderr >&2; exit 3" });
      const [out, err, exit] = await Promise.all([
        drain(child.stdout, () => arrivals.push(Date.now() - started)),
        drain(child.stderr),
        child.wait(),
      ]);
      const total = Date.now() - started;
      check("spawn streams stdout while the command runs", arrivals.length >= 2 && arrivals[0]! < total - 5000, `chunk arrival ms ${arrivals.join(",")}; exit at ${total}`);
      check("spawn output is complete, stderr is apart, wait() gives the exit code", out === "tick 1\ntick 2\ntick 3\ntick 4\n" && err === "to-stderr\n" && exit.exitCode === 3, JSON.stringify({ out, err, exit }));

      const sleeper = await sandbox.spawn({ command: "echo started; sleep 300" });
      const killStart = Date.now();
      await sleep(3000);
      await sleeper.kill();
      const killed = await sleeper.wait();
      await sleeper.kill();
      const alive = await sandbox.run({ command: "ps -eo args | grep -c '^sleep 300$'" });
      check("kill() stops the command; wait() returns; a second kill() is harmless", killed.exitCode !== 0 && Date.now() - killStart < 30_000 && alive.stdout.trim() === "0", `exit ${killed.exitCode} after ${Date.now() - killStart} ms; sleep processes left ${alive.stdout.trim()}`);

      const controller = new AbortController();
      const aborted = await sandbox.spawn({ command: "sleep 301", signal: controller.signal });
      await sleep(2000);
      controller.abort();
      const abortExit = await Promise.race([Promise.resolve(aborted.wait()).then((value) => `exit ${value.exitCode}`, (error) => `rejected ${error}`), sleep(30_000).then(() => "timeout")]);
      const aliveAfterAbort = await sandbox.run({ command: "ps -eo args | grep -c '^sleep 301$'" });
      check("an abort signal kills the command", abortExit !== "timeout" && aliveAfterAbort.stdout.trim() === "0", `${abortExit}; sleep processes left ${aliveAfterAbort.stdout.trim()}`);

      const stdin = await fails(() => sandbox.spawn({ command: "cat", stdin: true }));
      check("spawn with stdin throws: boat has no stdin stream", stdin !== null && /stdin/.test(stdin), stdin);
      const large = await sandbox.run({ command: "seq 1 300000" });
      check("run() returns 2 MB of output complete and in order", large.stdout.length === 1988895 && large.stdout.endsWith("\n299999\n300000\n"), `bytes ${large.stdout.length}`);
    }

    if (step === "network") {
      const before = await probes();
      check("before: network is open (HTTPS to a name and to an address, DNS, raw TCP)", before.every((line) => / rc=0$/.test(line)), before.join(" | "));
      await sandbox.setNetworkPolicy("deny-all");
      const denied = await probes("www.iana.org");
      check("deny-all blocks HTTPS to a name and to an address, DNS and raw TCP", noneOpen(denied), denied.join(" | "));
      const plain = await plainHttpToAddress();
      check("deny-all: plain HTTP to a bare address returns the boat page, never the target's content (platform limitation)", plain.ok, plain.line);
      await sandbox.setNetworkPolicy({ allow: ["example.com"] });
      const allowed = await curl("https://example.com");
      const other = await curl("https://www.wikipedia.org");
      check("allow-list lets example.com through and blocks wikipedia.org", /^200 rc=0$/.test(allowed) && !/ rc=0$/.test(other), `example.com: ${allowed} | wikipedia.org: ${other}`);
      await sandbox.setNetworkPolicy({ allow: ["*.wikipedia.org"], subnets: { allow: ["1.1.1.1/32"] } });
      const wildcard = await curl("https://www.wikipedia.org");
      const subnet = await curl("https://1.1.1.1");
      const blocked = await curl("https://example.com");
      check("wildcard domain and subnets.allow let their targets through and block the rest", / rc=0$/.test(wildcard) && / rc=0$/.test(subnet) && !/ rc=0$/.test(blocked), `www.wikipedia.org: ${wildcard} | 1.1.1.1: ${subnet} | example.com: ${blocked}`);
      const deny = await fails(() => sandbox.setNetworkPolicy({ allow: ["example.com"], subnets: { deny: ["10.0.0.0/8"] } }));
      const transform = await fails(() => sandbox.setNetworkPolicy({ allow: { "example.com": [{ transform: [{ headers: { authorization: "x" } }] }] } } as never));
      const still = await curl("https://example.com");
      check("subnets.deny and header rules throw, and the previous policy stays", /BoatUnsupportedError/.test(deny ?? "") && /BoatUnsupportedError/.test(transform ?? "") && !/ rc=0$/.test(still), `${deny} | ${transform} | example.com still: ${still}`);
      await sandbox.setNetworkPolicy("allow-all");
      const open = [await curl("https://example.com"), await curl("https://www.wikipedia.org")];
      check("allow-all opens the network again", open.every((line) => / rc=0$/.test(line)), open.join(" | "));
    }

    if (step === "locked") {
      const first = await probes();
      check("networkPolicy deny-all at open(): HTTPS to a name and to an address, DNS and raw TCP are blocked from the first command", noneOpen(first), first.join(" | "));
      const plain = await plainHttpToAddress();
      check("deny-all at open(): plain HTTP to a bare address returns the boat page, never the target's content (platform limitation)", plain.ok, plain.line);
      const env = await sandbox.run({ command: "echo ${E2E_OPEN_ENV:-unset}; echo $AI_AGENT" });
      check("open({ env }) reaches the commands of a noEnv sandbox", env.stdout === "from-open\neve\n", env.stdout);
    }

    if (step === "mark") {
      await sandbox.writeTextFile({ path: "mark.txt", content: "kept-across-stop" });
      const boot = await sandbox.run({ command: "cat /proc/sys/kernel/random/boot_id" });
      check("mark written", true, `boot ${boot.stdout.trim()}`);
    }
    if (step === "stop") {
      await sandbox.stop();
      check("stop() returned", true, "stopped");
    }
    if (step === "after-stop") {
      const mark = await sandbox.readTextFile({ path: "mark.txt" });
      const boot = await sandbox.run({ command: "cat /proc/sys/kernel/random/boot_id" });
      check("after stop, the next use resumes the same sandbox with its files", mark === "kept-across-stop", `mark ${mark}; boot ${boot.stdout.trim()}`);
    }

    if (step === "long") {
      const started = Date.now();
      const result = await sandbox.run({ command: `for i in $(seq 1 ${Math.ceil((seconds ?? 630) / 30)}); do echo beat $i; sleep 30; done; echo long-done` });
      const elapsed = Math.round((Date.now() - started) / 1000);
      check(`one command runs ${elapsed} s (over the 600 s limit of a boat command) and returns all its output`, result.exitCode === 0 && elapsed > (seconds ?? 630) - 5 && result.stdout.endsWith("long-done\n") && result.stdout.split("\n").length === Math.ceil((seconds ?? 630) / 30) + 2, `exit ${result.exitCode}; ${elapsed} s; last line ${result.stdout.trim().split("\n").at(-1)}`);
    }

    if (step === "delete") {
      const refused = await fails(() => sandbox.delete());
      check("delete() in a keyed tool session: Eve refuses it (only the owning session deletes)", /owning session/.test(refused ?? ""), refused);
    }

    return { sandboxId: sandbox.sandboxId, checks };
  },
});
