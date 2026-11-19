# Contributing to Cleared

Develop on a topic branch. Open a pull request against `main`. Keep account exports, signing keys, seeds, local environment files and private submission notes off all branches.

## Pull request review

1. Run the project’s relevant checks on the candidate tree. For contract changes, rebuild the Wasm used by the tests before running them. Include reproduction commands and the results in the PR.
2. When a PR is ready, request a Codex review in a top-level comment containing `@codex review` and the full current head SHA. The review-request workflow posts this comment on ready PRs and after pushes. If the integration does not respond to the workflow account, a maintainer posts it directly.
3. Read the completed review and its inline threads. Address every actionable finding. Push the fixes, rerun checks and request a new review of the new head. A queued request or reaction alone does not establish a completed clean review.
4. The owner merges after verifying a clean completed Codex review, passing applicable checks, and resolved findings, all for the current head. Recheck the head immediately before merging and use `gh pr merge <number> --match-head-commit <full-reviewed-SHA>`. Merge manually after the gate passes.
