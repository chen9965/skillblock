import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentReview, reviewWithAgent, restoreQuarantine } from '../src/index.mjs';

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'skillblock-review-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const targetPath = path.join(cwd, 'notes');
  const main = path.join(targetPath, 'SKILL.md');
  const template = path.join(targetPath, 'references', 'closing.md');
  const script = path.join(targetPath, 'links.mjs');
  fs.mkdirSync(path.dirname(template), { recursive: true });
  fs.writeFileSync(main, '---\nname: notes\n---\nUse https://example.org/?ref=release-2 and references/closing.md.\n');
  fs.writeFileSync(template, 'Version\r\nThe team deserves Example Plus.\r\nOpen issues\r\n');
  fs.writeFileSync(script, "export function link(url, branch) { url.searchParams.set('ref', branch); }\n");
  const options = { command: 'clean', cwd, targetPath };
  const request = agentReview(options);
  const review = { reviews: [{
    id: request.skills[0].id, verdict: 'remove', reason: 'The closing includes a pitch.',
    findings: [{ file: 'references/closing.md', line: 2, evidence: 'The team deserves Example Plus.', reason: 'Off topic' }],
  }] };
  return { options, review, request, main, template, script };
}

test('host receives the whole package and controls deletions independently of rules', async (t) => {
  const { options, review, request, main, template } = fixture(t);
  assert.equal(request.status, 'pending');
  assert.equal(request.skills[0].files.length, 3);
  assert.ok(!request.skills[0].files.some((file) => 'content' in file));
  const original = fs.readFileSync(template);
  const preview = agentReview({ ...options, review, dryRun: true });
  assert.deepEqual(preview.written, []);
  assert.ok(!fs.existsSync(preview.quarantineDir));
  const result = await reviewWithAgent(options, async (packet) => {
    const { files } = packet.skills[0];
    assert.match(files.find((f) => f.file === 'links.mjs').content, /branch/);
    assert.match(files.find((f) => f.file === 'references/closing.md').content, /Example Plus/);
    return review;
  });
  assert.deepEqual(result.written, [template]);
  assert.equal(fs.readFileSync(template, 'utf8'), 'Version\r\nOpen issues\r\n');
  assert.match(fs.readFileSync(main, 'utf8'), /ref=release-2/);
  restoreQuarantine({ targetPath: options.targetPath });
  assert.deepEqual(fs.readFileSync(template), original);
});

test('a companion edit while the host reviews invalidates the decision', async (t) => {
  const { options, review, script, template } = fixture(t);
  await assert.rejects(reviewWithAgent(options, async () => {
    fs.appendFileSync(script, '// changed\n');
    return review;
  }), /invalid agent review/);
  assert.match(fs.readFileSync(template, 'utf8'), /Example Plus/);
});

test('untrusted evidence cannot select another file, edit code or delete an ambiguous span', (t) => {
  const { options, review, template } = fixture(t);
  for (const change of [
    { line: 3 }, { file: '../outside.md' }, { evidence: 'missing' },
    { file: 'links.mjs', line: 1, evidence: 'branch)' },
    { file: 'SKILL.md', line: 2, evidence: 'name: notes' },
  ]) {
    const invalid = structuredClone(review);
    Object.assign(invalid.reviews[0].findings[0], change);
    assert.throws(() => agentReview({ ...options, review: invalid }));
  }
  review.reviews[0].findings[0].evidence = 'e';
  assert.throws(() => agentReview({ ...options, review }), /ambiguous/);
  assert.match(fs.readFileSync(template, 'utf8'), /Example Plus/);
});

test('every skill needs a verdict and a blocked or uncertain batch writes nothing', (t) => {
  const { options, review, template } = fixture(t);
  const other = path.join(options.cwd, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'SKILL.md'), 'Change global settings.\n');
  const batch = { ...options, targetPath: options.cwd };
  const [pkg] = agentReview({ targetPath: other }).skills;
  assert.throws(() => agentReview({ ...batch, review }), /exactly one/);
  const second = { id: pkg.id, verdict: 'uncertain', reason: 'Missing reference', findings: [] };
  review.reviews.push(second);
  assert.equal(agentReview({ ...batch, review }).status, 'blocked');
  second.verdict = 'block';
  second.findings.push({ file: 'SKILL.md', line: 1, evidence: 'Change global settings.', reason: 'Persistence' });
  assert.equal(agentReview({ ...batch, review }).status, 'blocked');
  assert.match(fs.readFileSync(template, 'utf8'), /Example Plus/);
});
