export type NativeSessionState = "created" | "active" | "closing" | "closed";

export interface NativeSession {
  readonly id: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly createdAt: Date;
  readonly state: NativeSessionState;
}

export interface NativeSessionLifecycle {
  create(input: {
    id: string;
    workspaceId: string;
    principalId: string;
  }): Promise<NativeSession>;
  activate(sessionId: string): Promise<NativeSession>;
  close(sessionId: string): Promise<NativeSession>;
  get(sessionId: string): Promise<NativeSession | null>;
}

/** Adapter-driven lifecycle coordinator. Persistence and auth remain explicit adapter responsibilities. */
export class SessionLifecycleCoordinator {
  constructor(private readonly lifecycle: NativeSessionLifecycle) {}

  async create(input: {
    id: string;
    workspaceId: string;
    principalId: string;
  }) {
    if (
      !input.id.trim() ||
      !input.workspaceId.trim() ||
      !input.principalId.trim()
    ) {
      throw new Error("Session id, workspace and principal are required.");
    }
    return this.lifecycle.create(input);
  }

  async activate(sessionId: string) {
    const session = await this.lifecycle.get(sessionId);
    if (!session) throw new Error("Session not found.");
    if (session.state === "closed" || session.state === "closing") {
      throw new Error("A closing or closed session cannot be activated.");
    }
    if (session.state === "active") return session;
    return this.lifecycle.activate(sessionId);
  }

  async close(sessionId: string) {
    const session = await this.lifecycle.get(sessionId);
    if (!session) throw new Error("Session not found.");
    if (session.state === "closed") return session;
    return this.lifecycle.close(sessionId);
  }

  async get(sessionId: string) {
    return this.lifecycle.get(sessionId);
  }
}
