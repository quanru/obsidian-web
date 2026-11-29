# Obsidian Web

Obsidian Web opens a local vault in a browser or an AI client's web panel. Edits are saved to the vault on disk. This repository contains the original adapter source under the MIT license. The complete editor depends on the Obsidian runtime. The application, its assets, and the runtime preparation script are outside this source release.

## Install the CLI

The distributed [Obsidian Web CLI](https://www.npmjs.com/package/@life-os/obsidian-web) supports runtime setup. Use Node.js 22.16 or later.

```sh
npm install -g @life-os/obsidian-web
obsidian-web setup
obsidian-web open --vault "/absolute/path/to/vault"
```

The [LifeOS Skill](https://github.com/quanru/lifeos-skill) can open the same CLI in supported AI clients. This repository also includes a [standalone WorkBuddy skill](skill/obsidian-web/SKILL.md) and a [sample vault](examples/Workshop%20week) for trying the editor with sample notes.

## Repository layout

| Path | Contents |
| --- | --- |
| `bin/` | CLI entry point |
| `src/browser/` | Browser compatibility layer |
| `src/server/` | Local vault service, Markdown writes, and vault switching |
| `src/shared/` | File operations shared by the browser and server |
| `src/runtime/` | Runtime archive download and integrity checking |
| `test/` | Regression tests for the adapter |
| `examples/` | Sample vault |
| `skill/` | Standalone WorkBuddy integration |

Run the included tests with `npm test`. They use Node.js built-ins and temporary fixtures.
