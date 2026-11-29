import { describe, expect, it } from "vitest";
import { resolveModeInstructions, resolveModeValue } from "./mode";
describe("native agent mode", () => {
  it("selects interactive by default", () =>
    expect(
      resolveModeValue(
        { session: { auth: {} } },
        { interactive: "i", "scheduled-worker": "w" }
      )
    ).toBe("i"));
  it("selects worker when initiator marks scheduled", () =>
    expect(
      resolveModeValue(
        {
          session: {
            auth: { initiator: { authenticator: "scheduled-worker" } },
          },
        },
        { interactive: "i", "scheduled-worker": "w" }
      )
    ).toBe("w"));
  it("selects report for scheduled-result", () =>
    expect(
      resolveModeInstructions(
        {
          session: { auth: { current: { authenticator: "scheduled-result" } } },
        },
        { "scheduled-report": "report" }
      )
    ).toBe("report"));
  it("returns null when mode value is absent", () =>
    expect(
      resolveModeValue({ session: { auth: {} } }, { "scheduled-worker": "w" })
    ).toBeNull());
});
