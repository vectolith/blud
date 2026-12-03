export interface NativeAgentModeContext {
  readonly session: {
    readonly auth: {
      readonly current?: { readonly authenticator?: string } | null;
      readonly initiator?: { readonly authenticator?: string } | null;
    };
  };
}

function agentMode(authenticator: string | undefined) {
  if (authenticator === "scheduled-worker") return "scheduled-worker" as const;
  if (authenticator === "scheduled-result") return "scheduled-report" as const;
  return "interactive" as const;
}

type AgentMode = ReturnType<typeof agentMode>;

function sessionAgentMode(auth: NativeAgentModeContext["session"]["auth"]) {
  if (auth.initiator?.authenticator === "scheduled-worker") return "scheduled-worker" as const;
  const caller = auth.current ?? auth.initiator;
  return agentMode(caller?.authenticator);
}

export function resolveModeValue<V extends Partial<Record<AgentMode, unknown>>>(
  context: NativeAgentModeContext,
  valueByMode: V
): NonNullable<V[keyof V]> | null {
  const value = valueByMode[sessionAgentMode(context.session.auth)];
  return value === undefined || value === null
    ? null
    : (value as NonNullable<V[keyof V]>);
}

/** Resolve plain instruction text; native runtime consumers no longer require Eve's instruction wrapper. */
export function resolveModeInstructions(
  context: NativeAgentModeContext,
  contentByMode: Partial<Record<AgentMode, string>>
) {
  return resolveModeValue(context, contentByMode);
}
