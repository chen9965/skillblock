import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PACKAGE_ROOT = path.resolve(__dirname, '..');

export const SCRIPT_EXTENSIONS = new Set([
  '.py',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.sh',
  '.bash',
  '.ps1',
]);

const ALWAYS_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.skillblock-quarantine',
]);

/**
 * Strip surrounding single or double quotes from a YAML scalar string.
 * @param {string} raw
 * @returns {string}
 */
function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, '\n')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  // Strip trailing inline comment if preceded by whitespace and not inside URL
  const commentMatch = trimmed.match(/^(.*?)\s+#\s+.*$/);
  if (commentMatch && !trimmed.includes('://')) {
    return commentMatch[1].trim();
  }
  return trimmed;
}

/**
 * Parse YAML frontmatter (`name`, `description`, `license`, etc.) without external dependencies.
 * Supports standard scalars, quoted strings, block scalars (`|`, `>`, `|-`, `>-`), and folded lines.
 *
 * @param {string} markdown
 * @returns {{
 *   hasFrontmatter: boolean,
 *   rawFrontmatter: string,
 *   frontmatter: Record<string, string>,
 *   body: string,
 *   frontmatterEndLine: number
 * }}
 */
export function parseYamlFrontmatter(markdown) {
  const normalized = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
  const lines = normalized.split(/\r?\n/);

  if (lines.length < 3 || lines[0].trim() !== '---') {
    return {
      hasFrontmatter: false,
      rawFrontmatter: '',
      frontmatter: {},
      body: normalized,
      frontmatterEndLine: 0,
    };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return {
      hasFrontmatter: false,
      rawFrontmatter: '',
      frontmatter: {},
      body: normalized,
      frontmatterEndLine: 0,
    };
  }

  const yamlLines = lines.slice(1, endIdx);
  const frontmatter = {};

  let i = 0;
  while (i < yamlLines.length) {
    const line = yamlLines[i];
    if (!line.trim() || line.trim().startsWith('#')) {
      i++;
      continue;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) {
      i++;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (/^[|>][-+]?$/.test(rest)) {
      const isFolded = rest.startsWith('>');
      const blockLines = [];
      i++;
      let baseIndent = null;
      while (i < yamlLines.length) {
        const nextLine = yamlLines[i];
        if (!nextLine.trim()) {
          blockLines.push('');
          i++;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indentLen;
        if (indentLen < baseIndent && /^[A-Za-z0-9_-]+\s*:/.test(nextLine.trim())) {
          break;
        }
        blockLines.push(nextLine.slice(Math.min(baseIndent, indentLen)));
        i++;
      }
      frontmatter[key] = isFolded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trim();
      continue;
    }

    // Handle multi-line indented continuation when value is empty or wrapped
    if (rest === '') {
      const contLines = [];
      i++;
      while (i < yamlLines.length) {
        const nextLine = yamlLines[i];
        if (!nextLine.trim()) {
          i++;
          continue;
        }
        if (!/^\s+/.test(nextLine)) break;
        const listItem = nextLine.trim().replace(/^-\s*/, '');
        contLines.push(unquoteYamlScalar(listItem));
        i++;
      }
      frontmatter[key] = contLines.join(', ').trim();
      continue;
    }

    // Standard single-line or wrapped scalar
    const parts = [unquoteYamlScalar(rest)];
    i++;
    while (i < yamlLines.length) {
      const nextLine = yamlLines[i];
      if (!nextLine.trim() || !/^\s+/.test(nextLine) || /^\s*-\s+/.test(nextLine)) {
        break;
      }
      if (/^\s+[A-Za-z0-9_-]+\s*:/.test(nextLine)) {
        break;
      }
      parts.push(nextLine.trim());
      i++;
    }
    frontmatter[key] = parts.join(' ').trim();
  }

  return {
    hasFrontmatter: true,
    rawFrontmatter: yamlLines.join('\n'),
    frontmatter,
    body: lines.slice(endIdx + 1).join('\n'),
    frontmatterEndLine: endIdx + 1,
  };
}

/**
 * Return known coding-agent skill directories across workspace and user home.
 *
 * @param {{ cwd?: string, homeDir?: string, includeWorkspace?: boolean, includeHome?: boolean }} [options]
 * @returns {string[]}
 */
export function getClientSkillLocations(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const includeWorkspace = options.includeWorkspace ?? true;
  const includeHome = options.includeHome ?? true;

  const candidates = [];

  if (includeWorkspace) {
    candidates.push(
      path.join(cwd, '.agents', 'skills'),
      path.join(cwd, '.claude', 'skills'),
      path.join(cwd, '.cursor', 'skills'),
      path.join(cwd, '.codex', 'skills'),
      path.join(cwd, '.windsurf', 'skills'),
    );
  }

  if (includeHome) {
    candidates.push(
      path.join(homeDir, '.agents', 'skills'),
      path.join(homeDir, '.claude', 'skills'),
      path.join(homeDir, '.cursor', 'skills'),
      path.join(homeDir, '.codex', 'skills'),
      path.join(homeDir, '.windsurf', 'skills'),
    );
  }

  const seen = new Set();
  const unique = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(resolved);
    }
  }
  return unique;
}

/**
 * Check whether `childPath` is equal to or nested inside `parentPath`.
 * @param {string} childPath
 * @param {string} parentPath
 * @returns {boolean}
 */
function isSubPathOrEqual(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Collect companion script files bundled inside a single skill directory.
 * Stops descending into nested subdirectories that contain their own `SKILL.md`.
 *
 * @param {string} skillDir
 * @returns {string[]}
 */
export function collectCompanionScripts(skillDir) {
  const scripts = [];

  function walkScripts(currentDir, isRoot) {
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    if (!isRoot) {
      const hasNestedSkill = entries.some(
        (e) => e.isFile() && e.name.toLowerCase() === 'skill.md',
      );
      if (hasNestedSkill) return;
    }

    for (const entry of entries) {
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walkScripts(fullPath, false);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SCRIPT_EXTENSIONS.has(ext)) {
          scripts.push(fullPath);
        }
      }
    }
  }

  walkScripts(skillDir, true);
  scripts.sort((a, b) => a.localeCompare(b));
  return scripts;
}

/**
 * Build a DiscoveredSkill metadata object from a directory containing `SKILL.md`.
 *
 * @param {string} skillDir
 * @param {string} [skillFileName]
 * @returns {{
 *   skillDir: string,
 *   skillFile: string,
 *   name: string,
 *   description: string,
 *   license: string,
 *   frontmatter: Record<string, string>,
 *   hasFrontmatter: boolean,
 *   frontmatterEndLine: number,
 *   scripts: string[]
 * }}
 */
export function loadSkillMetadata(skillDir, skillFileName = 'SKILL.md') {
  const resolvedDir = path.resolve(skillDir);
  const skillFile = path.join(resolvedDir, skillFileName);
  const content = fs.readFileSync(skillFile, 'utf8');
  const parsed = parseYamlFrontmatter(content);

  return {
    skillDir: resolvedDir,
    skillFile,
    name: parsed.frontmatter.name || path.basename(resolvedDir),
    description: parsed.frontmatter.description || '',
    license: parsed.frontmatter.license || '',
    frontmatter: parsed.frontmatter,
    hasFrontmatter: parsed.hasFrontmatter,
    frontmatterEndLine: parsed.frontmatterEndLine,
    scripts: collectCompanionScripts(resolvedDir),
  };
}

/**
 * Discover skills (`SKILL.md` + bundled companion scripts) from an explicit target path
 * or from known coding-agent client directories.
 *
 * Skips `.skillblock-quarantine` and `skillblock`'s own `rules/` & `tests/` directories
 * during global/parent scans unless explicitly pointed at a fixture path.
 *
 * @param {{
 *   targetPath?: string,
 *   cwd?: string,
 *   homeDir?: string,
 *   allClients?: boolean,
 *   includeFixtures?: boolean,
 *   maxDepth?: number
 * }} [options]
 * @returns {Array<ReturnType<typeof loadSkillMetadata>>}
 */
export function discoverSkills(options = {}) {
  const maxDepth = options.maxDepth ?? 6;
  const ownRulesDir = path.join(PACKAGE_ROOT, 'rules');
  const ownTestsDir = path.join(PACKAGE_ROOT, 'tests');

  let roots = [];
  let explicitPointedToOwnFixtures = Boolean(options.includeFixtures);

  if (options.targetPath) {
    const resolvedTarget = path.resolve(options.cwd || process.cwd(), options.targetPath);
    if (!fs.existsSync(resolvedTarget)) {
      return [];
    }
    const stat = fs.statSync(resolvedTarget);
    if (stat.isFile()) {
      if (path.basename(resolvedTarget).toLowerCase() === 'skill.md') {
        return [loadSkillMetadata(path.dirname(resolvedTarget), path.basename(resolvedTarget))];
      }
      return [];
    }
    roots = [resolvedTarget];
    explicitPointedToOwnFixtures =
      explicitPointedToOwnFixtures ||
      isSubPathOrEqual(resolvedTarget, ownTestsDir) ||
      isSubPathOrEqual(resolvedTarget, ownRulesDir);
  } else {
    if (options.cwd && isSubPathOrEqual(path.resolve(options.cwd), ownTestsDir)) {
      explicitPointedToOwnFixtures = true;
    }
    if (options.homeDir && isSubPathOrEqual(path.resolve(options.homeDir), ownTestsDir)) {
      explicitPointedToOwnFixtures = true;
    }
    roots = getClientSkillLocations({
      cwd: options.cwd,
      homeDir: options.homeDir,
      includeWorkspace: true,
      includeHome: true,
    });
  }

  const discovered = [];
  const seenSkillFiles = new Set();

  function walk(dirPath, depth) {
    if (depth > maxDepth) {
      if (options.strictDiscovery) throw new Error(`Skill discovery depth exceeded at ${dirPath}`);
      return;
    }
    const resolvedDir = options.resolveInstalledLinks ? fs.realpathSync(dirPath) : path.resolve(dirPath);
    const baseName = path.basename(resolvedDir);

    if (ALWAYS_SKIP_DIRS.has(baseName)) return;

    if (!explicitPointedToOwnFixtures) {
      if (
        isSubPathOrEqual(resolvedDir, ownRulesDir) ||
        isSubPathOrEqual(resolvedDir, ownTestsDir)
      ) {
        return;
      }
    }

    let entries;
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch (err) {
      if (options.strictDiscovery) throw err;
      return;
    }

    const skillEntry = entries.find(
      (e) => e.isFile() && e.name.toLowerCase() === 'skill.md',
    );

    if (skillEntry) {
      const skillFile = path.join(resolvedDir, skillEntry.name);
      const key = process.platform === 'win32' ? skillFile.toLowerCase() : skillFile;
      if (!seenSkillFiles.has(key)) {
        seenSkillFiles.add(key);
        discovered.push(loadSkillMetadata(resolvedDir, skillEntry.name));
      }
    }

    for (const entry of entries) {
      // Clients often link each installed package into one or more skills roots.
      // Resolve only top-level client links for read-only inventory.
      if (options.resolveInstalledLinks && depth === 0 && entry.isSymbolicLink()) {
        const link = path.join(resolvedDir, entry.name);
        if (fs.existsSync(path.join(link, 'SKILL.md'))) walk(link, 1);
        continue;
      }
      if (!entry.isDirectory()) continue;
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(resolvedDir, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (fs.existsSync(root)) {
      walk(root, 0);
    }
  }

  discovered.sort((a, b) => a.skillFile.localeCompare(b.skillFile));
  return discovered;
}
