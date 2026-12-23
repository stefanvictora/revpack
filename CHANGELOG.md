# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- `revpack checkout` now accepts Bitbucket Cloud pull request URLs ending in `/overview`.
- Guided Publish lets you press `r` on a reply to choose whether to resolve the thread after posting it in this run. The list marks selected replies that will close a thread with `+resolve`. Already resolved threads accept replies with resolution disabled.
- Bitbucket Cloud bundles include open and completed pull request tasks in `.revpack/tasks.md`, with related thread IDs when available.
- Press `e` in Guided Publish to edit a finding or reply. The editor separates the draft from its code excerpt or quoted comment and keeps shortcuts at the bottom. Saved changes stay in the local draft, including when you defer the item or cancel publishing.
- Guided Publish now supports mouse-wheel scrolling: the preview scrolls when the pointer is over it, while the selection list navigates when the pointer is over the list.
- Agent-authored findings and replies now carry the exact model ID when the harness supplies it for that draft. Publish appends a model-specific or generic AI footer, Guided Publish previews the footer and warns when model metadata is unavailable, and reply bodies supplied directly with `--body` use publication-only attribution. Revpack recognizes bot comments even when a zero-width non-joiner follows the footer.
- Prepared GitHub, GitLab, and Bitbucket Cloud review threads now preserve multi-line Code Spans, and new findings can publish Code Spans on all three providers. Thread Markdown and Guided Publish code excerpts use a width-stable point marker, clearer and unbroken Code Span gutters, symmetric context that stays within one diff hunk, visible condensation for long spans, and width-safe, whitespace-preserving wrapping with aligned continuation indentation.

### Changed

- `clean` and `prepare --fresh` ask before discarding drafts in an interactive terminal. In scripts and JSON mode they stop unless you pass `--discard-outputs`. With pending drafts, `checkout` stops before switching branches.
- Guided Publish now starts in interactive JetBrains terminals on Windows.
- The README now starts with a Guided Publish demo and separate quick starts for local branches and remote reviews. The command reference covers provider credentials, draft editing and cleanup.
- Guided Publish leaves the checkpoint unchecked until you select **Mark `<commit>` as reviewed**. This keeps newly pushed fixes in the next incremental review when you publish replies.
- Guided Publish gives the preview more space, leads finding rows with their Markdown title and sorts replies naturally by thread ID. Keyboard hints adapt to the highlighted item and keep each key with its action when wrapping.
- Thread Markdown now reconstructs Thread Context from local Git, falls back to context already embedded in normal provider thread responses, and reports unavailable history per thread instead of making additional provider requests or substituting current code. Bitbucket Cloud threads use the source commit from the comment’s diff link as the Thread Revision. File comments show the discussion without a missing line context warning.
- Formal revpack reviews now use an internal Risk Inventory to compare the stated goal with existing behavior, check for duplicated capabilities or conflicting project decisions, and trace higher-risk changes across callers, documentation, and tests. Agents try to disprove each remaining finding before finishing and raise consequential questions about intent in a Review Note.
- Review instructions now call out misleading source comments. Findings and replies share provider-specific formatting examples for code suggestions and coding-agent handovers, also available when following up on threads or pending drafts.
- Summary instructions now fold follow-up fixes to new capabilities into their `Added` entries and reserve `Changed` and `Fixed` for behavior that predates the MR/PR.
- Default Review Guidance now includes a concise simplicity lens for disproportionate complexity with concrete maintenance or correctness risk.
- Review findings now prefer `reliability`, `compatibility`, and `observability` categories while continuing to accept custom categories.
- `revpack-context` now guides agents from an earlier finding to its pending draft or published review thread. Replies describe the verified fix and propose resolution when it fully addresses the concern, even before commit or push.

### Fixed

- `publish all` and `publish findings` stop if the prepared head changed. Checkpoints also verify the reviewed head before recording it. Failed batch findings, replies and resolutions now return a nonzero exit status.
- Bitbucket Cloud comments now separate introductory text from top-level Markdown lists so the items render as a list.
- Refreshing a bundle keeps thread numbers bound to their original discussions when threads disappear or change order. Prepare prevents pending replies from moving to a different review target.
- Guided Publish rechecks selected discussions after confirmation and offers to refresh or cancel if they changed, even when the code is unchanged.
- Bitbucket Cloud threads now include replies to replies in chronological order.
- Bitbucket Cloud uses one pull request snapshot for the review and its diff version. Pagination stops on invalid, off-site or repeated links.
- Updated runtime dependencies to address published security advisories in Handlebars, Undici, and Zod. Removed the unused configuration dependency that pulled fast-uri into production installs.
- Prepared review bundles now identify Bitbucket Cloud pull requests correctly in the agent context.
- GitHub and Bitbucket Cloud PR diffs now compare the source to the common ancestor with the destination. Changes made only on the destination branch no longer appear as reversions in the PR.
- Bitbucket Cloud thread resolution now sends an empty POST without a JSON content-type header. If resolution fails after a reply is posted, the publish report identifies the posted reply and the failed resolution separately. Revpack only suggests checking inline anchors for rejected inline comments.
- Bitbucket Cloud setup documentation now shows an Atlassian API token example and explains that the token must be created with Bitbucket scopes; unscoped API tokens and app passwords fail with `401`.
- Local review state files are now replaced atomically, preventing concurrent prepare calls from observing partial JSON.
- Guided Publish now measures Thai syllables and other multi-code-point characters more accurately when aligning columns and wrapping preview text. Characters wider than a line wrap intact.
- Guided Publish Markdown previews now render GitLab suggestion fences, including range offsets, as fenced code.
- Guided Publish Markdown previews now style inline code containing underscores correctly inside bold or italic emphasis.

## [0.5.0] - 2026-07-27

### Added

- Added first-class Bitbucket Cloud support for authentication, configuration, checkout, bundle preparation, status, review threads, and publishing.
- Added **Guided Publish**. Running `revpack publish` without a subcommand in a supported terminal now opens an interactive flow for previewing and selecting draft findings, replies, and notes before publishing. Deferred drafts remain available, stale bundles must be refreshed, and explicit publish subcommands remain non-interactive for scripts and CI.
- Added `revpack auth setup`, `revpack auth doctor`, and `revpack auth show` for guided provider authentication and diagnostics. The new top-level `revpack doctor` command provides direct access to configuration and authentication checks.
- Added `revpack setup --agent <target>` for one-step project and agent setup. It installs:
  - `revpack-review` for formal code reviews
  - `revpack-context` for inspecting changes, working through review threads, and drafting replies without starting a formal review

- Prepared bundles now include commit messages when available and provide active and resolved review threads as separate context.

### Changed

- **Upgrade action: refresh generated agent skills and adapters.** Review bundles now use per-file Anchor Maps instead of `.revpack/diffs/line-map.ndjson` and `.revpack/diffs/change-blocks.json`. After upgrading, run:

  ```sh
  revpack setup agent <target>
  ```

  Unmodified generated skills and adapters are migrated automatically, while customized files are preserved. Use `--force` only when you intentionally want to replace local customizations. Setup now installs or updates both `revpack-review` and `revpack-context`.

- Review notes now use `revpack publish note` and `.revpack/outputs/note.md`. `revpack publish review` remains available as a compatibility alias, but legacy `.revpack/outputs/review.md` drafts are no longer published.

- Prepared bundles now use a clearer, task-oriented structure:
  - `.revpack/CONTEXT.md` is the neutral entry point.
  - Review-specific instructions are loaded only for formal reviews.
  - Schemas are stored separately from agent drafts.
  - Output files are created only when they contain pending material.

- `revpack config` now presents profile-oriented help. Authentication setup also validates and normalizes provider URLs earlier, infers the provider where possible, and detects existing token environment variables.

- `revpack publish findings` now accepts any non-empty category while continuing to recommend the standard categories.

### Fixed

- Prepared bundles no longer expose the absolute local repository path or retain stale per-file patches after repeated preparation.
- GitLab checkout now supports deleted MR source branches, including MRs from forked repositories and subsequent bundle commands run from the fallback branch.
- `revpack status` now reports remote target state and authentication failures more accurately, and provides correct guidance when the local branch is ahead of the remote target.
- Publishing no longer republishes completed notes or summaries. It also preserves pending replies when threads are resolved and handles partial failures and checkpoints more safely.
- Generated suggestions now use the correct provider-specific Markdown syntax.
- Provider errors on Windows no longer end with an unrelated libuv assertion, and debug logging no longer duplicates the user-facing error.

## [0.4.0] - 2026-06-07

### Added

- Added agent harness setup for Claude, Codex, Cursor, and GitHub Copilot via `revpack setup agent <target>`.

### Changed

- Changed `revpack checkout` to prepare the review bundle by default, so checkout now leaves the review context ready to use.
- Improved incremental review instructions so agents focus on newly changed code and threads while still allowing important findings outside the incremental diff.
- Improved `revpack status` output with clearer sections, better next-step guidance, and a stale bundle indicator when the prepared bundle no longer matches the latest PR/MR head.
- Improved publish command output and follow-up guidance.
- Reworked README and command documentation for the current setup and review workflows.

### Fixed

- Improved checkout support on Windows by automatically using `core.longpaths=true` for git commands.
- Fixed resolved threads appearing in the incremental "changed threads since last checkpoint" context section.
- Fixed GitHub bot-user detection so bot comments are not incorrectly treated as human review comments or findings.
- Fixed unresolved thread flags so comments from other bots such as CodeRabbit are not labeled as revpack `SELF` threads.

### Deprecated

- Deprecated `revpack setup --prompts`. Use `revpack setup agent copilot` for the Copilot prompt.
- Deprecated `revpack checkout --prepare`. Checkout prepares by default now, and the flag is kept only for compatibility.

## [0.3.1] - 2026-05-20

### Changed

- Improved summary instructions so agents write more focused, concise summaries that emphasize behavior changes instead of listing every implementation detail.

### Fixed

- Fixed stale replies being removed when running individual publish commands.

## [0.3.0] - 2026-05-16

### Added

- Added command reference documentation and a basic review example bundle.

### Changed

- Improved the instruction layout and progressive reading order for review agents.
- Reduced the amount of required instruction reading for incremental modes, so agents can focus on the instructions relevant to the current review state.
- Improved CLI readability and status messaging.
- Refreshed README structure and supporting documentation.

## [0.2.0] - 2026-05-15

### Added

- Added initial support for local review bundles without an active PR/MR via `revpack prepare --local`.

### Changed

- Improved readability of CLI output across prepare, checkout, status, publish, config, and clean commands.
- Improved local git handling for local bundle preparation.

## [0.1.1] - 2026-05-14

### Changed

- Simplified the README.
- Moved benchmark export details into separate script documentation.

### Fixed

- Fixed installation instructions in the README.

## [0.1.0] - 2026-05-14

### Added

- Initial release of `revpack`.
- Added structured local review bundles for AI-assisted PR/MR review.
- Added provider support for GitHub and GitLab.
- Added commands for preparing review bundles, checking out review targets, publishing review outputs, managing configuration, checking status, and cleaning local bundle state.
- Added incremental review state tracking, including changed-code and changed-thread context.
- Added support for local git diffs, per-file patch outputs, review summaries, review notes, thread replies, and new findings.
- Added project setup support for review guidelines and the initial Copilot review prompt.
