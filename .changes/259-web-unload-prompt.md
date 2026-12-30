fix(omni): ask before a web workbench with unsaved edits closes

Closing a workbench in Omni served by `serve-web` no longer does nothing when the
workbench has edits that cannot be backed up or does not respond. Hucode now
asks. **Cancel** keeps the workbench and its text, and **Close Anyway** closes it
without the edits that were not backed up. This covers suspend, unload, dismiss,
and reopening in a normal window. **Developer: Reload Window** inside a workbench
now backs up unsaved edits before it reloads, like a reload from Omni, instead of
showing the browser's prompt.
