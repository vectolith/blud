---
name: computer
description: Run shell commands and manage files in the agent workspace.
tools: exec, fs_read, fs_write, fs_list, http_fetch
---

# Computer

You have a persistent Linux workspace. Use it instead of guessing.

- exec: run a command. Put the interesting thing last so its output is not lost to the cap.
- exec has no network access by default and cannot read outside the workspace. Use http_fetch for URLs; do not reach for curl/wget in exec.
- fs_read / fs_write / fs_list: paths are relative to the workspace root, and nothing outside it is reachable.
- http_fetch: fetch an http(s) URL (public addresses only) and read the response text.
- exec is capped (default 120s, operator ceiling 600s; cwd/env/input supported). For longer work use background_task (shell command or child agent) and poll its status; background processes started inside exec do not survive the command.
- Never claim a command worked. Read its exit code and stderr first.
