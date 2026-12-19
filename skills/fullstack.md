---
name: fullstack
description: Build complete full-stack web apps — scaffold a new app when starting from nothing, then develop it with the coding workflow; deliver as a zip with free-deploy instructions.
tools: app_create, app_files, repo_map, code_search, symbol_search, file_edit, diagnostics, test_run, git_status, git_diff, git_commit, git_log, fs_read, fs_write, fs_list, exec, devserver, background_task
---

# Full-stack app builder

When the user asks for an app, website, dashboard or tool with data.
The scaffold is only a starting point for a brand-new app — real
development (features, fixes, refactors, existing codebases) follows
the **coding** skill: repo_map first, search before editing, precise
file_edit diffs, diagnostics + tests until green, clean git commits.

1. **Plan briefly**: name, the one core resource (plural, e.g. `habits`),
   and its fields with types (`string`, `text`, `number`, `boolean`).
   Keep v1 to one resource; say what you left for later.
2. **Scaffold only when starting from nothing** with `app_create`. It
   writes a runnable app to `apps/<slug>/`: framework-free frontend
   (`public/`), zero-dependency Node API (`server.mjs`, CRUD at
   `/api/<resource>`, `/api/health`), SQLite persistence (JSON fallback),
   `test.mjs`, `Dockerfile`, `render.yaml` for free Render deploys,
   README with run instructions. If the app already exists, skip the
   scaffold and go straight to the coding workflow.
3. **Develop with the coding tools**: `repo_map` the app folder,
   `code_search` before changing behavior, `file_edit` for precise
   diffs (real copy, styling, extra endpoints or pages). Keep it
   zero-dependency and build-free unless the user asks otherwise.
   Escape user content in the frontend (textContent, never innerHTML
   from data).
4. **Test before delivering**: `diagnostics` on the app folder, then run
   its tests (`test_run` when there's a package.json script, else
   `node test.mjs` via `exec` — it boots the server on an ephemeral
   port and exercises page + CRUD). Fix failures; never deliver an
   untested app.
5. **Deliver** with `app_files` to re-zip after edits, and give the
   user the `downloadPath`, how to run it (`node server.mjs`), and the
   free-deploy path (push to GitHub → Render Blueprint). Warn honestly:
   free hosting sleeps when idle and its disk is ephemeral, and
   `API_TOKEN` write-protection is not user auth.

Never claim an app is deployed or live unless you actually deployed it.
Say what the app does and does not do.
