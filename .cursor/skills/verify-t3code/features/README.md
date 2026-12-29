# T3 Code verification map

Maintained source for verifying user-facing desktop/web UI behaviour. Read this index, then the matching feature file.

## Baseline preconditions

- Built desktop: `vp run build:desktop` (or pass `--executable` / `--app`).
- Disposable home: the CLI seeds `scripts/fixtures/desktop-launch/statev2.sqlite` into a temp `T3CODE_HOME`.
- Seeded thread title: `Release launch check` with message `The release opens and shows this thread.`
- Linux: `xvfb-run` available; no GPU required (software rendering flags).
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from the seeded baseline unless its preconditions say otherwise.
- Prefer ARIA roles, accessible names, and `data-*` selectors over coordinates.
- Run actions through `node --experimental-strip-types scripts/verify/cli.ts run <feature-id>`.
- Restore nothing mutable across features in `all`; each recipe must tolerate the seeded home or restore its own UI state (close overlays).

## Proof and skip reporting

- Capture the user action and the resulting state (screenshot + report.json entry).
- Report an unreachable path with the unmet precondition; do not count a different path as the same feature.
- Behaviour only: do not assert or report pass/fail on timings.

## Features

| Feature | Reach | Success | Owners |
|---------|-------|---------|--------|
| [App launch](./app-launch.md) | Start desktop | Seeded thread row visible | `scripts/smoke-desktop-app.ts`, `apps/desktop/src/window/DesktopWindow.ts` |
| [Sidebar thread list](./sidebar-thread-list.md) | Left chat chrome | `li[data-thread-item]` ≥ 1 | `apps/web/src/components/Sidebar.tsx` |
| [Sidebar thread select](./sidebar-thread-select.md) | Click thread row | Seeded message text visible | `apps/web/src/components/sidebar/SidebarThreadRow.tsx`, `ChatView.tsx` |
| [Sidebar toggle](./sidebar-toggle.md) | Mod+B | Collapse then expand | `apps/web/src/components/ui/sidebar.tsx` |
| [Sidebar resize](./sidebar-resize.md) | Drag sidebar rail | Width changes | `apps/web/src/components/ui/sidebar.tsx`, `threadSidebarWidth.ts` |
| [New thread](./new-thread.md) | Mod+N | Composer editor present | `apps/web/src/hooks/useHandleNewThread.ts` |
| [Composer editor](./composer-editor.md) | Thread composer | Typed text appears | `ComposerPromptEditorTiptap.tsx`, `ChatComposer.tsx` |
| [Composer send](./composer-send.md) | Submit/Send control | User message or usable shell | `ComposerPrimaryActions.tsx`, `ChatComposer.tsx` |
| [Command palette](./command-palette.md) | Mod+K | `[data-testid=command-palette]` | `CommandPalette.tsx` |
| [Model picker](./model-picker.md) | Model chip / Mod+Shift+M | Picker content open | `ProviderModelPicker.tsx` |
| [Settings](./settings.md) | Sidebar Settings | `/settings` or section nav | `SidebarChrome.tsx`, `SettingsSidebarNav.tsx` |
| [Terminal drawer](./terminal-drawer.md) | Mod+J / toggle | Terminal chrome | `ThreadTerminalDrawer.tsx`, `PanelLayoutControls.tsx` |
| [Diff panel](./diff-panel.md) | Mod+D | Diff chrome or empty state | `DiffPanel.tsx` |
| [Window resize](./window-resize.md) | Resize window | Shell still usable | `apps/desktop/src/window/DesktopWindow.ts` |
