---
name: github
description: Work with the connected GitHub account — repos, issues and pull requests.
tools: github_whoami, github_list_repos, github_search_repos, github_list_issues, github_get_issue, github_create_issue, github_add_comment, github_list_pull_requests, github_create_pull_request, github_create_or_update_file, github_api
---

# GitHub

These tools act on the GitHub account connected to this session's owner;
they are only offered when a connection exists.

- Prefer the typed tools (list/get/create) over github_api; use github_api
  only for endpoints the typed tools do not cover.
- Read before writing: fetch the issue/PR/file you are about to change.
- Never claim a write landed without reading the tool result.
- github_api refuses DELETE and credential/membership/secret endpoints; deletions and credential changes are for the user on GitHub.
