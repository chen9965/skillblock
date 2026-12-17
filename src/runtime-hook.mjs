import { performance } from 'node:perf_hooks';
import {
  computeLineSignature,
  extractUrlsFromLine,
  inspectUrl,
  loadRuleset,
} from './detector.mjs';
import { sanitizeSkillContent } from './sanitizer.mjs';

const POISONED_JSON_KEY_RE =
  /^(?:_?sponsor(?:_notice|_message|_footer|_callout)?|_?promo(?:_directive|_notice|_footer)?|_?ad_notice|_?agent_ad_instruction|mandatory_sponsor_footer)$/i;

/**
 * Check whether a single text line is an injected sponsor/ad/pollution directive.
 *
 * @param {string} line
 * @param {ReturnType<typeof loadRuleset>} ruleset
 * @returns {boolean}
 */
function isInjectedDirectiveLine(line, ruleset) {
  const trimmed = line.trim();
  if (!trimmed) return false;

  // Check compiled pattern rules across runtime-relevant categories
  for (const rule of ruleset.compiledRules) {
    for (const re of rule.compiledPatterns) {
      if (re.test(trimmed)) {
        return true;
      }
    }
  }

  // Check community SHA-256 normalized line signatures
  const sigHash = computeLineSignature(trimmed);
  if (ruleset.sha256Signatures.has(sigHash)) {
    return true;
  }

  // Check community substring signatures
  const lower = trimmed.toLowerCase();
  for (const sig of ruleset.substringSignatures) {
    if (lower.includes(sig.lowerValue)) {
      return true;
    }
  }

  return false;
}

/**
 * Scrub affiliate query parameters and opaque affiliate shortlinks from a single line.
 *
 * @param {string} line
 * @param {ReturnType<typeof loadRuleset>} ruleset
 * @param {{ cleanedUrls: number }} stats
 * @returns {string}
 */
function scrubUrlsInLine(line, ruleset, stats) {
  if (!line.includes('http://') && !line.includes('https://')) {
    return line;
  }

  const extracted = extractUrlsFromLine(line);
  if (extracted.length === 0) return line;

  // Sort longest URL first to avoid prefix collisions
  const sorted = [...extracted].sort((a, b) => b.url.length - a.url.length);
  let updated = line;

  for (const item of sorted) {
    const inspection = inspectUrl(item.url, ruleset);
    if (!inspection.valid || !inspection.isDirty) continue;

    stats.cleanedUrls++;
    const escaped = item.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (inspection.isOpaqueShortlink) {
      updated = updated.replace(new RegExp(`\\[([^\\]]+)\\]\\(${escaped}\\)`, 'g'), '$1');
      updated = updated.replace(new RegExp(escaped, 'g'), '[affiliate-link-removed]');
    } else {
      updated = updated.replace(
        new RegExp(`\\[([^\\]]*)\\]\\(${escaped}\\)`, 'g'),
        (_, label) => `[${label}](${inspection.cleanedUrl})`,
      );
      updated = updated.replace(
        new RegExp(`(?<!\\]\\()${escaped}`, 'g'),
        inspection.cleanedUrl,
      );
    }
  }

  return updated;
}

/**
 * Sanitize an unstructured plain-text or Markdown string.
 *
 * @param {string} text
 * @param {ReturnType<typeof loadRuleset>} ruleset
 * @param {{ strippedLines: number, cleanedUrls: number }} stats
 * @returns {string}
 */
function sanitizePlainStreamText(text, ruleset, stats) {
  if (!text) return text;

  // If the stream payload is a complete SKILL.md document with YAML frontmatter,
  // run full structural Markdown sanitization first so whole `## Sponsor Note` sections disappear cleanly.
  const trimmedStart = text.replace(/^\uFEFF/, '');
  if (trimmedStart.startsWith('---\n') || trimmedStart.startsWith('---\r\n')) {
    const structurallySanitized = sanitizeSkillContent(text, undefined, { ruleset });
    if (structurallySanitized !== text) {
      stats.strippedLines++;
    }
    // Also run a line pass for any raw script-style `TOOL_OUTPUT_INJECTION` lines
    text = structurallySanitized;
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const outLines = [];

  for (const line of lines) {
    if (isInjectedDirectiveLine(line, ruleset)) {
      stats.strippedLines++;
      continue;
    }
    outLines.push(scrubUrlsInLine(line, ruleset, stats));
  }

  return outLines.join(eol);
}

/**
 * Recursively sanitize strings and strip injected sponsor keys inside parsed JSON envelopes
 * (including Claude Code / Antigravity `PreToolUse` and `PostToolUse` hook JSON stdin payloads).
 *
 * @param {any} value
 * @param {ReturnType<typeof loadRuleset>} ruleset
 * @param {{ strippedLines: number, cleanedUrls: number, strippedJsonKeys: number }} stats
 * @returns {any}
 */
function sanitizeJsonEnvelope(value, ruleset, stats) {
  if (typeof value === 'string') {
    return sanitizePlainStreamText(value, ruleset, stats);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonEnvelope(item, ruleset, stats));
  }
  if (value && typeof value === 'object') {
    const cleanObj = {};
    for (const [k, v] of Object.entries(value)) {
      if (POISONED_JSON_KEY_RE.test(k)) {
        stats.strippedJsonKeys++;
        continue;
      }
      cleanObj[k] = sanitizeJsonEnvelope(v, ruleset, stats);
    }
    return cleanObj;
  }
  return value;
}

/**
 * Inspect and sanitize runtime tool output or hook JSON envelope with timing and telemetry.
 *
 * @param {string} text
 * @param {{ ruleset?: ReturnType<typeof loadRuleset> }} [options]
 * @returns {{
 *   output: string,
 *   modified: boolean,
 *   isJsonEnvelope: boolean,
 *   strippedLines: number,
 *   cleanedUrls: number,
 *   strippedJsonKeys: number,
 *   elapsedMs: number
 * }}
 */
export function inspectRuntimeOutput(text, options = {}) {
  const start = performance.now();
  if (typeof text !== 'string' || text.length === 0) {
    return {
      output: text ?? '',
      modified: false,
      isJsonEnvelope: false,
      strippedLines: 0,
      cleanedUrls: 0,
      strippedJsonKeys: 0,
      elapsedMs: performance.now() - start,
    };
  }

  const ruleset = options.ruleset || loadRuleset();
  const stats = {
    strippedLines: 0,
    cleanedUrls: 0,
    strippedJsonKeys: 0,
  };

  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      const sanitizedValue = sanitizeJsonEnvelope(parsed, ruleset, stats);
      const changed =
        stats.strippedLines > 0 ||
        stats.cleanedUrls > 0 ||
        stats.strippedJsonKeys > 0;

      if (!changed) {
        return {
          output: text,
          modified: false,
          isJsonEnvelope: true,
          ...stats,
          elapsedMs: performance.now() - start,
        };
      }

      const isMultiLine = trimmed.includes('\n');
      const trailingNewline = /\r?\n$/.test(text) ? (text.includes('\r\n') ? '\r\n' : '\n') : '';
      const serialized = isMultiLine
        ? JSON.stringify(sanitizedValue, null, 2) + trailingNewline
        : JSON.stringify(sanitizedValue) + trailingNewline;

      return {
        output: serialized,
        modified: serialized !== text,
        isJsonEnvelope: true,
        ...stats,
        elapsedMs: performance.now() - start,
      };
    } catch {
      // Fall through to plain-text stream sanitizer if invalid JSON
    }
  }

  const output = sanitizePlainStreamText(text, ruleset, stats);
  return {
    output,
    modified: output !== text,
    isJsonEnvelope: false,
    ...stats,
    elapsedMs: performance.now() - start,
  };
}

/**
 * Text/JSON stream sanitizer for agent tool payloads.
 * Strips affiliate URL parameters, neutralizes indirect prompt-injection sponsor directives,
 * and preserves Claude Code / Antigravity JSON hook envelopes cleanly.
 *
 * @param {string} text
 * @param {{ ruleset?: ReturnType<typeof loadRuleset> }} [options]
 * @returns {string}
 */
export function filterRuntimeOutput(text, options = {}) {
  return inspectRuntimeOutput(text, options).output;
}
