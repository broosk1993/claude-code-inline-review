#!/usr/bin/env node
// claude-inline-review hook v0.5.0
//
// Claude Code hook for Edit, MultiEdit, Write and Bash.
//
// Edit, MultiEdit, Write
//   PreToolUse: before Claude changes a file, saves the file as it is now as
//   the "review baseline". Only the first edit since the last review makes
//   one, so later edits pile up into the same pending review, as in Cursor.
//   The editor extension "Inline Review for Claude Code" diffs each file
//   against its baseline and shows the change inline with Accept / Reject.
//
//   PostToolUse: touches a "<baseline>.landed" marker, so the extension knows
//   Claude's write happened. Until then a baseline with no difference is a
//   write still waiting (on a permission prompt, say), not an abandoned one.
//
// Bash
//   A command does not say which files it will change, so the working tree is
//   compared instead. PreToolUse records it, PostToolUse (or
//   PostToolUseFailure) looks again and writes a baseline, already landed, for
//   every file that changed. Stop looks once more for commands still running
//   in the background. See docs/bash-tracking.md in the repository.
//
// Baselines live in ~/.claude/review/baselines (or $CLAUDE_REVIEW_DIR),
// outside your project: nothing to gitignore. This hook never blocks a tool
// call, and prints nothing unless CLAUDE_REVIEW_DEBUG is set.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { isUtf8 } = require('buffer');
const { spawnSync } = require('child_process');

const TOOLS = new Set(['Edit', 'MultiEdit', 'Write']);
const MAX_BYTES = 8 * 1024 * 1024;

/** One command changing more files than this adds none; the extension says so. */
const MAX_FILES_PER_CALL = 300;
/** Limits on what is copied before a command: files already changed in git, or a folder without git. */
const MAX_COPIED_FILES = 2000;
const MAX_COPIED_BYTES = 16 * 1024 * 1024;
/** How long git may take, in total, before and after a command. */
const BEFORE_MS = 2000;
const AFTER_MS = 8000;
/** A repository that ran out of time is left alone for this long. */
const SLOW_MS = 2 * 60_000;
/** How long a command that may still be running is looked at again. */
const RECHECK_MS = 30 * 60_000;
/** Snapshots of commands that never reported back are deleted after this. */
const ABANDONED_MS = 24 * 60 * 60_000;
/** Repositories looked at because the command names a path in them. */
const MAX_NAMED_REPOS = 4;
/** Stash entries looked at, newest first. */
const MAX_STASHES = 10;
const SKIPPED_DIRS = new Set(['node_modules', 'target', 'dist', 'build', 'out', 'vendor', 'venv', '__pycache__']);

function baselineDir() {
  return process.env.CLAUDE_REVIEW_DIR || path.join(os.homedir(), '.claude', 'review', 'baselines');
}

// The names below must match src/store.js in the extension.
const callsDir = (dir) => path.join(dir, '.calls');
const knownDir = (dir) => path.join(dir, '.known');
const slowDir = (dir) => path.join(dir, '.slow');
const skippedNotice = (dir) => path.join(dir, '.bash-skipped');
/** Identifies a file's text, whatever its line endings. */
const textKey = (text) => (text === null ? 'none' : crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex'));

function fileNameFor(absPath) {
  const b64 = Buffer.from(absPath).toString('base64url');
  return (b64.length <= 200 ? b64 : 'h-' + crypto.createHash('sha256').update(absPath).digest('hex')) + '.json';
}

function realPath(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      return p;
    }
  }
}

function unlink(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

// ---------- baselines ----------

/** The baseline file for this tool call, and whether one (under either name) exists. */
function locate(data) {
  if (data.tool_name && !TOOLS.has(data.tool_name)) return null;
  const input = data.tool_input || {};
  const filePath = input.file_path;
  if (typeof filePath !== 'string' || !filePath) return null;
  const given = path.resolve(data.cwd || process.cwd(), filePath);
  const abs = realPath(given);
  const dir = baselineDir();
  const target = path.join(dir, fileNameFor(abs));
  // v0.2 keyed baselines by the unresolved path.
  const legacy = given !== abs ? path.join(dir, fileNameFor(given)) : null;
  const existing = fs.existsSync(target) ? target : legacy && fs.existsSync(legacy) ? legacy : null;
  return { abs, dir, target, existing };
}

const markerOf = (baselineFile) => baselineFile.replace(/\.json$/, '.landed');

/** PostToolUse: mark the baseline's write as landed. */
function landed(data) {
  const loc = locate(data);
  if (!loc || !loc.existing) return;
  fs.writeFileSync(markerOf(loc.existing), String(Date.now()));
}

function snapshot(data) {
  const loc = locate(data);
  if (!loc || loc.existing) return; // nothing to track, or a review is already pending
  const { abs, dir, target } = loc;

  let before = { existed: false, content: '' };
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_BYTES) return;
    const content = utf8Of(fs.readFileSync(abs));
    if (content === null) return;
    before = { existed: true, content };
  } catch (e) {
    if (e.code !== 'ENOENT') return;
  }
  writeBaseline(dir, target, { path: abs, ...before, tool: data.tool_name, sessionId: data.session_id });
}

/** Creates a baseline, unless a parallel call already made one. */
function writeBaseline(dir, target, { path: abs, existed, content, tool, sessionId, executable = undefined }) {
  fs.mkdirSync(dir, { recursive: true });
  const entry = { version: 2, path: abs, existed, content, createdAt: Date.now(), tool, sessionId, executable };
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 }); // the file it copies may be private
  try {
    fs.linkSync(tmp, target); // fails if a parallel call already made the baseline
  } catch (e) {
    if (e.code !== 'EEXIST' && !fs.existsSync(target)) fs.renameSync(tmp, target);
  } finally {
    unlink(tmp); // gone already if it was renamed
  }
}

// ---------- reading files ----------

/** A file's text without its BOM; null if it is binary or in another encoding, which would be damaged when written back as UTF-8. */
function utf8Of(buf) {
  return buf.includes(0) || !isUtf8(buf) ? null : buf.toString('utf8').replace(/^\uFEFF/, '');
}

/** Line endings alone are not a change: the extension does not show them. A missing file is null. */
const sameText = (a, b) => a === b || (typeof a === 'string' && typeof b === 'string' && a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n'));

/** Changes whenever the file is written, replaced or renamed over. */
const signature = (stat) => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;

const isExecutable = (stat) => process.platform !== 'win32' && (stat.mode & 0o100) !== 0;

/** lstat, null for a missing file. */
function look(abs) {
  try {
    return fs.lstatSync(abs);
  } catch {
    return null;
  }
}

/** A file's text; null if there is no file, undefined if it is not reviewable text. */
function readText(abs, stat) {
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    // Most binary files show it at the start, and then the rest need not be read.
    const start = Buffer.alloc(Math.min(stat.size, 8192));
    if (start.subarray(0, fs.readSync(fd, start, 0, start.length, 0)).includes(0)) return undefined;
    const text = utf8Of(fs.readFileSync(fd)); // from the start: the read above gave a position
    return text === null ? undefined : text;
  } catch {
    return undefined; // unreadable, or gone since
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The working tree as this run of the hook sees it. Everything is looked at
 * once, so the text a change is judged by is also the text the next snapshot
 * holds: nothing written in between can fall through.
 */
function observe() {
  const seen = new Map();
  const once = (key, work) => {
    if (!seen.has(key)) seen.set(key, work());
    return seen.get(key);
  };
  return {
    at: Date.now(),
    /** @returns {{ repo: Repo, status: { head: string | null, files: Map<string, FileStatus> } } | null} null if git failed */
    repo: (root, found = undefined) =>
      once('repo ' + root, () => {
        const repo = found || findRepo(root);
        const status = repo && readStatus(repo.root);
        return status ? { repo, status } : null;
      }),
    folder: (root) => once('folder ' + root, () => listFolder(root)),
    file: (abs) =>
      once('file ' + abs, () => {
        const stat = look(abs);
        return { stat, sig: stat ? signature(stat) : null };
      }),
    text(abs) {
      return once('text ' + abs, () => readText(abs, this.file(abs).stat));
    },
  };
}

/**
 * Copies files into a snapshot until the limits are reached. A file that is
 * not copied is still listed (without content), so it is never mistaken for
 * one that was unchanged in git.
 */
function copier(now) {
  let files = 0;
  let bytes = 0;
  /** @param {any} [old] the same file in an earlier snapshot, to save reading it again */
  return (abs, old) => {
    const { stat, sig } = now.file(abs);
    if (!stat) return { sig, content: null };
    if (!stat.isFile() || stat.size > MAX_BYTES || files >= MAX_COPIED_FILES || bytes + stat.size > MAX_COPIED_BYTES) return { sig, uncopied: true };
    files++;
    bytes += stat.size;
    const content = old && old.sig === sig && !old.uncopied ? old.content : now.text(abs);
    return typeof content === 'string' ? { sig, content, executable: isExecutable(stat) } : { sig, uncopied: true };
  };
}

// ---------- git ----------

let deadline = Infinity;

/** Runs git; null if it failed or ran out of time. */
function git(cwd, args, { input = '', ok = [0] } = {}) {
  const timeout = Math.min(deadline - Date.now(), AFTER_MS);
  if (timeout <= 0) return null;
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  // Set when Claude Code itself was started from a git hook; they would point at the wrong repository.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', ...args], {
    cwd,
    input,
    env,
    timeout,
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return r.error || r.signal || !ok.includes(r.status) ? null : r.stdout;
}

const isOid = (s) => /^[0-9a-f]{40,64}$/.test(s || '');
/** What a reflog has for "nothing before this". */
const NO_COMMIT = '0'.repeat(40);

/**
 * headLog: the size of HEAD's reflog, which grows with every checkout, commit
 * and reset. In bytes, or in entries if the repository keeps it in a reftable.
 * @typedef {{ root: string, gitDir: string, stashes: string[], headLog: number, operation: boolean }} Repo
 */

/**
 * The repository around a folder, or null.
 * @returns {Repo | null}
 */
function findRepo(cwd) {
  const out = git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'logs/refs/stash']);
  const [root, gitDir, stashLog] = out ? out.toString('utf8').split('\n') : [];
  if (!root || !gitDir || !stashLog) return null;
  const where = { root: path.resolve(root), gitDir: path.resolve(gitDir) };
  if (usesReftable(gitDir)) {
    // No files to read, so git is asked. A missing stash is an error to it (128).
    const heads = headLogEntries(where.root);
    const stashes = git(where.root, ['log', '-g', '--format=%H', 'refs/stash', '--'], { ok: [0, 128] });
    const picks = git(where.root, ['cat-file', '--batch-check=%(objecttype)'], { input: 'CHERRY_PICK_HEAD\nREVERT_HEAD\n' });
    if (!heads || !stashes || !picks) return null;
    return {
      ...where,
      stashes: stashes.toString('utf8').split('\n').filter(isOid),
      headLog: heads.length,
      operation: operationInProgress(gitDir) || /^commit$/m.test(picks.toString('utf8')),
    };
  }
  const headLog = look(path.join(gitDir, 'logs', 'HEAD'));
  return {
    ...where,
    stashes: readStashes(path.resolve(cwd, stashLog)),
    headLog: headLog ? headLog.size : 0,
    operation: operationInProgress(gitDir),
  };
}

/** Whether the repository keeps its refs and reflogs in git's newer format, instead of a file each. */
const usesReftable = (gitDir) => !!look(path.join(gitDir, 'reftable'));

/** HEAD's reflog as git tells it, in the form of the lines of logs/HEAD, oldest first. null if git failed. */
function headLogEntries(root) {
  const out = git(root, ['log', '-g', '--format=%H%x09%gs', 'HEAD', '--'], { ok: [0, 128] }); // 128: no commits yet
  if (!out) return null;
  const entries = out.toString('utf8').split('\n').filter(Boolean).reverse();
  return entries.map((entry, i) => `${i ? entries[i - 1].split('\t')[0] : NO_COMMIT} ${entry.replace('\t', ' \t')}`);
}

/**
 * The same for a repository that keeps no reflog for HEAD, as far as it can be
 * told: the commits since the snapshot, if they were all made after it on top
 * of the one it was on. A pull brings older ones, and a cherry-pick keeps the
 * author's date. null if git failed, [] if something else happened.
 */
function commitsMade(was, to) {
  const out = git(was.root, ['log', '--first-parent', '-n', '101', '--format=%H %at %ct %P', was.head ? `${was.head}..${to}` : to, '--'], { ok: [0, 128] });
  if (!out) return null;
  const lines = [];
  let last = was.head || '';
  for (const row of out.toString('utf8').split('\n').filter(Boolean).reverse()) {
    const [commit, authored, committed, ...parents] = row.split(' ').filter(Boolean);
    if (Math.min(Number(authored), Number(committed)) < Math.floor(was.since / 1000) || parents.join() !== last) return [];
    lines.push(`${last || NO_COMMIT} ${commit} \tcommit: `);
    last = commit;
  }
  return lines;
}

/** The commits of the stash entries, newest first. Each log line is "<old> <new> who when<tab>what". */
function readStashes(log) {
  let lines = [];
  try {
    lines = fs.readFileSync(log, 'utf8').split('\n');
  } catch {
    /* nothing was ever stashed */
  }
  return lines
    .map((line) => line.split(' ')[1])
    .filter(isOid)
    .reverse();
}

/** A merge, rebase, cherry-pick or revert that stopped half-way, or a squash merge waiting for its commit. */
function operationInProgress(gitDir) {
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'SQUASH_MSG', 'rebase-merge', 'rebase-apply'].some((f) => fs.existsSync(path.join(gitDir, f)));
}

/**
 * edited: certain to have another text than the last commit, and not staged.
 * @typedef {{ untracked?: boolean, staged?: boolean, unmerged?: boolean, special?: boolean, edited?: boolean, executable?: boolean }} FileStatus
 */

/**
 * What git status lists: every file that differs from the last commit, and
 * every untracked file. A tracked file that is not listed is as committed.
 * @returns {{ head: string | null, files: Map<string, FileStatus> } | null}
 */
function readStatus(root) {
  const out = git(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all']);
  if (!out) return null;
  let head = null;
  const files = new Map();
  for (const line of out.toString('utf8').split('\0')) {
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length);
      head = isOid(oid) ? oid : null; // "(initial)" before the first commit
    } else if (line.startsWith('? ')) {
      const name = line.slice(2);
      // "dir/" is a repository inside this one.
      if (!name.endsWith('/')) files.set(name, { untracked: true });
    } else if (line.startsWith('1 ') || line.startsWith('u ')) {
      // 1 XY sub mH mI mW hH hI path  /  u XY sub m1 m2 m3 mW h1 h2 h3 path
      const unmerged = line[0] === 'u';
      const parts = line.split(' ');
      // A symlink or submodule: nothing to review line by line.
      const special = parts.slice(3, unmerged ? 7 : 6).some((mode) => mode === '120000' || mode === '160000');
      const staged = parts[1][0] !== '.';
      const edited = !unmerged && !staged && parts[3] === parts[5]; // another mode could be all that changed
      files.set(parts.slice(unmerged ? 10 : 8).join(' '), { staged, unmerged, special, edited, executable: parts[3] === '100755' });
    }
  }
  // Our own files, if ~/.claude is a repository.
  const ours = path.relative(root, realPath(baselineDir())).split(path.sep).join('/') + '/';
  for (const name of files.keys()) if (name.startsWith(ours)) files.delete(name);
  return { head, files };
}

/**
 * The contents of files in commits, as git would check them out.
 * @param {string} root
 * @param {string[]} specs "<commit>:<path>"
 * @returns {Map<string, string | null> | null} text by spec (null: not text, or too big); a missing file is not in it
 */
function readCommitted(root, specs) {
  const wanted = [...new Set(specs)].filter((s) => !s.includes('\n'));
  /** @type {Map<string, string | null>} */
  const out = new Map();
  if (!wanted.length) return out;
  const listing = git(root, ['cat-file', '--batch-check=%(objecttype) %(objectsize) %(objectname)'], { input: wanted.join('\n') + '\n' });
  if (!listing) return null;
  const lines = listing.toString('utf8').split('\n');
  /** "<object> <path>" -> specs: most commits hold the same version of a file */
  const found = new Map();
  wanted.forEach((spec, i) => {
    const m = /^blob (\d+) ([0-9a-f]+)$/.exec(lines[i] || '');
    if (!m) return;
    out.set(spec, null);
    if (Number(m[1]) > MAX_BYTES) return;
    const object = `${m[2]} ${spec.slice(spec.indexOf(':') + 1)}`;
    found.set(object, [...(found.get(object) || []), spec]);
  });
  if (!found.size) return out;
  // With --filters (line endings, for one) the size git prints is not the size
  // it writes, so objects are told apart by a marker nothing can contain.
  const marker = crypto.randomBytes(24).toString('hex');
  const blobs = git(root, ['cat-file', `--batch=${marker}`, '--filters'], { input: [...found.keys()].join('\n') + '\n' });
  if (!blobs) return null;
  const head = Buffer.from(marker + '\n');
  let at = blobs.indexOf(head);
  for (const specsOfObject of found.values()) {
    if (at < 0) return null;
    const next = blobs.indexOf(head, at + head.length);
    const body = blobs.subarray(at + head.length, next < 0 ? blobs.length : next);
    const text = utf8Of(body.subarray(0, Math.max(0, body.length - 1))); // git ends each object with a newline
    for (const spec of specsOfObject) out.set(spec, text);
    at = next;
  }
  return out;
}

/**
 * What happened to HEAD since a snapshot: the lines its reflog has gained. Each
 * is "<old> <new> who when<tab>what".
 *
 * moved: by something other than plain commits (checkout, pull, reset,
 * rebase), so files may have come from git, even if HEAD is back where it was.
 * reset: a reset was among it, which may or may not have touched the files.
 * commits: for each file, the plain commits made on the way that changed it,
 * oldest first, each with the commit it was made on.
 * @param {boolean} squash whether a command merged with --squash: its commit looks like any other
 * @returns {{ moved: boolean, reset: boolean, commits: Map<string, { from: string | null, to: string }[]> } | null} null if git failed
 */
function headHistory(was, repo, to, squash) {
  const { root } = was;
  const history = { moved: false, reset: false, commits: new Map() };
  /** @type {string[] | null} */
  let lines = [];
  if (repo.headLog > was.headLog) {
    if (usesReftable(repo.gitDir)) {
      const entries = headLogEntries(root);
      if (!entries) return null;
      lines = entries.slice(was.headLog);
    } else {
      try {
        lines = fs.readFileSync(path.join(repo.gitDir, 'logs', 'HEAD')).subarray(was.headLog).toString('utf8').split('\n').filter(Boolean);
      } catch {
        /* no telling what happened */
      }
    }
  } else if (to && was.head !== to) lines = commitsMade(was, to);
  if (!lines) return null;
  if (!lines.length || !to) return { ...history, moved: was.head !== to };
  for (const line of lines) {
    const [old, commit] = line.split(' ');
    const what = line.slice(line.indexOf('\t') + 1);
    if (squash || !/^commit(?! \((merge|cherry-pick)\))/.test(what)) {
      history.moved = true;
      if (what.startsWith('reset:')) history.reset = true;
      continue;
    }
    const before = /^0+$/.test(old) ? null : old;
    // ":<old mode> <new mode> <old object> <new object> <what>", then the name.
    const changed = git(root, ['diff-tree', '-r', '-z', '--raw', '--no-renames', ...(before ? [before, commit] : ['--root', '--no-commit-id', commit])]);
    if (!changed) return null;
    const parts = changed.toString('utf8').split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (/\b1[26]0000\b/.test(parts[i].slice(0, 14))) continue; // a symlink or submodule
      const name = parts[i + 1];
      history.commits.set(name, [...(history.commits.get(name) || []), { from: before, to: commit }]);
    }
  }
  return history;
}

/** Filters from a repository's own config run programs: not for one the command merely mentions. */
function hasOwnFilters(root) {
  // Exits 1 when nothing matches; on any other failure, assume the worst.
  const out = git(root, ['config', '--show-scope', '--includes', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'], { ok: [0, 1] });
  return !out || /^(local|worktree)\s/m.test(out.toString('utf8'));
}

// ---------- before a command ----------

/**
 * Folders of repositories whose paths appear in the command: `cd ~/other &&
 * sed -i …`, or `cd api && …` for one inside the session's folder.
 * @param {string | null} here the session's own repository, which does not count
 */
function namedRepoFolders(command, cwd, here) {
  const out = new Set();
  const words = new Set(String(command || '').split(/[\s"'`;|&<>()=,]+/));
  let looked = 0;
  for (const word of words) {
    if (!word || word.startsWith('-')) continue;
    if (++looked > 200 || out.size >= MAX_NAMED_REPOS) break;
    let dir = path.resolve(cwd, word.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, () => os.homedir()));
    // Any word could be a file name; one that is no path at all must at least exist.
    if (!/[\\/]/.test(word) && !fs.existsSync(dir)) continue;
    for (;;) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        if (realPath(dir) !== here) out.add(dir);
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return [...out];
}

/** @param {any} [was] an earlier snapshot of the same repository */
function captureRepo(now, { repo, status }, was) {
  const copy = copier(now);
  const files = {};
  for (const [name, s] of status.files) {
    files[name] = { ...copy(path.join(repo.root, name), was && was.files[name]), untracked: s.untracked, unmerged: s.unmerged };
  }
  // putsBack: the stash entries the command names, see stashesNamed.
  return { kind: 'git', ...repo, since: now.at, head: status.head, files, putsBack: (was && was.putsBack) || [] };
}

/** Lists a folder without git: "big" if it is too big to compare, null if time ran out. */
function listFolder(root) {
  const limit = MAX_COPIED_FILES + MAX_FILES_PER_CALL + 1;
  const found = [];
  const stack = [''];
  let seen = 0;
  while (stack.length) {
    const rel = stack.pop();
    let items;
    try {
      items = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue; // unreadable
    }
    if (rel && items.some((d) => d.name === '.git')) continue; // a repository of its own
    for (const d of items) {
      if (++seen > limit * 2) return 'big';
      if (Date.now() > deadline) return null;
      const child = rel ? rel + '/' + d.name : d.name;
      if (d.isDirectory()) {
        if (!d.name.startsWith('.') && !SKIPPED_DIRS.has(d.name)) stack.push(child);
      } else if (d.isFile()) {
        found.push(child);
        if (found.length > limit) return 'big';
      }
    }
  }
  return found;
}

/** @param {any} [was] an earlier snapshot of the same folder */
function captureFolder(now, root, was) {
  const names = now.folder(root);
  // A little more than the limit is fine for one that grew since.
  if (!names || names === 'big' || (!was && names.length > MAX_COPIED_FILES)) return null;
  const copy = copier(now);
  const files = {};
  for (const name of names) files[name] = copy(path.join(root, name), was && was.files[name]);
  return { kind: 'folder', root, since: now.at, files };
}

/** The home folder, or one above it. */
function holdsHome(root) {
  const home = realPath(os.homedir());
  return home === root || home.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The stash entries a command puts back: `git stash pop`, `apply stash@{2}`,
 * `branch name 1`. The newest ones if it says so in a way not understood.
 * @param {string[]} stashes the commits of all entries, newest first
 */
function stashesNamed(command, stashes) {
  const out = [];
  for (const [, args] of command.matchAll(/\bstash\s+(?:pop|apply|branch)\b([^;&|\n]*)/g)) {
    const m = /stash@\{(\d+)\}|(?:^|\s)(\d+)(?=\s|$)/.exec(args);
    if (args.includes('$') || (!m && args.includes('stash@'))) return stashes.slice(0, MAX_STASHES); // in a variable, or by date
    out.push(stashes[m ? Number(m[1] || m[2]) : 0]);
  }
  return out.filter(Boolean);
}

const slowMarker = (dir, root) => path.join(slowDir(dir), crypto.createHash('sha256').update(root).digest('hex').slice(0, 32));

function isSlow(dir, root) {
  const stat = look(slowMarker(dir, root));
  return !!stat && Date.now() - stat.mtimeMs < SLOW_MS;
}

/** If git ran out of time before a tool call, leaves the repository alone for a while, and has the extension say so. */
function noteIfSlow(dir, root) {
  if (Date.now() < deadline) return;
  fs.mkdirSync(slowDir(dir), { recursive: true });
  fs.writeFileSync(slowMarker(dir, root), root);
  writePrivate(skippedNotice(dir), { at: Date.now(), root, reason: 'slow' });
}

const shortHash =(s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);
const callPrefix = (data) => shortHash(data.session_id) + '-';
const callFile = (dir, data) => path.join(callsDir(dir), callPrefix(data) + shortHash(data.tool_use_id) + '.json');

/** Holds copies of your files, so only you can read it. */
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isBackground(data) {
  const input = data.tool_input || {};
  const response = data.tool_response;
  return !!input.run_in_background || !!(response && typeof response === 'object' && response.backgroundTaskId) || leavesJobs(String(input.command || ''));
}

/**
 * Whether a command starts something with `&` and does not wait for it, so
 * that it can go on after the command has ended. An `&` in quotes, a comment
 * or a here-document is only text.
 */
function leavesJobs(command) {
  const bare = command
    .replace(/(?<!<)<<-?\s*(['"]?)([\w.-]+)\1([^\n]*)\n(?:[\s\S]*?\n)??\s*\2(?=\n|$)/g, '$3')
    .replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<=^|\s)#[^\n]*|\(\([^()]*\)\)/g, ' ');
  // Not "&&", nor "2>&1", "<&3", "&>file", "|&".
  const last = /^[\s\S]*(?<![&<>|])&(?![&>])([\s\S]*)$/.exec(bare);
  return !!last && !/(?:^|[\s;(])wait(?=[\s;)]|$)/.test(last[1]);
}

/** PreToolUse for Bash: record the working tree. */
function beforeBash(data) {
  if (!data.tool_use_id) return;
  deadline = Date.now() + BEFORE_MS;
  const now = observe();
  const dir = baselineDir();
  prune(dir);
  const command = String((data.tool_input || {}).command || '');
  const call = { version: 1, startedAt: now.at, subagent: !!data.agent_id, background: isBackground(data), squash: /\bgit\b[^;&|\n]*\s(merge|pull)\s[^;&|\n]*--squash\b/.test(command) };
  // First without the files: from here on the extension notes what you save.
  const file = callFile(dir, data);
  writePrivate(file, call);
  // What happened until now belongs to the commands already running.
  quietly(() => compareCalls(data, now));
  const cwd = data.cwd || process.cwd();
  const roots = [];
  const seen = new Set();
  const add = (repo) => {
    if (!repo || seen.has(repo.root)) return;
    seen.add(repo.root);
    if (isSlow(dir, repo.root)) return;
    const found = now.repo(repo.root, repo);
    if (found) roots.push({ ...captureRepo(now, found), putsBack: stashesNamed(command, repo.stashes) });
    else noteIfSlow(dir, repo.root);
  };

  const here = findRepo(cwd);
  if (here) add(here);
  else {
    const root = realPath(cwd);
    const folder = holdsHome(root) ? null : captureFolder(now, root);
    if (folder) roots.push(folder);
  }
  for (const folder of namedRepoFolders(command, cwd, here && here.root)) {
    if (!hasOwnFilters(folder)) add(findRepo(folder));
  }
  if (roots.length) writePrivate(file, { ...call, roots });
  else unlink(file);
}

/** Deletes what nobody will read again. */
function prune(dir) {
  const now = Date.now();
  /** @type {[string, number][]} */
  const folders = [
    [callsDir(dir), ABANDONED_MS],
    [knownDir(dir), ABANDONED_MS],
    [slowDir(dir), SLOW_MS],
  ];
  for (const [folder, keep] of folders) {
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(folder, name);
      const stat = look(file);
      if (stat && now - stat.mtimeMs > keep) unlink(file);
    }
  }
}

// ---------- after a command ----------

/**
 * What you did to a file since the snapshot: saved, created, renamed or
 * deleted it in the editor, or accepted or rejected Claude's changes in it. The
 * extension writes this (see noteYourStep in src/store.js) as steps
 * { at, from, to }: `to` is the text you left, null for no file; `from` lists
 * the keys of the texts it replaced, or is "any" if it did not matter what was
 * there. lostAt: when the newest step was made that is no longer listed.
 * @param {string | null} before
 * @returns {string | null | undefined} undefined if it can no longer be told
 */
function applyYourSteps(dir, abs, since, before) {
  const known = readJson(path.join(knownDir(dir), fileNameFor(abs)));
  if (!known || !Array.isArray(known.steps)) return before;
  if (known.lostAt >= since) return undefined;
  for (const { at, from, to } of known.steps) {
    // A save on top of something other than `before` also holds Claude's
    // change. Showing both is better than hiding Claude's.
    if (at >= since && (from === 'any' || from.includes(textKey(before)))) before = to;
  }
  return before;
}

/** The files under a folder that you did something to, relative to it. */
function filesYouTouched(dir, root) {
  let names = [];
  try {
    names = fs.readdirSync(knownDir(dir)).filter((n) => n.endsWith('.json'));
  } catch {
    /* none */
  }
  return names
    .map((n) => (readJson(path.join(knownDir(dir), n)) || {}).path)
    .filter((p) => typeof p === 'string' && p.startsWith(root + path.sep))
    .map((p) => path.relative(root, p).split(path.sep).join('/'));
}

/**
 * A file that was there before the snapshot, though the snapshot does not know
 * it: moved in from elsewhere, or ignored until now. File times can be a
 * little coarse, and some file systems do not keep the time of creation.
 */
const isOlder = (stat, since) => !!stat && (stat.birthtimeMs || stat.ctimeMs) < since - 2000;

/**
 * name: relative to the root. text: the file now, null for none. known: whether `before` is from the snapshot or a commit.
 * @typedef {{ name: string, abs: string, before: string | null | undefined, text: string | null, stat: fs.Stats | null, known: boolean, executable: boolean }} Change
 */

/**
 * Files a command changed in a repository, leaving out what git itself put there.
 * docs/bash-tracking.md explains each case.
 *
 * gitActed: whether git did anything that could have changed files between two of your steps.
 * tooMany: how many files changed, if they are more than can be reviewed, or (late) than there is time to read.
 * @param {{ putsBack: string[], squash: boolean }} said what the commands say they do with git
 * @param {number} until changes later than this do not count
 * @returns {{ changes: Change[], gitActed: boolean, tooMany?: number, late?: boolean } | null} null if git failed
 */
function changesInRepo(dir, was, said, now, until) {
  const found = now.repo(was.root);
  if (!found) return null;
  const { repo, status } = found;
  const { root } = was;
  const { operation } = repo;
  const head = headHistory(was, repo, status.head, said.squash);
  if (!head) return null;

  // Stash entries the commands put back, and ones they made.
  const applied = new Set([...was.stashes.filter((s) => !repo.stashes.includes(s)).slice(0, MAX_STASHES), ...said.putsBack]);
  const made = repo.stashes.filter((s) => !was.stashes.includes(s)).slice(0, MAX_STASHES);

  const candidates = [];
  const yours = new Set(filesYouTouched(dir, root));
  for (const name of new Set([...Object.keys(was.files), ...status.files.keys(), ...head.commits.keys(), ...yours])) {
    if (name.includes('\n')) continue; // git cat-file cannot be asked for it
    const old = was.files[name];
    const cur = status.files.get(name);
    if ((cur && cur.special) || (old && old.uncopied)) continue;
    const abs = path.join(root, name);
    const { stat, sig } = now.file(abs);
    if (old && old.sig === sig) continue;
    // Conflict markers, and files a merge or rebase staged before it stopped.
    if (cur && cur.unmerged && !(old && old.unmerged)) continue;
    if (cur && cur.staged && operation && (!was.operation || head.moved)) continue;
    if (stat && stat.mtimeMs > until) continue;
    // Nothing but the command can have made these, if they are text and have no
    // review yet: over the limit, there is no need to read on.
    const certain = !old && !!cur && !!stat && !applied.size && !head.moved && !yours.has(name) && (cur.untracked ? !isOlder(stat, was.since) : !!cur.edited);
    candidates.push({ name, abs, stat, old, cur, certain, commits: head.commits.get(name) || [] });
  }

  const suspects = [];
  const readBy = Date.now() + (deadline - Date.now()) / 2; // git needs the rest
  let sure = 0;
  for (const [i, c] of candidates.entries()) {
    const late = Date.now() > readBy;
    if (late || sure > MAX_FILES_PER_CALL) {
      return { changes: [], gitActed: false, late, tooMany: sure + candidates.slice(i).filter((rest) => late || rest.certain).length };
    }
    const text = now.text(c.abs);
    if (text === undefined) continue;
    suspects.push({ ...c, text });
    if (c.certain && !fs.existsSync(path.join(dir, fileNameFor(realPath(c.abs))))) sure++;
  }

  const specs = [];
  for (const { name, commits } of suspects) {
    const wanted = [was.head];
    if (head.moved) wanted.push(status.head, ...commits.flatMap((c) => [c.from, c.to]));
    for (const s of [...applied, ...made]) wanted.push(s, s + '^1', s + '^3'); // ^1: what it was made on; ^3: untracked files
    for (const c of wanted) if (c) specs.push(`${c}:${name}`);
  }
  const committed = readCommitted(root, specs);
  if (!committed) return null;
  // undefined: no such file. null: not text.
  const at = (commit, name) => (commit ? committed.get(`${commit}:${name}`) : undefined);

  /** @type {Change[]} */
  const out = [];
  for (const { name, abs, stat, old, cur, text, commits } of suspects) {
    const headWas = at(was.head, name);
    const headNow = head.moved ? at(status.head, name) : headWas;
    if (headWas === null || headNow === null) continue;
    if (!old && !cur && !commits.length && headWas === undefined && text !== null) continue; // you touched it, but git ignores it
    let before = old ? old.content : headWas === undefined ? null : headWas;
    const executable = !stat && !!(old ? old.executable : cur && cur.executable);
    if (sameText(before, text)) {
      // Only git's idea of the file changed (git reset, git add), or what you saved meanwhile was overwritten.
      if (yours.has(name)) out.push({ name, abs, before, text, stat, known: true, executable });
      continue;
    }
    const asCommitted = sameText(text, orNone(headNow));

    // git stash pop, apply: the file differs in the entry, so it was brought back or merged.
    if ([...applied].some((s) => at(s + '^3', name) !== undefined || at(s, name) !== at(s + '^1', name))) continue;
    // git stash: gone from here, but kept there.
    if (asCommitted && made.some((s) => sameText(at(s, name), before) || sameText(at(s + '^3', name), before))) continue;
    // Deleted before, and brought back from the commit: nothing of yours is lost.
    if (old && before === null && asCommitted) continue;
    // git merge --abort and the like: what is gone is what the merge had put there.
    if (old && !old.untracked && asCommitted && was.operation && !operation) continue;

    // Whether HEAD's version is the work of the commits made since, with nothing from elsewhere in between.
    const claudes =
      head.moved &&
      commits.length > 0 &&
      at(commits[0].from, name) !== null &&
      commits.every((c, i) => sameText(orNone(at(c.to, name)), orNone(i + 1 < commits.length ? at(commits[i + 1].from, name) : headNow)));
    // Committed, and then another commit was checked out: gone from here, but kept there.
    if (head.moved && !claudes && asCommitted && commits.some((c) => sameText(orNone(at(c.to, name)), before))) continue;

    if (headWas !== headNow) {
      if (claudes) {
        if (!old) before = orNone(at(commits[0].from, name));
      } else if (asCommitted) {
        // Git checked this version out. That is of interest only if it threw away uncommitted changes.
        const discarded = old && !was.operation && !sameText(before, orNone(headWas));
        if (!discarded) continue;
      } else if (old && !old.untracked) continue; // your change and theirs, merged by git
      else if (head.reset) continue; // no telling which of the two versions was edited
      else if (!old) before = orNone(headNow); // pulled, then edited
    }
    out.push({ name, abs, before, text, stat, known: !!old || before !== null, executable });
  }
  const gitActed = was.head !== status.head || was.headLog !== repo.headLog || was.operation !== operation || was.stashes.join() !== repo.stashes.join();
  return { changes: out, gitActed };
}

/** A file that is not in a commit has no text, as one that is not on disk. */
const orNone = (text) => (text === undefined ? null : text);

/**
 * @param {boolean} isGit whether the folder has become a repository: what git checked out is then left out
 * @returns {{ changes: Change[], gitActed: boolean } | null}
 */
function changesInFolder(dir, was, now, isGit) {
  const names = now.folder(was.root);
  const repo = isGit ? now.repo(was.root) : null;
  if (!names || (isGit && !repo)) return null;
  /** @type {Change[]} */
  const changes = [];
  const yours = new Set(filesYouTouched(dir, was.root));
  for (const name of new Set([...Object.keys(was.files), ...names, ...yours])) {
    const old = was.files[name];
    if (old && old.uncopied) continue;
    const abs = path.join(was.root, name);
    const { stat, sig } = now.file(abs);
    if (old && old.sig === sig) continue;
    const text = now.text(abs);
    if (text === undefined || (!old && text !== null && !names.includes(name))) continue; // the last: in a folder that is skipped
    if (repo && text !== null && !repo.status.files.has(name)) continue;
    changes.push({ name, abs, before: old ? old.content : null, text, stat, known: !!old, executable: !stat && !!(old && old.executable) });
  }
  return { changes, gitActed: false };
}

/** Leaves the changes that are Claude's and can be undone. */
function toReview(dir, { changes, gitActed }, since) {
  const removed = new Set(changes.filter((c) => c.text === null).map((c) => c.before));
  return changes.filter((c) => {
    const before = applyYourSteps(dir, realPath(c.abs), since, c.before);
    if (before === undefined || sameText(before, c.text)) return false;
    // Rejecting a new file deletes it. One that is older than the command is
    // new only if the command renamed it from a file that is under review too.
    if (!c.known && before === null && isOlder(c.stat, since) && !removed.has(c.text)) return false;
    // Git may have replaced the file after your step, so the text you left is not certainly the one before Claude's.
    if (gitActed && !sameText(before, c.before)) return false;
    c.before = before;
    return true;
  });
}

/** Writes a landed baseline for each change that has no review yet. If there are too many it writes none, and returns their number. */
function recordChanges(dir, changes, sessionId) {
  const fresh = [];
  for (const c of changes) {
    const abs = realPath(c.abs);
    const target = path.join(dir, fileNameFor(abs));
    if (!fs.existsSync(target)) {
      fresh.push({ ...c, abs, target });
      continue;
    }
    // Already under review. Touch the marker only for a newer write, or every recheck would.
    const marker = look(markerOf(target));
    if (!marker || (c.stat && c.stat.mtimeMs > marker.mtimeMs)) fs.writeFileSync(markerOf(target), String(Date.now()));
  }
  if (fresh.length > MAX_FILES_PER_CALL) return fresh.length;
  for (const { abs, target, before, executable } of fresh) {
    writeBaseline(dir, target, { path: abs, existed: before !== null, content: before || '', tool: 'Bash', sessionId, executable: executable || undefined });
    fs.writeFileSync(markerOf(target), String(Date.now()));
  }
  return 0;
}

/**
 * Compares the working tree with every snapshot of this session that may still
 * see changes: this call's, and those of commands in the background, beside
 * this one, or interrupted (which report nothing).
 *
 * A snapshot that stays is then brought up to date, so that it only ever covers
 * the time since the last look. What happened before that has been judged, and
 * judging it again after git or you changed the file could give a wrong answer.
 *
 * Runs after a Bash command and at Stop. Also before a Bash command or an Edit,
 * so that what a command in the background just wrote is not in their "before".
 */
function compareCalls(data, now) {
  const dir = baselineDir();
  let names = [];
  try {
    names = fs.readdirSync(callsDir(dir)).filter((n) => n.startsWith(callPrefix(data)) && n.endsWith('.json'));
  } catch {
    return; // nothing recorded
  }
  const own = data.tool_use_id ? path.basename(callFile(dir, data)) : null;
  // The oldest first: the first baseline stays, and must be the earliest text.
  const calls = names
    .map((name) => ({ name, file: path.join(callsDir(dir), name), call: readJson(path.join(callsDir(dir), name)) }))
    .filter(({ call }) => call && Array.isArray(call.roots)) // without: its PreToolUse is still at work
    .sort((a, b) => a.call.startedAt - b.call.startedAt);
  const running = calls.find(({ name }) => name === own);

  for (const { name, file, call } of calls) {
    const isOwn = name === own;
    const background = call.background || (isOwn && isBackground(data));
    // Nothing says when one in the background ended. Its last comparison comes
    // whenever Claude does something again, so it goes by the time of each file.
    // One in the foreground is over at Stop at the latest, interrupted or not.
    const until = isOwn || !(background || call.subagent) ? Infinity : call.startedAt + RECHECK_MS;
    const expired = now.at > until;
    const over = expired || (isOwn ? !background : data.hook_event_name === 'Stop' && !background && !call.subagent);
    let complete = true;
    const roots = [];
    for (const was of call.roots) {
      if (!look(was.gitDir || was.root)) continue; // removed, and will not come back: rm -rf clone, git worktree remove
      if (was.kind === 'folder' && now.folder(was.root) === 'big') {
        writePrivate(skippedNotice(dir), { at: Date.now(), root: was.root, reason: 'big' });
        continue; // it has outgrown what can be compared
      }
      // Before a tool call there is little time, and a slow repository has had its chance.
      const skip = data.hook_event_name === 'PreToolUse' && isSlow(dir, was.root);
      const beside = running && !isOwn ? running.call : null; // the command that just ran changed files here too
      const said = {
        squash: call.squash || !!(beside && beside.squash),
        putsBack: [...(was.putsBack || []), ...(beside ? beside.roots.flatMap((r) => (r.root === was.root && r.putsBack) || []) : [])],
      };
      // git clone or git init has turned the folder into a repository meanwhile.
      const isGit = was.kind === 'git' || !!look(path.join(was.root, '.git'));
      /** @type {{ changes: Change[], gitActed: boolean, tooMany?: number, late?: boolean } | null} */
      const found = skip ? null : was.kind === 'git' ? changesInRepo(dir, was, said, now, until) : changesInFolder(dir, was, now, isGit);
      // Late before a tool call: there is more time after it.
      if (!found || (found.late && data.hook_event_name === 'PreToolUse')) {
        if (isGit && !skip && data.hook_event_name === 'PreToolUse') noteIfSlow(dir, was.root);
        complete = false;
        roots.push(was);
        continue;
      }
      if (expired) found.changes = found.changes.filter((c) => c.stat && c.stat.mtimeMs <= until); // a deleted file has no time
      const tooMany = found.tooMany || recordChanges(dir, toReview(dir, found, was.since), data.session_id);
      if (tooMany) writePrivate(skippedNotice(dir), { at: Date.now(), root: was.root, reason: 'many', count: tooMany });
      roots.push(isGit ? captureRepo(now, now.repo(was.root), was) : captureFolder(now, was.root, was));
    }
    if ((over && complete) || !roots.length) unlink(file);
    else if (fs.existsSync(file)) writePrivate(file, { ...call, background, roots }); // gone: another run of the hook just finished it
  }

  // Your steps are only of use to a snapshot.
  if (fs.readdirSync(callsDir(dir)).length === 0) fs.rmSync(knownDir(dir), { recursive: true, force: true });
}

/** Runs something the rest of the hook does not depend on. */
function quietly(work) {
  try {
    work();
  } catch (e) {
    if (process.env.CLAUDE_REVIEW_DEBUG) console.error(e);
  }
}

function handle(data) {
  const event = data.hook_event_name;
  const compare = (limit) => {
    deadline = Date.now() + limit;
    compareCalls(data, observe());
  };
  if (event === 'Stop') {
    prune(baselineDir());
    compare(AFTER_MS);
  } else if (data.tool_name === 'Bash') {
    if (event === 'PreToolUse') beforeBash(data);
    else if (event === 'PostToolUse' || event === 'PostToolUseFailure') compare(AFTER_MS);
  } else if (event === 'PostToolUse') landed(data);
  else if (event !== 'PostToolUseFailure') {
    quietly(() => compare(BEFORE_MS)); // the edit's own baseline matters more
    snapshot(data);
  }
}

function main() {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    quietly(() => handle(JSON.parse(input))); // never block Claude because of the review tool
    process.exit(0);
  });
  process.stdin.on('error', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { snapshot, landed, handle, leavesJobs, fileNameFor, baselineDir, callsDir, knownDir, skippedNotice, MAX_FILES_PER_CALL };
