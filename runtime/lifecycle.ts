export type NativeSessionState = "created" | "active" | "closing" | "closed";

export interface NativeSession {
  readonly id: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly createdAt: Date;
  readonly state: NativeSessionState;
}

export interface NativeSessionScope {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly principalId: string;
}

export interface NativeSessionLifecycle {
  create(input: { id: string; workspaceId: string; principalId: string }): Promise<NativeSession>;
  activate(scope: NativeSessionScope): Promise<NativeSession>;
  close(scope: NativeSessionScope): Promise<NativeSession>;
  get(scope: NativeSessionScope): Promise<NativeSession | null>;
}

/** Adapter-driven lifecycle coordinator. Every operation is scoped to the authenticated owner. */
export class SessionLifecycleCoordinator {
  constructor(private readonly lifecycle: NativeSessionLifecycle) {}

  async create(input: { id: string; workspaceId: string; principalId: string }) {
    if (!input.id.trim() || !input.workspaceId.trim() || !input.principalId.trim()) {
      throw new Error("Session id, workspace and principal are required.");
    }
    return this.lifecycle.create(input);
  }

  async activate(scope: NativeSessionScope) {
    const session = await this.lifecycle.get(scope);
    if (!session) throw new Error("Session not found.");
    if (session.state === "closed" || session.state === "closing") {
      throw new Error("A closing or closed session cannot be activated.");
    }
    if (session.state === "active") return session;
    return this.lifecycle.activate(scope);
  }

  async close(scope: NativeSessionScope) {
    const session = await this.lifecycle.get(scope);
    if (!session) throw new Error("Session not found.");
    if (session.state === "closed") return session;
    return this.lifecycle.close(scope);
  }

  async get(scope: NativeSessionScope) {
    return this.lifecycle.get(scope);
  }
}
