fix(omni): keep unsaved edits when a web workbench reloads

Reloading a workbench in Omni served by `serve-web` right after typing no longer
loses the edit. Hucode backs up unsaved changes first and restores them after
the reload. If it cannot back them up, or the workbench does not respond, Hucode
asks before it reloads, and **Cancel** keeps the workbench and its text. It does
not ask when the workbench may already have shut down. Text typed while a
workbench is still loading, before it has connected to Omni, is not protected.
Unloading a workbench right after typing now works as well.
