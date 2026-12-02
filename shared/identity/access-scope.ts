import { createHash } from "node:crypto";

export interface AccessScope {
  readonly userId: string;
  readonly workspaceId: string;
}

export function accessScopeForUser(userId: string): AccessScope {
  const normalizedUserId = userId.trim();
  if (!normalizedUserId) throw new Error("An authenticated user is required.");

  return {
    userId: normalizedUserId,
    workspaceId: `personal:${createHash("sha256")
      .update(normalizedUserId)
      .digest("hex")
      .slice(0, 32)}`,
  };
}

export function betterAuthUserId(scope: AccessScope) {
  const prefix = "better-auth:";
  if (
    !scope.userId.startsWith(prefix) ||
    scope.userId.length === prefix.length ||
    accessScopeForUser(scope.userId).workspaceId !== scope.workspaceId
  ) {
    throw new Error("An authenticated account workspace is required.");
  }
  return scope.userId.slice(prefix.length);
}
