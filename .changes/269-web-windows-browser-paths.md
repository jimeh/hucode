fix(omni): use server paths in Omni from a browser on Windows

Omni served by `serve-web` on Linux or macOS now works in a browser on Windows
as it does in other browsers. Before, Hucode rewrote server folders such as
`/home/me/repo` as `\home\me\repo`, which do not exist on the server. **Add
Project** failed, and so did opening a folder that was not in Projects yet.
**Open in New Window** on a loaded workbench left it running in Omni, instead of
closing it and asking about edits that cannot be backed up.
Projects also showed the folders with backslashes.
