# macOS and WorkBuddy pilot

Run this walkthrough with two or three people who have not worked on the project. Give each participant private repository access and the same commit. Ask them to follow this guide on their own and note any step where they need help.

## Set up a test vault

Use Node.js 22.16 or later, npm, and WorkBuddy. The installer fetches the Obsidian 1.14.4 runtime if needed. Native Obsidian is required for the desktop comparison in step 5. From the repository root, run the following in a macOS terminal. This creates a temporary vault outside your real notes.

```sh
./install.mjs
pilot_vault="$(mktemp -d "${TMPDIR:-/tmp}/obsidian-web-pilot.XXXXXX")"
printf '# Weekly Sync\n\nCheck that edits reach disk.\n' > "$pilot_vault/Weekly Sync.md"
printf '# Obsidian Web pilot conflict fixture\n' > "$pilot_vault/Pilot Conflict.md"
printf '%s\n' "$pilot_vault"
```

Keep this terminal open so the following commands can use `$pilot_vault`.

## Open, edit, and reconnect

1. Open the printed vault folder in a new WorkBuddy task. Ask, “Use obsidian-web to open Weekly Sync.md in the side panel.” WorkBuddy should give you a terminal command on the first attempt.
2. Run the command it gives you in your system terminal. Return to the same chat and ask WorkBuddy to open the note again. Append `Saved from WorkBuddy.` to the note in the side panel.
3. In the terminal, run `cat "$pilot_vault/Weekly Sync.md"` and confirm the new line is on disk.
4. Start a second WorkBuddy chat in the same vault. Ask it to open the same note. Confirm the panel shows your edit without another terminal startup.
5. Open the same temporary vault in native Obsidian. Add `Saved from native Obsidian.` to `Weekly Sync.md`. Confirm WorkBuddy shows the new line without a manual refresh. Time how long that takes.

## Recover a conflicting edit

Run this from the repository root while the vault's service is running.

```sh
node scripts/pilot-conflict.mjs "$pilot_vault"
```

The exercise sends a stale save through the same local API that the editor uses after writing a newer version to `Pilot Conflict.md` directly on disk. It prints the recovery copy's path. Open the original and the recovery copy. Confirm the original contains “Saved on disk during the conflict drill” and the copy contains “Unsaved browser draft from the conflict drill.” The exercise tests recovery with a controlled save sequence. Use the side-panel editing steps above to evaluate the WorkBuddy interface.

When finished, close the test vault in native Obsidian and run:

```sh
"$HOME/.local/bin/obsidian-web" stop --vault "$pilot_vault"
```

## Record one result per participant

| Check | Result to record |
| --- | --- |
| Environment | Repository commit, macOS, WorkBuddy, Obsidian, and Node.js versions |
| Time to first save | Installation start to the first confirmed save on disk |
| Assistance | First step that required help and what the participant expected |
| Reconnection | Same note opens from a second chat without starting another service |
| Native edit | Change becomes visible in WorkBuddy, with elapsed time |
| Recovery | Participant finds both versions and identifies the recovered draft |
| Optional LifeOS check | Plugin version, one everyday action, and its result |

The pilot passes when each participant can open and save independently, reconnect, see a native update, and recover the draft. Keep developer rehearsals separate from participant results. Share only test-vault screenshots or sanitized errors.

If the terminal handoff is the common blocker, simplify that step first. If the handoff works without help, prioritize the editing or plugin issues that participants report.


## Four-week weekly review pilot

Start the four weeks when the first pilot participant receives the sample and its two README links. Record the date and number invited. Exclude maintainer rehearsals. Keep the sample and links consistent for the cohort.

At the end of each week record participant counts for first successful save, LifeOS Pro guide visits, Aino trial starts, and confirmed purchases by product. Use the campaign `weekly_review`, source `obsidian_web`, and the two distinct README link content values. Where attribution ends at the landing page, use an optional participant follow-up to confirm trials and purchases. Mark unknown outcomes as unknown. Count a participant only once per product and stage.

After four weeks, compare confirmed purchases with successful first saves and record both counts alongside the rate. If users open the sample but never try a paid workflow, ask which step lost them before expanding plugin support.
