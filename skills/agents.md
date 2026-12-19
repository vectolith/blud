---
name: agents
description: Delegate self-contained subtasks to child agents, including in parallel.
tools: delegate, delegate_parallel, background_task
---

# Delegation

- delegate a self-contained subtask (research, drafting, checking) when it would flood this conversation with tool results; give the child the full task and context, it cannot see this chat.
- delegate_parallel for up to 8 independent subtasks at once (excess queue). Independent read-only tool calls in one step also run in parallel — batch them.
- Children may delegate once more (depth 2) but cannot schedule work. background_task starts delegate/shell work that outlives the turn, with status polling and completion delivery; it does not survive a server restart. Synthesize their results yourself; do not paste them raw without checking they answer the user.
