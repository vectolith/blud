export type NativeContextRole =
  | "system"
  | "developer"
  | "user"
  | "assistant"
  | "tool";
export interface NativeContextItem {
  readonly id: string;
  readonly role: NativeContextRole;
  readonly content: string;
  readonly source?: string;
  readonly priority?: number;
  readonly timestamp?: number;
}
export interface NativeContextRequest {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly currentMessage: string;
  readonly maxCharacters: number;
  readonly system?: string;
  readonly developer?: string;
  readonly history?: readonly NativeContextItem[];
  readonly memory?: readonly NativeContextItem[];
}
export interface NativeContextResult {
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly principalId: string;
  readonly items: readonly NativeContextItem[];
  readonly truncated: boolean;
  readonly characters: number;
}
function chars(items: readonly NativeContextItem[]) {
  return items.reduce((n, i) => n + i.content.length, 0);
}
export function buildNativeContext(
  request: NativeContextRequest
): NativeContextResult {
  if (
    !request.sessionId.trim() ||
    !request.workspaceId.trim() ||
    !request.principalId.trim()
  )
    throw new Error("Context requires a complete execution scope.");
  if (!Number.isSafeInteger(request.maxCharacters) || request.maxCharacters < 1)
    throw new Error("Context character budget must be positive.");
  const fixed: NativeContextItem[] = [];
  if (request.system)
    fixed.push({
      id: "system",
      role: "system",
      content: request.system,
      priority: 1000,
    });
  if (request.developer)
    fixed.push({
      id: "developer",
      role: "developer",
      content: request.developer,
      priority: 900,
    });
  const current: NativeContextItem = {
    id: "current",
    role: "user",
    content: request.currentMessage,
    priority: 10000,
  };
  if (chars([...fixed, current]) > request.maxCharacters)
    throw new Error(
      "Required instructions and current message exceed the context budget."
    );
  let remaining = request.maxCharacters - chars([...fixed, current]);
  const optional = [...(request.memory ?? []), ...(request.history ?? [])].sort(
    (a, b) =>
      (b.priority ?? 0) - (a.priority ?? 0) ||
      (b.timestamp ?? 0) - (a.timestamp ?? 0)
  );
  const kept: NativeContextItem[] = [];
  let truncated = false;
  for (const item of optional) {
    if (item.content.length <= remaining) {
      kept.push(item);
      remaining -= item.content.length;
    } else truncated = true;
  }
  const items = [
    ...fixed,
    ...kept.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)),
    current,
  ];
  return {
    sessionId: request.sessionId,
    workspaceId: request.workspaceId,
    principalId: request.principalId,
    items,
    truncated,
    characters: chars(items),
  };
}
