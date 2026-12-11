# revpack

[![build](https://github.com/stefanvictora/revpack/actions/workflows/ci.yml/badge.svg)](https://github.com/stefanvictora/revpack/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![npm downloads](https://img.shields.io/npm/dm/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![license](https://img.shields.io/npm/l/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![node](https://img.shields.io/node/v/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)

**Local AI review bundles for GitHub, GitLab, Bitbucket Cloud, and local branches — with humans in control of what gets published.**

`revpack` turns a GitHub PR, GitLab MR, Bitbucket Cloud PR, or local branch range into a local review bundle for coding agents. The bundle contains the diff, commit messages, unresolved review discussions, previous review state, and valid line-comment positions.

Your agent can perform a formal review or use the bundle as context for another task, such as discussing or fixing existing review threads. Formal reviews write proposed findings, replies, summaries, and review notes. Nothing is posted to the provider until you publish it.

```text
prepare review context → run your agent → inspect pending output → publish intentionally
```

Use `revpack` when you want AI-assisted review that is conversation-aware, agent-neutral, and human-controlled.

## Quick start

Install the CLI:

```bash
npm install -g @stefanvictora/revpack
```

Open the repository you want to review, then set up provider authentication:

```bash
revpack auth setup
export REVPACK_GITHUB_TOKEN=ghp_xxxxxxxxxxxx
# or
export REVPACK_GITLAB_TOKEN=glpat-xxxxxxxxxxxx
# or
export REVPACK_BITBUCKET_EMAIL=you@example.com
export REVPACK_BITBUCKET_TOKEN=ATATTxxxxxxxxxxxx
revpack auth doctor
```

For Bitbucket Cloud, create an Atlassian API token via **Create API token with scopes** and select the **Bitbucket** app, with at least `read:user:bitbucket`, `read:repository:bitbucket`, `read:pullrequest:bitbucket`, and `write:pullrequest:bitbucket` (needed to publish). Unscoped Atlassian API tokens (even if they work for Jira) and Bitbucket app passwords are rejected with `401`. Pair the token with your Atlassian account email, not your Bitbucket username.

`auth setup` stores provider settings such as the provider type, host URL, and token environment variable name. It does not store your provider token directly.

Add review guidance and instructions for your agent:

```bash
# Pick one:
revpack setup --agent claude
revpack setup --agent codex
revpack setup --agent cursor
revpack setup --agent copilot
```

This creates `REVIEW.md` when missing and writes project-level instruction files, such as an agent command, skill, or prompt. It does not install or run the agent.

Use `--dry-run` to preview generated files before writing them.

Rerunning setup refreshes unmodified generated adapters. Customized adapters are preserved with a command hint; use `--force` when you intentionally want to replace them. Setup never replaces `REVIEW.md`.

Prepare, use the context, review, inspect, and publish:

```bash
revpack prepare
# Perform a formal review:
# Claude, Copilot, or Cursor: /revpack-review
# Codex: $revpack-review
# Or ask any agent to perform a revpack review.
#
# Use the bundle for another task:
# Claude, Copilot, or Cursor: /revpack-context
# Codex: $revpack-context
# For example: "Fix the active review threads."
revpack status
revpack publish
```

## How it works

`revpack prepare` creates or refreshes `.revpack/` for the current PR/MR or local branch range.

The bundle gives the agent the review context it needs:

```text
.revpack/
  CONTEXT.md              # agent entry point
  description.md          # PR/MR description
  tasks.md                # Bitbucket Cloud tasks, when present
  commits.md              # commit messages as intent context, when available
  threads/                # active review discussions
  resolved-threads/       # resolved review discussions kept as context
  diffs/
    latest.patch          # full diff
    incremental.patch     # follow-up changes, when a checkpoint exists
    files.json            # changed-file index and per-file artifact paths
    patches/by-file/      # standard per-file diffs
    anchor-maps/          # compact per-file positional anchors
  schemas/                # read-only schema references for JSON outputs
  outputs/
    new-findings.json     # agent-created new line comments, when needed
    replies.json          # agent-created replies to existing threads, when needed
    summary.md            # agent-created PR/MR summary
    note.md               # agent-created optional review note, when needed
```

The bundle is local and disposable. Use `revpack clean` to remove it, then run `revpack prepare` to recreate it. Published checkpoints are stored with the PR/MR, so cleaning the local bundle does not reset incremental review history.

`CONTEXT.md` explains two task paths. A formal revpack review follows the generated Review Contract and writes draft material only to `.revpack/outputs/`. Bundle context use instead follows the developer's task and repository instructions, so the agent may discuss threads, edit source or documentation, and run appropriate verification. Fixing or addressing active threads also drafts useful replies in `.revpack/outputs/replies.json`. Missing conditional draft files mean there is nothing pending for that output.

In a code review, the agent compares the intended outcome with existing behavior and traces higher-risk changes through affected callers, documentation, and tests. When the evidence leaves a product or design decision open and the answer matters for merge, the agent can ask the author in a Review Note.

## Publishing

You decide what goes back to the provider.

Agent-authored findings and replies carry per-item model attribution when the agent can report its exact runtime model. Revpack appends `AI-generated via revpack · Model: …` during publishing, falls back to a generic AI attribution when model metadata is unavailable, and shows the result in Guided Publish. Review notes retain the generic AI footer. A reply supplied directly with `revpack publish replies <thread> --body <text>` is labeled `Published via revpack` instead of being presented as AI-generated.

Run bare `revpack publish` in an interactive terminal to open Guided Publish. It shows every category in a keyboard-navigable list and a complete preview of the highlighted item before anything is published. Findings and replies can be selected individually.

- Use Up and Down to navigate.
- Press `r` on a reply to switch between replying only and resolving the thread after posting. This choice applies to the current run. The saved draft keeps its original setting.
- Press `e` on a finding or reply to edit its Markdown alongside the code or thread context. Enter inserts a new line. Ctrl+S saves the local draft and returns to the preview. Esc leaves the editor and asks before discarding changes. Selection and attribution are preserved, and saved edits survive cancelling Publish.
- Press Space to toggle an item or group header, or `a` to toggle every selectable item in the focused group.
- Use Page Up and Page Down to scroll the preview.
- Press Enter to review a confirmation of what will publish and what will remain, or Escape to cancel or return to the selection screen.

Pending material starts selected. If you leave out a finding or reply, it remains unchanged as a deferred draft for a later run. Deselecting pending material also turns off the checkpoint; you can explicitly re-enable it after reviewing a warning that drafts will remain.

Guided Publish checks the target head and rechecks selected threads before publishing. If a discussion changes or disappears, you can refresh the bundle and review your selection again, or cancel. Refresh keeps thread numbers stable and preserves pending drafts. Replies to missing threads stay deferred. You can still reply to resolved threads without resolving them again.

Bare `revpack publish` requires interactive input and output terminals. On Windows, Guided Publish refuses to start
inside JetBrains terminals because their terminal emulator can terminate the PowerShell session when the TUI closes;
run it in Windows Terminal instead. The
[investigation record](docs/troubleshooting/jetbrains-windows-guided-publish.md) preserves the reproduction and
removal criteria. Explicit publish subcommands remain available in JetBrains terminals. Use the explicit commands
below in scripts, CI, and other non-interactive environments.

| Output                       | Command                      |
| ---------------------------- | ---------------------------- |
| Guided preview and selection | `revpack publish`            |
| All pending outputs          | `revpack publish all`        |
| New line comments            | `revpack publish findings`   |
| Replies to existing threads  | `revpack publish replies`    |
| PR/MR summary                | `revpack publish summary`    |
| Review note                  | `revpack publish note`       |
| Review checkpoint            | `revpack publish checkpoint` |

Useful variants:

```bash
revpack publish findings --dry-run
revpack publish replies T-001
```

> [!IMPORTANT]
> When publishing selected outputs, publish `checkpoint` last. It records the reviewed PR/MR state used for future incremental reviews.

## When revpack fits

`revpack` is useful when the agent should review more than a patch.

It helps when you want to:

- include unresolved PR/MR discussions in the agent run
- use PR/MR changes and discussions as context without starting a formal code review
- avoid repeating already-raised feedback
- draft replies to reviewer or author questions
- focus follow-up reviews on what changed since the last checkpoint
- inspect AI-generated output before it reaches the PR/MR
- use your preferred agent instead of a fixed review bot

You may not need `revpack` for quick local changes, reviews where the PR/MR discussion does not matter, or teams that prefer fully automatic bot comments.

`revpack` does not replace CI or human review judgment. It prepares the review context; your agent reviews it; you decide what gets published.

## Common workflows

### Refresh after follow-up commits

```bash
revpack prepare
```

If a checkpoint exists, `revpack` includes the latest code and thread changes since that checkpoint so the agent can focus its follow-up review.

### Review a local branch before opening a PR/MR

```bash
revpack prepare --local
revpack prepare --local main
revpack prepare --local main...HEAD
```

Local mode reviews committed branch changes against an inferred or explicit base branch. Uncommitted working-tree changes are not included.

### Review a PR/MR that is not checked out

```bash
revpack checkout https://gitlab.example.com/group/project/-/merge_requests/42
revpack checkout !42 --repo group/project --profile myGitlab
revpack checkout 58 --repo user/project --profile myGithub
```

Inside a repository, `checkout` fetches and switches to the review branch. Outside a repository, it creates a shallow clone. In both cases, it prepares the bundle after checkout.

### Use an unsupported agent

After `revpack prepare`, ask the agent:

```text
Perform a revpack review. Start at `.revpack/CONTEXT.md`.
```

Or use the bundle for another task:

```text
Use `.revpack/CONTEXT.md` as context and fix the active review threads.
```

For repeated use, add project-level instructions for your agent with `revpack setup agent <target>`.

## Reference

- [Command reference](docs/commands.md)
- [Architecture](docs/architecture.md)

## Development

```bash
npm install
npm run dev -- prepare !42
npm test
npm lint:fix
npm format
```

## Status

`revpack` is early but usable for local AI-assisted PR/MR reviews. Expect CLI details and bundle internals to evolve while the provider workflows stabilize.
