# Inline Review for Claude Code

Cursor-style review of [Claude Code](https://www.anthropic.com/claude-code)'s
edits, inside the file, in **VS Code** and **Cursor** (and other VS Code-based
editors).

When Claude Code changes a file, the change shows up where it happened: added
lines in green with the changed words highlighted, removed code in a red block
where it used to be, and **Accept** / **Reject** on every change. Review one
change, one file, or everything at once. Your own typing is never mistaken for
Claude's, and every decision can be undone.

> A community extension. It is not made by, endorsed by, or affiliated with
> Anthropic or Cursor.

## What you get

| | |
| --- | --- |
| **Inline diff** | Green background on added/changed lines, a stronger highlight on the exact words that changed, the removed code drawn as a red block in place, markers in the overview ruler. |
| **Per-change actions** | `Accept` / `Reject` above each change (CodeLens), in its hover, in the editor's right-click menu, and on the removed-code block. |
| **Cursor's keys** | With the cursor inside a change: `Ctrl+Y` / `⌘Y` accepts, `Ctrl+N` / `⌘N` rejects. Outside a change those keys do what they always did. `Ctrl+Alt+Enter` / `Ctrl+Alt+Backspace` always work. |
| **Flow** | After a decision the cursor moves to the next change. `Ctrl+Alt+↓` / `↑` walks every change across every file. |
| **Review bar** | Status bar: `✦ 7 changes · 3 files`, and for the open file `▲ 2 of 5 ▼  Accept file  Reject file`. Same buttons in the editor title bar. |
| **Claude Changes view** | In the Source Control sidebar: every file with `−removed +added`, each change underneath with a preview, accept/reject buttons inline, the count beside the view's title. |
| **Full diffs** | "Show before/after diff" for one file, or "Open all changes in one diff" (multi-file diff editor). The native diff editor's revert arrows work too. |
| **Undo** | `Ctrl+Z` right after a reject brings the change back *for review*. "Claude Review: Undo last review action" undoes accept/reject of a change, a file, or everything; accept all / reject all also offer Undo in their notification. |
| **Your edits stay yours** | Typing, pasting, formatting outside Claude's changes goes into the baseline; editing inside a change makes it part of that change. |
| **Files you never opened** | Changes to closed files are listed and can be accepted or rejected without opening them. A file Claude created is deleted on reject (and its tab closed); one it deleted is put back. |
| **Bash too** | Files Claude changes through a command (a script, `sed -i`, `cp`, `rm`, a formatter) are reviewed like its other edits. What git brings in (`checkout`, `pull`, `stash`) is not. |

## How it works

1. A Claude Code **PreToolUse hook** on `Edit`, `MultiEdit` and `Write` saves the
   file as it is *before* Claude's first edit — the *baseline* — in
   `~/.claude/review/baselines` (outside your project; nothing to gitignore).
   Later edits pile into the same review until you've reviewed it. The same
   script, as a **PostToolUse** hook, marks the write as landed, so a review
   waiting on a long permission prompt is not mistaken for an abandoned one.
   A **Bash** command does not say which files it will change, so for those the
   hook compares the working tree before and after
   ([details](docs/bash-tracking.md)).
2. The extension diffs each file against its baseline (Myers diff, with
   readable hunk placement and word-level detail) and draws the result.
3. **Accept** moves Claude's lines into the baseline. **Reject** puts the
   baseline's lines back into the file and saves it, so Claude reads what you
   see. A file with nothing left to review leaves the list.

## Install

**Requirements:** [Claude Code](https://docs.anthropic.com/en/docs/claude-code)
and [Node.js](https://nodejs.org) on your `PATH` (Claude Code runs the review
hook with `node`).

1. Install the extension:
   - **VS Code**: search for *Inline Review for Claude Code* in the Extensions
     view, or `code --install-extension broosk1993.claude-code-inline-review`.
   - **Cursor, VSCodium, Windsurf** (Open VSX): search for it in the
     Extensions view.
   - **Any editor, offline**: download the `.vsix` from the
     [latest release](https://github.com/broosk1993/claude-code-inline-review/releases/latest)
     and run *Extensions: Install from VSIX…*.
2. Connect Claude Code: on first start the extension offers **Set up**, or run
   **Claude Review: Set up Claude Code hook** from the command palette. It copies
   a small hook script to `~/.claude/hooks/` and adds it to
   `~/.claude/settings.json` (after a backup; a settings file it cannot read is
   never touched).
3. Start a new Claude Code session. Its edits now show up for review.

Setup asks whether Claude Code may apply edits without asking
(`permissions.defaultMode: acceptEdits`). That is the recommended mode: Claude
writes, and you accept or reject here instead of in a prompt for every edit.
Bash commands still ask. Say no and nothing about your permissions changes.

The extension keeps the installed hook script up to date on every start. When a
new version also needs new entries in `settings.json`, as 0.5.0 does for Bash,
it asks first; choose **Update**, then start a new Claude Code session.

### Without the marketplace

The release zip contains an installer that does both steps for every editor it
finds:

```bash
node install.js                # asks about acceptEdits
node install.js --accept-edits # or decide up front (--keep-mode to leave it)
node install.js --uninstall    # remove hook, settings entry and extension (--purge drops pending reviews)
```

## Settings

| Setting | Default | |
| --- | --- | --- |
| `claudeReview.showCodeLens` | `true` | Accept / Reject above each change and file buttons on line 1 |
| `claudeReview.showRemovedInline` | `true` | Draw removed code as a red block in place |
| `claudeReview.highlightWordChanges` | `true` | Highlight the changed words inside modified lines |
| `claudeReview.showHover` | `true` | Hover a change for the old code and Accept / Reject / Diff links |
| `claudeReview.cursorStyleKeybindings` | `true` | `Ctrl/⌘+Y` and `Ctrl/⌘+N` inside a change |
| `claudeReview.jumpToNextChange` | `true` | Move to the next change after a decision |
| `claudeReview.saveAfterReject` | `true` | Save after rejecting so Claude reads the file you see |
| `claudeReview.confirmRejectAll` | `true` | Ask before rejecting everything |
| `claudeReview.revealOnEdit` | `false` | Open files in a preview tab as Claude starts changing them |
| `claudeReview.maxRemovedLinesShown` | `60` | Cut-off for removed code drawn inline or in a hover |

Colors are themeable: `claudeReview.addedLineBackground`,
`claudeReview.addedTextBackground`, `claudeReview.addedLineBorder`,
`claudeReview.removedMarker`, `claudeReview.removedHintForeground` (they default
to your theme's diff colors).

## Limits

- Changes made through Bash are found by comparing files before and after the
  command, which has limits of its own:
  - Files git ignores are not tracked, unless they already have a review.
  - Another repository than the session's (a submodule is one too) is tracked
    only if a path in it appears in the command, and at most four of them.
  - A folder without git is not tracked at all if it holds more than 2,000 files
    or your home folder. Dot-folders and folders such as `node_modules` and
    `dist` are left out and do not count.
  - One command that changes more than 300 files adds none of them, and where
    `git status` takes over two seconds nothing is tracked. A notification says
    so.
  - What another program, or you in a terminal, changes while a command runs or
    waits for your permission looks like Claude's. After a command you interrupt
    or deny, that goes on until Claude next finishes a turn. So does discarding
    changes in the Source Control view, which git does. Files you save, create,
    rename or delete in the editor do not, unless you save one that Claude's
    command had already changed: then the review shows both, and rejecting the
    whole file removes both.
  - A command started in the background, or one that leaves a job behind with `&`,
    is followed for 30 minutes, even if it ends sooner. Until then, changes from
    outside the editor look like Claude's. The command's own changes show up when
    Claude next edits a file, runs a command or stops.
  - If a command changes a file in which you have unsaved edits, save it to keep
    your text, which ends the review, or revert it to review Claude's change.
  - If one command both edits a file and brings in another version of it with
    git, the file can be left out: a wrong "before" would make Reject harmful.
  - A command that throws away your uncommitted changes (`git checkout --
    file`, `git reset --hard`) is shown, so that Reject can bring them back,
    except when the command also ends a merge or rebase (`git merge --abort`).
  - With more than 2,000 uncommitted files or 16 MB of them (without git: 16 MB of
    files), the rest of those files are not tracked.
  - A file of yours that a command moves in from another disk looks new, and
    rejecting a new file deletes it. It goes to the trash; where there is none,
    you are asked first.
- Text that is not UTF-8 is not tracked, whichever tool changes it.
- Editors give extensions no way to insert real lines between lines, so removed
  code is drawn with the comment widget — the same block, slightly different
  chrome from Cursor's.
- While a review is pending, changes to the file from *other* tools that
  reload it from disk (`git checkout`, a formatter run in a terminal) look like
  Claude's. Your own typing does not. Rejecting a whole file whose review is
  older than a day asks first, because the file may have moved on for other reasons.
- A change that only converts line endings (CRLF ↔ LF) is not shown.
- A change on line 1 draws its removed code just below line 1: the comment
  widget cannot sit above the first line.
- `Ctrl+Z` does not undo an *accept* (accepting does not touch the file); use
  "Undo last review action".
- Text files only; binary files and files over 8 MB are skipped.

## Privacy

Everything stays on your machine. Baselines (copies of files as they were
before Claude changed them) are kept in `~/.claude/review/baselines` until you
accept or reject the change. While a Bash command runs, hidden folders in there
also hold copies of the files that already had uncommitted changes (without git:
of the files in the folder) and of files you save meanwhile. All of it is
readable only by you. These extra copies are deleted when no command is running
any more. For one in the background, or one of a subagent that never reports back,
that is the next time Claude does something in that session after 30 minutes; for
any other that never reports back, when Claude next finishes a turn. If the
session ended before that, it is the first time you use Claude Code after a day;
if you never do, they stay until you delete the folder. Nothing is sent anywhere.

## Development

```bash
npm install
npm test            # unit tests + type-check against the VS Code 1.85 API
npm run test:e2e    # runs the suite inside a real VS Code (temp profile)
npm run package     # dist/: .vsix, release folder, zip
```

`CIR_EDITOR=/path/to/editor-binary npm run test:e2e` runs the end-to-end suite
in another editor, Cursor for example.

Releases: bump `version` in `package.json` and the hook's header, add a
CHANGELOG entry, then push a `v<version>` tag. CI tests, builds, attaches the
`.vsix` and zip to a GitHub release, and publishes to the VS Code Marketplace
and Open VSX when the `VSCE_PAT` and `OVSX_PAT` secrets are set.

## License

[MIT](LICENSE)
