fix(omni): open Projects rows clicked during startup

Clicking a workbench or worktree in the Projects sidebar while Omni was still
starting could select the row without opening it. The row now opens as soon as
it can be clicked.
