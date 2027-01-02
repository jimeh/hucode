fix(omni): keep every menu of the title bar within reach

On Linux and Windows, hiding the Projects sidebar could leave the last menus and
the **...** button that holds the rest cut off behind the command center, for
example **Go**, **Run**, **Terminal** and **Help**. Menus now move into **...**
whenever the buttons beside them take their room, and **...** stays clear of the
command center in a narrow window. In a very narrow one, the Projects buttons in
the title bar hide to make room for it.
