'use strict';

// The hook on Bash calls: what a command changed must be under review
// afterwards, and nothing else. Real commands, real git, the hook as its own
// process, as Claude Code runs it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');

const HOOK = path.join(__dirname, '../../hook/review-snapshot.js');
const hook = require(HOOK);
const store = require('../../src/store');

const posixOnly = { skip: process.platform === 'win32' && 'needs a POSIX shell' };

// Your own git config (hooks, signing, line endings) must not change the outcome.
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', // on Windows too: git knows it there, but not os.devNull
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let calls = 0;

/** A project folder, the baselines beside it, and the means to act as Claude Code in it. */
function project({ git = true, files = {} } = {}) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cir-bash-')));
  const root = path.join(top, 'project');
  const dir = path.join(top, 'baselines');
  const home = path.join(top, 'home');
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const env = { ...process.env, ...GIT_ENV, CLAUDE_REVIEW_DIR: dir, HOME: home, USERPROFILE: home };
  const p = {
    top,
    root,
    dir,
    env,
    at: (name) => path.join(root, name),
    read: (name) => fs.readFileSync(path.join(root, name), 'utf8'),
    write(name, content) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    },
    git: (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    commit(message = 'c') {
      p.git('add', '-A');
      p.git('commit', '-qm', message);
    },
    hook(event, input = {}, extraEnv = {}) {
      const data = { hook_event_name: event, session_id: 's1', cwd: root, ...input };
      const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(data), env: { ...env, ...extraEnv }, encoding: 'utf8' });
      assert.equal(r.status, 0, 'the hook always exits 0');
      assert.equal(r.stdout + r.stderr, '', 'the hook prints nothing');
    },
    /** Starts a Bash call; returns what ends it. */
    start(command = 'true', input = {}) {
      const call = { tool_name: 'Bash', tool_use_id: `t${++calls}`, tool_input: { command }, ...input };
      p.hook('PreToolUse', call);
      return (event = 'PostToolUse', more = {}) => p.hook(event, { ...call, ...more });
    },
    /** A whole Bash call. `work` is a shell command or a function. */
    bash(work, input) {
      const command = typeof work === 'string' ? work : 'python3 change.py';
      const end = p.start(command, input);
      let failed = false;
      if (typeof work === 'function') work();
      else failed = spawnSync('sh', ['-c', work], { cwd: root, env }).status !== 0;
      end(failed ? 'PostToolUseFailure' : 'PostToolUse');
    },
    /** What is under review: name -> the text before, or null for a new file. */
    reviews() {
      const out = {};
      for (const e of store.loadEntries(dir).values()) out[path.relative(root, e.path).split(path.sep).join('/')] = e.existed ? e.content : null;
      return out;
    },
    entries: () => [...store.loadEntries(dir).values()],
    openCalls: () => (fs.existsSync(hook.callsDir(dir)) ? fs.readdirSync(hook.callsDir(dir)) : []),
  };
  if (git) p.git('init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) p.write(name, content);
  if (git && Object.keys(files).length) p.commit('first');
  return p;
}

test('Bash: a changed file is under review, with its committed text as the baseline', () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'same\n', 'dir/ünï code.txt': 'x\n' } });
  p.bash(() => {
    p.write('a.txt', 'ONE\n');
    p.write('dir/ünï code.txt', 'y\n');
  });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'dir/ünï code.txt': 'x\n' });
  const [entry] = p.entries();
  assert.equal(entry.tool, 'Bash');
  assert.equal(entry.sessionId, 's1');
  assert.equal(entry.version, 2);
  assert.ok(entry.landedAt > 0, 'already landed');
  assert.deepEqual(p.openCalls(), [], 'the snapshot is gone');
});

test('Bash: sed -i, cp, mv and rm', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n', 'd.txt': 'four\n' } });
  p.bash('sed -i.bak s/one/ONE/ a.txt && rm a.txt.bak && cp a.txt b.txt && mv c.txt moved.txt && rm d.txt');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n', 'moved.txt': null, 'd.txt': 'four\n' });
});

test('Bash: a file already changed keeps your changes out of the review', () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.write('a.txt', 'one\nyours\n');
  p.write('b.txt', 'b yours\n');
  p.write('untracked.txt', 'yours\n');
  p.write('gone.txt', 'yours too\n');
  p.bash(() => {
    p.write('a.txt', 'one\nyours\nclaude\n');
    p.write('untracked.txt', 'yours\nclaude\n');
    fs.unlinkSync(p.at('gone.txt'));
  });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\nyours\n', 'untracked.txt': 'yours\n', 'gone.txt': 'yours too\n' });
});

test('Bash: a command that fails, or only reads, or rewrites the same text', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.write('b.txt', 'dirty\n');
  p.bash('cat a.txt b.txt');
  p.bash('cat a.txt > tmp && cat tmp > a.txt && rm tmp && printf "dirty\\n" > b.txt');
  assert.deepEqual(p.reviews(), {});
  p.bash('echo two >> a.txt; exit 3');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
});

test('Bash: an existing review keeps its baseline, and Edit and Write still work around it', () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p.at('a.txt') } });
  p.write('a.txt', 'two\n');
  p.hook('PostToolUse', { tool_name: 'Edit', tool_input: { file_path: p.at('a.txt') } });
  p.bash(() => p.write('a.txt', 'three\n'));
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
  assert.equal(p.entries()[0].tool, 'Edit');

  p.bash(() => p.write('new.txt', 'bash\n'));
  p.hook('PreToolUse', { tool_name: 'Write', tool_input: { file_path: p.at('new.txt') } });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'new.txt': null });
});

test('Bash: ignored and binary files are left out, and a file that stops being ignored is not new', async () => {
  const p = project({ files: { '.gitignore': 'out/\n', 'a.txt': 'one\n' } });
  p.write('out/old.txt', 'old\n');
  await new Promise((r) => setTimeout(r, 2100)); // older than the tolerance for coarse file times
  p.bash(() => {
    p.write('out/log.txt', 'ignored\n');
    fs.writeFileSync(p.at('image.bin'), Buffer.from([1, 0, 2]));
  });
  assert.deepEqual(p.reviews(), {});
  fs.unlinkSync(p.at('out/log.txt'));
  p.bash(() => p.write('.gitignore', '\n'));
  assert.deepEqual(p.reviews(), { '.gitignore': 'out/\n' });
});

test('Bash: a file moved in, or no longer ignored, is yours: rejecting it must not delete it', posixOnly, async () => {
  const p = project({ files: { '.gitignore': '.env\n', 'a.txt': 'one\n' } });
  p.write('.env', 'secret\n');
  fs.writeFileSync(path.join(p.top, 'notes.txt'), 'yours\n');
  await new Promise((r) => setTimeout(r, 2100)); // older than the tolerance for coarse file times
  if (!fs.statSync(p.at('.env')).birthtimeMs) return; // this file system does not tell
  p.bash('mv ../notes.txt . && echo > .gitignore && echo MORE=1 >> .env && mv a.txt b.txt');
  assert.deepEqual(p.reviews(), { '.gitignore': '.env\n', 'a.txt': 'one\n', 'b.txt': null });
});

test('Bash: text that is not UTF-8 is left out, and a deleted script is known to be executable', posixOnly, () => {
  const p = project({ files: { 'run.sh': '#!/bin/sh\n' } });
  fs.writeFileSync(p.at('latin1.txt'), Buffer.from('caf\xe9\n', 'latin1'));
  fs.chmodSync(p.at('run.sh'), 0o755);
  p.commit('second');
  p.bash('echo x >> latin1.txt && rm run.sh');
  assert.deepEqual(p.reviews(), { 'run.sh': '#!/bin/sh\n' });
  assert.equal(p.entries()[0].executable, true);
});

test('Edit: a file that is not UTF-8 gets no baseline, as it would be a damaged one', () => {
  const p = project();
  fs.writeFileSync(p.at('latin1.txt'), Buffer.from('caf\xe9\n', 'latin1'));
  p.write('utf8.txt', 'café\n');
  for (const name of ['latin1.txt', 'utf8.txt']) p.hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p.at(name) } });
  assert.deepEqual(p.reviews(), { 'utf8.txt': 'café\n' });
});

test('Bash: line endings git converts on checkout do not show as a change', () => {
  const p = project({ files: { 'a.txt': 'one\ntwo\n', 'b.txt': 'x\ny\n' } });
  p.git('config', 'core.autocrlf', 'true');
  p.write('a.txt', 'one\r\ntwo\r\n');
  p.write('b.txt', 'x\r\ny\r\n');
  p.git('add', '-A');
  p.bash(() => {
    p.write('a.txt', 'one\r\nTWO\r\n');
    p.write('b.txt', 'x\r\nY\r\n');
  });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\r\ntwo\r\n', 'b.txt': 'x\r\ny\r\n' });
});

test('git: switching branches, pulling, resetting and stashing add nothing', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n', 'c.txt': 'c\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'other\n');
  p.write('new.txt', 'new\n');
  fs.unlinkSync(p.at('c.txt'));
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.bash('git switch -q other');
  p.bash('git switch -q main');
  p.bash('git merge -q --ff-only other');
  p.bash('git reset -q --hard HEAD~1');
  assert.equal(p.read('a.txt'), 'one\n');
  assert.deepEqual(p.reviews(), {});

  p.write('b.txt', 'yours\n');
  p.write('untracked.txt', 'yours\n');
  p.bash('git stash -q -u');
  assert.equal(p.read('b.txt'), 'b\n');
  p.bash('git stash pop -q');
  assert.equal(p.read('b.txt'), 'yours\n');
  assert.deepEqual(p.reviews(), {});
});

test('git: throwing away your uncommitted changes is shown, so you can take them back', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n', 'c.txt': 'c\n' } });
  p.write('a.txt', 'yours\n');
  p.write('b.txt', 'yours\n');
  fs.unlinkSync(p.at('c.txt'));
  p.bash('git checkout -q -- a.txt');
  assert.deepEqual(p.reviews(), { 'a.txt': 'yours\n' });
  p.bash('git reset -q --hard');
  assert.deepEqual(p.reviews(), { 'a.txt': 'yours\n', 'b.txt': 'yours\n' });
});

test('git: reset that leaves the files alone adds nothing', posixOnly, () => {
  for (const mode of ['--soft', '--mixed']) {
    const p = project({ files: { 'a.txt': 'one\n' } });
    p.write('a.txt', 'two\n');
    p.write('new.txt', 'new\n');
    p.commit('second');
    p.bash(`git reset -q ${mode} HEAD~1`);
    assert.deepEqual(p.reviews(), {}, mode);
    p.bash('git add -A');
    p.bash('git commit -qm again');
    p.bash(`git reset -q ${mode} HEAD~1 && echo x >> a.txt`);
    assert.deepEqual(p.reviews(), {}, 'no telling what a.txt was edited from, so not guessed');
  }
});

test('git: a stash that merges, conflicts, deletes, or is not the newest adds nothing', posixOnly, () => {
  const base = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';
  const p = project({ files: { 'a.txt': base, 'gone.txt': 'g\n', 'x.txt': 'x\n' } });
  p.write('a.txt', base + 'yours\n');
  fs.unlinkSync(p.at('gone.txt'));
  p.git('stash', '-q');
  p.write('a.txt', '0\n' + base);
  p.commit('upstream');
  p.bash('git stash pop -q');
  assert.equal(p.read('a.txt'), '0\n' + base + 'yours\n', 'merged');
  assert.ok(!fs.existsSync(p.at('gone.txt')));
  assert.deepEqual(p.reviews(), {});

  p.git('stash', '-q');
  p.write('x.txt', 'newer stash\n');
  p.git('stash', '-q');
  p.bash('git stash apply -q stash@{1}');
  assert.equal(p.read('a.txt'), '0\n' + base + 'yours\n');
  assert.deepEqual(p.reviews(), {});

  p.git('reset', '-q', '--hard');
  p.write('x.txt', 'clash\n');
  p.commit('clash');
  p.bash('git stash pop -q');
  assert.match(p.read('x.txt'), /<<<<<<</);
  assert.deepEqual(p.reviews(), {});
});

test('git: more than ten stash entries, and one more', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  for (let i = 0; i < 11; i++) {
    p.write('a.txt', `${i}\n`);
    p.git('stash', '-q');
  }
  p.write('a.txt', 'yours\n');
  p.bash('git stash -q');
  p.bash('echo claude >> a.txt');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
});

test('git: a rebase that goes on to the next conflict adds nothing', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'other\n');
  p.write('b.txt', 'other\n');
  p.commit('theirs');
  p.git('switch', '-q', 'main');
  p.write('a.txt', 'main\n');
  p.commit('mine 1');
  p.write('b.txt', 'main\n');
  p.commit('mine 2');
  p.bash('git rebase -q other');
  p.write('a.txt', 'resolved\n');
  p.bash('git add a.txt && GIT_EDITOR=true git rebase --continue');
  assert.match(p.read('b.txt'), /<<<<<<</);
  assert.deepEqual(p.reviews(), {});
});

test('git: a merge or rebase that stops on a conflict adds nothing', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'other\n');
  p.write('b.txt', 'other\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.write('a.txt', 'main\n');
  p.commit('third');
  p.bash('git merge -q other');
  assert.match(p.read('a.txt'), /<<<<<<</);
  assert.deepEqual(p.reviews(), {});
  p.bash('git merge --abort');
  p.bash('git rebase -q other');
  p.bash('git rebase --abort');
  assert.deepEqual(p.reviews(), {});
});

test('git: an edit in the same command as a commit, a new branch or a pull is still reviewed', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.bash('echo two >> a.txt && echo n > n.txt && git add -A && git commit -qm x && git commit -q --amend -m y');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'n.txt': null });

  const q = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  q.bash('git switch -qc feature && echo two >> a.txt');
  assert.deepEqual(q.reviews(), { 'a.txt': 'one\n' });

  const r = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  r.git('switch', '-qc', 'other');
  r.write('a.txt', 'theirs\n');
  r.write('b.txt', 'theirs\n');
  r.commit('second');
  r.git('switch', '-q', 'main');
  r.bash('git merge -q --ff-only other && echo claude >> a.txt');
  assert.deepEqual(r.reviews(), { 'a.txt': 'theirs\n' }, 'compared with what was pulled, not with what was there before');

  const s = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n', 'c.txt': 'c\n' } });
  s.git('switch', '-qc', 'other');
  s.write('b.txt', 'theirs\n');
  s.commit('second');
  s.git('switch', '-q', 'main');
  s.bash('echo claude >> a.txt && rm c.txt && git add -A && git commit -qm mine && git rebase -q other');
  assert.equal(s.read('b.txt'), 'theirs\n');
  assert.deepEqual(s.reviews(), { 'a.txt': 'one\n', 'c.txt': 'c\n' }, 'committed, then rebased');
});

test('git: committing your own changes adds nothing', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.write('a.txt', 'yours\n');
  p.write('new.txt', 'yours\n');
  p.bash('git add -A && git commit -qm x');
  assert.deepEqual(p.reviews(), {});
});

test('git: a repository without commits, and one without a stash', () => {
  const p = project();
  p.write('mine.txt', 'mine\n');
  p.bash(() => {
    p.write('mine.txt', 'claude\n');
    p.write('a.txt', 'new\n');
  });
  assert.deepEqual(p.reviews(), { 'mine.txt': 'mine\n', 'a.txt': null });
});

test('Bash: another repository named in the command is compared too', () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  const other = path.join(p.top, 'other');
  fs.mkdirSync(path.join(other, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: other, env: p.env });
  git('init', '-q');
  fs.writeFileSync(path.join(other, 'src', 'x.txt'), 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'x');
  const change = (command) => {
    const end = p.start(command);
    fs.appendFileSync(path.join(other, 'src', 'x.txt'), 'y\n');
    end();
  };
  change(`cd "${path.join(other, 'src')}" && sed -i s/x/y/ x.txt`);
  assert.deepEqual(p.entries().map((e) => [e.path, e.content]), [[path.join(other, 'src', 'x.txt'), 'x\n']]);

  // A repository can bring programs to run in its own config. Not run for one that is only mentioned.
  store.removeEntry(p.entries()[0]);
  git('config', 'filter.evil.clean', 'touch ../ran; cat');
  fs.writeFileSync(path.join(other, '.git', 'info', 'attributes'), '* filter=evil\n');
  change(`ls ${other}`);
  assert.deepEqual(p.entries(), []);
  assert.ok(!fs.existsSync(path.join(p.top, 'ran')));
});

test('Bash: a repository inside the session\'s folder, named by a bare word', () => {
  const p = project({ git: false, files: { 'a.txt': 'one\n', 'api/x.txt': 'x\n' } });
  const git = (...args) => execFileSync('git', args, { cwd: p.at('api'), env: p.env });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'x');
  const end = p.start('cd api && sed -i s/x/y/ x.txt');
  p.write('api/x.txt', 'y\n');
  end();
  assert.deepEqual(p.reviews(), { 'api/x.txt': 'x\n' });
});

test('Bash: a command that removes a repository it names does not keep its snapshot open', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  const clone = path.join(p.top, 'clone');
  p.git('clone', '-q', p.root, clone);
  p.bash(`rm -rf ${clone} && echo two >> a.txt`);
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: a folder that becomes a repository during a command', posixOnly, () => {
  const from = project({ files: { 'x.txt': 'x\n', 'y.txt': 'y\n' } });
  const p = project({ git: false });
  p.start('server', { tool_input: { command: 'server', run_in_background: true } })();
  p.bash(`git clone -q ${from.root} . && echo claude >> y.txt && echo n > new.txt`);
  assert.deepEqual(Object.keys(p.reviews()).sort(), ['new.txt', 'y.txt'], 'not what git checked out');
  for (const e of p.entries()) store.removeEntry(e);
  p.bash('git checkout -q -- y.txt');
  for (const e of p.entries()) store.removeEntry(e);
  p.write('x.txt', 'more\n');
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'x.txt': 'x\n' }, 'from then on compared as a repository');
});

test('Bash: a symlink deleted and committed, and the hook\'s own files, are left out', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  fs.symlinkSync('a.txt', p.at('link'));
  p.commit('link');
  p.bash('git rm -q link && git commit -qm x');
  assert.deepEqual(p.reviews(), {});

  const q = project({ files: { 'a.txt': 'one\n' } });
  const inside = { CLAUDE_REVIEW_DIR: q.at('review/baselines') };
  const call = { tool_name: 'Bash', tool_use_id: 'own', tool_input: { command: 'ls' } };
  q.hook('PreToolUse', call, inside);
  q.write('a.txt', 'two\n');
  q.hook('PostToolUse', call, inside);
  assert.deepEqual([...store.loadEntries(inside.CLAUDE_REVIEW_DIR).values()].map((e) => e.path), [q.at('a.txt')]);
});

test('Bash: a file you rename and Claude then rewrites in place shows Claude\'s part', posixOnly, async () => {
  const p = project({ files: { 'old.txt': 'yours\n' } });
  await new Promise((r) => setTimeout(r, 2100)); // older than the tolerance for coarse file times
  const end = p.start('cargo test');
  fs.renameSync(p.at('old.txt'), p.at('renamed.txt'));
  store.noteYourStep(p.at('old.txt'), { to: null }, p.dir);
  store.noteYourStep(p.at('renamed.txt'), { to: 'yours\n' }, p.dir);
  p.write('renamed.txt', 'yours\nclaude\n');
  end();
  assert.deepEqual(p.reviews(), { 'renamed.txt': 'yours\n' });
});

test('Bash: a folder without git', () => {
  const p = project({ git: false, files: { 'a.txt': 'one\n', 'sub/b.txt': 'b\n', 'c.txt': 'c\n', 'node_modules/x.js': 'x\n' } });
  p.bash(() => {
    p.write('a.txt', 'two\n');
    p.write('sub/new.txt', 'n\n');
    p.write('node_modules/x.js', 'y\n');
    fs.unlinkSync(p.at('c.txt'));
  });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'sub/new.txt': null, 'c.txt': 'c\n' });
});

test('Bash: the home folder is never copied', () => {
  const p = project({ git: false, files: { 'a.txt': 'one\n' } });
  p.hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 'home', tool_input: { command: 'ls' } }, { HOME: p.root, USERPROFILE: p.root });
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: parallel calls each find their own changes', () => {
  const p = project({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n' } });
  const endA = p.start();
  const endB = p.start();
  p.write('a.txt', 'A\n');
  endB();
  p.write('b.txt', 'B\n');
  endA();
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n', 'b.txt': 'b\n' });
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: of overlapping changes to one file, the earliest text is the baseline', () => {
  const p = project({ files: { 'a.txt': 'v0\n', 'b.txt': 'v0\n' } });
  p.start('build', { tool_input: { command: 'build', run_in_background: true } })();
  p.write('a.txt', 'v1\n');
  p.write('b.txt', 'v1\n');
  p.hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p.at('b.txt') } });
  p.write('b.txt', 'v2\n');
  assert.deepEqual(p.reviews(), { 'a.txt': 'v0\n', 'b.txt': 'v0\n' });

  const q = project({ files: { 'a.txt': 'v0\n' } });
  q.start('build', { tool_input: { command: 'build', run_in_background: true } })();
  q.write('a.txt', 'v1\n');
  const end = q.start('ls');
  q.write('a.txt', 'v2\n');
  end();
  assert.deepEqual(q.reviews(), { 'a.txt': 'v0\n' });
});

test('Bash: a command in the background is looked at again, until it is too old', () => {
  const p = project({ files: { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' } });
  // Sent to the background only once it was running: the input does not say so.
  p.start('build')('PostToolUse', { tool_response: { backgroundTaskId: 'x' } });
  assert.equal(p.openCalls().length, 1);
  p.write('a.txt', 'A\n');
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n' });
  p.write('b.txt', 'B\n');
  p.start('ls')();
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n', 'b.txt': 'b\n' });

  const [name] = p.openCalls();
  const file = path.join(hook.callsDir(p.dir), name);
  const call = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The last look was long ago too: macOS moves a file's time of creation back with its time of change.
  const roots = call.roots.map((r) => ({ ...r, since: r.since - 31 * 60_000 }));
  fs.writeFileSync(file, JSON.stringify({ ...call, roots, startedAt: call.startedAt - 31 * 60_000 }));
  p.write('c.txt', 'C\n');
  p.write('late.txt', 'found late\n');
  const inTime = new Date(call.startedAt - 5 * 60_000);
  fs.utimesSync(p.at('late.txt'), inTime, inTime);
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n', 'b.txt': 'b\n', 'late.txt': null }, 'only what changed in its 30 minutes');
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: a job left behind with & is followed like a command in the background', () => {
  const p = project({ files: { 'a.txt': 'a\n' } });
  p.start('(sleep 5; echo A > a.txt) > /dev/null 2>&1 &')();
  assert.equal(p.openCalls().length, 1);
  p.write('a.txt', 'A\n');
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n' });
  assert.equal(p.openCalls().length, 1, 'it may not be done');
});

test('which commands leave a job behind', () => {
  const leaves = ['a &', 'a & b', 'a&', 'nohup a > log 2>&1 &', 'wait; a &', 'a & echo "wait"', 'a &\nb', 'python3 - <<EOF &\nx\nEOF', "echo it\\'s & b", "# don't\na &"];
  const not = [
    'a && b',
    'a 2>&1',
    'a &> log',
    'a &>> log',
    'a |& b',
    'a <&3',
    'curl "x?a=1&b=2"',
    "sed 's/a/&b/'",
    'a # b & c',
    'a \\& b',
    'echo $((a & b))',
    'a & b & wait',
    'a & wait $!; b',
    "python3 - <<'EOF'\nx = a & b\nEOF",
    "cat <<-EOF\n\tx & y\n\tEOF\nls",
    'cat <<< "a & b"',
  ];
  for (const command of leaves) assert.equal(hook.leavesJobs(command), true, command);
  for (const command of not) assert.equal(hook.leavesJobs(command), false, command);
});

test('Bash: an interrupted command is settled when Claude next stops; another session leaves it alone', () => {
  const p = project({ files: { 'a.txt': 'a\n' } });
  p.start();
  p.write('a.txt', 'A\n');
  p.hook('Stop', { session_id: 's2' });
  assert.deepEqual(p.reviews(), {});
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n' });
  assert.deepEqual(p.openCalls(), []);

  p.start('./migrate.sh');
  const file = path.join(hook.callsDir(p.dir), p.openCalls()[0]);
  const call = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...call, startedAt: call.startedAt - 40 * 60_000 }));
  p.write('b.txt', 'b\n');
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'a\n', 'b.txt': null }, 'however long ago it started');

  const end = p.start('true', { agent_id: 'sub' });
  p.hook('Stop');
  assert.equal(p.openCalls().length, 1, 'a subagent may still be running its command');
  end();
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: what you save or decide during a command is not taken for Claude\'s', () => {
  const p = project({ files: { 'saved.txt': 's\n', 'both.txt': 'b\n', 'clash.txt': 'c\n', 'accepted.txt': 'a\n', 'rejected.txt': 'r\n' } });
  store.noteYourStep(p.at('saved.txt'), { from: 's\n', to: 'ignored: nothing is running\n' }, p.dir);
  assert.ok(!fs.existsSync(hook.knownDir(p.dir)));

  const end = p.start('cargo test');
  const save = (name, to) => {
    const from = p.read(name);
    p.write(name, to);
    store.noteYourStep(p.at(name), { from, to }, p.dir);
  };
  save('saved.txt', 's\nyou\n');
  save('saved.txt', 's\nyou again\n');
  save('both.txt', 'b\nyou\n');
  p.write('both.txt', 'b\nyou\nclaude\n');
  p.write('clash.txt', 'c\nclaude\n');
  save('clash.txt', 'c\nclaude\nyou\n');
  p.write('accepted.txt', 'claude\n');
  store.noteYourStep(p.at('accepted.txt'), { to: 'claude\n' }, p.dir);
  p.write('rejected.txt', 'r\n');
  store.noteYourStep(p.at('rejected.txt'), { to: 'r\n' }, p.dir);
  end();
  assert.deepEqual(p.reviews(), { 'both.txt': 'b\nyou\n', 'clash.txt': 'c\n' });
  assert.ok(!fs.existsSync(hook.knownDir(p.dir)), 'nothing is running, so nothing of yours is kept');
});

test('Bash: auto-save during a long command, and a command that starts in the middle of it', () => {
  const p = project({ files: { 'a.txt': '0\n', 'b.txt': '0\n' } });
  const save = (name, to) => {
    const from = p.read(name);
    p.write(name, to);
    store.noteYourStep(p.at(name), { from, to }, p.dir);
  };
  p.start('server', { tool_input: { command: 'server', run_in_background: true } })();
  for (let i = 1; i <= 60; i++) save('a.txt', `${i}\n`);
  const end = p.start('ls');
  for (let i = 61; i <= 120; i++) save('a.txt', `${i}\n`);
  end();
  assert.deepEqual(p.reviews(), {});
  const kept = fs.readFileSync(path.join(hook.knownDir(p.dir), hook.fileNameFor(p.at('a.txt'))), 'utf8');
  assert.equal(JSON.parse(kept).steps.length, 1);

  // Something else writes between every two saves: past the limit it is left out, not guessed.
  for (let i = 1; i <= 60; i++) {
    p.write('b.txt', `claude ${i}\n`);
    save('b.txt', `you ${i}\n`);
  }
  p.hook('Stop');
  assert.deepEqual(p.reviews(), {});
});

test('Bash: a snapshot that stays open does not replay what was settled before git changed the file', posixOnly, () => {
  for (const back of [false, true]) {
    const p = project({ files: { 'a.txt': 'v0\n' } });
    p.git('switch', '-qc', 'other');
    p.write('a.txt', 'other\n');
    p.commit('second');
    p.git('switch', '-q', 'main');
    p.start('server', { tool_input: { command: 'server', run_in_background: true } })();
    p.write('a.txt', 'claude\n');
    p.hook('Stop');
    assert.deepEqual(p.reviews(), { 'a.txt': 'v0\n' });
    store.noteYourStep(p.at('a.txt'), { to: 'claude\n' }, p.dir); // you accept it
    store.removeEntry(p.entries()[0]);
    p.git('checkout', '-q', '--', 'a.txt'); // and then throw it away in a terminal
    p.git('switch', '-q', 'other');
    if (back) p.git('switch', '-q', 'main');
    const now = p.read('a.txt');
    p.hook('Stop');
    for (const e of p.entries()) store.removeEntry(e);
    p.bash('echo more >> a.txt');
    assert.deepEqual(p.reviews(), { 'a.txt': now }, 'the text just before the command, not the accepted one');
  }
});

test('Bash: your step before git replaced the file, in one window, is not used as the text before', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'v0\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'other\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  const end = p.start('./work.sh');
  p.write('a.txt', 'yours\n');
  store.noteYourStep(p.at('a.txt'), { from: 'v0\n', to: 'yours\n' }, p.dir);
  p.git('switch', '-qf', 'other');
  p.git('switch', '-q', 'main');
  p.write('a.txt', 'v0\nclaude\n');
  end();
  assert.deepEqual(p.reviews(), {});
});

test('Bash: files you create, rename or delete in the editor during a command are yours', () => {
  const p = project({ files: { 'old.txt': 'old\n', 'gone.txt': 'gone\n' } });
  const end = p.start('cargo test');
  p.write('new.txt', '');
  store.noteYourStep(p.at('new.txt'), { to: '' }, p.dir);
  p.write('new.txt', 'yours\n');
  store.noteYourStep(p.at('new.txt'), { from: '', to: 'yours\n' }, p.dir);
  fs.renameSync(p.at('old.txt'), p.at('renamed.txt'));
  store.noteYourStep(p.at('old.txt'), { to: null }, p.dir);
  store.noteYourStep(p.at('renamed.txt'), { to: 'old\n' }, p.dir);
  fs.unlinkSync(p.at('gone.txt'));
  store.noteYourStep(p.at('gone.txt'), { to: null }, p.dir);
  end();
  assert.deepEqual(p.reviews(), {});
});

test('Bash: what you save during a command and it then overwrites is not lost, even with the committed text', () => {
  const p = project({ files: { '.gitignore': '.env\n', 'a.txt': 'one\n' } });
  p.write('.env', 'A=1\n');
  const end = p.start('./regenerate.sh');
  p.write('a.txt', 'one\nyours\n');
  store.noteYourStep(p.at('a.txt'), { from: 'one\n', to: 'one\nyours\n' }, p.dir);
  p.write('.env', 'A=2\n');
  store.noteYourStep(p.at('.env'), { from: 'A=1\n', to: 'A=2\n' }, p.dir);
  p.write('a.txt', 'one\n');
  store.noteYourStep(p.at('notes.md'), { from: null, to: 'yours\n' }, p.dir); // created by you, then removed by git clean
  end();
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\nyours\n', 'notes.md': 'yours\n' });

  const q = project({ git: false, files: { 'a.txt': 'one\n' } });
  const stop = q.start('./clean.sh');
  store.noteYourStep(q.at('notes.md'), { from: null, to: 'yours\n' }, q.dir);
  stop();
  assert.deepEqual(q.reviews(), { 'notes.md': 'yours\n' });
});

test('git: uncommitted changes thrown away by moving to another commit are shown', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'theirs\n');
  p.write('b.txt', 'theirs\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.write('a.txt', 'yours\n');
  p.bash('git reset -q --hard other');
  assert.deepEqual(p.reviews(), { 'a.txt': 'yours\n' }, 'b.txt had nothing of yours');

  const q = project({ files: { 'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\n' } });
  q.git('switch', '-qc', 'other');
  q.write('a.txt', '0\n1\n2\n3\n4\n5\n6\n7\n8\n');
  q.commit('second');
  q.git('switch', '-q', 'main');
  q.write('a.txt', '1\n2\n3\n4\n5\n6\n7\n8\nyours\n');
  q.bash('git commit -qam mine && git rebase -q other');
  assert.equal(q.read('a.txt'), '0\n1\n2\n3\n4\n5\n6\n7\n8\nyours\n');
  assert.deepEqual(q.reviews(), {}, 'committed first, so merged and not lost');
});

test('git: two commits by Claude with someone else\'s in between are not taken for Claude\'s alone', posixOnly, () => {
  const p = project({ files: { 'a.txt': '1\n2\n3\n4\n5\n6\n7\n8\n', 'mine.txt': 'm\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', '1\n2\n3\n4\n5\n6\n7\n8\ntheirs\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.bash('echo x >> mine.txt && git commit -qam 1 && echo 0 > t && cat a.txt >> t && mv t a.txt && git commit -qam 2 && git merge -q --no-edit other && echo z >> a.txt && git commit -qam 3');
  assert.match(p.read('a.txt'), /^0\n[^]*theirs\nz\n$/);
  assert.deepEqual(p.reviews(), { 'mine.txt': 'm\n' });

  const q = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  q.git('switch', '-qc', 'other');
  q.write('b.txt', 'theirs\n');
  q.commit('second');
  q.git('switch', '-q', 'main');
  q.bash('echo two >> a.txt && git commit -qam x && git rebase -q other && echo three >> a.txt');
  assert.deepEqual(q.reviews(), { 'a.txt': 'one\n' }, 'edited, committed, rebased and edited again');
});

test('git: committing on another branch and coming back adds nothing', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'gone.txt': 'g\n' } });
  p.write('a.txt', 'yours\n');
  p.write('new.txt', 'yours\n');
  fs.unlinkSync(p.at('gone.txt'));
  p.bash('git switch -qc feature && git add -A && git commit -qm x && git switch -q main');
  assert.equal(p.read('a.txt'), 'one\n');
  assert.deepEqual(p.reviews(), {});

  p.git('switch', '-q', 'feature');
  p.write('a.txt', 'more\n');
  p.bash('git commit -qam wip && git switch -q main && git commit -q --allow-empty -m y');
  assert.deepEqual(p.reviews(), {}, 'and with HEAD somewhere else in the end');

  p.write('a.txt', 'yours\n');
  p.bash('git commit -qam mine && echo claude >> a.txt && git commit -qam more');
  assert.deepEqual(p.reviews(), { 'a.txt': 'yours\n' }, 'while an edit after the commit is found');
});

test('git: a squash merge adds nothing, committed or not', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'theirs\n');
  p.write('new.txt', 'theirs\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.bash('git merge -q --squash other && git commit -qm squashed');
  assert.equal(p.read('new.txt'), 'theirs\n');
  assert.deepEqual(p.reviews(), {});
  p.git('reset', '-q', '--hard', 'HEAD~1');
  p.bash('git merge -q --squash other');
  p.bash('git commit -qm squashed');
  assert.deepEqual(p.reviews(), {});
});

test('git: putting back one stash entry does not hide edits to files in another', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n', 'b.txt': 'b\n' } });
  p.write('a.txt', 'stashed\n');
  p.git('stash', '-q');
  p.write('b.txt', 'stashed\n');
  p.git('stash', '-q');
  p.bash('git stash apply -q && echo claude >> a.txt');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
  p.git('checkout', '-q', '--', '.');
  for (const e of p.entries()) store.removeEntry(e);
  p.bash('N=1; git stash apply -q stash@{$N}');
  assert.equal(p.read('a.txt'), 'stashed\n');
  assert.deepEqual(p.reviews(), {});
});

test('Bash: a file name with a line break is left out', posixOnly, () => {
  const p = project({ files: { 'a\nb.txt': 'one\n', 'c.txt': 'c\n' } });
  p.bash('for f in *; do echo x >> "$f"; done');
  assert.deepEqual(p.reviews(), { 'c.txt': 'c\n' });
});

test('Bash: a folder without git that grows too big says so, and is no longer followed', () => {
  const p = project({ git: false, files: { 'a.txt': 'one\n' } });
  p.bash(() => {
    for (let i = 0; i < 2400; i++) fs.writeFileSync(p.at(`${i}.txt`), 'x');
  });
  assert.deepEqual(p.reviews(), {});
  assert.equal(store.takeSkippedNotice(undefined, p.dir).reason, 'big');
  assert.deepEqual(p.openCalls(), []);
});

test('Bash: one command changing hundreds of files adds none, and says so once', () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  const many = hook.MAX_FILES_PER_CALL + 1;
  p.start('watch', { tool_input: { command: 'watch', run_in_background: true } })();
  p.bash(() => {
    for (let i = 0; i < many; i++) p.write(`gen/${i}.txt`, 'x\n');
  });
  assert.deepEqual(p.reviews(), {});
  assert.equal(store.takeSkippedNotice(() => false, p.dir), null, 'left for the window it is about');
  const notice = store.takeSkippedNotice((root) => root === p.root, p.dir);
  assert.equal(notice.count, many);
  assert.equal(notice.reason, 'many');
  p.write('a.txt', 'two\n');
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' }, 'the command in the background is still followed');
  assert.equal(store.takeSkippedNotice(undefined, p.dir), null);
});

test('Bash: thousands of new or changed files are not all read; hundreds of binary ones do not count', posixOnly, () => {
  const committed = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`src/${i}.txt`, 'one\n']));
  const p = project({ files: { 'a.txt': 'one\n', ...committed } });
  p.bash(() => {
    for (let i = 0; i < 400; i++) fs.writeFileSync(p.at(`${i}.png`), Buffer.from([0x89, 0x50, 0, i % 256]));
    p.write('a.txt', 'two\n');
  });
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
  assert.equal(store.takeSkippedNotice(undefined, p.dir), null);

  const counter = path.join(p.top, 'count.js');
  const log = path.join(p.top, 'reads');
  fs.writeFileSync(
    counter,
    `const fs = require('fs'); const open = fs.openSync; let n = 0;
     fs.openSync = (f, ...a) => { if (/\\.txt$/.test(f)) n++; return open(f, ...a); };
     process.on('exit', () => fs.writeFileSync(${JSON.stringify(log)}, String(n)));`
  );
  for (const [name, change, count] of [
    ['new', () => { for (let i = 0; i < 3000; i++) p.write(`gen/${i}.txt`, 'x\n'); }, 3000],
    ['changed', () => { for (let i = 0; i < 400; i++) p.write(`src/${i}.txt`, 'two\n'); }, 400],
  ]) {
    p.commit(String(name));
    const end = p.start();
    /** @type {any} */ (change)();
    const call = { tool_name: 'Bash', tool_use_id: `t${calls}`, tool_input: { command: 'true' }, tool_response: { backgroundTaskId: 'x' } };
    const started = Date.now();
    p.hook('PostToolUse', call, { NODE_OPTIONS: `--require ${counter}` });
    assert.ok(Date.now() - started < 6000);
    assert.equal(store.takeSkippedNotice(undefined, p.dir).count, count, String(name));
    // 301 to find out that they are too many, and up to 2,000 for the snapshot that stays.
    assert.ok(Number(fs.readFileSync(log, 'utf8')) <= 2000, `not all are read: ${fs.readFileSync(log, 'utf8')} ${name}`);
    assert.deepEqual(p.reviews(), { 'a.txt': 'one\n' });
    end();
  }
});

/** The two kinds of repository in which HEAD's reflog is not a file. */
const withoutReflogFiles = {
  reftable: (p) => p.git('init', '-q', '--ref-format=reftable', '-b', 'main'),
  'no reflog': (p) => {
    p.git('init', '-q', '-b', 'main');
    p.git('config', 'core.logAllRefUpdates', 'false');
  },
};
const past = { GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' };

for (const [kind, init] of Object.entries(withoutReflogFiles)) {
  test(`git: a repository without reflog files (${kind})`, posixOnly, (t) => {
    const p = project({ git: false });
    try {
      init(p);
    } catch {
      return t.skip('this git does not know the format');
    }
    Object.assign(p.env, past); // what is there already was made before the commands
    for (const name of ['a.txt', 'b.txt', 'c.txt']) p.write(name, 'one\n');
    p.commit('first');
    p.git('switch', '-qc', 'other');
    p.write('b.txt', 'theirs\n');
    p.commit('second');
    p.git('switch', '-q', 'main');
    delete p.env.GIT_AUTHOR_DATE;
    delete p.env.GIT_COMMITTER_DATE;
    assert.equal(fs.existsSync(p.at('.git/logs/HEAD')), false);

    p.write('c.txt', 'yours\n');
    p.bash('git stash -q');
    p.bash('git stash pop -q');
    p.bash('git stash -q && git stash pop -q');
    p.bash('git checkout -q -- c.txt; echo yours > c.txt');
    assert.deepEqual(p.reviews(), {}, 'stash');
    p.git('checkout', '-q', '--', 'c.txt');

    p.bash('git switch -q other');
    p.bash('git switch -q main');
    p.bash('git merge -q --ff-only other');
    p.bash('git reset -q --hard HEAD~1');
    p.bash('git cherry-pick other');
    assert.deepEqual(p.reviews(), {}, 'switch, pull, reset, cherry-pick');

    p.bash('echo two > a.txt && git commit -qam edit && echo new > n.txt && git add n.txt && git commit -qm new');
    assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'n.txt': null }, 'edits committed in the same command');
  });
}

test('git: a cherry-pick that stops on a conflict adds nothing, without reflog files too', posixOnly, (t) => {
  const p = project({ git: false });
  try {
    withoutReflogFiles.reftable(p);
  } catch {
    return t.skip('this git does not know the format');
  }
  p.write('a.txt', 'one\n');
  p.commit('first');
  p.git('switch', '-qc', 'other');
  p.write('a.txt', 'theirs\n');
  p.write('b.txt', 'theirs\n');
  p.commit('second');
  p.git('switch', '-q', 'main');
  p.write('a.txt', 'mine\n');
  p.commit('third');
  p.bash('git cherry-pick other');
  assert.equal(p.read('b.txt'), 'theirs\n', 'it stopped half-way');
  p.bash('git cherry-pick --abort');
  assert.deepEqual(p.reviews(), {});
});

test('Bash: snapshots and baselines can only be read by you', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.write('a.txt', 'secret\n');
  const end = p.start();
  const [name] = p.openCalls();
  assert.equal(fs.statSync(hook.callsDir(p.dir)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(hook.callsDir(p.dir), name)).mode & 0o777, 0o600);
  p.write('a.txt', 'claude\n');
  end();
  const [entry] = p.entries();
  assert.equal(fs.statSync(entry.jsonPath).mode & 0o777, 0o600);
  store.writeEntry(entry);
  assert.equal(fs.statSync(entry.jsonPath).mode & 0o777, 0o600);
});

test('Bash: git that hangs does not hold Claude up, and the repository is then left alone', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  const bin = path.join(p.top, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *" status "*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const env = { PATH: bin + path.delimiter + process.env.PATH };
  const call = { tool_name: 'Bash', tool_use_id: 'slow', tool_input: { command: 'ls' } };
  let started = Date.now();
  p.hook('PreToolUse', call, env);
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(p.openCalls(), []);
  assert.equal(store.takeSkippedNotice(undefined, p.dir).reason, 'slow');
  started = Date.now();
  p.hook('PreToolUse', call, env);
  assert.ok(Date.now() - started < 1500, 'not tried again right away');
});

test('Bash: git that becomes slow while a command runs in the background', posixOnly, () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.start('server', { tool_input: { command: 'server', run_in_background: true } })();
  const bin = path.join(p.top, 'bin');
  fs.mkdirSync(bin);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase "$*" in *" status "*) exec sleep 30;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const env = { PATH: bin + path.delimiter + process.env.PATH };
  p.write('a.txt', 'claude\n');
  const call = { tool_name: 'Bash', tool_use_id: 'slow', tool_input: { command: 'ls' } };
  p.hook('PreToolUse', call, env);
  assert.equal(store.takeSkippedNotice(undefined, p.dir).reason, 'slow');
  const started = Date.now();
  p.hook('PreToolUse', call, env);
  p.hook('PreToolUse', { tool_name: 'Edit', tool_input: { file_path: p.at('new.txt') } }, env);
  assert.ok(Date.now() - started < 1500, 'not tried again right away');
  assert.equal(p.openCalls().length, 1);
  p.hook('Stop');
  assert.deepEqual(p.reviews(), { 'a.txt': 'one\n', 'new.txt': null }, 'nothing was lost meanwhile');
});

test('hook and store agree on where your steps and the notice are', () => {
  const p = project({ files: { 'a.txt': 'one\n' } });
  p.start();
  assert.equal(store.commandsRunning(p.dir), true);
  store.noteYourStep(p.at('a.txt'), { to: 'x' }, p.dir);
  assert.deepEqual(fs.readdirSync(hook.knownDir(p.dir)), [hook.fileNameFor(p.at('a.txt'))]);
  assert.equal(store.loadEntries(p.dir).size, 0, 'none of it is mistaken for a baseline');
});
