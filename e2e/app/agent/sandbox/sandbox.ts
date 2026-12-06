import { defineSandbox } from "eve/sandbox";
import { BoatSandbox } from "../../../../dist/index.js";

// E2E_VARIANT=locked: no account secrets, and no network from the first command.
const locked = process.env.E2E_VARIANT === "locked";

export const environment = BoatSandbox.environment({
  ttlSeconds: 2400,
  name: "eve-e2e",
  labels: { "e2e-run": process.env.E2E_RUN ?? "manual" },
  ...(locked ? { noEnv: true } : {}),
  // Runs once, in the sandbox that becomes the saved snapshot.
  prepare: async (sandbox) => {
    const result = await sandbox.run({ command: "echo prepared-by-eve > prepared.txt" });
    if (result.exitCode !== 0) throw new Error(result.stderr);
  },
  // Stop the sandbox as soon as the session waits for the user.
  idleTimeoutMs: 0,
});

export default defineSandbox(() =>
  environment.open(locked ? { networkPolicy: "deny-all", env: { E2E_OPEN_ENV: "from-open" } } : undefined),
);
