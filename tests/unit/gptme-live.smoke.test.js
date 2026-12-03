// Opt-in live smoke for the GPT.me executor (real upstream, no mocks).
//   GPTME_LIVE=1 [HTTPS_PROXY=http://host:port] npx vitest run unit/gptme-live.smoke.test.js
// Skipped by default: gpt.me allows 5 messages per egress IP per UTC day (+5 once
// via ?unlock=1), so this must never run in the ordinary unit sweep.
import { describe, expect, it } from "vitest";
import { GptMeExecutor } from "../../open-sse/executors/gptme.js";

const LIVE = process.env.GPTME_LIVE === "1";

async function run(body) {
  const executor = new GptMeExecutor();
  const { response } = await executor.execute({
    model: body.model,
    body: { messages: body.messages, ...(body.tools ? { tools: body.tools } : {}) },
    stream: false,
  });
  return response;
}

describe.skipIf(!LIVE)("gpt.me live smoke", () => {
  it("answers a plain text turn without any credential", async () => {
    const response = await run({
      model: "gptme/gpt-6-luna",
      messages: [{ role: "user", content: "Reply with exactly: NATIVE-OK" }],
    });
    if (response.status === 429) {
      console.warn("[gptme-live] allowance exhausted on this egress IP - rerun with a different proxy");
      return;
    }
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.object).toBe("chat.completion");
    expect(String(json.choices[0].message.content)).toMatch(/NATIVE-OK/i);
  }, 120000);

  it("bridges an OpenAI tool call through the role prompt", async () => {
    const response = await run({
      model: "gptme/gpt-6-1-terra",
      messages: [{ role: "user", content: "What is the weather in Bandung right now?" }],
      tools: [{
        type: "function",
        function: {
          name: "get_weather",
          description: "Current weather for a city",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      }],
    });
    if (response.status === 429) {
      console.warn("[gptme-live] allowance exhausted on this egress IP - rerun with a different proxy");
      return;
    }
    expect(response.status).toBe(200);
    const json = await response.json();
    const choice = json.choices[0];
    expect(choice.finish_reason).toBe("tool_calls");
    expect(choice.message.tool_calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(choice.message.tool_calls[0].function.arguments).city).toBeTruthy();
  }, 120000);
});
