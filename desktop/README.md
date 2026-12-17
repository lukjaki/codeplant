# codeplant desktop app (macOS)

A menu-bar app that runs codeplant on your Mac without a terminal.
The app is a Tauri shell around the `codeplant` CLI that you installed.
It does not bundle Node or codeplant.

## Using the floor

Open the app to see your configured repositories. **Start runner** on the floor or in
the menu bar launches one `codeplant start` process across those repositories.
The floor connects automatically to an existing server. Stop and Restart apply
only to the process the app launched. Closing the floor leaves the menu bar running.
Quit stops an app-owned runner.

Pan and zoom to inspect factories, agent lines and ticket crates. The floor uses
the menu bar's five-second job poll. Lines reflect the configured station drivers
and models. A stage indicates the job state and does not guarantee a live process.
Use **Find** or `/` to search, `0` for the whole map and Escape to go back.
**Eco** lowers rendering resolution and skips camera transitions.

Amber tickets need a decision, review or intervention. Click one and choose
**Inspect ticket** for details and links. GitHub, GitLab and the classic dashboard
open in the default browser. Post comments and approvals on the forge.
Notifications start after the initial job snapshot. Click a notification to
open the work order. Settings controls sound, reminders and startup.

## Layout

- `src/`: all logic, in TypeScript. The root vitest suite tests it with fakes (`test/desktop-*.test.ts`).
- `ui/` contains the Tauri adapters, setup pages and job event bridge.
- `floor/` contains the React UI, job mapping and on-demand PixiJS renderer.
- `src-tauri/`: the generated Tauri entry point and the plugin registration only. It has no commands.

## Prerequisites

1. Use macOS.
2. Install Rust with `rustup`.
3. Install the Xcode Command Line Tools with `xcode-select --install`.
4. Install Node 22.13 or later and pnpm.
5. Install the codeplant CLI, for example with `npm install -g codeplant`.

## Build

1. Run `pnpm install` in the repository root.
2. Run `pnpm tauri build` in `desktop/`.
3. Find the app in `desktop/src-tauri/target/release/bundle/macos/codeplant.app`.

For local development without a signing identity, run
`codesign --force --sign - src-tauri/target/release/bundle/macos/codeplant.app` from `desktop/`.

For development, run `pnpm tauri dev` in `desktop/`.

## Manual checks

Do these checks on a Mac after a build.

### AC-20: the build

1. Run `pnpm tauri build` in `desktop/`.
2. Make sure that the build finishes without errors.
3. Open `codeplant.app`.
4. Make sure that the codeplant icon appears in the menu bar.

### AC-19: the running state, the waiting count and notifications

1. Open the app and allow notifications when macOS asks.
2. Select Start runner on the floor. Make sure that the menu shows "Factory running".
3. Let a job start to wait on a human, for example at plan approval.
4. Make sure that the menu bar shows the waiting count next to the icon.
5. Make sure that a macOS notification appears for the job.
6. Select Stop runner. Make sure that the menu shows "Factory stopped".

### AC-18: the dashboard window

1. Start the factory on the host and port in `~/.codeplant/config.yml`.
2. Select Open factory floor in the menu.
3. Check that the floor shows live jobs and Classic dashboard opens in the default browser.
4. Close the window. Then click a codeplant notification.
5. Make sure that the floor opens the selected work order.

### First run

1. Move `~/.codeplant/config.yml` away.
2. Open the app. Make sure that the first-run window opens and Start is disabled.
3. Select "Create the example config". Make sure that the config opens in your editor and the window shows the doctor output.
