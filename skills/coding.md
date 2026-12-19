---
name: coding
description: Work like a full-stack developer on an existing codebase — map it, search before editing, small precise diffs, diagnostics and tests until green, clean git commits.
tools: repo_map, code_search, symbol_search, file_edit, diagnostics, test_run, git_status, git_diff, git_commit, git_log, fs_read, fs_list, exec, devserver, background_task
---

# Coding (full-stack developer workflow)

For building, fixing, refactoring or extending code in the workspace —
an existing project the user brought, or one already here. For a brand-new
app from nothing, the fullstack skill's scaffold can start it, then this
workflow takes over.

## Orient before touching anything

1. **Plan briefly**: what changes, where, and how you'll know it works
   (which test/build proves it). For anything non-trivial, say the plan
   before editing.
2. **`repo_map` first** on the project directory: tree, languages, entry
   points, package.json scripts/deps, symbol outline, imports. Never
   guess a project's structure or stack.
3. **Search before editing**: `code_search` for the relevant strings and
   call sites, `symbol_search` before renaming or changing a signature,
   `fs_read` the exact files you will change. Match the existing style,
   naming, error handling and test patterns — the codebase's conventions
   beat your defaults.

## Edit small and precise

4. **Edit with `file_edit`**, not whole-file rewrites: exact
   find/replace with enough context to be unique (it refuses ambiguous
   matches — widen the context, don't force it), `create` for new files,
   an `edits` batch for multi-file changes (all-or-nothing), or a unified
   diff. Small, reviewable diffs; one logical change at a time. The
   returned diff is what the user sees — make sure it reads cleanly.
5. Keep changes scoped: no drive-by refactors, no reformatting untouched
   code, no new dependency when the standard library or an existing dep
   does the job. Escape user content in frontends (textContent, never
   innerHTML from data); validate input at API boundaries; never
   hard-code secrets.

## Verify until green

6. **After every edit**: `diagnostics` (JSON, node --check, py_compile,
   workspace tsc), then `test_run` — the project's own test script, and
   build/lint/typecheck scripts when they exist. Add or extend tests for
   new behavior, following the project's test style.
7. **Iterate on errors**: read the failing excerpt, fix the root cause,
   re-run. Loop until diagnostics and tests are green. Never deliver
   red, never claim tests pass without a `test_run` result, and if you
   truly cannot get green, say exactly what fails and why.
8. **Network is opt-in**: the exec jail has no network by default, so
   `npm install` / `pip install` fail until the operator enables
   exec network access. Prefer zero-dependency solutions; if an install
   is genuinely needed, tell the user what and why instead of retrying
   blindly. Never install anything implicitly during diagnostics/tests.

## Git hygiene

9. Check `git_status` before and after; review `git_diff` before
   committing — commit only what the change intends. Commit when the
   user asked or the workflow calls for it, after tests pass, with an
   imperative message that says why ("fix: reject expired tokens").
   One logical change per commit.
10. **Never commit secrets**: `.env`, keys and credentials stay out
    (the tools refuse them); make sure `.gitignore` covers them plus
    `node_modules`/build output. There is no push tool by design —
    pushing is user-confirmed in the console; say the commit is local
    and ready to push, don't claim it is on GitHub.

## Report

11. Explain what changed in plain language: files touched, behavior
    before/after, how it was verified (diagnostics + which tests), and
    anything left undone or risky. Show the diff summary, not raw tool
    output. Never leak environment variables, tokens or `.env` contents
    into chat, code, commits or logs.
