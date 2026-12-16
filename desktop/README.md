# codeplant desktop app (macOS)

A menu-bar app that runs codeplant on your Mac without a terminal.
The app is a Tauri shell around the `codeplant` CLI that you installed.
It does not bundle Node or codeplant.

The app is behind the `desktop_app` feature flag, which is off by default.

## Layout

- `src/`: all logic, in TypeScript. The root vitest suite tests it with fakes (`test/desktop-*.test.ts`).
- `ui/`: the Tauri adapters for the ports in `src/ports.ts`, and the pages. They contain no decisions.
- `src-tauri/`: the generated Tauri entry point and the plugin registration only. It has no commands.

## Prerequisites

1. Use macOS.
2. Install Rust with `rustup`.
3. Install the Xcode Command Line Tools with `xcode-select --install`.
4. Install Node 22.13 or later and pnpm.
5. Install the codeplant CLI, for example with `npm install -g codeplant`.

## Turn on the flag

Add `desktop_app` to the `flags:` list in `~/.codeplant/config.yml`:

```yaml
flags:
  - desktop_app
```

With the flag off, the app shows only a short notice and Quit.

## Build

1. Run `pnpm install` in the repository root.
2. Run `pnpm tauri build` in `desktop/`.
3. Find the unsigned app in `desktop/src-tauri/target/release/bundle/macos/codeplant.app`.

The build is not signed. The first time, right-click the app in Finder and select Open.

For development, run `pnpm tauri dev` in `desktop/`.

## Manual checks

Do these checks on a Mac after a build.

### AC-20: the build

1. Run `pnpm tauri build` in `desktop/`.
2. Make sure that the build finishes without errors.
3. Open `codeplant.app`.
4. Make sure that the codeplant icon appears in the menu bar.

### AC-19: the running state, the waiting count and notifications

1. Turn on the `desktop_app` flag.
2. Open the app and allow notifications when macOS asks.
3. Select Start in the menu. Make sure that the menu shows "Factory running".
4. Let a job start to wait on a human, for example at plan approval.
5. Make sure that the menu bar shows the waiting count next to the icon.
6. Make sure that a macOS notification appears for the job.
7. Select Stop. Make sure that the menu shows "Factory stopped".

### AC-18: the dashboard window

1. Start the factory on the host and port in `~/.codeplant/config.yml`.
2. Select Open dashboard in the menu.
3. Make sure that a window opens and shows the dashboard.
4. Close the window. Then click a codeplant notification.
5. Make sure that the dashboard window opens again.

### First run

1. Move `~/.codeplant/config.yml` away. With no config file the flag is off, so remove the flag check first or test with a development build.
2. Open the app. Make sure that the first-run window opens and Start is disabled.
3. Select "Create the example config". Make sure that the config opens in your editor and the window shows the doctor output.
