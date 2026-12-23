fix(omni): stop repeating file contents after a hosted reload

After "Reload Hosted Workbench", files opened in that workbench showed their
contents twice, and once more after each further reload. Saving such a file
wrote the repeated contents to disk. Other requests to the main process also ran
more than once. Reloaded workbenches now read and run everything once.
