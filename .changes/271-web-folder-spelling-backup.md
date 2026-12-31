fix(omni): find unsaved edits when a folder opens under another spelling

On a server that ignores letter case, such as one on macOS or Windows, opening
`/repo/foo` in Omni in the browser when Projects has `/repo/Foo` could show the
workbench without its unsaved edits. Omni now opens a folder that it knows under
the spelling in Projects. If you left unsaved edits under another spelling in the
same browser tab, it opens with those, unless there are also some under the
spelling in Projects. **Open in New Window**, the dot in Projects and the warning
in **Remove Worktree** find them too.
