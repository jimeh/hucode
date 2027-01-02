fix(omni): open folders of a Windows server in the browser

Omni served by `serve-web` on Windows now shows the files of the folders that you
open. Before, every workbench was empty, and after one page reload in a browser on
Windows no page of the server loaded, not even `/workbench`. An affected server
works again after the update. Omni also no longer lists a folder twice when its
path is written with `/` in one place and with `\` in another.

Unsaved edits that you made in such an empty workbench are still on disk, but Omni
does not show them. To get them back, open `/workbench?folder=<path>` on the same
server and save them. The path must match the one that Omni used, including
slashes and letter case. Try `C:/repo` first for a project or worktree. For other
folders, try `c:\repo` if your browser runs on Windows, and `c:/repo` if not. If
the edits do not appear, try the other forms. In the path, write `%` as `%25`, `+`
as `%2B`, `&` as `%26` and `#` as `%23`.
