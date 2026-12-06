import { localDev } from "eve/channels/auth";
import { mcpChannel } from "eve/channels/mcp";

// The driver calls the `e2e` tool here. No model takes part in these calls.
export default mcpChannel({ auth: localDev(), tools: true, agent: false });
