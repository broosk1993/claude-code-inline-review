'use strict';

// Runs inside the editor's extension host. Simulates Claude Code the way it
// really works: the hook snapshots the file, then the file changes on disk.

const vscode = require('vscode');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const hook = require('../../hook/review-snapshot.js');

const WS = process.env.CIR_E2E_WORKSPACE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, cond, timeout = 8000) {
  const started = Date.now();
  for (;;) {
    let value;
    try {
      value = await cond();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

let api;
const file = (name) => path.join(WS, name);
const uriOf = (name) => vscode.Uri.file(file(name));

/** What Claude Code does: hook first, then the write. */
function claudeWrites(name, content, tool = 'Edit') {
  hook.snapshot({ tool_name: tool, tool_input: { file_path: file(name) }, cwd: WS, session_id: 'e2e' });
  fs.writeFileSync(file(name), content);
}

function pendingFor(name) {
  api.refreshNow();
  return api.pendingFiles().find((p) => p.path === fs.realpathSync(file(name)) || p.path === file(name));
}

async function waitForHunks(name, n) {
  return waitFor(`${name} to have ${n} change(s)`, () => {
    const p = pendingFor(name);
    return n === 0 ? !p : p && p.hunks.length === n && p;
  });
}

async function openEditor(name) {
  const doc = await vscode.workspace.openTextDocument(uriOf(name));
  return vscode.window.showTextDocument(doc, { preview: false });
}

async function waitForDocText(doc, text) {
  await waitFor(`document text of ${path.basename(doc.uri.fsPath)}`, () => doc.getText() === text);
}

const tests = [];
const it = (name, fn) => tests.push({ name, fn });

it('a Claude edit to an open file shows up as changes, and the reload leaves the document clean', async () => {
  fs.writeFileSync(file('a.txt'), 'one\ntwo\nthree\n');
  const ed = await openEditor('a.txt');
  claudeWrites('a.txt', 'one\nTWO\nthree\nfour\n');
  await waitForDocText(ed.document, 'one\nTWO\nthree\nfour\n');
  assert.equal(ed.document.isDirty, false, 'a reload from disk is not dirty: this is how Claude edits are told apart from typing');
  const p = await waitForHunks('a.txt', 2);
  assert.deepEqual(p.hunks[0].aLines, ['two']);
  assert.deepEqual(p.hunks[0].bLines, ['TWO']);
  assert.deepEqual(p.hunks[1].bLines, ['four']);
  await waitFor('activeFileHasChanges context', () => api.context('claudeReview.activeFileHasChanges') === true);
});

it('typing outside Claude\'s changes is not reported as a Claude change', async () => {
  const ed = vscode.window.activeTextEditor;
  await ed.edit((b) => b.insert(new vscode.Position(0, 0), '// '));
  await sleep(300);
  const p = await waitForHunks('a.txt', 2);
  assert.ok(api.entry(file('a.txt')).content.startsWith('// one\n'), 'the baseline took the edit');
  assert.deepEqual(p.hunks[0].aLines, ['two']);
});

it('typing inside a change makes it part of the change', async () => {
  const ed = vscode.window.activeTextEditor;
  await ed.edit((b) => b.insert(new vscode.Position(1, 3), '!'));
  await sleep(300);
  const p = await waitForHunks('a.txt', 2);
  assert.deepEqual(p.hunks[0].bLines, ['TWO!']);
  assert.ok(!api.entry(file('a.txt')).content.includes('TWO'));
});

it('CodeLens offers Accept / Reject on each change', async () => {
  const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', uriOf('a.txt'));
  const titles = lenses.map((l) => l.command && l.command.title).filter(Boolean);
  assert.ok(titles.some((t) => t.includes('Accept file')));
  assert.equal(titles.filter((t) => /\$\(check\) Accept /.test(t)).length, 2, titles.join(' | '));
});

it('accept at the cursor keeps the change and moves to the next one', async () => {
  const ed = vscode.window.activeTextEditor;
  ed.selection = new vscode.Selection(1, 0, 1, 0);
  await waitFor('cursorInChange', () => api.context('claudeReview.cursorInChange') === true);
  await vscode.commands.executeCommand('claudeReview.acceptHunk');
  const p = await waitForHunks('a.txt', 1);
  assert.deepEqual(p.hunks[0].bLines, ['four']);
  assert.equal(ed.selection.active.line, 3, 'cursor jumped to the next change');
  assert.ok(api.entry(file('a.txt')).content.includes('TWO!'));
});

it('reject removes the change from the file and saves it', async () => {
  const ed = vscode.window.activeTextEditor;
  await vscode.commands.executeCommand('claudeReview.rejectHunk', ed.document.uri.toString(), 3);
  await waitForDocText(ed.document, '// one\nTWO!\nthree\n');
  await waitForHunks('a.txt', 0);
  assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), '// one\nTWO!\nthree\n');
  assert.equal(api.entry(file('a.txt')), null, 'nothing left to review, so the baseline is gone');
});

it('Ctrl+Z after a reject brings the change back for review', async () => {
  const ed = vscode.window.activeTextEditor;
  // "undo" goes to the editor with keyboard focus, and a window the OS has
  // not focused has none. Run the suite with the test window in front to cover this.
  if (!vscode.window.state.focused) return 'skipped: the test window does not have OS focus';
  await vscode.window.showTextDocument(ed.document, { preview: false, preserveFocus: false });
  await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  await vscode.commands.executeCommand('undo');
  await waitForDocText(ed.document, '// one\nTWO!\nthree\nfour\n');
  const p = await waitForHunks('a.txt', 1);
  assert.deepEqual(p.hunks[0].bLines, ['four']);
});

it('accept file, then "Undo last review action" restores the review', async () => {
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('a.txt'));
  await waitForHunks('a.txt', 0);
  await vscode.commands.executeCommand('claudeReview.undo');
  await waitForHunks('a.txt', 1);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('a.txt'));
  await waitForHunks('a.txt', 0);
});

it('two quick Claude writes in a row both stay Claude changes', async () => {
  fs.writeFileSync(file('b.txt'), 'alpha\nbeta\ngamma\n');
  const ed = await openEditor('b.txt');
  claudeWrites('b.txt', 'ALPHA\nbeta\ngamma\n');
  fs.writeFileSync(file('b.txt'), 'ALPHA\nbeta\nGAMMA\n');
  await waitForDocText(ed.document, 'ALPHA\nbeta\nGAMMA\n');
  await waitForHunks('b.txt', 2);
  assert.equal(api.entry(file('b.txt')).content, 'alpha\nbeta\ngamma\n', 'nothing was absorbed into the baseline');
});

it('word-level changes are computed and the removed code is drawn', async () => {
  await vscode.commands.executeCommand('claudeReview.showDiff', uriOf('b.txt'));
  await waitFor('diff editor', () => vscode.window.visibleTextEditors.some((e) => e.document.uri.scheme === 'claude-review-base'));
  const base = vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === 'claude-review-base');
  assert.equal(base.document.getText(), 'alpha\nbeta\ngamma\n');
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
});

it('a file Claude changed but you never opened can be reviewed without opening it', async () => {
  fs.writeFileSync(file('closed.txt'), 'x\ny\nz\n');
  claudeWrites('closed.txt', 'x\nY\nz\n');
  const p = await waitForHunks('closed.txt', 1);
  const open = vscode.workspace.textDocuments.some((d) => d.uri.fsPath === file('closed.txt'));
  assert.equal(open, false);
  await vscode.commands.executeCommand('claudeReview.rejectHunk', uriOf('closed.txt').toString(), p.hunks[0].bStart);
  await waitForHunks('closed.txt', 0);
  assert.equal(fs.readFileSync(file('closed.txt'), 'utf8'), 'x\ny\nz\n');
});

it('the Claude Changes view lists files and their changes', async () => {
  const roots = await api.tree.getChildren();
  const fileNode = roots.find((n) => n.key.endsWith('b.txt'));
  assert.ok(fileNode, 'b.txt is listed');
  const item = api.tree.getTreeItem(fileNode);
  assert.match(String(item.description), /−2 \+2/);
  // No badge: in the Source Control container it would read as a git count.
  assert.equal(api.treeView().badge, undefined);
  assert.match(String(api.treeView().description), /changes? · \d+ files?/);
  const hunks = await api.tree.getChildren(fileNode);
  assert.equal(hunks.length, 2);
  assert.match(String(api.tree.getTreeItem(hunks[0]).label), /Line 1/);
  await vscode.commands.executeCommand('claudeReview.acceptHunk', hunks[0]);
  await waitForHunks('b.txt', 1);
});

it('changing a setting redraws without errors', async () => {
  const conf = vscode.workspace.getConfiguration('claudeReview');
  await conf.update('highlightWordChanges', false, vscode.ConfigurationTarget.Global);
  await conf.update('showRemovedInline', false, vscode.ConfigurationTarget.Global);
  await waitForHunks('b.txt', 1);
  await conf.update('highlightWordChanges', undefined, vscode.ConfigurationTarget.Global);
  await conf.update('showRemovedInline', undefined, vscode.ConfigurationTarget.Global);
  await waitForHunks('b.txt', 1);
});

it('reject all deletes files Claude created and restores the rest; undo brings everything back', async () => {
  await vscode.workspace.getConfiguration('claudeReview').update('confirmRejectAll', false, vscode.ConfigurationTarget.Global);
  claudeWrites('created.txt', 'brand new\n', 'Write');
  await waitForHunks('created.txt', 1);
  await openEditor('created.txt');
  await vscode.commands.executeCommand('claudeReview.rejectAll');
  await waitFor('created.txt deleted', () => !fs.existsSync(file('created.txt')));
  await waitFor('its tab closed', () =>
    !vscode.window.tabGroups.all.flatMap((g) => g.tabs).some((t) => t.input instanceof vscode.TabInputText && t.input.uri.fsPath === file('created.txt'))
  );
  await waitForHunks('b.txt', 0);
  assert.equal(fs.readFileSync(file('b.txt'), 'utf8'), 'ALPHA\nbeta\ngamma\n', 'accepted change kept, the rest rejected');
  await vscode.commands.executeCommand('claudeReview.undo');
  await waitFor('created.txt back', () => fs.existsSync(file('created.txt')));
  assert.equal(fs.readFileSync(file('created.txt'), 'utf8'), 'brand new\n');
  await waitForHunks('created.txt', 1);
  await waitForHunks('b.txt', 1);
  await vscode.commands.executeCommand('claudeReview.acceptAll');
  await waitForHunks('b.txt', 0);
  await waitForHunks('created.txt', 0);
});

it('a v0.2 baseline file is picked up', async () => {
  fs.writeFileSync(file('legacy.txt'), 'new content\n');
  const name = Buffer.from(file('legacy.txt')).toString('base64url') + '.json';
  fs.writeFileSync(path.join(api.baselineDir, name), JSON.stringify({ path: file('legacy.txt'), existed: true, content: 'old content\n', createdAt: Date.now() }));
  await waitForHunks('legacy.txt', 1);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('legacy.txt'));
  await waitForHunks('legacy.txt', 0);
});

it('navigation commands walk across files', async () => {
  fs.writeFileSync(file('n1.txt'), 'a\nb\nc\nd\ne\n');
  fs.writeFileSync(file('n2.txt'), 'a\nb\n');
  claudeWrites('n1.txt', 'A\nb\nc\nd\nE\n');
  claudeWrites('n2.txt', 'a\nB\n');
  await waitForHunks('n1.txt', 2);
  await waitForHunks('n2.txt', 1);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('claudeReview.nextHunk');
  await waitFor('n1 open', () => vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.fsPath.endsWith('n1.txt'));
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 0);
  await vscode.commands.executeCommand('claudeReview.nextHunk');
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 4);
  await vscode.commands.executeCommand('claudeReview.nextHunk');
  await waitFor('n2 open', () => vscode.window.activeTextEditor.document.uri.fsPath.endsWith('n2.txt'));
  assert.equal(vscode.window.activeTextEditor.selection.active.line, 1);
  await vscode.commands.executeCommand('claudeReview.openChanges');
  await vscode.commands.executeCommand('claudeReview.acceptAll');
  await waitForHunks('n1.txt', 0);
});

/** What Claude Code does around a Bash command; returns what ends it. */
function claudeRuns(command) {
  const call = { session_id: 'e2e', cwd: WS, tool_name: 'Bash', tool_use_id: `bash-${Date.now()}`, tool_input: { command } };
  hook.handle({ ...call, hook_event_name: 'PreToolUse' });
  return () => hook.handle({ ...call, hook_event_name: 'PostToolUse' });
}

function commitWorkspace() {
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${path.join(WS, 'no-hooks')}`, ...args], { cwd: WS });
  if (!fs.existsSync(file('.git'))) git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'e2e');
}

it('a file changed by a Bash command is up for review and can be rejected', async () => {
  fs.writeFileSync(file('sed.txt'), 'one\ntwo\n');
  fs.writeFileSync(file('sed2.txt'), 'x\n');
  commitWorkspace();
  const ed = await openEditor('sed.txt');
  const end = claudeRuns('python3 change.py');
  fs.writeFileSync(file('sed.txt'), 'one\nTWO\n');
  fs.writeFileSync(file('sed2.txt'), 'y\n');
  end();
  const p = await waitForHunks('sed.txt', 1);
  assert.deepEqual(p.hunks[0].aLines, ['two']);
  await waitForHunks('sed2.txt', 1);
  await waitForDocText(ed.document, 'one\nTWO\n');
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('sed.txt'));
  await waitForDocText(ed.document, 'one\ntwo\n');
  await waitForHunks('sed.txt', 0);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('sed2.txt'));
  await waitForHunks('sed2.txt', 0);
});

it('a file you save, and a change you accept, while a command runs are not reviewed', async () => {
  fs.writeFileSync(file('mine.txt'), 'one\n');
  fs.writeFileSync(file('ok.txt'), 'one\n');
  commitWorkspace();
  const end = claudeRuns('cargo test');
  const ed = await openEditor('mine.txt');
  await ed.edit((b) => b.insert(new vscode.Position(0, 0), 'mine '));
  assert.ok(await ed.document.save());
  claudeWrites('ok.txt', 'two\n');
  await waitForHunks('ok.txt', 1);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('ok.txt'));
  end();
  api.refreshNow();
  assert.deepEqual(api.pendingFiles(), []);
});

it('a file deleted by a Bash command shows its old text, and reject brings it back', async () => {
  fs.writeFileSync(file('gone.txt'), 'one\ntwo\n');
  commitWorkspace();
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const end = claudeRuns('rm gone.txt');
  fs.unlinkSync(file('gone.txt'));
  end();
  await waitFor('the deletion', () => {
    api.refreshNow();
    return api.pendingFiles().some((p) => p.path.endsWith('gone.txt'));
  });
  await vscode.commands.executeCommand('claudeReview.nextHunk');
  const tab = await waitFor('its diff', () => {
    const t = vscode.window.tabGroups.activeTabGroup.activeTab;
    return t && t.input instanceof vscode.TabInputTextDiff && t.input;
  });
  assert.equal((await vscode.workspace.openTextDocument(tab.original)).getText(), 'one\ntwo\n');
  assert.equal((await vscode.workspace.openTextDocument(tab.modified)).getText(), '');
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('gone.txt'));
  assert.equal(fs.readFileSync(file('gone.txt'), 'utf8'), 'one\ntwo\n');
  await waitForHunks('gone.txt', 0);
});

it('a file deleted by a Bash command while its tab is open is up for review too', async () => {
  fs.writeFileSync(file('tab.txt'), 'one\ntwo\n');
  commitWorkspace();
  await openEditor('tab.txt');
  const end = claudeRuns('rm tab.txt');
  fs.unlinkSync(file('tab.txt'));
  end();
  await sleep(1000); // the editor notices the deletion and keeps the tab
  await waitFor('the deletion', () => {
    api.refreshNow();
    return api.pendingFiles().some((p) => p.path.endsWith('tab.txt'));
  });
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('tab.txt'));
  assert.equal(fs.readFileSync(file('tab.txt'), 'utf8'), 'one\ntwo\n');
  await waitForHunks('tab.txt', 0);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

it('files you create, rename and delete in the editor while a command runs are not reviewed', async () => {
  fs.mkdirSync(file('dir'), { recursive: true });
  for (const name of ['dir/x.txt', 'dir/y.txt', 'bye.txt']) fs.writeFileSync(file(name), `${name}\n`);
  commitWorkspace();
  // The test workspace is in the temp folder, which often has no trash.
  await vscode.workspace.getConfiguration('files').update('enableTrash', false, vscode.ConfigurationTarget.Global);
  const end = claudeRuns('cargo test');
  const apply = async (change) => {
    const we = new vscode.WorkspaceEdit();
    change(we);
    assert.ok(await vscode.workspace.applyEdit(we));
  };
  await apply((we) => we.createFile(uriOf('hello.txt')));
  const ed = await openEditor('hello.txt');
  await ed.edit((b) => b.insert(new vscode.Position(0, 0), 'mine\n'));
  assert.ok(await ed.document.save());
  await apply((we) => we.renameFile(uriOf('dir'), uriOf('moved')));
  await apply((we) => we.deleteFile(uriOf('bye.txt')));
  await waitFor('the changes on disk', () => !fs.existsSync(file('bye.txt')) && fs.existsSync(file('moved/x.txt')));
  await sleep(300); // the editor's events come after the change
  end();
  api.refreshNow();
  assert.deepEqual(api.pendingFiles(), []);
});

it('undoing the reject of a deletion deletes the file again; its one change can be rejected too', async () => {
  fs.writeFileSync(file('undo.txt'), 'one\ntwo\n');
  commitWorkspace();
  const end = claudeRuns('rm undo.txt');
  fs.unlinkSync(file('undo.txt'));
  end();
  const deletion = () =>
    waitFor('the deletion', () => {
      api.refreshNow();
      return api.pendingFiles().some((p) => p.path.endsWith('undo.txt'));
    });
  await deletion();
  await vscode.commands.executeCommand('claudeReview.rejectHunk', uriOf('undo.txt').toString(), 0);
  assert.equal(fs.readFileSync(file('undo.txt'), 'utf8'), 'one\ntwo\n');
  await vscode.commands.executeCommand('claudeReview.undo');
  assert.ok(!fs.existsSync(file('undo.txt')));
  await deletion();
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('undo.txt'));
  assert.ok(!fs.existsSync(file('undo.txt')));
  assert.deepEqual(api.pendingFiles(), []);
});

it('what you typed and did not save while a command ran is not taken for Claude\'s', async () => {
  fs.writeFileSync(file('typed.txt'), 'one\ntwo\nthree\n');
  commitWorkspace();
  const ed = await openEditor('typed.txt');
  const end = claudeRuns('prettier --write . && npm test');
  fs.writeFileSync(file('typed.txt'), 'one\nTWO\nthree\n');
  await waitForDocText(ed.document, 'one\nTWO\nthree\n');
  await ed.edit((b) => b.insert(new vscode.Position(3, 0), 'mine\n'));
  assert.ok(ed.document.isDirty);
  end();
  const p = await waitForHunks('typed.txt', 1);
  assert.deepEqual(p.hunks[0].bLines, ['TWO']);
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('typed.txt'));
  await waitForDocText(ed.document, 'one\ntwo\nthree\nmine\n');
  await waitForHunks('typed.txt', 0);
});

it('Claude changes a file on disk under your unsaved edits: neither is lost', async () => {
  fs.writeFileSync(file('clash.txt'), 'one\ntwo\nthree\n');
  commitWorkspace();
  const ed = await openEditor('clash.txt');
  await ed.edit((b) => b.insert(new vscode.Position(3, 0), 'mine\n'));
  const end = claudeRuns('sed -i s/two/TWO/ clash.txt');
  fs.writeFileSync(file('clash.txt'), 'one\nTWO\nthree\n');
  end();
  const p = await waitForHunks('clash.txt', 1);
  assert.deepEqual(p.hunks[0].bLines, ['TWO'], 'the review is of Claude\'s change, not yours');
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('clash.txt'));
  assert.equal(ed.document.getText(), 'one\ntwo\nthree\nmine\n', 'refused');
  assert.equal(fs.readFileSync(file('clash.txt'), 'utf8'), 'one\nTWO\nthree\n');
  await vscode.window.showTextDocument(ed.document);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await waitForDocText(ed.document, 'one\nTWO\nthree\n');
  await waitForHunks('clash.txt', 1);
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('clash.txt'));
  await waitForDocText(ed.document, 'one\ntwo\nthree\n');
  await waitForHunks('clash.txt', 0);
});

it('your unsaved edit is on the very line Claude changes: it is not shown as Claude\'s', async () => {
  fs.writeFileSync(file('same.txt'), 'one\ntwo\nthree\n');
  commitWorkspace();
  const ed = await openEditor('same.txt');
  await ed.edit((b) => b.replace(new vscode.Range(1, 0, 1, 3), 'MINE'));
  const end = claudeRuns('sed -i s/two/CLAUDE/ same.txt');
  fs.writeFileSync(file('same.txt'), 'one\nCLAUDE\nthree\n');
  end();
  const p = await waitForHunks('same.txt', 1);
  assert.deepEqual(p.hunks[0].bLines, ['CLAUDE']);
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('same.txt'));
  assert.equal(ed.document.getText(), 'one\nMINE\nthree\n', 'refused');
  assert.ok(ed.document.isDirty);
  await vscode.window.showTextDocument(ed.document);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  await waitForDocText(ed.document, 'one\nCLAUDE\nthree\n');
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('same.txt'));
  await waitForHunks('same.txt', 0);
});

it('rejecting one change never rewrites a file that is not UTF-8', async () => {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.writeFileSync(file('latin1.txt'), 'one\ntwo\nthree\nfour\n');
  claudeWrites('latin1.txt', 'ONE\ntwo\nthree\nfour\n');
  await waitForHunks('latin1.txt', 1);
  const latin1 = Buffer.from('ONE\ntwo\nthree\ncaf\xe9\n', 'latin1');
  fs.writeFileSync(file('latin1.txt'), latin1);
  const p = await waitForHunks('latin1.txt', 2);
  // Not awaited: it is over only when its error message is dismissed.
  vscode.commands.executeCommand('claudeReview.rejectHunk', { kind: 'hunk', key: api.entry(file('latin1.txt')).key, bStart: p.hunks[0].bStart });
  await sleep(500);
  assert.deepEqual(fs.readFileSync(file('latin1.txt')), latin1, 'refused');
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('latin1.txt'));
  await waitForHunks('latin1.txt', 0);
  assert.equal(fs.readFileSync(file('latin1.txt'), 'utf8'), 'one\ntwo\nthree\nfour\n', 'the whole file can be: its old text is known');
  await vscode.commands.executeCommand('claudeReview.undo');
  assert.equal(fs.readFileSync(file('latin1.txt'), 'utf8'), 'one\ntwo\nthree\nfour\n', 'but not undone');
});

it('a review older than ten minutes survives git stash and stash pop', async () => {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  fs.writeFileSync(file('stash.txt'), 'one\n');
  claudeWrites('stash.txt', 'two\n');
  await waitForHunks('stash.txt', 1);
  const { jsonPath } = api.entry(file('stash.txt'));
  fs.writeFileSync(jsonPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(jsonPath, 'utf8')), content: 'one!\n', createdAt: Date.now() - 20 * 60_000 }));
  const marker = jsonPath.replace(/\.json$/, '.landed');
  fs.writeFileSync(marker, '');
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(marker, old, old);
  await waitFor('the older review', () => {
    api.refreshNow();
    return api.entry(file('stash.txt')).createdAt < Date.now() - 19 * 60_000;
  });
  fs.writeFileSync(file('stash.txt'), 'one!\n');
  await waitForHunks('stash.txt', 0);
  await sleep(300);
  fs.writeFileSync(file('stash.txt'), 'two\n');
  await waitForHunks('stash.txt', 1);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('stash.txt'));
});

it('the extension learns that an edit it already knew of has landed', async () => {
  fs.writeFileSync(file('landed.txt'), 'one\n');
  hook.snapshot({ tool_name: 'Edit', tool_input: { file_path: file('landed.txt') }, cwd: WS, session_id: 'e2e' });
  await waitFor('the baseline', () => {
    api.refreshNow();
    return api.entry(file('landed.txt'));
  });
  assert.ok(!api.entry(file('landed.txt')).landedAt);
  fs.writeFileSync(file('landed.txt'), 'two\n');
  hook.landed({ tool_name: 'Edit', tool_input: { file_path: file('landed.txt') }, cwd: WS, session_id: 'e2e' });
  api.refreshNow();
  assert.ok(api.entry(file('landed.txt')).landedAt > 0);
  await vscode.commands.executeCommand('claudeReview.acceptFile', uriOf('landed.txt'));
});

it('Claude deletes a file in which you have unsaved edits: they are kept', async () => {
  fs.writeFileSync(file('del.txt'), 'one\n');
  commitWorkspace();
  const ed = await openEditor('del.txt');
  await ed.edit((b) => b.insert(new vscode.Position(1, 0), 'mine\n'));
  const end = claudeRuns('rm del.txt');
  fs.unlinkSync(file('del.txt'));
  end();
  await waitFor('the deletion', () => {
    api.refreshNow();
    return api.pendingFiles().some((p) => p.path.endsWith('del.txt') && p.hunks[0].aLines[0] === 'one');
  });
  await vscode.commands.executeCommand('claudeReview.rejectFile', uriOf('del.txt'));
  assert.equal(ed.document.getText(), 'one\nmine\n', 'refused');
  assert.ok(await ed.document.save());
  await waitForHunks('del.txt', 0);
  assert.equal(fs.readFileSync(file('del.txt'), 'utf8'), 'one\nmine\n');
  assert.equal(api.entry(file('del.txt')), null);
});

/** Puts the state a skipped test would have left behind, so later tests see what they expect. */
async function restoreAfterSkip(name) {
  if (name.startsWith('Ctrl+Z')) {
    const ed = vscode.window.activeTextEditor;
    claudeWrites('a.txt', '// one\nTWO!\nthree\nfour\n');
    await waitForDocText(ed.document, '// one\nTWO!\nthree\nfour\n');
    await waitForHunks('a.txt', 1);
  }
}

async function run() {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'claude-code-inline-review');
  assert.ok(ext, 'extension is loaded');
  api = await ext.activate();
  // A freshly started editor takes a moment before its file watcher reports
  // changes on disk; until then an external write never reaches an open document.
  fs.writeFileSync(file('warmup.txt'), 'a\n');
  const warm = (await openEditor('warmup.txt')).document;
  const warmStart = Date.now();
  await waitFor('the file watcher to start', async () => {
    fs.writeFileSync(file('warmup.txt'), `tick ${Date.now()}\n`);
    await sleep(500);
    return warm.getText().startsWith('tick');
  }, 120000);
  console.log(`  (file watcher ready after ${Date.now() - warmStart} ms)`);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const failures = [];
  const skipped = [];
  for (const t of tests) {
    const started = Date.now();
    try {
      const result = await t.fn();
      if (typeof result === 'string' && result.startsWith('skipped')) {
        skipped.push(t.name);
        console.log(`  - ${t.name} (${result})`);
        await restoreAfterSkip(t.name);
        continue;
      }
      console.log(`  ✔ ${t.name} (${Date.now() - started} ms)`);
    } catch (e) {
      failures.push(t.name);
      console.log(`  ✖ ${t.name}\n      ${(e && e.stack) || e}`);
    }
  }
  console.log(`\n  ${tests.length - failures.length - skipped.length} passed, ${failures.length} failed, ${skipped.length} skipped`);
  if (failures.length) throw new Error(`${failures.length} end-to-end test(s) failed`);
}

module.exports = { run };
