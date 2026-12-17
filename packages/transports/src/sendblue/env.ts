export type SendblueEnvironment = Record<string, string | undefined>;

function readString(env: SendblueEnvironment, name: string): string | undefined {
  const value = env[name]?.trim() ?? "";
  return value.length > 0 ? value : undefined;
}

export function readSendblueEnvironment(env: SendblueEnvironment = process.env) {
  return {
    apiKey: readString(env, "SENDBLUE_API_KEY"),
    apiSecret: readString(env, "SENDBLUE_API_SECRET"),
    fromNumber: readString(env, "SENDBLUE_FROM_NUMBER"),
    webhookSecret: readString(env, "SENDBLUE_WEBHOOK_SECRET")
  };
}

export function hasSendblueConfiguration(env: SendblueEnvironment): boolean {
  return [
    "SENDBLUE_API_KEY",
    "SENDBLUE_API_SECRET",
    "SENDBLUE_FROM_NUMBER",
    "SENDBLUE_WEBHOOK_SECRET"
  ].every((name) => readString(env, name) !== undefined);
}
