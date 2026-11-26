# Obsidian Web

`obsidian-web` opens the Obsidian frontend in an AI client's built-in browser. A browser compatibility layer provides the Electron and Node.js APIs needed to start the editor, access files, and load plugins. The Node.js service listens only on `127.0.0.1`, and edits are saved directly to the selected vault.

The npm package is `@life-os/obsidian-web`. Existing scripts can continue using the `vault-ui` command.

You can use this CLI and its WorkBuddy Skill on their own. If you already use
the [LifeOS Skill](https://github.com/quanru/lifeos-skill), ask it to open
your vault in Obsidian Web. The LifeOS Skill can remember an editor for each
vault and also supports the Aino Web workspace.

## Installation

On macOS or Linux, install the CLI with Node.js 22.16 or later and npm, then prepare the local editor. Setup also installs the WorkBuddy Skill.

```sh
npm install -g @life-os/obsidian-web
obsidian-web setup
obsidian-web --help
```

For local testing, install a tarball with `npm install -g ./life-os-obsidian-web-0.1.1.tgz`. Build the tarball with `npm pack` from the repository root. The package uses the same `@life-os` scope as the LifeOS CLI. For checkout-based installation, run the following command from the repository root.

```sh
./install.mjs
```

The installer uses a local Obsidian 1.14.4 ASAR if available. If the pinned archive is missing from the cache, setup downloads it concurrently from the [official GitHub release](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.14.4) and the third-party relays ghfast.top and gh-proxy.com. The first complete download matching the pinned SHA-256 wins. Setup cancels outstanding transfers and caches the verified archive under `~/.local/share/vault-ui/archives/`. The archive is about 8.8 MiB. Later installs can reuse the cache. To supply the runtime yourself, pass a local `.asar` or the official `.asar.gz` to `./install.mjs`.

The installer links the CLI and WorkBuddy skill at `~/.local/bin/obsidian-web` and `~/.workbuddy/skills/obsidian-web`. The first setup also downloads build dependencies from npm. With the runtime archive and npm dependencies already cached, use `npm_config_offline=true ./install.mjs` to install without npm network requests. Keep this repository directory in place after installation, then start a new chat in WorkBuddy.

Override the runtime and archive cache location with `VAULT_UI_HOME`. Use `VAULT_UI_BIN_DIR` and `VAULT_UI_WORKBUDDY_SKILL_DIR` for isolated installation tests. Rerunning the installer reuses links that already point to this checkout. If a destination is occupied, the installer reports its path.

Installation prepares the local runtime. The CLI starts the service on the first `open` and uses the local development resource gate if it is installed. Run `node --test` to check plugin networking and save conflict handling.

## Try a weekly review

The [Workshop week sample vault](examples/Workshop%20week) contains two daily notes and two projects. From the repository root, copy the sample into a fresh directory and open Friday’s review:

```sh
demo_dir=$(mktemp -d)
cp -R "examples/Workshop week" "$demo_dir/"
obsidian-web "$demo_dir/Workshop week" --file "Weekly review.md"
```

Follow the Wednesday note, find what is holding up the workshop invitation, then write your next action in the weekly review. Reopen the Markdown file to see your edit on disk. This exercise works with the free CLI alone.

**Review tasks across notes with LifeOS Pro.** In a vault with Pro enabled, open **Big Calendar → Task**, find the sign-in fix, and open its source note. The workshop invitation can wait until Mina confirms the fix. [See the LifeOS Pro task workspace](https://lifeos.md/guide/pro/task-view?utm_source=obsidian_web&utm_medium=readme&utm_campaign=weekly_review&utm_content=pro_task_workspace)

**Draft the review with Aino.** Open the same sample folder in Aino, select the two daily notes as AI context, and ask “What did we finish, what is blocked, and what should I do first?” Review the proposed changes before applying them to the weekly note. [Try Aino for 7 days](https://aino.md/download/?utm_source=obsidian_web&utm_medium=readme&utm_campaign=weekly_review&utm_content=aino_trial)

## Usage

Open a vault in your browser by passing its absolute folder path. Quote paths that contain spaces.

```sh
obsidian-web "/absolute/path/to/My Notes"
```

Add `--json` to get the verified address for an embedded browser without opening a separate window.

[macOS and WorkBuddy pilot walkthrough](docs/pilot.md)

Open your vault folder in WorkBuddy and ask, “Use obsidian-web to open Meetings/Weekly Sync.md in the side panel.” If the service is stopped, WorkBuddy provides the startup command for that vault. Run it once in your system terminal, then return to the chat and ask WorkBuddy to open the note again. WorkBuddy uses `obsidian-web connect` to reuse the running service. You can also open the returned URL in another AI client that supports local web pages.

```sh
obsidian-web open --vault "/path/to/Notes" --file "Meetings/Weekly Sync.md" --json
obsidian-web stop --vault "/path/to/Notes"
```

Omit `--file` to open the entire vault. In your system terminal, `open` starts or reuses the vault's service. `connect` checks an already running service before returning its URL. Obsidian prompts you to trust a vault with existing community plugins on first load. The service runs across chats until you use `stop`. To run it in the foreground, use `serve --vault <directory>`.

To switch vaults in the same panel, click the vault name in the lower-left corner and enter the destination folder’s absolute path. A running vault opens directly. For a stopped vault, confirm the same folder in the system picker (macOS or Linux with Zenity), or open the folder from the terminal. Existing local service URLs also work. The switcher saves open Markdown notes before navigating.

If WorkBuddy reports that it cannot read files or the side panel stays blank, save any notes that are still editable. Run the `stop` and `open` commands above in your system terminal, then ask WorkBuddy to reconnect. In some WorkBuddy environments, a process started by a chat task may lose file access after the task finishes. The CLI checks that the editor assets and requested note are readable before returning a URL.

## Concurrent edits and recovery

When the browser saves a Markdown note it has read, the service checks the file revision used for that edit. If the file on disk has changed, the service keeps that version and writes the browser's changes to a recovery copy under `sessions/<session>/conflicts/` in the runtime directory. The save notice in Obsidian shows the full path to the copy. Open it to recover and merge the changes manually.

If an asynchronous Markdown save loses its response, the browser reads the note
back from the service. Matching bytes confirm the save and its file revision.
If the contents differ or the service stays unavailable, the save reports an
error. Append, rename, and delete requests are sent only once.

This check applies to browser saves for notes the browser has already read. Native Obsidian and other tools manage their own writes. Keep version history when multiple people or tools edit the same file.

## Plugin networking

A local operator can grant read-only CalDAV access to one vault. In its runtime
session directory (the directory containing that vault's service key), place a
`read-origins.json` file containing an array of exact HTTPS origins, for example
`["https://calendar.example.com"]`. Restart that vault's service to apply the
change. The grant permits GET, HEAD, OPTIONS, PROPFIND and REPORT. A full-access
origin configured separately also permits writes. In the same directory,
`sync-origins.json` permits these reads plus POST, PUT and PATCH.
`full-origins.json` also permits DELETE. Both use the same JSON array format
and apply only to this vault.

The embedded editor runs Obsidian's `requestUrl` through the local service. The primary and fallback LifeOS origins are allowed by default. The bridge forwards the HTTP status, response headers, and binary body. To connect a CalDAV server or another plugin service, set `VAULT_UI_NETWORK_ORIGINS` to a comma-separated list when starting the service. A running service keeps its startup configuration.

```sh
VAULT_UI_NETWORK_ORIGINS=https://calendar.example.com obsidian-web open --vault "/path/to/Notes" --json
```

Each entry consists of a protocol, host, and optional port. Plain HTTP is limited to loopback addresses. The bridge forwards explicitly supplied authentication headers, omits browser cookies, and follows only same-origin redirects.

The official community plugin and theme catalogs, deprecation list, and statistics
use anonymous GET or HEAD requests to fixed metadata URLs through the bridge.
Individual plugin downloads, third-party icon packs, and link-title lookups use
their own destinations and may require a vault-specific grant. Browser APIs such
as fetch, XMLHttpRequest, and WebSocket retain their browser networking behavior.

## MVP scope

- Supports synchronous, Promise-based, and callback-based file operations on the selected vault. File watching shares native notifications across folders and falls back to polling when native notifications are unavailable. Metadata queries are batched during indexing. Concurrent edits require a manual merge.
- Plain-text paste uses the browser clipboard and depends on the embedded browser's permissions.
- Dialogs such as Settings open inside the panel. Native child windows, system keychains, external processes, and native Electron modules are outside current support.
- Use trusted vaults and plugins. The panel can read and write the selected vault and skips symbolic links.
- The runtime uses files from Obsidian. Follow [Obsidian's terms](https://obsidian.md/terms) when using those files. The setup script targets macOS and Linux.
