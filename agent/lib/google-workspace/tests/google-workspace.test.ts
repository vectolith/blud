import { describe, expect, it } from "vitest";
import { parseCalendarAvailability } from "@agent/lib/google-workspace/calendar";
import { gmailUpdateLabels } from "@agent/lib/google-workspace/gmail";
import { calendarCreateEvent } from "@agent/tools/calendar";
import { gmailSend, gmailUpdate } from "@agent/tools/gmail";
import { googleWorkspaceScopes } from "@shared/google-workspace/connection";

describe("Google Workspace", () => {
  it("uses one explicit least-privilege scope set", () => {
    expect(googleWorkspaceScopes).not.toContain("*");
    expect(googleWorkspaceScopes).not.toContain("https://mail.google.com/");
    expect(googleWorkspaceScopes).toContain(
      "https://www.googleapis.com/auth/gmail.send"
    );
  });

  it("maps reversible Gmail actions and permits requested writes without a tool approval", () => {
    expect(gmailUpdateLabels("archive")).toEqual({
      addLabelIds: [],
      removeLabelIds: ["INBOX"],
    });
    expect(gmailUpdateLabels("mark_unread")).toEqual({
      addLabelIds: ["UNREAD"],
      removeLabelIds: [],
    });
    expect(gmailUpdate.approval).toBeUndefined();
    expect(gmailSend.approval).toBeUndefined();
    expect(calendarCreateEvent.approval).toBeUndefined();
  });

  it("does not treat calendar API errors as availability", () => {
    expect(() =>
      parseCalendarAvailability({
        calendars: {
          "missing@example.com": {
            errors: [{ domain: "global", reason: "notFound" }],
          },
        },
      })
    ).toThrow(/missing@example\.com: notFound/u);
  });
});
