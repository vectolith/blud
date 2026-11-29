import { PostgresNativeTurnStore } from "./postgres-turn-store";
import {
  resolveNativeModel,
  type NativeModelRoutingDependencies,
} from "./model-routing";
import { runNativeTurn, type NativeTurnModel } from "./turn-orchestrator";
import type { NativeToolRegistry } from "./tool-registry";
import type { NativeAgentTurn } from "./agent-executor";
/** Application adapter that joins persisted turn history, model routing and the native tool registry. */
export function createPostgresNativeAgentTurn(dependencies: {
  readonly tools: NativeToolRegistry;
  readonly routing: NativeModelRoutingDependencies;
  readonly modelAdapter: (modelId: string) => NativeTurnModel;
  readonly store?: PostgresNativeTurnStore;
}): NativeAgentTurn {
  const store = dependencies.store ?? new PostgresNativeTurnStore();
  return async (request) => {
    const authenticator =
      request.metadata?.authenticator === "scheduled-worker"
        ? "scheduled-worker"
        : "authjs";
    const identity = {
      authenticator,
      attributes: {
        ...(request.metadata ?? {}),
        workspaceId: request.workspaceId,
      },
    };
    const modelId = await resolveNativeModel(identity, dependencies.routing);
    const model = dependencies.modelAdapter(modelId);
    return runNativeTurn(
      {
        store,
        model,
        tools: dependencies.tools,
        context: {
          userId: request.principalId,
          workspaceId: request.workspaceId,
        },
      },
      {
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        userId: request.principalId,
        message: request.message,
        signal: request.signal,
      }
    );
  };
}
