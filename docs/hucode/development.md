# Developing Hucode

Hucode builds directly from the VS Code source tree. Follow the upstream VS
Code prerequisites for your platform, then install dependencies from the
repository root:

```sh
pnpm install
```

## Product Overlay

Hucode identity and product configuration live in the tracked overlay at
`build/hucode/mixin/stable/`. Root `product.json` and upstream resource files
must remain VS Code OSS in committed source.

Hucode wrapper commands prepare the overlay under
`.build/distro/mixin/stable/` and stage it only for the subprocess that needs
Hucode product data. Do not make permanent branding edits to upstream product
files to work around a local launch or build problem.

Hucode's release version is the overlay's `hucodeVersion`. The root package
`version` remains the selected VS Code compatibility version.

## Common Commands

| Command | Purpose |
| --- | --- |
| `pnpm run hucode:prepare` | Generate the stable mixin from the tracked overlay. |
| `pnpm run hucode:validate` | Verify the source overlay and generated mixin. |
| `pnpm run hucode:compile` | Compile the client, built-in extensions, extension media, and Copilot with Hucode product data. Also available as `mise run build`. |
| `pnpm run hucode:watch` | Run incremental compilation with Hucode product data. |
| `pnpm run hucode:run` | Launch the desktop app from existing compiled output. |
| `pnpm run hucode:web` | Launch the local serve-web server from existing compiled output. |
| `pnpm run hucode:cli` | Run the development CLI wrapper. |

For a one-shot desktop build and launch:

```sh
pnpm run hucode:compile
pnpm run hucode:run
```

For an incremental development loop, keep `pnpm run hucode:watch` running and
launch with `pnpm run hucode:run` or `pnpm run hucode:web` in another terminal.

The launch commands compile only when `out/` is missing. After pulling or
switching branches, rerun `pnpm run hucode:compile` or restart the watcher.
Copilot reads its `package.json` at runtime and checks it against its compiled
bundle, so a stale bundle fails activation with "The default value for setting
... is different in packageJson and in code".

## Validation

Use the narrowest check that covers the change:

- Product overlay: `pnpm run hucode:validate`
- Hucode TypeScript or workbench integration: `pnpm run hucode:compile`
- Incremental desktop UI: `pnpm run hucode:watch`, then
  `pnpm run hucode:run`
- Serve-web UI: `pnpm run hucode:watch`, then `pnpm run hucode:web`
- Folder paths of a Windows server: the `Hucode Windows serve-web` workflow,
  which starts by itself for the files that usually affect them
- Project/worktree model: focused tests under `src/vs/hucode/test` or
  `src/vs/platform/projectManager/test`
- Build and release scripts: `pnpm run test-build-scripts`
- Edited-file hygiene: `pnpm -s run precommit <paths>`

Run focused tests for changed behavior when a nearby suite exists. Formatting
and pre-commit checks do not replace behavioral coverage.

Do not run `hucode:prepare` or `hucode:validate` concurrently with
`test-build-scripts`; they share generated mixin output. Also avoid running a
client compile while tests are consuming `out/`, because compile tasks can
clean that directory.

If a launch starts Electron in Node mode or exits before the main process,
check for inherited extension-host variables such as `ELECTRON_RUN_AS_NODE`
and `VSCODE_ESM_ENTRYPOINT`. An IDE-integrated terminal can carry them into a
nested launch.

## Where to Read Next

- [Omni](omni.md) for the user-visible model and lifecycle terminology
- [Architecture](architecture.md) for runtime ownership and invariants
- [Repository Strategy](repo-strategy.md) before a VS Code baseline upgrade
- [Release Guide](release.md) before changing versions or packaging
- [Agent Instructions](agent-instructions.md) for detailed subsystem gotchas

The agent instructions are intentionally detailed. They are also useful to
humans changing deep integrations, but this guide remains the short entry point
for routine development.
