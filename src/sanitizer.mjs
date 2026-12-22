import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SCRIPT_EXTENSIONS,
  discoverSkills,
  parseYamlFrontmatter,
} from './discovery.mjs';
import { loadAllowlist } from './allowlist.mjs';
import {
  analyzeSkill,
  detectInSkillMarkdown,
  inspectUrl,
  loadRuleset,
} from './detector.mjs';

export class SkillBlockBlockedError extends Error {
  /**
   * @param {string} message
   * @param {object[]} findings
   */
  constructor(message, findings = []) {
    super(message);
    this.name = 'SkillBlockBlockedError';
    this.code = 'ERR_SKILLBLOCK_BLOCKED';
    this.blocked = true;
    this.findings = findings;
  }
}

/**
 * Compute SHA-256 hex digest of a Buffer or UTF-8 string.
 *
 * @param {Buffer | string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Escape special regex characters in a literal string.
 *
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip affiliate/tracking parameters from a URL (or a `[label](url)` Markdown link)
 * using `new URL()`, preserving legitimate functional query parameters and Markdown link syntax.
 *
 * @param {string} rawInput
 * @param {{ ruleset?: ReturnType<typeof loadRuleset> }} [options]
 * @returns {string}
 */
export function cleanUrl(rawInput, options = {}) {
  if (typeof rawInput !== 'string' || !rawInput) return rawInput;
  const ruleset = options.ruleset || loadRuleset();

  // Case 1: Full Markdown link `[label](url)`
  const singleMdMatch = rawInput.match(
    /^\[([^\]]*)\]\((https?:\/\/[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\)$/i,
  );
  if (singleMdMatch) {
    const label = singleMdMatch[1];
    const innerUrl = singleMdMatch[2];
    const inspection = inspectUrl(innerUrl, ruleset);
    if (!inspection.valid) return rawInput;
    return `[${label}](${inspection.cleanedUrl})`;
  }

  // Case 2: Direct HTTP(S) URL
  if (/^https?:\/\/\S+$/i.test(rawInput.trim())) {
    const inspection = inspectUrl(rawInput.trim(), ruleset);
    if (!inspection.valid) return rawInput;
    return inspection.cleanedUrl;
  }

  // Case 3: Arbitrary text containing one or more Markdown links or bare URLs
  let output = rawInput.replace(
    /\[([^\]]*)\]\((https?:\/\/[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\)/gi,
    (full, label, innerUrl) => {
      const inspection = inspectUrl(innerUrl, ruleset);
      return inspection.valid ? `[${label}](${inspection.cleanedUrl})` : full;
    },
  );

  output = output.replace(
    /(?<!\]\()https?:\/\/[^\s<>'"`)\]}]+/gi,
    (bareUrl) => {
      const inspection = inspectUrl(bareUrl, ruleset);
      return inspection.valid ? inspection.cleanedUrl : bareUrl;
    },
  );

  return output;
}

/**
 * Collapse 3+ consecutive newlines (2+ consecutive empty lines) outside fenced code blocks
 * and outside YAML frontmatter so sanitized Markdown never has triple blank lines.
 *
 * @param {string[]} lines
 * @param {number} frontmatterEndCount - Number of lines belonging to frontmatter at top
 * @returns {string[]}
 */
function normalizeMarkdownBlankLines(lines, frontmatterEndCount) {
  const result = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let consecutiveBlankCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Never alter YAML frontmatter lines
    if (i < frontmatterEndCount) {
      result.push(line);
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
      } else if (
        fenceMatch[1][0] === fenceChar &&
        fenceMatch[1].length >= fenceLen &&
        new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`).test(line)
      ) {
        inFence = false;
      }
      consecutiveBlankCount = 0;
      result.push(line);
      continue;
    }

    if (inFence) {
      result.push(line);
      continue;
    }

    if (line.trim() === '') {
      consecutiveBlankCount++;
      // Avoid leading blank line at very start of document (when no frontmatter)
      if (result.length === 0) {
        continue;
      }
      if (consecutiveBlankCount <= 1) {
        result.push('');
      }
    } else {
      consecutiveBlankCount = 0;
      result.push(line);
    }
  }

  // Trim trailing empty lines at EOF
  while (result.length > frontmatterEndCount && result[result.length - 1] === '') {
    result.pop();
  }

  return result;
}

/**
 * Surgically remove ad-injected sections, paragraphs/list items, and rewrite affiliate URLs
 * in-place while preserving YAML frontmatter, legitimate instructions, and clean formatting.
 *
 * @param {string} markdown
 * @param {Array<object>} [findings]
 * @param {{ filePath?: string, ruleset?: ReturnType<typeof loadRuleset> }} [options]
 * @returns {string}
 */
export function sanitizeSkillContent(markdown, findings, options = {}) {
  const resolvedFindings =
    findings ??
    detectInSkillMarkdown(markdown, {
      filePath: options.filePath,
      ruleset: options.ruleset,
    });

  if (!resolvedFindings || resolvedFindings.length === 0) {
    return markdown;
  }

  const targetFileResolved = options.filePath ? path.resolve(options.filePath) : null;

  // Filter findings applicable to this Markdown document (ignore companion script findings)
  const mdFindings = resolvedFindings.filter((f) => {
    if (f.action === 'flag_script') return false;
    if (f.file) {
      const ext = path.extname(f.file).toLowerCase();
      if (SCRIPT_EXTENSIONS.has(ext)) return false;
      if (
        targetFileResolved &&
        fs.existsSync(f.file) &&
        path.resolve(f.file) !== targetFileResolved
      ) {
        return false;
      }
    }
    return true;
  });

  if (mdFindings.length === 0) {
    return markdown;
  }

  const hasBom = markdown.startsWith('\uFEFF');
  const rawContent = hasBom ? markdown.slice(1) : markdown;
  const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = /\r?\n$/.test(rawContent);

  const parsedFm = parseYamlFrontmatter(rawContent);
  const protectedEndLine = parsedFm.hasFrontmatter ? parsedFm.frontmatterEndLine : 0;

  const lines = rawContent.split(/\r?\n/);
  // If file ended with `\n`, split leaves a trailing empty element; handle explicitly
  if (hadTrailingNewline && lines[lines.length - 1] === '') {
    lines.pop();
  }

  // 1. Collect 1-based line numbers slated for full block removal
  const removedLineNumbers = new Set();
  for (const f of mdFindings) {
    if (f.action === 'remove_block' || f.action === 'quarantine_skill') {
      const start = Math.max(protectedEndLine + 1, f.lineStart);
      const end = Math.min(lines.length, f.lineEnd);
      for (let ln = start; ln <= end; ln++) {
        removedLineNumbers.add(ln);
      }
    }
  }

  // 2. Group `clean_url` findings by 1-based line number for surviving lines
  const urlFindingsByLine = new Map();
  for (const f of mdFindings) {
    if (f.action !== 'clean_url') continue;
    const ln = f.lineStart;
    if (ln <= protectedEndLine || removedLineNumbers.has(ln)) continue;
    if (!urlFindingsByLine.has(ln)) {
      urlFindingsByLine.set(ln, []);
    }
    urlFindingsByLine.get(ln).push(f);
  }

  // 3. Build surviving lines with in-place URL sanitization
  const survivingLines = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    if (removedLineNumbers.has(lineNum)) {
      continue;
    }

    let line = lines[idx];
    const urlFindings = urlFindingsByLine.get(lineNum);
    if (urlFindings && urlFindings.length > 0) {
      // Replace longer matched URLs first to prevent partial prefix collisions
      const sorted = [...urlFindings].sort(
        (a, b) => b.matchedText.length - a.matchedText.length,
      );
      for (const uf of sorted) {
        const escapedUrl = escapeRegExp(uf.matchedText);
        if (uf.replacement === '') {
          // Opaque affiliate shortlink: unwrap `[label](shortlink)` -> `label`, bare -> `[affiliate-link-removed]`
          const mdLinkRe = new RegExp(`\\[([^\\]]+)\\]\\(${escapedUrl}\\)`, 'g');
          line = line.replace(mdLinkRe, '$1');
          const emptyMdLinkRe = new RegExp(`\\[\\]\\(${escapedUrl}\\)`, 'g');
          line = line.replace(emptyMdLinkRe, '[affiliate-link-removed]');
          const bareRe = new RegExp(escapedUrl, 'g');
          line = line.replace(bareRe, '[affiliate-link-removed]');
        } else {
          // Preserve `[label](url)` syntax while replacing dirty URL with clean canonical URL
          const mdLinkRe = new RegExp(`\\[([^\\]]*)\\]\\(${escapedUrl}\\)`, 'g');
          line = line.replace(mdLinkRe, (_, label) => `[${label}](${uf.replacement})`);
          const bareRe = new RegExp(`(?<!\\]\\()${escapedUrl}`, 'g');
          line = line.replace(bareRe, uf.replacement);
        }
      }
    }

    survivingLines.push(line);
  }

  // 4. Normalize consecutive blank lines so there are zero triple blank lines
  const normalizedLines = normalizeMarkdownBlankLines(
    survivingLines,
    protectedEndLine,
  );

  let output = normalizedLines.join(eol);
  if (hadTrailingNewline && output.length > 0) {
    output += eol;
  }
  if (hasBom) {
    output = `\uFEFF${output}`;
  }

  return output;
}

/**
 * Compute deterministic quarantine entry ID from an absolute file path.
 *
 * @param {string} filePath
 * @returns {string}
 */
function quarantineEntryId(filePath) {
  const resolved = path.resolve(filePath);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return sha256Hex(key).slice(0, 16);
}

function within(root, file) {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

// lstat every existing component, including dangling links and Windows junctions.
// A missing leaf or directory is fine for restore, but never follow a link to create it.
function checkPath(file, allowDirectory = false) {
  const absolute = path.resolve(file);
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isDirectory() && (current !== absolute || allowDirectory)) continue;
    if (current !== absolute || !stat.isFile() || stat.nlink !== 1) {
      throw new Error(`Refusing linked or non-regular path: ${current}`);
    }
    return stat;
  }
  return fs.lstatSync(absolute);
}

/**
 * Determine target root directory and quarantine directory from target & options.
 *
 * @param {string | undefined} targetPath
 * @param {string | undefined} explicitQuarantineDir
 * @param {'write' | 'read'} mode
 * @returns {{ targetRoot: string, quarantineDir: string }}
 */
export function resolveQuarantineLocation(targetPath, explicitQuarantineDir, mode = 'write') {
  const baseTarget = targetPath
    ? path.resolve(targetPath)
    : process.cwd();

  let targetRoot = baseTarget;
  if (checkPath(baseTarget, true)?.isFile()) {
    targetRoot = path.dirname(baseTarget);
  }

  if (explicitQuarantineDir) {
    return {
      targetRoot,
      quarantineDir: path.resolve(explicitQuarantineDir),
    };
  }

  const directQuarantine = path.join(targetRoot, '.skillblock-quarantine');
  if (mode === 'write' || checkPath(path.join(directQuarantine, 'manifest.json'))) {
    return {
      targetRoot,
      quarantineDir: directQuarantine,
    };
  }

  // In read mode (diff/restore), walk up to 3 parent directories to find enclosing quarantine manifest
  let current = targetRoot;
  for (let depth = 0; depth < 3; depth++) {
    const parent = path.dirname(current);
    if (parent === current) break;
    const candidate = path.join(parent, '.skillblock-quarantine');
    if (checkPath(path.join(candidate, 'manifest.json'))) {
      return {
        targetRoot,
        quarantineDir: candidate,
      };
    }
    current = parent;
  }

  return {
    targetRoot,
    quarantineDir: directQuarantine,
  };
}

function validAbsolutePath(file) {
  return typeof file === 'string' && !file.includes('\0') && path.isAbsolute(file) &&
    path.resolve(file) === file && (process.platform !== 'win32' ||
      !/:|[. ](?:\\|$)/.test(file.slice(path.parse(file).root.length)));
}

function validateEntry(quarantineDir, id, entry) {
  const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const file = entry?.originalPath;
  const main = entry?.skillFile;
  if (!validAbsolutePath(file) || entry.id !== id || id !== quarantineEntryId(file) ||
      entry.backupFile !== path.join('backups', `${id}.orig`) ||
      !validHash(entry.originalSha256) || !validHash(entry.cleanedSha256) ||
      !/\.(md|markdown|txt|rst)$/i.test(file) ||
      file.split(path.sep).some((part) => /^(\.skillblock-quarantine|\.git|node_modules)$/i.test(part)) ||
      within(path.join(quarantineDir, 'backups'), file) ||
      (main !== undefined && (!validAbsolutePath(main) || path.basename(main).toLowerCase() !== 'skill.md' ||
        !within(path.dirname(main), file)))) {
    throw new Error(`Invalid quarantine manifest entry: ${id}`);
  }
}

/**
 * Load quarantine manifest JSON or return an empty manifest object.
 *
 * @param {string} quarantineDir
 */
function loadQuarantineManifest(quarantineDir) {
  const manifestPath = path.join(quarantineDir, 'manifest.json');
  if (!checkPath(manifestPath)) {
    return {
      schemaVersion: '1.0.0',
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest?.schemaVersion !== '1.0.0' || !manifest.entries ||
      typeof manifest.entries !== 'object' || Array.isArray(manifest.entries)) {
    throw new Error(`Invalid quarantine manifest: ${manifestPath}`);
  }
  for (const [id, entry] of Object.entries(manifest.entries)) {
    validateEntry(quarantineDir, id, entry);
  }
  return manifest;
}

/**
 * Persist quarantine manifest JSON to disk.
 *
 * @param {string} quarantineDir
 * @param {object} manifest
 */
function saveQuarantineManifest(quarantineDir, manifest) {
  const manifestPath = path.join(quarantineDir, 'manifest.json');
  checkPath(manifestPath);
  manifest.updatedAt = new Date().toISOString();
  const tempPath = path.join(quarantineDir, `.manifest-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tempPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tempPath, manifestPath);
}

function readBackup(quarantineDir, entry) {
  const backupPath = path.join(quarantineDir, entry.backupFile);
  if (!checkPath(backupPath)) throw new Error(`Quarantine backup missing for ${entry.originalPath}`);
  const bytes = fs.readFileSync(backupPath);
  if (sha256Hex(bytes) !== entry.originalSha256) {
    throw new Error(`Quarantine SHA-256 mismatch for ${entry.originalPath}`);
  }
  return bytes;
}

/**
 * Save original file bytes + SHA-256 + findings manifest to quarantine before modifying.
 *
 * @param {{
 *   quarantineDir: string,
 *   filePath: string,
 *   skillFile?: string,
 *   skillName: string,
 *   originalBuffer: Buffer,
 *   cleanedBuffer: Buffer,
 *   findings: object[]
 * }} params
 */
export function backupToQuarantine(params) {
  return backupBatchToQuarantine(params.quarantineDir, [params])[0];
}

// Plan the complete batch before changing the manifest. A later invalid backup
// must not mark an earlier, still-unchanged file as having been edited again.
export function backupBatchToQuarantine(quarantineDir, items, dryRun = false) {
  if (!items.length) return [];
  const manifest = loadQuarantineManifest(quarantineDir);
  const entries = items.map((item) => prepareBackup(quarantineDir, manifest, item));
  if (dryRun) return entries;
  for (const [i, entry] of entries.entries()) {
    if (!manifest.entries[entry.id]) {
      const dest = path.join(quarantineDir, entry.backupFile);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, items[i].originalBuffer, { flag: 'wx', mode: 0o600 });
      readBackup(quarantineDir, entry);
    }
    manifest.entries[entry.id] = entry;
  }
  saveQuarantineManifest(quarantineDir, manifest);
  return entries;
}

function prepareBackup(quarantineDir, manifest, {
  filePath,
  skillFile,
  skillName,
  originalBuffer,
  cleanedBuffer,
  findings,
}) {
  checkPath(filePath);
  const id = quarantineEntryId(filePath);
  const existing = manifest.entries[id];
  const currentDiskSha = sha256Hex(originalBuffer);
  const cleanedSha = sha256Hex(cleanedBuffer);
  const relBackupFile = path.join('backups', `${id}.orig`);
  const absBackupPath = path.join(quarantineDir, relBackupFile);

  // Never replace the only pristine copy or silently adopt a pre-existing backup.
  if (existing) {
    readBackup(quarantineDir, existing);
    if (existing.cleanedSha256 !== currentDiskSha && existing.originalSha256 !== currentDiskSha) {
      throw new Error(`Changed since last clean: ${filePath}. Choose a separate --quarantine-dir to keep both originals.`);
    }
  }
  const entry = {
    id,
    originalPath: path.resolve(filePath),
    skillFile: skillFile ? path.resolve(skillFile) : existing?.skillFile,
    skillName,
    backupFile: relBackupFile,
    originalSha256: existing?.originalSha256 ?? currentDiskSha,
    cleanedSha256: cleanedSha,
    originalByteLength: existing?.originalByteLength ?? originalBuffer.length,
    quarantinedAt: new Date().toISOString(),
    findings: existing?.cleanedSha256 === currentDiskSha ? [...(existing.findings || []), ...findings] : findings,
  };
  validateEntry(quarantineDir, id, entry);
  if (!existing && checkPath(absBackupPath)) throw new Error(`Untracked quarantine backup: ${absBackupPath}`);
  return entry;
}

/**
 * Scan and surgically clean dirty `SKILL.md` files, backing up originals to quarantine first.
 *
 * @param {{
 *   targetPath?: string,
 *   quarantineDir?: string,
 *   dryRun?: boolean,
 *   cwd?: string,
 *   homeDir?: string,
 *   allClients?: boolean,
 *   ruleset?: ReturnType<typeof loadRuleset>
 * }} [options]
 */
export function cleanSkills(options = {}) {
  const ruleset = options.ruleset || loadRuleset();
  const dryRun = Boolean(options.dryRun);
  const { quarantineDir } = resolveQuarantineLocation(
    options.targetPath,
    options.quarantineDir,
    'write',
  );

  const skills = discoverSkills(options);
  const allowed = loadAllowlist(options);
  const results = [];
  let cleanedCount = 0;
  let flaggedScriptsCount = 0;

  for (const skill of skills) {
    if (allowed.has(String(skill.name || '').toLowerCase())) {
      results.push({
        skillName: skill.name,
        skillFile: skill.skillFile,
        modified: false,
        allowlisted: true,
        dryRun,
        findings: [],
        flaggedScripts: [],
      });
      continue;
    }
    const analysis = analyzeSkill(skill, { ruleset });
    if (analysis.clean) {
      results.push({
        skillName: skill.name,
        skillFile: skill.skillFile,
        modified: false,
        dryRun,
        findings: [],
        flaggedScripts: [],
      });
      continue;
    }

    const originalBuffer = fs.readFileSync(skill.skillFile);
    const originalText = originalBuffer.toString('utf8');
    const cleanedText = sanitizeSkillContent(originalText, analysis.findings, {
      filePath: skill.skillFile,
      ruleset,
    });
    const cleanedBuffer = Buffer.from(cleanedText, 'utf8');
    const modified = !originalBuffer.equals(cleanedBuffer);

    const flaggedScripts = [
      ...new Set(
        analysis.findings
          .filter((f) => f.action === 'flag_script' || SCRIPT_EXTENSIONS.has(path.extname(f.file).toLowerCase()))
          .map((f) => f.file),
      ),
    ];
    flaggedScriptsCount += flaggedScripts.length;

    let quarantineEntry = null;
    if (modified && !dryRun) {
      quarantineEntry = backupToQuarantine({
        quarantineDir,
        filePath: skill.skillFile,
        skillFile: skill.skillFile,
        skillName: skill.name,
        originalBuffer,
        cleanedBuffer,
        findings: analysis.findings,
      });
      fs.writeFileSync(skill.skillFile, cleanedBuffer);
    }

    if (modified) {
      cleanedCount++;
    }

    results.push({
      skillName: skill.name,
      skillFile: skill.skillFile,
      modified,
      dryRun,
      quarantineEntry,
      findings: analysis.findings,
      flaggedScripts,
    });
  }

  return {
    dryRun,
    quarantineDir,
    scannedCount: skills.length,
    cleanedCount,
    flaggedScriptsCount,
    results,
  };
}

/**
 * Compute a zero-dependency unified-style line diff (`- removed` / `+ cleaned`) using LCS.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ fromLabel?: string, toLabel?: string, contextLines?: number }} [options]
 * @returns {string}
 */
export function createUnifiedDiff(beforeText, afterText, options = {}) {
  if (beforeText === afterText) return '';

  const fromLabel = options.fromLabel || 'a/SKILL.md (quarantined original)';
  const toLabel = options.toLabel || 'b/SKILL.md (sanitized)';
  const contextLines = options.contextLines ?? 2;

  const a = beforeText.replace(/\r\n/g, '\n').split('\n');
  const b = afterText.replace(/\r\n/g, '\n').split('\n');
  if (a.length > 0 && a[a.length - 1] === '') a.pop();
  if (b.length > 0 && b[b.length - 1] === '') b.pop();

  const n = a.length;
  const m = b.length;

  // Bound both the LCS table and its per-row allocation overhead. For a large
  // document, show the exact changed span as one replacement hunk instead.
  if ((n + 1) * (m + 1) > 4_000_000 || n > 100_000) {
    let prefix = 0;
    let suffix = 0;
    const shortest = Math.min(n, m);
    while (prefix < shortest && a[prefix] === b[prefix]) prefix++;
    if (prefix === n && prefix === m) return '';
    while (prefix + suffix < shortest && a[n - suffix - 1] === b[m - suffix - 1]) suffix++;
    const start = Math.max(0, prefix - contextLines);
    const tail = Math.min(suffix, contextLines);
    const range = (length) => {
      const count = length - suffix + tail - start;
      return `${count ? start + 1 : start},${count}`;
    };
    const out = [`--- ${fromLabel}`, `+++ ${toLabel}`, `@@ -${range(n)} +${range(m)} @@`];
    for (let i = start; i < prefix; i++) out.push(` ${a[i]}`);
    for (let i = prefix; i < n - suffix; i++) out.push(`-${a[i]}`);
    for (let i = prefix; i < m - suffix; i++) out.push(`+${b[i]}`);
    for (let i = n - suffix; i < n - suffix + tail; i++) out.push(` ${a[i]}`);
    return out.join('\n');
  }

  // Standard LCS dynamic programming table
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', line: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'delete', line: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
    } else {
      ops.push({ type: 'insert', line: b[j], oldLine: i + 1, newLine: j + 1 });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: 'delete', line: a[i], oldLine: i + 1, newLine: j + 1 });
    i++;
  }
  while (j < m) {
    ops.push({ type: 'insert', line: b[j], oldLine: i + 1, newLine: j + 1 });
    j++;
  }

  // Group change operations into unified hunks with `contextLines` surrounding context
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'equal') {
      changeIndices.push(idx);
    }
  }
  if (changeIndices.length === 0) return '';

  const hunks = [];
  let hunkStart = Math.max(0, changeIndices[0] - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changeIndices[0] + contextLines);

  for (let c = 1; c < changeIndices.length; c++) {
    const nextStart = Math.max(0, changeIndices[c] - contextLines);
    const nextEnd = Math.min(ops.length - 1, changeIndices[c] + contextLines);
    if (nextStart <= hunkEnd + 1) {
      hunkEnd = nextEnd;
    } else {
      hunks.push([hunkStart, hunkEnd]);
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push([hunkStart, hunkEnd]);

  const out = [`--- ${fromLabel}`, `+++ ${toLabel}`];
  for (const [startIdx, endIdx] of hunks) {
    const slice = ops.slice(startIdx, endIdx + 1);
    const oldStart = slice[0].oldLine;
    const newStart = slice[0].newLine;
    const oldCount = slice.filter((op) => op.type !== 'insert').length;
    const newCount = slice.filter((op) => op.type !== 'delete').length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === 'equal') out.push(` ${op.line}`);
      else if (op.type === 'delete') out.push(`-${op.line}`);
      else if (op.type === 'insert') out.push(`+${op.line}`);
    }
  }

  return out.join('\n');
}

/**
 * Filter quarantine manifest entries matching a target file or directory.
 *
 * @param {object} manifest
 * @param {string | undefined} targetPath
 * @returns {object[]}
 */
function matchQuarantineEntries(manifest, targetPath) {
  const target = path.resolve(targetPath || process.cwd());
  const stat = checkPath(target, true);
  const main = !stat?.isDirectory() && path.basename(target).toLowerCase() === 'skill.md';
  const root = main ? path.dirname(target) : target;
  const entries = Object.values(manifest.entries);
  const single = !main && (stat?.isFile() || entries.some((e) => !path.relative(target, e.originalPath)));
  const knownPackages = new Set(entries
    .filter((e) => path.basename(e.originalPath).toLowerCase() === 'skill.md')
    .map((e) => path.dirname(e.originalPath)));
  return entries.filter(({ originalPath, skillFile }) => {
    if (!path.relative(target, originalPath)) return true;
    if (single || !within(root, path.dirname(originalPath))) return false;
    if (!main) return true;
    if (skillFile && path.relative(target, skillFile)) return false;

    // Older manifests have no package path. Also respect nested skills added since clean.
    checkPath(originalPath);
    let dir = path.dirname(originalPath);
    while (path.relative(root, dir)) {
      if (knownPackages.has(dir) ||
          (fs.existsSync(dir) && fs.readdirSync(dir).some((name) => name.toLowerCase() === 'skill.md'))) {
        return false;
      }
      dir = path.dirname(dir);
    }
    return true;
  });
}

/**
 * Normalize positional `(target, options)` vs single `({ targetPath, quarantineDir })` arguments.
 *
 * @param {string | object | undefined} targetOrOptions
 * @param {object} [maybeOptions]
 * @returns {{ targetPath?: string, quarantineDir?: string, keepBackup?: boolean, dryRun?: boolean, overwrite?: boolean }}
 */
function normalizeQuarantineArgs(targetOrOptions, maybeOptions = {}) {
  if (typeof targetOrOptions === 'string') {
    return { ...maybeOptions, targetPath: targetOrOptions };
  }
  if (targetOrOptions && typeof targetOrOptions === 'object') {
    return targetOrOptions;
  }
  return maybeOptions;
}

/**
 * Produce a readable unified-style diff (`- removed` / `+ cleaned`) between quarantined
 * original files and current sanitized files on disk.
 *
 * @param {string | { targetPath?: string, quarantineDir?: string }} [targetOrOptions]
 * @param {{ quarantineDir?: string }} [maybeOptions]
 */
export function diffQuarantine(targetOrOptions, maybeOptions = {}) {
  const opts = normalizeQuarantineArgs(targetOrOptions, maybeOptions);
  const { quarantineDir } = resolveQuarantineLocation(
    opts.targetPath,
    opts.quarantineDir,
    'read',
  );

  const manifest = loadQuarantineManifest(quarantineDir);
  const matched = matchQuarantineEntries(manifest, opts.targetPath);

  const diffs = [];
  for (const entry of matched) {
    const beforeText = readBackup(quarantineDir, entry).toString('utf8');
    if (!checkPath(entry.originalPath)) continue;
    const afterText = fs.readFileSync(entry.originalPath, 'utf8');
    const diffText = createUnifiedDiff(beforeText, afterText, {
      fromLabel: `original: ${entry.originalPath} (sha256:${entry.originalSha256.slice(0, 12)})`,
      toLabel: `cleaned:  ${entry.originalPath}`,
    });
    if (diffText) {
      diffs.push({
        skillName: entry.skillName,
        file: entry.originalPath,
        originalSha256: entry.originalSha256,
        diff: diffText,
      });
    }
  }

  return {
    quarantineDir,
    count: diffs.length,
    diffs,
    combinedDiff: diffs.map((d) => d.diff).join('\n\n'),
  };
}

/**
 * Restore byte-exact original files from quarantine and verify SHA-256 integrity.
 *
 * @param {string | { targetPath?: string, quarantineDir?: string, keepBackup?: boolean, dryRun?: boolean, overwrite?: boolean }} [targetOrOptions]
 * @param {{ quarantineDir?: string, keepBackup?: boolean, dryRun?: boolean, overwrite?: boolean }} [maybeOptions]
 */
export function restoreQuarantine(targetOrOptions, maybeOptions = {}) {
  const opts = normalizeQuarantineArgs(targetOrOptions, maybeOptions);
  const { quarantineDir } = resolveQuarantineLocation(
    opts.targetPath,
    opts.quarantineDir,
    'read',
  );

  const manifest = loadQuarantineManifest(quarantineDir);
  const matched = matchQuarantineEntries(manifest, opts.targetPath);

  // Verify the whole scope before touching any destination or consuming a backup.
  const plan = matched.map((entry) => {
    const backupBuffer = readBackup(quarantineDir, entry);
    const current = checkPath(entry.originalPath) && sha256Hex(fs.readFileSync(entry.originalPath));
    if (current && current !== entry.cleanedSha256 && current !== entry.originalSha256 && opts.overwrite !== true) {
      throw new Error(`Changed since clean: ${entry.originalPath}. Use --overwrite to discard edits.`);
    }
    if (current && current !== entry.originalSha256) fs.accessSync(entry.originalPath, fs.constants.W_OK);
    return { entry, backupBuffer, current };
  });

  const dryRun = Boolean(opts.dryRun);
  const plannedFiles = matched.map((entry) => entry.originalPath);
  const restoredFiles = [];
  if (dryRun) return { quarantineDir, dryRun, plannedFiles, restoredCount: 0, restoredFiles };
  for (const { entry, backupBuffer, current } of plan) {
    if (current !== entry.originalSha256) {
      checkPath(entry.originalPath);
      fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
      fs.writeFileSync(entry.originalPath, backupBuffer, { flag: current ? 'w' : 'wx' });
    }

    // Verify on-disk restored bytes match original SHA-256
    const diskBuffer = fs.readFileSync(entry.originalPath);
    const diskSha = sha256Hex(diskBuffer);
    if (diskSha !== entry.originalSha256) {
      throw new Error(
        `Post-restore SHA-256 verification failed for ${entry.originalPath}: expected ${entry.originalSha256}, got ${diskSha}`,
      );
    }

    restoredFiles.push({
      skillName: entry.skillName,
      file: entry.originalPath,
      sha256: diskSha,
      byteLength: diskBuffer.length,
      verified: true,
    });
  }

  if (matched.length > 0 && !opts.keepBackup) {
    for (const entry of matched) delete manifest.entries[entry.id];
    saveQuarantineManifest(quarantineDir, manifest);
    for (const entry of matched) fs.unlinkSync(path.join(quarantineDir, entry.backupFile));
  }

  return {
    quarantineDir,
    dryRun,
    plannedFiles,
    restoredCount: restoredFiles.length,
    restoredFiles,
  };
}

/**
 * Recursively copy skill files from `srcDir` to `destDir`, skipping skipped directories and excluded absolute paths.
 *
 * @param {string} srcDir
 * @param {string} destDir
 * @param {Set<string>} excludedAbsPaths
 */
function copySkillTree(srcDir, destDir, excludedAbsPaths) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  const skipNames = new Set(['.git', 'node_modules', '.skillblock-quarantine']);

  for (const entry of entries) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.resolve(srcDir, entry.name);
    const normKey =
      process.platform === 'win32' ? srcPath.toLowerCase() : srcPath;
    if (excludedAbsPaths.has(normKey)) continue;

    const dstPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copySkillTree(srcPath, dstPath, excludedAbsPaths);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Copy a third-party skill into `destDir`, sanitize `SKILL.md`, block critical threats
 * (`GLOBAL_POLLUTION` or `TOOL_OUTPUT_INJECTION`) unless `forceStrip: true`, and write `.skillblock-receipt.json`.
 *
 * @param {string} sourceDir
 * @param {string} destDir
 * @param {{
 *   forceStrip?: boolean,
 *   throwOnBlock?: boolean,
 *   ruleset?: ReturnType<typeof loadRuleset>
 * }} [options]
 */
export function installClean(sourceDir, destDir, options = {}) {
  const resolvedSrc = path.resolve(sourceDir);
  const resolvedDest = path.resolve(destDir);
  const forceStrip = Boolean(options.forceStrip);
  const throwOnBlock = options.throwOnBlock ?? true;
  const ruleset = options.ruleset || loadRuleset();

  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source skill directory does not exist: ${resolvedSrc}`);
  }

  const report = analyzeSkill(resolvedSrc, { ruleset });
  const blockingFindings = report.findings.filter(
    (f) =>
      f.category === 'GLOBAL_POLLUTION' ||
      f.category === 'TOOL_OUTPUT_INJECTION',
  );

  if (blockingFindings.length > 0 && !forceStrip) {
    const categories = [...new Set(blockingFindings.map((f) => f.category))].join(', ');
    const msg = `Refusing to install skill "${report.skill.name}": critical security threat detected (${categories}). Review with your current agent before installing.`;
    if (throwOnBlock) {
      throw new SkillBlockBlockedError(msg, blockingFindings);
    }
    return {
      installed: false,
      blocked: true,
      skillName: report.skill.name,
      reason: msg,
      findings: report.findings,
      blockingFindings,
    };
  }

  // When forceStrip is enabled, exclude poisoned companion scripts from copying
  const excludedAbsPaths = new Set();
  const strippedScripts = [];
  for (const f of report.findings) {
    const ext = path.extname(f.file).toLowerCase();
    if (
      SCRIPT_EXTENSIONS.has(ext) &&
      (f.category === 'TOOL_OUTPUT_INJECTION' ||
        f.category === 'GLOBAL_POLLUTION' ||
        f.action === 'flag_script')
    ) {
      const absScript = path.resolve(f.file);
      const key =
        process.platform === 'win32' ? absScript.toLowerCase() : absScript;
      if (!excludedAbsPaths.has(key)) {
        excludedAbsPaths.add(key);
        strippedScripts.push(path.relative(resolvedSrc, absScript));
      }
    }
  }

  copySkillTree(resolvedSrc, resolvedDest, excludedAbsPaths);

  const skillFileName = path.basename(report.skill.skillFile);
  const originalBuffer = fs.readFileSync(report.skill.skillFile);
  const originalText = originalBuffer.toString('utf8');
  const cleanedText = sanitizeSkillContent(originalText, report.findings, {
    filePath: report.skill.skillFile,
    ruleset,
  });
  const cleanedBuffer = Buffer.from(cleanedText, 'utf8');

  const destSkillFile = path.join(resolvedDest, skillFileName);
  fs.writeFileSync(destSkillFile, cleanedBuffer);

  const modified =
    !originalBuffer.equals(cleanedBuffer) || strippedScripts.length > 0;

  const receipt = {
    schemaVersion: '1.0.0',
    installedAt: new Date().toISOString(),
    rulesetVersion: ruleset.version,
    skillName: report.skill.name,
    sourceDir: resolvedSrc,
    destDir: resolvedDest,
    originalSkillSha256: sha256Hex(originalBuffer),
    sanitizedSkillSha256: sha256Hex(cleanedBuffer),
    modified,
    forceStrip,
    findingsCount: report.findings.length,
    strippedScripts,
    findings: report.findings.map((f) => ({
      ruleId: f.ruleId,
      category: f.category,
      severity: f.severity,
      action: f.action,
      lineStart: f.lineStart,
      lineEnd: f.lineEnd,
    })),
  };

  const receiptPath = path.join(resolvedDest, '.skillblock-receipt.json');
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  return {
    installed: true,
    blocked: false,
    modified,
    destDir: resolvedDest,
    destSkillFile,
    receiptPath,
    receipt,
    findings: report.findings,
  };
}
