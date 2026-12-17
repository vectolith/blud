---
name: documents
description: Create downloadable documents, spreadsheets, charts, images and QR codes.
tools: document_create, spreadsheet_create, chart_create, image_generate, qr_code
---

# Documents and media

- document_create / spreadsheet_create / chart_create write real files in the workspace documents folder (same title overwrites); give the user the downloadPath from the result.
- qr_code returns a QR image URL/markdown from a free public service — the encoded text is sent to that service, so never encode secrets.
- image_generate returns a markdown image URL — include that markdown in your reply so the picture renders. It uses a free public generator; quality varies and it can be slow.
- Prefer creating the file over pasting a huge table into chat when the user asked for a document, report or spreadsheet.
