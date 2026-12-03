/* oxlint-disable typescript/no-unsafe-type-assertion, typescript/restrict-plus-operands -- the fake server address and its recorded bodies are asserted in tests. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- request bodies are read back from the fake model server. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { runTurn } from "../engine";
import { loadManifest } from "../manifest";
import { openAICompatibleClient } from "../model";
import type { RuntimeEvent } from "../types";

const fixture = fileURLToPath(new URL("./fixture", import.meta.url));
const servers: { close: () => void }[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

interface FakeModel {
  readonly baseUrl: string;
  readonly bodies: unknown[];
}

async function startModel(responses: unknown[]): Promise<FakeModel> {
  const bodies: unknown[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += String(chunk);
    });
    request.on("end", () => {
      bodies.push(JSON.parse(raw));
      const next = responses.shift();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(next));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => server.close() });
  const address = server.address() as AddressInfo;
  return { baseUrl: "http://127.0.0.1:" + address.port + "/v1", bodies };
}

describe("runTurn", () => {
  it("executes a tool call and returns the follow-up reply", async () => {
    const fake = await startModel([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: "call_1",
                  function: { name: "echo", arguments: '{"phrase":"hi"}' },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ message: { content: "All done." } }] },
    ]);

    const manifest = await loadManifest(fixture);
    const events: RuntimeEvent[] = [];
    const result = await runTurn({
      manifest,
      model: openAICompatibleClient({
        baseUrl: fake.baseUrl,
        model: "fixture-model",
      }),
      session: { id: "session-1", auth: { initiator: null, current: null } },
      channel: { kind: "test" },
      input: "Say hi",
      emit: (event) => events.push(event),
      view: { id: "turn-1", index: 0 },
    });

    expect(result.text).toBe("All done.");
    expect(result.toolCalls).toEqual([{ name: "echo", ok: true }]);
    expect(events.map((event) => event.kind)).toEqual([
      "tool.settled",
      "turn.settled",
    ]);
  });

  it("sends resolved instructions as the system message and exposes tool schemas", async () => {
    const fake = await startModel([
      { choices: [{ message: { content: "ok" } }] },
    ]);
    const manifest = await loadManifest(fixture);

    await runTurn({
      manifest,
      model: openAICompatibleClient({
        baseUrl: fake.baseUrl,
        model: "fixture-model",
      }),
      session: { id: "session-2", auth: { initiator: null, current: null } },
      channel: { kind: "test" },
      input: "hello",
      mode: "interactive",
    });

    const request = fake.bodies[0] as {
      messages: { role: string; content: string }[];
      tools: { function: { name: string; parameters: unknown } }[];
    };
    expect(request.messages[0]).toEqual({
      role: "system",
      content: "First instruction.\n\nSecond instruction.",
    });
    expect(request.tools.map((tool) => tool.function.name)).toEqual(["echo"]);
    expect(request.tools[0]?.function.parameters).toMatchObject({
      type: "object",
    });
  });

  it("drops a dynamic instruction when it resolves to null", async () => {
    const fake = await startModel([
      { choices: [{ message: { content: "ok" } }] },
    ]);
    const manifest = await loadManifest(fixture);

    await runTurn({
      manifest,
      model: openAICompatibleClient({
        baseUrl: fake.baseUrl,
        model: "fixture-model",
      }),
      session: { id: "session-3", auth: { initiator: null, current: null } },
      channel: { kind: "test" },
      input: "hello",
      mode: "scheduled-worker",
    });

    const request = fake.bodies[0] as {
      messages: { role: string; content: string }[];
    };
    expect(request.messages[0]).toEqual({
      role: "system",
      content: "First instruction.",
    });
  });
});
