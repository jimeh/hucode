feat(omni): show unsaved edits and add Reload in Projects sidebar

The Projects sidebar shows a dot on each workbench that has unsaved edits, so
you can see what is left to save without opening every workbench. The dot is
dimmed when the workbench is not loaded and its edits are kept as a backup. A
collapsed project or section shows it for the rows it hides. Edits that Auto Save
is about to write do not count unless they are still unsaved after 3 seconds.

**Reload** in the context menu of a loaded workbench restarts that workbench.
The one you are working in stays in front unless the reload has to ask.

**Remove Worktree** now warns when the worktree has unsaved edits.
