# Veiled Presence

Share your live coding activity on **Veiled** from Visual Studio Code, Cursor, VSCodium, Windsurf, and other VS Code-compatible editors.

Based on the MIT-licensed [iCrawl/discord-vscode](https://github.com/iCrawl/discord-vscode) extension, re-architected for Veiled's privacy-first presence pipeline.

## Features

- **Dual-transport connection (`veiled.transport = "auto"`):**
  - **Veiled Desktop IPC (zero setup):** Automatically connects to Veiled Desktop over `\\.\pipe\veiled-ipc-0` (Windows) or `$XDG_RUNTIME_DIR/veiled-ipc-0` (macOS/Linux) without conflicting with Discord.
  - **Browser fallback (scoped Activity Token):** If you use Veiled in the browser, run **Veiled Presence: Set Activity Token (Browser Fallback)** from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`). Tokens are stored securely in VS Code `SecretStorage`, never in plain `settings.json`.
- **Privacy controls built in:**
  - `veiled.hideFileName` — show only the programming language (e.g. `Coding in TypeScript`), hiding file names.
  - `veiled.hideWorkspaceName` — hide workspace and repository names.
  - `veiled.removeRemoteRepository` — enabled (`true`) by default.
  - `veiled.workspaceExcludePatterns` — regex list of private workspace paths where presence stays off.
  - `veiled.idleTimeout` — auto-clear presence after losing editor focus.
- **200+ language & editor icons** plus debugging, Git branch, and elapsed session timer support.

## Commands

- `Veiled Presence: Enable Veiled Presence in the current workspace`
- `Veiled Presence: Disable Veiled Presence in the current workspace`
- `Veiled Presence: Reconnect Veiled Presence`
- `Veiled Presence: Disconnect Veiled Presence`
- `Veiled Presence: Set Activity Token (Browser Fallback)`
- `Veiled Presence: Clear Activity Token`

## Development

```bash
pnpm install
pnpm run lint
pnpm run test
pnpm run build:prod
pnpm run package
```

See [PROTOCOL.md](./PROTOCOL.md) for the Desktop IPC framing and HTTP API contract.

## License

MIT — see [LICENSE](./LICENSE). Original extension copyright (c) 2017 Noel Buechler and Khinenw; Veiled modifications copyright (c) 2026 Veiled.
