import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverSkills } from './discovery.mjs';
import { installClean } from './sanitizer.mjs';

const ALLOWLIST_FILENAME = '.skillblock-allowlist.json';

/**
 * Resolve the allowlist JSON file path (workspace-local by default, or `os.homedir()` when `global: true`).
 *
 * @param {{ cwd?: string, homeDir?: string, global?: boolean, allowlistPath?: string }} [options]
 * @returns {string}
 */
export function resolveAllowlistPath(options = {}) {
  if (options.allowlistPath) {
    return path.resolve(options.allowlistPath);
  }
  const base = options.global
    ? options.homeDir || os.homedir()
    : options.cwd || process.cwd();
  return path.join(base, ALLOWLIST_FILENAME);
}

/**
 * Load allowlisted skill names from workspace and home allowlists.
 *
 * @param {{ cwd?: string, homeDir?: string, allowlistPath?: string, ignoreAllowlist?: boolean }} [options]
 * @returns {Set<string>}
 */
export function loadAllowlist(options = {}) {
  if (options.ignoreAllowlist) {
    return new Set();
  }
  const candidates = options.allowlistPath
    ? [path.resolve(options.allowlistPath)]
    : [
        resolveAllowlistPath({ cwd: options.cwd, global: false }),
        resolveAllowlistPath({ homeDir: options.homeDir, global: true }),
      ];

  const allowed = new Set();
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const item of parsed.allowedSkills || []) {
        if (typeof item === 'string' && item.trim()) {
          allowed.add(item.trim().toLowerCase());
        }
      }
    } catch {
      // Ignore malformed allowlist file
    }
  }
  return allowed;
}

/**
 * Add or remove a skill name in the allowlist (mirrors uBlock Origin Trusted Sites).
 *
 * @param {'add' | 'remove' | 'list'} action
 * @param {string | undefined} skillName
 * @param {{ cwd?: string, homeDir?: string, global?: boolean, allowlistPath?: string }} [options]
 */
export function updateAllowlist(action, skillName, options = {}) {
  const filePath = resolveAllowlistPath(options);
  let entries = [];
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed.allowedSkills)) {
        entries = parsed.allowedSkills.map((s) => String(s).trim()).filter(Boolean);
      }
    } catch {
      entries = [];
    }
  }

  if (action === 'list') {
    return { filePath, allowedSkills: entries };
  }

  const normalized = String(skillName || '').trim();
  if (!normalized) {
    throw new Error('Skill name is required for allow/unallow.');
  }

  const map = new Map(entries.map((e) => [e.toLowerCase(), e]));
  if (action === 'add') {
    map.set(normalized.toLowerCase(), normalized);
  } else if (action === 'remove') {
    map.delete(normalized.toLowerCase());
  }

  const updated = [...map.values()].sort();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${JSON.stringify({ updatedAt: new Date().toISOString(), allowedSkills: updated }, null, 2)}\n`,
    'utf8',
  );
  return { filePath, allowedSkills: updated };
}

/**
 * Resolve destination skills root matching `npx skills add` client conventions.
 *
 * @param {{ to?: string, global?: boolean, cwd?: string, homeDir?: string }} [options]
 * @returns {string}
 */
export function resolveClientSkillsRoot(options = {}) {
  const cwd = options.cwd || process.cwd();
  const home = options.homeDir || os.homedir();
  const base = options.global ? home : cwd;
  const target = (options.to || 'agents').trim();

  const clientMap = {
    agents: path.join(base, '.agents', 'skills'),
    claude: path.join(base, '.claude', 'skills'),
    cursor: path.join(base, '.cursor', 'skills'),
    codex: path.join(base, '.codex', 'skills'),
    windsurf: path.join(base, '.windsurf', 'skills'),
  };

  if (Object.prototype.hasOwnProperty.call(clientMap, target.toLowerCase())) {
    return clientMap[target.toLowerCase()];
  }
  return path.resolve(cwd, target);
}

// Keep a temporary checkout alive only while the synchronous consumer reads it.
export function withSkillSource(sourceSpec, options, useSource) {
  const cwd = options.cwd || process.cwd();
  const localCandidate = path.resolve(cwd, sourceSpec);
  const isLocal = fs.existsSync(localCandidate);

  let tempCloneDir = null;
  let scanRoot = localCandidate;

  try {
    if (!isLocal) {
      const isGithubShorthand = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(sourceSpec);
      const isGitUrl = /^(https?:\/\/|git@|ssh:\/\/)/i.test(sourceSpec);
      if (!isGithubShorthand && !isGitUrl) {
        throw new Error(
          `Source "${sourceSpec}" is neither an existing local path nor a GitHub owner/repo or Git URL.`,
        );
      }
      const gitUrl = isGithubShorthand
        ? `https://github.com/${sourceSpec}.git`
        : sourceSpec;
      tempCloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillblock-add-'));
      execFileSync('git', ['clone', '--depth', '1', gitUrl, tempCloneDir], {
        stdio: 'pipe',
      });
      scanRoot = tempCloneDir;
    }

    return useSource(scanRoot, isLocal);
  } finally {
    if (tempCloneDir && fs.existsSync(tempCloneDir)) {
      fs.rmSync(tempCloneDir, { recursive: true, force: true });
    }
  }
}

export function installFolderName(skill, scanRoot) {
  const slug = skill.skillDir === scanRoot
    ? String(skill.frontmatter?.name || '').replace(/[^A-Za-z0-9_.-]/g, '-')
    : path.basename(skill.skillDir);
  if (!slug || /^\.+$/.test(slug) || /[\\/:\x00-\x1f]|[. ]$/.test(slug)) {
    throw new Error('Expected a skill name that identifies a child directory.');
  }
  return slug;
}

// Explicit legacy rules API. The CLI uses the current agent's review.
export function addCleanSkills(sourceSpec, options = {}) {
  const cwd = options.cwd || process.cwd();
  const destRoot = resolveClientSkillsRoot(options);
  return withSkillSource(sourceSpec, options, (scanRoot) => {
    const discovered = discoverSkills({
      targetPath: scanRoot,
      cwd,
      includeFixtures: true,
    });

    if (discovered.length === 0) {
      throw new Error(`No SKILL.md files found inside "${sourceSpec}".`);
    }

    fs.mkdirSync(destRoot, { recursive: true });
    const installed = [];
    for (const skill of discovered) {
      const skillDest = path.join(destRoot, installFolderName(skill, scanRoot));
      const res = installClean(skill.skillDir, skillDest, {
        forceStrip: options.forceStrip,
        ruleset: options.ruleset,
      });
      installed.push(res);
    }

    return {
      source: sourceSpec,
      destRoot,
      installedCount: installed.length,
      installed,
    };
  });
}
