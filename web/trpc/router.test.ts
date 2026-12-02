import { beforeEach, describe, expect, it, vi } from "vitest";
import * as BrowserTraces from "@db/services/browser-traces";
import * as Chats from "@db/services/chats";
import * as Vault from "@db/services/vault";
import type { AccessScope } from "@shared/identity/access-scope";
import {
  serializeLoginVaultPayload,
  serializePaymentCard,
} from "@shared/vault/schema";
import { appRouter } from "./router";

const listBrowserTracesMock = vi.spyOn(BrowserTraces, "listBrowserTraces");
const saveChatMock = vi.spyOn(Chats, "saveChat");
const saveVaultItemMock = vi.spyOn(Vault, "saveVaultItem");

const scope = {
  userId: "user-1",
  workspaceId: "workspace-1",
} satisfies AccessScope;

describe("appRouter", () => {
  beforeEach(() => vi.clearAllMocks());

  it("passes the authenticated scope and cursor to the trace history", async () => {
    listBrowserTracesMock.mockResolvedValue({ nextCursor: null, traces: [] });

    await appRouter
      .createCaller({ origin: "https://example.com", scope })
      .traces.list({ cursor: "next-page" });

    expect(listBrowserTracesMock).toHaveBeenCalledWith(scope, "next-page");
  });

  it("rejects invalid chat writes before persistence", async () => {
    await expect(
      appRouter
        .createCaller({ origin: "https://example.com", scope })
        .chats.save({ sessionId: "" })
    ).rejects.toThrow("Too small");
    expect(saveChatMock).not.toHaveBeenCalled();
  });

  it("saves a login for the authenticated workspace and rejects payment card creation", async () => {
    saveVaultItemMock.mockResolvedValue(undefined);
    const caller = appRouter.createCaller({
      origin: "https://example.com",
      scope,
    });
    const login = {
      kind: "login" as const,
      label: "Example",
      account: "",
      secret: serializeLoginVaultPayload({
        kind: "login",
        version: 2,
        origin: "https://example.com",
        identifier: { type: "email", value: "user@example.com" },
        authentication: { type: "password", password: "example-password" },
      }),
    };
    await caller.vault.create(login);
    expect(saveVaultItemMock).toHaveBeenCalledWith(scope, login);
    await expect(
      caller.vault.create({
        kind: "payment",
        label: "Card",
        account: "",
        secret: serializePaymentCard({
          kind: "payment-card",
          version: 1,
          number: "4111111111111111",
          securityCode: "123",
          expirationMonth: 12,
          expirationYear: 2030,
          cardholderName: "Example",
          billingPostalCode: "12345",
        }),
      })
    ).rejects.toThrow("Saving payment cards is not available.");
    expect(saveVaultItemMock).toHaveBeenCalledTimes(1);
  });
});
