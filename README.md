# Obsidian Web

`vault-ui` opens the frontend from your local Obsidian installation in an AI client's built-in browser. A browser compatibility layer provides the Electron and Node.js APIs needed to start the editor, access files, and load plugins. The Node.js service listens only on `127.0.0.1`, and edits are saved directly to the selected vault.

## Installation

The WorkBuddy setup requires Node.js 22.16 or later, npm, and WorkBuddy. On macOS, install Obsidian 1.14.4, then run this command from the repository root.

```sh
./install.mjs
```

The installer reads your local Obsidian ASAR, prepares the runtime, and links the CLI and WorkBuddy skill at `~/.local/bin/vault-ui` and `~/.workbuddy/skills/vault-ui`. The first setup downloads build dependencies from npm. Keep this repository directory in place after installation, then start a new chat in WorkBuddy. From a terminal, you can call `~/.local/bin/vault-ui` directly.

To use a local ASAR from a different location, pass its path to `./install.mjs`. The runtime defaults to `~/.local/share/vault-ui` and can be overridden with `VAULT_UI_HOME`. Use `VAULT_UI_BIN_DIR` and `VAULT_UI_WORKBUDDY_SKILL_DIR` for isolated installation tests. Rerunning the installer reuses links that already point to this checkout. If a destination is occupied, the installer reports its path.

Installation prepares the local runtime. The CLI starts the service on the first `open` and uses the local development resource gate if it is installed. Run `node --test` to check plugin networking and save conflict handling.

## Usage

[macOS and WorkBuddy pilot walkthrough](docs/pilot.md)

Open your vault folder in WorkBuddy and ask, “Use vault-ui to open Meetings/Weekly Sync.md in the side panel.” If the service is stopped, WorkBuddy provides the startup command for that vault. Run it once in your system terminal, then return to the chat and ask WorkBuddy to open the note again. WorkBuddy uses `vault-ui connect` to reuse the running service. You can also open the returned URL in another AI client that supports local web pages.

```sh
vault-ui open --vault "/path/to/Notes" --file "Meetings/Weekly Sync.md" --json
vault-ui stop --vault "/path/to/Notes"
```

Omit `--file` to open the entire vault. In your system terminal, `open` starts or reuses the vault's service. `connect` checks an already running service before returning its URL. Obsidian prompts you to trust a vault with existing community plugins on first load. The service runs across chats until you use `stop`. To run it in the foreground, use `serve --vault <directory>`.

If WorkBuddy reports that it cannot read files or the side panel stays blank, save any notes that are still editable. Run the `stop` and `open` commands above in your system terminal, then ask WorkBuddy to reconnect. In some WorkBuddy environments, a process started by a chat task may lose file access after the task finishes. The CLI checks that the editor assets and requested note are readable before returning a URL.

## Concurrent edits and recovery

When the browser saves a Markdown note it has read, the service checks the file revision used for that edit. If the file on disk has changed, the service keeps that version and writes the browser's changes to a recovery copy under `sessions/<session>/conflicts/` in the runtime directory. The save notice in Obsidian shows the full path to the copy. Open it to recover and merge the changes manually.

This check applies to browser saves for notes the browser has already read. Native Obsidian and other tools manage their own writes. Keep version history when multiple people or tools edit the same file.

## Plugin networking

The embedded editor runs Obsidian's `requestUrl` through the local service. The primary and fallback LifeOS origins are allowed by default. The bridge forwards the HTTP status, response headers, and binary body. To connect a CalDAV server or another plugin service, set `VAULT_UI_NETWORK_ORIGINS` to a comma-separated list when starting the service. A running service keeps its startup configuration.

```sh
VAULT_UI_NETWORK_ORIGINS=https://calendar.example.com vault-ui open --vault "/path/to/Notes" --json
```

Each entry consists of a protocol, host, and optional port. Plain HTTP is limited to loopback addresses. The bridge forwards explicitly supplied authentication headers, omits browser cookies, and follows only same-origin redirects.

## MVP scope

- Supports synchronous, Promise-based, and callback-based file operations on the selected vault. File watching checks for changes once per second and supports subdirectories. Concurrent edits require a manual merge.
- Plain-text paste uses the browser clipboard and depends on the embedded browser's permissions.
- Dialogs such as Settings open inside the panel. Native child windows, system keychains, external processes, and native Electron modules are outside current support.
- Use trusted vaults and plugins. The panel can read and write the selected vault and skips symbolic links.
- The runtime uses files from your installed copy of Obsidian. Follow Obsidian's distribution terms when using those files. The setup script targets macOS and Linux.
