import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import { nativeTurnExecutor } from "./native-turn";

interface Captured {
  model: string;
  system: string;
  user: string;
}

const addressSchema = z.object({ port: z.number().int().positive() });

const requestSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
});

const captured: Captured[] = [];
const server = createServer(
  (request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response);
  }
);
let baseUrl = "";

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const raw = await readBody(request);
  const body = requestSchema.parse(JSON.parse(raw));
  captured.push({
    model: body.model,
    system: body.messages.find((m) => m.role === "system")?.content ?? "",
    user: body.messages.find((m) => m.role === "user")?.content ?? "",
  });
  response.writeHead(200, { "content-type": "application/json" });
  response.end(
    JSON.stringify({
      choices: [{ message: { content: "reply from " + body.model } }],
    })
  );
}

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = addressSchema.parse(server.address());
  baseUrl = "http://127.0.0.1:" + String(address.port) + "/v1";
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

beforeEach(() => {
  captured.length = 0;
  vi.stubEnv("BLUD_RUNTIME_BASE_URL", baseUrl);
  vi.stubEnv("BLUD_RUNTIME_MODEL", "blud-default");
  vi.stubEnv("BLUD_ASH_PRIME_BASE_URL", baseUrl);
  vi.stubEnv("BLUD_ASH_PRIME_MODEL", "ash-prime-beta3");
  vi.stubEnv("BLUD_FYR_PRIMA_BASE_URL", baseUrl);
  vi.stubEnv("BLUD_FYR_PRIMA_MODEL", "fyr-prima-beta3");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function turn(prompt: string) {
  return nativeTurnExecutor()({
    prompt,
    channel: "C1",
    threadTs: "1.0",
    userId: "U1",
  });
}

describe("nativeTurnExecutor seat routing", () => {
  it("sends /ash to the ash-prime seat with its preamble and stripped prompt", async () => {
    const result = await turn("/ash what broke the build");
    expect(result.text).toBe("reply from ash-prime-beta3");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.model).toBe("ash-prime-beta3");
    expect(captured[0]?.system).toContain("You are ASH PRIME");
    expect(captured[0]?.user).toContain("what broke the build");
    expect(captured[0]?.user).not.toContain("/ash");
  });

  it("sends /fyr to the fyr-prima seat", async () => {
    const result = await turn("/fyr summarize this");
    expect(result.text).toBe("reply from fyr-prima-beta3");
    expect(captured[0]?.system).toContain("You are FYR PRIMA");
    expect(captured[0]?.system).not.toContain("You are ASH PRIME");
  });

  it("keeps unselected messages on the default seat", async () => {
    const result = await turn("plain question");
    expect(result.text).toBe("reply from blud-default");
    expect(captured[0]?.system).not.toContain("ASH PRIME");
  });

  it("answers /models from status without calling any endpoint", async () => {
    const result = await turn("/models");
    expect(captured).toHaveLength(0);
    expect(result.text).toContain("ASH PRIME (beta 2.0.0): wired");
    expect(result.text).toContain("FYR PRIMA (beta 2.0.0): wired");
  });
});
