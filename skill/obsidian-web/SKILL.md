---
name: obsidian-web
description: Open the original Obsidian editor in the current AI client to browse a local vault or edit a specific Markdown note.
---

Use English by default. Follow an explicit request for a different language.

Use the user-specified absolute vault path when provided. Otherwise use the current project directory. The vault switcher accepts an absolute directory path directly. For a specific note, pass its path relative to the vault root and preserve spaces and Unicode. If the user asks you to organize content first, save the Markdown before opening it.

```sh
"$HOME/.local/bin/obsidian-web" connect --vault "$vault" --file "$file" --json
```

Omit `--file` to open the entire vault. On success, read `url` from the CLI output. In WorkBuddy, call the built-in `present_files` tool with the HTTP URL as the sole entry in `files` and the absolute vault path as `cwd`. Follow the current tool schema for any description. In other clients, use their built-in browser if available. Include a clickable link in the response. If the client has no built-in preview, provide the link directly. Keep the preview in the client or at the provided URL.

If the service is stopped, put the full terminal command returned by `connect` in a code block. Ask the user to run it in their system terminal, then return to the same chat. From a WorkBuddy task, use `connect` to open the vault. The system terminal handles `open` and `serve`.

If the CLI cannot read an asset or the note, or the user reports a blank panel, ask them to save any notes that are still editable. Have them run `obsidian-web stop` and `obsidian-web open` for the same vault in their system terminal. Once the service is running, use `connect` again to get the URL and open the panel.

When the user asks to stop the service, run `"$HOME/.local/bin/obsidian-web" stop --vault "$vault"`. Before revising a note the user edited in the panel, reread it from disk.
