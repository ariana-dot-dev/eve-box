import { defineAgent } from "eve";

/**
 * A scripted model, so the agent run needs no model key. The loop, the `bash` tool and the
 * sandbox are real. A user message `run: <command>` makes the model call `bash`; the tool
 * result makes it answer with that result.
 */
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function reply(prompt: any[]): any[] {
  const last = prompt.at(-1);
  if (last?.role === "tool") {
    const text = `TOOL_RESULT ${JSON.stringify(last.content.map((part: any) => part.output ?? part))}`;
    return [
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: text },
      { type: "text-end", id: "t1" },
      { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
    ];
  }
  const userText = last?.role === "user" ? last.content.map((part: any) => part.text ?? "").join("") : "";
  const command = /run: ([\s\S]+)/.exec(userText)?.[1];
  if (command) {
    return [
      { type: "tool-call", toolCallId: `call-${prompt.length}`, toolName: "bash", input: JSON.stringify({ command }) },
      { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool_calls" } },
    ];
  }
  return [
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Send `run: <command>`." },
    { type: "text-end", id: "t1" },
    { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
  ];
}

const scripted = {
  specificationVersion: "v4",
  provider: "e2e",
  modelId: "scripted",
  supportedUrls: {},
  async doGenerate(): Promise<never> {
    throw new Error("The scripted model only streams.");
  },
  async doStream({ prompt }: { prompt: any[] }) {
    const parts = [{ type: "stream-start", warnings: [] }, ...reply(prompt)];
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    };
  },
};

export default defineAgent({
  model: scripted as any,
  modelContextWindowTokens: 64_000,
});
