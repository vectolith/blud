import { describe, it, expect } from "vitest";
import { scheduledRunIdentity, scheduledReportIdentity } from "./identity";
describe("native schedule identities", () => {
  it("extracts valid run lease identity", () => {
    expect(
      scheduledRunIdentity({
        current: {
          authenticator: "scheduled-worker",
          attributes: {
            scheduledRunId: "00000000-0000-4000-8000-000000000001",
            scheduledRunLeaseToken: "00000000-0000-4000-8000-000000000002",
          },
        },
      })
    ).toMatchObject({ runId: "00000000-0000-4000-8000-000000000001" });
  });
  it("rejects malformed run identity", () => {
    expect(
      scheduledRunIdentity({
        current: { authenticator: "scheduled-worker", attributes: {} },
      })
    ).toBeUndefined();
  });
  it("parses scheduled report identity", () => {
    expect(
      scheduledReportIdentity({
        current: {
          authenticator: "scheduled-result",
          attributes: {
            scheduleId: "00000000-0000-4000-8000-000000000001",
            scheduledReportLeaseToken: "00000000-0000-4000-8000-000000000002",
            scheduledReportSequence: 1,
            scheduledRunId: "00000000-0000-4000-8000-000000000003",
          },
        },
      })
    ).toMatchObject({ sequence: 1 });
  });
});
