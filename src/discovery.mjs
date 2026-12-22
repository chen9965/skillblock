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
    // Indented delimiters can be part of a YAML block scalar.
    const t = lines[i].trimEnd();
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
 * @param {{ cwd?: string, homeDir?: string, codexHome?: string, includeWorkspace?: boolean, includeHome?: boolean }} [options]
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
    // Codex also discovers .agents/skills up to the nearest Git root.
    // Don't include arbitrary ancestors when running outside a repository.
    let root = cwd;
    while (!fs.existsSync(path.join(root, '.git')) && root !== path.dirname(root)) {
      root = path.dirname(root);
    }
    if (fs.existsSync(path.join(root, '.git'))) {
      for (let dir = cwd; dir !== root; dir = path.dirname(dir)) {
        candidates.push(path.join(path.dirname(dir), '.agents', 'skills'));
      }
    }
  }

  if (includeHome) {
    candidates.push(
      path.join(homeDir, '.agents', 'skills'),
      path.join(homeDir, '.claude', 'skills'),
      path.join(homeDir, '.cursor', 'skills'),
      path.join(homeDir, '.codex', 'skills'),
      path.join(homeDir, '.windsurf', 'skills'),
    );
    const codexHome = options.codexHome ?? (options.homeDir ? undefined : process.env.CODEX_HOME);
    if (codexHome) candidates.push(path.resolve(cwd, codexHome, 'skills'));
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

// Only expand a leading home marker. Never evaluate shell expressions.
export function resolveSkillPath(input, options = {}) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Expected a non-empty skill path');
  const home = options.homeDir || os.homedir();
  const expanded = input.replace(/^(?:~|%USERPROFILE%)(?=[\\/]|$)/i, () => home);
  return path.resolve(options.cwd || process.cwd(), expanded);
}

function discoveryRoots(options) {
  if (options.targetPath != null && options.targetPaths) throw new Error('Specify targetPath or targetPaths');
  const paths = options.targetPaths ?? (options.targetPath != null ? [options.targetPath] : []);
  if (!Array.isArray(paths) || (options.targetPaths && !paths.length)) {
    throw new Error('Expected one or more target paths');
  }
  if ([paths.length, options.workspace, options.global, options.allClients].filter(Boolean).length > 1) {
    throw new Error('Choose explicit paths, --workspace, --global or --all-clients separately');
  }
  if (paths.length) return [...new Set(paths.map((p) => resolveSkillPath(p, options)))];
  return getClientSkillLocations({
    ...options, includeWorkspace: !options.global, includeHome: !options.workspace,
  });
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
 *   targetPaths?: string[],
 *   workspace?: boolean,
 *   global?: boolean,
 *   coverage?: {roots: object[], gaps: object[]},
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

  const roots = discoveryRoots(options);
  const explicit = Boolean(options.targetPath || options.targetPaths);
  const discovered = new Map();
  const { coverage } = options;
  const keyOf = (file) => process.platform === 'win32' ? file.toLowerCase() : file;
  const known = options.resolveInstalledLinks && explicit
    ? new Set(getClientSkillLocations(options).map(keyOf)) : new Set();
  let matches = 0;

  function problem(source, error) {
    if (coverage) coverage.gaps.push({ source, reason: error.message });
    else if (options.strictDiscovery) throw error;
  }

  function register(dir, name) {
    matches++;
    const real = options.resolveInstalledLinks ? fs.realpathSync(dir) : path.resolve(dir);
    const key = keyOf(path.join(real, name));
    if (!discovered.has(key)) discovered.set(key, loadSkillMetadata(real, name));
    if (coverage) {
      const skill = discovered.get(key);
      skill.locations ??= [];
      if (!skill.locations.includes(dir)) skill.locations.push(dir);
    }
  }

  function walk(dirPath, depth, allowFixtures, followClientLinks) {
    if (depth > maxDepth) {
      problem(dirPath, new Error(`Skill discovery depth exceeded at ${dirPath}`));
      return;
    }
    if (ALWAYS_SKIP_DIRS.has(path.basename(dirPath))) return;
    if (!allowFixtures && (isSubPathOrEqual(dirPath, ownRulesDir) || isSubPathOrEqual(dirPath, ownTestsDir))) return;

    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      problem(dirPath, err);
      return;
    }

    const skillEntry = entries.find(
      (e) => e.isFile() && e.name.toLowerCase() === 'skill.md',
    );

    if (skillEntry) {
      try { register(dirPath, skillEntry.name); }
      catch (err) { problem(dirPath, err); }
    }

    for (const entry of entries) {
      // Clients often link each installed package into one or more skills roots.
      // Resolve only top-level client links for read-only inventory.
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
      const child = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        if (followClientLinks && !skillEntry && depth === 0) {
          try {
            const main = fs.readdirSync(child, { withFileTypes: true })
              .find((e) => e.isFile() && e.name.toLowerCase() === 'skill.md');
            if (!main) throw new Error('Linked entry is not a skill directory');
            walk(child, 1, allowFixtures, false);
          } catch (err) { problem(child, err); }
        } else if (!skillEntry) {
          problem(child, new Error('Skipped link outside installed skill discovery. Specify the real package path.'));
        }
        continue;
      }
      if (!entry.isDirectory()) continue;
      walk(child, depth + 1, allowFixtures, false);
    }
  }

  for (const root of roots) {
    const record = { path: root, status: 'scanned' };
    coverage?.roots.push(record);
    const before = coverage?.gaps.length;
    const previousMatches = matches;
    try {
      const stat = fs.lstatSync(root);
      if (stat.isSymbolicLink() && !options.resolveInstalledLinks && options.strictDiscovery) {
        throw new Error('Use the real package directory for changes');
      }
      const isDirectory = stat.isDirectory() || (stat.isSymbolicLink() && fs.statSync(root).isDirectory());
      if (stat.isFile() && path.basename(root).toLowerCase() === 'skill.md') {
        // A case-insensitive filesystem can open "skill.md" even though the
        // package contains "SKILL.md". Evidence must use the on-disk spelling.
        const dir = path.dirname(root);
        const names = fs.readdirSync(dir);
        const name = names.includes(path.basename(root)) ? path.basename(root) :
          names.find((item) => item.toLowerCase() === 'skill.md');
        if (!name) throw new Error('Missing SKILL.md');
        register(dir, name);
      } else if (isDirectory) {
        const fixtures = options.includeFixtures || isSubPathOrEqual(root, ownTestsDir) || isSubPathOrEqual(root, ownRulesDir);
        walk(root, 0, fixtures, options.resolveInstalledLinks && (!explicit || known.has(keyOf(root))));
      } else {
        throw new Error('Expected a skill directory or SKILL.md');
      }
    } catch (err) {
      if (!explicit && err.code === 'ENOENT' && !fs.lstatSync(root, { throwIfNoEntry: false })) {
        record.status = 'absent';
        continue;
      }
      problem(root, err);
    }
    record.packages = matches - previousMatches;
    if (coverage && !record.packages && coverage.gaps.length === before && explicit) {
      problem(root, new Error('No SKILL.md found in this requested location'));
    }
    if (coverage && coverage.gaps.length > before) record.status = 'incomplete';
  }
  return [...discovered.values()].sort((a, b) => a.skillFile.localeCompare(b.skillFile));
}
