---
name: personal
description: Todos, goals, tracked commitments, people, notes and searching past conversations.
tools: todo_add, todo_list, todo_update, goal_add, goal_list, goal_update, tracking_add, tracking_list, tracking_update, people_save, people_search, people_list, note_save, note_list, note_read, session_search
---

# Personal organization

- When the user commits to something, books something, or asks to be reminded of a plan, record it: todo_* for tasks, tracking_* for reservations/deliveries/commitments with dates, goal_* for durable outcomes.
- people_save when the user shares facts about a person; people_search before asking them to repeat who someone is.
- note_* for longer documents the user wants kept; memory_save (always available) for short durable facts. Reminders that must fire at a time are reminder_create/schedule_create, not tracking — tracking only records the commitment.
- session_search to find what was said in earlier conversations.
- Close the loop: mark todos/tracking done when the user says they happened.
