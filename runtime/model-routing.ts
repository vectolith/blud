export interface ModelRoutingIdentity {
  readonly authenticator?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}
export interface ModelRoutingScope {
  readonly userId: string;
  readonly workspaceId: string;
}
export interface NativeModelRoutingDependencies {
  readonly scopeFromIdentity: (
    identity: ModelRoutingIdentity
  ) => ModelRoutingScope;
  readonly resolveWorkspaceModel: (scope: ModelRoutingScope) => Promise<string>;
  readonly scheduledLeaseIsActive?: (
    identity: ModelRoutingIdentity
  ) => Promise<boolean>;
}
/** Centralizes caller resolution and scheduled-run lease enforcement before model selection. */
export async function resolveNativeModel(
  identity: ModelRoutingIdentity | undefined,
  dependencies: NativeModelRoutingDependencies
): Promise<string> {
  if (!identity)
    throw new Error("Authenticated identity is required for model routing.");
  if (identity.authenticator === "scheduled-worker") {
    if (
      !dependencies.scheduledLeaseIsActive ||
      !(await dependencies.scheduledLeaseIsActive(identity))
    ) {
      throw new Error("Scheduled run lease is no longer active.");
    }
  }
  const scope = dependencies.scopeFromIdentity(identity);
  if (!scope.userId || !scope.workspaceId)
    throw new Error("Model routing scope is incomplete.");
  return dependencies.resolveWorkspaceModel(scope);
}
