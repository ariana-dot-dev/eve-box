import { BoatSandbox, type BoatEnvironmentOptions } from "./provider.js";

export {
  BoatSandbox,
  BOAT_WORKSPACE_ROOT,
  type BoatEnvironmentOptions,
  type BoatOpenOptions,
  type BoatSandboxExtensions,
} from "./provider.js";
export { BoatApiError, BoatClient, DEFAULT_BASE_URL, type BoatClientOptions } from "./client.js";
export { BoatUnsupportedError, toBoatNetworkPolicy, type BoatNetworkPolicy } from "./network.js";

/** Short form of `BoatSandbox.environment(options)`. */
export const boat = (options: BoatEnvironmentOptions = {}) => BoatSandbox.environment(options);

/** @deprecated Use `boat()` or `BoatSandbox.environment()`. Eve 1.x has no sandbox backends: the result is a sandbox environment. */
export const asciiBox = boat;
