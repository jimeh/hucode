fix(omni): make the Projects sidebar usable from the keyboard

Arrow keys, Enter, and the other list shortcuts now act on the Projects sidebar
while it has focus, instead of going to the active workbench. A background
refresh no longer moves the row you navigated to, and opening a workbench or
worktree that is missing or unavailable now shows an error.
