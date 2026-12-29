fix(server): create profiles together with their workspace

With server-side user data, opening a `serve-web` URL that names a new profile
now creates the profile and opens the workbench in it. The page used to stay
blank, and in an empty window the failure also stopped other folders from
opening until the server was restarted.
