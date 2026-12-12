# Guided Publish demo

From the repository root, install the development dependencies with `npm ci` once. Run `npm run demo:publish` to replace [the README GIF](../../docs/assets/guided-publish.gif). The script runs directly from source and works offline after installation.

[capture.ts](capture.ts) supplies sample drafts, thread context and timed keystrokes to the actual Guided Publish TUI. Saving edits only changes the in-memory draft. The demo backs out of confirmation and exits without contacting a provider or reading a review workspace.

- Edit the sample data and `steps` in [capture.ts](capture.ts) to change the story or timing. Each delay is the time in milliseconds to hold the frame after the input. The first frame has no input.
- Edit [render.mjs](render.mjs) for terminal colors, fonts and spacing. Keep the title static so the reviewer can follow the TUI itself.
- Watch the result through one loop. Check the code preview, editor cursor, `+resolve` toggle and final confirmation. Commit the regenerated GIF with the changes it illustrates.

The renderer uses the first installed font from Consolas, Menlo, DejaVu Sans Mono and Liberation Mono. Install a system emoji font for the attribution icon. The reference recording uses Consolas and Segoe UI Emoji on Windows. The same inputs and timings are replayed on every run, but different fonts or platforms can change the pixels.
