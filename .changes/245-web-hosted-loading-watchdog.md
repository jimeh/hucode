fix(omni): recover serve-web workbenches that never finish loading

In the serve-web Omni shell, a hosted workbench that does not connect within
30 seconds is reloaded automatically, up to twice. If it still does not
connect, it shows as crashed instead of staying in Loading, and selecting it in
Projects reopens it. Screen readers now announce when the active workbench
crashes.
