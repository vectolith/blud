import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ModelNotConfiguredError,
  formatModelStatuses,
  instructionsFor,
  modelStatuses,
  resolveModelEndpoint,
  selectModel,
} from "./models";

const seatVars = [
  "BLUD_RUNTIME_BASE_URL",
  "BLUD_RUNTIME_API_KEY",
  "BLUD_RUNTIME_MODEL",
  "BLUD_ASH_PRIME_BASE_URL",
  "BLUD_ASH_PRIME_API_KEY",
  "BLUD_ASH_PRIME_MODEL",
  "BLUD_FYR_PRIMA_BASE_URL",
  "BLUD_FYR_PRIMA_API_KEY",
  "BLUD_FYR_PRIMA_MODEL",
];

function clearSeats() {
  for (const name of seatVars) vi.stubEnv(name, "");
}

function captureError(run: () => void): Error | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
  return undefined;
}

beforeEach(() => {
  clearSeats();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("selectModel", () => {
  it("keeps unknown text on the default seat", () => {
    expect(selectModel("deploy the branch")).toEqual({
      key: "default",
      prompt: "deploy the branch",
    });
  });

  it("routes the /ash and ash: selectors", () => {
    expect(selectModel("/ash explain the outbox")).toEqual({
      key: "ash-prime",
      prompt: "explain the outbox",
    });
    expect(selectModel("  Ash:  explain the outbox ")).toEqual({
      key: "ash-prime",
      prompt: "explain the outbox",
    });
  });

  it("routes the /fyr selector", () => {
    expect(selectModel("/fyr quick summary")).toEqual({
      key: "fyr-prima",
      prompt: "quick summary",
    });
  });

  it("does not treat a word that merely starts with a selector as a seat", () => {
    expect(selectModel("/ashes are burning")).toEqual({
      key: "default",
      prompt: "/ashes are burning",
    });
    expect(selectModel("fyrnace repair")).toEqual({
      key: "default",
      prompt: "fyrnace repair",
    });
  });

  it("keeps the original prompt when a bare selector is sent", () => {
    expect(selectModel("/ash")).toEqual({ key: "ash-prime", prompt: "/ash" });
  });
});

describe("resolveModelEndpoint", () => {
  it("reports the missing env names when a seat is unwired", () => {
    const error = captureError(() => resolveModelEndpoint("ash-prime"));
    expect(error).toBeInstanceOf(ModelNotConfiguredError);
    expect(error).toMatchObject({
      missing: ["BLUD_ASH_PRIME_BASE_URL", "BLUD_ASH_PRIME_MODEL"],
    });
  });

  it("reads the seat's own endpoint and trims trailing slashes", () => {
    vi.stubEnv("BLUD_ASH_PRIME_BASE_URL", "http://127.0.0.1:8081/v1/");
    vi.stubEnv("BLUD_ASH_PRIME_MODEL", "ash-prime-beta3");
    vi.stubEnv("BLUD_ASH_PRIME_API_KEY", "secret");
    expect(resolveModelEndpoint("ash-prime")).toEqual({
      key: "ash-prime",
      baseUrl: "http://127.0.0.1:8081/v1",
      apiKey: "secret",
      model: "ash-prime-beta3",
    });
  });

  it("keeps the seats independent", () => {
    vi.stubEnv("BLUD_FYR_PRIMA_BASE_URL", "http://127.0.0.1:8082/v1");
    vi.stubEnv("BLUD_FYR_PRIMA_MODEL", "fyr-prima-beta3");
    expect(resolveModelEndpoint("fyr-prima").baseUrl).toBe(
      "http://127.0.0.1:8082/v1"
    );
    expect(
      captureError(() => resolveModelEndpoint("ash-prime"))
    ).toBeInstanceOf(ModelNotConfiguredError);
  });

  it("still supports the default seat through BLUD_RUNTIME_*", () => {
    vi.stubEnv("BLUD_RUNTIME_BASE_URL", "http://127.0.0.1:11434/v1");
    vi.stubEnv("BLUD_RUNTIME_MODEL", "qwen3:8b");
    expect(resolveModelEndpoint("default")).toEqual({
      key: "default",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: undefined,
      model: "qwen3:8b",
    });
  });
});

describe("modelStatuses", () => {
  it("lists every seat and what it is missing", () => {
    const statuses = modelStatuses();
    expect(statuses.map((status) => status.key)).toEqual([
      "default",
      "ash-prime",
      "fyr-prima",
    ]);
    for (const status of statuses) {
      expect(status.configured).toBe(false);
    }
    expect(formatModelStatuses(statuses)).toContain(
      "ASH PRIME (beta 2.0.0): not wired, missing BLUD_ASH_PRIME_BASE_URL"
    );
  });
});

describe("instructionsFor", () => {
  it("appends the seat preamble without touching Blud's own instructions", () => {
    const base = "You are Blud.";
    expect(instructionsFor("default", base)).toBe(base);
    expect(instructionsFor("ash-prime", base)).toContain("You are ASH PRIME");
    expect(instructionsFor("fyr-prima", base)).toContain("You are FYR PRIMA");
  });
});
