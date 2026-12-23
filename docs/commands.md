# Command reference

## Primary workflow

```bash
revpack auth setup                 # set up provider authentication
revpack auth doctor                # check provider authentication
revpack setup --agent codex        # create REVIEW.md and install one agent adapter
revpack prepare                    # create or refresh the review bundle
# run your agent
revpack status
revpack publish                    # interactively preview, select, and confirm outputs
```

For another PR/MR, use `revpack checkout <url-or-id>`. For a local branch review, use `revpack prepare --local [base]`.

## `prepare [ref]`

Creates or refreshes the `.revpack/` bundle for a PR/MR.

```bash
revpack prepare                             # auto-detect from current branch, or refresh existing bundle
revpack prepare !42                         # prepare a specific GitLab MR
revpack prepare 58 --profile myGithub       # prepare a specific GitHub PR
revpack prepare --local                     # prepare a local branch review against the inferred base
revpack prepare --local main                # prepare a local branch review against an explicit base
revpack prepare --local main...HEAD         # prepare a local branch review from an explicit range
revpack prepare --fresh                     # ask before discarding drafts in a terminal
revpack prepare --fresh --discard-outputs   # rebuild and discard drafts
revpack prepare --discard-outputs           # clear output files before preparing
revpack prepare !42 --json                  # machine-readable output
```

Behavior:

- If no `ref` is given and no bundle exists, `prepare` finds an open PR/MR sourced from the current git branch.
- Remote target refs can be provider URLs or compact refs. GitLab accepts `!42`; GitHub accepts `58`; Bitbucket Cloud accepts `42`, `#42`, `workspace/repo#42`, `workspace/repo/pull-requests/42`, and `https://bitbucket.org/workspace/repo/pull-requests/42`.
- If a bundle already exists, `prepare` refreshes it and detects code or thread changes since the last recorded review state.
- If the current git branch no longer matches the bundled PR/MR source branch, `prepare` stops and asks you to switch branches or run `clean`.
- Thread IDs such as `T-001` are assigned in provider order on first prepare. Refreshes of the same bundle keep each number bound to its provider thread ID, even if threads disappear or change order. New threads get new numbers. Starting a fresh bundle resets the numbering.
- To prevent replies from moving to another review target, prepare stops if you switch targets with pending replies. Publish them first or move `.revpack/outputs/replies.json` aside. Use `--discard-outputs` only if you intend to clear all pending outputs.
- Resolved review threads are exported to `.revpack/resolved-threads/` as context and can still receive replies by `T-NNN` ID.
- Bitbucket Cloud threads include nested replies in chronological order. When the PR has tasks, `.revpack/tasks.md` lists open and completed tasks with related comment and thread IDs where available. Tasks are read-only context and stay separate from the description and checkpoint comparisons. If the task request fails, prepare removes the previous list and flags the missing context in `.revpack/CONTEXT.md`.
- GitHub and Bitbucket Cloud PR diffs use the merge base of the source and destination commits. In shallow clones, prepare fetches more history when Git cannot find that common ancestor. For long-running branches this can require the full history.
- Positional thread Markdown reconstructs Thread Context from local Git. If the normal thread response already includes provider-rendered context, revpack keeps it only as a fallback; it does not make additional provider requests for historical patches. If neither local history nor embedded context is available, only the affected thread says so; inspect the checked-out source or `.revpack/diffs/latest.patch` for current code.

Local mode:

- `revpack prepare --local` reviews committed branch changes against an inferred base branch (`origin/main`, `main`, `origin/master`, `master`, `origin/develop`, `develop`, `origin/trunk`, or `trunk`).
- Uncommitted working tree changes are ignored and are not included in the agent context.
- Local findings are stored as local review threads under `.revpack/local/` and appear in the normal `.revpack/threads/T-NNN.*` files after refresh.
- `revpack publish findings`, `revpack publish replies`, `revpack publish note`, and `revpack publish checkpoint` work against the active local bundle. Publishing the checkpoint records the local review state.

## `checkout <ref>`

Switches to a PR/MR source branch, or clones it when run outside a git repository, then prepares the `.revpack/` bundle.

```bash
revpack checkout !42
revpack checkout !42 --setup
revpack checkout !42 --repo group/project --profile myprofile
revpack checkout https://gitlab.example.com/group/project/-/merge_requests/42
revpack checkout https://github.com/user/project/pull/58
revpack checkout https://bitbucket.org/workspace/repo/pull-requests/42/overview
revpack checkout workspace/repo#42 --profile myBitbucket
```

Notes:

- In an existing repo, `checkout` stops before switching branches if the current bundle has pending drafts. It never prompts to discard them. To refresh the same review, update the local branch and run `revpack prepare`.
- For GitLab MRs whose source branch was deleted, `checkout` can fall back to `refs/merge-requests/<iid>/head` while GitLab still exposes it. GitLab 16.6 and newer removes that MR head ref 14 days after the MR is merged or closed.
- `--prepare` is still accepted for compatibility, but prepare now runs by default.
- By default, clones use HTTPS.
- To clone with SSH, set `sshClone: true` in the profile. Git handles SSH keys and passphrase prompts as usual.

## `status [ref]`

Shows PR/MR state, branches, bundle freshness, local checkout status, agent outputs, and publish history.

```bash
revpack status
revpack status !42
revpack status https://bitbucket.org/workspace/repo/pull-requests/42
revpack status !42 --json
```

When a bundle exists, `status` reads from `.revpack/bundle.json`. Otherwise, it fetches from the provider API.
The bundle section shows the PR/MR head commit that was reviewed and the checkout commit captured at prepare time.
The publish history section reports earlier `revpack publish` actions recorded in the bundle; `status` itself does not publish anything.

## `publish`

Publishes agent outputs back to the PR/MR.

```bash
revpack publish
revpack publish all
revpack publish replies
revpack publish findings
revpack publish summary
revpack publish note
revpack publish checkpoint
revpack publish summary --repo workspace/repo
revpack publish findings --dry-run
revpack publish replies T-001
```

Explicit publish subcommands skip the interactive selection screen. `revpack publish all` sends all pending outputs. Use `revpack publish findings --dry-run` to preview line comments without posting, or `revpack publish replies T-001` to post a single draft reply. When publishing individual outputs, publish the checkpoint last so it records the resulting review state.

`publish all` and `publish findings` check the prepared head before sending material. If the head changed, update your checkout, run `revpack prepare` and review the new diff and drafts. Checkpoint publication checks the head again, including after a batch. Comments already posted remain published if this check fails. Failed findings, replies and resolutions produce a nonzero exit status.

After publishing, revpack refreshes the bundle by default so the new provider comments are reflected locally.
This publish-triggered refresh preserves other pending output files; run `revpack prepare` explicitly when you want stale replies pruned against the latest thread state. Replies to resolved threads are preserved as long as the provider still returns the thread.
Missing default queue files such as `.revpack/outputs/replies.json` and `.revpack/outputs/new-findings.json` are treated as having no pending items.
Malformed queue files stop both Guided Publish and `revpack publish all` before any material or checkpoint is selected or any provider action is performed.

New findings and replies include a `generation.model` value when the agent knows its exact runtime model. Publishing appends a model-specific AI attribution when that value is usable and otherwise uses a generic AI attribution; missing or invalid model metadata does not block publishing. Guided Publish displays the attribution and warns about the generic fallback. Review notes keep the generic AI footer without extra metadata. Inline reply text passed with `--body` is labeled `Published via revpack` rather than AI-generated.

Bare `revpack publish` starts Guided Publish, a TTY-only preview-and-selection screen. Drafts start selected. The checkpoint starts unchecked, including after a refresh. Empty categories remain visible but disabled.

- Up and Down move between items. Use the mouse wheel over the list to change the selection focus or over the preview to scroll its contents.
- Space toggles the highlighted item. Section headings are informational.
- `a` toggles every selectable item in the focused group.
- `e` opens the Markdown editor for a finding or reply. Enter inserts a line break. Ctrl+S saves to the local draft and returns to the preview. Escape asks before discarding unsaved changes. Saved edits keep their attribution and survive cancelling the publish session.
- `r` on an open thread toggles whether to resolve it after posting. The list shows `+resolve` beside selected replies that will close a thread when there is room for the marker. The preview shows `reply only` or `resolves thread`. Use `reply only` to leave the decision to the author. The choice lasts until you publish, cancel or refresh. Already resolved threads accept replies with resolution disabled.
- Page Up and Page Down scroll the complete preview independently.
- Enter continues to a confirmation showing what will publish and how many drafts will remain.
- Escape cancels or returns from confirmation to selection; Ctrl+C cancels immediately.

Under **Review state**, press **Space** on **Mark `<commit>` as reviewed** to record a checkpoint. The next incremental review starts from that commit. You can set a checkpoint even if the review produced no findings. When posting replies after pushing a fix, leave it unchecked to keep the fix in the next review.

Unselected findings and replies stay in their original order in the output queues, including any edits you saved. Deselecting pending material turns off the checkpoint for this run. You can explicitly select it again after reviewing the warning that it will record a checkpoint while drafts remain.

Guided Publish checks the review-target head before selection and after confirmation. If you selected replies, it also fetches the latest threads and compares only those discussions with the bundle before publishing anything. New or edited comments, resolution changes and missing threads trigger a refresh or cancel prompt even when the head is unchanged. Refresh preserves pending drafts and rebuilds the selection screen. Replies to missing threads stay deferred. If the check or refresh fails, nothing is published.

Bare `revpack publish` requires interactive stdin and stdout. It fails with explicit-command guidance when run without a terminal. For scripts and CI, `revpack publish all` includes a pending checkpoint. Use `revpack publish replies` to send replies without advancing it.

In IntelliJ IDEA 2026.2.0.1 on Windows, pressing **Enter** to close a Guided Publish prompt could end the PowerShell session. If this happens, use Windows Terminal. The [troubleshooting guide](troubleshooting/jetbrains-windows-guided-publish.md#minimal-reproduction) includes a way to test your terminal without publishing.

`revpack publish description` is kept as a compatibility alias for `revpack publish summary`.
`revpack publish note` publishes `.revpack/outputs/note.md` as a visible review note. `revpack publish review` remains a compatibility alias for the same file.
`revpack publish checkpoint` records review state for future incremental runs.

## `clean`

Deletes the local `.revpack/` directory.

```bash
revpack clean
revpack clean --discard-outputs
```

With pending drafts, `clean` and `prepare --fresh` list the affected files and ask for confirmation when both input and output are terminals. Only `y` or `yes` confirms deletion. Press **Enter** to cancel. If drafts change while the prompt is open, the command stops and keeps them.

With redirected input or output, or with `prepare --fresh --json`, the command stops without prompting when drafts are pending. Use `--discard-outputs` to explicitly discard drafts without a prompt. Empty queues and an unchanged published summary do not trigger a prompt.

Cleaning removes all local review state in `.revpack/local/`, including local comments and checkpoints. Run `prepare` again to rebuild the bundle from Git and any remote review data. Remote comments and checkpoints are unaffected.

## `setup`

Creates project-level files that help agents review consistently.

```bash
revpack setup
revpack setup --agent claude
revpack setup --agent codex
revpack setup --agent cursor
revpack setup --agent copilot
revpack setup agent claude
revpack setup agent codex
revpack setup agent cursor
revpack setup agent copilot
revpack setup agent codex --force
revpack setup --prompts
revpack setup --dry-run
```

`revpack setup` creates only `REVIEW.md`.
`revpack setup --agent <target>` creates `REVIEW.md` when missing and installs the target's `revpack-review` and `revpack-context` adapters.
`revpack setup agent <target>` installs both adapters for one agent target and does not create `REVIEW.md`.

Generated adapters carry a content hash. Setup automatically refreshes unmodified generated adapters and preserves customized files. Use `--force` to replace customized adapters with the current templates. `REVIEW.md` is developer-owned and is never refreshed or replaced.

`--prompts` is kept as a deprecated compatibility flag. It creates `REVIEW.md` and installs the Copilot `/revpack-review` and `/revpack-context` prompts.

Generated harness directories:

- `agent claude`: `.claude/skills/revpack-review/` and `.claude/skills/revpack-context/`
- `agent codex`: `.agents/skills/revpack-review/` and `.agents/skills/revpack-context/`
- `agent copilot`: `.github/prompts/revpack-review.prompt.md` and `.github/prompts/revpack-context.prompt.md`
- `agent cursor`: `.cursor/commands/revpack-review.md` and `.cursor/commands/revpack-context.md`

## `auth`

Run `revpack auth setup` from your repository so Revpack can suggest a provider and host from the Git remote. At the token prompt, enter the **name of the environment variable**. The profile stores that name and the provider settings. Keep the token itself out of the profile.

Set the variables for your provider in the shell that will run Revpack. These are the defaults offered by setup.

| Provider        | Token variable            | Additional variable       |
| --------------- | ------------------------- | ------------------------- |
| GitHub          | `REVPACK_GITHUB_TOKEN`    | —                         |
| GitLab          | `REVPACK_GITLAB_TOKEN`    | —                         |
| Bitbucket Cloud | `REVPACK_BITBUCKET_TOKEN` | `REVPACK_BITBUCKET_EMAIL` |

For **Bitbucket Cloud**, choose **Create API token with scopes** in your Atlassian account and select the **Bitbucket** app. Include `read:user:bitbucket`, `read:repository:bitbucket`, and `read:pullrequest:bitbucket`. Add `write:pullrequest:bitbucket` to publish. If you see `401`, check the Bitbucket scopes and make sure `REVPACK_BITBUCKET_EMAIL` contains your Atlassian account email. Unscoped tokens and app passwords are rejected.

Use `revpack auth doctor` to check the connection. For multiple accounts or hosts, see [profiles](#config).

```bash
revpack auth setup
revpack auth doctor
revpack auth doctor --profile myprofile
revpack auth doctor --json
revpack auth show
revpack auth show --profile myprofile
revpack auth show --sources
revpack auth show --json
```

`revpack doctor` is a shortcut for `revpack auth doctor`.

## `config`

Inspects and edits provider profiles. Revpack stores provider settings in named profiles. Commands such as `show`, `get`, `set`, and `unset` use the profile resolved from the current git remote unless you pass `--profile`; `config profile` commands manage saved profiles directly.

```bash
# Provider authentication
revpack auth setup
revpack auth doctor
revpack auth doctor --profile myprofile
revpack auth show

# Shortcut for provider authentication checks
revpack doctor
revpack doctor --profile myprofile

# Non-interactive profile creation
revpack config profile create myBitbucket --provider bitbucket-cloud --url https://bitbucket.org --email-env REVPACK_BITBUCKET_EMAIL --token-env REVPACK_BITBUCKET_TOKEN

# Current project
revpack config show
revpack config show --profile myprofile
revpack config show --sources

# Profile values
revpack config get <key>
revpack config set <key> <value>
revpack config unset <key>

# Saved profiles
revpack config profile list
revpack config profile show <name>
revpack config profile create <name>
revpack config profile delete <name>
```

Use these options when changing profile-specific values:

```bash
--profile <name>   # target a specific profile
--current          # resolve the profile from the current git remote
```

Configurable keys:

```text
provider, url, tokenEnv, emailEnv, remotePatterns, caFile, tlsVerify, sshClone
```

- `provider` is `gitlab`, `github`, or `bitbucket-cloud`.
- `url` is the provider base URL. Bitbucket Cloud profiles must use `https://bitbucket.org`.
- `tokenEnv` names the environment variable that contains the provider token.
- `emailEnv` names the environment variable that contains the Atlassian account email for [Bitbucket Cloud authentication](#auth).

Bitbucket Cloud support covers pull request review workflows on `bitbucket.org`. It does not include Bitbucket Server/Data Center, OAuth, workspace/project/repository access tokens, Pipelines, or commit status integrations.

> [!TIP]
> `revpack auth setup` writes profiles to: `~/.config/revpack/config.json`
