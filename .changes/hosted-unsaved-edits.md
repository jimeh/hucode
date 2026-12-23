fix(omni): keep unsaved edits in hosted workbenches

Quitting Hucode, closing or reloading an Omni window, and reloading, unloading,
suspending, or moving a hosted workbench could discard unsaved edits without
asking. Hosted workbenches now back edits up or ask first, following the
`files.hotExit` setting like a regular window, and Cancel keeps everything open.
After a crash, the last backup is restored. Running terminals, debug sessions,
and chats in a hosted workbench can now also ask before you quit.
