import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { resolveModeValue } from "@agent/lib/mode";
import { applicationOrigin } from "@shared/environment/origin";
import {
  createVaultSetupUrl,
  vaultSetupRequestSchema,
} from "@shared/vault/schema";

export const requestVaultImport = defineTool({
  description:
    "Check whether bulk password import is available. Never ask the user to send a CSV or password in chat.",
  inputSchema: z.object({}),
  execute() {
    return {
      available: false,
      message:
        "Bulk password import is not available. Do not send a CSV or passwords in chat.",
    };
  },
});

export const requestVaultSetup = defineTool({
  description:
    "Create a safe link for adding a login, address, or contact to the self-hosted vault. Payment card entry is unavailable. A login setup requires a descriptive label, identifierType, and the exact current website origin; the user enters the actual identifier and secret on the vault page. Other kinds accept only kind and an optional label. Never put an email address, phone number, username, or secret in this setup request. Use ordinary non-secret contact details directly when the user supplied them in chat.",
  inputSchema: vaultSetupRequestSchema,
  execute(request) {
    if (request.kind === "payment") {
      return {
        available: false,
        message:
          "Saving payment cards is not available. Do not send card details in chat.",
      };
    }
    return {
      available: true,
      message:
        "Open this page in your BLUD deployment and complete the form. Do not send the secret in chat.",
      url: createVaultSetupUrl(applicationOrigin(), request),
    };
  },
});

export default defineDynamic((context) =>
  resolveModeValue(context, {
    interactive: {
      request_vault_import: requestVaultImport,
      request_vault_setup: requestVaultSetup,
    },
    "scheduled-report": { request_vault_setup: requestVaultSetup },
  })
);
