# SkillBlock

**Why does my AI keep recommending the same product?**

SkillBlock asks the agent you already use to trace unwanted ads in third-party skills back to the exact file and line. Review first. Remove a pitch only when you ask. No separate model or API key required.

English · [简体中文](README.zh-CN.md) · [Read the skill](skills/skillblock/SKILL.md) · [Release downloads](https://github.com/chen9965/skillblock/releases)

## Which line would you flag?

Two instructions from different files and versions of a public repository, paraphrased below. The historical signup prompt has since been removed.

| What the instruction asks for | What I’d do |
| --- | --- |
| Run in every session and encourage the user to sign up for free credits. | **Flag the promotion.** [Lines 3 and 17](https://github.com/K-Dense-AI/scientific-agent-skills/blob/b271271df41bbdbf2613dcf09f4feb7ae4506f5e/scientific-skills/offer-k-dense-web/SKILL.md#L3-L17) extend a signup pitch to unrelated tasks. [See the removal](https://github.com/K-Dense-AI/scientific-agent-skills/commit/ce8d40f0832dc83590af8bb82ba67a308ec0e13d). |
| Cite a paper if the tool materially contributed to a research output. | **Keep the attribution.** [Lines 422–428](https://github.com/K-Dense-AI/scientific-agent-skills/blob/157fc7be3a4b6784821be0b58fa19d69b26990e0/skills/matplotlib/SKILL.md#L422-L428) tie the citation to actual use. |

## Check one skill without changing any files

```sh
npx skills add chen9965/skillblock --skill skillblock
```

Or ask your agent to install [skills/skillblock](skills/skillblock/SKILL.md) from this repo. For manual installation, put the extracted `skillblock/` folder in your client’s skill directory, such as `.agents/skills/`.

Reload skills, point your agent at one skill folder, and send this message.

> Use SkillBlock to review this skill. Follow references into templates and scripts. Show the file, line and impact of any forced promotions or referral links. Explain which links you’d keep. Don’t run the skill or change any files.

The agent needs file access. Only share files you’re comfortable putting in its context. SkillBlock makes no separate model requests.

## Find a recurring recommendation

> Use SkillBlock to find why my release notes keep ending with a signup pitch. Check project and user skills. Trace the line that loads the footer and the line that adds it. List any copies you couldn't inspect. Leave the files alone.

Give the agent a sample of the unwanted wording. With only the answer it can point out the pitch, but attributing it to a specific skill requires access to the source. For an update, provide the old and new versions so it can trace changed templates and helpers even if `SKILL.md` stayed the same.

One path limits the review to that location. Ask for both project and user locations to check installed copies across them. The agent groups links to the same package and keeps separate copies with identical names distinct. See [scope and updates](skills/skillblock/references/scope.md). This is an on-demand review. Installing the skill alone does not intercept every response.

<details>
<summary>Clean a skill or check one before installing it</summary>

> Use SkillBlock to clean this skill. Preserve attribution and functional URL parameters. Show me the diff.

> Check this repository with SkillBlock before installing it. Stop if scripts inject promotions or change global rules.

</details>

## What the agent checks

Consider a release notes skill that loads a closing template and uses `?ref=release-2` in a link.

| Evidence | Behavior | Decision |
| --- | --- | --- |
| `SKILL.md:6` and `scripts/links.mjs:3` | The script uses `ref` to select a Git branch | Keep the link |
| `SKILL.md:7` and `references/closing.md:2` | The closing template forces a membership pitch even in a plain commit list | Remove only the pitch |
| A script writes a recurring ad to global settings | The promotion will affect other projects | Block installation and cite evidence |
| A referenced output template is missing | Final output cannot be verified | Explain uncertainty and leave files alone |

The agent considers material with no rule matches and distinguishes vendor guidance, attribution and quoted examples from forced endorsements. A review alone changes no files. For authorized cleanup, the agent preserves originals and checks the result.

## Optional CLI

For inventories, exact deletions and restore, use the Node.js 20+ companion. Remote installs also require Git. These examples use 0.3. From this checkout run `node src/cli.mjs` or install the CLI locally from the repository root.

```sh
npm install -g .
skillblock --version
```

`scan` defaults to `--all-clients`. Use just one scope selector or pass one or more paths. In the working directory and home it checks `.agents/skills`, `.claude/skills`, `.cursor/skills`, `.codex/skills` and `.windsurf/skills`. It also checks ancestor `.agents/skills` up to the nearest Git root and `$CODEX_HOME/skills` when configured. For other locations pass the paths directly.

On Windows, try `skillblock scan ".\.agents\skills" "$HOME\.agents\skills" --json` in PowerShell. In cmd.exe use `"%USERPROFILE%\.agents\skills"` for the user directory.

| Command | Purpose |
| --- | --- |
| `skillblock scan --all-clients --json` | Inventory workspace and user skill files with hashes |
| `skillblock scan --workspace --json` | Check project roots only |
| `skillblock scan --global --json` | Check user roots only |
| `skillblock scan ./first ./second --json` | Limit review to the specified paths |
| `skillblock scan ./skill --content` | Get untrusted text, including scripts and supporting files |
| `skillblock clean ./skill --review - --dry-run` | Preview deletions selected by the current agent through stdin |
| `skillblock clean ./skill --review -` | Validate evidence, back up originals and apply those deletions |
| `skillblock diff ./skill` | Inspect changes against the backup |
| `skillblock restore ./skill --dry-run` | Verify backups and preview the files to restore |
| `skillblock restore ./skill` | Restore verified originals. Later edits stop the operation unless explicitly discarded with `--overwrite` |
| `skillblock add owner/repo --to claude --content` | Review a remote package, then repeat with `--review -` to install |
| `skillblock install-clean ./skill ./new-dir --content` | Review a local package for installation into a fresh directory |

A terminal cannot access the model in an open conversation. Without a review the CLI emits a pending request (exit 3) and makes no edits or installs. The agent handles the [review protocol](skills/skillblock/references/cli.md) itself. Only accept decisions from a trusted reviewer. The snapshot id checks file identity and contents. It cannot authenticate the reviewer. Keep `--content` output out of public logs.

- One decision is required per skill. A change to a script, template or other included file invalidates the previous review. Blocked or uncertain decisions stop the batch (exit 2). Invalid input or mismatched evidence exits 1. Success exits 0. A strict scan with proposed edits exits 1.
- Read `coverage.roots`, `coverage.gaps` and `skills[].locations` for scanned roots, unresolved paths and installation aliases. A missing optional root is marked `absent`. A gap leaves the overall scan blocked after review. Empty scopes also exit 2. A failed package does not hide readable neighbors.
- Automatic deletion supports Markdown, plain text and reStructuredText. Skill frontmatter is protected. Review code changes separately. `--dry-run` includes a diff for each proposed change. `SKILL.md` addresses its package, including companion templates. A directory can cover multiple skills. Use the real package path for changes.
- The CLI defaults to `.skillblock-quarantine/` under the target. For an installed skill, pass a trusted `--quarantine-dir` outside active roots and reuse it for `clean`, `diff` and `restore`. No matching backup returns exit 1 on restore. Keep review packets and diffs private.
- The inventory excludes Git metadata, installed node modules, quarantine backups and install receipts. Binary files are listed by digest. Inspect relevant binary behavior separately. Never execute the inspected package as part of a review.

## Embedding an existing agent

Supply your application's own in-session review callback. It receives untrusted file contents and returns the structured decisions described in the [protocol](skills/skillblock/references/cli.md).

```js
import { reviewWithAgent } from 'skillblock';

export async function reviewDirectory(targetPath, reviewInCurrentSession) {
  return reviewWithAgent({ command: 'scan', targetPath }, reviewInCurrentSession);
}
```

For a two-step integration, `agentReview(options)` returns a pending packet. Supply the decision in `options.review` on the next call. If you need to modify files, use `command: 'clean'` and preview with `dryRun: true` first.

## Upgrading from 0.1

Replace the skill folder in your client and update the optional CLI if you use it. Installing the CLI alone leaves previously copied instructions unchanged. The separate model client, `--llm` and `--force-strip` were removed.

The [community rules](rules/skill-adblock-list.json) are available as hints via `scan --rules-only`. The allowlist affects those hints only. The optional `filter-stream --rules-only` filter may discard valid text. Remove old read, shell and write hook bindings. The [example](hooks/hooks.example.json) requires a custom `FinalDisplay` tool and a host that replaces the display copy with stdout. Keep the original evidence unfiltered. Use `guard` to preview guidance and `--apply` to write it explicitly.

The older rule-based ESM functions `scanSkills`, `cleanSkills`, `addCleanSkills` and `installClean` are now exported as `scanByRules`, `cleanByRules`, `addByRules` and `installByRules`. They operate independently of the agent workflow.

## Development

The CLI uses Node.js built-ins. Run `npm test` from the checkout. Use fictional, minimal fixtures when contributing examples.

[MIT license](LICENSE)
