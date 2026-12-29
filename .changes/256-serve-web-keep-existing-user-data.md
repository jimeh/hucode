fix(server): keep existing server user data during setup

`hucode serve-web` no longer deletes user data that is already on the server when
a browser first connects. Settings you put in place beforehand, or restored from
a backup, are now used as they are. If the browser has data of its own, Hucode
asks which data to use and offers the server's data first. If you choose the
browser's data or a fresh start, Hucode moves the server's old data to a dated
folder in `data/WebUser/backups`. These backups are kept until you delete them
and may contain sensitive settings. The README explains how to restore one.
