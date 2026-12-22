# revpack

[![build](https://github.com/stefanvictora/revpack/actions/workflows/ci.yml/badge.svg)](https://github.com/stefanvictora/revpack/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![npm downloads](https://img.shields.io/npm/dm/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![license](https://img.shields.io/npm/l/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)
[![node](https://img.shields.io/node/v/%40stefanvictora%2Frevpack.svg)](https://www.npmjs.com/package/@stefanvictora/revpack)

**Bring your own coding agent to pull request reviews.**

Revpack is a CLI that gives your coding agent the diff, existing review discussions, and changes since your last review. Review someone else's code or work through feedback on your own PR. Preview and edit the drafts in your terminal, then choose which comments and replies to publish.

Works with **GitHub, GitLab, Bitbucket Cloud, and local Git branches**.

![Guided Publish demo showing a reviewer deferring a finding, editing a reply, and choosing to leave the thread open](docs/assets/guided-publish.gif)

_Guided Publish with sample data. The demo shows the current `main` branch, which may include features awaiting release._

## Quick start

You'll need Git, Node.js 22.13.0 or later, and a coding agent that can read and write files in your repository.

```bash
npm install -g @stefanvictora/revpack
```

Start with a [local branch](#try-it-locally) or a [pull request](#review-a-pull-request-or-merge-request), then [run your agent](#run-your-agent).

### Try it locally

On a feature branch with commits ahead of `main`, run this from the repository root. Replace `main` with your base branch if needed.

```bash
revpack prepare --local main
```

This includes committed changes only. You can try the entire workflow without a provider account. Publishing in local mode writes to `.revpack/local/` and leaves your remote untouched.

### Review a pull request or merge request

Run `revpack auth setup` once from your repository. At the token prompt, enter the **variable name**. Set the [environment variables for your provider](docs/commands.md#auth) in your shell and check the connection.

```bash
revpack auth doctor
```

Once the connection check passes, choose the command that fits your checkout.

- **Already on the source branch?** Run `revpack prepare` to find its open PR or MR.
- **Reviewing another branch?** Run `revpack checkout <url>` to switch branches and prepare in one step. See [example URLs](#providers-and-agents).

With an existing bundle, `revpack prepare` refreshes its current target. To switch from local mode to a remote review, save any pending drafts outside `.revpack/outputs/` and use `revpack checkout <url>`.

### Run your agent

Open your coding agent in the same repository and give it this prompt.

```text
Perform a revpack review. Start at `.revpack/CONTEXT.md`.
```

When your agent finishes, return to your terminal.

```bash
revpack status
revpack publish
```

`status` shows what's pending. `publish` opens an interactive preview and asks for confirmation before posting. Press Escape to cancel.

## Common workflows

|                         | Review someone else's PR                                  | Address feedback on your PR                             |
| ----------------------- | --------------------------------------------------------- | ------------------------------------------------------- |
| Goal                    | Find issues and check existing discussions for duplicates | Verify concerns, implement fixes and draft replies      |
| Agent task              | Formal review                                             | Use the bundle as context                               |
| Files the agent changes | Drafts in `.revpack/outputs/`                             | Source, tests, documentation and reply drafts as needed |
| You can publish         | Line comments, replies, a summary or a review note        | Replies, optionally resolving each thread               |

For help with feedback, try one of these prompts after preparing the bundle.

- “Read `.revpack/CONTEXT.md`. Which review comments still apply after the latest commit?”
- “Use the Revpack bundle to challenge the suggestion in T-003. Would it change the public API?”
- “Use `.revpack/CONTEXT.md` as context. Fix the active review threads, run the relevant tests and draft replies.”

**Reviewing a follow-up?** A checkpoint records the code and discussions you've reviewed. After new commits arrive, update your checkout, run `revpack prepare` again and ask your agent for another review. It can focus on changes since that checkpoint.

## Providers and agents

`revpack checkout` accepts review URLs from all three providers. It requires a clean working tree inside a repository and creates a shallow clone when run outside one.

| Provider        | Example                                                                         |
| --------------- | ------------------------------------------------------------------------------- |
| GitHub          | `revpack checkout https://github.com/owner/repo/pull/58`                        |
| GitLab          | `revpack checkout https://gitlab.example.com/group/project/-/merge_requests/42` |
| Bitbucket Cloud | `revpack checkout https://bitbucket.org/workspace/repo/pull-requests/42`        |

For repeat use, install the shortcuts for your agent once per project. Setup also creates `REVIEW.md` for your team's review guidance if it's missing.

| Agent          | Setup                           | Review            | Use as context     |
| -------------- | ------------------------------- | ----------------- | ------------------ |
| Claude Code    | `revpack setup --agent claude`  | `/revpack-review` | `/revpack-context` |
| Codex          | `revpack setup --agent codex`   | `$revpack-review` | `$revpack-context` |
| Cursor         | `revpack setup --agent cursor`  | `/revpack-review` | `/revpack-context` |
| GitHub Copilot | `revpack setup --agent copilot` | `/revpack-review` | `/revpack-context` |

Add `--dry-run` to preview the files. Other agents can use the [prompt above](#run-your-agent) directly.

## How it works

Revpack writes a local review bundle in `.revpack/`. The agent reads the discussions, checks the diff against the source, and uses line mappings to place comments on valid diff lines.

<details>
<summary>Explore the review bundle</summary>

```text
.revpack/
  CONTEXT.md              # Start here
  description.md          # PR or MR description
  tasks.md                # Bitbucket Cloud tasks, when present
  commits.md              # Commit messages, when available
  threads/                # Active discussions
  resolved-threads/       # Resolved discussions for reference
  diffs/
    latest.patch          # Full diff
    incremental.patch     # Changes since the checkpoint, when available
    files.json            # Changed files and paths to their diffs
    patches/by-file/      # Per-file diffs
    anchor-maps/          # Valid line-comment positions
  schemas/                # Output formats for the agent
  outputs/                # Drafts appear as needed
    new-findings.json
    replies.json
    summary.md
    note.md
```

</details>

> [!WARNING]
> `revpack clean` deletes the entire bundle, including local review history. With pending drafts, `clean` and `prepare --fresh` ask for confirmation in a terminal. Press **Enter** to keep your drafts. Use `--discard-outputs` to discard them without a prompt. Remote comments and checkpoints remain in place.

## Publishing

In `revpack publish`, use ↑ and ↓ or the mouse wheel to browse. Drafts start selected. Press **Space** to toggle an item or **a** to toggle a section.

- **Mark `<commit>` as reviewed** starts unchecked. Select it with **Space** after reviewing that commit to set the checkpoint for your next incremental review. Leave it unchecked when replying about a fix that still needs review.
- **e** edits a finding or reply. **Ctrl+S** saves the draft locally, even if you later cancel publishing.
- **r** switches between replying only and resolving the thread after posting. The list marks selected replies that will close a thread with `+resolve`. Choose `reply only` to leave the decision to the author. This choice lasts until you publish, cancel or refresh.
- **Enter** shows the final selection. Press it again to publish, or **Esc** to go back.

Guided Publish checks for new commits and changes to selected discussions before posting. If anything changed, you can refresh and review your choices again.

For scripts and CI, use the [explicit publish commands](docs/commands.md#publish). Publish the checkpoint last.

## Documentation

[Authentication](docs/commands.md#auth) · [Agent setup](docs/commands.md#setup) · [Command reference](docs/commands.md) · [Architecture](docs/architecture.md)

## Development

```bash
npm ci
npm run dev -- --help
npm run typecheck
npm test
npm run lint
npm run format:check
npm run build
```

Use `npm run lint:fix` and `npm run format` to apply fixes.

Run `npm run demo:publish` to regenerate the [Guided Publish demo](scripts/guided-publish-demo/README.md) with sample data.

## License

[MIT](LICENSE)
