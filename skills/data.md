---
name: data
description: Analyze CSV data — stats, group-by aggregations, charts from uploaded or workspace files.
tools: data_analyze, chart_create, spreadsheet_create
---

# Data analysis

- For a CSV (uploaded attachment text or a workspace path), call data_analyze instead of eyeballing rows: it returns column types, numeric stats, missing counts, top values and optional group-by aggregations.
- Pass group_by + value_column + aggregation (count|sum|mean) for breakdowns; request chart:true to get a chart spec, then chart_create with that spec to produce a downloadable SVG chart; give the user its downloadPath.
- Report the numbers the tool returned; flag missing/ragged data and small samples instead of over-claiming.
- Never invent rows or totals. If the file is not CSV-shaped, say so and offer to convert it.
