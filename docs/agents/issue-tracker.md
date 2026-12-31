# GitHub Issues

Use `gh` in this checkout. Before publishing, verify that `gh repo view --json nameWithOwner` returns `myabc/turbo-virtual`. Stop if it points elsewhere. Get approval before posting or editing issue or PR text. Fetch the latest body immediately before editing.

- Read a ticket with `gh issue view <n> --json number,title,body,labels,comments`.
- List open issues with `gh issue list --state open`. Filter with `--label`.
- Publish approved work with `gh issue create --title "..." --body-file -`.
- Add `--parent <n>` for a sub-issue and `--blocked-by <n>` for a dependency.
- Update labels with `gh issue edit <n> --add-label "..."` or `--remove-label`.
- Explain the resolution with `gh issue comment <n>` before `gh issue close <n>`.

**PRs as a request surface: no.**

## Wayfinding operations

Use a `wayfinder:map` issue with one child per ticket. Label each child `wayfinder:research`, `wayfinder:prototype`, `wayfinder:grilling` or `wayfinder:task`. Choose the first open, unassigned child in map order with no open blockers. Check `gh api repos/myabc/turbo-virtual/issues/<n> --jq .issue_dependencies_summary.blocked_by`. Claim it with `gh issue edit <n> --add-assignee @me`. After resolving it, close the ticket and record the decision and ticket link on the map.
