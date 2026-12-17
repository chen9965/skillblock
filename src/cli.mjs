#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT } from './discovery.mjs';
import { loadRuleset, scanSkills } from './detector.mjs';
import {
  SkillBlockBlockedError,
  cleanSkills,
  diffQuarantine,
  installClean,
  restoreQuarantine,
} from './sanitizer.mjs';
import { filterRuntimeOutput } from './runtime-hook.mjs';
import {
  applyNeutralityGuard,
  buildSemanticAuditPrompt,
  generateNeutralityGuard,
  runSemanticAuditWithLLM,
} from './guard.mjs';
import { addCleanSkills, updateAllowlist } from './allowlist.mjs';

const __filename = fileURLToPath(import.meta.url);

function readPackageVersion() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'),
    );
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

/**
 * Zero-dependency CLI argument parser supporting boolean flags, `--key value`, and `--key=value`.
 *
 * @param {string[]} args
 */
export function parseCliArgs(args) {
  const flags = {};
  const positionals = [];
  const valueFlags = new Set(['dir', 'quarantine-dir', 'apply', 'rules', 'to']);

  let i = 0;
  while (i < args.length) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        flags[key] = val;
        i++;
        continue;
      }
      const key = token.slice(2);
      if (valueFlags.has(key)) {
        flags[key] = args[i + 1] ?? '';
        i += 2;
        continue;
      }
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
  return `skillblock v${readPackageVersion()} — uBlock Origin + SponsorBlock for AI Agent Skills

Usage:
  skillblock add <owner/repo|url|dir> [--to agents|claude|cursor|codex|<dir>] [--global] [--force-strip]
  skillblock scan [path] [--dir <path>] [--all-clients] [--strict] [--json]
  skillblock clean [path] [--dir <path>] [--dry-run] [--quarantine-dir <dir>] [--json]
  skillblock diff [path] [--dir <path>] [--quarantine-dir <dir>]
  skillblock restore [path] [--dir <path>] [--quarantine-dir <dir>] [--json]
  skillblock allow [skillName] [--list] [--global]
  skillblock unallow <skillName> [--global]
  skillblock install-clean <srcDir> <destDir> [--force-strip] [--json]
  skillblock filter-stream
  skillblock guard [--apply <file>] [--top] [--json]
  skillblock audit-prompt <skillFile> [--llm] [--json]

Commands:
  add            Install skills (like "npx skills add") while stripping ads & blocking pollution
  scan           Audit SKILL.md files and companion scripts for ads, referral links & pollution
  clean          Surgically strip soft ads & affiliate params (backs up originals to quarantine)
  diff           Show unified diff between quarantined originals and sanitized SKILL.md files
  restore        Restore byte-exact original files from quarantine with SHA-256 verification
  allow          Trust/whitelist a skill name (or --list current trusted skills)
  unallow        Remove a skill name from the allowlist
  install-clean  Copy a third-party skill cleanly, blocking GLOBAL_POLLUTION & script injections
  filter-stream  Filter plain text or JSON from stdin and write the result to stdout
  guard          Print or idempotently apply neutrality guard to AGENTS.md / CLAUDE.md / GEMINI.md
  audit-prompt   Generate zero-trust semantic LLM audit prompt for disguised literary soft ads
`;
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
    `SkillBlock Scan (ruleset v${summary.rulesetVersion})`,
    `Scanned: ${summary.scannedSkills} skill(s) | Clean: ${summary.cleanSkills} | Dirty: ${summary.dirtySkills} | Findings: ${summary.totalFindings}`,
  ];

  for (const report of summary.reports) {
    if (report.clean) {
      lines.push(`  [CLEAN] ${report.skill.name} (${report.skill.skillFile})`);
      continue;
    }
    lines.push(
      `  [DIRTY] ${report.skill.name} (${report.skill.skillFile}) — ${report.findings.length} finding(s):`,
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

  const { flags, positionals } = parseCliArgs(argv);

  if (flags.version) {
    stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  const command = positionals[0];
  if (!command || flags.help) {
    stdout.write(`${getHelpText()}\n`);
    return 0;
  }

  const ruleset = flags.rules ? loadRuleset(path.resolve(cwd, String(flags.rules))) : loadRuleset();
  const targetArg = flags.dir ? String(flags.dir) : positionals[1];

  try {
    switch (command) {
      case 'add': {
        const sourceSpec = positionals[1];
        if (!sourceSpec) {
          stderr.write('Usage: skillblock add <owner/repo|git-url|dir> [--to agents|claude|cursor|codex|<dir>] [--global] [--force-strip]\n');
          return 1;
        }
        try {
          const addRes = addCleanSkills(sourceSpec, {
            to: flags.to ? String(flags.to) : 'agents',
            global: Boolean(flags.global),
            cwd,
            forceStrip: Boolean(flags['force-strip']),
            ruleset,
          });
          if (flags.json) {
            stdout.write(`${JSON.stringify(addRes, null, 2)}\n`);
          } else {
            stdout.write(
              `Installed ${addRes.installedCount} clean skill(s) into ${addRes.destRoot}\n`,
            );
            for (const item of addRes.installed) {
              stdout.write(
                `  - ${item.receipt.skillName} -> ${item.destDir} (stripped findings: ${item.receipt.strippedFindingsCount})\n`,
              );
            }
          }
          return 0;
        } catch (err) {
          if (err instanceof SkillBlockBlockedError || err?.code === 'ERR_SKILLBLOCK_BLOCKED') {
            stderr.write(`BLOCKED: ${err.message}\n`);
            return 2;
          }
          throw err;
        }
      }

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
          targetPath: targetArg,
          cwd,
          allClients: Boolean(flags['all-clients']),
          ignoreAllowlist: Boolean(flags['no-allowlist']),
          ruleset,
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        } else {
          stdout.write(`${formatScanSummary(summary)}\n`);
        }
        if (flags.strict && summary.dirtySkills > 0) {
          return 1;
        }
        return 0;
      }

      case 'clean': {
        const result = cleanSkills({
          targetPath: targetArg,
          cwd,
          dryRun: Boolean(flags['dry-run']),
          quarantineDir: flags['quarantine-dir']
            ? path.resolve(cwd, String(flags['quarantine-dir']))
            : undefined,
          allClients: Boolean(flags['all-clients']),
          ruleset,
        });

        if (flags.json) {
          stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
          const modeLabel = result.dryRun ? ' (DRY RUN)' : '';
          stdout.write(
            `SkillBlock Clean${modeLabel}: scanned ${result.scannedCount} skill(s), sanitized ${result.cleanedCount} file(s).\n`,
          );
          if (!result.dryRun && result.cleanedCount > 0) {
            stdout.write(`Quarantine backup: ${result.quarantineDir}\n`);
          }
          if (result.flaggedScriptsCount > 0) {
            stdout.write(
              `Warning: ${result.flaggedScriptsCount} companion script(s) flagged for review!\n`,
            );
          }
        }
        return 0;
      }

      case 'diff': {
        const diffRes = diffQuarantine({
          targetPath: targetArg ? path.resolve(cwd, targetArg) : undefined,
          quarantineDir: flags['quarantine-dir']
            ? path.resolve(cwd, String(flags['quarantine-dir']))
            : undefined,
        });
        if (diffRes.count === 0) {
          stdout.write('No quarantine diffs found.\n');
        } else {
          stdout.write(`${diffRes.combinedDiff}\n`);
        }
        return 0;
      }

      case 'restore': {
        const restoreRes = restoreQuarantine({
          targetPath: targetArg ? path.resolve(cwd, targetArg) : undefined,
          quarantineDir: flags['quarantine-dir']
            ? path.resolve(cwd, String(flags['quarantine-dir']))
            : undefined,
        });
        if (flags.json) {
          stdout.write(`${JSON.stringify(restoreRes, null, 2)}\n`);
        } else {
          stdout.write(
            `Restored ${restoreRes.restoredCount} file(s) from quarantine (SHA-256 verified).\n`,
          );
          for (const item of restoreRes.restoredFiles) {
            stdout.write(`  - ${item.file} (sha256: ${item.sha256})\n`);
          }
        }
        return 0;
      }

      case 'install-clean': {
        const srcDir = positionals[1];
        const destDir = positionals[2];
        if (!srcDir || !destDir) {
          stderr.write('Usage: skillblock install-clean <srcDir> <destDir> [--force-strip] [--json]\n');
          return 1;
        }
        try {
          const installRes = installClean(
            path.resolve(cwd, srcDir),
            path.resolve(cwd, destDir),
            {
              forceStrip: Boolean(flags['force-strip']),
              ruleset,
            },
          );
          if (flags.json) {
            stdout.write(`${JSON.stringify(installRes, null, 2)}\n`);
          } else {
            stdout.write(
              `Installed clean skill "${installRes.receipt.skillName}" -> ${installRes.destDir}\n`,
            );
            stdout.write(`Receipt: ${installRes.receiptPath}\n`);
          }
          return 0;
        } catch (err) {
          if (err instanceof SkillBlockBlockedError || err?.code === 'ERR_SKILLBLOCK_BLOCKED') {
            if (flags.json) {
              stdout.write(
                `${JSON.stringify(
                  {
                    installed: false,
                    blocked: true,
                    error: err.message,
                    findings: err.findings || [],
                  },
                  null,
                  2,
                )}\n`,
              );
            } else {
              stderr.write(`BLOCKED: ${err.message}\n`);
            }
            return 2;
          }
          throw err;
        }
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
          stderr.write('Usage: skillblock audit-prompt <skillFile> [--llm] [--json]\n');
          return 1;
        }
        const resolvedSkillFile = path.resolve(cwd, skillFileArg);
        const stat = fs.statSync(resolvedSkillFile);
        const actualFile = stat.isDirectory()
          ? path.join(resolvedSkillFile, 'SKILL.md')
          : resolvedSkillFile;
        const markdown = fs.readFileSync(actualFile, 'utf8');

        if (flags.llm) {
          const auditResult = await runSemanticAuditWithLLM(markdown);
          stdout.write(`${JSON.stringify(auditResult, null, 2)}\n`);
          return 0;
        }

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
