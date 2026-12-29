<div align="center">

<img height="196" width="196" src="./build/hucode/mixin/stable/resources/server/code-512.png" alt="Hucode app icon">

# Hucode

**A VS Code fork built around projects, worktrees, and persistent workspaces.**

[![GitHub Release](https://img.shields.io/github/v/release/jimeh/hucode?logo=github&label=Release)](https://github.com/jimeh/hucode/releases/latest)
[![Hucode CI](https://github.com/jimeh/hucode/actions/workflows/hucode-ci.yml/badge.svg)](https://github.com/jimeh/hucode/actions/workflows/hucode-ci.yml)
[![GitHub Issues](https://img.shields.io/github/issues/jimeh/hucode?logo=github&label=Issues)](https://github.com/jimeh/hucode/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/jimeh/hucode?logo=github&label=PRs)](https://github.com/jimeh/hucode/pulls)
[![License](https://img.shields.io/github/license/jimeh/hucode?label=License)](https://github.com/jimeh/hucode/blob/HEAD/LICENSE.txt)

</div>

Hucode wraps the familiar Code OSS workbench in Omni, a persistent project
manager for repositories and Git worktrees. Add projects once, navigate their
worktrees from a shared sidebar, and switch between resident workspaces without
managing a separate editor window for each one.

Individual workspaces remain normal VS Code workbenches, preserving the
editing, debugging, terminal, and extension experience underneath Hucode's
project-oriented shell.

<p align="center">
  <img src="./docs/hucode/screenshot.png" alt="Hucode Omni showing the Projects sidebar and workbench switcher">
</p>

## What Hucode Adds

- **One place for projects and worktrees.** Save repositories as projects and
  browse their Git worktrees from the Omni sidebar.
- **Resident workspaces.** Keep multiple workbenches loaded and switch between
  them without reopening windows or rebuilding editor state.
- **Explicit workspace lifecycle.** See which workspaces are active, loaded,
  dormant, loading, or crashed, and suspend workbenches you no longer need in
  memory.
- **Worktree operations in the editor.** Create, rename, and remove worktrees
  from the Projects surface while keeping destructive Git operations explicit.
- **Desktop and web shells.** Use Omni in the native desktop app or self-host it
  in a browser with `hucode serve-web`.
- **OpenVSX extensions.** Hucode uses [OpenVSX](https://open-vsx.org/) for
  extension discovery and installation.

## Getting Around

Hucode provides these default workbench shortcuts on macOS:

| Command | macOS |
| --- | --- |
| Quick Switch Loaded Workbench | `Cmd+Ctrl+Tab` |
| Switch Workbench... | `Cmd+Ctrl+P` |
| Switch to Previous Loaded Workbench | `Cmd+Ctrl+[` |
| Switch to Next Loaded Workbench | `Cmd+Ctrl+]` |

Quick Switch works like the macOS app switcher: hold `Cmd+Ctrl`, press `Tab` to
cycle through loaded workbenches, use `Shift+Tab` to move backward, then release
the modifiers to activate the selected workbench. `Cmd+Ctrl+P` opens the full
switcher, including dormant and unloaded workbenches.

All four commands are also available from the Command Palette and can be
changed in Keyboard Shortcuts. Windows and Linux defaults are being tracked in
[issue #100](https://github.com/jimeh/hucode/issues/100).

## Download Hucode

Prebuilt desktop releases are currently available for macOS and Linux from the
[latest GitHub Release](https://github.com/jimeh/hucode/releases/latest).

### macOS

Download the DMG matching your Mac:

- `hucode-darwin-arm64.dmg` for Apple silicon
- `hucode-darwin-x64.dmg` for Intel

Hucode also publishes ZIP archives used by the built-in macOS updater.

### Linux

Linux releases are available for x64 and arm64 as:

- DEB packages for Debian, Ubuntu, and derivatives
- RPM packages for Fedora, RHEL, and derivatives
- ZIP archives for package-manager-independent installations

See [Linux Installation and Updates](docs/hucode/linux-installation.md) for
package selection, checksum verification, installation, and upgrade
instructions.

Every release includes `SHA256SUMS`. Verify a downloaded asset with:

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

On macOS, use `shasum -a 256 <downloaded-asset>` and compare the result with
the matching entry in `SHA256SUMS`.

## Self-Host Hucode

Hucode publishes standalone CLI and server-web archives for macOS, Linux, and
Windows. Download the `hucode-cli-<platform>-<arch>` archive for your system
from the [latest GitHub Release](https://github.com/jimeh/hucode/releases/latest),
extract it, and place `hucode` (`hucode.exe` on Windows) on your `PATH`. Then
start the Omni web shell with:

```sh
hucode serve-web
```

The Omni shell is available at the root URL by default. Pass `--no-omni` to
serve a regular standalone workbench at the root instead. By default, the
server listens on localhost and protects access with a connection token. Run
`hucode serve-web --help` for bind, port, authentication, and browser-launch
options.

Settings, keybindings, profiles, and UI/extension state are stored on the server
by default, so browsers and devices using the same server share them. On first
use, Hucode keeps any user data that is already in `data/WebUser` below the
server data directory, which is `~/.hucode-server` unless you pass
`--server-data-dir`. If the current browser has data of its own, Hucode asks
whether to use the server's data, copy the browser's data to the server, or
start fresh. Pass `--user-data-storage=browser` to keep this data browser-local
instead. Secrets, sign-ins, cookies, and connection credentials always remain in
each browser. Server mode stores non-secret user data below the server data
directory, so back up that directory with the rest of the server.

If you replace the server's data during this setup, Hucode moves the old data to
a dated folder in `data/WebUser/backups`. Hucode never removes these backups, and
they may contain sensitive settings, so delete the ones you no longer need. To
restore the data that was replaced:

1. Stop the server.
2. In `data/WebUser`, move `User`, `State`, `profiles.json`, and `manifest.json`
   aside.
3. Move everything from the backup folder into `data/WebUser`.
4. Start the server, open it in a browser, and choose **Use Server Data** if
   Hucode asks.

If you use symbolic links for these entries, note that a relative link points
elsewhere while it is inside a backup folder.

Setup also uses these folders for single items that it cannot keep in place: an
invalid `profiles.json`, a `profiles.json` link that it had to replace with a
file, or a folder in `User/profiles` whose name cannot be used. Do not follow the
steps above for a folder that holds only such items, because they would leave the
server without the rest of your data. To use an item again:

1. Stop the server.
2. Correct the file, or rename the folder. For a link, add the profiles that the
   current `profiles.json` lists to the file that the link points to. Otherwise
   setup replaces the link again.
3. In `data/WebUser`, move `manifest.json` aside, and also whatever is now in the
   place where the item belongs. For example, the current `profiles.json` can
   list profiles that the old one does not.
4. Put the item in its place, start the server, and choose **Use Server Data** if
   Hucode asks.

If the server stopped during a replacement and could not finish it afterwards, it
puts the old data back. A dated folder then holds the data that would have
replaced it.

## Build From Source

Hucode is maintained as a fork of the full VS Code source tree. Install the
upstream prerequisites for your platform, then install dependencies and compile
Hucode:

```sh
pnpm install
pnpm run hucode:compile
```

Launch the desktop app from the compiled output:

```sh
pnpm run hucode:run
```

For incremental development, run the watcher in one terminal and launch Hucode
from another:

```sh
pnpm run hucode:watch
pnpm run hucode:run
```

To launch the local serve-web development server instead:

```sh
pnpm run hucode:web
```

See the [Hucode documentation](docs/hucode/README.md) for architecture, fork
strategy, release workflow, and Hucode-specific development guidance. The
upstream [contribution guide](CONTRIBUTING.md) covers the underlying VS Code
toolchain and development workflow.

## Documentation

- [Hucode Documentation](docs/hucode/README.md) is the map for user,
  architecture, development, release, and agent guidance.
- [Hucode Omni](docs/hucode/omni.md) explains projects, workbenches, lifecycle
  actions, settings, and serve-web behavior.
- [Hucode Architecture](docs/hucode/architecture.md) describes Omni, hosted
  workspaces, project management, and the boundaries around upstream code.
- [Development Guide](docs/hucode/development.md) covers the overlay, local
  commands, and validation.
- [Release Guide](docs/hucode/release.md) covers versions, CI artifacts,
  signing, publication, and updates.
- [Linux Installation and Updates](docs/hucode/linux-installation.md) covers
  Linux packages and manual upgrades.
- [Roadmap](docs/hucode/roadmap.md) tracks completed, active, and planned work.
- [Repository Strategy](docs/hucode/repo-strategy.md) explains how Hucode
  follows selected VS Code releases while maintaining a reviewable patch
  series.
- [Changelog](CHANGELOG.md) lists user-visible changes in each Hucode release.

## Contributing and Feedback

- [Report a bug or request a feature](https://github.com/jimeh/hucode/issues)
- [Review open pull requests](https://github.com/jimeh/hucode/pulls)
- Read the [Hucode agent instructions](docs/hucode/agent-instructions.md) before
  making Hucode-specific code or documentation changes

Hucode pull requests use Conventional Commit titles. Feature and fix pull
requests also require a matching `.changes/*.md` fragment; the agent
instructions describe the exact format and validation workflow.

## Code OSS and License

Hucode is a fork of [Code - OSS](https://github.com/microsoft/vscode), the open
source codebase underlying Visual Studio Code. Hucode keeps the standard
workbench experience while adding its own product identity, Omni shell, project
manager, worktree workflows, release infrastructure, and OpenVSX integration.

The inherited Code OSS sources remain copyright Microsoft Corporation.
Original Hucode additions are copyright Hucode contributors. Files materially
derived from Code OSS retain Microsoft's notice alongside Hucode's. See the
[copyright policy](docs/hucode/copyright.md) for the repository's attribution
rules.

All Code OSS and Hucode code is licensed under the
[MIT License](LICENSE.txt). See [ThirdPartyNotices.txt](ThirdPartyNotices.txt)
for third-party notices.
