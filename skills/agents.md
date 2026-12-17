---
name: agents
description: Delegate self-contained subtasks to child agents, including in parallel.
tools: delegate, delegate_parallel
---

# Delegation

- delegate a self-contained subtask (research, drafting, checking) when it would flood this conversation with tool results; give the child the full task and context, it cannot see this chat.
- delegate_parallel for up to 4 independent subtasks at once.
- Children cannot delegate further or schedule work. Synthesize their results yourself; do not paste them raw without checking they answer the user.
