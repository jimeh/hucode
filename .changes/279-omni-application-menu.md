feat(omni): show the application menu with no workbench open

On Windows and Linux, an Omni window without an open workbench now has a menu
button in its title bar. It opens the full VS Code menus, so you can quit, change
settings, or open files before you open a workbench. Entries that need a
workbench are greyed out. With `window.titleBarStyle` set to `native`, a new
profile now has its native menu bar from the start.

**New Omni Window** is now available on Windows.

On Windows, a project that is open in a regular window is now recognized as the
current one in the project switcher.

**Close Workspace**, **Open Recent** in a native menu bar, and `hucode -r` no
longer replace an Omni window and its workbenches. The last two open a separate
window instead.
