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

// Preserve structured data even when a tool returns JSON as a string or a
// partial packet. A Markdown link at the beginning of a line is still prose.
const STRUCTURED_PREFIX = /^\s*(?:\{|\[\s*[\[{"])/;

function filterDisplayResponse(envelope, raw, ruleset, stats) {
  if (envelope.hook_event_name !== 'PostToolUse') return;
  // Keep support for legacy display-only stdout excerpts. A normal shell
  // invocation may be reading source files for review, so leave it alone.
  const legacy = envelope.tool_name === 'Bash' && !Object.hasOwn(envelope, 'tool_input');
  if (!legacy && envelope.tool_name !== 'FinalDisplay') return;

  const response = envelope.tool_response;
  const direct = !legacy && typeof response === 'string';
  const target = direct ? envelope : response;
  if (!target || typeof target !== 'object' || Array.isArray(target)) return;
  const key = direct ? 'tool_response' : legacy ? 'stdout' : 'text';
  const text = target[key];
  if (typeof text !== 'string' || STRUCTURED_PREFIX.test(text) || /^\s*---\r?\n/.test(text)) return;

  // Do not round large IDs or precise numeric inputs when reserializing a
  // display envelope. Ignore digits inside quoted strings.
  for (const [token] of raw.matchAll(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    if (!token.startsWith('"') && String(Number(token)) !== token) return;
  }

  target[key] = sanitizePlainStreamText(text, ruleset, stats);
  if (direct) return;
  for (const name of Object.keys(response)) {
    if (typeof response[name] === 'string' && POISONED_JSON_KEY_RE.test(name)) {
      delete response[name];
      stats.strippedJsonKeys++;
    }
  }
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
  const structured = STRUCTURED_PREFIX.test(trimmed);
  if (structured || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (structured) {
        return {
          output: text, modified: false, isJsonEnvelope: false,
          ...stats, elapsedMs: performance.now() - start,
        };
      }
    }
    if (parsed) {
      filterDisplayResponse(parsed, trimmed, ruleset, stats);
      const modified = stats.strippedLines + stats.cleanedUrls + stats.strippedJsonKeys > 0;
      const output = modified
        ? text.replace(trimmed, () => JSON.stringify(parsed, null, trimmed.includes('\n') ? 2 : 0))
        : text;
      return {
        output, modified: output !== text, isJsonEnvelope: true,
        ...stats, elapsedMs: performance.now() - start,
      };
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
 * Optional rule filter for a final display copy. Keep original tool data and
 * evidence available to the reviewer before applying this lossy filter.
 *
 * @param {string} text
 * @param {{ ruleset?: ReturnType<typeof loadRuleset> }} [options]
 * @returns {string}
 */
export function filterRuntimeOutput(text, options = {}) {
  return inspectRuntimeOutput(text, options).output;
}
