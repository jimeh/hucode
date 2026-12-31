fix(omni): keep a dismissed workbench closed while its folder is checked

A workbench that you dismiss, unload, or suspend in Projects while Hucode still
checks its folder now stays that way. Before, on a slow or disconnected drive the
row could come back once the check ended, sometimes with "The folder is missing
or unavailable".
