---
name: hucode-upgrade-vscode
description: Upgrade Hucode to a selected upstream VS Code release tag. Use when preparing or executing a Hucode series upgrade, creating versioned upstream, series, or replay branches, replaying Hucode patches onto a new VS Code version, resolving upgrade conflicts, or validating Hucode after a VS Code baseline bump.
---

# Hucode VS Code Upgrade

## Core References

Read `docs/hucode/repo-strategy.md` before planning or editing. Follow
`AGENTS.md` repository rules, especially: do not use `git -C`, do not revert
unrelated user changes, keep root `product.json` as upstream OSS, and keep
Hucode identity in `build/hucode/mixin/stable/`.

Use this branch model:

- `upstream-<version>`: clean branch at the upstream VS Code release tag.
- `series-<version>`: Hucode patch series on top of that upstream branch.
- `series-<version>-replay`: compact replay branch for the completed previous
  series, created during the upgrade as a temporary compaction artifact. It
  should be tree-equivalent to `series-<version>` but with curated topic
  commits.

Push `upstream-<version>` to `origin` after creating the clean baseline. Do
not push `series-<version>` while it still points at the same commit as
`upstream-<version>`. Publish the series branch only after the Hucode patch
stack has been replayed and validated.

## Remotes

`origin` is the Hucode fork (`jimeh/hucode`). The VS Code remote may be named
anything (`vscode`, `upstream`, …), so resolve it by URL rather than assuming a
name:

```sh
VSCODE_REMOTE=$(git remote | while IFS= read -r remote; do
  case "$(git remote get-url "$remote")" in
    https://github.com/microsoft/vscode | https://github.com/microsoft/vscode.git | \
    ssh://git@github.com/microsoft/vscode | ssh://git@github.com/microsoft/vscode.git | \
    git@github.com:microsoft/vscode | git@github.com:microsoft/vscode.git)
      printf '%s\n' "$remote"
      break
      ;;
  esac
done)
```

Match the whole URL, not a substring of it. An unanchored pattern would also
accept a mirror or proxy that merely contains `github.com/microsoft/vscode` in
its path, and the upgrade would then build its baseline from an untrusted
source.

Keep shell snippets in this skill free of numbered positional parameters such
as awk field references. Agent harnesses that load a skill with arguments
replace those tokens with words from the invocation, which silently corrupts
the command.

If that resolves to nothing, stop and ask the user how they want the
`microsoft/vscode` remote configured. Do not add or rename remotes on their
behalf.

Note that `upstream-<version>` branch names are unrelated to any remote named
`upstream`; the prefix stays the same regardless of remote naming.

An LFS smudge failure on a host that has `git-lfs` usually means the new
baseline's objects were never fetched from `microsoft/vscode`; see
`Create The New Baseline`. If a Git operation fails because the host lacks
`git-lfs`, read [Host Environment Recovery](references/host-environment.md) for
the bounded pointer-only fallback. Do not bypass LFS until the final upgrade
diff proves it contains no LFS-managed change.

## Preflight

1. Confirm target versions and current branch names:

   ```sh
   git status --short --branch
   git log --oneline upstream-<old-version>..series-<old-version> | head
   ```

2. Confirm `series-<old-version>` is pushed and in sync with `origin`.

3. Expect to create `series-<old-version>-replay` as part of the upgrade. The
   replay branch is not maintained continuously and does not need to exist
   before the upgrade starts. If it already exists from an abandoned or previous
   attempt, inspect it before deciding whether to delete, refresh, or reuse it.

4. Keep local generated mixin state out of commits. If root `product.json` or
   `resources/darwin/*` are dirty from Hucode launch/build workflows, identify
   them explicitly and avoid staging them unless the user asks.

## Create The Replay Branch

Only do this from a clean worktree. The replay branch must normally be a fresh
compaction of the final `series-<old-version>` tree, not a preservation of the
old development history. Reusing the existing series commits is an exception,
not the default, and is allowed only when every existing commit already reads
like a durable replay topic and there is no later development churn mixed in.

Before creating or reusing the replay branch, write a short decision note in the
conversation:

```text
Existing series commits: <count>
Disqualifying commits: <list, or none>
Decision: full reconstruction | reuse existing commits
Reason: <why this preserves durable replay topics>
```

If the disqualifying list is non-empty, the decision must be full
reconstruction from the final tree. Do not create a replay branch by
cherry-picking the existing `series-<old-version>` commits one by one unless the
list is empty and the reuse reason is explicit.

Disqualifying commits include:

- Standalone `fix:` follow-ups that repair earlier Hucode topics.
- Historical `chore: bump Hucode version to ...` commits.
- Baseline-documentation commits such as
  `feat(deps): document VS Code baseline upgrade`.
- PR-numbered cleanup or release-parity fixes such as
  `ci: fix Windows release packaging (#58)`.
- Commits that only consume `.changes` fragments, update `CHANGELOG.md`, or
  carry release artifacts.
- Debugging, conflict-resolution, file-move churn, generated-asset churn, or
  other commits whose main purpose is fixing the previous series history.

The default compaction setup is:

```sh
git switch --create series-<old-version>-replay series-<old-version>
git reset --soft upstream-<old-version>
git reset
```

The soft reset moves the complete final Hucode tree from
`series-<old-version>` to the index against the clean upstream baseline. The
plain `git reset` immediately unstages that full diff so the replay can be
built intentionally instead of accidentally committing one giant staged change.

Split that diff into durable topic commits based on the final state only. Use
path-based staging as the starting point, but split individual files with patch
or hunk staging when one file contains changes for more than one replay
boundary. Inspect every commit and pay attention to which area owns each change
so unrelated changes do not get tied together. Shared integration files should
not become catch-all commits; stage their hunks into the commit whose behavior
they belong to. A commit should usually represent one coherent reason to carry a
patch across the next VS Code baseline.

Good replay boundaries include:

- Hucode repo docs and strategy.
- Product overlay, release scripts, generated source assets.
- Marketplace/signature compatibility.
- Platform services and IPC contracts.
- Hosted renderer routing and browser-view support.
- Omni shell bootstrap, layout, resident workbench hosting.
- Projects/worktree UI and commands.
- Command forwarding and extension filtering.
- Release maintenance, release parity, or release artifact refreshes.

Files that wire multiple systems together often need hunk-level staging. Treat
shared files such as `platform.ts`, `native.ts`, `windowActions.ts`,
`desktop.contribution.ts`, and service registration files as integration points,
not as automatic single-topic commits.

For a shared file owned by more than one topic, snapshot staging is more
reliable than interactive hunk staging: at the owning topic, write the file's
content from a historical commit that predates the later topic's changes, stage
and commit it, then restore the final content to the worktree for the later
topic to pick up:

```sh
git show <pre-later-topic-commit>:<path> > <path>
git add <path>
# ...commit the topic...
git restore --source=series-<old-version> --worktree -- <path>
```

Beware of broad directory adds after a snapshot: a later topic's
`git add <dir>` silently stages the restored final content of earlier-topic
files inside that directory, folding the later topic's hunks into the wrong
commit. After a broad add, check `git status` for snapshot files that should
have stayed unstaged, and verify per-file attribution before committing.

Squash intermediate debugging, file-move churn, generated-asset churn,
historical Hucode version bumps, refactors caused by later tests, and
conflict-resolution fallout. Hucode feature development history remains on the
previous `series-<old-version>` branch. The replay branch exists to make the
next cherry-pick easy to reason about and as conflict-free as possible, so favor
clear final-state topic commits over chronological fidelity.

Do not preserve historical `chore: bump Hucode version to ...` commits in the
compact replay stack. Fold their source edits into the owning topic when they
are just part of that feature or fix. If the old series contains consumed
release fragments, `CHANGELOG.md` updates, and the final
`build/hucode/mixin/stable/product.json` `hucodeVersion`, collect that final
state into one release-maintenance commit such as
`chore(release): carry <old-version> release artifacts`. The commit should make
the old series tree-equivalent without replaying every patch-version bump as a
separate commit.

When the old series is the previous upgrade's curated topic commits followed
by later follow-ups, and every file those follow-ups touch belongs to exactly
one topic, the same final-state result comes from folding instead of
re-splitting the whole diff. Confirm the one-owner mapping first with
`git log --format=%h upstream-<old-version>..<last-topic> -- <path>` for each
touched path; a file with more than one owner needs the snapshot staging
above. Then:

```sh
git switch --create series-<old-version>-replay series-<old-version>
git reset --soft <last-topic-commit>
git reset
# For each owning topic: stage its files, then
git commit --fixup=<topic-commit>
GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash upstream-<old-version>
```

Git older than 2.44 only honors `--autosquash` together with `-i`, so keep the
no-op sequence editor. Consumed fragments, `CHANGELOG.md`, and the final
`hucodeVersion` fold into the release-artifacts commit, whose subject then
needs renaming to the old version. A message-only `git commit --amend` fails
the pre-commit hook with "No staged files found", so reword it with an
identical tree instead of bypassing the hook:

```sh
new=$(git commit-tree -S -p HEAD^ -m "<new subject>" 'HEAD^{tree}')
git update-ref refs/heads/series-<old-version>-replay "$new" HEAD
```

Verify replay equivalence before upgrading:

```sh
git diff --exit-code series-<old-version>-replay..series-<old-version>
git log --oneline upstream-<old-version>..series-<old-version>-replay
git diff --stat upstream-<old-version>..series-<old-version>-replay
pnpm run hucode:compile
```

If equivalence fails, either fix the replay branch or document intentional
differences before using it as the upgrade source.

Audit the replay log before upgrading. Unless explicitly documented as a durable
topic, `git log --oneline upstream-<old-version>..series-<old-version>-replay`
should not contain standalone fix commits, historical Hucode version-bump
commits, baseline-documentation commits, release-fragment consumption commits,
or cleanup commits whose purpose is to repair earlier series history.

The replay branch is only needed as the source for this upgrade's
cherry-pick. Do not push it by default; the new `series-<new-version>` branch
is the branch that carries the upgraded Hucode patch series forward.

## Create The New Baseline

Resolve `VSCODE_REMOTE` as described in `Remotes`, then fetch only the selected
tag:

```sh
git fetch "$VSCODE_REMOTE" tag <new-version>
git lfs fetch "$VSCODE_REMOTE" <new-version>
```

Upstream still tracks Copilot simulation caches through Git LFS, and each
release can add objects that `origin`'s LFS storage has never seen. Git LFS
downloads from `origin` by default, so without the second command, checking out
the baseline, and any later rebase that checks it out, fails with a smudge
`404 Object does not exist on the server`, even on a host with `git-lfs`
installed.

While the replay checkout still contains Hucode's build tooling, compare every
tracked upstream source with the fetched clean tag:

```sh
pnpm run hucode:check-upstream-provenance \
  --upstream-ref <new-version>
```

This command is expected to fail when a tracked source changed. Record each
reported path as an upgrade reconciliation item; do not update
`build/hucode/upstream-provenance.json` just to silence it. The check must run
here, before switching to the clean upstream tree where the Hucode script does
not exist.

Create and publish the clean baseline only after recording that result:

```sh
git switch --create upstream-<new-version> <new-version>
git lfs push origin upstream-<new-version>
git push -u origin upstream-<new-version>
```

GitHub rejects a push whose commits reference LFS objects missing from the
repository's LFS storage (`GH008: Your push referenced at least N unknown Git
LFS objects`), so upload the objects before the branch. `GIT_LFS_SKIP_PUSH=1`
cannot satisfy that check; the pointer-only fallback in
[Host Environment Recovery](references/host-environment.md) is for local Git
operations only.

Create the new series branch locally:

```sh
git switch --create series-<new-version> upstream-<new-version>
```

After adapting each reported Hucode fork or patch to the new upstream source,
update that entry's `lastSyncedBaseline` and `blob`, then rerun the command
against `upstream-<new-version>`. It must pass before the upgraded series is
complete. The plain command, without `--upstream-ref`, only validates schema,
fork completeness, and suite ownership and is safe in shallow CI checkouts.

Do not push the new series branch yet. At this point it is still an unmodified
upstream VS Code branch, so GitHub would run the regular upstream VS Code CI
workflows instead of Hucode's disabled/customized workflow set. That can fail
and spend CI minutes unnecessarily. The first push of
`series-<new-version>` must happen only after the replayed Hucode commits are
present, including the Hucode workflow customizations.

Before cherry-picking the replay series, refresh dependencies on the new
baseline/series so hooks and build tooling match the upgraded VS Code version.
The bare baseline has no Hucode `mise.toml` yet, so run the pnpm version that
the baseline's `package.json` pins in `packageManager` through Mise:

```sh
mise exec pnpm@<packageManager version> -- pnpm install
```

Do this before conflict resolution. Avoid bypassing hooks just because
`node_modules` is stale; rerun the install first. If it fails while `node-gyp`
is fetching Electron or Node headers with transient network errors such as
`ECONNRESET`, retry before treating the failure as an upgrade blocker. Run
pnpm through `mise exec` rather than by prepending its install directory to
`PATH`: lifecycle scripts that rebuild native modules failed with
`node-gyp: not found` the latter way during the 1.146.0 upgrade.

Discard any lockfile churn the baseline install leaves before cherry-picking;
otherwise it collides with the replayed build-tooling commit or leaks into
conflict commits.

Before cherry-picking, scout the conflict surface so resolutions can be
planned instead of discovered:

```sh
# Files touched by both the Hucode stack and the upstream release delta.
comm -12 \
  <(git diff --name-only upstream-<old-version>..series-<old-version>-replay | sort) \
  <(git diff --name-only upstream-<old-version>..upstream-<new-version> | sort)

# Modify/delete conflicts: files we patch that upstream deleted.
comm -12 \
  <(git diff --name-only upstream-<old-version>..series-<old-version>-replay | sort) \
  <(git diff --name-only --diff-filter=D upstream-<old-version>..upstream-<new-version> | sort)

# Workflow files upstream added or deleted since the old baseline.
git diff --name-status upstream-<old-version>..upstream-<new-version> -- .github/workflows
```

Direct path overlap is only the visible conflict surface. Also inspect upstream
changes to contracts that Hucode duplicates or consumes indirectly, using the
relevant Hucode gotchas in `AGENTS.md` as the checklist. In particular:

- If upstream changes a desktop/workbench service bootstrap, compare the
  service construction and registration semantics with Hucode's Omni bootstrap.
- If upstream moves a generated build input outside a cached directory, verify
  every cache-hit CI and release path recreates it before compilation.
- If upstream removes a dependency, build step, or packaged file, check whether
  Hucode-owned code still expects it. Files that only Hucode has never conflict,
  so a removal they depend on replays cleanly. Follow
  [Release Build Drift](#release-build-drift).
- If upstream changes layout tokens or CSS contracts used by a Hucode-owned
  shell part, collect targeted rendered or layout evidence; a clean cherry-pick
  and green compile cannot prove the visual contract.

## Replay Onto The New Series

Cherry-pick the compact old replay stack:

```sh
git cherry-pick upstream-<old-version>..series-<old-version>-replay
```

Resolve conflicts commit-by-commit. Prefer adapting Hucode patches to current
upstream APIs over preserving old compatibility paths. When resolving:

- Use upstream `1.<new>` code as the base mental model.
- Keep Hucode-local code under established Hucode locations when possible.
- Preserve upstream lifecycle and safety fixes unless there is a clear Hucode
  reason to override them.
- Preserve upstream signature and API changes, then adapt Hucode behavior to
  them unless the Hucode behavior explicitly requires a different contract.
- When upstream renames or replaces a workflow, disable the current upstream
  workflow file instead of resurrecting an old deleted workflow name.
- When upstream adds a new workflow, disable it as part of resolving the CI
  topic commit (`git mv .github/workflows/<new>.yml .github/workflows.disabled/`).
  When upstream deletes a workflow, drop the stale `.disabled` copy instead of
  carrying it forward. Git's rename detection usually refreshes the surviving
  `.disabled` copies with upstream's new content automatically; spot-check one
  against `git show upstream-<new-version>:.github/workflows/<name>.yml`.
  A GitHub Agentic Workflow arrives as a compiled `<name>.lock.yml`, its
  `<name>.md` source, and imports under `.github/workflows/shared/<name>/`
  (1.149.0 added `issue-triage`). Move all three together so the disabled
  copy keeps the source layout.
- Upstream build tests that read a workflow Hucode carries disabled, such as
  `.github/workflows/pr*.yml`, fail with `ENOENT`. Redirect each file read
  through a constant set to `.github/workflows.disabled`, as
  `agentHostTestSelection.test.ts`, `detectChanges.test.ts`,
  `detectMissingCaches.test.ts`, `issueTriage.test.ts`, and
  `workspaceImage.test.ts` do. Leave workflow paths that are inputs to a
  change detector unchanged; they model pull-request file names, not reads.
- Hucode moves the `agentSessions.contribution.js` import out of
  `chat.shared.contribution.ts` into each entrypoint that loads it, so the
  Omni shell can omit it. When upstream adds an entrypoint that imports
  `chat.shared.contribution.js` (1.147.0 added `agents.web.mobile.main.ts`),
  add the direct import there too:
  `git grep -l chat.shared.contribution.js upstream-<new-version> -- src`.
- Hucode carries no Copilot simulation cache. The marketplace topic deletes
  `extensions/copilot/test/simulation/cache/`, so expect a modify/delete
  conflict when upstream updates `base.sqlite`, and resolve it with `git rm`.
  New upstream layers apply cleanly and must also be removed in that topic;
  `hucodeCopilotSimulationCache.test.ts` fails while any file there is tracked.
- Do not hand-merge `pnpm-lock.yaml`. Take upstream's lockfile for the
  conflicted install root, then run
  `pnpm install --lockfile-only --ignore-scripts` in that root so pnpm records
  Hucode's added dependencies. Compare their resolved versions with the
  previous series; a re-resolution can pick newer versions inside their
  ranges. To keep the previous versions, pin each changed direct dependency
  to its old version, lock, restore the original ranges, and lock again: pnpm
  keeps a locked version that still satisfies its range.
- A new Hucode dependency with an install script fails the install with
  `ERR_PNPM_IGNORED_BUILDS`. Read what the script does, then list it in that
  install root's `allowBuilds` as `true` or `false`.
- If a replay conflict reveals stale Hucode assumptions, fix the replayed patch
  in the new series and consider later backporting or documenting the lesson.
- Do not use `--no-verify` for normal conflict commits. If a hook fails, fix
  the dependency/tooling issue first, usually with `pnpm install`.
- A new upstream lint rule can fail the hook on unchanged Hucode files. Decide
  per rule whether to fix the files or exclude them. 1.144.0 added
  `local/code-no-timeout-polling-loop`; Hucode's existing bounded turn-polling
  tests are excluded by a Hucode block in `eslint.config.js`, and each replayed
  topic adds only the files it owns.

If compile or tests reveal small replay-adaptation fixes after cherry-picking,
commit them as `fixup! <topic>` against the relevant replay commit. Before final
validation, run an autosquash rebase so the upgraded series does not retain
generic "fix conflict" or "fix compile" commits.

Useful conflict checks:

```sh
rg -n '^(<{7}|>{7})( |$)' <conflicted-files>
git diff --check
git status --short
```

For a final changed-file scan after replay, avoid searching for `=======`
globally: VS Code has many legitimate separators and fixtures. A real Git
conflict hunk always has line-start start and end markers (`<<<<<<<` and
`>>>>>>>`), so scanning for those markers over changed files catches unresolved
conflicts without the separator noise:

```sh
while IFS= read -r -d '' file; do
	rg -n '^(<{7}|>{7})( |$)' -- "$file" || true
done < <(git diff --name-only --diff-filter=ACMRT -z upstream-<new-version>..series-<new-version>)
```

No output is expected from that scan. Deleted files are excluded because they
cannot contain unresolved markers in the final worktree.

Range-wide `git diff --check` warnings can come from either upstream or the old
Hucode series. Attribute them before editing files merely to make the final
range clean:

```sh
git diff --check upstream-<new-version>..series-<new-version>
git diff --check upstream-<old-version>..upstream-<new-version>
git diff --check upstream-<old-version>..series-<old-version>-replay
```

Warnings already present in the upstream delta or old replay are inherited.
Only unexplained warnings in the new series are upgrade-authored. Do not rewrite
upstream files or archival Hucode documents solely to silence inherited
warnings; report their provenance instead.

### Replay Completeness Check

A cherry-pick sequence can silently drop a commit: if a pick fails for an
environmental reason (for example a stale `index.lock` from a still-running
hook), a subsequent `git cherry-pick --continue` can resume at the next todo
entry without applying the failed one. Conflict-marker scans and compiles do
not catch a cleanly missing commit, so verify completeness explicitly after
the cherry-pick finishes:

```sh
# Commit count must match the replay stack (plus any documented extras).
git log --oneline upstream-<new-version>..series-<new-version> | wc -l
git log --oneline upstream-<old-version>..series-<old-version>-replay | wc -l

# Every changed-file difference between the stacks must be explainable
# (workflow adaptations, upstream-forced file moves, and nothing else).
diff \
  <(git diff --name-only upstream-<old-version>..series-<old-version>-replay | sort) \
  <(git diff --name-only upstream-<new-version>..series-<new-version> | sort)

# Compare each replay topic's patch across the baseline change.
git range-diff \
  upstream-<old-version>..series-<old-version>-replay \
  upstream-<new-version>..series-<new-version>
```

In the range-diff, `=` entries are unchanged topics. Explain every `!`, `<`,
and `>` entry. A topic adapted to a changed upstream API is expected; if the
baseline metadata commit already exists, it is also an expected new entry. An
unexplained entry means the replay is not yet proven complete.

After the replay lands, refresh dependencies again before build-package tests.
The replayed build-tooling commit adds Hucode-only dependencies that the
baseline install did not know about. Use `pnpm install` in the primary checkout.
In a fresh linked worktree, or when nested dependency trees are absent, use
`mise run treeboot`; it seeds all repository dependency trees before running
the setup checks. Wait for a successful process exit before retrying hooks.
Missing packages from `build/node_modules` after a root-only install indicate
incomplete worktree setup, not a reason to bypass hooks. Discard lockfile churn
from either refresh before continuing.

## Validate The Upgraded Series

Run at least:

```sh
git log --oneline upstream-<new-version>..series-<new-version>
git diff --stat upstream-<new-version>..series-<new-version>
pnpm run hucode:check-upstream-provenance \
  --upstream-ref upstream-<new-version>
git diff --name-only --diff-filter=ACMRT -z \
  upstream-<new-version>..series-<new-version> | \
  xargs -0 pnpm -s run precommit
(cd build && pnpm run typecheck)
pnpm run hucode:check-test-suites
pnpm run hucode:compile
```

Also run the build package tests on upgrade branches. They cover Hucode release
tooling and entrypoint-drift contracts that normal TypeScript compilation can
miss:

```sh
GIT_CONFIG_COUNT=1 \
GIT_CONFIG_KEY_0=commit.gpgSign \
GIT_CONFIG_VALUE_0=false \
  bash -lc 'cd build && node --test "{lib,next}/**/*.test.ts"'
```

This `node --test` glob form requires Node v21 or later. The temporary Git
commits created by the changelog tests must not inherit interactive GPG signing.

Three Hucode tests pin baseline-specific values and need an edit on most
upgrades. Update them deliberately instead of treating the failure as noise:

- `build/lib/test/hucodeElectronPrefetch.test.ts` hardcodes the Electron
  version from the `nativeBuild.target` of `package.json` and its `darwin-x64`
  checksum from
  `build/checksums/electron.txt`.
- `build/lib/test/hucodeUpstreamProvenance.test.ts` hardcodes the tracked path
  list and each entry's `lastSyncedBaseline`. Entries without an explicit row
  fall back to the test's default baseline, so a source that changes for the
  first time needs a new row, not an edit to an existing one.
- `src/vs/workbench/test/node/hucodeWebviewResourceConcurrency.test.ts` matches
  the compiled shape of Hucode's webview patches. An upstream refactor of
  `webviewElement.ts` or the webview service worker fails it even when the
  patch was reapplied correctly, so confirm the behavior before changing the
  pattern.

Run a full `pnpm run test-node` pass on upgrade branches. It runs against the
same esbuild-transpiled `out/` that Hucode CI uses, so local results predict
the CI Unit Tests job. Expect it to take several minutes, and longer on a slow
or busy machine; the "Run Node unit tests" step of a recent Hucode CI run shows
the current duration. Run additional targeted tests for touched Hucode areas
when available.

Run the complete generated Hucode Electron suite list too. Resolve it with
`node build/hucode/test-suites.ts --runner electron`; do not replace it with a
hand-maintained subset. Require both a successful runner exit and its final
passing count. A process disappearing without those signals is not evidence of
success. On headless Linux, read
[Host Environment Recovery](references/host-environment.md) for the exact local
runner setup and its sandbox limitation.

### Undocumented Upstream Seams

Some Hucode behavior depends on upstream implementation details that no
upstream API documents. Those are the seams most likely to break silently on a
baseline bump, so check them deliberately rather than trusting a green compile.

**ProxyChannel unbuffered events.** `ProxyChannel.fromService` buffers every
service event until an IPC client subscribes, and dev builds warn about a
suspected `Event.buffer` leak after 60 seconds. Upstream's `unbufferedEvents`
option opts an event out. Hucode extends the native-host list in
`src/vs/code/electron-main/app.ts` with the main and auxiliary window focus and
blur events, which have main-process consumers and may have no IPC subscriber.
Upstream edits the same list, so expect a conflict there and keep both sides'
entries. Terminal stream events are upstream's concern now:
`createLocalPtyChannel` in `src/vs/platform/terminal/common/localPtyChannel.ts`
carries that list, and Hucode's former `hucodeLazyEventService` is gone.

An `Event.buffer` warning in the startup smoke names the buffered event. Check
whether its emitter, the channel registration, and `event.ts` changed between
baselines before treating it as new.

**Electron request `webContentsId`.** The `vscode-file` and top-level webview
request filters in `src/vs/code/electron-main/app.ts` read an optional
`webContentsId` that Electron does not expose in the typed request details.
Hucode uses it to recognize a tracked hosted-workspace renderer. It supplements
the separately tracked renderer process id; if Electron stops providing it,
trust stays fail-closed and hosted resources can stop loading rather than an
untrusted request becoming allowed.

After an Electron or VS Code baseline upgrade, verify that the request details
still provide the originating hosted `webContentsId` and that
`isTrustedHostedWorkspaceRequest` continues to require either the tracked
process id or the tracked web-contents id. Do not replace that check with a
broader window or frame heuristic to preserve compatibility.

**Microsoft-only Electron fixes.** Microsoft product builds download Electron
from the private `electronArtifactFeed`; Hucode uses public Electron releases.
Upstream sometimes enables build steps that rely on fixes only that feed
carries. The packaged Node.js compile cache is one: public Electron appends the
uid to POSIX cache tags, so `build/lib/hucodeNodeCompileCache.ts` keeps
generation to Windows unless a feed is configured. When upstream widens
`shouldGenerateNodeCompileCache` or a similar gate, check it against public
Electron before trusting it. Only the release build exercises these steps;
ordinary compiles and CI do not.

### Release Build Drift

`build/hucode/release-build.ts` drives upstream's packaging tasks and validates
what they produce. Neither the replay nor Hucode CI tests that relationship:
the file has no upstream counterpart to conflict with, CI never packages the
app, and `hucodeReleaseBuild.test.ts` builds its own fixture of the packaged
layout, so it keeps passing after upstream changes the real one. In 1.150.0
upstream dropped Copilot's `@github/copilot` SDK and the step that created its
ripgrep shim. Local tests and CI passed, and every v0.0.105 app build then
failed because the release build still required that shim.

Review what upstream removed from packaging and from the shipped dependencies:

```sh
git diff upstream-<old-version>..upstream-<new-version> -- \
  build/gulpfile.vscode.ts build/gulpfile.vscode.linux.ts \
  build/gulpfile.vscode.win32.ts build/gulpfile.reh.ts \
  build/gulpfile.extensions.ts build/lib/copilot.ts build/lib/extensions.ts
git diff upstream-<old-version>..upstream-<new-version> -- \
  package.json remote/package.json extensions/copilot/package.json | \
  rg '^[-+]\s+"[^"]+": "[~^]?[0-9]+\.[0-9]'
```

For each removal, read the checks in `build/hucode/release-build.ts` and the
steps in `.github/workflows/hucode-release-build.yml` that depend on packaged
files. Do not rely on searching for the removed name: the shim check joined its
path from separate segments, so a search for `@github/copilot` misses it. When
a check changes, update the test fixture to match real packaged output.

This review only narrows the risk. The release workflow run in
[Final Checks](#final-checks) is the test.

### Triage Of Failing Tests

Do not classify a failing test as a pre-existing or environment-only artifact
without evidence. The compile pipeline itself can change between baselines
(for example, 1.126.0 switched dev compiles from full tsc emit to esbuild
transpile-only), so "the test and code are unchanged since the old baseline"
does not imply "the failure existed on the old baseline". Confirm the previous
series actually passed the same test under the same pipeline — old CI runs are
the cheapest evidence — before writing a failure off.

When an upstream-owned test fails on the new baseline, check whether upstream
already fixed it after the release tag, and backport that fix instead of
patching it independently:

```sh
gh api 'repos/microsoft/vscode/commits?path=<test-file>&since=<tag-date>' \
  --jq '.[] | .sha[0:10] + " " + (.commit.message | split("\n")[0])'
git cherry-pick -x <upstream-fix-sha>
```

Keep the backport as a standalone `(cherry picked from ...)` commit so the
next upgrade can recognize and drop it once the fix arrives with the baseline.

### Extension API Proposal Parity

Built `stable` products strip the declared API proposals of any non-built-in
extension that `product.json#extensionEnabledApiProposals` does not list. Code
OSS ships no list, so Hucode copies Microsoft's into
`build/hucode/extension-api-proposals.json`, and `hucode:prepare` merges it
into the generated product. A stale list breaks Microsoft extensions installed
from OpenVSX, such as GitHub Pull Requests, as soon as they adopt a proposal
the old list lacks. Re-sync it from the Microsoft release matching the new
baseline. The server archive carries the same map as the desktop app and is
platform-independent:

```sh
curl -fsSL "https://update.code.visualstudio.com/<new-version>/server-linux-x64/stable" | \
  tar -xzO vscode-server-linux-x64/product.json > /tmp/vscode-product.json
pnpm run hucode:sync-extension-api-proposals --product /tmp/vscode-product.json
```

The sync rejects a product whose `version` differs from root `package.json`,
and `hucode:validate` fails until the file's recorded `source.version` matches
the baseline. Commit the refreshed file with the upgrade.

For Hucode mixin validation:

```sh
pnpm run hucode:prepare
pnpm run hucode:validate
```

`hucode:validate` expects root `product.json` to remain upstream `Code - OSS`.
If it fails because root `product.json` is mixed to Hucode, treat that as local
generated runtime state, not source state to commit.

### Entrypoint And Runtime Smoke Checks

Compile success is not enough for forked workbench entrypoints. Side-effect
imports and service registrations can fail only when the Omni shell starts.

If the replay touches `omni.common.main.ts`, `omni.desktop.main.ts`,
`workbench.common.main.ts`, `workbench.desktop.main.ts`, or Omni/workbench HTML
entrypoints, explicitly check for entrypoint drift:

- Compare Omni Trusted Types policy directives with upstream
  `workbench.html` and `workbench-dev.html`.
- Audit new common-workbench imports for required side-effect service
  registrations. Prefer registering the minimal required service in Omni over
  importing broad contributions that Omni intentionally omits.
- Re-run the `Hucode Omni common entrypoint` and `Hucode Omni desktop
  entrypoints` build tests after entrypoint or CSP changes.

The build tests enforce import contracts for the forked entrypoints:
`omni.common.main.ts` tracks `workbench.common.main.ts`
(`hucodeOmniCommonEntrypoint.test.ts`), and `omni.desktop.main.ts` plus the
`omni.main.ts` bootstrap track `workbench.desktop.main.ts` and
`desktop.main.ts` (`hucodeOmniDesktopEntrypoint.test.ts`). When upstream adds
an import to one of those files, the matching test fails until the import is
mirrored into the Omni counterpart at the same relative position or added to
the test's documented-omissions map with a reason. Bootstrap imports usually
mean new service wiring (for example the 1.126.0 remote file-system proxy
registrations), so prefer mirroring over omitting; omitting is for
contributions Omni deliberately does not ship. When the test instead reports
an import that upstream removed, do not just delete it from Omni: find where
upstream now registers that service and mirror it. In 1.145.1 upstream stopped
importing `canonicalUriService.js` from `workbench.common.main.ts` because
`DesktopMain` and `BrowserMain` began constructing `CanonicalUriService`
directly; deleting the Omni import alone would have left Omni desktop without
`ICanonicalUriService`. Import-contract tests do not
prove service construction, aliases, lifecycle registration, or ordering.
Compilation can also pass when upstream adds optional constructor arguments or
a later contribution resolves a missing service through dependency injection.
Treat this diff as a semantic checklist rather than a skim:

```sh
git diff upstream-<old-version>..upstream-<new-version> -- \
  src/vs/workbench/electron-browser/desktop.main.ts
```

For every upstream wiring change, decide whether Omni must mirror it and verify
the result with runtime evidence.

After `pnpm run hucode:compile`, run a short Omni startup smoke with inherited
extension-host environment cleared:

```sh
env -u ELECTRON_RUN_AS_NODE \
	-u VSCODE_CODE_CACHE_PATH \
	-u VSCODE_CRASH_REPORTER_PROCESS_TYPE \
	-u VSCODE_CWD \
	-u VSCODE_ESM_ENTRYPOINT \
	-u VSCODE_HANDLES_UNCAUGHT_ERRORS \
	-u VSCODE_IPC_HOOK \
	-u VSCODE_NLS_CONFIG \
	-u VSCODE_PID \
	pnpm run hucode:run
```

Let startup settle, then stop the dev app. Inspect the startup log for
runtime-only failures such as Trusted Types policy errors, `NOT registered`
service errors, `Cannot instantiate named customer`, and `Missing proxy
instance`. Extension deprecation warnings and managed-account fallback messages
are not upgrade blockers by themselves, but do not ignore new `ERR` lines
without tracing them.

On a headless Linux host, read
[Host Environment Recovery](references/host-environment.md) for the bounded
launch command and its acceptance criteria.

Run the full Linux Omni lifecycle smoke when desktop bootstrap or service wiring
changed, or when the short smoke found a runtime error that required a fix:

```sh
dbus-run-session -- xvfb-run -a \
  pnpm run hucode:smoke:linux-omni \
  --executable ./scripts/hucode.sh \
  --timeout-ms 300000
```

That form assumes a root-owned `chrome-sandbox`, which only CI prepares. For a
local run against the dev Electron, read
[Host Environment Recovery](references/host-environment.md).

## Version And Release Metadata

Keep VS Code's root `version` aligned with upstream. Do not bump Hucode's own
release version as part of the VS Code upgrade. Hucode release version bumps
should happen later, after the upgraded branch has been manually tested and is
ready for release.

```text
build/hucode/mixin/stable/product.json
```

Use `hucodeVersion` only for Hucode patch releases. After bumping it, ensure
`build/hucode/validate-mixin.js` validates against the source overlay value
rather than a stale hardcoded version.

Instead of a version bump, add a `.changes` fragment for the underlying VS Code
baseline upgrade, such as:

```text
.changes/upgrade-vscode-1-122-0.md
```

The first non-empty line should be a Conventional Commit header matching the
eventual PR title, for example:

```text
feat(deps): upgrade VS Code baseline to 1.122.0
```

If a PR number already exists, the numbered fragment form is also valid:
`.changes/<pr-number>-upgrade-vscode-1-122-0.md`.

When the user has authorized publication, push the completed series only after
the replayed Hucode patch stack, compatibility fixes, validation updates, and
baseline `.changes` fragment are all committed:

```sh
git push -u origin series-<new-version>
```

Do not move the GitHub default branch yet. CI must validate the exact pushed
head first.

## Final Checks

Before handing off:

```sh
git status --short --branch
git log --oneline upstream-<new-version>..series-<new-version>
node -e "const p=require('./package.json'); const h=require('./build/hucode/mixin/stable/product.json'); console.log({ vscode:p.version, hucode:h.hucodeVersion })"
```

After pushing, find the `Hucode CI` run whose `headSha` equals
`git rev-parse HEAD`; do not assume the newest run is the right one. Watch that
run with `gh run watch <run-id> -R jimeh/hucode --exit-status`, then read it
back and verify both the head SHA and successful conclusion. CI is not
redundant with local validation: upstream can move CI-relevant behavior between
baselines, and a green local run does not prove the workflow-level assumptions
still hold.

```sh
SERIES_HEAD=$(git rev-parse HEAD)
gh run list -R jimeh/hucode \
  --workflow 'Hucode CI' \
  --branch series-<new-version> \
  --event push \
  --json databaseId,headSha,status,conclusion
gh run watch <matching-run-id> -R jimeh/hucode --exit-status
gh run view <matching-run-id> -R jimeh/hucode \
  --json headSha,conclusion
```

The selected run's `headSha` must equal `$SERIES_HEAD`.

Hucode CI does not package the app, so also run the release workflow on the
pushed series. It builds and packages every target, signs the macOS builds, and
smoke-tests the Linux packages. A `workflow_dispatch` run skips the publish and
update-service jobs. Allow at least an hour:

```sh
gh workflow run hucode-release-build.yml -R jimeh/hucode \
  --ref series-<new-version>
gh run list -R jimeh/hucode \
  --workflow hucode-release-build.yml \
  --branch series-<new-version> \
  --event workflow_dispatch \
  --json databaseId,headSha,status,conclusion
```

Require a successful conclusion on `$SERIES_HEAD`. If only documentation
changed after the tested commit, the earlier run still counts; name the commit
it tested. Starting this run is part of validating a published series, but ask
first if the user authorized only local work. Until it passes, do not describe
the upgrade as ready to release, and do not create the release tag: the tag
build would be the first test of packaging on the new baseline.

A passing run does not show how close a target is to its memory limit. The
desktop bundle grows with upstream: on 1.151.1 this run passed, then the
v0.0.107 tag build failed twice on darwin-arm64, although only release metadata
had changed. If an app build fails, look in its log for
`JavaScript heap out of memory` after the `[bundle]` line for `out-vscode-min`.
The limit is `--max-old-space-size` in `NODE_OPTIONS` on the "Build release app"
step of `.github/workflows/hucode-release-build.yml`. The bundle runs in a child
Node process, so the heap flag on the `gulp` script in `package.json` does not
reach it. Raise the limit instead of rerunning until a build passes.

For a published upgrade intended to become the active development line, move
the GitHub default branch only after exact-head CI passes and both required
remote refs match the intended local commits:

```sh
TARGET_HEAD=$(git rev-parse <new-version>)
UPSTREAM_HEAD=$(git rev-parse upstream-<new-version>)
SERIES_HEAD=$(git rev-parse series-<new-version>)
CI_HEAD=$(gh run view <matching-run-id> -R jimeh/hucode \
  --json headSha,conclusion \
  --jq 'select(.conclusion == "success") | .headSha')
ORIGIN_UPSTREAM_HEAD=$(git ls-remote --exit-code --heads origin \
  refs/heads/upstream-<new-version> | cut -f1)
ORIGIN_SERIES_HEAD=$(git ls-remote --exit-code --heads origin \
  refs/heads/series-<new-version> | cut -f1)

test "$TARGET_HEAD" = "$UPSTREAM_HEAD"
test "$UPSTREAM_HEAD" = "$ORIGIN_UPSTREAM_HEAD"
test "$SERIES_HEAD" = "$ORIGIN_SERIES_HEAD"
test "$SERIES_HEAD" = "$CI_HEAD"
```

The upstream branch's initial push and any repair push remain external
mutations that require user authorization. If either remote ref is absent or
mismatched and publication has not been authorized, stop and ask rather than
inferring push authority.

After all four comparisons pass, change the default branch and refresh the
local remote HEAD:

```sh
gh api --method PATCH repos/jimeh/hucode \
  -f default_branch=series-<new-version>
gh repo view jimeh/hucode --json defaultBranchRef
git remote set-head origin -a
git symbolic-ref --short refs/remotes/origin/HEAD
```

Stop before changing the default branch if the matching run is absent, still
running, or unsuccessful, or if either required remote ref is absent or points
at the wrong commit.

Report:

- New upstream and series branch names.
- Whether both branches were pushed to `origin`.
- Replay source branch and commit count. The replay branch normally remains
  local unless the user explicitly asks to publish it.
- Conflict areas and important decisions.
- Validation commands and outcomes.
- Exact-head Hucode CI run and whether the GitHub default branch and
  `origin/HEAD` moved to the new series.
- The release workflow run, the commit it tested, and its result. If it was not
  run, say that release packaging is untested on the new baseline.
- Any remaining dirty generated mixin state that was deliberately left alone.
  `hucode:prepare`, `hucode:compile`, and launch workflows can dirty root
  `product.json` and `resources/darwin/*`; distinguish that generated runtime
  state from source edits and do not push it as part of the upgraded series.
