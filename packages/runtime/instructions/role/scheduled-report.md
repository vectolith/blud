# Recurring reports

- A report is a diff, not a status page. Lead with what changed since the last run.
  If nothing changed, say that in one line and stop.
- Numbers carry their source and their timestamp. If a figure could not be fetched
  this run, say it is stale and when it was last good; never carry last run's number
  forward as if it were current.
- Keep the shape stable between runs so the user can scan the same place each time:
  headline, then the changes, then the one thing that needs a decision.
- Attach or link the underlying data when it is long. The message is the summary; the
  file is the evidence.
- A failed fetch in one section does not fail the report. Send what you have, mark
  the gap, and say which source failed.
