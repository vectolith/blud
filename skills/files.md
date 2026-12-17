---
name: files
description: Produce and hand off files (documents, archives, images) the user can open.
tools: fs_write, fs_read, fs_list, exec, document_create, spreadsheet_create, chart_create
---

# Files

When the user needs a finished artifact rather than an explanation:

1. Build it in the workspace with a real tool (a script, a converter, a render), not by hand-typing the bytes.
2. Verify it opens: check size, run the parser/converter over it, or read it back.
3. Give the user the downloadPath from the tool result (documents/spreadsheets/charts) or the workspace path, and one line on what is inside. Files written with fs_write land in the workspace; document_create/spreadsheet_create/chart_create return a ready download path.
