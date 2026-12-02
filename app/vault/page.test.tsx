import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@db/services/vault", () => ({
  readVaultItems: vi.fn<() => Promise<[]>>().mockResolvedValue([]),
}));
vi.mock("@web/auth/request-scope", () => ({
  requireRequestScope: vi
    .fn<() => Promise<{ userId: string; workspaceId: string }>>()
    .mockResolvedValue({
      userId: "user",
      workspaceId: "workspace",
    }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn<() => void>() }),
}));

import VaultPage from "./page";

describe("vault page", () => {
  it("renders a login setup without a prefilled identifier or password", async () => {
    const markup = renderToStaticMarkup(
      await VaultPage({
        params: Promise.resolve({}),
        searchParams: Promise.resolve({
          setup: "vault",
          kind: "login",
          label: "Example",
          identifier_type: "email",
          origin: "https://example.com",
        }),
      })
    );
    expect(markup).toContain('value="https://example.com"');
    expect(markup).toContain('name="identifier"');
    expect(markup).toContain('name="password"');
    expect(markup).toContain('method="post"');
  });

  it.each([{ setup: "vault", kind: "payment" }, { import: "chrome" }])(
    "does not render a misleading unavailable form for %o",
    async (query) => {
      const markup = renderToStaticMarkup(
        await VaultPage({
          params: Promise.resolve({}),
          searchParams: Promise.resolve(query),
        })
      );
      expect(markup).toContain("Card entry and CSV import are not available");
      expect(markup).not.toContain('name="password"');
    }
  );

  it("does not treat a malformed setup link as a valid one", async () => {
    const markup = renderToStaticMarkup(
      await VaultPage({
        params: Promise.resolve({}),
        searchParams: Promise.resolve({
          setup: "vault",
          kind: "login",
          origin: "javascript:alert(1)",
        }),
      })
    );
    expect(markup).toContain("This setup link is invalid");
    expect(markup).not.toContain('name="password"');
  });
});
