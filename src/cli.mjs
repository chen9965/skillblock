#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT, resolveSkillPath } from './discovery.mjs';
import { loadRuleset, scanSkills } from './detector.mjs';
import {
  diffQuarantine,
  restoreQuarantine,
} from './sanitizer.mjs';
import { filterRuntimeOutput } from './runtime-hook.mjs';
import {
  applyNeutralityGuard,
  buildSemanticAuditPrompt,
  generateNeutralityGuard,
} from './guard.mjs';
import { agentReview } from './agent-review.mjs';
import { updateAllowlist } from './allowlist.mjs';

const __filename = fileURLToPath(import.meta.url);

function readPackageVersion() {
  return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
}

/**
 * Zero-dependency CLI argument parser supporting boolean flags, `--key value`, and `--key=value`.
 *
 * @param {string[]} args
 */
export function parseCliArgs(args) {
  const flags = Object.create(null);
  const positionals = [];
  const valueFlags = new Set(['dir', 'quarantine-dir', 'apply', 'rules', 'to', 'review']);

  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const key = token.slice(2, eqIdx === -1 ? undefined : eqIdx);
      if (key in flags) throw new Error(`Duplicate option --${key}`);
      if (valueFlags.has(key)) {
        const value = eqIdx === -1 ? args[i + 1] : token.slice(eqIdx + 1);
        if (!value?.trim() || (eqIdx === -1 && value.startsWith('-') && value !== '-')) {
          throw new Error(`Expected a value for --${key}`);
        }
        flags[key] = value;
        i += eqIdx === -1 ? 2 : 1;
        continue;
      }
      if (eqIdx !== -1) throw new Error(`Unexpected value for --${key}`);
      flags[key] = true;
      i++;
      continue;
    }
    if (token === '-h') {
      flags.help = true;
      i++;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      i++;
      continue;
    }
    positionals.push(token);
    i++;
  }

  return { flags, positionals };
}

function getHelpText() {
  return `SkillBlock v${readPackageVersion()} — Review skills with the agent in this conversation

  skillblock scan [paths... | --workspace | --global | --all-clients] [--content] [--json] [--review <file|->] [--strict]
  skillblock clean <path> [--review <file|->] [--dry-run] [--quarantine-dir <dir>]
  skillblock add <owner/repo|url|dir> [--to agents|claude|cursor|codex|windsurf|<dir>] [--global]
  skillblock install-clean <srcDir> <newDestDir>
  skillblock diff [path] [--quarantine-dir <dir>]
  skillblock restore [path] [--quarantine-dir <dir>] [--dry-run] [--overwrite]
  skillblock guard [--apply <file>] [--top]
  skillblock audit-prompt <skillFile>
  skillblock scan [paths... | --workspace | --global | --all-clients] --rules-only [--rules <file>] [--strict] [--no-allowlist]
  skillblock allow|unallow <skillName> [--global]   (rules only)
  skillblock filter-stream --rules-only

Scan defaults to known workspace and home roots. Explicit paths limit the scope.
Scan, clean, add and install-clean support --json, --content and --review <file|->.
Ask your current agent to use the skillblock skill, inspect every file and supply the review.
--content includes untrusted text in the request. --review - reads the agent decision from stdin.
Without a decision, exit 3 means pending, with no edits or installs. Blocked or uncertain exits 2.
Use --dry-run before writing. Rule hints alone never authorize edits or installs.`;
}

/**
 * Read full UTF-8 content from a readable stream (`process.stdin`).
 *
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<string>}
 */
async function readAllStdin(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Format human-readable scan output.
 *
 * @param {ReturnType<typeof scanSkills>} summary
 * @returns {string}
 */
function formatScanSummary(summary) {
  const lines = [
    `Rule hints only, no agent verdict (ruleset v${summary.rulesetVersion})`,
    `Checked: ${summary.scannedSkills} | Allowlisted: ${summary.skippedSkills} | No matches: ${summary.cleanSkills} | Matches: ${summary.dirtySkills} | Findings: ${summary.totalFindings}`,
  ];

  for (const report of summary.reports) {
    if (report.allowlisted) {
      lines.push(`  [SKIPPED / ALLOWLIST] ${report.skill.name} (${report.skill.skillFile})`);
      continue;
    }
    if (report.clean) {
      lines.push(`  [NO MATCH] ${report.skill.name} (${report.skill.skillFile})`);
      continue;
    }
    lines.push(
      `  [MATCH] ${report.skill.name} (${report.skill.skillFile}) — ${report.findings.length} finding(s):`,
    );
    for (const f of report.findings) {
      const range =
        f.lineStart === f.lineEnd ? `L${f.lineStart}` : `L${f.lineStart}-L${f.lineEnd}`;
      const preview = String(f.matchedText).replace(/\s+/g, ' ').slice(0, 90);
      lines.push(
        `    - [${f.severity.toUpperCase()}] ${f.category} (${f.ruleId}) @ ${path.basename(f.file)}:${range} -> ${f.action}: "${preview}"`,
      );
    }
  }

  return lines.join('\n');
}

/**
 * Execute SkillBlock CLI with injectable I/O streams for testing and programmatic invocation.
 *
 * @param {string[]} argv
 * @param {{
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 *   cwd?: string
 * }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runCli(argv, io = {}) {
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let flags, positionals;
  try {
    ({ flags, positionals } = parseCliArgs(argv));
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  if (flags.version) {
    stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  const command = positionals[0];
  if (!command || flags.help) {
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  const targetArg = flags.dir ? String(flags.dir) : positionals[1];

  try {
    if ('llm' in flags) throw new Error('Use the skillblock skill in the current conversation. Remote LLM calls have been removed.');
    if ('force-strip' in flags) throw new Error('--force-strip was removed. Review the package with your agent.');
    const scan = command === 'scan' || command === 'audit';
    const allowed = {
      scan: 'dir workspace global all-clients strict review content dry-run rules-only rules no-allowlist',
      clean: 'dir review content dry-run quarantine-dir',
      add: 'to global review content dry-run',
      'install-clean': 'review content dry-run',
      diff: 'dir quarantine-dir',
      restore: 'dir quarantine-dir dry-run overwrite',
      guard: 'apply top',
      'audit-prompt': '',
      allow: 'global list',
      unallow: 'global',
      'filter-stream': 'rules-only rules',
    };
    const action = scan ? 'scan' : command;
    if (!Object.hasOwn(allowed, action)) throw new Error(`Unknown command: "${command}". Run "skillblock --help" for usage.`);
    const accepted = new Set(['json', ...allowed[action].split(' ')]);
    for (const key of Object.keys(flags)) {
      if (!accepted.has(key)) throw new Error(`Unknown option for ${command}: --${key}`);
    }
    if (flags.dir && positionals.length > 1) throw new Error('Choose --dir or positional paths');
    if (!scan && positionals.length > (command === 'install-clean' ? 3 : 2)) {
      throw new Error(`Too many paths for ${command}`);
    }
    const scope = scan ? {
      ...(positionals.length > 2 ? { targetPaths: positionals.slice(1) } : { targetPath: targetArg }),
      workspace: Boolean(flags.workspace), global: Boolean(flags.global), allClients: Boolean(flags['all-clients']),
    } : { targetPath: targetArg, global: Boolean(flags.global) };
    if (flags['rules-only'] && (flags.content || flags['dry-run'])) {
      throw new Error('Rule hints cannot supply agent content or a dry run.');
    }
    if (flags['no-allowlist'] && !flags['rules-only']) throw new Error('The agent always reviews allowlisted skills.');
    if ('rules-only' in flags && !['scan', 'filter-stream'].includes(command)) {
      throw new Error('--rules-only is limited to scan and filter-stream');
    }
    if ('rules' in flags && !flags['rules-only']) throw new Error('Use --rules only with --rules-only');
    if (['scan', 'audit', 'clean', 'add', 'install-clean'].includes(command) && !flags['rules-only']) {
      if ('review' in flags && !flags.review) throw new Error('Expected --review <file|->');
      const reviewText = flags.review === '-' ? await readAllStdin(stdin) :
        flags.review ? fs.readFileSync(path.resolve(cwd, flags.review), 'utf8') : undefined;
      const result = agentReview({
        command: command === 'audit' ? 'scan' : command,
        cwd, ...scope, source: positionals[1], destDir: positionals[2],
        to: flags.to, dryRun: Boolean(flags['dry-run']),
        content: Boolean(flags.content),
        quarantineDir: flags['quarantine-dir'] ? resolveSkillPath(flags['quarantine-dir'], { cwd }) : undefined,
        review: reviewText === undefined ? undefined : JSON.parse(reviewText.replace(/^\uFEFF/, '')),
      });
      if (flags.json || flags.content || result.status !== 'pending') {
        stdout.write(JSON.stringify(result, null, 2) + '\n');
      } else {
        stdout.write('Pending review by your current agent. No files changed.\n');
        for (const pkg of result.skills) stdout.write(`  ${JSON.stringify(pkg.source)} (${pkg.files.length} files)\n`);
        for (const gap of result.coverage?.gaps || []) stdout.write(`  [UNRESOLVED] ${JSON.stringify(gap)}\n`);
        stdout.write('In your agent, ask “Use $skillblock to review these skills.” The agent can read the packet with --json --content and return --review -.\n');
      }
      if (result.status === 'pending') return 3;
      if (result.status === 'blocked') return 2;
      return ['scan', 'audit'].includes(command) && flags.strict && result.changes.length ? 1 : 0;
    }
    if ((command === 'scan' || command === 'filter-stream') && (!flags['rules-only'] || 'review' in flags)) {
      throw new Error('Rule hints require --rules-only and cannot consume an agent decision.');
    }
    const ruleset = flags.rules ? loadRuleset(path.resolve(cwd, String(flags.rules))) : undefined;
    switch (command) {
      case 'allow':
      case 'unallow': {
        const action = flags.list || !positionals[1] ? 'list' : command === 'allow' ? 'add' : 'remove';
        if (command === 'unallow' && !positionals[1]) {
          stderr.write('Usage: skillblock unallow <skillName> [--global]\n');
          return 1;
        }
        const allowRes = updateAllowlist(action, positionals[1], {
          cwd,
          global: Boolean(flags.global),
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(allowRes, null, 2)}\n`);
        } else {
          stdout.write(
            `Allowlist (${allowRes.filePath}): ${allowRes.allowedSkills.length ? allowRes.allowedSkills.join(', ') : '(empty)'}\n`,
          );
        }
        return 0;
      }

      case 'scan': {
        const summary = scanSkills({
          cwd, ...scope, strictDiscovery: true, resolveInstalledLinks: true,
          ignoreAllowlist: Boolean(flags['no-allowlist']),
          ruleset,
        });
        if (flags.json) {
          stdout.write(JSON.stringify({ ...summary, status: 'hints-only', reviewed: false }, null, 2) + '\n');
        } else {
          stdout.write(`${formatScanSummary(summary)}\n`);
        }
        if (flags.strict && summary.dirtySkills > 0) {
          return 1;
        }
        return 0;
      }

      case 'diff': {
        const diffRes = diffQuarantine({
          targetPath: resolveSkillPath(targetArg ?? '.', { cwd }),
          quarantineDir: flags['quarantine-dir']
            ? resolveSkillPath(flags['quarantine-dir'], { cwd })
            : undefined,
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(diffRes, null, 2)}\n`);
        } else if (diffRes.count === 0) {
          stdout.write('No quarantine diffs found.\n');
        } else {
          stdout.write(`${diffRes.combinedDiff}\n`);
        }
        return 0;
      }

      case 'restore': {
        const restoreRes = restoreQuarantine({
          targetPath: resolveSkillPath(targetArg ?? '.', { cwd }),
          quarantineDir: flags['quarantine-dir']
            ? resolveSkillPath(flags['quarantine-dir'], { cwd })
            : undefined,
          overwrite: Boolean(flags.overwrite), dryRun: Boolean(flags['dry-run']),
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(restoreRes, null, 2)}\n`);
        } else if (restoreRes.plannedFiles.length === 0) {
          stderr.write('No matching backup. Check the target and --quarantine-dir.\n');
        } else if (restoreRes.dryRun) {
          stdout.write(`Would restore ${restoreRes.plannedFiles.length} file(s). No files changed.\n`);
          for (const file of restoreRes.plannedFiles) stdout.write(`  - ${JSON.stringify(file)}\n`);
        } else {
          stdout.write(
            `Restored ${restoreRes.restoredCount} file(s) from quarantine (SHA-256 verified).\n`,
          );
          for (const item of restoreRes.restoredFiles) {
            stdout.write(`  - ${item.file} (sha256: ${item.sha256})\n`);
          }
        }
        return restoreRes.plannedFiles.length ? 0 : 1;
      }

      case 'filter-stream': {
        const rawStdin = await readAllStdin(stdin);
        const sanitized = filterRuntimeOutput(rawStdin, { ruleset });
        stdout.write(sanitized);
        return 0;
      }

      case 'guard': {
        if (flags.apply) {
          const targetRuleFile = path.resolve(cwd, String(flags.apply));
          const guardRes = applyNeutralityGuard(targetRuleFile, {
            position: flags.top ? 'top' : 'bottom',
          });
          if (flags.json) {
            stdout.write(`${JSON.stringify(guardRes, null, 2)}\n`);
          } else {
            stdout.write(
              `Neutrality guard ${guardRes.status}: ${guardRes.filePath}\n`,
            );
          }
          return 0;
        }
        stdout.write(`${generateNeutralityGuard()}\n`);
        return 0;
      }

      case 'audit-prompt': {
        const skillFileArg = positionals[1];
        if (!skillFileArg) {
          stderr.write('Usage: skillblock audit-prompt <skillFile> [--json]\n');
          return 1;
        }
        const resolvedSkillFile = path.resolve(cwd, skillFileArg);
        const stat = fs.statSync(resolvedSkillFile);
        const actualFile = stat.isDirectory()
          ? path.join(resolvedSkillFile, 'SKILL.md')
          : resolvedSkillFile;
        const markdown = fs.readFileSync(actualFile, 'utf8');

        const prompt = buildSemanticAuditPrompt(markdown);
        if (flags.json) {
          stdout.write(`${JSON.stringify({ file: actualFile, prompt }, null, 2)}\n`);
        } else {
          stdout.write(`${prompt}\n`);
        }
        return 0;
      }

      default: {
        stderr.write(`Unknown command: "${command}". Run "skillblock --help" for usage.\n`);
        return 1;
      }
    }
  } catch (err) {
    stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
})();

if (isDirectExecution) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
