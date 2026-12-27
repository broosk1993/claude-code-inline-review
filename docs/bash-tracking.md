# Reviewing what Bash commands change

How the hook finds the files a Bash command changed, and why it works this way.
Written for anyone changing [`hook/review-snapshot.js`](../hook/review-snapshot.js).

## Background

*Inline Review for Claude Code* is an extension for VS Code-based editors. It
shows Claude Code's edits inside the file, with Accept and Reject on each change.
The [README](../README.md) describes it. It has two parts, which share only files:

- **The hook**, a script that Claude Code runs before and after its tools. Claude
  Code waits for it.
- **The extension**, which reads what the hook wrote and draws the review.

What they share is the **baseline**: a JSON file holding a file's text from
before Claude changed it. The extension shows the difference between the baseline
and the file as it is now. **Accept** moves a change into the baseline;
**Reject** writes the baseline's text back into the file, or deletes the file if
the baseline says it did not exist. When you have decided on the last difference,
the extension deletes the baseline.

For an edit, the baseline is written *before*, and the edit may then wait on a
permission prompt or never happen. So after the edit the hook also touches a
`.landed` marker beside it. A baseline that has shown no difference for 10 minutes
is deleted by the extension, or for a day if it never landed.

## Problem

For `Edit`, `MultiEdit` and `Write`, Claude Code tells the hook the path before
the tool runs. For Bash it passes only a command line. Which files
`python3 fix.py` will write cannot be read from it, so before version 0.5.0 of
the extension those changes were never shown. One change to 19 files, made by a
script, left nothing to review.

**Goals**

- Text files a Bash command changes, creates or deletes are up for review.
- Changes that are not Claude's are not: what you do in the editor, and what git
  brings in.
- A wrong baseline is worse than none, because Reject writes it into your file.
  Where the earlier text is not certain, the file is left out. The exceptions are
  listed under [Risks](#risks).
- A tool call is never refused, and hardly delayed. The target is under 0.2 s for each run of the
  hook in an ordinary repository; the limits below are for the worst case.
- Edit and Write behave as before.

**Not goals:** files git ignores, symlinks, files that are not UTF-8 text, and
telling Claude's changes from those another program (or you, outside the editor)
makes at the same time.

## How it works

Before a command, the hook takes a **snapshot** of the working tree. Afterwards
it **compares**: it looks for files that differ from the snapshot, drops those
that git or you changed, and writes a baseline for each of the rest.

| Event | Bash | Edit, MultiEdit, Write |
| --- | --- | --- |
| `PreToolUse` | Compare, then take a snapshot | Compare, then save the baseline |
| `PostToolUse` | Compare | Mark the baseline as landed |
| `PostToolUseFailure` | Compare: a script can change files and then exit 1 | Not used |
| `Stop` (Claude ends its turn) | Compare | – |

"Compare" always means every **open** snapshot of the session, not only that of
the command at hand: other commands may be running beside it or in the
background. If none is open, there is nothing to do. It also comes *before* a
command or an edit, so that text a background command has just written gets a
baseline first, and is not taken for the "before" of the next one.

A snapshot that stays open is brought up to date by each comparison. So it only
ever covers the time since the last look. Judging the same stretch twice could go
wrong: a change you accepted ten minutes ago says nothing about a file that git
has replaced since. Below, "since the snapshot" means since it was last brought up
to date. Two limits count differently: the 30 minutes run from the command's start,
and the day from when the snapshot was last written.

In code: `beforeBash` takes the snapshot, `compareCalls` compares, `changesInRepo`
and `changesInFolder` find the changes, `toReview` drops yours, and
`recordChanges` writes the baselines. `observe` reads each file only once per run,
so what is judged is exactly what the next snapshot holds.

### The snapshot

In a git repository, a tracked file that `git status` does not list is as in the
last commit, so git can supply its text later. Only the files it lists are
copied. The snapshot holds the commit, the stash entries, the size of HEAD's
reflog, whether a merge or the like is in progress, and for each listed file its
text and a signature (size, times, inode).

It covers:

- the repository around the session's current folder, all of it except submodules
  and repositories inside it;
- up to four other repositories that contain a path from the command (its first
  200 words), as in `cd ~/other && …` or `cd api && …`. This finds *where* a
  command works, not which files it changes. Names inside a script are not seen,
  nor paths with spaces or with a variable other than `$HOME`;
- without git, the session's current folder: up to 2,000 files, leaving out
  dot-folders, folders such as `node_modules`, `target` and `dist`, and
  repositories inside it. The home folder and those above it are never read. If the
  command makes it a repository (`git clone … .`, `git init`), only what `git
  status` lists afterwards, and what was deleted, counts as changed.

### The comparison

The files to look at are those in the snapshot, those `git status` lists now,
those in commits made meanwhile, and those you did something to. A file whose
signature is the same is skipped. For the others, the text from before is the
copy; without a copy, the text in the snapshot's commit; if it is not there
either, the file is new.

"New" needs one more check, because rejecting a new file deletes it. A file whose
time of creation is before the snapshot was not made by the command: it was moved
in from elsewhere, or used to be ignored. It is left out, unless its text is that
of a file deleted at the same time. That is a rename, and shows as one deleted
and one new file.

What passes the two filters below becomes a baseline, already landed. An existing
baseline is never replaced.

### Filter 1: what git did

Only in a repository. `changesInRepo` checks these in order; the first that
applies decides. It uses these terms:

- **HEAD's version**: the file in the current commit; or in the snapshot's commit,
  if there have only been plain commits since.
- **HEAD moved**: its reflog gained something other than *plain commits*: a
  checkout, pull, reset or rebase.
- **HEAD switched** (for one file): HEAD moved, and HEAD's version differs from
  the one in the snapshot's commit.
- **Plain commits**: `commit` entries in the reflog since the snapshot, amended
  ones too, but not those that end a merge or cherry-pick. They count
  as Claude's; one you make in a terminal at the same time does too. After a
  `merge --squash` or `pull --squash` in the command, none counts as plain.
- **The copy**: the text in the snapshot, which exists if the file had uncommitted
  changes or was untracked.

| # | What is found | What happened | Result |
| --- | --- | --- | --- |
| 1 | The file is newly in conflict; or it is staged, and a merge, rebase, cherry-pick, revert or squash merge stopped half-way since the snapshot | Git wrote it | Left out |
| 2 | The text is the same as before | `git add`, `commit`, `reset --soft` | Left out, unless you saved another text in between and the command put the old one back (last row of filter 2) |
| 3 | A stash entry that was put back changes this file | `stash pop`, `stash apply` | Left out |
| 4 | It has HEAD's version, and its earlier text is in a new stash entry | `stash` | Left out |
| 5 | It has HEAD's version, and either it was deleted before (so no text is lost), or it was tracked and a merge or the like is no longer in progress | A deleted file restored with `checkout -- file`; `merge --abort` | Left out |
| 6 | HEAD moved, the file has HEAD's version, and its earlier text is in a plain commit that HEAD's version does not come from | Commit on a branch, then switch back | Left out |
| 7 | HEAD switched, but only plain commits changed the file | Edit, commit, rebase | The copy; without one, the text the first of those commits was made on |
| 8 | HEAD switched, and the file has HEAD's version | `checkout`, `pull`, `reset --hard` | Left out, unless uncommitted changes were thrown away and no merge was in progress: then the copy, which has them |
| 9 | HEAD switched, the file has yet another text, and either it was tracked and already had uncommitted changes in the snapshot, or there was a `reset` | Git merged, or it is unclear which version was edited | Left out |
| 10 | HEAD switched, and the file has yet another text | Pulled, then edited | The copy if it was untracked, else HEAD's version |
| 11 | Anything else | An edit | The copy; without one, the text in the snapshot's commit |

An entry "that was put back" (3) is one that is gone, or one the command names in
`stash pop`, `apply` or `branch`: the newest unless it gives a number. Of entries
that are gone, that are new, or whose number is in a variable, the ten newest are
looked at.

Rule 11 includes a command that throws away uncommitted changes without moving
HEAD (`git checkout -- file`). As in rule 8, that is shown on purpose: the
baseline is then the only copy of that work, and Reject brings it back.

### Filter 2: what you did

A test run can take minutes, and you keep working. While a snapshot of any session
is open (there is a file in `.calls`), the extension writes down as a *step* each file you save, create, rename or delete in
the editor, and each review you finish (what you accepted is no longer to be
shown). The hook replays the steps later than the snapshot onto the text from
before. A step holds the texts it replaced and the text it left. If the text so
far is one of those it replaced, it becomes the one it left; otherwise the step is
skipped.

| Text before | You saved | Claude | Text now | Review shows |
| --- | --- | --- | --- | --- |
| A | A → B | – | B | Nothing |
| A | A → B | B → C, after you | C | B → C: Claude's part only |
| A | C → D | A → C, before you | D | A → D: Claude's change with yours |
| A | A → B | B → A, overwriting you | A | B → A: Reject brings your text back |

In the third row your save does not fit onto the text from before, because Claude
had changed it already. Showing both is better than hiding Claude's change, but
rejecting the whole file then removes yours too.

If git also did something since the snapshot (HEAD, its reflog, the stash or a
merge changed) and a step would alter the text from before, the file is left out:
git may have replaced it after your step.

Saves that follow each other are kept as one step. A new one starts when something
else changed the file in between, and for anything other than a save. The last 20
are kept. A file with an older step since the snapshot is left out.

**Unsaved text** is not on disk, so the hook knows nothing of it. The extension
sorts it out when the baseline appears (`absorbUnsaved`). What you typed after the
editor had loaded Claude's change goes into the baseline, unless it is inside that
change. If you had unsaved edits before, the editor did not load Claude's change
at all. The review then shows what is on disk, and Reject is refused until you
save (which keeps your text and ends the review) or revert.

To tell the two cases apart, the extension remembers the text each document had
when it last matched the disk (`rememberLoaded`): if that is not what is on disk
now, the editor never loaded Claude's change. It is not known for a document that
already had unsaved edits when the window opened. Then the smaller difference
decides, and a tie counts as not loaded.

None of this applies to a file that already had a review, and it is forgotten when
the window reloads. The review then compares the baseline with the editor's unsaved
text, so yours shows as Claude's; saving warns that the file on disk is newer.

### How long a snapshot stays open

`PostToolUse` for a background command can come before its work is done, and an
interrupted or denied command sends nothing. So a snapshot can outlive its call:

| Command | How it is known | The snapshot is closed |
| --- | --- | --- |
| Finished | Its `PostToolUse` or `PostToolUseFailure` | By that event |
| Background | `run_in_background`, or `backgroundTaskId` in the result, or an `&` in the command without a `wait` after it (`leavesJobs`) | By the first comparison later than 30 minutes after it started, even if it ended long before: nothing reports its end. That one goes by each file's time of change, to leave out what came after the 30 minutes |
| Interrupted, denied | Still open at `Stop` | By that `Stop`. Claude Code sends none when you interrupt it, so that is the end of its *next* turn |
| From a subagent, and never reported | The input had an `agent_id`, so at `Stop` it may still be running | Like one in the background |

If a comparison fails (git ran out of time, say), the snapshot stays as it was for
the next one, and is closed only once a comparison succeeds. A repository or folder
that no longer exists is dropped from it. Any snapshot a day old is deleted by the next Bash command or `Stop`
of any session.

## Files

All in `~/.claude/review/baselines`, or `$CLAUDE_REVIEW_DIR`. The extension's side
is in [`src/store.js`](../src/store.js); the names and formats must match.

| File | Written by | Content |
| --- | --- | --- |
| `<path>.json` | Hook, extension | The baseline: `version`, `path`, `existed`, `content`, `createdAt`, `tool`, `sessionId`, `executable`. The name is the path in base64url, or a hash if that is too long |
| `<path>.landed` | Hook | Marker; its time counts |
| `.calls/<session>-<call>.json` | Hook | A snapshot. The name is made of hashes of the session id and tool use id, which pairs the two events of a call |
| `.known/<path>.json` | Extension | Your steps: `{ path, steps: [{ at, from, to }], lostAt }`. `to` is the text you left. `from` lists hashes of the texts it replaced, or is `"any"` if that does not matter: after a review, or when you created, renamed or deleted the file or saved it under another name. `at` is the time of the last save in the step. `lostAt` is the time of the newest step no longer kept. Deleted by the hook when no snapshot is open |
| `.slow/<hash>` | Hook | A repository in which git ran out of time. Deleted by the hook |
| `.bash-skipped` | Hook | A notice: too many files, or git too slow. The extension deletes it and shows it, in a window that has the folder open |

## Limits on time and size

| Limit | Value | When it is reached |
| --- | --- | --- |
| git before a command or an Edit | 2 s in total | The repository is not tried again before a tool call for 2 minutes, so commands in that time are not tracked. The extension shows a warning, once per window. Open snapshots stay as they were. An edit's own baseline is saved anyway, so it can hold what a background command just wrote |
| git after a command, and at `Stop` | 8 s in total | The snapshot stays as it was |
| Files that differ in one comparison | 300 without a review yet | None of them are added, then or later. The extension shows a warning with the number |
| Reading changed files in a git repository | Half of the time git has left, and no further than the 301st text file that only the command can have changed | The same as for more than 300 files. Before a command or an Edit, the snapshot stays as it was instead. Files with a zero byte in their first 8 KB are binary, and not read further |
| Copied in a git repository | 2,000 files, 16 MB | The other files with uncommitted changes are not tracked; clean files are |
| A folder without git | 2,000 files for the snapshot; 2,301 when comparing (301 more, enough to notice that the limit of 300 is passed); at most 4,602 entries if folders are counted too | Not tracked. The extension shows a warning if the folder outgrows this during a command, not if it was too big from the start |
| The same | 16 MB | The files that no longer fit are not tracked |
| One file | 8 MB | Not tracked, as for Edit |
| Files in a folder you create, rename or delete in the editor | 500 | The rest look like Claude's work |

Measured on one laptop, with a warm cache, a run of the hook took about 0.04 s in
a repository of 300 files and 0.13–0.17 s in one of 13,000. The first run in the
large one took 0.8 s.

## Risks

**Changes that are missed**, besides the limits above and the files that filter 2
leaves out:

- edits in a command that also moves HEAD, when git then changed the same file;
- a conflict resolved and committed in one command (rule 5 takes it for an abort),
  and an edit committed in the same command as a squash merge;
- what a job writes after its command has ended, if the `&` that started it is not
  in the command itself but in quotes (`bash -c "… &"`) or in a script;
- files deleted together with their whole repository;
- a renamed file whose text is then changed in place: only the old name shows, as
  deleted. The new one looks moved in;
- edits to a file in a stash entry that the same command put back, dropped or only
  names (rule 3), as in `git stash pop && prettier --write .`;
- files a background command deleted since the last comparison, when the next one
  comes after its 30 minutes: a deleted file has no time to go by;
- on macOS, new files that are given an old time of change (`tar x`, `cp -p`): that
  moves their time of creation back too, so they look moved in;
- tracked files marked `skip-worktree` or `assume-unchanged`, and names with a
  line break;
- what has no lines to show: an empty file created or deleted, line endings
  (`dos2unix`), and permissions (`chmod`). A script deleted *and* committed in one command comes back from
  Reject without its executable bit, and any deleted file without its byte order
  mark.

**Changes wrongly shown as Claude's:**

- What another program, or you in a terminal, changes while a snapshot is open.
  That is longer than the command runs: from before its permission prompt until
  the times in [the table above](#how-long-a-snapshot-stays-open), so up to
  30 minutes for a background command, and until the end of the next turn for an
  interrupted one.
- Text Claude takes from another commit without moving HEAD
  (`checkout other -- file`, `restore --source`, `cherry-pick -n`).
- A save of yours in the same few milliseconds as a comparison: the text is on disk
  before the extension has written the step.
- While a file *has* a review, anything that changes it on disk is part of it, a
  `git pull` included. This is so for Edit too.

**Repositories without reflog files.** The hook reads `logs/HEAD` and
`logs/refs/stash` itself. In git's `reftable` format they do not exist, so it asks
git for them, which takes three more git processes. If reflogs are switched off
(`core.logAllRefUpdates`), nothing records what happened to HEAD (stash entries are
still logged). Commits then count as plain if they are on top of the snapshot's, are
not merges, and were authored and committed after it. A pull brings older ones. An
edit in the same command as an *amended* commit is missed.

**A file of yours that looks new.** Where the time of creation says nothing, a
file that a command moved in counts as made by it, and Reject deletes it: after an
`mv` from another disk, on a file system that does not keep that time, or within
2 seconds of the snapshot (file times can be coarse). So for files from Bash,
Reject uses the trash, and asks before deleting one that cannot go there.

**Copies of private files.** Snapshots hold files with uncommitted changes, steps
hold what you saved, and baselines hold what Claude changed. All are readable only
by you. If Claude Code is never used again, a snapshot left over from the last
session stays.

**Running git can run programs** named in a repository's own config. File-system
monitors are switched off. A repository that is only mentioned in a command is
skipped if its config defines filters. The session's own repository is trusted,
as Claude Code already runs git there.

**Errors are swallowed.** The hook must never disturb Claude, so a failure shows
up only as a missing review. To look into one, run the hook by hand: set
`CLAUDE_REVIEW_DIR` to an empty folder and `CLAUDE_REVIEW_DEBUG=1`, which prints
errors, and give it the `PreToolUse` and then the `PostToolUse` event as JSON on
standard input, with the same `session_id` and `tool_use_id`.
[`test/unit/bash.test.js`](../test/unit/bash.test.js) does that for the rules
above; `npm test` runs it.

## Alternatives considered

- **Reading the file names from the command.** Handles `sed -i … file`, but not a
  script, a formatter or a glob, which is where most of the changes are.
- **`bashEditDiff` in Claude Code's tool result.** Claude Code records some diffs
  for Bash itself. In 908 of them from real sessions, none listed more than five
  files; they hold hunks, not whole files; and the field is not documented.
- **A file watcher in the extension.** It learns of a change after the fact, when
  the old text is gone, and works only while the editor is open.
- **A shadow git repository, or `git stash create`.** Both write objects for every
  command, the second into your repository. Git already has the committed text.
- **Asking Claude to use Edit only.** It is an instruction, not a guarantee, and
  is slower for changes across many files.
