# Hucode Architecture

## Product Goal

Hucode is a VS Code fork with a persistent project manager shell around one or
more hosted workspaces. The shell owns global navigation, project/worktree
state, and workspace lifecycle. Individual workspaces continue to run as mostly
normal VS Code workbenches, hosted in Electron on desktop or iframes on web.

The core user experience is:

- one or more native Omni windows
- a serve-web Omni shell at `/`, with `/omni` as its explicit route
- a left-side Projects surface
- saved projects with nested git worktrees
- fast switching between resident workspaces
- explicit restore-pending, loading, active, loaded, dormant, unloaded,
  missing, and crashed workspace states

## Runtime Shape

### Omni Shell Renderer

The Omni shell is a Hucode-owned renderer and workbench bootstrap. It owns:

- shell layout and Hucode-local workbench parts
- Projects UI and project/worktree commands
- shell-level command routing
- hosted-workspace state display
- focus handoff between Projects and the active hosted workspace

The shell lives primarily under `src/vs/hucode/browser/`,
`src/vs/hucode/electron-browser/`, and `src/vs/hucode/omni.desktop.main.ts`.
Shared shell contracts live under `src/vs/hucode/common/`. Hucode-specific
shell parts should stay in Hucode-owned files rather than layering behavior
onto `src/vs/sessions/browser/*`.

### Hosted Workspace Renderers

Each loaded desktop workspace runs in its own Electron `WebContentsView`. A
hosted workspace loads the normal workbench HTML and boots the standard desktop
workbench bundle, not a special Omni-only bundle. Hosted-only services or
contributions must be imported into the standard desktop path when they need to
run inside embedded workspaces.

Serve-web hosts workspaces in same-origin browser iframes instead of Electron
views. The iframe URL targets the dedicated `/omni/workbench` route, which
boots a normal web workbench plus the hosted Omni bridge modules; the regular
`/workbench` route never loads them. Browser overlays use normal DOM stacking
above the iframe surface; the desktop screenshot-overlay fallback is not used
on web.

The shell treats each workspace as a hosted unit with:

- worktree identity
- native view bounds
- visibility and z-order
- focus state
- lifecycle state
- unload and shutdown handshake state

Each hosted renderer remains an ordinary VS Code profile consumer. Desktop
creation resolves the folder's upstream workspace-profile association, with
Default as the fallback, and profile switching stays inside that renderer. The
Omni shell itself is pinned to an internal Default profile; neither that profile
nor profile equality participates in hosted-shell trust, project visibility, or
workbench admission.

Desktop and web share `HostedWorkspaceStateModel` for path indexing, active
selection, ready transitions, sidebar state, and public state projection. The
desktop `ResidentHostedWorkspacesController` injects Electron view behavior;
the web `WebHucodeShellController` injects iframe, timer, and browser-message
behavior. Keep controller orchestration changes in sync across both adapters
unless the difference is explicitly platform-specific.

The complete `IHucodeShellService` contract is controller-internal: desktop
implements it in the main process, while web implements it in the shell
renderer. Desktop never publishes that complete service as renderer IPC.
Instead, each renderer role receives a disjoint capability:

- the exact Omni shell renderer gets an owner-bound shell-controller
  `MessagePort` with its window identity fixed by the main process;
- each hosted workbench gets a generation-scoped hosted-shell `MessagePort`
  with its instance identity fixed by the connection; and
- ordinary workbench renderers receive neither capability.

The desktop shell-controller client bounds both its initial readiness wait and
each cancellable port-acquisition attempt. It keeps retrying acquisition in the
background after transient denial, rejection, or timeout, so later calls and
state events can recover without reloading the renderer. The client gives up a
connection when its port reports `close` or a bounded operation times out, and
later calls use a replacement. Calls that can wait for the user have no response
timeout and settle when their connection ends. A round-tripped operation
rejection proves that the response path remains live and preserves the current
connection. An interrupted operation is never replayed because delivery may be
ambiguous.

Current web-hosted iframes use the same hosted-shell contract and policy over a
per-instance `MessagePort` (`vs/base/parts/ipc` + `ProxyChannel`). The parent
and child accept only the current typed protocol and capability set; missing or
mismatched metadata fails closed. A server deployment therefore requires a
full browser-page reload instead of adapting cached hosted-shell method
clients. This is separate from the independently versioned hosted unload
protocol. Same-origin window `postMessage` is only used for the bootstrap
handshake: `Ready` and `Focus` from the iframe, and the `Port` transfer from the
shell.

Hosted workbenches publish a minimal resolved appearance snapshot over this
trusted capability. It contains the base color scheme, registered colors needed
by shell-owned surfaces, and the two Modern UI presentation flags. The shell
caches snapshots by hosted instance and projects only the active instance onto
its DOM classes and CSS variables. Projection never writes configuration,
profile storage, or Settings Sync, and stale connection generations cannot
replace a current snapshot.

### Serve-Web Routing

Hucode serve-web enables its web routes and Projects API by default through the
inner server's `--hucode-web-omni-root` argument. Pass `--no-omni` to keep
upstream behavior instead: the regular workbench at `/` and no Hucode web
routes. By default:

- `/` loads the Omni Projects shell
- `/omni` also loads the Omni Projects shell
- `/workbench` loads the regular workbench
- `/omni/workbench` loads the hosted workbench used by shell iframes
- trailing-slash aliases of those routes redirect to the canonical path while
  preserving query parameters

The `/omni` and `/omni/workbench` pages open new windows on `/workbench`, not on
their own route: the first is the shell, and the second only works as an iframe
of the shell. The shell also reads a `file:` folder as a folder on the server,
because projects are stored as server paths. For workspace files, and in a
hosted workbench, `file:` means the browser's own file system, as in the regular
workbench. Both rules live in
`src/vs/code/browser/workbench/hucodeWebWorkspaceOpen.ts` and depend on the
configuration that the server injects, not on the page URL.

Hucode route selection lives in `src/vs/server/node/hucodeWebOmniRoutes.ts` and
`src/vs/server/node/hucodeWebClientServerIntegration.ts`. Keep
`webClientServer.ts` as a thin integration point that delegates routing and
Hucode workbench configuration into those companions.

### Desktop Main-Process and Web Server Services

On desktop, the project manager and hosted workspace controller are
main-process services. They coordinate shared state across the Omni shell and
hosted workbench renderers.

Key services:

- `src/vs/platform/projectManager/node/projectManagerMainService.ts`
  owns project records and worktree orchestration.
- `src/vs/platform/projectManager/node/gitWorktreeService.ts` wraps
  git worktree operations.
- `src/vs/hucode/electron-main/shellMainService.ts` owns hosted workspace
  creation, restore, focus, shutdown, and command forwarding.
- `src/vs/hucode/electron-main/desktopWorkbenchOwnership.ts` is the sole
  canonical-path admission authority across regular and hosted windows.
- `src/vs/platform/browserView/electron-main/browserViewMainService.ts` owns
  integrated browser views and hosted-workspace browser ownership.

The `projectManager` channel remains a main-process shared service. Shell
administration and hosted-to-shell requests use the two authenticated,
least-authority `MessagePort` capabilities above; there is no global desktop
shell-service channel.

Serve-web reuses the project manager service from the shared `node` layer
through `HucodeWebProjectManagerServer`. The HTTP/SSE adapter stores its data
under the server user-data path and is active unless serve-web runs with
`--no-omni`. Browser requests must be same-origin (cross-origin `Origin`
headers are rejected and POST bodies must be JSON) so the mutating API stays
safe even with `--without-connection-token`.

Serve-web user data has two startup modes. `server`, the default, makes the
separate `<server-data-dir>/data/WebUser` namespace authoritative for profile
files, the web profile catalog, and application/profile/workspace state.
`browser` retains the upstream IndexedDB/local-storage ownership. The Rust CLI
selects the mode with `--user-data-storage`, and the Node server injects that
trusted choice into every regular, Omni-shell, and hosted-workbench route.
Before `BrowserMain` constructs profile or storage services, the Hucode web
entrypoint initializes the versioned server manifest or offers to migrate
known logical browser resources through a staged, generation-checked API.

First-run setup never deletes user data that it did not stage itself. A browser
without data of its own adopts whatever `User`, `State`, and `profiles.json`
already hold, in place and without a prompt. A browser with data asks first, and
offers the server's data as the first choice when there is some. Adoption also
adds a catalog entry for every folder in `User/profiles` that `profiles.json`
does not list, because the workbench's `cleanUp()` deletes unlisted folders soon
after startup. An invalid `profiles.json`, or a profile folder whose name cannot
be a profile identifier, moves to a backup folder. When adoption has to add
entries to a `profiles.json` that is a symbolic link, it copies the link to a
backup folder and replaces it with a file. The link's target never changes.

Using browser data or starting fresh replaces the server's data. The old entries
move by rename to `WebUser/backups/<UTC time>/`, which has the same layout as
`WebUser`. Hucode neither prunes these folders nor removes them in Reset User
Data, and they can hold sensitive settings. A symbolic link moves as a link, so
a relative one points elsewhere while it is in a backup. Before the first move,
the manifest records the state `committing` and the backup folder. Writing
`ready` is the commit point. A failure before that point moves the old data back
and returns the server to its uninitialized state. If a crash or a failed undo
leaves a `committing` manifest behind, the server settles it, forward if
possible and otherwise back, before it admits any other operation. When it goes
back, it also moves the staged data to a backup folder instead of deleting it.
Parts of that data were in place while no server guarded them, so the user can
have added files.

To restore replaced data, stop the server and move the live `User`, `State`,
`profiles.json`, and `manifest.json` aside. Then move the backup's entries in,
start the server, and choose Use Server Data if asked. The manifest has to go,
because only a server without one runs adoption and repairs the catalog.

The server exposes `WebUser/User` through the existing remote file provider,
a dedicated web-profile channel, and Node-hosted SQLite databases under
`WebUser/State` through the common storage protocol. This namespace is not the
remote extension host's `data/User` tree. Browser mode never registers or uses
these authorities. In server mode, the browser IndexedDB provider remains only
as the migration and rollback source; there is no live mirror or merge.
Workspace identifiers are hashed, profile identifiers and migration paths are
validated, state writes are serialized per database, and cross-client changes
are broadcast for every storage scope.

The server-backed remote filesystem facade owns each open `WebUser` handle by
the exact logical IPC connection context that opened it. Final connection
removal queues cleanup behind admitted WebUser operations, closes only that
context's remaining handles, and shares claim-once close state with explicit
close. Server shutdown drains the same queue and closes every remaining tracked
handle before disposing the underlying filesystem provider. Reconnection grace
retains the original logical context, so temporary transport loss does not
release handles that the returning client still owns. Clients get a handle
number that is never reused in the server process and is too large for a file
descriptor, because first-run setup closes handles that clients still hold and
the operating system reuses their descriptors. A closed or unknown handle is
rejected. Handles outside `WebUser` remain plain descriptors.

Secret storage, authentication sessions, cookies, and connection credentials
remain browser-local in both modes and are excluded from migration. Settings
files may themselves contain sensitive values, so selecting server mode means
trusting and backing up the server data directory. A server-mode bootstrap or
persistence failure is surfaced to the user and never falls back silently to
browser authority. The Reset User Data action warns that server mode erases
shared non-secret data for every connected browser; it does not erase the
browser migration copy or browser-local secrets and sign-ins.

## Core Subsystems

### Project Manager

The project manager stores the user-defined project list and worktrees. Desktop
exposes one main-process service to the Omni shell and hosted workbench
renderers through the `projectManager` channel. Serve-web hosts the same shared
Node service behind its HTTP/SSE adapter.

Responsibilities:

- add and remove saved projects
- discover and refresh git worktrees
- create and remove worktrees through git
- persist ordering, labels, pinned state, and last active worktree
- share project/worktree watchers globally instead of duplicating them per
  renderer

### Workbenches And Projects Surface

The Omni sidebar surface is shell-owned under
`src/vs/hucode/browser/parts/projectsPart.ts`. It is not a normal registered
workbench view/container in the Omni sidebar.

It projects the global project manager's combined project and arbitrary-folder
catalog through one session's hosted-workbench lifecycle overlay. Arbitrary
entries persist independently of hosted
renderer instances: unload removes the instance but retains the entry, while
dismiss removes the entry after a successful unload. When a retained path
becomes a project worktree, the project record becomes authoritative and the
catalog entry is removed.

A dismissal in another session does not force-close a live instance. The
remaining instance is shown as session-only until it unloads. If removing a
project orphans a restorable instance, that session persists an adoption and
retries saving the folder globally with capped backoff.

This keeps Explorer, Search, SCM, and other standard sidebar behavior from
leaking into the Omni shell. Hosted workbenches can still deregister redundant
views in their own renderer context without affecting normal desktop windows.

### Hosted Workspace Controller

Resident hosted workspaces are keyed by worktree path. Hidden workspaces stay
loaded and can become active again without being recreated.

Important lifecycle rules:

- restore must share one in-flight restore promise
- restore must choose one active workspace, including older state without an
  explicit active entry
- a workspace becomes loaded or active only after the child workbench reports
  `LifecyclePhase.Restored`
- unload and app quit must run the normal renderer unload handshake before a
  hosted `WebContentsView` is destroyed
- on desktop, the main process runs that handshake as part of the owning
  window's unload, and a veto from any hosted workbench keeps the window open
- hosted browser views owned by a workspace must be destroyed separately
- desired-loaded workbenches not selected for eager startup are represented as
  `dormant` without creating a renderer; activation materializes them on demand
- a committed reload of a desktop Omni window destroys its hosted workbenches,
  releases their ownership, and returns the controller to its state before the
  first restore; the normal restore path then runs again, and a vetoed reload
  changes nothing
- that restore starts only after the new shell document has loaded, because the
  window configuration is replaced only then
- callers wait for that document within a bound; after it they go on without a
  restore, and an open then creates nothing
- a reload abandons a restore or an open that is still running; callers that
  waited for the abandoned restore wait for the next one instead, and the
  abandoned work keeps no ownership and changes no retained record afterwards

The `hucode.omni.restoreHostedWorkbenches` setting controls eager startup on
desktop and serve-web. `active` (the default) restores the last selected
workbench and leaves the rest dormant, `all` restores every desired-loaded
workbench, and `none` leaves every desired-loaded workbench dormant.

### Live Workbench Ownership

Desktop uses one main-process ownership coordinator for every ingress that can
open a folder or workspace: shell actions, restore and recovery, hosted
navigation, external opens, and regular-window creation. The coordinator
canonicalizes filesystem paths, arbitrates reservations atomically, and binds
publish and release to a generation. A stale crash, close, or open completion
therefore cannot clear or replace a newer owner.

Regular windows and hosted workbenches are both seeded into this authority.
Opening an existing owner produces a typed focus result rather than another
renderer. A hosted-to-standalone reopen is a generation-safe transfer with an
unload preparation step; failure or veto retains the hosted owner. Persisted
duplicate restores use deterministic activity and window ordering. Losing
project claims are discarded, while losing retained arbitrary workbenches stay
unloaded in their session.

Serve-web keeps live ownership inside each Omni tab. Its
`HostedWorkspaceStateModel` indexes instances by the server-configured path
comparison key, and open paths re-check that index after asynchronous folder
preflight so concurrent requests in one tab converge on one renderer. The
retained-workbench catalog uses the same comparison boundary for arbitrary
folders.

The combined project and arbitrary-workbench catalog remains server-backed and
shared, but it does not own live
browser renderers. Separate tabs, browser profiles, devices, and origins may
host the same path independently; serve-web does not use Web Locks, cross-tab
activation messages, or server-side ownership leases.

### Integrated Browser Views

Integrated browser `WebContentsView`s inside hosted Omni workbenches are
top-level `contentView` siblings, not children of the hosted workspace view.
The hosted view is used to calculate offsets and synchronize visibility and
z-order.

This avoids native hit-testing failures where browser contents are visible but
not interactive.

### Command And Focus Routing

The Omni shell receives native menu/action IPC in the shell renderer. Projects
actions stay local to the shell. Workspace-level actions and keybindings are
forwarded to the active hosted workspace.

Routing policy should stay command-id based and close to the layer that consumes
it. Generic workbench files may import same-layer `hucode*` helpers or lower
platform helpers, and should not import from `src/vs/hucode/*`.

**With one deliberate exception, enforced rather than assumed.**
`src/vs/platform/windows/electron-main/windowsMainService.ts` does import from
`src/vs/hucode/electron-main/`. `eslint.config.js` allow-lists
`vs/hucode/common/**` and `vs/hucode/electron-main/**` in its `hasNode` block,
which covers the `node`, `electron-utility`, and `electron-main` layers, so the
import is checked rather than merely tolerated.

The reason is a platform mechanic, not history: an external `hucode <file>`
launch never reaches a renderer. It enters `WindowsMainService` directly, so
CLI file and folder routing has to make its Omni decision in main-process code.
Moving those helpers behind an indirection would relocate the dependency
without removing it, and the review that examined this found it would not
materially reduce the upgrade conflict surface.

Treat the allow-list as the definition of the exception. Anything not in it
still follows the rule, and widening it needs the same kind of justification —
a specific mechanic that makes the import unavoidable.

Native replies and utility-process startup can target either the owning window
or a hosted workspace `webContents`. Hucode-specific renderer reply-target
helpers live under `src/vs/platform/window/` so shared window and IPC code does
not need to depend on `src/vs/hucode/*`.

### Extension Filtering

The Omni shell does not need the full user extension set for project/worktree
management. Hucode filters user extensions for the shell through
`src/vs/workbench/services/extensions/common/hucodeExtensionEnablementPolicy.ts`.

Keep this policy centralized so upstream extension scanner and enablement
service changes stay thin during VS Code upgrades.

Two filters apply, and the platforms enforce them at different points:

| Filter | Desktop | Web |
| --- | --- | --- |
| Theme-only user extensions | `hucodeExtensionEnablementPolicy` | same |
| Shell-irrelevant built-ins | `skipBuiltinExtensions`, at scan | enablement |

`skipBuiltinExtensions` is an `INativeEnvironmentService` setting read by
`extensionsScannerService`, which under `serve-web` runs on the server with no
per-route flag. Web therefore cannot skip the scan and disables at enablement
instead, which is enough: `abstractExtensionService` filters by enablement
before the registry delta, so a disabled extension never reaches an extension
host and never activates. The web shell is still *sent* these extensions; it
simply never registers them.

The route distinction is the safety property. `/` and `/omni` are the shell;
`/workbench` and the `/omni/workbench` hosted iframes are ordinary workbenches
and keep normal extension behavior.

Both filters gate on `isOmniShellWindow`, **not** on
`isOmniWindow && !isHostedOmniWorkspace`. Those two flags are readable from the
web client's `payload` URL parameter, which is fine for the UI routing that
consumes them but would let `/workbench?payload=[["isOmniWindow","true"]]` strip
a workbench's extensions and let the shell opt back into loading them.
`isOmniShellWindow` is derived from the server-injected page configuration on
web and from the main-process window configuration on desktop, so the page
cannot set it.

## Product Identity

Hucode product identity is applied through the tracked mixin overlay under
`build/hucode/mixin/stable/`. Root `product.json` and upstream resource files
should remain VS Code OSS in committed source.

Hucode's app release version lives in overlay `hucodeVersion`; upstream
`version` remains the VS Code compatibility version.

## Relevant Upstream Areas

Hucode work most often intersects with:

- `src/vs/code/electron-main`
- `src/vs/platform/browserView`
- `src/vs/platform/projectManager`
- `src/vs/platform/window`
- `src/vs/workbench/electron-browser`
- `src/vs/workbench/contrib/browserView`
- `src/vs/workbench/services/browserView`
- `src/vs/workbench/services/extensions`
- `src/vs/workbench/workbench.desktop.main.ts`
- `src/vs/base/parts/ipc`

Prefer additive seams and Hucode-local files where possible. When shared
upstream files need changes, keep them thin and route policy into Hucode-named
helpers.

## Validation

Use the narrowest validation that covers the change:

- product overlay changes: `pnpm run hucode:validate`
- Hucode TypeScript changes: `pnpm run hucode:compile`
- incremental UI work: `pnpm run hucode:watch` plus `pnpm run hucode:run`
- serve-web UI work: `pnpm run hucode:watch` plus `pnpm run hucode:web`
- project/worktree model changes: run the related `src/vs/hucode/test` or
  `src/vs/platform/projectManager/test` suites when practical

## Design Principles

- keep the shell small and explicit
- preserve upstream workbench behavior inside each hosted workspace
- keep destructive git actions intentional and well-labeled
- prefer additive seams over deep rewrites
- keep Hucode policy in Hucode-named helpers close to the consuming layer
