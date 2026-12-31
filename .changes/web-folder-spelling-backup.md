fix(omni): find unsaved edits when a folder opens under another spelling

On a server that ignores letter case, such as one on macOS or Windows, opening
`/repo/foo` in Omni in the browser when Projects has `/repo/Foo` could show the
workbench without its unsaved edits. Omni now opens a folder that it knows under
the spelling in Projects, or under the other spelling when only that one has
unsaved edits. No edits were deleted before, and none are moved now.
