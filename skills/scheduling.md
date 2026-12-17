---
name: scheduling
description: Recurring work — cron jobs that run a prompt on this agent on a schedule.
tools: schedule_create
---

# Scheduling

Cron expressions are 5 fields: minute hour day-of-month month day-of-week.

- "0 8 * * *" — every morning at 08:00
- "*/15 * * * *" — every 15 minutes
- "0 9 * * 1-5" — weekdays at 09:00
- "0 9 * * MON-FRI" — names work too (JAN-DEC, SUN-SAT); 7 also means Sunday

Times are wall-clock in the runtime's timezone (BLUD_TZ, else server local).
Invalid expressions are rejected when the job is created. A job never fires
in the minute it was created, and missed minutes are not caught up.

Create the job with a prompt that stands alone: it runs in a fresh session with no memory of this conversation. State the full task, and where to write results.
