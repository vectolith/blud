export type NativeTurnStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled";
export interface NativeTurnRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly status: NativeTurnStatus;
  readonly revision: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly result?: unknown;
  readonly error?: string;
}
export interface NativeTurnStateStore {
  get(turnId: string): Promise<NativeTurnRecord | null>;
  create(record: NativeTurnRecord): Promise<void>;
  transition(
    turnId: string,
    expectedRevision: number,
    status: NativeTurnStatus,
    patch?: Partial<Pick<NativeTurnRecord, "result" | "error">>
  ): Promise<NativeTurnRecord | null>;
}
const transitions: Record<NativeTurnStatus, readonly NativeTurnStatus[]> = {
  pending: ["running", "cancelled"],
  running: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: [],
};
export class NativeTurnStateCoordinator {
  constructor(private readonly store: NativeTurnStateStore) {}
  async start(id: string): Promise<NativeTurnRecord> {
    const turn = await this.require(id);
    if (turn.status !== "pending") throw new Error("Turn is not pending.");
    return this.transition(turn, "running");
  }
  async complete(id: string, result: unknown): Promise<NativeTurnRecord> {
    const turn = await this.require(id);
    return this.transition(turn, "completed", { result });
  }
  async fail(id: string, error: string): Promise<NativeTurnRecord> {
    const turn = await this.require(id);
    return this.transition(turn, "failed", { error });
  }
  async cancel(id: string): Promise<NativeTurnRecord> {
    const turn = await this.require(id);
    return this.transition(turn, "cancelled");
  }
  private async require(id: string) {
    const t = await this.store.get(id);
    if (!t) throw new Error("Turn not found.");
    return t;
  }
  private async transition(
    turn: NativeTurnRecord,
    status: NativeTurnStatus,
    patch?: Partial<Pick<NativeTurnRecord, "result" | "error">>
  ) {
    if (!transitions[turn.status].includes(status))
      throw new Error(`Invalid turn transition: ${turn.status} -> ${status}`);
    const next = await this.store.transition(
      turn.id,
      turn.revision,
      status,
      patch
    );
    if (!next)
      throw new Error("Turn state conflict; reload state before retrying.");
    return next;
  }
}
