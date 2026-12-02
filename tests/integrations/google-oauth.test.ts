import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import * as schema from "@db/schema";
import {
  consumeAuthorizationAttempt,
  createAuthorizationAttempt,
} from "@db/services/integrations/authorization";
import {
  disconnectGoogle,
  getGoogleAccessToken,
  saveGoogleConnection,
} from "@db/services/integrations/google-workspace";
import {
  createCredentialKeyring,
  generateCredentialKey,
} from "../../integrations/credential-encryption";
import { googleWorkspaceScopes } from "@shared/google-workspace/connection";

type TestDatabase = ReturnType<typeof drizzle<typeof schema>>;
const holder = vi.hoisted(() => {
  let database: TestDatabase | undefined;
  return {
    get: () => database,
    set: (value: TestDatabase) => {
      database = value;
    },
  };
});
vi.mock("@db", () => ({
  get db() {
    return holder.get();
  },
}));
const client = new PGlite();
const database = drizzle(client, { schema });
const keyring = createCredentialKeyring(
  "test",
  new Map([["test", generateCredentialKey()]])
);
const token = {
  access_token: "private-access",
  refresh_token: "private-refresh",
  expires_in: 3600,
  scope: googleWorkspaceScopes.join(" "),
  token_type: "Bearer",
};
const account = {
  sub: "google-account",
  email: "alice@example.test",
  email_verified: true as const,
};

beforeAll(async () => {
  await migrate(database, { migrationsFolder: "db/migrations" });
  holder.set(database);
}, 90_000);
beforeEach(async () => {
  vi.restoreAllMocks();
  await database.delete(schema.user);
  await database.insert(schema.user).values([
    {
      id: "alice",
      name: "Alice",
      email: "alice@example.test",
      emailVerified: true,
    },
    { id: "bob", name: "Bob", email: "bob@example.test", emailVerified: true },
  ]);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client.close();
});

describe("Google Workspace authorization persistence", () => {
  it("binds one-time authorization state to owner and provider", async () => {
    const attempt = await createAuthorizationAttempt({
      ownerUserId: "alice",
      providerKey: "google_workspace",
      redirectUri: "https://blud.example/callback",
      keyring,
    });
    await expect(
      consumeAuthorizationAttempt({
        ownerUserId: "bob",
        providerKey: "google_workspace",
        state: attempt.state,
        keyring,
      })
    ).resolves.toBeNull();
    await expect(
      consumeAuthorizationAttempt({
        ownerUserId: "alice",
        providerKey: "github",
        state: attempt.state,
        keyring,
      })
    ).resolves.toBeNull();
    await expect(
      consumeAuthorizationAttempt({
        ownerUserId: "alice",
        providerKey: "google_workspace",
        state: attempt.state,
        keyring,
      })
    ).resolves.toMatchObject({ redirectUri: "https://blud.example/callback" });
    await expect(
      consumeAuthorizationAttempt({
        ownerUserId: "alice",
        providerKey: "google_workspace",
        state: attempt.state,
        keyring,
      })
    ).resolves.toBeNull();
  });

  it("encrypts tokens and isolates accounts, denying incomplete grants", async () => {
    await expect(
      saveGoogleConnection({
        ownerUserId: "alice",
        account,
        token: { ...token, scope: "openid" },
        keyring,
      })
    ).rejects.toThrow("required permissions");
    const connectionId = await saveGoogleConnection({
      ownerUserId: "alice",
      account,
      token,
      keyring,
    });
    const [credential] = await database
      .select()
      .from(schema.integrationCredentials);
    expect(credential?.ciphertext).not.toContain(token.access_token);
    expect(credential?.ciphertext).not.toContain(token.refresh_token);
    await expect(
      getGoogleAccessToken({
        ownerUserId: "bob",
        clientId: "client",
        clientSecret: "secret",
        keyring,
      })
    ).resolves.toBeNull();
    await expect(
      getGoogleAccessToken({
        ownerUserId: "alice",
        clientId: "client",
        clientSecret: "secret",
        keyring,
      })
    ).resolves.toBe(token.access_token);
    expect(connectionId).toBeTruthy();
  });

  it("refreshes expired tokens and removes credentials even when remote revocation fails", async () => {
    await saveGoogleConnection({
      ownerUserId: "alice",
      account,
      token: { ...token, expires_in: 1 },
      keyring,
    });
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          ...token,
          access_token: "fresh-access",
          refresh_token: undefined,
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(
      getGoogleAccessToken({
        ownerUserId: "alice",
        clientId: "client",
        clientSecret: "secret",
        keyring,
      })
    ).resolves.toBe("fresh-access");
    await expect(
      disconnectGoogle({ ownerUserId: "alice", keyring })
    ).resolves.toEqual({
      found: true,
      remoteRevoked: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      await database.select().from(schema.integrationCredentials)
    ).toHaveLength(0);
    await expect(
      getGoogleAccessToken({
        ownerUserId: "alice",
        clientId: "client",
        clientSecret: "secret",
        keyring,
      })
    ).resolves.toBeNull();
  });

  it("marks revoked refresh tokens for reauthorization and never returns them", async () => {
    await saveGoogleConnection({
      ownerUserId: "alice",
      account,
      token: { ...token, expires_in: 1 },
      keyring,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "invalid_grant" }, { status: 400 })
    );
    await expect(
      getGoogleAccessToken({
        ownerUserId: "alice",
        clientId: "client",
        clientSecret: "secret",
        keyring,
      })
    ).resolves.toBeNull();
    const [connection] = await database
      .select()
      .from(schema.integrationConnections);
    expect(connection?.status).toBe("reauthorization_required");
  });

  it("serializes concurrent refreshes for the same owner", async () => {
    await saveGoogleConnection({
      ownerUserId: "alice",
      account,
      token: { ...token, expires_in: 1 },
      keyring,
    });
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        ...token,
        access_token: "fresh-access",
        refresh_token: undefined,
      })
    );
    const options = {
      ownerUserId: "alice",
      clientId: "client",
      clientSecret: "secret",
      keyring,
    };
    await expect(
      Promise.all([
        getGoogleAccessToken(options),
        getGoogleAccessToken(options),
      ])
    ).resolves.toEqual(["fresh-access", "fresh-access"]);
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
