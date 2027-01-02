# Hucode Agent Instructions

These instructions capture Hucode-specific conventions and gotchas. Read this
file before changing Hucode code, Hucode docs, Hucode build scripts, or shared
VS Code code that Hucode customizes.

Use the shorter guides for orientation before loading subsystem detail:

- [Development](development.md) for setup, commands, and routine validation
- [Omni](omni.md) for the user-visible project and lifecycle model
- [Architecture](architecture.md) for runtime ownership and invariants
- [Repository Strategy](repo-strategy.md) for branch and upgrade policy
- [Release Guide](release.md) for versions, assets, signing, and updates

The rules below are deliberately operational and specific. They supplement the
human-facing guides rather than replacing them.

## Product Identity And Release Overlay

- Hucode's current tree does not require Git LFS. Older reachable commits may
  still contain upstream Copilot simulation cache LFS pointers; publishing or
  replaying that history to a new remote can require the corresponding LFS
  objects unless the history is rewritten first.
- Hucode product identity is applied through the tracked overlay under
  `build/hucode/mixin/stable/` and staged into the working tree only for
  Hucode-specific wrapper commands. Keep root `product.json` as upstream OSS.
- Hucode macOS app icons are sourced from `build/hucode/icons/darwin/` and
  generated into the stable mixin overlay. Keep `resources/darwin/code.icns`
  upstream OSS; run `pnpm run hucode:generate-icons` to refresh Hucode
  `code.icns`, `Assets.car`, serve-web icons, and Linux PNG/XPM assets. The
  legacy-inset `code.icns` comes from `actool`'s generated compatibility ICNS.
  On non-macOS hosts, use `pnpm run hucode:generate-server-icons` and
  `pnpm run hucode:generate-linux-icons` to refresh derived assets from the
  tracked Hucode `code.icns`.
- Hucode's app release version lives in the overlay as `hucodeVersion`. Keep
  upstream `version` for VS Code compatibility and extension checks.
- Hucode update responses use `productVersion` for the underlying VS Code
  compatibility version and `hucodeVersion` for the app release version. macOS
  Squirrel update events can drop extra update JSON fields and report the feed
  `name` as `productVersion`, so keep Hucode-specific update display/merge
  behavior in
  `src/vs/platform/update/common/hucodeUpdateVersion.ts`.
- Hucode uses OpenVSX for its extension gallery. OpenVSX `VsixSignature`
  archives are not valid Microsoft `vsce-sign` signatures; release builds need
  `node-ovsx-sign` available in production dependencies to verify them.
- Keep `builtInExtensionsSource` set to `github` in the Hucode product mixin.
  Upstream pins built-in extension checksums to its GitHub release artifacts;
  OpenVSX remains the gallery for user-installed extensions.
- Proposed API access for non-built-in extensions comes from Microsoft's
  `extensionEnabledApiProposals` allowlist, tracked in
  `build/hucode/extension-api-proposals.json` and merged by `hucode:prepare`.
  Do not define that key in the mixin `product.json`. Re-sync the file for each
  VS Code baseline; `hucode:validate` rejects a file from another release.
  A listed extension gets exactly its listed proposals, even in source runs or
  with `--enable-proposed-api`, so a proposal it adopts after the synced
  release stays blocked until the next sync. Only extension development mode
  also grants the extra valid proposals the extension declares.

## Local Workflow

- `pnpm run hucode:prepare` generates the Hucode mixin overlay.
- `pnpm run hucode:validate` verifies the Hucode mixin and generated output.
- `pnpm run hucode:prepare-release --version <version>` consumes
  `.changes/*.md` fragments, updates `CHANGELOG.md`, and bumps
  `build/hucode/mixin/stable/product.json` `hucodeVersion`.
- `pnpm run hucode:run` prepares the Hucode mixin overlay and launches existing
  compiled output.
- `pnpm run hucode:web` prepares the Hucode mixin overlay and launches the
  local serve-web development server from existing compiled output.
- Run `pnpm run hucode:watch` for incremental rebuilds while developing, or
  `pnpm run hucode:compile` before launch for a full one-shot rebuild.
- Do not run `pnpm run hucode:prepare` or `pnpm run hucode:validate` concurrently
  with `pnpm run test-build-scripts`. The mixin tests share
  `.build/distro/mixin/stable/` and can expose partially written output.
- `pnpm run hucode:compile` must build the client, built-in extension outputs,
  extension media, and Copilot. Using only `transpile-client` cleans `out/` but
  leaves files like `extensions/git-base/out/extension.js` and `codicon.ttf`
  missing. Copilot compiles outside the mixin wrapper, in parallel with the
  gulp tasks in `hucode:compile-core`, because its bundle does not read
  Hucode product data. Hucode CI unit and Omni smoke jobs call
  `hucode:compile-core` directly and run without Copilot.
- When launching `pnpm run hucode:run` from an integrated Hucode extension-host
  terminal, clear inherited Electron/VS Code process env such as
  `ELECTRON_RUN_AS_NODE` and `VSCODE_ESM_ENTRYPOINT`; otherwise the app binary
  can run as Node and fail before the Electron main process starts.
- The generic Code OSS launch helper invokes `scripts/code.sh` against the
  upstream root product. If `.build/electron` contains a Hucode-branded runtime,
  use the mixin-aware `scripts/hucode.sh` with the helper's isolated profile and
  debug arguments; otherwise `code.sh` looks for a missing `code-oss` binary.

## Code Documentation

- Add concise JSDoc for new Hucode-owned exported functions, interfaces, enums,
  and classes, especially when extracting helpers out of upstream-heavy files.
  Keep comments focused on behavior and contracts so automated docstring review
  checks do not flag avoidable omissions.

## Copyright Attribution

- Follow [Copyright Policy](copyright.md) for every new or copied file.
- Preserve Microsoft's notice in inherited Code OSS files.
- Use the Hucode contributors notice for original Hucode source files.
- Use both notices when a new file materially copies or adapts Code OSS.
- Do not infer Microsoft ownership from VS Code APIs, interfaces, architecture,
  paths, or formatting conventions alone.
- Formats without a practical inline notice rely on the repository-level
  attribution in `LICENSE.txt`.
- Header syntax is defined in `build/hucode/copyright-headers.ts` and consumed
  by hygiene and `eslint.config.js`; update the shared definitions and focused
  header tests together.

## Upstream Patch Boundaries And Tests

- VS Code commit `17d3b86b9361cba49d8d0238787d9aa590e657ca` is backported
  to bound concurrent webview host-resource response bodies and cancel
  transferable streams (microsoft/vscode#326272). Hucode additionally enables
  both behaviors for the `browser` platform to protect `hucode serve-web`; see
  jimeh/hucode#83 and microsoft/vscode#319468. When upgrading to a VS Code
  baseline that contains the upstream commit, drop the standalone backport but
  preserve Hucode's browser enablement and regression tests unless upstream has
  generalized the behavior beyond Electron.
- Keep upstream VS Code files as thin integration points for Hucode behavior.
  When extracting Hucode behavior out of an upstream-owned file, move the
  decision-making and error/result mapping into Hucode-owned helpers, services,
  or clearly named `hucode*` companions, leaving the upstream file with imports,
  service injection, feature checks, and delegation calls only where practical.
- Prefer `src/vs/hucode/` for Hucode-owned logic when layer rules allow it. If
  VS Code import restrictions block a `src/vs/hucode/` dependency, place a
  clearly named `hucode*` companion beside the upstream integration point and
  keep the upstream patch small.
- Preserve or improve focused test coverage when moving behavior. Put tests
  near the code they exercise: `src/vs/hucode/test/...` for Hucode-owned modules
  under `src/vs/hucode/`, and the matching subsystem's `test/...` tree for
  layer-compatible `hucode*` companion files.
- Prefer new Hucode-named test files for Hucode-specific coverage instead of
  adding tests to existing upstream VS Code test files. Use names such as
  `hucode*.test.ts` and keep upstream test files unchanged unless the test is a
  narrow integration assertion that depends heavily on upstream fixtures.
- For Hucode behavior changes, assume tests are required unless they are not
  practical or would be lower value than manual verification. Before finalizing
  or committing, inspect nearby test suites and either add focused automated
  coverage for new state, command, routing, persistence, or lifecycle behavior,
  or explicitly state why no reasonable automated coverage was added.
- For Omni shell and resident-workbench changes, prefer stable coverage
  boundaries over brittle DOM assertions: main-process controller state tests,
  command routing/forwarding tests, then browser component/DOM tests only when
  the behavior cannot be covered at a lower layer. Cover empty-window,
  no-workbench, last-workbench close/unload/crash, command-palette, keybinding,
  and context-key transitions when touched.
- Resident Omni hosted-workbench visibility is reconciled centrally in
  `ResidentHostedWorkspacesController`. Keep the invariant that only the active,
  requested-visible, non-occluded live hosted workbench may be attached and
  visible; owned integrated browser views must be hidden before their host is
  detached and shown only after the host is attached.
- When splitting an upstream patch, keep high-level integration tests in the
  upstream subsystem focused on verifier/adapter selection and routing, and move
  detailed Hucode behavior tests with the extracted Hucode helper.
- `pnpm run test-node --run <file>` accepts one test file per invocation.
  Run focused Node tests separately; extra positional paths are passed through
  to Mocha and can load from `src/` instead of compiled `out/`.

## CI Workflow

- Hucode PR titles must use Conventional Commit format with commitlint's
  conventional types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`,
  `refactor`, `revert`, `style`, or `test`.
- Before opening or updating a Hucode PR titled with `feat`, `fix`, `perf`,
  `revert`, or a breaking `!` marker, add the matching `.changes` fragment in
  the same branch. Do this even for small fixes; the changelog CI enforces it.
- For PRs titled with `feat`, `fix`, `perf`, `revert`, or any breaking `!`
  marker, add a matching `.changes/<pr-number>-<slug>.md` fragment. Hidden
  types such as `build`, `chore`, `ci`, `docs`, `refactor`, `style`, and
  `test` may still add a fragment when the change should appear in release
  notes. The fragment's first non-empty line must match the PR title's type,
  scope, breaking marker, and subject. Do not invent a PR number; if the PR does
  not exist yet, use an unnumbered `.changes/<slug>.md` fragment and rename it
  later only if a numbered fragment is desired.
- Hucode GitHub Actions should use only standard GitHub-hosted runner labels by
  default. Do not reintroduce upstream VS Code self-hosted `1ES.Pool` runners or
  larger macOS runners such as `macos-14-xlarge` unless the cost and need are
  explicitly accepted.
- Keep disabled upstream VS Code workflows in `.github/workflows.disabled/`
  with their contents unchanged where practical. Only Hucode-owned workflows
  should live in `.github/workflows/` by default.
- Keep PR CI Hucode-focused: product mixin validation, compile/hygiene/lint/type
  gates, Node unit tests, and targeted Hucode Electron tests. Treat full
  upstream VS Code electron/browser/remote/integration/smoke matrices as a
  separate deliberate decision, not the default fork baseline.
- `.github/workflows/hucode-windows-serve-web.yml` runs the serve-web Omni smoke
  on a Windows server, only when files in its `paths` list change. Extend that
  list when code elsewhere starts to handle the server's folder paths. Do not
  make it a required check: a pull request that the filter skips would wait for
  it forever. An Ubuntu job packages the server with the release build's gulp
  task, and the Windows job adds the native modules, which it installs from
  `remote/`. No published release is involved, so an upgrade needs no change.
- When adding, moving, or modifying Hucode-specific tests, update
  `.github/workflows/hucode-ci.yml` so the relevant Node/common and
  Electron/browser tests run in CI. Keep tests in the runner environment they
  expect; for example, Node-only path/env tests should stay in `pnpm run
  test-node`, while Electron-main/browser tests should stay in the targeted
  `scripts/test.sh` pass.
- Hucode warms Linux x64 `node_modules` archives through
  `.github/workflows/hucode-node-modules-cache.yml` on trusted branch pushes or
  manual dispatch. PR CI should restore those archives but not save them; keep
  cache writes out of untrusted pull-request execution.
- Hucode release packaging keeps upstream app output directories such as
  `../VSCode-linux-x64` in place by default so follow-on gulp packaging tasks
  can build archives, DMGs, DEB, RPM, and setup artifacts. Use
  `--move-to-dist` only for local build commands that should relocate the app
  directory into the configured output directory, `dist/` by default.
- `build/hucode/release-build.ts --phase build` creates the final unsigned app
  output under `../VSCode-<platform>-<arch>`. This phase must include every app
  payload mutation needed before packaging, including Copilot target ripgrep
  shims and the Hucode Rust CLI. `--phase package` consumes that existing app
  output and must not rebuild or mutate the app payload before signing or
  producing release assets. Do not combine `--phase build` with
  `--move-to-dist`; package phase expects the app output to stay in its upstream
  `../VSCode-<platform>-<arch>` handoff location. The default `--phase all`
  preserves the combined local flow.
- Keep `build/hucode/release-build.ts` as TypeScript without a parallel
  hand-written `.d.ts`; `cd build && pnpm run typecheck` should validate its
  exported helpers directly.
- Hucode local release packaging strips source maps by default by running the
  upstream gulp build with `GITHUB_WORKSPACE` set for that subprocess. Pass
  `--include-source-maps` to `build/hucode/release-build.ts` only when a local
  package needs debuggable bundled source maps.
- For release app size work, read
  [Release Build Size Analysis](archive/release-build-size-analysis.md).
  Upstream VS
  Code strips core source maps in CI and prunes production `node_modules`
  through `.moduleignore`. Since VS Code 1.148.0 every platform build packages
  Copilot from source with upstream's `compile-copilot-extension-build` task,
  which keeps only the files that Copilot's `.vscodeignore` selects; upstream
  removed Copilot's `package` script and the separately built VSIX with it.
  `build/hucode/release-build.ts` runs that task in CI and locally alike, then
  checks that the packaged extension contains the entry point its manifest
  names. Since VS Code 1.150.0 the extension has no `@github/copilot` SDK or
  target-specific ripgrep shim.
- Hucode CI does not package the app, and `hucodeReleaseBuild.test.ts` checks
  `build/hucode/release-build.ts` against a fixture rather than real output.
  After a VS Code baseline upgrade, or a change to release packaging, run the
  `Hucode release build` workflow on the branch with `workflow_dispatch` before
  tagging a release. That run builds and packages every target without
  publishing. For v0.0.105 the tag build was the first packaging run on VS Code
  1.150.0, and it failed on a check for a file upstream had removed.
- Hucode release CI runs `build/hucode/release-size-report.js` after packaging
  each target. The report writes JSON and Markdown into the release artifact
  directory, appends the Markdown to the GitHub step summary, and currently
  warns when `extensions/copilot/node_modules` exceeds `100 MiB`. Treat this as
  a guardrail baseline until post-VSIX release artifacts establish tighter
  thresholds.
- Hucode release packaging must mix the Rust CLI into desktop outputs before
  archives, DMGs, DEB, RPM, or Windows setup artifacts are produced. Linux
  dependency generation expects `bin/<tunnelApplicationName>` to exist in
  `../VSCode-linux-*`. Hucode's Linux DEB/RPM prepare tasks run upstream
  dependency generation in warn-only mode because the added CLI can change the
  generated package dependencies; the generated dependency list is still used in
  the package metadata. The release wrapper patches generated DEB/RPM metadata
  after upstream prepare tasks so package versions come from Hucode's
  `hucodeVersion`, not upstream VS Code's `package.json` version.
- Standalone CLI release archives are packaged from the CLI already mixed into
  the assembled desktop output, not from a second Cargo build during packaging.
  Archives contain exactly one root executable named `hucode` or `hucode.exe`;
  Linux uses `.tar.gz`, while macOS and Windows use ZIP.
- Hucode macOS release builds must compile the Rust CLI against the downloaded
  `@vscode/openssl-prebuilt` macOS libraries. Do not let `hucode-tunnel` link
  Homebrew OpenSSL from `/opt/homebrew` or `/usr/local`; hardened runtime rejects
  those unsigned external dylibs inside the signed app.
- Hucode release builds publish platform-specific
  `hucode-server-<platform>-<arch>-web.zip` archives for macOS, Linux, and
  Windows x64/arm64. These archives are consumed by `hucode serve-web` via the
  `hucode-updates` update service and are built in the app-build job while the
  minified server-web inputs are available. Linux armhf has an embedded CLI
  build but no standalone CLI or server-web archive because Node.js no longer
  supports arm32.
- `hucode serve-web` starts the downloaded server through the Rust CLI's
  `tunnelServerQualities` product metadata. Keep that map aligned with
  `serverApplicationName`; otherwise the CLI can download a valid archive and
  then try to spawn the upstream `code-server-oss` entrypoint.
- The server-web archive build must stage the Hucode product mixin while
  running the `vscode-reh-web-*-min-ci` gulp task. If it packages root
  `product.json` as Code OSS while the browser bundle uses Hucode product
  metadata, `/stable-<commit>/vscode-remote-resource` requests can 404 even
  when the files exist in the extracted archive.
- Stable and insider Windows app builds expect per-arch `win32ContextMenu`
  CLSIDs in the generated product config for AppX manifest generation. Keep
  those Hucode-specific CLSIDs in `build/hucode/mixin/stable/product.json`.
- Windows release app builds run upstream `patchWin32DependenciesTask`, which
  shells out to `signtool.exe` to strip invalidated Authenticode signatures
  before `rcedit`. GitHub-hosted Windows runners can have the Windows SDK
  installed without SDK tools on PATH, so release CI must add the SDK tools
  directory before `build/hucode/release-build.ts --phase build`.
- Stable and insider Windows release app artifacts need the AppX sidecar created
  in the app-build job before upload. Run
  `node build/win32/explorer-dll-fetcher.ts .build/win32/appx` before the build
  so the Explorer command DLL is copied into the app output, then run `makeappx
  pack` against `../VSCode-win32-*/appx/manifest` after the build and remove the
  raw manifest directory before the app tarball is uploaded.
- Hucode's macOS DMG volume title comes from the overlay field
  `darwinDmgTitle`. Keep the field in the Hucode product mixin rather than
  changing upstream VS Code's stable/insider/exploration title defaults.
- Hucode macOS release signing is enabled with
  `build/hucode/release-build.ts --sign`. Signing must happen after every app
  payload mutation, including Copilot packaging, target-specific ripgrep
  shims, native modules, resources, and the mixed-in Rust CLI. Release CI ships
  macOS DMGs for manual installs and ZIPs for Squirrel.Mac auto-updates. For
  DMGs, create the DMG from the signed app before app notarization/stapling,
  sign the DMG, notarize the DMG, then staple and validate the DMG. For ZIP
  artifacts, notarize a temporary app ZIP, staple the app, then create the
  public ZIP from the stapled app. Package the standalone CLI from the signed
  app payload and submit its ZIP separately for notarization.
- Hucode's `darwin-x64` release app build uses the Intel macOS runner, but its
  package job should run on the standard arm64 `macos-15` runner. GitHub-hosted
  Intel macOS runners have repeatedly hung in `codesign --timestamp` while
  signing the x64 DMG; package phase consumes the prebuilt app artifact and
  does not need to execute target-architecture binaries.
- macOS signing CI must make the temporary signing keychain the default user
  keychain and the active user keychain search list before running
  `@electron/osx-sign`; matching upstream VS Code's keychain setup avoids
  `codesign` failures even when `security find-identity` sees the imported
  Developer ID identity. Keep that behavior behind `--signing-mode ci`; the
  default `--signing-mode local` must use the caller's existing keychain search
  list and must not change the default keychain or search list.
- `@electron/osx-sign` treats binary-looking `.wasm` files as signing
  candidates. Keep WebAssembly payloads ignored during macOS signing; they are
  not Mach-O code and cannot be signed by `codesign`.
- Hucode release CI signs macOS tag builds by default and also signs manual
  `workflow_dispatch` builds unless the dispatch input disables signing. The
  required GitHub secrets are `APPLE_NOTARIZATION_KEY_P8_BASE64`,
  `MACOS_DEVELOPER_ID_APPLICATION_P12_BASE64`, and
  `MACOS_DEVELOPER_ID_APPLICATION_P12_PASSWORD`; the required GitHub variables
  are `APPLE_NOTARIZATION_ISSUER_ID`, `APPLE_NOTARIZATION_KEY_ID`, and
  `APPLE_TEAM_ID`.
- Hucode release CI publishes GitHub Releases from tag builds and uses the
  matching `CHANGELOG.md` version section as release notes. Public assets
  include macOS desktop DMG/ZIP files, Linux x64/arm64 desktop ZIP/DEB/RPM
  files, and standalone CLI and server-web archives for macOS, Linux, and
  Windows x64/arm64. Linux armhf and Windows desktop packages remain workflow
  artifacts rather than public release assets. Keep the required asset contract
  and checksums in `build/hucode/release-assets.ts`.
- Release publication consumes dedicated public-package and server-web
  artifacts, not every workflow artifact or a duplicate payload staging tree.
  Hash source files with bounded streaming, keep the release in draft state
  while uploading, and publish only after the remote asset names exactly match
  the required contract.
- Hucode stable builds use `https://updates.hucode.dev` as the built-in update
  feed. Keep `quality`, `updateUrl`, `downloadUrl`,
  `hucodeReleaseNotesUrlTemplate`, and `releaseNotesUrl` in the Hucode product
  mixin and covered by `pnpm run hucode:validate`; the updater disables itself
  without `updateUrl`, `commit`, and product quality.
- Hucode macOS DMGs are manual install assets. ZIPs are the Squirrel.Mac
  auto-update assets returned by the update service. Builds released before the
  product mixin includes `updateUrl` cannot discover updates automatically.
- Hucode Linux desktop updates are notification-only. The update action must
  open the latest GitHub Release for manual package selection and must not infer
  the installed package format or install an update automatically.
- After publishing GitHub Release assets, release CI must trigger
  `jimeh/hucode-updates` with repository dispatch event
  `hucode-release-published` so update metadata is refreshed for older commits.
- Do not add upstream `build/darwin/patch-dmg.py` to Hucode release packaging
  unless a Hucode `disk.icns` volume icon exists. The script only injects a
  custom Finder volume icon into an already-created DMG; it is unrelated to app
  signing or notarization and must run before DMG signing if ever enabled.
- Hucode's release wrapper cleans `.build/extensions` directly before its
  build steps. Upstream defines `clean-extensions-build` as an internal task
  object but does not register it as a public gulp task.
- The wrapper also runs `build/hucode/esbuild-bundle.js` directly instead of
  invoking `esbuild-bundle-<platform>-<arch>-min`; those esbuild bundle tasks
  are internal task objects, not public gulp tasks. The script bundles the
  server-web sources too, which the release workflow's
  `vscode-reh-web-*-min-ci` packaging step expects to find already built.
- The public `@vscode/openssl-prebuilt` package extracts libraries under
  `out/<arch>/`, so Linux and Windows release CI must export OpenSSL paths from
  that nested directory before building the Rust CLI. Windows uses the
  `*-windows-static` prebuilt directories, sets `OPENSSL_STATIC=1`, and builds
  the standalone CLI with a static CRT plus the matching x64/arm64 control-flow
  guard flags from upstream's CLI pipeline. Do not add Ubuntu's `armhf` foreign
  architecture for the armhf release job; the cross-compiler packages install
  without it, and Noble's default security apt source does not serve armhf
  indexes.
- VS Code's downloaded Linux sysroot toolchains are x64-hosted. They are useful
  for x64 and armhf release builds on x64 runners, but native arm64 GitHub
  runners cannot execute the arm64 sysroot compiler binary. Build the GNU
  arm64 CLI in the dedicated x64-hosted cross-build job, verify that it requires
  no newer than GLIBC 2.28, then pass it to the x64-hosted arm64 app cross-build
  through `--prebuilt-cli`. That app build runs on `ubuntu-latest` and uses QEMU
  for CLI smoke tests. Linux server-web archives must pass the matching GLIBC
  and GLIBCXX runtime-requirements audit before upload.
- Before sourcing `build/azure-pipelines/linux/setup-env.sh` in a clean release
  job, install the `build/` package dependencies. The Linux x64 setup invokes
  `build/linux/libcxx-fetcher.ts`, which imports packages such as `debug` from
  `build/node_modules` before the root `pnpm install` can install them.
- GitHub's macOS release runners execute `shell: bash` steps with Bash 3.2.
  Under `set -u`, expanding an empty array raises an unbound-variable error, so
  construct commands with optional arguments using `set --` and `"$@"`.
- The initial Hucode CI baseline intentionally omits `tsec-compile-check`.
  Existing Omni import-map bootstrap code trips VS Code's Trusted Types tsec
  rules; re-enable this gate only after that code has been reviewed, fixed, or
  explicitly exempted.
- Hucode CI splits core compile into `Core Compile Checks` and separate
  desktop, server, and server-web bundle jobs through `build/hucode/core-ci.ts`.
  Keep that orchestration in Hucode-owned workflow/script files; running those
  bundles in parallel inside one GitHub-hosted Linux runner can exhaust runner
  resources and surface as a generic "operation was canceled" failure.
- Keep the Architecture Checks job's 8 GB `NODE_OPTIONS` allowance. The
  aggregate `valid-layers-check` graph can exhaust V8's default 4 GB heap on
  GitHub runners even when the exact command passes locally.
- The split bundle jobs intentionally prepare bundle inputs on each runner
  instead of consuming a prep artifact. `build/next/index.ts bundle` reads
  source-tree-generated inputs such as `src/.../codicon.ttf` in addition to
  `.build/extensions`, so cross-runner artifact boundaries are easy to make
  incomplete.
- Linux Electron tests on GitHub-hosted runners need Chromium sandbox setup:
  enable unprivileged user namespaces for Ubuntu runners, install
  `bubblewrap`/`socat`, set `.build/electron/chrome-sandbox` to root-owned
  mode `4755`, and run `scripts/test.sh` with `VSCODE_SKIP_PRELAUNCH=1` so the
  prelaunch step does not replace the prepared sandbox binary.
- GitHub-hosted macOS runners use Homebrew Python as an externally managed
  environment. Direct `python3 -m pip install --user ...` calls can fail with
  PEP 668; use `--break-system-packages` with `--user` for runner-local build
  tool installs, or use a dedicated Python environment.

## Omni Shell Boundaries

- Keep upstream VS Code files as thin integration points for Hucode behavior.
  If a Hucode change needs substantial logic, put that logic in a Hucode-owned
  file under `src/vs/hucode/` where layering allows it. If VS Code layer rules
  block importing `src/vs/hucode/`, use a nearby companion file with an explicit
  `hucode*` name and keep the upstream file change to minimal wiring such as an
  import, service injection, and a delegation call.
- Hucode macOS desktop workbenches default `window.menuStyle` to `native`
  through `src/vs/workbench/electron-browser/hucodeConfiguration.contribution.ts`.
  Hosted Omni workbenches boot the standard desktop bundle, so keep this
  contribution imported from `workbench.desktop.main.ts` as well as Omni.
- Omni windows cannot be implemented as a normal workbench contribution overlay.
  They need their own renderer entrypoint and shell bootstrap, otherwise the
  standard workbench still renders underneath any custom DOM.
- Omni windows also must not import `sessions.desktop.main.ts` wholesale. If
  they need the sessions shell layout, wire only the required shell pieces and
  explicitly override `IPaneCompositePartService`.
- Omni shell should stay close to a real workbench window bootstrap.
  Suppressing unsupported shell affordances like Settings belongs at the
  command/menu/keybinding layer, not by replacing core window, layout, or
  editor services with shell-only stubs.
- The Omni shell now owns its forked workbench and pane parts under
  `src/vs/hucode/browser/`. When changing Omni titlebar/sidebar/panel layout,
  prefer the Hucode-local shell files over the sessions equivalents.
- Omni should not depend on `src/vs/sessions/browser/*` shell files anymore.
  If a change still needs sessions code, prefer shared services/context keys or
  fork the UI piece into `src/vs/hucode/browser/` instead of layering CSS hacks
  onto the sessions shell.
- The Omni right-hand workspace surface should be a dedicated Hucode `Part`,
  not a `ViewContainerLocation.ChatBar` pane-composite. Reusing the chatbar
  scaffold leaks sessions/chat title menus and secondary-sidebar affordances
  into the Omni shell.
- Omni shell controls that need to appear beside the macOS traffic lights
  should be anchored in the sidebar title toolbar, not a body-level overlay or
  the right-hand titlebar part. The top-left traffic-light strip behaves
  differently enough that floating controls there are brittle.
- The Omni Projects sidebar should keep a real minimum width. Letting it shrink
  too far effectively hides it and strands the macOS traffic-light area.

## Learnings

- Registering a Hucode configuration node does not create a top-level Settings
  category. The Settings table of contents in
  `src/vs/workbench/contrib/preferences/browser/settingsLayout.ts` is static;
  keep its `hucode.*` entry when adding Hucode settings.
- In a clean worktree, run `pnpm run hucode:prepare` before
  `pnpm run hucode:validate`. Validation reads generated files under
  `.build/distro/mixin/stable/`, so prepare must run first.
- Avoid replacing GitHub's `hashFiles('.build/packagelockhash')` cache key with
  a shell hash. The values differ, so shared setup actions must use the same
  `hashFiles()` expression as the node_modules cache warmer or PR CI will miss
  warmed caches.
- Keep heavyweight CI gates as separate workflow jobs or steps. Running
  `core-ci`, `hygiene`, eslint, and TypeScript checks in one parallel
  `npm-run-all2` step can leave GitHub Actions showing only a generic
  cancellation line and hide the failing check. In Hucode CI, keep the cyclic
  dependency check with `core-ci` because it consumes `out-build`.
- Local dependency bootstrap should use `pnpm install`. `pnpm run hucode:run`
  reaches `build/lib/preLaunch.ts`, which runs `pnpm install --frozen-lockfile`
  only when the root `node_modules` directory is absent. Seeding root `node_modules` before launch
  avoids that fallback.
- Use the pnpm version that root `package.json` pins in `packageManager`; Mise
  reads it from there, and CI installs it through `.github/actions/setup-pnpm`.
  Do not pin pnpm separately. VS Code's preinstall guard rejects any other pnpm
  version. Each install root's `pnpm-workspace.yaml` sets the package release
  age gate (`minimumReleaseAge`, seven days upstream), which also applies to
  Hucode's dependencies.
- For parallel local git worktrees, dependency state is per worktree because
  VS Code's install hash lives under root `node_modules`. Use
  `pnpm run hucode:seed-worktree-node-modules` to copy every `node_modules` tree
  listed by `build/npm/dirs.ts` from a matching, already-installed worktree.
  Set `HUCODE_NODE_MODULES_SOURCE` to force the source worktree. Then run
  `pnpm install` to bring the copied trees up to date.
- New worktree paths can require `mise trust <worktree>/mise.toml` before
  `node`/`pnpm` shims work, because mise trusts config files by path.
- Omni Projects title controls mirror the workbench titlebar's optional
  `titleBar.border`. When present, such as in Dark 2026, that border reduces
  the effective titlebar content height by 1px and changes toolbar icon
  centering.

## Projects And Worktrees

- The project manager is a single Electron main-process service exposed to
  Omni and hosted workbench renderers through the `projectManager` channel.
  Put project/worktree watchers in that service so they are shared globally
  instead of duplicated per renderer.
- Workbench `TreeView` selection/reveal paths operate on the live `ITreeItem`
  instances in the tree model, not synthetic `{ handle }` placeholders. Cache
  and reuse the provider-produced items when restoring selection.
- Omni sidebar startup should open `workbench.hucode.projectSwitcher`
  directly. Restoring the generic default sidebar container can briefly render
  Explorer/"No Folder Opened" before Projects replaces it.
- Omni Projects is shell-owned under
  `src/vs/hucode/browser/parts/projectsPart.ts`, not a registered workbench
  view/container. Keep Explorer/SCM/Search out of the Omni sidebar by routing
  Projects focus through the shell part and leaving sidebar pane-composite
  opens as no-ops in the Omni pane-composite service.
- The Projects tree is clickable before the shell's `AfterRestored`
  contributions exist, because those are created in idle callbacks after
  restore. A command or row action must not depend on state that such a
  contribution registers: resolve services directly, or the action is lost
  while the shell is starting.
- An opened Projects row must act on the item in the open event. The tree's
  focus can return to the active workbench before asynchronous work runs.
- View and view-container registries are renderer-local. For hosted Omni
  workbenches, suppress redundant UI by deregistering the view/container in the
  hosted renderer instead of persisting hidden state, or regular workbench
  windows can lose the view too.
- Projects quick-switch MRU has two clocks: hosted workspace `lastActiveAt` is
  the live ordering source for loaded worktrees, while project-manager
  `lastVisitedAt` is the persisted fallback. Sidebar open paths must call
  `setLastActiveWorktree` immediately instead of relying on later sidebar sync.
- Omni Projects must keep resident hosted workbenches reachable when Git stops
  reporting their worktree but the project record still exists. Render those
  hosted instances as missing worktree rows under the project and avoid
  git-worktree management actions for them; unloading the resident workbench
  remains valid.
- Generic single-folder opens from an Omni shell or hosted Omni workbench route
  through the shell. Known project worktrees remain project-backed; unknown
  folders become retained arbitrary workbenches. Explicit new-window requests
  and `.code-workspace` opens remain normal standalone windows.
- External `hucode <file>` CLI launches bypass renderer `IHostService`
  routing and enter the main-process `WindowsMainService` path directly.
  Keep CLI file routing in main-process code; otherwise upstream fallback can
  target the Omni shell as an empty last-active window, where `vscode:openFiles`
  is not handled by a normal editor workbench.

## Hosted Workspace Lifecycle

- Hosted Omni workbenches must identify themselves as child renderers, not just
  by the owning window id. Extension-host and utility-process startup replies
  need the hosted `webContentsId`, or they will route their message ports back
  to the Omni shell renderer.
- Omni resident workbenches are keyed by worktree path. Hidden workbenches stay
  loaded and switch back to `active` instead of being recreated on each
  selection change.
- On a server that ignores letter case, a hosted web workbench still finds its
  unsaved edits by the exact folder path. Choose the path of a new instance with
  `resolveHostedPaths()` in `webShellService.ts`, never the requested one alone:
  it uses the stored spelling unless another known one has a backup. Elsewhere,
  use `getFolderPathToOpen()` before opening the folder in a window, and
  `getWorkbenchesWithBackups()` to ask for unsaved edits. The tab remembers
  every spelling that it has hosted, the most recent one first. Never forget one
  because it has no backup now, since its workbench may still write one, or
  because another spelling is hosted or stored later.
- Arbitrary workbench catalog records outlive their renderer. Unload must keep
  the record with desired state `unloaded`; dismiss removes it only after the
  normal unload handshake succeeds. Desired-loaded startup entries may be
  `dormant`, which is restorable but not live and must not own a renderer.
- Dismiss, unload, or suspend drops every open of that row that was requested
  before it. Take a check from `ClosedWorkbenchRows.track()` when an open starts
  and call it after each `await`, before the open changes a record, the catalog,
  or an instance. On desktop, moving an open hosted workbench to a regular window
  does not close its row. "Open in New Window" on a row with no live owner unloads
  the row first, so it does. `getFolderPathToOpen()` returns undefined when the
  row was closed meanwhile, and its caller must then not open a window.
- Desktop stores the combined saved project/workbench catalog in application
  project-manager state; serve-web stores it in `hucode/projects.json`.
  Desktop window state and serve-web tab-local `sessionStorage` contain only
  lifecycle overlays and resident restore state. Page/window teardown must not
  overwrite the pre-shutdown desired restore set.
- If a retained path becomes a project worktree, update any live instance with
  the project id before removing the retained record. If that project is later
  removed while an instance is still restorable, persist and retry an
  idempotent global adoption. Cancel the adoption when the local instance
  unloads, and never retry an intentional global dismissal.
- Omni resident-workspace restore must always choose one active workspace, even
  for older restore entries without an explicit `active` state. Shell-to-workspace
  action forwarding should wait for restore before looking up the active hosted
  workbench.
- After a desktop Omni window reload, `ResidentHostedWorkspacesController`
  restores again. `CodeWindow` replaces `window.config` only in its
  `did-finish-load` listener, and `reload()` copies the old object before that.
  Do not create hosted workbenches or write the restore list between the reload
  and that event. `ensureRestored()` can return before the event, because its
  wait is bounded, so check `restored` before you create anything. The restore
  list in `window.config` may be written only while the instance maps hold
  everything it names (`holdsRestoreList`). Otherwise any state emission in
  between, such as one for released ownership, replaces it with an empty list.
  A whole reload can also fit into one `await` of a restore or an open, so
  compare `restoreGeneration` afterwards instead of checking `shuttingDown`.
- Hosted Omni workbenches need the normal renderer unload handshake before
  their `WebContentsView` is destroyed. If you tear them down directly from the
  shell main process without sending `vscode:onBeforeUnload` /
  `vscode:onWillUnload`, workspace UI state can reopen from stale storage.
- `LifecycleMainService` only sends those messages to `CodeWindow`s, so hosted
  workbenches get them from `ResidentHostedWorkspacesController` instead. When
  a baseline adds a field to upstream's `vscode:onBeforeUnload` or
  `vscode:onWillUnload` payload, mirror it there. Since VS Code 1.150.0 the
  before-unload payload carries `willRestart`, which chat's shutdown veto reads
  to skip the "session in progress" prompt on an update or relaunch.
- Hosted workbench unload is two-phase on web as well as desktop. Never use
  `ILifecycleService.shutdown()` as a preflight: `BrowserLifecycleService`
  collects every `onBeforeShutdown` veto and drops it, and unloads regardless.
  The veto-capable half is `prepareShutdown()`, which changes no
  lifecycle-service state, and `commitShutdown()` is the irreversible half;
  the hosted iframe protocol exposes them as
  `prepareUnloadForCommit`/`commitUnload` in
  `src/vs/hucode/browser/hostedOmniWebUnload.ts`. Keep the shell's generation
  and path checks between the two, or an unload the shell aborts leaves a
  workbench that looks live but is shut down. `prepareUnload` remains the
  complete single-phase compatibility method for old shells driving new
  children. Preparation is not a no-op for the workbench, though:
  `onBeforeShutdown` listeners run for real, and some do not reset themselves
  when the shutdown is abandoned.
- The two unload phases fail in opposite directions, deliberately. Preparation
  fails closed: after a veto, a lost answer or a silence, only the user can
  decide to go on, because the workbench is still running and there is state to
  protect. The commit fails open — the request is irreversible and already sent,
  so a silence or a lost reply removes the workbench anyway; keeping its iframe
  would leave the page wrapping a workbench that has already gone. An *answered*
  refusal is not a silence and leads to the same question as a veto. Timeouts
  never cancel the phase they gave up on, which is why neither budget can be
  tight: a preparation that lands late has already run shutdown listeners on a
  workbench the shell kept.
- A serve-web reload of a connected workbench uses the same two phases, with the
  reason `reload`. The shell replaces the iframe only after the workbench agreed
  or the user confirmed, and the workbench stays usable until the commit. Three
  cases replace the iframe without a question. Without a connection there is
  nothing to ask. A single-phase (protocol v1) request that gets no answer, and a
  commit that gets no answer or fails, may already have shut the workbench down.
- `IHostService.reload()` in a hosted web workbench goes through the bound
  `reloadSelf()` first, in `hucodeHostedReload.ts`. `stale` and `superseded` also
  count as handled there: a commit that is still running can refuse because of a
  new edit, so the page must not reload itself meanwhile.
- When a serve-web workbench objects to a reload or an unload, or does not
  answer, `askToContinue()` in `webShellService.ts` asks the user. "Close Anyway"
  and "Reload Anyway" do not run a second handshake. An instance has one question
  at most: that of an unload replaces that of a reload, and a reload request is
  ignored while any question is open. A question belongs to the document behind
  the connection, so `disposeConnection()` withdraws it. A shutdown of the shell
  withdraws all questions and never asks, because it must not wait for a dialog.
  Withdrawing has to take effect without an answer: the dialog may still wait in
  the queue of the dialog service. An unload that was superseded before the
  question does not ask, but activating the workbench while the question is open
  does not make the answer outdated.
- `pendingUnload` and `pendingReload` each own a hosted iframe in
  `webShellService.ts`. `pendingUnload` covers the handshake, the question and
  the removal; `pendingReload` does not cover its question. A reload waits once
  for an unload that is already running, and an unload waits for a running reload
  handshake. Do not make the reload wait in a loop, or the two wait for each
  other. Every question, commit, removal and iframe replacement needs a check in
  the same synchronous step that the instance, its iframe and its connection
  generation are unchanged (`captureDocument()`); an unload takes them after it
  waited for the reload. An `async` helper that checks and then returns is not
  enough, because its caller resumes a microtask later. Before the commit is sent
  and before the question, an unload also checks `lifecycleGeneration`. Do not set
  the `loading` state before the workbench agreed: an unload removes a loading
  iframe without asking, and synchronously, so that an open right after the close
  creates a new instance.
- A serve-web workbench settles its pending edits in both phases, before
  `onBeforeShutdown` fires and again after the last storage flush of the commit.
  Otherwise the backup tracker vetoes every shutdown in the one or two seconds
  before its delayed backup runs. Settling schedules immediate backups through
  the tracker, so that a save, revert or close cancels them like delayed ones.
  That and the storage flushes of a phase have to finish by the deadline that the
  shell sends with the request, one second before its own timeout. Do not start
  the clock in the workbench: a request that arrives late would then be answered
  after the shell gave up, and a commit timeout replaces the iframe.
- Concurrent unload requests for one hosted workbench share a single handshake,
  on serve-web also a single question, and a single outcome. Each caller
  declares a disposition — `suspend`, `unload`, `dismiss`, or `shutdown` for
  page teardown — and the strongest one requested is applied once, centrally,
  when the workbench is removed. Do not give call sites their own follow-up
  after the await: the commit sits between the shell's checks and the removal,
  so two callers otherwise each apply their own outcome and the result depends
  on arrival order, typically leaving a dormant record offering to restore a
  workbench the user closed.
- On desktop, each window runs its hosted close, suspend, unload, dismiss,
  reload, and transfer handshakes one at a time through
  `HostedLifecycleQueue`, so two prompts never compete. An operation reads its
  `lifecycleGeneration` when it starts, not when it is queued, and a repeated
  request for the same instance and operation joins the first. Serve-web has no
  such queue: there, when closing several hosted workbenches in one window,
  close non-active instances concurrently and wait before closing the
  snapshot-active instance. Closing the active instance promotes a sibling and
  bumps its lifecycle generation, which can supersede that sibling's in-flight
  close.
- Run a hosted handshake outside `deferStateEmission`, and defer only the
  synchronous removal after it. A prompt can stay open for any length of time,
  and a deferral around it freezes Projects, readiness waits, and the window's
  restore state. Only the shutdown of a serve-web shell defers around its
  handshakes, because it never asks.
- A desktop before-unload answer has no time limit, because it can wait for the
  user. `HostedWorkbenchUnloadHandshake` pings the renderer every second
  instead, and five unanswered pings in a row mean that it is unresponsive.
  Main then asks in a native dialog whether to go on. The request stays pending
  meanwhile, so that one operation never asks to save twice. Cancel, the
  default button, withdraws it and leaves the workbench alone, whatever the
  workbench answered in between. After "Reload Anyway" or "Close Anyway", that
  answer counts. Without one, main pings once more: a workbench that recovered
  continues the same request, and only one that stays silent has its process
  ended. If it hangs again, the dialog comes back.
- Main shows a hosted workbench whose unload request opens a dialog, and also
  one that answered three pings without deciding. The second rule covers what
  `IDialogService.hasDialog` does not report, such as the progress dialogs of
  `ProgressService`, whose Cancel button is out of reach in a hidden view.
- A decision about one hosted workbench can become outdated while another one
  asks the user, or during a folder stat. `prepareInstances()` therefore repeats
  until all decisions hold at the same moment: a renderer that ended counts as
  gone, a new document is asked again, and a workbench that is about to be ended
  gets one more ping and is asked again if it answers. Commit in the same turn
  in which it resolves, and call it again after any other `await`. A rollback
  also goes to workbenches that would have been ended, because they can recover.
- A crashed workbench is not asked about, nor is one whose code never
  connected. Do not decide the latter from the `loading` state alone: it ends
  only at `AfterRestored`, seconds after the user can type. A document that
  acquired its hosted-shell port counts as editable, because startup requests
  that port before it renders any part. Acquiring it also starts the silence
  budget again and repeats the request, which a page that is still loading can
  miss.
- A hosted workbench that was stuck can receive a before-unload request that
  main has given up on. It must not run any `onBeforeShutdown` listener for it.
  The request therefore names a `startChannel`: the renderer asks there first,
  and main repeats the request with `askedAt` as the answer for as long as it
  waits, but not while the "not responding" dialog is open. The renderer trusts
  an answer for two seconds, which must stay shorter than the silence after
  which main stops answering. Regular windows and the Omni shell get no
  `startChannel` and start at once.
- Agreeing to unload is not final in a hosted workbench: another workbench can
  still veto, and the operation can be superseded. An `onBeforeShutdown`
  listener must not do anything there that a rollback cannot undo. "Don't Save"
  therefore only records the answer. The backup tracker reverts the files and
  discards their backups through `InternalBeforeShutdownEvent.runOnCommit`,
  which `NativeLifecycleService` runs after main commits and before
  `onWillShutdown` fires. UI state is stored while that event fires, so an
  untitled editor that is still open by then would come back. The workbench
  stays editable until then, so the same work backs up every change made after
  the answer, whatever `files.hotExit` says.
- `InternalBeforeShutdownEvent.token` is cancelled when main withdraws a request
  that a hosted workbench already works on. Check it after each `await` in a
  before-shutdown listener, before asking the user anything.
- A hosted workbench registers its folder with `IBackupMainService` under the
  same key as a regular window, so unsaved edits return wherever the folder
  opens next. Without a durable `backupPath`, the backup tracker must ask:
  a backup held in memory is lost with the renderer. Closing one hosted
  workbench is never "closing the last window", even when `getWindowCount()`
  is 1.
- After a commit on serve-web, the shell removes the workbench whatever its
  `lifecycleGeneration` is, because it is shut down and keeping it strands a dead
  iframe. The exception is a document that connected meanwhile, or a replacement
  of the instance after a crash: those never agreed and stay. A replacement for
  the same path evicts the old instance from the model, so an instance that is
  still in the model also owns its path, and parking a dormant placeholder there
  is safe. A terminal disposition resolves its retained record by the id that the
  instance has at the removal, not by path: a record that has since been
  dismissed must be a no-op rather than a hit on whatever record holds the folder
  now. Do not capture that id when the request starts, because the catalog sync
  renames a new local record to its global id.
- Hosted workbenches announce `HUCODE_OMNI_WEB_UNLOAD_PROTOCOL_VERSION` in their
  ready message, and a workbench that announces nothing is from before the
  unload split, where `prepareUnload` *was* the whole shutdown. This pairing is
  reachable: `reloadWorkspace` reloads one hosted iframe without touching the
  shell document, so a long-lived shell whose server rolled back can drive an
  older workbench. For those the shell treats a successful preparation as
  already committed — it neither commits nor re-checks `lifecycleGeneration`,
  because the workbench is already gone and abandoning it there would strand a
  dead iframe. A preparation that timed out can still succeed later, so
  `timedOutLegacyUnload` stays set until the answer arrives or the connection
  goes. Meanwhile the instance keeps the strongest disposition requested, and a
  new unload asks the user again without a second preparation. A late success
  removes the instance with that disposition. If an unload is pending then, for
  example because the user is being asked, it withdraws the question and the
  unload succeeds. The reverse pairing is reachable after a server upgrade: a
  long-lived old shell can load a new child. Keep the child's `prepareUnload`
  method single-phase while newer shells use the distinct
  `prepareUnloadForCommit` method. Protocol version 2's RPC set was redefined
  during unreleased hardening; intermediate version 2 heads are not a deployed
  compatibility target.
- Main owns the hosted part of an Omni window's close, reload, and quit on
  desktop. `LifecycleMainService.doUnload` awaits the participant that
  `HucodeShellMainService` registers, after the shell's before-unload passes and
  before its will-unload. The controller prepares every hosted workbench, active
  first, and commits only when none of them vetoed. On a veto, every prepared
  workbench and the shell get `vscode:onShutdownPreparationAbandoned`, and the
  window stays usable. Do not start this shutdown from the shell renderer: it
  cannot veto the unload of its own window any more at that point.
- Every hosted veto counts at quit, as in a regular window. That includes
  running terminals (`terminal.integrated.confirmOnExit`), debug sessions
  (`debug.confirmOnExit`), and chat sessions in progress, not only unsaved
  edits. The shell alone asks `window.confirmBeforeClose`.
- When the last OS window closes on Linux or Windows, the app quits, so main
  sends the hosted workbenches `QUIT` rather than `CLOSE`. Under
  `files.hotExit: onExit`, only `QUIT` backs edits up without asking.
- Show a hosted workbench that has a prompt open without changing its
  `lifecycleGeneration`. Activating it would supersede the operation that is
  waiting for the answer.
- Hosted Omni workspaces run in their own `WebContentsView`, so Electron's
  `vscode-file://` and `vscode-webview://` request filters will block the
  nested workbench unless that hosted renderer is explicitly added to the
  trusted internal allowlist before `loadURL()`.
- `getSingleFolderWorkspaceIdentifier()` returns `undefined` for local folders
  unless you pass a real `fs.Stats`. For hosted/local single-folder workspaces,
  resolve the stat first or the workbench will boot as "No Folder Opened".
- Hosted Omni workspaces currently boot through
  `vs/workbench/workbench.desktop.main.js`, not `vs/hucode/omni.desktop.main.js`.
  Hosted-only commands or services must be imported into the standard desktop
  workbench bundle if they need to appear inside the embedded workspace.
- Host-layer Omni integrations keep a local shell-service subset in
  `src/vs/workbench/services/host/electron-browser/hucodeHostedOmniHost.ts`.
  When adding shell IPC methods used by native host integration, update that
  subset along with `src/vs/hucode/common/omniWindow.ts`.
- Hosted Omni workspace `WebContentsView`s are deliberately laid out from
  `y: 0` so their own titlebars are visible. Keep shell titlebar drag regions
  pointer-transparent over the hosted surface and re-add the active hosted view
  when showing, laying out, or focusing it so Electron keeps it topmost.
  Otherwise hosted titlebar controls can turn into shell window-drag hit areas.
- Keep the last sidebar-visible hosted-workspace inset in the main process and
  combine it with the current window extent when showing Projects. A
  full-window hosted `WebContentsView` can cover the shell renderer on Linux,
  so the next renderer layout frame is not a reliable way to uncover the
  sidebar.
- Hidden resident hosted workbenches should be removed from the window
  `contentView`, not just `setVisible(false)`. Invisible Electron view siblings
  can still disturb native hit testing when several workbenches restore at
  startup.
- Omni shell screenshot-overlay fallback uses the same detach/attach visibility
  path as resident workspace hiding. When a hidden active hosted workbench is
  shown again, force a repaint so the restored `WebContentsView` does not stay
  blank after the screenshot overlay is removed.
- A repaint does not recover a frame Chromium evicted while the hosted view
  was detached. Hosted views disable background throttling, so Electron never
  marks their render widget hidden, and the reattached view keeps only its
  native background until a resize. A `capturePage()` released while the view
  is hidden or detached unlocks its frame, and Chromium evicts it at once when
  the saved-frame budget (at most 5, counting the shell and every loaded hosted
  view) is full. Capture hosted views only while attached and visible, let
  in-flight captures settle before occluding, and do not poll captures. To
  inspect the budget in a running app, record a
  `disabled-by-default-memory-infra` trace through `contentTracing` and read the
  `frame_evictor` dump.
- Detached hidden resident workbenches can still finish loading and report
  readiness, but multi-workbench startup may leave them in `loading` briefly.
  Treat `loading` as resident/switchable UI state, not as unloaded.
- Resident restore entries are surfaced as `restore-pending` before their
  `WebContentsView` exists. Projects UI should render that state like
  `loading`, while main promotes it to `loading` when the serialized restore
  loop starts attaching the workbench.
- Hosted Omni workspaces should only transition from `loading` to `loaded` or
  `active` after the child workbench reports `LifecyclePhase.Restored`. An
  Electron `loadURL()` completion only means the renderer document loaded.
- Hosted Omni workspace restore must share one in-flight restore promise.
  `getWindowState()` is called by multiple shell parts during startup, and a
  partial restore snapshot makes Projects miss loaded worktrees and unload
  actions.
- Hosted window chrome (title bar, status bar, and activity bar) paints active
  or inactive from `IHostService.hucodeHostedWindowActivity`, not from
  `hasFocus` or `document.hasFocus()`. Those are `false` for a workbench that is
  hidden or whose shell holds the keyboard, so chrome that follows them sticks
  on or flashes the inactive colors. The shell reports the owner window's focus
  in the hosted state as `ownerWindowFocused`. Do not derive it from
  `nativeHostService.getActiveWindowId()`, which falls back to the last active
  window while the application is in the background.
  Hidden workbenches repaint too, but share one set of native window controls,
  so `HucodeHostedWindowControls` holds back their colors until they are shown.
  Height and dimming pass through; replaying them on show can apply a stale
  value.
- On the web, a page gets no focus or blur event while a webview nested in a
  hosted workbench holds the keyboard. The shell therefore also checks
  `document.hasFocus()` at an interval. Removing the focused iframe leaves the
  page without focus until something in it is focused again.
- Shell-state consumers that subscribe before fetching their initial snapshot
  must not apply that snapshot after an `onDidChangeState` event arrives. The
  late snapshot can be older and overwrite live host or Projects state.
- `hasUnsavedEdits` on a hosted instance is the last report of the current
  document, and `undefined` means that there is none. Clear it when that
  document ends, by navigation, iframe replacement, or crash, but keep it when
  only the port is replaced. A hosted workbench does not report an initial
  `false` while backups exist, because the backup tracker restores them after
  `LifecyclePhase.Restored`. The Projects sidebar looks up backups for every
  row without a report.
- A state change in which only `hasUnsavedEdits` differs must do nothing but
  render the Projects tree. It happens on edits and saves, so it must not query
  Git, move the selection, reveal a row, or record history.
- Keep the complete desktop `IHucodeShellMainService` main-process-internal.
  Desktop entrypoints register only the owner-bound shell-controller and
  per-instance hosted-shell adapters; do not restore a global `hucodeShell`
  renderer channel or refine the main decorator from `IHucodeShellService`.
- Keep desktop shell-controller calls bounded while cancellable acquisition
  retries in the background. Invalidate and recover the connection when its
  port reports `close` or a bounded operation times out, and never replay that
  ambiguously delivered operation. Calls without a response timeout depend on
  the `close` event, so observe it on every port that carries one.
  A round-tripped operation rejection proves the response path remains live;
  preserve the current connection.
- Keep serve-web hosted-shell messaging current-protocol-only. Require the
  typed protocol version, capability set, and correlated nested bootstrap on
  both parent and child; missing or mismatched metadata fails closed and a
  server update requires a full browser-page reload. Do not restore the legacy
  `IHucodeShellService` channel or adapter. The separately versioned hosted
  unload protocol retains its existing compatibility behavior.
- Hosted Omni workbench unload must explicitly destroy integrated browser
  views owned by that hosted `webContentsId`; those views are top-level
  siblings, so removing the workbench view will not remove them.
- Hosted workspace `webContents.destroyed` fires after Electron has already
  invalidated the object. Capture ids before registering the handler and avoid
  calling visibility, focus, bounds, or process APIs from that path.
- Hosted workspace unload relies on renderer storage close waiting for
  main-process storage IPC writes to flush. If `updateItems` replies before the
  `IStorageMain.set()` / `delete()` promises settle, app quit can destroy child
  workbenches while `@vscode/sqlite3` statements are still finalizing.
- Once main-process shutdown starts, late-created profile/workspace storage must
  stay in-memory for normal `QUIT` as well as abnormal `KILL`. Hosted renderer
  unload can still issue storage IPC after the shutdown joiner snapshot; opening
  a new sqlite DB in that window can leave native `exec()` callbacks racing app
  teardown.

## Integrated Browser Views

- Integrated browser `WebContentsView`s inside hosted Omni workbenches should
  stay top-level `contentView` siblings, not children of the hosted workbench
  `WebContentsView`. Use the hosted view only to calculate offsets and sync
  visibility/z-order from the Omni shell; nested parenting can leave browser
  contents visible but not hit-testable.
- Browser editor layout can arrive while a resident hosted workbench is hidden
  and detached from the window `contentView`. Re-resolve the hosted
  `WebContentsView` bounds when showing or raising its browser views so stale
  window-relative fallback coordinates do not overlay the Omni sidebar.

## Window-Wide Surfaces In A Hosted Workbench

- A hosted workbench is only the right part of its Omni window while Projects
  is visible. A surface that centers itself across the whole workbench must use
  `getHucodeCenteredLeft()` from `src/vs/base/browser/hucodeWindowCenter.ts` and
  keep its own expression for `undefined`, which covers regular and auxiliary
  windows, the shell, and hidden Projects. A box that CSS centers belongs in
  `hostedOmniWindowCenter.css`. Move the box there, never its scrim.
- `layoutService.layout()` refreshes the inset before it lays out or notifies
  anything. The grid skips parts whose bounds did not change, so a part that
  depends on the inset must listen to `onDidLayoutMainContainer`.
- On desktop the inset comes from the DIP snapshot that
  `ResidentHostedWorkspacesController` publishes before it sets view bounds. The
  page gets the snapshot and its new width in either order, so
  `resolveHucodeHostedLeftInset()` matches the two. Do not use `outerWidth`: it
  changes some frames before `innerWidth` and can include window borders.
- On serve-web the inset is the left edge of `frameElement`, read at layout,
  and a `ResizeObserver` corrects a workbench that shows again. To check
  positions per frame, sample from a new `ResizeObserver` created in the
  shell's `requestAnimationFrame`, as `omni-window-center-smoke.ts` does. An
  animation callback or a task can see states that are never painted.
- Playwright's `click()` scrolls its target into view, which also scrolls the
  shell's clipped `.split-view-container` grids by a few pixels of sash and
  moves the iframe. Keyboard input and real clicks do not. Reset that scroll
  before measuring positions in a serve-web smoke.
- The quick input stores a center as exactly `0.5`. In a hosted workbench,
  `centered: false` marks a custom place that only reads as the center.
- Settings opens as a regular editor under `--enable-smoke-test-driver`. To
  check modal editors in a running app, launch without that flag and dismiss
  the shell's notifications first: a toast over the hosted view replaces it
  with a still image, and its page then paints no frames.

## Command, Menu, And Clipboard Routing

- Omni shell native menu/action IPC arrives in the shell renderer. Keep
  Projects-tree actions in the shell, and forward other `vscode:runAction` and
  `vscode:runKeybinding` payloads from `NativeWindow` to the active hosted
  workspace instead of routing them from the main-process menubar.
- Native menu accelerator IPC can arrive at the Omni shell while the focused
  hosted `WebContentsView` also receives the physical keydown. Do not inject a
  synthetic `vscode:runKeybinding` into an already-focused hosted workspace.
- Keep Omni command-forwarding policy in Hucode-named helpers near the layer
  that consumes them. Generic workbench files can import same-layer `hucode*`
  helpers or lower-layer platform helpers, but should not import from
  `src/vs/hucode/*`.
- Omni shell DOM keybindings do not use the native menu IPC path. When Projects
  has focus, the shell renderer resolves shortcuts locally and calls
  `ICommandService.executeCommand`, so shortcut forwarding needs an Omni-local
  command service route as well as the native `vscode:runKeybinding` handler.
- Keep Omni command forwarding command-id based. Native menu accelerators can
  arrive as user-settings labels, but label allowlists do not track user
  keybinding customizations; forward those labels to the active workspace first.
- Omni shell commands that should prefer the active hosted workbench but still
  work with no loaded workspace should self-forward through
  `IHucodeShellService.runActionInWorkspace()` and fall back locally when it
  returns `false`.
- A hosted web workbench's generic `focusWorkspace()` facade is bound to the
  calling instance. Open and focus a different target atomically with
  `openAndFocusWorkspace()`; a later generic or path-based focus can reactivate
  the caller or bypass the shell's latest-activation-wins ordering.
- Keep the Omni command-service route scoped to Projects focus. Shell QuickInput
  widgets are renderer-local; forwarding their `quickInput.accept` or clipboard
  commands breaks project rename and other shell prompts.
- While the Projects tree has focus, `list.*` commands run in the shell. A
  hosted workbench would apply them to whichever list it focused last, so the
  tree would ignore arrow keys and Enter.
- `IHucodeShellControllerService.openWorkspace()`, `openAndFocusWorkspace()`, and
  `retainAndOpenWorkbench()` reject when the target could not be opened,
  including a missing folder. Do not return the current state for a failed open;
  the caller would report nothing.
- `NotificationsToasts` shows no toast under `--enable-smoke-test-driver`. To
  check a toast in a running app, launch without that flag.
- Hosted Omni paste cannot rely on `targetWindowId` alone:
  `NativeHostMainService.triggerPaste()` resolves that id to the shell
  `BrowserWindow.webContents`. Use the Hucode shell service to trigger native
  paste on the active hosted `WebContentsView`.
- A serve-web hosted cut crosses an asynchronous `MessagePort` boundary before
  the workbench handles it, so the browser's generic `document.execCommand`
  path no longer has user activation. Keep the remote cut path narrowly scoped:
  focus the active editor, run the normal copy command, then invoke the editor's
  direct Cut handler once.
- A hosted serve-web reload command returns before the reload has happened,
  because the reload can wait for the user and a hosted call has a bounded
  response time. The old page can keep running, or stay for good after a Cancel.
  Once the iframe is replaced, keep the instance loading until the replacement
  page's Ready message arrives; otherwise follow-up commands can target a stale
  port.
- Serve-web hosted iframes get a load watchdog when they are attached: an
  iframe still `loading` without an accepted Ready after 30 seconds is
  replaced, up to twice, and the instance then becomes `crashed`. Attach and
  swap hosted iframes through `attachIframe()`, `attachIframes()`, and
  `replaceHostedIframe()` in `webShellService.ts`, or a stalled load is not
  supervised. Smoke waits for a hosted load must outlast that deadline.
- Do not catch shell `Cmd+V` in Electron `before-input-event`. That runs before
  the renderer can inspect focused DOM and will steal paste from shell
  QuickInput prompts. Let renderer keybinding/clipboard routing decide when
  Projects focus should forward paste.
- Project Switcher tree synchronization and active-target reveal are not user
  collapse intent. Ignore collapse events while replacing roots, and do not
  reveal a target through an intentionally collapsed top-level Omni section.

## Extension Filtering

- The Omni Projects shell does not need VS Code's extension-host Git
  integration for project/worktree lists. Those flows use the main-process
  `GitWorktreeService`, so shell startup can suppress non-theme user extensions
  and selected Git/GitHub, debug, task, terminal, and tunnel built-ins without
  breaking Projects.
- `enableExtensions` does not override `disableExtensions: true`. If Omni
  needs selected user extensions available, use the explicit Hucode extension
  enablement policy instead of blanket disabling all installed extensions.
- Omni shell user-extension filtering is controlled by
  `hucodeExtensionEnablementPolicy`, not `isOmniWindow` alone. Shell and hosted
  workbench extension-host logs can share `windowN/` paths, so verify resident
  hosted workspace state before assuming a `windowN/exthost` entry is from an
  embedded workspace.
- The Omni shell's local extension host can receive extensions from the cached
  scanner before later enablement checks are visible in logs. Keep the
  theme-only user-extension policy enforced at scan time as well as enablement
  time.
- Keep Omni shell extension-filtering policy in
  `src/vs/workbench/services/extensions/common/hucodeExtensionEnablementPolicy.ts`
  so upstream extension scanner and enablement service edits stay thin.

## Other Hucode Gotchas

- Every CSS custom property a stylesheet declares or reads must be listed in
  `build/lib/stylelint/vscode-known-variables.json`, or `pnpm run precommit`
  fails with `Unknown variable: --name` for each use. Color-valued custom
  properties belong in `others`, not `colors`; `colors` holds only
  `--vscode-*` theme tokens. Length-valued ones belong in `sizes`.

- Editor profile discovery modules named `editorMigrationSource*` have scoped
  ESLint import restrictions. Keep them behind
  `IEditorMigrationSourceFileSystem`; only the native wrapper may import
  `opendir`. Put later migration-apply writes and process execution in separate
  modules with explicit capabilities rather than relaxing the discovery rule.

- Server-backed WebUser file handles are owned by the exact deserialized IPC
  context object, not `remoteAuthority`, `clientId`, or other context fields.
  Release them from `SocketServer.onDidRemoveConnection`, and take the owner
  snapshot inside the shared WebUser FIFO queue so an admitted delayed `open`
  cannot escape disconnect cleanup. Generic `IPCServer.dispose()` does not fire
  removal events, so awaited server disposal also needs a final close-all pass.
  The number a client holds is not the provider's file descriptor: translate it
  before calling the provider, and never pass an unknown managed number on.
- A remote file command that names a resource must be listed in
  `HucodeWebUserDataFileSystemChannel.getResources()`. An unlisted one skips the
  WebUser queue without an error, so check the list when upstream adds a command
  to `AbstractDiskFileSystemProviderChannel`.
- Every folder in `WebUser/User/profiles` needs an entry in `profiles.json`
  before a workbench starts, because `IUserDataProfilesService.cleanUp()`
  deletes unlisted folders soon after startup. Code that puts user data in place
  must settle the catalog first, as `adoptCatalog()` does.
- Code that needs both WebUser queues takes the server's operation queue first
  and the storage host's queue inside it. Initialization takes neither, because
  storage operations wait for it while they hold the storage queue.

- Do not null out or remove `defaultChatAgent` from the product configuration
  served to web clients. Upstream account and chat entitlement services
  dereference it unconditionally during workbench startup, so removing it
  breaks boot with a blank page and no logged error. To disable Copilot chat
  surfaces on web, target narrower keys such as
  `builtInExtensionsEnabledWithAutoUpdates`.
- Hucode serve-web self-hosts webview bootstrap assets: the server injects a
  same-origin `webviewEndpoint`, the client entrypoint absolutizes it, and
  `src/vs/workbench/contrib/webview/browser/pre/index.html` carries a Hucode
  patch accepting a same-origin parent. That page pins its inline module
  script with a CSP sha256 hash; any edit to the script must recompute the
  hash in the CSP meta or the module is silently blocked and all webviews
  break. `src/vs/workbench/test/node/hucodeWebviewPreCsp.test.ts` guards both
  the hash and the patch across upstream upgrades.

- Keep high-volume `ILocalPtyService` stream events lazy when exposing the
  main-process `localPty` channel through `ProxyChannel.fromService`. Desktop
  workbenches consume terminal data through `PtyHostWindow`, and eager buffering
  of `onProcessData`, `onProcessReady`, or `onDidChangeProperty` can trigger
  dev-mode `Event.buffer` leak warnings with no renderer listener attached.
- The same applies to any service exposed with `ProxyChannel.fromService`:
  every `on*` event is buffered until its first IPC listener attaches and is
  replayed only to that listener. An event that no IPC client subscribes to,
  in some or all sessions, therefore retains every payload for the life of the
  app. List such events in `unbufferedEvents` when consumers fetch their
  initial state anyway, as `createProjectManagerChannel` does.
