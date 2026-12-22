# theme dev tools

Two ways to see a CSS change without restarting Firefox every time.

- `preview.mjs` serves the folder in any browser, live reloads pages on save, and pushes the real `--tinter-*` tokens from `userChrome.css` into the page.
- `live-reload.js` runs inside Firefox and reapplies `userChrome.css` on every save, so the actual browser chrome updates as you type.

## preview server

```sh
node dev/preview.mjs            # http://127.0.0.1:8788/
node dev/preview.mjs --no-open  # same, without launching a browser
PORT=9000 node dev/preview.mjs  # different port
```

It serves the profile `chrome/` folder. Every page gets the palette from `userChrome.css` as `--tinter-*` variables, and an event stream that reloads the page when any HTML or CSS file changes.

`/` opens `theme-demo.html` when it exists, otherwise the first HTML file, otherwise a folder index. The old demo page exposed `palettes` and `applyPalette` hooks. A page with those hooks also gets its JS palette replaced, so sliders and the copy button work on the real values.

## live reload in Firefox

Firefox reads `userChrome.css` once at startup. The stylesheet service ignores later registrations of that file, and unregistering it does not repaint either. A plain re-register is a no-op.

What does work is a second copy registered as an agent sheet. It applies instantly and reaches into shadow trees. This snippet does that.

Copy the file, open the Browser Toolbox console, paste, and leave it running:

```sh
pbcopy < dev/live-reload.js
```

Browser Toolbox: Tools, Browser Tools, Browser Toolbox (Cmd+Opt+Shift+I). It needs `devtools.chrome.enabled` and `devtools.debugger.remote-enabled`, both already true in this profile.

Then save `userChrome.css` and the chrome updates within about half a second. The console logs each apply with timing.

Helpers available after pasting:

- `__fxThemeReload()` reapply now.
- `__fxThemeState()` show the watched files and the staged copy in use.
- `__fxThemeStop()` stop watching, leaving the last copy applied.

The startup sheet beats a runtime agent sheet on normal declarations, so the copy gets `!important` on every declaration before it is registered. Keyframe and `@font-face` descriptor blocks are left alone. The live copy then behaves like the theme's important rules, which is how this file is written anyway.

Limits worth knowing:

- Deleting or renaming a rule does not undo it until you restart, since the startup copy keeps applying. Restart Firefox for structural edits. Value tweaks, new rules and layout changes hot reload fine.
- Staged copies live in `chrome/` as `.live-<timestamp>.css` and are deleted on the next apply. They start with a dot, so the watcher skips them. If one is left behind, delete it.
- The tools read `chrome/userChrome.css` only. Anything it pulls in with `@import` comes along for the ride but does not get the `!important` rewrite.
