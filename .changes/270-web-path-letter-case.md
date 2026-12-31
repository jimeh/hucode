fix(omni): compare folders by the server's letter-case rule in the browser

Omni served by `serve-web` now tells folders apart the way the server does,
whatever system the browser runs on. Before, Projects followed the browser's
system. In a browser on macOS or Windows, `/repo/Foo` and `/repo/foo` on a Linux
server counted as one folder, so **Suspend Workbench** on one row could suspend
the other, and **Rename Worktree** could offer the wrong name. When one folder on
a macOS or Windows server was opened in two spellings, the switcher in a
workbench could list it twice, and row actions did nothing in a browser on Linux.
