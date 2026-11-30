/**
 * Framework-independent capability contracts for BLUD's native runtime.
 *
 * Implementations must enforce tenant isolation and authorization in adapters;
 * these interfaces are not permission grants. Scope uses workspaceId and
 * principalId as the canonical native-runtime identity pair.
 */
export interface RuntimeScope {
  readonly workspaceId: string;
  readonly principalId: string;
  readonly sessionId?: string;
}

export interface RuntimeEvent<TPayload = unknown> {
  readonly id: string;
  readonly type: string;
  readonly scope: RuntimeScope;
  readonly occurredAt: Date;
  readonly payload: TPayload;
}

export interface RuntimeEventBus {
  publish<TPayload>(event: RuntimeEvent<TPayload>): Promise<void>;
  subscribe(
    scope: RuntimeScope,
    eventTypes: readonly string[],
    handler: (event: RuntimeEvent) => Promise<void>,
  ): Promise<() => Promise<void>>;
}

export interface RuntimeCheckpoint<TState = unknown> {
  readonly scope: RuntimeScope;
  readonly taskId: string;
  readonly sequence: number;
  readonly state: TState;
  readonly createdAt: Date;
}

export interface RuntimeCheckpointStore {
  save<TState>(checkpoint: RuntimeCheckpoint<TState>): Promise<void>;
  latest<TState>(
    scope: RuntimeScope,
    taskId: string,
  ): Promise<RuntimeCheckpoint<TState> | null>;
}

export type RuntimeApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled";

export interface RuntimeApprovalRequest {
  readonly id: string;
  readonly scope: RuntimeScope;
  readonly taskId: string;
  readonly action: string;
  readonly description: string;
  readonly status: RuntimeApprovalStatus;
  readonly createdAt: Date;
  readonly expiresAt?: Date;
  readonly decidedAt?: Date;
  readonly decisionActorId?: string;
}

export type RuntimeApprovalDecisionResult =
  | "decided"
  | "not-found"
  | "expired"
  | "already-decided";

export interface RuntimeApprovalStore {
  create(request: RuntimeApprovalRequest): Promise<void>;
  get(
    scope: RuntimeScope,
    approvalId: string,
  ): Promise<RuntimeApprovalRequest | null>;
  decide(
    scope: RuntimeScope,
    approvalId: string,
    actorId: string,
    decision: "approved" | "rejected",
  ): Promise<RuntimeApprovalDecisionResult>;
}

export interface RuntimeCapabilityDescriptor {
  readonly id: string;
  readonly version: string;
  readonly kind:
    | "channel"
    | "model"
    | "tool"
    | "integration"
    | "scheduler"
    | "sandbox";
  readonly supportsStreaming?: boolean;
  readonly supportsCancellation?: boolean;
  readonly requiredPermissions?: readonly string[];
}

/** A null scope denotes a trusted, global registration. */
export interface RuntimeCapabilityRegistration {
  readonly scope: RuntimeScope | null;
  readonly capability: RuntimeCapabilityDescriptor;
  readonly implementation: unknown;
}

export interface RuntimeCapabilityRegistry {
  register(registration: RuntimeCapabilityRegistration): void;
  resolve<TImplementation = unknown>(
    scope: RuntimeScope,
    capabilityId: string,
  ): TImplementation | undefined;
  list(scope: RuntimeScope): readonly RuntimeCapabilityDescriptor[];
}
