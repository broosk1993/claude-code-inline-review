'use strict';

// Baselines on disk: one JSON file per file under review, written by the Claude
// Code hook and read here. Format (v0.2 files lack the optional fields):
//   { path, existed, content, createdAt, version?, tool?, sessionId? }

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/**
 * @typedef {{
 *   path: string, existed: boolean, content: string, createdAt: number,
 *   version?: number, tool?: string, sessionId?: string, executable?: boolean,
 *   jsonPath: string, key: string, landedAt?: number
 * }} Entry
 */

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

function baselineDir() {
  return process.env.CLAUDE_REVIEW_DIR || path.join(os.homedir(), '.claude', 'review', 'baselines');
}

/** Must match the hook: base64url of the path, or a hash when that would be too long a filename. */
function fileNameFor(absPath) {
  const b64 = Buffer.from(absPath).toString('base64url');
  return (b64.length <= 200 ? b64 : 'h-' + crypto.createHash('sha256').update(absPath).digest('hex')) + '.json';
}

const realCache = new Map();

/** Resolves symlinks so a file reached through two paths is one review. */
function realPath(p) {
  const cached = realCache.get(p);
  if (cached) return cached;
  let real = p;
  try {
    real = fs.realpathSync.native(p);
  } catch {
    try {
      real = path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      /* neither exists */
    }
  }
  if (realCache.size > 5000) realCache.clear();
  realCache.set(p, real);
  return real;
}

/** Identity of a file path. */
function keyOf(p) {
  const k = path.normalize(realPath(p));
  return CASE_INSENSITIVE ? k.toLowerCase() : k;
}

function forgetPath(p) {
  realCache.delete(p);
}

/**
 * Reads every baseline. If two baselines resolve to the same file (a v0.2
 * baseline under a symlinked path beside a newer one), the older wins: it is
 * the true "before".
 * @returns {Map<string, Entry>}
 */
function loadEntries(dir = baselineDir()) {
  /** @type {Map<string, Entry>} */
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const name of names) {
    const jsonPath = path.join(dir, name);
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch {
      continue; // half-written by another process; the next refresh sees it whole
    }
    if (!raw || typeof raw.path !== 'string' || typeof raw.content !== 'string') continue;
    const entry = {
      ...raw,
      existed: raw.existed !== false,
      createdAt: Number(raw.createdAt) || 0,
      content: raw.content.replace(/^\uFEFF/, ''),
      jsonPath,
      key: keyOf(raw.path),
      landedAt: landedAt(jsonPath),
    };
    const prev = out.get(entry.key);
    if (!prev || entry.createdAt < prev.createdAt) out.set(entry.key, entry);
  }
  return out;
}

/** When the hook last saw Claude's write to this file land (0 if it has not). */
function landedAt(jsonPath) {
  try {
    return fs.statSync(jsonPath.replace(/\.json$/, '.landed')).mtimeMs;
  } catch {
    return 0;
  }
}

/** The persisted fields of an entry. */
function serialize(entry) {
  const { jsonPath, key, landedAt: _landed, ...rest } = entry;
  return rest;
}

/** Writes an entry atomically (temp file + rename), creating the directory if needed. */
function writeEntry(entry) {
  fs.mkdirSync(path.dirname(entry.jsonPath), { recursive: true });
  const tmp = `${entry.jsonPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(serialize(entry)), { mode: 0o600 });
  fs.renameSync(tmp, entry.jsonPath);
}

function removeEntry(entry) {
  for (const p of [entry.jsonPath, entry.jsonPath.replace(/\.json$/, '.landed')]) {
    try {
      fs.unlinkSync(p);
    } catch {
      /* already gone */
    }
  }
}

// ---------- Bash commands in progress ----------
//
// The hook compares files before and after a Bash command. What you do to a
// file in between must not be taken for Claude's work, so it is noted here.

const MAX_STEPS = 20;

/** Whether the hook is holding a snapshot, so that steps are worth noting. */
function commandsRunning(dir = baselineDir()) {
  try {
    return fs.readdirSync(path.join(dir, '.calls')).length > 0;
  } catch {
    return false;
  }
}

/** Must match the hook: identifies a file's text, whatever its line endings. */
function textKey(text) {
  return text === null ? 'none' : crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

/**
 * Notes that you saved a file (`from` is what was on disk before), or that
 * you reviewed, renamed or deleted it (no `from`: it does not matter what was
 * there). null is a file that does not exist.
 *
 * Saves that follow each other become one step, which lists the keys of all
 * the texts it replaced: auto-save can save every second. A new step starts
 * only when something else changed the file in between.
 * @param {string} fsPath
 * @param {{ from?: string | null, to: string | null }} step
 */
function noteYourStep(fsPath, { from, to }, dir = baselineDir()) {
  if (!commandsRunning(dir)) return;
  const real = realPath(fsPath);
  const file = path.join(dir, '.known', fileNameFor(real));
  let known = { path: real, steps: [], lostAt: 0 };
  try {
    known = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* the first one */
  }
  const at = Date.now();
  const last = known.steps[known.steps.length - 1];
  if (from === undefined) known.steps.push({ at, from: 'any', to });
  else if (last && textKey(last.to) === textKey(from)) {
    if (last.from !== 'any' && !last.from.includes(textKey(from))) last.from.push(textKey(from));
    last.at = at;
    last.to = to;
  } else known.steps.push({ at, from: [textKey(from)], to });
  if (known.steps.length > MAX_STEPS) {
    // A snapshot older than a lost step leaves the file out: it could take your work for Claude's.
    known.lostAt = known.steps[known.steps.length - MAX_STEPS - 1].at;
    known.steps = known.steps.slice(-MAX_STEPS);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(known), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Takes the hook's note that it could not track a command, if there is one:
 * { at, root, reason: "many" | "slow" | "big", count? }.
 * @param {(root: string) => boolean} isMine whether this window shows that folder; if not, the note is left for the one that does
 */
function takeSkippedNotice(isMine = () => true, dir = baselineDir()) {
  const file = path.join(dir, '.bash-skipped');
  try {
    const notice = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isMine(notice.root)) return null;
    fs.unlinkSync(file);
    return notice;
  } catch {
    return null;
  }
}

/** A detached copy, for undo. */
function snapshot(entry) {
  return entry ? { ...entry } : null;
}

module.exports = {
  baselineDir,
  fileNameFor,
  realPath,
  keyOf,
  forgetPath,
  loadEntries,
  writeEntry,
  removeEntry,
  commandsRunning,
  noteYourStep,
  takeSkippedNotice,
  snapshot,
  serialize,
  landedAt,
};
