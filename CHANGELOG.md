# Changelog

All notable changes to Hucode are documented in this file.

## 0.0.110 - 2026-12-30

### Bug Fixes

- **server:** create profiles together with their workspace (#258)

## 0.0.109 - 2026-12-29

### Bug Fixes

- **omni:** keep unsaved edits when a web workbench reloads (#255)
- **server:** keep existing server user data during setup (#256)

## 0.0.108 - 2026-12-24

### Bug Fixes

- **omni:** keep hosted workbench title bars in the active color (#252)
- **omni:** keep unsaved edits in hosted workbenches (#254)
- **omni:** make the Projects sidebar usable from the keyboard (#251)
- **omni:** open Projects rows clicked during startup (#250)
- **omni:** stop repeating file contents after a hosted reload (#253)

## 0.0.107 - 2026-12-21

### Features

- **deps:** upgrade VS Code baseline to 1.151.1

## 0.0.106 - 2026-12-15

### Bug Fixes

- **omni:** tell hosted workbenches when the app restarts (#247)

## 0.0.105 - 2026-12-14

### Features

- **deps:** upgrade VS Code baseline to 1.150.0

## 0.0.104 - 2026-12-09

### Features

- **deps:** upgrade VS Code baseline to 1.149.1

### Bug Fixes

- **omni:** recover serve-web workbenches that never finish loading (#245)

## 0.0.103 - 2026-12-07

### Features

- **deps:** upgrade VS Code baseline to 1.149.0

## 0.0.102 - 2026-11-27

### Features

- **deps:** upgrade VS Code baseline to 1.148.0

### Bug Fixes

- **sessions:** open the Agents window instead of a blank window

## 0.0.101 - 2026-11-20

### Features

- **deps:** upgrade VS Code baseline to 1.147.0

## 0.0.100 - 2026-11-12

### Features

- **deps:** upgrade VS Code baseline to 1.146.0

## 0.0.99 - 2026-11-08

### Features

- **deps:** upgrade VS Code baseline to 1.145.2

## 0.0.98 - 2026-10-29

### Features

- **omni:** add branch-priority worktree layouts (#243)

## 0.0.97 - 2026-10-28

### Features

- **deps:** upgrade VS Code baseline to 1.144.0

## 0.0.96 - 2026-10-25

### Features

- **deps:** upgrade VS Code baseline to 1.143.1

### Bug Fixes

- **build:** fetch integrity-verified package pins despite the npm release-age gate (#242)

## 0.0.95 - 2026-10-16

### Features

- **deps:** upgrade VS Code baseline to 1.142.0

### Bug Fixes

- **projects:** stop retaining project catalog snapshots in desktop IPC (#241)

### Performance Improvements

- replace Hucode synchronous filesystem calls with async I/O (#239)

## 0.0.94 - 2026-10-14

### Features

- **deps:** upgrade VS Code baseline to 1.141.2

## 0.0.93 - 2026-10-14

### Features

- **deps:** upgrade VS Code baseline to 1.141.1

## 0.0.92 - 2026-10-09

### Bug Fixes

- **omni:** keep focus in the hosted workbench after context menu actions (#237)
- **web:** restore profile commands in serve-web shell and regular workbenches (#236)

## 0.0.91 - 2026-10-07

### Features

- **deps:** upgrade VS Code baseline to 1.140.0

## 0.0.90 - 2026-09-27

### Features

- **omni:** persist arbitrary workbenches globally (#231)

### Bug Fixes

- **omni:** keep workbenches visible after shell overlays close (#235)

## 0.0.89 - 2026-09-27

### Bug Fixes

- **extensions:** restore proposed API access for Microsoft extensions (#234)

## 0.0.88 - 2026-09-26

### Features

- **deps:** upgrade VS Code baseline to 1.139.1
- **deps:** upgrade VS Code baseline to 1.139.0

### Bug Fixes

- **release:** restore Linux RPM and Windows arm64 builds (#232)

## 0.0.87 - 2026-09-26

### Features

- **deps:** upgrade VS Code baseline to 1.139.1

## 0.0.86 - 2026-09-26

### Features

- **deps:** upgrade VS Code baseline to 1.139.0

## 0.0.85 - 2026-09-16

### Features

- **deps:** upgrade VS Code baseline to 1.138.0

## 0.0.84 - 2026-09-15

### Features

- **deps:** upgrade VS Code baseline to 1.137.0

## 0.0.83 - 2026-09-15

### Features

- **deps:** upgrade VS Code baseline to 1.136.2

### Bug Fixes

- **migration:** stabilize named-profile source fingerprints (#229)

## 0.0.82 - 2026-09-09

### Features

- **onboarding:** add the modal Hucode onboarding experience (#225)
- **onboarding:** open setup on first desktop launch (#228)

## 0.0.81 - 2026-09-06

### Features

- **migration:** add the reusable editor setup import command (#217)

### Bug Fixes

- **omni:** hide unusable modal move action (#223)

## 0.0.80 - 2026-09-03

### Features

- **deps:** upgrade VS Code baseline to 1.136.1

## 0.0.79 - 2026-09-03

### Features

- **deps:** upgrade VS Code baseline to 1.136.0
- **migration:** apply profile imports with recovery and result reporting (#216)
- **migration:** plan selective profile imports and extension compatibility (#215)

## 0.0.78 - 2026-08-27

### Features

- **deps:** upgrade VS Code baseline to 1.135.0
- **migration:** discover VS Code and Cursor profiles (#212)

### Bug Fixes

- **cli:** respect color scheme on serve-web download page (#213)
- **omni:** preserve sidebar scroll when unloading workbenches (#214)

## 0.0.77 - 2026-08-24

### Features

- **omni:** add an actionable empty workbench view (#209)
- **omni:** rename two-line list layout values to default (#207)

### Bug Fixes

- **omni:** restore Projects sidebar on Linux (#206)

## 0.0.76 - 2026-08-23

### Bug Fixes

- **omni:** allow independent serve-web tabs (#196)
- **omni:** refine Projects sidebar sections (#195)

## 0.0.75 - 2026-08-23

### Features

- **omni:** support independent profiles and global workbench ownership (#194)

## 0.0.74 - 2026-08-19

### Features

- **deps:** upgrade VS Code baseline to 1.134.0

### Bug Fixes

- **omni:** align Projects card with VS Code 1.134

## 0.0.73 - 2026-08-19

### Bug Fixes

- **omni:** align Projects sidebar with Modern UI (#190)

## 0.0.72 - 2026-08-18

### Bug Fixes

- **omni:** restore stalled desktop hosted-shell commands (#189)

## 0.0.71 - 2026-08-15

### Bug Fixes

- **build:** avoid GitHub API rate limits for built-in extensions (#187)
- **web:** prevent mixed Hucode versions in Omni (#186)

## 0.0.70 - 2026-08-14

### Features

- **deps:** upgrade VS Code baseline to 1.133.0

### Bug Fixes

- **dev:** default hucode web to server user data (#185)
- **omni:** align Modern UI styling with VS Code 1.133 (#184)

## 0.0.69 - 2026-08-11

### Bug Fixes

- prevent Projects sidebar scroll races (#183)

## 0.0.68 - 2026-08-10

### Features

- **deps:** upgrade VS Code baseline to 1.132.0

### Bug Fixes

- **build:** exclude musl binaries from Linux packages (#182)
- **build:** source built-in extensions from GitHub (#181)

## 0.0.66 - 2026-08-09

### Features

- **omni:** add a bound hosted shell capability (#167)
- **omni:** bind desktop hosted shell capabilities (#168)
- **omni:** bind privileged desktop shell capabilities (#169)

### Bug Fixes

- **omni:** close hosted shell recovery gaps (#178)
- **omni:** forward Projects commands on serve-web (#175)
- **omni:** harden shell capability recovery (#177)
- **omni:** prevent hosted project stream exhaustion (#176)
- **omni:** recover hosted shell connections (#173)
- **omni:** restore hosted workbench navigation (#172)
- **omni:** restrict hosted shell action forwarding (#166)

## 0.0.65 - 2026-08-05

### Features

- **cli:** default serve-web user data to server storage (#165)
- **omni:** support Modern UI in Projects sidebar (#162)

### Bug Fixes

- **omni:** persist collapsed project state (#164)
- **omni:** show the home parent as ~/ in Projects (#163)

## 0.0.64 - 2026-08-02

### Features

- **web:** persist serve-web user data on the server (#156)

### Bug Fixes

- **web:** load Omni with server-side user data (#161)
- **web:** release server user-data handles on disconnect (#159)

## 0.0.63 - 2026-08-01

### Features

- **omni:** enrich Projects sidebar worktree details (#155)
- **omni:** preview changes before deleting worktrees (#153)

## 0.0.62 - 2026-07-31

### Features

- **deps:** upgrade VS Code baseline to 1.131.0

### Bug Fixes

- **ci:** retry transient Electron downloads (#152)

## 0.0.61 - 2026-07-30

### Bug Fixes

- **web:** preserve panel borders in release builds (#151)

## 0.0.60 - 2026-07-30

### Features

- **upgrade:** detect drift in forked upstream files (#128)

### Bug Fixes

- **distribution:** harden update and verifier reliability (#132)
- **hardening:** close final aggregate review gaps (#148)
- **hardening:** close final integration gaps (#145)
- **hardening:** close remaining aggregate review gaps (#149)
- **hardening:** resolve final review gaps (#147)
- **lifecycle:** preserve workbench state across shutdown vetoes (#140)
- **omni:** bound project event stream resources (#134)
- **omni:** enforce hosted shell ownership boundaries (#138)
- **omni:** harden command forwarding ownership and fallback (#133)
- **omni:** keep web quick switches on the selected workbench (#150)
- **omni:** preserve clipboard and unload fallbacks (#137)
- **omni:** preserve shell ordering and ownership (#130)
- **omni:** stop discarding hosted web workbench shutdown vetoes (#120)
- **projects:** adopt orphaned hosted workbenches (#127)
- **projects:** bound serve-web request admission (#141)
- **projects:** clean up workbenches before project removal (#126)
- **projects:** harden serve-web operation lifecycles (#139)
- **projects:** make serve-web project state durable (#121)
- **projects:** preserve active reads during shutdown (#143)
- **projects:** preserve worktrees through transient Git failures (#123)
- **projects:** prevent Git operations from hanging (#122)
- **terminal:** preserve state between shutdown phases (#144)

### Performance Improvements

- **omni:** bound hosted-workbench shutdown latency (#125)

## 0.0.59 - 2026-07-28

### Bug Fixes

- **omni:** apply the desktop extension policy to the web shell (#119)

## 0.0.58 - 2026-07-27

### Features

- **release:** attest release asset provenance (#112)

### Bug Fixes

- **changelog:** ignore fragments owned by another pull request (#114)
- **omni:** release destroyed hosted workspace controllers (#109)

### Miscellaneous Chores

- merge the 1.130.0 hardening base into mainline (#113)

## 0.0.57 - 2026-07-23

### Features

- **deps:** upgrade VS Code baseline to 1.130.0

## 0.0.56 - 2026-07-23

### Miscellaneous Chores

- **license:** correct Hucode source attribution (#103)

## 0.0.55 - 2026-07-23

### Features

- **cli:** default serve-web to the Omni shell (#102)

### Bug Fixes

- **omni:** restore MRU workbench picker ordering (#99)

## 0.0.54 - 2026-07-22

### Features

- **omni:** suspend hosted workbenches (#97)

### Bug Fixes

- **terminal:** support OSC 52 clipboard in serve-web (#96)
- **webview:** prevent listener buildup during high-fan-out resource loads (#98)

## 0.0.53 - 2026-07-20

### Bug Fixes

- **omni:** enable worktree creation on web (#95)

## 0.0.52 - 2026-07-20

### Bug Fixes

- **omni:** enable project renaming on web (#94)

## 0.0.51 - 2026-07-20

### Features

- **omni:** add Projects tree indent setting (#93)

## 0.0.50 - 2026-07-19

### Features

- **deps:** upgrade VS Code baseline to 1.129.1

## 0.0.49 - 2026-07-19

### Features

- **deps:** upgrade VS Code baseline to 1.129.0

## 0.0.48 - 2026-07-19

### Features

- add retained workbenches to Omni (#91)

### Bug Fixes

- refine retained Omni workbench interactions (#92)

## 0.0.47 - 2026-07-17

### Features

- **linux:** provide Omni window parity (#90)
- **release:** publish and advertise Linux desktop builds (#88)

### Bug Fixes

- brand serve-web with Hucode icons (#84)
- **linux:** make desktop packages safe and correctly branded (#89)

## 0.0.46 - 2026-07-15

### Features

- **deps:** upgrade VS Code baseline to 1.128.1

## 0.0.45 - 2026-07-15

### Bug Fixes

- package OpenVSX signature verifier in serve-web archives (#82)

## 0.0.44 - 2026-07-14

### Bug Fixes

- **release:** restore macOS and Linux x64 builds (#80)

## 0.0.43 - 2026-07-14

### Features

- **release:** publish standalone Hucode CLI assets (#79)

## 0.0.42 - 2026-07-09

### Bug Fixes

- backport upstream automation dialog performance fix (#78)

## 0.0.41 - 2026-07-08

### Features

- **deps:** upgrade VS Code baseline to 1.128.0

## 0.0.40 - 2026-07-07

### Features

- **deps:** upgrade VS Code baseline to 1.127.0

## 0.0.39 - 2026-07-07

### Features

- **deps:** upgrade VS Code baseline to 1.126.0

## 0.0.38 - 2026-07-06

### Features

- add serve-web Omni shell route (#77)

## 0.0.37 - 2026-06-25

### Bug Fixes

- prioritize worktree labels in Projects (#76)

## 0.0.36 - 2026-06-24

### Bug Fixes

- preserve VS Code product version for pending updates (#75)

## 0.0.35 - 2026-06-24

### Bug Fixes

- align Omni worktree ref picker with checkout (#73)

## 0.0.34 - 2026-06-21

### Bug Fixes

- stabilize built-in extension cache for Omni (#72)

## 0.0.33 - 2026-06-18

### Bug Fixes

- separate Hucode and VS Code update versions (#71)

## 0.0.32 - 2026-06-18

### Features

- **deps:** upgrade VS Code baseline to 1.125.0

## 0.0.31 - 2026-06-13

### Features

- **deps:** upgrade VS Code baseline to 1.124.2

## 0.0.30 - 2026-06-11

### Continuous Integration

- catch Copilot VSIX release drift in PRs (#68)
- keep win32 x64 release builds on VS 2022 (#69)

## 0.0.29 - 2026-06-10

### Features

- **deps:** upgrade VS Code baseline to 1.124.0

## 0.0.28 - 2026-06-10

### Bug Fixes

- align serve-web CLI server entrypoint (#66)

## 0.0.27 - 2026-06-10

### Bug Fixes

- keep Hucode serve-web assets aligned (#65)
- use a Hucode shared data folder (#65)

## 0.0.26 - 2026-06-09

### Bug Fixes

- keep macOS serve-web release assets usable (#64)

## 0.0.25 - 2026-06-08

### Bug Fixes

- keep missing hosted worktrees reachable (#60)
- show Hucode update identity in product UI (#62)
- **changelog:** retain PR attribution for unnumbered fragments (#61)

### Code Refactoring

- decouple Omni from agent-session UI (#59)

## 0.0.24 - 2026-06-05

### Features

- **deps:** upgrade VS Code baseline to 1.123.0

## 0.0.23 - 2026-05-30

### Features

- **deps:** upgrade VS Code baseline to 1.122.1

## 0.0.22 - 2026-05-29

### Features

- **deps:** upgrade VS Code baseline to 1.122.0

## 0.0.21 - 2026-05-29

### Features

- **update:** enable built-in Hucode updater (#57)

## 0.0.20 - 2026-05-28

### Continuous Integration

- **release:** publish macOS ZIP assets alongside DMGs (#56)

## 0.0.19 - 2026-05-26

### Bug Fixes

- stabilize Omni worktree delete overlays (#55)
