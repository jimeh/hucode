fix(omni): keep hosted workbench title bars in the active color

Switching workbenches in Omni could flash the title bar and status bar in their
inactive colors, and a workbench opened from the Projects sidebar could stay
that way. They now follow the focus of the Omni window, so they only turn
inactive when the window itself does.
