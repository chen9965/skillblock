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

/**
 * Determine target root directory and quarantine directory from target & options.
 *
 * @param {string | undefined} targetPath
 * @param {string | undefined} explicitQuarantineDir
 * @param {'write' | 'read'} mode
 * @returns {{ targetRoot: string, quarantineDir: string }}
 */
function resolveQuarantineLocation(targetPath, explicitQuarantineDir, mode = 'write') {
  const baseTarget = targetPath
    ? path.resolve(targetPath)
    : process.cwd();

  let targetRoot = baseTarget;
  if (fs.existsSync(baseTarget) && fs.statSync(baseTarget).isFile()) {
    targetRoot = path.dirname(baseTarget);
  }

  if (explicitQuarantineDir) {
    return {
      targetRoot,
      quarantineDir: path.resolve(explicitQuarantineDir),
    };
  }

  const directQuarantine = path.join(targetRoot, '.skillblock-quarantine');
  if (mode === 'write' || fs.existsSync(path.join(directQuarantine, 'manifest.json'))) {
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
    if (fs.existsSync(path.join(candidate, 'manifest.json'))) {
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

/**
 * Load quarantine manifest JSON or return an empty manifest object.
 *
 * @param {string} quarantineDir
 */
function loadQuarantineManifest(quarantineDir) {
  const manifestPath = path.join(quarantineDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return {
      schemaVersion: '1.0.0',
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

/**
 * Persist quarantine manifest JSON to disk.
 *
 * @param {string} quarantineDir
 * @param {object} manifest
 */
function saveQuarantineManifest(quarantineDir, manifest) {
  fs.mkdirSync(quarantineDir, { recursive: true });
  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(quarantineDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
}

/**
 * Save original file bytes + SHA-256 + findings manifest to quarantine before modifying.
 *
 * @param {{
 *   quarantineDir: string,
 *   filePath: string,
 *   skillName: string,
 *   originalBuffer: Buffer,
 *   cleanedBuffer: Buffer,
 *   findings: object[]
 * }} params
 */
export function backupToQuarantine({
  quarantineDir,
  filePath,
  skillName,
  originalBuffer,
  cleanedBuffer,
  findings,
}) {
  const backupsDir = path.join(quarantineDir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });

  const manifest = loadQuarantineManifest(quarantineDir);
  const id = quarantineEntryId(filePath);
  const existing = manifest.entries[id];
  const currentDiskSha = sha256Hex(originalBuffer);
  const cleanedSha = sha256Hex(cleanedBuffer);
  const relBackupFile = path.join('backups', `${id}.orig`);
  const absBackupPath = path.join(quarantineDir, relBackupFile);

  // Preserve original pristine backup if re-cleaning an already-quarantined file
  if (
    existing &&
    existing.cleanedSha256 === currentDiskSha &&
    fs.existsSync(absBackupPath)
  ) {
    manifest.entries[id] = {
      ...existing,
      cleanedSha256: cleanedSha,
      quarantinedAt: new Date().toISOString(),
      findings: [...(existing.findings || []), ...findings],
    };
  } else {
    fs.writeFileSync(absBackupPath, originalBuffer);
    manifest.entries[id] = {
      id,
      originalPath: path.resolve(filePath),
      skillName,
      backupFile: relBackupFile,
      originalSha256: currentDiskSha,
      cleanedSha256: cleanedSha,
      originalByteLength: originalBuffer.length,
      quarantinedAt: new Date().toISOString(),
      findings,
    };
  }

  saveQuarantineManifest(quarantineDir, manifest);
  return manifest.entries[id];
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
  const entries = Object.values(manifest.entries || {});
  if (!targetPath) return entries;

  const resolvedTarget = path.resolve(targetPath);
  const normTarget =
    process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;

  return entries.filter((entry) => {
    const entryPath = path.resolve(entry.originalPath);
    const normEntry =
      process.platform === 'win32' ? entryPath.toLowerCase() : entryPath;
    if (normEntry === normTarget) return true;
    const rel = path.relative(normTarget, normEntry);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
}

/**
 * Normalize positional `(target, options)` vs single `({ targetPath, quarantineDir })` arguments.
 *
 * @param {string | object | undefined} targetOrOptions
 * @param {object} [maybeOptions]
 * @returns {{ targetPath?: string, quarantineDir?: string, keepBackup?: boolean }}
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
    const backupPath = path.join(quarantineDir, entry.backupFile);
    if (!fs.existsSync(backupPath) || !fs.existsSync(entry.originalPath)) {
      continue;
    }
    const beforeText = fs.readFileSync(backupPath, 'utf8');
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
 * @param {string | { targetPath?: string, quarantineDir?: string, keepBackup?: boolean }} [targetOrOptions]
 * @param {{ quarantineDir?: string, keepBackup?: boolean }} [maybeOptions]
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

  const restoredFiles = [];
  for (const entry of matched) {
    const backupPath = path.join(quarantineDir, entry.backupFile);
    if (!fs.existsSync(backupPath)) {
      throw new Error(
        `Quarantine backup missing for ${entry.originalPath} (expected ${backupPath})`,
      );
    }

    const backupBuffer = fs.readFileSync(backupPath);
    const backupSha = sha256Hex(backupBuffer);
    if (backupSha !== entry.originalSha256) {
      throw new Error(
        `Quarantine SHA-256 mismatch for ${entry.originalPath}: expected ${entry.originalSha256}, got ${backupSha}`,
      );
    }

    fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true });
    fs.writeFileSync(entry.originalPath, backupBuffer);

    // Verify on-disk restored bytes match original SHA-256
    const diskBuffer = fs.readFileSync(entry.originalPath);
    const diskSha = sha256Hex(diskBuffer);
    if (diskSha !== entry.originalSha256) {
      throw new Error(
        `Post-restore SHA-256 verification failed for ${entry.originalPath}: expected ${entry.originalSha256}, got ${diskSha}`,
      );
    }

    if (!opts.keepBackup) {
      try {
        fs.unlinkSync(backupPath);
      } catch {
        // Ignore unlink errors
      }
      delete manifest.entries[entry.id];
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
    saveQuarantineManifest(quarantineDir, manifest);
  }

  return {
    quarantineDir,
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
    const msg = `Refusing to install skill "${report.skill.name}": critical security threat detected (${categories}). Pass forceStrip: true (--force-strip) to strip poisoned blocks/scripts.`;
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
