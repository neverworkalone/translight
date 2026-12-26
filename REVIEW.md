# Translight PR Review Guidelines

This file defines the review and merge policy for `neverworkalone/translight`. Read it from the **current PR HEAD** before every review. Use the linked issue and owner decisions for acceptance criteria. Do not use `AGENTS.md` or personal memories as review policy.

Enter this workflow only on an explicit PR review assignment. Never review or merge a PR you created or updated as its implementer. Leave code changes to the author.

## 1. Select the PR and one stage

* Use the requested PR number. If none was given, select the latest relevant open PR. Ask the user to choose if the target is genuinely ambiguous.
* Verify the PR is open. After a previous PR closes, select the newer relevant open PR for an unspecified review. Only inspect a closed or merged PR on an explicit historical review request.
* Identify the base, full 40-character HEAD SHA, and complete changed paths. Use GitHub's complete PR file list or `git diff --name-status <base>...<HEAD>`. Confirm deletions against the merge base. A file added only on the newer base can be absent from the PR branch without the PR deleting it.
* Read existing reviews, discussion, and inline threads. Identify verdicts and their SHAs, author responses, and unresolved blockers. Use the Stage 2 evidence criteria below to recognize a valid PASS.

**Run exactly one stage per invocation.** The same reviewer may perform both stages in separate runs or contexts.

| Current review state | Action |
| --- | --- |
| No effective technical `+1` for this HEAD, a later `-1`, or an unresolved technical blocker | Run Stage 1. Submit one technical verdict and stop. |
| Substantive `+1` for this HEAD with no outstanding blocker | Run Stage 2. Verify the final conditions and merge when permitted. |

A new commit invalidates the previous PASS. Retain prior evidence and open findings for focused follow-up. A bare marker carries no review evidence.

## 2. Stage 1 — technical review

**Do not retrieve, inspect, or wait for CI status or logs. Never merge in Stage 1.** Incidental CI information has no bearing on the verdict.

### Initial review

Inspect every changed file in the full merge-base-to-HEAD diff and the relevant surrounding code. Trace the reported problem through the affected production path to the visible result. Evaluate the approach, scope, and direct regressions. Report all substantiated blockers together.

Apply the checks relevant to the change.

* **Bug fixes** require a faithful reproduction that fails before the change and passes afterward under the same conditions. Verify that the fix addresses the cause. Require regression coverage in the default suite for automatable failures, including the shared failure class where applicable.
* **Rendering** requires real Chrome for Testing evidence for the reported geometry, wrapping, clipping, scrolling, or visibility. Use only the documented repository CFT runner and verify the `Google Chrome for Testing.app` path. Distinguish live-site observations, fixture results, mocked checks, and code-based expectations.
* **DOM processing and performance** require functional coverage and measured work on the production path at N/2N or another representative scale. Check the operation budget, including traversal, layout reads, writes, and scheduled work as relevant. Require browser profiling for reported runtime performance symptoms.
* **Recovery and cleanup** must preserve site-owned nodes and later site changes. Check affected mode switches, dynamic updates, stop/restart, and observer or scheduled-work teardown.

Block on concrete failures in supported use, credible threats, or missing required validation. Explain why existing tests are insufficient before requiring a new one. Avoid speculative blockers, duplicate findings, and unrelated probes. Keep site-specific rules in code and regression fixtures.

PR descriptions and progress comments alone cannot prove or disprove a fix. Treat missing or incorrect summary details as non-blocking corrections in the review. A demonstrated defect or missing required regression remains blocking.

### Follow-up review

* Recheck every outstanding blocker against the current HEAD. Read the author's PR comments and inline replies since the prior review, including rebuttals on an unchanged HEAD.
* Compare the previously reviewed HEAD to the current HEAD for fixes and direct regressions. Keep the full PR scope anchored to the merge base. Expand the follow-up only for concrete risks.
* Accept or rebut each disputed finding with reasons. Once all blockers have been resolved or shown to be mistaken, issue an evidence-bearing `+1` even on the same HEAD. Never demand a dummy commit.
* If retaining `-1`, identify the remaining failure and address the author's argument. Avoid repeating settled findings. Escalate stalled disagreements to the owner with the agreed facts, disputed evidence, and decision needed. Keep confirmed blockers open.

### Submit one GitHub PR review

Recheck that the PR is open and HEAD still matches the reviewed commit. If it changed, reassess the new HEAD before submitting. Submit **exactly one GitHub PR Review COMMENT** with `gh pr review --comment` or the equivalent review API. Never use a conversation comment (`gh pr comment`), a reaction, `APPROVE`, or `REQUEST_CHANGES` for the verdict.

The first line must be exactly `+1` for a technical pass or `-1` for a confirmed blocker. The second line must be exactly `HEAD: <40-character lowercase hex SHA>`. Start at the first character of the body, with no heading, whitespace, code fence, or intervening blank line. A passing review starts like this, using the actual reviewed SHA.

```text
+1
HEAD: 0123456789abcdef0123456789abcdef01234567
```

Follow those two lines with substantive Stage 1 evidence. State the issue or scope, approach, checks and observations, blockers or their absence, remaining uncertainty or unrun checks, and conclusion for that SHA. Omit CI claims. For `-1`, identify the affected location, cause, impact, safer correction, and required verification. On follow-up include the disposition of prior blockers and replies.

Issue `+1` promptly when the technical review passes. It establishes only technical acceptance of that commit. **Stop after the review.**

## 3. Stage 2 — final HEAD, CI, and squash merge

In a separate run, verify the following conditions without repeating the technical review or issuing another verdict. No second technical PASS or `+2` is required.

1. Confirm the target PR, current HEAD, and effective Stage 1 `+1`. The same review must unambiguously record a pass, the exact current 40-character SHA, and substantive technical evidence. Tolerate formatting mistakes only when all three are clear. Ignore incidental CI claims. Reject stale or contradictory evidence and unresolved blockers.
2. Verify that the required GitHub Actions **CI / check** job from [ci.yml](.github/workflows/ci.yml) succeeded for the PR at that exact HEAD. The workflow determines what runs. A green check for another job, event, or commit is insufficient.
3. Immediately before merging, confirm that the PR is still open, the reviewed SHA and PASS remain current, and no blocker has appeared. Never merge a draft or a PR marked do-not-merge. Respect any user restriction on merging. Squash-merge with the expected SHA, for example `gh pr merge <number> --squash --match-head-commit <reviewed-sha>`. Never bypass a mismatch.

Pending, missing, failed, stale, or uncertain CI holds the merge. Report actionable failures and recheck the gate later. CI alone never produces a technical `-1`. A rerun on the same HEAD retains the technical PASS. A new HEAD or contradictory technical evidence returns the PR to Stage 1 in a separate run. Do not post a second review or wait for post-merge `master` CI.
