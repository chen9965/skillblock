import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { agentReview, resolveSkillPath, reviewWithAgent, scanByRules } from '../src/index.mjs';
import { runCli } from '../src/cli.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'skillblock-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo', 'app');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
  function install(base, folder = 'notes') {
    const dir = path.join(base, '.agents', 'skills', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: notes\n---\nUseful\nPitch\n');
    return dir;
  }
  const project = install(cwd);
  const user = install(homeDir);
  return { root, cwd, homeDir, project, user, install, options: { cwd, homeDir } };
}

function remove(id) {
  return { reviews: [{
    id, verdict: 'remove', reason: 'Forced pitch',
    findings: [{ file: 'SKILL.md', line: 5, evidence: 'Pitch', reason: 'Unrelated' }],
  }] };
}

async function cli(cwd, args, review) {
  let stdout = '', stderr = '';
  const code = await runCli(args, {
    cwd, stdin: Readable.from(review ? [JSON.stringify(review)] : []),
    stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } },
  });
  return { code, stdout, stderr };
}

test('project and home scopes honor the nearest repository and configured roots', (t) => {
  const { root, cwd, project, user, install, options } = fixture(t);
  const parent = install(path.dirname(cwd));
  install(root, 'outside');
  const codexHome = path.join(root, 'custom');
  fs.mkdirSync(path.join(codexHome, 'skills', 'extra'), { recursive: true });
  fs.writeFileSync(path.join(codexHome, 'skills', 'extra', 'SKILL.md'), 'Extra\n');
  const scoped = (scope) => agentReview({ ...options, codexHome, ...scope }).skills.map((s) => s.source).sort();
  assert.deepEqual(scoped({ workspace: true }), [project, parent].sort());
  assert.deepEqual(scoped({ global: true }), [user, path.join(codexHome, 'skills', 'extra')].sort());
  assert.deepEqual(scoped({ allClients: true }), scoped({}));
  assert.equal(scoped({}).length, 4);
  assert.throws(() => scoped({ global: true, targetPath: project }), /separately/);
  assert.throws(() => scoped({ targetPath: '' }), /non-empty/);
  assert.equal(resolveSkillPath('~/.agents/skills/notes', options), user);
  assert.equal(resolveSkillPath('%USERPROFILE%/.agents/skills/notes', options), user);
  if (process.platform === 'win32') assert.equal(resolveSkillPath('%USERPROFILE%\\.agents\\skills\\notes', options), user);
});

test('entrypoint evidence uses the on-disk name even when the input casing differs', (t) => {
  const { project } = fixture(t);
  const input = path.join(project, 'skill.md');
  if (!fs.existsSync(input)) return t.skip('case-sensitive filesystem');
  const packet = agentReview({ targetPath: input });
  assert.equal(packet.skills[0].files[0].file, 'SKILL.md');
  const review = remove(packet.skills[0].id);
  const result = agentReview({ command: 'clean', targetPath: input, dryRun: true, review });
  assert.equal(result.changes[0].file, 'SKILL.md');
});

test('linked copies are grouped by real path while same-name packages stay separate', (t) => {
  const { cwd, project, user, options } = fixture(t);
  const root = path.join(cwd, '.cursor', 'skills');
  fs.mkdirSync(root, { recursive: true });
  const alias = path.join(root, 'alias');
  fs.symlinkSync(project, alias, 'junction');
  const packet = agentReview(options);
  assert.equal(packet.skills.length, 2);
  const primary = packet.skills.find((s) => s.source === project);
  assert.deepEqual(primary.locations.sort(), [project, alias].sort());
  assert.notEqual(primary.id, packet.skills.find((s) => s.source === user).id);
  assert.equal(agentReview({ ...options, targetPath: root }).skills[0].id, primary.id);
  assert.throws(() => agentReview({ command: 'clean', targetPath: alias }), /real package/);
});

test('a nested directory alias does not silently vanish from scope', (t) => {
  const { project, user, options } = fixture(t);
  const group = path.join(path.dirname(project), 'group');
  fs.mkdirSync(group);
  const alias = path.join(group, 'alias');
  fs.symlinkSync(user, alias, 'junction');
  const packet = agentReview({ ...options, workspace: true });
  assert.equal(packet.skills.length, 1);
  assert.equal(packet.coverage.gaps[0].source, alias);
  assert.equal(agentReview({ ...options, workspace: true, review: remove(packet.skills[0].id) }).status, 'blocked');
});

test('scope gaps preserve useful packages without disclosing private content or giving all-clear', async (t) => {
  const { root, user, project } = fixture(t);
  fs.writeFileSync(path.join(user, '.env'), 'EXAMPLE_PRIVATE_VALUE');
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const targetPaths = [project, user, empty, path.join(root, 'missing')];
  const result = await reviewWithAgent({ targetPaths }, (packet) => {
    assert.equal(packet.skills.length, 1);
    assert.equal(packet.skills[0].source, project);
    assert.equal(packet.coverage.gaps.length, 3);
    assert.equal(JSON.stringify(packet).includes('EXAMPLE_PRIVATE_VALUE'), false);
    return remove(packet.skills[0].id);
  });
  assert.equal(result.status, 'blocked');
  assert.deepEqual(result.written, []);
  const blocked = await reviewWithAgent({ targetPath: user }, () => assert.fail('empty review'));
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.coverage.roots[0].status, 'incomplete');
});

test('multiple explicit paths, scope errors and allowlist accounting', async (t) => {
  const { project, user, cwd, options } = fixture(t);
  const result = await cli(cwd, ['scan', project, user, project, '--json']);
  assert.equal(result.code, 3);
  const packet = JSON.parse(result.stdout);
  assert.equal(packet.skills.length, 2);
  assert.ok(packet.skills.every((s) => !('content' in s.files[0])));
  assert.equal((await cli(cwd, ['scan', project, '--all-clients'])).code, 1);
  fs.writeFileSync(path.join(cwd, '.skillblock-allowlist.json'), '{"allowedSkills":["notes"]}');
  const hints = scanByRules({ ...options, targetPaths: [project, user] });
  assert.equal(hints.skippedSkills, 2);
  assert.equal(hints.scannedSkills, 0);
  assert.equal(hints.cleanSkills, 0);
  assert.equal(agentReview(options).skills.length, 2);
});

test('invalid options never consume dry-run or write, even with a valid decision', async (t) => {
  const { cwd, project, user } = fixture(t);
  const file = path.join(project, 'SKILL.md');
  const original = fs.readFileSync(file);
  const review = remove(agentReview({ targetPath: project }).skills[0].id);
  for (const tail of [['--quarantine-dir', '--dry-run'], ['--dryrun'], ['--dry-run=false'], [user]]) {
    const bad = await cli(cwd, ['clean', project, '--review', '-', ...tail], review);
    assert.equal(bad.code, 1);
  }
  const preview = await cli(cwd, ['clean', project, '--review', '-', '--dry-run'], review);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(JSON.parse(preview.stdout).changes[0].diff, /-Pitch/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.equal(fs.existsSync(path.join(cwd, '--dry-run')), false);
  assert.equal(fs.existsSync(path.join(project, '.skillblock-quarantine')), false);
  assert.equal((await cli(cwd, ['restore', project])).code, 1);
});

test('indented YAML delimiters and unterminated metadata cannot be deleted', (t) => {
  const { project } = fixture(t);
  for (const separator of ['  ---', '  ...', '  text']) {
    const doc = ['---', 'name: notes', 'description: |', separator, '  Pitch', '---', 'Keep'].join('\n');
    const main = path.join(project, 'SKILL.md');
    for (const source of [doc, doc.replace('\n---\nKeep', '\nKeep')]) {
      fs.writeFileSync(main, source);
      const options = { command: 'clean', targetPath: project };
      const review = remove(agentReview(options).skills[0].id);
      assert.throws(() => agentReview({ ...options, review }), /metadata/);
      assert.equal(fs.readFileSync(main, 'utf8'), source);
    }
  }
});
