import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { listBrowserTraces } from "@db/services/browser-traces";
import { saveChat } from "@db/services/chats";
import { replaceUserProfile } from "@db/services/user-profile";
import { selectGatewayModel } from "@db/services/settings";
import { deleteVaultItem, saveVaultItem } from "@db/services/vault";
import { betterAuthUserId } from "@shared/identity/access-scope";
import { saveChatSchema } from "@shared/chat/schema";
import { env } from "@shared/environment";
import { applicationOrigin } from "@shared/environment/origin";
import { createAuthorizationAttempt } from "@db/services/integrations/authorization";
import { disconnectGoogle } from "@db/services/integrations/google-workspace";
import { getIntegrationCredentialKeyring } from "../../integrations/credential-keyring";
import { googleAuthorizationUrl } from "../../integrations/google-workspace/oauth";
import { listAvailableModels } from "@shared/models/provider";
import { userProfileSchema } from "@shared/user-profile/schema";
import {
  vaultCreateItemSchema,
  vaultImportItemsSchema,
} from "@shared/vault/schema";
import { createTRPCRouter, protectedProcedure } from "./init";

export const appRouter = createTRPCRouter({
  chats: {
    save: protectedProcedure
      .input(saveChatSchema)
      .mutation(({ ctx, input }) => saveChat(ctx.scope, input)),
  },
  googleWorkspace: {
    update: protectedProcedure
      .input(z.enum(["connect", "disconnect"]))
      .mutation(async ({ ctx, input }) => {
        const ownerUserId = betterAuthUserId(ctx.scope);
        const keyring = await getIntegrationCredentialKeyring();
        if (input === "disconnect") {
          const result = await disconnectGoogle({ ownerUserId, keyring });
          return {
            redirectTo:
              result.found && !result.remoteRevoked
                ? "/?google=local-disconnected"
                : "/?google=disconnected",
            remoteRevoked: result.remoteRevoked,
          };
        }

        if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET) {
          throw new Error("Google Workspace is not configured.");
        }
        const redirectUri = new URL(
          "/api/integrations/google-workspace/callback",
          applicationOrigin()
        ).href;
        const attempt = await createAuthorizationAttempt({
          ownerUserId,
          providerKey: "google_workspace",
          redirectUri,
          keyring,
        });
        return {
          redirectTo: googleAuthorizationUrl({
            clientId: env.GOOGLE_OAUTH_CLIENT_ID,
            redirectUri,
            state: attempt.state,
            codeChallenge: attempt.codeChallenge,
          }).href,
        };
      }),
  },
  settings: {
    selectModel: protectedProcedure
      .input(z.object({ modelId: z.string().trim().min(1).max(300) }))
      .mutation(({ ctx, input }) =>
        selectGatewayModel(ctx.scope, input.modelId)
      ),
  },
  userProfile: {
    update: protectedProcedure
      .input(userProfileSchema)
      .output(userProfileSchema)
      .mutation(({ ctx, input }) => replaceUserProfile(ctx.scope, input)),
  },
  traces: {
    list: protectedProcedure
      .input(z.object({ cursor: z.string().nullish() }))
      .query(({ ctx, input }) =>
        listBrowserTraces(ctx.scope, input.cursor ?? undefined)
      ),
  },
  vault: {
    create: protectedProcedure
      .input(vaultCreateItemSchema)
      .mutation(({ ctx, input }) => {
        if (input.kind === "payment") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Saving payment cards is not available.",
          });
        }
        return saveVaultItem(ctx.scope, input);
      }),
    import: protectedProcedure
      .input(vaultImportItemsSchema)
      .mutation(async ({ ctx, input }) => {
        /* oxlint-disable eslint/no-await-in-loop -- Import preserves source order and avoids concurrent writes to the same vault scope. */
        for (const item of input) await saveVaultItem(ctx.scope, item);
        /* oxlint-enable eslint/no-await-in-loop */
      }),
    remove: protectedProcedure
      .input(z.object({ id: z.string().min(1) }))
      .mutation(({ ctx, input }) => deleteVaultItem(ctx.scope, input.id)),
  },
  models: {
    list: protectedProcedure.query(listAvailableModels),
  },
});

export type AppRouter = typeof appRouter;
