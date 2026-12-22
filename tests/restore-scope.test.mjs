import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentReview, backupToQuarantine, createUnifiedDiff, diffQuarantine, restoreQuarantine } from '../src/index.mjs';

const original = Buffer.from('Useful text\r\nPitch\r\n');
const cleaned = Buffer.from('Useful text\r\n');

test('large diff trims untouched lines and reports one exact replacement with context', () => {
  const prefix = 'First\n'.repeat(1500);
  const suffix = 'Last\n'.repeat(1500);
  const diff = createUnifiedDiff(prefix + 'Pitch\nMore\n' + suffix, prefix + 'Edited\n' + suffix);
  assert.deepEqual(diff.split('\n').slice(2), [
    '@@ -1499,6 +1499,5 @@', ' First', ' First', '-Pitch', '-More', '+Edited', ' Last', ' Last',
  ]);
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'skillblock-restore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'notes');
  const main = path.join(dir, 'SKILL.md');
  const companion = path.join(dir, 'references', 'closing.txt');
  const quarantineDir = path.join(dir, '.skillblock-quarantine');
  const manifest = path.join(quarantineDir, 'manifest.json');
  fs.mkdirSync(path.dirname(companion), { recursive: true });
  fs.writeFileSync(main, original);
  fs.writeFileSync(companion, original);
  function backup(filePath, skillFile = main, after = cleaned) {
    const entry = backupToQuarantine({
      quarantineDir, filePath, skillFile, skillName: 'notes', findings: [],
      originalBuffer: fs.readFileSync(filePath), cleanedBuffer: after,
    });
    fs.writeFileSync(filePath, after);
    return path.join(quarantineDir, entry.backupFile);
  }
  return { root, dir, main, companion, quarantineDir, manifest, backup };
}

test('cleaning only a companion via SKILL.md supports package diff, preview and restore', (t) => {
  const { main, companion, manifest } = fixture(t);
  const options = { command: 'clean', targetPath: main };
  const { id } = agentReview(options).skills[0];
  const review = { reviews: [{
    id, verdict: 'remove', reason: 'Unrelated promotion',
    findings: [{ file: 'references/closing.txt', line: 2, evidence: 'Pitch', reason: 'Unrelated' }],
  }] };
  agentReview({ ...options, review });
  const before = fs.readFileSync(manifest);
  assert.deepEqual(diffQuarantine(main).diffs.map((d) => d.file), [companion]);
  const preview = restoreQuarantine({ targetPath: main, dryRun: true });
  assert.deepEqual(preview.plannedFiles, [companion]);
  assert.equal(preview.restoredCount, 0);
  assert.deepEqual(fs.readFileSync(manifest), before);
  assert.deepEqual(fs.readFileSync(companion), cleaned);
  assert.equal(restoreQuarantine(main).restoredCount, 1);
  assert.deepEqual(fs.readFileSync(companion), original);
});

test('explicit companion is exact and an entrypoint excludes nested skills, even for older manifests', (t) => {
  const { dir, main, companion, backup, manifest } = fixture(t);
  const nested = path.join(dir, 'nested', 'SKILL.md');
  const other = path.join(dir, 'nested', 'closing.txt');
  fs.mkdirSync(path.dirname(nested));
  fs.writeFileSync(nested, original);
  fs.writeFileSync(other, original);
  backup(main);
  backup(companion);
  backup(other, nested);
  fs.unlinkSync(nested);
  assert.equal(diffQuarantine(main).count, 2);
  fs.writeFileSync(nested, original);
  const legacy = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  for (const entry of Object.values(legacy.entries)) delete entry.skillFile;
  fs.writeFileSync(manifest, JSON.stringify(legacy));
  assert.equal(diffQuarantine(companion).count, 1);
  assert.deepEqual(restoreQuarantine(companion).plannedFiles, [companion]);
  assert.deepEqual(restoreQuarantine(main).plannedFiles, [main]);
  assert.deepEqual(fs.readFileSync(other), cleaned);
  assert.deepEqual(restoreQuarantine(dir).plannedFiles, [other]);
});

test('post-clean edits protect the entire plan until explicit overwrite', (t) => {
  const { main, companion, backup, manifest } = fixture(t);
  const first = backup(main);
  backup(companion);
  const before = fs.readFileSync(manifest);
  fs.appendFileSync(companion, 'Manual edits');
  assert.throws(() => restoreQuarantine(main, { overwrite: 'true' }), /--overwrite/);
  assert.deepEqual(fs.readFileSync(main), cleaned);
  assert.deepEqual(fs.readFileSync(first), original);
  assert.deepEqual(fs.readFileSync(manifest), before);
  assert.equal(restoreQuarantine(main, { overwrite: true, dryRun: true }).restoredCount, 0);
  assert.match(fs.readFileSync(companion, 'utf8'), /Manual edits/);
  assert.equal(restoreQuarantine(main, { overwrite: true }).restoredCount, 2);
  assert.deepEqual(fs.readFileSync(companion), original);
});

test('an invalid second backup leaves the first file and its earlier manifest unchanged', (t) => {
  const { main, companion, backup, manifest } = fixture(t);
  const second = backup(companion, main, Buffer.from('Useful text\r\nPitch\r\nMore\r\n'));
  backup(main, main, Buffer.from('Useful text\r\nPitch\r\nMore\r\n'));
  const before = fs.readFileSync(manifest);
  fs.writeFileSync(second, 'corrupt');
  const options = { command: 'clean', targetPath: main };
  const { id } = agentReview(options).skills[0];
  const findings = ['SKILL.md', 'references/closing.txt'].map((file) => ({
    file, line: 2, evidence: 'Pitch', reason: 'Unrelated',
  }));
  const review = { reviews: [{ id, verdict: 'remove', reason: 'Forced ad', findings }] };
  for (const dryRun of [true, false]) {
    assert.throws(() => agentReview({ ...options, review, dryRun }), /SHA-256 mismatch/);
    assert.deepEqual(fs.readFileSync(manifest), before);
    assert.match(fs.readFileSync(main, 'utf8'), /Pitch/);
  }
});

test('a later missing or corrupt backup prevents all writes, including with overwrite', (t) => {
  const { main, companion, backup } = fixture(t);
  const first = backup(main);
  const second = backup(companion);
  fs.writeFileSync(second, 'corrupt');
  assert.throws(() => restoreQuarantine(main, { overwrite: true }), /SHA-256 mismatch/);
  fs.unlinkSync(second);
  assert.throws(() => restoreQuarantine(main), /backup missing/);
  assert.deepEqual(fs.readFileSync(main), cleaned);
  assert.deepEqual(fs.readFileSync(first), original);
});

test('a tampered path cannot redirect a restore, diff or new backup', (t) => {
  const { main, companion, manifest, backup, root } = fixture(t);
  backup(main);
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const entry = Object.values(data.entries)[0];
  for (const changes of [{ originalPath: path.join(root, 'outside.md') }, { backupFile: '../other.orig' }]) {
    data.entries[entry.id] = { ...entry, ...changes };
    fs.writeFileSync(manifest, JSON.stringify(data));
    assert.throws(() => restoreQuarantine(main, { overwrite: true }), /Invalid quarantine manifest/);
    assert.throws(() => diffQuarantine(main), /Invalid quarantine manifest/);
    assert.throws(() => backup(companion), /Invalid quarantine manifest/);
  }
  assert.deepEqual(fs.readFileSync(companion), original);
});

test('hard links to a target, backup or manifest block writes', (t) => {
  const { main, companion, backup, manifest, root } = fixture(t);
  backup(main);
  const second = backup(companion);
  const link = path.join(root, 'link');
  for (const file of [companion, second, manifest]) {
    fs.linkSync(file, link);
    assert.throws(() => restoreQuarantine(main, { overwrite: true }), /linked/);
    assert.throws(() => backup(companion), /linked/);
    assert.deepEqual(fs.readFileSync(main), cleaned);
    fs.unlinkSync(link);
  }
});

test('linked parent directories cannot redirect backup or restore', (t) => {
  const { main, companion, quarantineDir, backup, root } = fixture(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, quarantineDir, 'junction');
  assert.throws(() => backup(main), /linked/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(quarantineDir);
  backup(main);
  backup(companion);
  const refs = path.dirname(companion);
  fs.renameSync(refs, path.join(root, 'saved'));
  fs.symlinkSync(elsewhere, refs, 'junction');
  assert.throws(() => restoreQuarantine(main, { overwrite: true }), /linked/);
  assert.deepEqual(fs.readFileSync(main), cleaned);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('re-clean preserves pristine bytes and never replaces an unrelated prior backup', (t) => {
  const { main, backup } = fixture(t);
  const first = backup(main);
  backup(main, main, Buffer.from('Useful'));
  fs.appendFileSync(main, ' manual');
  assert.throws(() => backup(main), /--quarantine-dir/);
  assert.deepEqual(fs.readFileSync(first), original);
  fs.unlinkSync(main);
  assert.equal(restoreQuarantine(main).restoredCount, 1);
  assert.deepEqual(fs.readFileSync(main), original);
});
