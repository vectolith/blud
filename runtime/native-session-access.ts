export interface NativeSessionAccessScope {
  readonly userId: string;
  readonly workspaceId: string;
}
export interface NativeSessionOwnershipStore {
  isOwned(scope: NativeSessionAccessScope, sessionId: string): Promise<boolean>;
  claim(scope: NativeSessionAccessScope, sessionId: string): Promise<void>;
}
export class NativeSessionAccess {
  constructor(private readonly store: NativeSessionOwnershipStore) {}
  async assertOwned(
    scope: NativeSessionAccessScope,
    sessionId: string
  ): Promise<void> {
    if (!scope.userId.trim() || !scope.workspaceId.trim() || !sessionId.trim())
      throw new Error("Complete session access scope is required.");
    if (!(await this.store.isOwned(scope, sessionId))) {
      throw new Error("Session not found.");
    }
  }
  async claim(
    scope: NativeSessionAccessScope,
    sessionId: string
  ): Promise<void> {
    if (!scope.userId.trim() || !scope.workspaceId.trim() || !sessionId.trim())
      throw new Error("Complete session ownership scope is required.");
    await this.store.claim(scope, sessionId);
  }
}
