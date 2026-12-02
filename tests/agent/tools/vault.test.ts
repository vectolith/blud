import { describe, expect, it, vi } from "vitest";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("@shared/environment/origin", () => ({
  applicationOrigin: () => "https://blud.example",
}));

import { requestVaultImport, requestVaultSetup } from "@agent/tools/vault";

const context = toolContextFor({
  callId: "call-1",
  sessionId: "session-1",
  toolName: "vault",
});

describe("vault setup tools", () => {
  it("provides a login link containing only setup metadata", async () => {
    const result = await requestVaultSetup.execute(
      {
        identifierType: "email",
        kind: "login",
        label: "Example",
        origin: "https://example.com",
        target: "vault",
      },
      context
    );
    expect(result).toMatchObject({
      available: true,
      url: "https://blud.example/vault?setup=vault&kind=login&identifier_type=email&origin=https%3A%2F%2Fexample.com&label=Example",
    });
  });

  it("reports card setup and CSV import as unavailable without a link", async () => {
    const payment = await requestVaultSetup.execute(
      {
        kind: "payment",
        target: "vault",
      },
      context
    );
    const importResult = await requestVaultImport.execute({}, context);
    expect(payment).toMatchObject({ available: false });
    expect(importResult).toMatchObject({ available: false });
    expect(payment).not.toHaveProperty("url");
    expect(importResult).not.toHaveProperty("url");
  });
});
