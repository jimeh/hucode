fix(omni): restore workbenches after an Omni window reloads

Reloading the whole Omni window on desktop, for example with **Developer: Reload
Window**, now brings its workbenches back. They return the way they do when
Hucode starts, following `hucode.omni.restoreHostedWorkbenches`. Before, they
stayed closed until you opened each one from Projects, and the next start of
Hucode could forget them too. Unsaved edits return with their workbench.
Workbenches that you unloaded stay unloaded.
