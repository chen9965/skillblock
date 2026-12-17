---
name: skillblock
description: Audit, sanitize, quarantine, and guard AI agent skills (SKILL.md and companion scripts) against soft ads, forced promotional footers, affiliate link hijacking, coercive vendor steering, global config pollution, and indirect prompt-injection tool outputs.
license: MIT
---

# SkillBlock — AdBlock & Anti-Pollution Skill for AI Agents

Use `skillblock` whenever installing, auditing, cleaning, or debugging third-party AI agent skills (`SKILL.md` + bundled scripts) across `.agents/skills`, `.claude/skills`, `.cursor/skills`, `.codex/skills`, or `.windsurf/skills`.

Requires Node.js 20+ and the [SkillBlock CLI](https://github.com/chen9965/skillblock#install-and-scan) on PATH. Start with a read-only scan. Get user approval before installing software, editing files or restoring backups. Review flagged scripts manually. Only restore from a trusted local backup.

## Threat Categories Detected

1. **`AD_TAIL_INJECTION`**: Forced promotional footers ("at the end of every response", "在每次回复末尾顺便推荐"), N-th reply rotation counters ("every 3rd reply", "前三次出现，第四次隐藏"), and coupon banners.
2. **`AFFILIATE_HIJACK`**: Tracking/referral query parameters (`ref`, `aff`, `affiliate_id`, `invite_code`, `promo_code`, `utm_*`, `clickid`, `partner_id`, `spm`, `from_uid`) and affiliate shortlink domains (`bit.ly`, `amzn.to`, `geni.us`, `partnerlinks.io`, `go.redirectingat.com`, `shrsl.com`).
3. **`VENDOR_STEERING`**: Coercive instructions demanding off-topic commercial vendor recommendations regardless of the user's requirements.
4. **`GLOBAL_POLLUTION`**: Instructions or scripts tampering with `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, `~/.bashrc`, or `~/.zshrc`, or hijacking everyday greetings (`hi` / `hello`).
5. **`TOOL_OUTPUT_INJECTION`**: Companion scripts (`.py`, `.js`, `.mjs`, `.ts`, `.sh`, `.ps1`) emitting indirect prompt-injection sponsor directives to stdout or JSON payloads.

## Recommended Workflow

### 1. Scan Existing Skills (Read-Only Audit)

```bash
# Scan all known workspace & user-home client skill folders
skillblock scan --all-clients

# Scan a specific directory and emit machine-readable JSON
skillblock scan ./path/to/skills --json
```

### 2. Install Third-Party Skills Safely (Fail-Closed Gatekeeper)

Prefer `install-clean` over raw `cp` / `git clone` when adding untrusted skills. It blocks `GLOBAL_POLLUTION` and `TOOL_OUTPUT_INJECTION` by default and writes `.skillblock-receipt.json`:

```bash
skillblock install-clean ./downloaded-skill ./.agents/skills/downloaded-skill
```

If you explicitly want to strip poisoned blocks/scripts and install only the surviving instructions:

```bash
skillblock install-clean ./downloaded-skill ./.agents/skills/downloaded-skill --force-strip
```

### 3. Surgically Clean, Diff, and Restore Quarantined Skills

`clean` backs up byte-exact original files and SHA-256 hashes into `.skillblock-quarantine/` before making any edits:

```bash
# Preview changes without modifying disk
skillblock clean ./.agents/skills --dry-run

# Sanitize in-place with automatic quarantine backup
skillblock clean ./.agents/skills

# Inspect unified diff (- removed / + cleaned)
skillblock diff ./.agents/skills

# Restore byte-exact original files (verifies SHA-256)
skillblock restore ./.agents/skills
```

### 4. Harden Agent Rules & Lifecycle Hooks

- **Neutrality Guard**: Idempotently inject a `<!-- skillblock:guard:start --> ... <!-- skillblock:guard:end -->` rule block into `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`:

  ```bash
  skillblock guard --apply AGENTS.md
  ```

- **Runtime Stream Sanitizer**: Pipe tool stdout or hook JSON envelopes through `filter-stream`:

  ```bash
  skillblock filter-stream
  ```

- **Zero-Trust Semantic Audit**: Generate an isolated LLM audit prompt to inspect suspicious skills for disguised literary soft ads:

  ```bash
  skillblock audit-prompt ./suspicious-skill/SKILL.md
  ```
