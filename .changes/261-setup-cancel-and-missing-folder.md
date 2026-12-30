fix(omni): explain a cancelled setup and a missing workbench folder

When you cancel the first-run setup of a Hucode server, the page now says that
Hucode did not start and offers **Try Again**. It used to stay blank.

**Add Workbench** now shows an error that names the folder when the folder no
longer exists. It used to add the row to Projects without saying that it could
not be opened.
