# Hucode Omni

Omni is Hucode's persistent outer shell. It keeps project navigation and
workbench lifecycle separate from the VS Code workbench running for any one
folder. Switching folders can therefore reuse an already loaded workbench
instead of opening another application window.

## Projects, Worktrees, and Workbenches

The Projects sidebar combines two related catalogs:

- A **project** is a saved git repository. Hucode discovers its git worktrees
  and nests them beneath the project.
- A **worktree** is one checkout belonging to a project. Selecting it opens or
  activates a hosted VS Code workbench for that checkout.
- A **workbench** is an arbitrary saved folder that is not currently represented
  by a project worktree. It remains in the Workbenches section when unloaded.

If an arbitrary workbench later becomes a known project worktree, the project
record becomes authoritative and Hucode removes the duplicate catalog entry.

Projects and arbitrary workbenches form one global saved catalog. Every Omni
window and serve-web tab sees the same project and workbench labels and manual
order. Each Omni session separately
tracks its active, loaded, dormant, and restored workbench state, so two Omni
windows can hold different working sets without turning profiles into project
namespaces.

If another session dismisses a workbench that is already live here, it remains
available as a session-only row until unload. Removing a project while one of
its workbenches is still restorable adopts that folder into the global catalog;
temporary save failures are retried across reloads.

A common workflow is:

1. Add an existing repository as a project.
2. Create or discover worktrees beneath that project.
3. Select worktrees to load them as needed.
4. Suspend or unload workbenches that should release resources.

Use **Add Workbench** when a folder does not need project or git-worktree
management.

The sidebar monitors Git metadata directly without activating the full VS Code
Git extension. Project worktrees show their branch, and arbitrary workbenches
show the current branch (or `Detached`) when their folder is inside a Git
worktree. Non-Git workbenches continue to show only their name and path.
Serve-web binds these ephemeral observations to the sidebar event-stream
session, releases them when that client disconnects, and re-registers the
current target set after EventSource reconnects. Each serve-web registration
accepts at most 128 target folders, and Git discovery runs through a bounded
worker pool.

Compact project-worktree rows show the name followed by branch/status, while
compact arbitrary-workbench rows show the name followed by path. The secondary
field truncates before the name. Two-line project-worktree rows place the name
and optional path on the first line with branch/status below. Two-line arbitrary
workbenches place the name and optional branch/status on the first line and keep
the path on the second line. The worktree-only `branchPriority` layout leads
with branch/status, places the name beside it, and keeps the path on the second
line. It omits a name that would repeat the branch on the first line, and moves
the name to the second line when the path is hidden. The single-line
`compactBranchPriority` layout shows only branch/status and the path. In both
branch-priority layouts, a worktree with a custom name leads with that name, and
the branch takes the name's place beside it in the two-line layout. Resetting
the name restores the branch. Project paths and the compact inline metadata
icons can be hidden independently in settings.

## Workbench Lifecycle

Omni tracks the desired and actual state of each hosted workbench:

| State | Meaning |
| --- | --- |
| `restore-pending` | Selected for startup restoration but not loading yet. |
| `loading` | Its hosted VS Code workbench is starting. |
| `active` | Loaded, visible, and receiving workbench commands. |
| `loaded` | Loaded in memory but currently hidden. |
| `dormant` | Intended to remain loaded, but no renderer exists yet. Activating it materializes the workbench. |
| `unloaded` | Explicitly released and not selected for eager restoration. |
| `missing` | Its saved folder is currently unavailable. |
| `crashed` | Its hosted renderer exited unexpectedly. |

The related actions have deliberately different meanings:

- **Suspend** releases a live renderer while retaining the intent to keep that
  workbench available. It becomes dormant and remains eligible for restoration.
- **Reload** restarts a loaded workbench from its context menu in the Projects
  sidebar. Another workbench that you are using stays in front unless the
  reload has to ask.
- **Unload** releases the renderer and marks the workbench as explicitly
  unloaded. Its project or catalog entry remains available.
- **Dismiss** unloads an arbitrary workbench and removes its Workbenches entry.
- **Remove Worktree** is a separate git operation that can delete a checkout.
  Its confirmation dialog previews uncommitted paths: clean worktrees offer
  **Delete**, while dirty worktrees require **Force Delete** and discard the
  listed changes. Very large previews show at most 1,000 paths plus the number
  omitted. The dialog also says when the worktree has unsaved edits, including
  edits that exist only as a backup, because they are lost with the folder.
  Treat it as destructive; it is not a synonym for unload or dismiss.

Hidden loaded workbenches still use memory and processes. Suspend or unload
them when fast switching is less important than resource use.

### Unsaved Edits

The Projects sidebar shows a dot at the end of the row of each workbench with
unsaved edits. A workbench that is not loaded gets a dimmed dot when its edits
exist only as a backup, and its tooltip says "Unsaved edits, backed up". A
collapsed project or section shows a dot for the rows it hides. As in VS Code's
own indicators, edits that Auto Save writes after a short delay do not count. If
such edits are still unsaved 3 seconds after the last change, for example because
the save failed, the dot appears. A folder that is open in another desktop window
shows no dot here. In the browser, backups made in another tab count too, and
Hucode notices them when a workbench changes state or the Omni shell gets focus.

On desktop, a hosted workbench treats unsaved edits as a regular VS Code window
does. Each operation backs the edits up or asks, depending on `files.hotExit`:

| Operation | `off` | `onExit` (default) | `onExitAndWindowClose` |
| --- | --- | --- | --- |
| Quit, or close the last window on Linux and Windows | ask | back up | back up |
| Reload a workbench or the Omni window | ask | back up | back up |
| Close an Omni window while Hucode keeps running | ask | ask | back up |
| Suspend, unload, or dismiss a workbench, or reopen it in a normal window | ask | ask | back up |

Hucode shows the workbench that asks, or one that needs more than a few seconds
to decide. **Cancel** keeps the window and all of its
workbenches open. **Don't Save** discards edits only when the workbench really
shuts down, so nothing is lost if you then cancel in another workbench. Changes
made after that answer are backed up, whatever the setting says. Running
terminals, debug sessions, and chat sessions in a hosted workbench can ask in
the same way when you quit.

Backed-up edits return the next time the folder opens, in Omni or in a regular
window. After a crash, Hucode restores the last backup, which it writes about a
second after each edit. If a workbench stops responding, Hucode asks whether to
close or reload it anyway, which loses edits that were not backed up yet. If the
workbench has recovered by the time you answer, it backs up or asks as usual,
and a save prompt that was already open is the one that counts. **Cancel** keeps
the workbench open even if you have answered that prompt.

In the browser, closing a workbench (suspend, unload, dismiss, or reopen in a
normal window) or reloading it backs up its unsaved edits first, and they return
the next time the folder opens. **Developer: Reload Window** inside a workbench
works like a reload from Omni. Hucode asks instead when `files.hotExit` is `off`
and there are unsaved edits, when a backup cannot be written, when something else
in the workbench objects, or when the workbench does not respond to the request
within a few seconds. **Cancel** keeps the workbench and its text. **Close
Anyway** and **Reload Anyway** go on without asking the workbench again, and the
edits that were not backed up are lost. Automatic backups also run while
`files.hotExit` is `off`, so the folder can open again with a slightly older
version of the unsaved text. Closing or reloading the browser tab is still up to
the browser's own prompt.

Hucode does not ask, and cannot protect new text, while the workbench is still
loading and has not connected to Omni yet. It also does not ask when a workbench
stops responding after it agreed to close or reload, because it may already have
shut down. The same goes for a reload when a workbench that still runs an older
Hucode version does not respond.

## Without an Open Workbench

While no workbench is open, or when the active one crashed, the Omni window
shows a landing view in place of the workbench. It offers **Add Project** and
**Open Folder as Workbench**, or says how to reopen the crashed workbench.

On Windows and Linux, the title bar then starts with a button for the
application menu. Click it, press `Alt` and then `Enter`, or open a menu directly
with its mnemonic such as `Alt+F`. It contains the full VS Code menus. Once a
workbench is open, the workbench's own menu replaces the button.

Entries that need a workbench are greyed out: the workspace entries of **File**,
the **Run** and **Terminal** menus, searching and replacing in files, profiles,
and everything that opens, moves, or arranges views, panels, and editors. A
submenu such as **Switch Editor**, **Switch Group**, **Panel Position**, or
**Activity Bar Position** still opens, but its entries are grey. Editor commands
behave as they do in VS Code with no editor open: some look available and do
nothing.

Set `window.menuBarVisibility` to `hidden` to hide the button. Every other value
shows it all the time, including `toggle`, which hides a workbench's menu bar
until you press `Alt`.

With `window.titleBarStyle` set to `native`, the window has its native menu bar
instead of the button, unless `window.menuStyle` is `custom`. The native menu bar
is there from the first launch, before any workbench has opened. It does not
grey out the entries that need a workbench, which then mostly do nothing. macOS always uses its own menu bar,
and the browser has no application menu here.

## Profiles and Appearance

Each hosted workbench uses normal VS Code profile behavior. On startup it uses
the profile associated with its folder, or Default when there is no association.
You can switch that workbench to another profile from the standard Profiles UI;
the switch updates its settings, keyboard shortcuts, storage, and extensions
without changing the Omni shell or sibling workbenches.

The Omni shell uses a stable internal Default profile for its own services. It
does not scope the project catalog, choose hosted-workbench profiles, or grant
hosted capabilities. Hucode therefore provides one **New Omni Window** action,
not a profile-specific Omni-window variant. Profile-switching commands and
shortcuts are routed to the active hosted workbench.

To keep one Omni window visually coherent, the shell follows the active hosted
workbench's resolved light, dark, or high-contrast colors, including relevant
color customizations. It also follows the active workbench's Modern UI and
uppercase-view-header settings. This projection is temporary: it does not
write the shell profile, alter Settings Sync, or change another workbench. Theme
IDs, editor token colors, file and product icons, zoom, and display language are
not projected.

When focus moves to Projects, the shell keeps the last active workbench's
appearance. It returns to its own fallback appearance after the last hosted
workbench is removed.

## Live Workbench Ownership

Within one running desktop application, a canonical folder or workspace path
has at most one live owner across regular windows and hosted workbenches. If an
Omni action, Quick Pick, file or folder open, or external launch requests an
already-open path, Hucode focuses the existing regular window or activates the
exact hosted workbench in its owning Omni window instead of opening a duplicate.

Projects rows use a restrained window indicator when a target is open in
another Omni window or a regular window. Selecting that row follows the owner.
Reopening a hosted workbench in a standalone window is an explicit transfer:
Hucode first completes the hosted unload handshake, then opens and records the
regular owner. A veto or failed open keeps or restores the hosted owner.

Startup restore is arbitrated globally on desktop. Only one session restores a
duplicate project claim; a losing retained arbitrary workbench remains in its
session as unloaded so it can still be selected later.

## Startup Restoration

`hucode.omni.restoreHostedWorkbenches` controls which previously desired-loaded
workbenches start immediately:

- `active` restores only the last active workbench and leaves the rest dormant.
  This is the default.
- `all` restores every desired-loaded workbench.
- `none` leaves all desired-loaded workbenches dormant until selected.

This setting applies to both desktop Omni and serve-web Omni.

On desktop, the same rule applies after the whole Omni window reloads, for
example through **Developer: Reload Window**. Under the default, workbenches
that were loaded in the background therefore become dormant. Workbenches that
you unloaded or that crashed do not come back on their own. If you cancel the
reload, every workbench keeps running.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `hucode.omni.restoreHostedWorkbenches` | `active` | Choose `active`, `all`, or `none` for eager startup restoration. |
| `hucode.omni.treeIndent` | `8` | Set Projects tree indentation from 4 to 40 pixels. |
| `hucode.omni.workbenchItemLayout` | `default` | Use `default` two-line or `compact` single-line rows for arbitrary workbenches. |
| `hucode.omni.worktreeItemLayout` | `default` | Use `default` two-line or `compact` single-line rows for project worktrees, or `branchPriority` two-line and `compactBranchPriority` single-line rows led by the branch unless the worktree has a custom name. |
| `hucode.omni.showWorktreePaths` | `true` | Show paths for root and linked project worktrees. Arbitrary workbench paths remain visible. |
| `hucode.omni.showInlineIcons` | `true` | Show compact branch and folder icons beside row metadata. |
| `hucode.omni.titleBar.projectControls.enabled` | `true` | Show project controls in the custom title bar when the Projects sidebar is hidden. |

## Desktop and Serve-Web

Desktop Omni hosts each workbench in an Electron `WebContentsView` within one
native window. Serve-web Omni provides the same shell model in the browser and
hosts workbenches in same-origin iframes.

Start the web shell with:

```sh
hucode serve-web
```

Hucode-specific web routes are enabled by default. Pass `--no-omni` to keep
upstream behavior instead: `/` is the regular workbench and the Omni routes do
not exist. By default, routes beneath the configured server base path are:

| Route | Surface |
| --- | --- |
| `/` | Omni shell |
| `/omni` | Omni shell alias |
| `/workbench` | Regular standalone web workbench |
| `/omni/workbench` | Hosted workbench used by Omni iframes |

Serve-web workbench ownership is tab-local. Within one Omni tab, normalized
paths identify one resident workbench, and concurrent opens converge on that
instance after asynchronous folder checks. The server-backed project catalog
is still shared, but it does not make hosted renderers or active-workbench
state global. Path comparison cannot collapse distinct server-side symlink
aliases, so aliases may produce separate workbenches within one tab.

Different tabs, browser profiles, devices, and origins may therefore host the
same path independently. Hucode does not use Web Locks, cross-tab messages, or
server-side leases to activate or exclude another tab.

The server-backed catalog is stored in `hucode/projects.json`. Hosted-workbench
lifecycle overlays are stored in the top-level tab's `sessionStorage`. They
survive a reload, but one tab cannot overwrite another tab's restore intent.
A duplicated tab may begin with the browser's copied session snapshot and then
restore and evolve independently.

## Current Scope

Omni's hosted-workbench path is centered on single-folder workbenches. VS Code
workspace files, multi-root workspaces, remote-authority windows, and empty
workbenches continue through standalone workbench behavior rather than being
fully managed as hosted Omni entries.

For implementation details and invariants, see
[Hucode Architecture](architecture.md).
