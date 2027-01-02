fix(omni): open folders of a Windows server in the browser

Omni served by `serve-web` on Windows now shows the files of the folders that you
open. Before, every workbench was empty, and after one page reload in a browser on
Windows no page of the server loaded, not even `/workbench`. An affected server
works again after the update. Omni also no longer lists a folder twice when its
path is written with `/` in one place and with `\` in another.

Unsaved edits that you made in such an empty workbench are still on disk, but Omni
does not show them. To get them back, open `/workbench?folder=<path>` and save
them. Write the path exactly as Omni opened it before, including slashes and
letter case: `c:\repo` in a browser on Windows, and `C:/repo` or `c:/repo` in
any other browser.
