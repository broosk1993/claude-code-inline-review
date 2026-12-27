# Changelog

## 0.5.0

- Files Claude changes through Bash (a script, `sed -i`, `cp`, `rm`, a
  formatter) are now reviewed like its other edits, including commands that
  fail or run in the background. What `git checkout`, `pull`, `stash` and the
  like bring in is left out, and so is what you save, create, rename or delete in
  the editor while a command runs. The README lists the limits.
- **Needs one click after updating:** the extension offers to add the new hook
  entries (`Bash`, `PostToolUseFailure`, `Stop`) to your Claude Code settings.
  Choose Update, then start a new Claude Code session. Until then, only Edit,
  MultiEdit and Write are tracked, as before.
- If a command throws away your uncommitted changes, that is up for review too,
  and Reject brings them back.
- A file Claude deleted can be opened from the review: it shows a diff against
  nothing, and Reject puts the file back, whether or not its tab is still open.
- A review is no longer lost when Claude runs `git stash` and later `git stash
  pop`. Before, one older than ten minutes was dropped while the stash hid it.
- Rejecting the only change in a file Claude created deletes the file, as
  rejecting the whole file does. Before, an empty file stayed.
- Files that are not UTF-8 text are no longer tracked for Edit and Write either.
  Before, rejecting one change in such a file could damage the rest of it.
- Setup no longer overwrites a hook matcher you changed in `settings.json` if it
  covers the needed tools, for example `.*`.
- New baselines are readable only by you, whatever the file's own permissions.

## 0.4.2

- Clears the badge an earlier version left on the Source Control icon. The
  window keeps a view's badge across an extension-host restart, so updating
  from 0.4.0 without reloading the window kept showing the old count.

## 0.4.1

- The Claude Changes view no longer puts a badge on the Source Control icon,
  where its count of pending Claude changes read as a number of git changes.
  The count now sits beside the view's title (and stays in the status bar).

## 0.4.0

First public release, as **Inline Review for Claude Code**
(`broosk1993.claude-code-inline-review`) on the VS Code Marketplace and Open VSX.

- New extension ID. If you installed an earlier build by hand
  (`local.claude-inline-review`), the extension warns that both are running;
  uninstall the old one. The installer removes it for you.
- The hook command uses an absolute path on Windows, where `$HOME` is not expanded.
- The installer keeps the editor's extension registries (including per-profile
  ones) and its cached scan in step with what it installs.

## 0.3.0

New:

- Word-level highlight of the exact text Claude changed inside a line.
- Cursor's keys inside a change: `Ctrl/⌘+Y` accept, `Ctrl/⌘+N` reject; the cursor moves on to the next change.
- Review bar in the status bar (position, previous/next, accept/reject file) and the same buttons in the editor title bar.
- "Claude Changes" view in the Source Control sidebar with inline accept/reject per file and per change, and a count badge.
- Hover on a change: the code it replaced, with Accept / Reject / Diff links.
- "Open all changes in one diff" (multi-file diff editor); file/explorer context menu entries.
- Undo: `Ctrl+Z` after a reject brings the change back for review; "Undo last review action" for accept/reject of a change, a file or everything; Undo button after accept all / reject all.
- Changes to files you have not opened can be reviewed without opening them; rejecting a file Claude created closes its tab.
- "Set up Claude Code hook" command; the extension keeps an installed hook up to date (upgrades only, atomically).
- The hook also runs as PostToolUse and marks Claude's write as landed: a review waiting on a long permission prompt is kept, an abandoned one is cleaned up.
- Rejecting a review older than a day asks first.
- Themeable colors; settings for word highlights, hover, keys, jump-to-next, save-after-reject, reveal-on-edit.

Fixed:

- Your first keystroke in a freshly reloaded file, and two quick Claude writes in a row, could be classified the wrong way round (your edit shown as Claude's, or Claude's absorbed as yours).
- Reject followed by `Ctrl+Z` silently accepted Claude's change.
- A file reached through a symlink got two separate reviews.
- Files with a path longer than ~190 characters were never tracked (baseline file name too long).
- Files with a UTF-8 BOM showed the first line as changed.
- Large rewrites collapsed into one huge change; the diff is now Myers with a time budget, and inserted/deleted blocks are placed the way you'd draw them.
- The installer no longer forces `acceptEdits`; it asks (or takes `--accept-edits` / `--keep-mode`).
- Typing in one file while a reject was saving another was not recognised as yours; edits made by format-on-save are now treated as yours too.
- A reject whose save or delete failed no longer closes the review.
- Accept/reject in a mixed line-ending file no longer rewrites every line ending.
- Setup writes through a symlinked settings.json and keeps its file permissions.

## 0.2.0

Initial version: hook + extension with line highlights, removed code in comment widgets, CodeLens accept/reject.
