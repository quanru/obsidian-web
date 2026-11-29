# Obsidian Web adapter

This repository contains the project's original compatibility layer, local vault service, command-line entry point, and tests. The adapter reads and writes notes in a local vault.

The MIT license covers the source in this repository. The Obsidian application, its assets, and the runtime preparation script are outside this source release. This checkout can run the included unit tests. The complete editor requires its upstream runtime.

Run the unit tests with Node.js:

```sh
node --test ./*.test.cjs
```
