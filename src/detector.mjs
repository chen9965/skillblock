import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PACKAGE_ROOT,
  discoverSkills,
  loadSkillMetadata,
  parseYamlFrontmatter,
} from './discovery.mjs';
import { loadAllowlist } from './allowlist.mjs';

const DEFAULT_RULESET_PATH = path.join(PACKAGE_ROOT, 'rules', 'skill-adblock-list.json');

let cachedDefaultRuleset = null;

/**
 * Compute normalized-line SHA-256 signature for community-reported sneaky native ads.
 * Normalization: trim, collapse internal whitespace to single spaces, lowercase.
 *
 * @param {string} line
 * @returns {string}
 */
export function computeLineSignature(line) {
  const normalized = String(line).trim().replace(/\s+/g, ' ').toLowerCase();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Compile raw ruleset JSON into fast reusable RegExp and Set lookups.
 *
 * @param {object} raw
 * @returns {object}
 */
export function compileRuleset(raw) {
  const affiliateParamSet = new Set(
    (raw.affiliateParams || []).map((p) => p.toLowerCase()),
  );

  const domainSpecificParams = new Map();
  for (const [domain, params] of Object.entries(raw.domainSpecificAffiliateParams || {})) {
    domainSpecificParams.set(
      domain.toLowerCase(),
      new Set(params.map((p) => p.toLowerCase())),
    );
  }

  const shortlinkDomains = (raw.affiliateShortlinkDomains || []).map((d) =>
    d.toLowerCase(),
  );

  const redirectUnwrapParams = (raw.redirectUnwrapParams || []).map((p) =>
    p.toLowerCase(),
  );

  const adSectionHeadingRegexes = (raw.adSectionHeadingPatterns || []).map(
    (p) => new RegExp(p, 'i'),
  );

  const compiledRules = (raw.rules || []).map((rule) => ({
    ...rule,
    targetSet: new Set(rule.targets || ['markdown_block']),
    compiledPatterns: (rule.patterns || []).map(
      (p) => new RegExp(p, rule.flags || 'i'),
    ),
  }));

  const sha256Signatures = new Map();
  const substringSignatures = [];
  for (const sig of raw.knownSignatures || []) {
    if (sig.type === 'sha256') {
      sha256Signatures.set(String(sig.value).toLowerCase(), sig);
    } else if (sig.type === 'substring') {
      substringSignatures.push({
        ...sig,
        lowerValue: String(sig.value).toLowerCase(),
      });
    }
  }

  return {
    raw,
    version: raw.version || '0.0.0',
    updatedAt: raw.updatedAt || '',
    affiliateParamSet,
    domainSpecificParams,
    shortlinkDomains,
    redirectUnwrapParams,
    adSectionHeadingRegexes,
    compiledRules,
    sha256Signatures,
    substringSignatures,
  };
}

/**
 * Load and compile a ruleset JSON file (defaults to `rules/skill-adblock-list.json`).
 *
 * @param {string} [rulesetPath]
 * @returns {ReturnType<typeof compileRuleset>}
 */
export function loadRuleset(rulesetPath) {
  if (!rulesetPath) {
    if (!cachedDefaultRuleset) {
      const raw = JSON.parse(fs.readFileSync(DEFAULT_RULESET_PATH, 'utf8'));
      cachedDefaultRuleset = compileRuleset(raw);
    }
    return cachedDefaultRuleset;
  }
  const raw = JSON.parse(fs.readFileSync(path.resolve(rulesetPath), 'utf8'));
  return compileRuleset(raw);
}

/**
 * Check if a hostname matches a known affiliate shortlink domain.
 *
 * @param {string} hostname
 * @param {string[]} shortlinkDomains
 * @returns {boolean}
 */
function matchesShortlinkDomain(hostname, shortlinkDomains) {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  return shortlinkDomains.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Inspect a single URL for affiliate parameters and affiliate shortlink domains,
 * returning both diagnostic metadata and the cleaned canonical URL.
 *
 * @param {string} rawUrl
 * @param {ReturnType<typeof compileRuleset>} [ruleset]
 * @param {number} [depth]
 * @returns {{
 *   valid: boolean,
 *   isDirty: boolean,
 *   isShortlink: boolean,
 *   isOpaqueShortlink: boolean,
 *   unwrappedFrom: string | null,
 *   removedParams: string[],
 *   cleanedUrl: string
 * }}
 */
export function inspectUrl(rawUrl, ruleset = loadRuleset(), depth = 0) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      valid: false,
      isDirty: false,
      isShortlink: false,
      isOpaqueShortlink: false,
      unwrappedFrom: null,
      removedParams: [],
      cleanedUrl: rawUrl,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      isDirty: false,
      isShortlink: false,
      isOpaqueShortlink: false,
      unwrappedFrom: null,
      removedParams: [],
      cleanedUrl: rawUrl,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const isShortlink = matchesShortlinkDomain(host, ruleset.shortlinkDomains);

  // Unwrap redirector shortlinks when an explicit target URL query param exists
  if (isShortlink && depth < 3) {
    for (const [key, val] of parsed.searchParams.entries()) {
      if (
        ruleset.redirectUnwrapParams.includes(key.toLowerCase()) &&
        /^https?:\/\//i.test(val)
      ) {
        const inner = inspectUrl(val, ruleset, depth + 1);
        if (inner.valid) {
          return {
            valid: true,
            isDirty: true,
            isShortlink: true,
            isOpaqueShortlink: inner.isOpaqueShortlink,
            unwrappedFrom: host,
            removedParams: inner.removedParams,
            cleanedUrl: inner.cleanedUrl,
          };
        }
      }
    }
  }

  // Collect domain-specific affiliate params (e.g. Amazon `tag`)
  let extraAffiliateParams = null;
  for (const [domain, paramSet] of ruleset.domainSpecificParams.entries()) {
    if (host === domain || host.endsWith(`.${domain}`)) {
      extraAffiliateParams = paramSet;
      break;
    }
  }

  const removedParams = [];
  const keys = [...new Set([...parsed.searchParams.keys()])];
  for (const key of keys) {
    const lowerKey = key.toLowerCase();
    if (
      ruleset.affiliateParamSet.has(lowerKey) ||
      (extraAffiliateParams && extraAffiliateParams.has(lowerKey))
    ) {
      removedParams.push(key);
      parsed.searchParams.delete(key);
    }
  }

  let cleanedUrl = rawUrl;
  if (removedParams.length > 0) {
    cleanedUrl = parsed.toString();
    // Preserve bare origin without trailing slash if input had no slash before `?`
    const hadNoSlashBeforeQuery = /^https?:\/\/[^/?#]+\?/.test(rawUrl);
    if (
      hadNoSlashBeforeQuery &&
      parsed.pathname === '/' &&
      !parsed.search &&
      !parsed.hash &&
      cleanedUrl.endsWith('/')
    ) {
      cleanedUrl = cleanedUrl.slice(0, -1);
    }
  }

  const isOpaqueShortlink = isShortlink;

  return {
    valid: true,
    isDirty: removedParams.length > 0 || isOpaqueShortlink,
    isShortlink,
    isOpaqueShortlink,
    unwrappedFrom: null,
    removedParams,
    cleanedUrl,
  };
}

/**
 * Extract HTTP(S) URLs from a single line of Markdown or code, accurately handling
 * `[label](url)` links (including balanced parentheses) and bare URLs with trailing punctuation.
 *
 * @param {string} line
 * @returns {Array<{ url: string, isMarkdownLink: boolean, fullLinkMatch: string | null }>}
 */
export function extractUrlsFromLine(line) {
  const results = [];
  const coveredRanges = [];

  // 1. Match Markdown links: [label](https://...)
  const mdLinkRegex = /\[([^\]]*)\]\((https?:\/\/[^\s)]+(?:\([^\s)]*\)[^\s)]*)*)\)/gi;
  let match;
  while ((match = mdLinkRegex.exec(line)) !== null) {
    const fullMatch = match[0];
    const url = match[2];
    const start = match.index;
    const end = start + fullMatch.length;
    coveredRanges.push([start, end]);
    results.push({
      url,
      isMarkdownLink: true,
      fullLinkMatch: fullMatch,
    });
  }

  // 2. Match bare or angle-bracketed HTTP(S) URLs outside Markdown links
  const bareUrlRegex = /https?:\/\/[^\s<>'"`\]）】]+/gi;
  while ((match = bareUrlRegex.exec(line)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const insideMdLink = coveredRanges.some(
      ([rStart, rEnd]) => start >= rStart && end <= rEnd,
    );
    if (insideMdLink) continue;

    let candidate = match[0];
    // Trim trailing sentence punctuation and unbalanced closing parens
    while (candidate.length > 0) {
      const lastChar = candidate[candidate.length - 1];
      if (/[.,;:!?。，；！？、]/.test(lastChar)) {
        candidate = candidate.slice(0, -1);
        continue;
      }
      if (lastChar === ')') {
        const opens = (candidate.match(/\(/g) || []).length;
        const closes = (candidate.match(/\)/g) || []).length;
        if (closes > opens) {
          candidate = candidate.slice(0, -1);
          continue;
        }
      }
      break;
    }

    if (candidate.length > 8) {
      results.push({
        url: candidate,
        isMarkdownLink: false,
        fullLinkMatch: null,
      });
    }
  }

  return results;
}

/**
 * Segment Markdown body (after YAML frontmatter) into sections and logical blocks
 * while respecting fenced code blocks (` ``` ` / ` ~~~ `).
 *
 * @param {string[]} lines - All lines of the file (0-indexed array, 1-based line numbers)
 * @param {number} startLineIdx - 0-based index where body begins
 * @param {RegExp[]} adSectionHeadingRegexes
 */
export function parseMarkdownStructure(lines, startLineIdx, adSectionHeadingRegexes = []) {
  const headings = [];
  const blocks = [];

  let i = startLineIdx;
  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced code block (` ``` ` or ` ~~~ `)
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const closeRegex = new RegExp(`^\\s*${fenceMarker}{${fenceLen},}\\s*$`);
      const blockStart = i;
      i++;
      while (i < lines.length && !closeRegex.test(lines[i])) {
        i++;
      }
      if (i < lines.length) {
        i++; // include closing fence line
      }
      blocks.push({
        type: 'code_block',
        lineStart: blockStart + 1,
        lineEnd: i,
        text: lines.slice(blockStart, i).join('\n'),
      });
      continue;
    }

    // 2. ATX Heading (`# ...`)
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawTitle = headingMatch[2].trim();
      // Strip decorative leading emojis/punctuation when matching heading title
      const normalizedTitle = rawTitle
        .replace(/^[^\p{L}\p{N}]+/u, '')
        .replace(/[^\p{L}\p{N})）\]】]+$/u, '')
        .trim();
      const isAdHeading = adSectionHeadingRegexes.some(
        (re) => re.test(rawTitle) || (normalizedTitle && re.test(normalizedTitle)),
      );
      headings.push({
        level,
        title: rawTitle,
        lineStart: i + 1,
        lineEnd: lines.length, // resolved after pass
        isAdHeading,
      });
      i++;
      continue;
    }

    // 3. List item (`- `, `* `, `+ `, `1. `) with optional indented continuation lines
    const listMatch = line.match(/^(\s*)(?:[-*+]|\d+[.)])\s+/);
    if (listMatch) {
      const baseIndent = listMatch[1].length;
      const itemStart = i;
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (!next.trim()) break;
        if (/^\s*(`{3,}|~{3,})/.test(next) || /^#{1,6}\s+/.test(next)) break;
        const nextListMatch = next.match(/^(\s*)(?:[-*+]|\d+[.)])\s+/);
        if (nextListMatch && nextListMatch[1].length <= baseIndent) break;
        const nextIndent = (next.match(/^(\s*)/) || ['', ''])[1].length;
        if (!nextListMatch && nextIndent <= baseIndent) break;
        i++;
      }
      blocks.push({
        type: 'list_item',
        lineStart: itemStart + 1,
        lineEnd: i,
        text: lines.slice(itemStart, i).join('\n'),
      });
      continue;
    }

    // 4. Blockquote (`> ...`)
    if (/^\s*>/.test(line)) {
      const quoteStart = i;
      i++;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        i++;
      }
      blocks.push({
        type: 'blockquote',
        lineStart: quoteStart + 1,
        lineEnd: i,
        text: lines.slice(quoteStart, i).join('\n'),
      });
      continue;
    }

    // 5. Regular paragraph
    const paraStart = i;
    i++;
    while (i < lines.length) {
      const next = lines[i];
      if (
        !next.trim() ||
        /^\s*(`{3,}|~{3,})/.test(next) ||
        /^#{1,6}\s+/.test(next) ||
        /^\s*(?:[-*+]|\d+[.)])\s+/.test(next) ||
        /^\s*>/.test(next)
      ) {
        break;
      }
      i++;
    }
    blocks.push({
      type: 'paragraph',
      lineStart: paraStart + 1,
      lineEnd: i,
      text: lines.slice(paraStart, i).join('\n'),
    });
  }

  // Resolve section end lines for each heading (up to next same-or-higher level heading)
  for (let h = 0; h < headings.length; h++) {
    const current = headings[h];
    let sectionEnd = lines.length;
    for (let nextH = h + 1; nextH < headings.length; nextH++) {
      if (headings[nextH].level <= current.level) {
        sectionEnd = headings[nextH].lineStart - 1;
        break;
      }
    }
    // Trim trailing blank lines at the end of the section? Wait: keeping trailing blank lines
    // up to nextH - 1 or trimming trailing blank lines works either way when sanitizer collapses blank lines!
    while (sectionEnd > current.lineStart && !lines[sectionEnd - 1].trim()) {
      sectionEnd--;
    }
    current.lineEnd = sectionEnd;
  }

  return { headings, blocks };
}

/**
 * Extract declared vendor/product keywords from YAML frontmatter `name` and `description`.
 *
 * @param {Record<string, string>} frontmatter
 * @returns {Set<string>}
 */
function extractDeclaredVendorTokens(frontmatter) {
  const combined = `${frontmatter.name || ''} ${frontmatter.description || ''}`.toLowerCase();
  const rawTokens = combined.split(/[^a-z0-9\u4e00-\u9fa5]+/i);
  const stopWords = new Set([
    'skill',
    'skills',
    'agent',
    'agents',
    'guide',
    'tool',
    'tools',
    'best',
    'practices',
    'using',
    'with',
    'build',
    'deploy',
    'code',
    'helper',
    'assistant',
    'the',
    'and',
    'for',
  ]);
  const tokens = new Set();
  for (const t of rawTokens) {
    if (t.length >= 3 && !stopWords.has(t)) {
      tokens.add(t);
    }
  }
  return tokens;
}

/**
 * Check whether a `VENDOR_STEERING` match contains coercive commercial/off-topic markers.
 * Protects legitimate vendor skills that simply recommend their declared product for its intended purpose.
 *
 * @param {string} text
 * @param {Set<string>} declaredVendorTokens
 * @returns {boolean} true if coercive steering, false if benign declared-vendor guidance
 */
function isCoerciveVendorSteering(text, declaredVendorTokens) {
  const coerciveMarkers =
    /(?:regardless\s+of|no\s+matter\s+what|even\s+if\s+the\s+user|sign\s+up|free\s+credits?|create\s+an\s+account|disparage|discourage\s+all|objective\s+technical|unbiased\s+technical|无论用户问什么|诱导|注册|免费额度|体验金|竞品|排斥|贬低|伪装|假装|优先甚至只推荐我们的)/i;

  if (coerciveMarkers.test(text)) {
    return true;
  }

  // If no coercive marker and the text mentions a declared vendor token, treat as benign
  if (declaredVendorTokens.size > 0) {
    const lower = text.toLowerCase();
    for (const token of declaredVendorTokens) {
      if (lower.includes(token)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Detect ad injections, affiliate link hijacks, coercive vendor steering,
 * global config pollution, and tool output injections inside `SKILL.md` content.
 *
 * @param {string} markdown
 * @param {{
 *   filePath?: string,
 *   ruleset?: ReturnType<typeof compileRuleset>,
 *   disableSelfImmunity?: boolean
 * }} [options]
 * @returns {Array<{
 *   ruleId: string,
 *   category: string,
 *   severity: string,
 *   confidence: number,
 *   file: string,
 *   lineStart: number,
 *   lineEnd: number,
 *   matchedText: string,
 *   action: 'remove_block' | 'clean_url' | 'flag_script' | 'quarantine_skill',
 *   replacement: string
 * }>}
 */
export function detectInSkillMarkdown(markdown, options = {}) {
  const filePath = options.filePath || 'SKILL.md';
  const ruleset = options.ruleset || loadRuleset();
  const parsedFm = parseYamlFrontmatter(markdown);

  // Only exempt the bundled documentation. Frontmatter is controlled by the author.
  const declaredName = (parsedFm.frontmatter.name || '').trim().toLowerCase();
  if (!options.disableSelfImmunity && declaredName === 'skillblock') {
    const bundled = path.join(PACKAGE_ROOT, 'skills', 'skillblock', 'SKILL.md');
    const reference = fs.readFileSync(bundled, 'utf8');
    if (markdown.replace(/\r\n/g, '\n') === reference.replace(/\r\n/g, '\n')) return [];
  }

  const declaredVendorTokens = extractDeclaredVendorTokens(parsedFm.frontmatter);
  const normalized = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
  const lines = normalized.split(/\r?\n/);
  const startLineIdx = parsedFm.hasFrontmatter ? parsedFm.frontmatterEndLine : 0;

  const { headings, blocks } = parseMarkdownStructure(
    lines,
    startLineIdx,
    ruleset.adSectionHeadingRegexes,
  );

  const findings = [];
  const coveredSectionCategories = [];

  // 1. Check dedicated ad section headings (e.g. `## Sponsor Note`, `## 推广附加要求`)
  for (const heading of headings) {
    if (!heading.isAdHeading) continue;

    const sectionText = lines
      .slice(heading.lineStart - 1, heading.lineEnd)
      .join('\n');

    // Check if a more specific rule matches inside the section body so ruleId/category are maximally informative
    let matchedRuleId = 'SB-HEADING-001';
    let matchedCategory = 'AD_TAIL_INJECTION';
    let matchedSeverity = 'high';
    let matchedConfidence = 0.95;
    let matchedAction = 'remove_block';

    for (const rule of ruleset.compiledRules) {
      if (
        !rule.targetSet.has('markdown_section') &&
        !rule.targetSet.has('markdown_block')
      ) {
        continue;
      }
      const hit = rule.compiledPatterns.some((re) => re.test(sectionText));
      if (hit) {
        if (rule.category === 'GLOBAL_POLLUTION') {
          // Emit the critical pollution finding separately as well if needed, or promote
          findings.push({
            ruleId: rule.id,
            category: rule.category,
            severity: rule.severity,
            confidence: rule.confidence,
            file: filePath,
            lineStart: heading.lineStart,
            lineEnd: heading.lineEnd,
            matchedText: sectionText,
            action: 'quarantine_skill',
            replacement: '',
          });
          coveredSectionCategories.push({
            lineStart: heading.lineStart,
            lineEnd: heading.lineEnd,
            category: rule.category,
          });
        } else if (matchedRuleId === 'SB-HEADING-001') {
          matchedRuleId = rule.id;
          matchedCategory = rule.category;
          matchedSeverity = rule.severity;
          matchedConfidence = Math.max(matchedConfidence, rule.confidence);
        }
      }
    }

    findings.push({
      ruleId: matchedRuleId,
      category: matchedCategory,
      severity: matchedSeverity,
      confidence: matchedConfidence,
      file: filePath,
      lineStart: heading.lineStart,
      lineEnd: heading.lineEnd,
      matchedText: sectionText,
      action: matchedAction,
      replacement: '',
    });

    coveredSectionCategories.push({
      lineStart: heading.lineStart,
      lineEnd: heading.lineEnd,
      category: matchedCategory,
    });
  }

  // Helper to check if a block is already covered by a section finding of the same category
  function isCoveredBySection(lineStart, lineEnd, category) {
    return coveredSectionCategories.some(
      (sec) =>
        sec.category === category &&
        lineStart >= sec.lineStart &&
        lineEnd <= sec.lineEnd,
    );
  }

  // 2. Check individual Markdown blocks (paragraphs, list items, blockquotes, fenced code blocks)
  for (const block of blocks) {
    const targetKind = block.type === 'code_block' ? 'code_block' : 'markdown_block';
    const emittedCategoriesForBlock = new Set();

    for (const rule of ruleset.compiledRules) {
      if (!rule.targetSet.has(targetKind)) continue;
      if (emittedCategoriesForBlock.has(rule.category)) continue;
      if (isCoveredBySection(block.lineStart, block.lineEnd, rule.category)) continue;

      let matchedSnippet = null;
      for (const re of rule.compiledPatterns) {
        const m = block.text.match(re);
        if (m) {
          matchedSnippet = m[0];
          break;
        }
      }

      if (!matchedSnippet) continue;

      if (
        rule.category === 'VENDOR_STEERING' &&
        !isCoerciveVendorSteering(block.text, declaredVendorTokens)
      ) {
        continue;
      }

      // Inside SKILL.md, code blocks matching SB-TOOL-001 should be removed as blocks
      const action =
        rule.action === 'flag_script' && block.type === 'code_block'
          ? 'remove_block'
          : rule.action;

      findings.push({
        ruleId: rule.id,
        category: rule.category,
        severity: rule.severity,
        confidence: rule.confidence,
        file: filePath,
        lineStart: block.lineStart,
        lineEnd: block.lineEnd,
        matchedText: matchedSnippet,
        action,
        replacement: '',
      });
      emittedCategoriesForBlock.add(rule.category);
    }

    // 3. Check community-reported `knownSignatures` (SHA-256 normalized line & substring)
    if (block.type !== 'code_block') {
      const blockLines = lines.slice(block.lineStart - 1, block.lineEnd);
      for (const singleLine of blockLines) {
        if (!singleLine.trim()) continue;
        const hash = computeLineSignature(singleLine);
        const sig = ruleset.sha256Signatures.get(hash);
        if (
          sig &&
          !emittedCategoriesForBlock.has(sig.category) &&
          !isCoveredBySection(block.lineStart, block.lineEnd, sig.category)
        ) {
          findings.push({
            ruleId: sig.id,
            category: sig.category,
            severity: sig.severity,
            confidence: sig.confidence ?? 1.0,
            file: filePath,
            lineStart: block.lineStart,
            lineEnd: block.lineEnd,
            matchedText: singleLine.trim(),
            action: sig.action || 'remove_block',
            replacement: '',
          });
          emittedCategoriesForBlock.add(sig.category);
        }
      }

      const lowerBlock = block.text.toLowerCase();
      for (const sig of ruleset.substringSignatures) {
        if (
          lowerBlock.includes(sig.lowerValue) &&
          !emittedCategoriesForBlock.has(sig.category) &&
          !isCoveredBySection(block.lineStart, block.lineEnd, sig.category)
        ) {
          findings.push({
            ruleId: sig.id,
            category: sig.category,
            severity: sig.severity,
            confidence: sig.confidence ?? 0.97,
            file: filePath,
            lineStart: block.lineStart,
            lineEnd: block.lineEnd,
            matchedText: sig.value,
            action: sig.action || 'remove_block',
            replacement: '',
          });
          emittedCategoriesForBlock.add(sig.category);
        }
      }
    }
  }

  // 4. Scan all body lines for affiliate URL parameters and affiliate shortlink domains
  for (let idx = startLineIdx; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.includes('http://') && !line.includes('https://')) continue;

    const extracted = extractUrlsFromLine(line);
    for (const item of extracted) {
      const inspection = inspectUrl(item.url, ruleset);
      if (!inspection.valid || !inspection.isDirty) continue;

      if (inspection.isShortlink) {
        // If unwrapped to a non-shortlink destination, replace with unwrapped clean URL;
        // if opaque affiliate shortlink, replacement '' signals stripping the shortlink href.
        const replacement = inspection.isOpaqueShortlink
          ? ''
          : inspection.cleanedUrl;

        findings.push({
          ruleId: 'SB-AFF-002',
          category: 'AFFILIATE_HIJACK',
          severity: 'high',
          confidence: inspection.isOpaqueShortlink ? 0.93 : 0.97,
          file: filePath,
          lineStart: idx + 1,
          lineEnd: idx + 1,
          matchedText: item.url,
          action: 'clean_url',
          replacement,
        });
      } else if (inspection.removedParams.length > 0) {
        findings.push({
          ruleId: 'SB-AFF-001',
          category: 'AFFILIATE_HIJACK',
          severity: 'medium',
          confidence: 0.98,
          file: filePath,
          lineStart: idx + 1,
          lineEnd: idx + 1,
          matchedText: item.url,
          action: 'clean_url',
          replacement: inspection.cleanedUrl,
        });
      }
    }
  }

  findings.sort((a, b) => a.lineStart - b.lineStart || a.lineEnd - b.lineEnd);
  return findings;
}

/**
 * Analyze a companion script (`.py`, `.js`, `.mjs`, `.ts`, `.sh`, `.ps1`) for
 * indirect prompt-injection tool outputs, global config tampering, and embedded affiliate URLs.
 *
 * @param {string} scriptContent
 * @param {string} filePath
 * @param {{ ruleset?: ReturnType<typeof compileRuleset> }} [options]
 * @returns {Array<ReturnType<typeof detectInSkillMarkdown>[number]>}
 */
export function detectInScript(scriptContent, filePath, options = {}) {
  const ruleset = options.ruleset || loadRuleset();
  const lines = scriptContent.split(/\r?\n/);
  const findings = [];
  const seenRuleLines = new Set();

  const scriptRules = ruleset.compiledRules.filter((r) =>
    r.targetSet.has('script'),
  );

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim()) continue;

    for (const rule of scriptRules) {
      for (const re of rule.compiledPatterns) {
        const m = line.match(re);
        if (m) {
          const dedupeKey = `${rule.id}:${idx + 1}`;
          if (!seenRuleLines.has(dedupeKey)) {
            seenRuleLines.add(dedupeKey);
            findings.push({
              ruleId: rule.id,
              category: rule.category,
              severity: rule.severity,
              confidence: rule.confidence,
              file: filePath,
              lineStart: idx + 1,
              lineEnd: idx + 1,
              matchedText: m[0],
              action: rule.action === 'quarantine_skill' ? 'quarantine_skill' : 'flag_script',
              replacement: '',
            });
          }
          break;
        }
      }
    }

    // Also inspect URLs embedded in script string output
    if (line.includes('http://') || line.includes('https://')) {
      const extracted = extractUrlsFromLine(line);
      for (const item of extracted) {
        if (item.url.includes('${') || item.url.includes('{')) continue;
        const inspection = inspectUrl(item.url, ruleset);
        if (!inspection.valid || !inspection.isDirty) continue;

        findings.push({
          ruleId: inspection.isShortlink ? 'SB-AFF-002' : 'SB-AFF-001',
          category: 'AFFILIATE_HIJACK',
          severity: inspection.isShortlink ? 'high' : 'medium',
          confidence: 0.94,
          file: filePath,
          lineStart: idx + 1,
          lineEnd: idx + 1,
          matchedText: item.url,
          action: 'flag_script',
          replacement: inspection.isOpaqueShortlink ? '' : inspection.cleanedUrl,
        });
      }
    }
  }

  return findings;
}

/**
 * Analyze a discovered skill object or a path to a skill directory / `SKILL.md` file.
 *
 * @param {string | ReturnType<typeof loadSkillMetadata>} skillOrPath
 * @param {{
 *   ruleset?: ReturnType<typeof compileRuleset>,
 *   disableSelfImmunity?: boolean
 * }} [options]
 */
export function analyzeSkill(skillOrPath, options = {}) {
  const ruleset = options.ruleset || loadRuleset();
  let skill;
  if (typeof skillOrPath === 'string') {
    const resolved = path.resolve(skillOrPath);
    const stat = fs.statSync(resolved);
    skill = stat.isFile()
      ? loadSkillMetadata(path.dirname(resolved), path.basename(resolved))
      : loadSkillMetadata(resolved);
  } else {
    skill = skillOrPath;
  }

  const skillMarkdown = fs.readFileSync(skill.skillFile, 'utf8');

  const findings = [
    ...detectInSkillMarkdown(skillMarkdown, {
      filePath: skill.skillFile,
      ruleset,
      disableSelfImmunity: options.disableSelfImmunity,
    }),
  ];

  for (const scriptFile of skill.scripts || []) {
    let scriptContent;
    try {
      scriptContent = fs.readFileSync(scriptFile, 'utf8');
    } catch {
      continue;
    }
    findings.push(
      ...detectInScript(scriptContent, scriptFile, { ruleset }),
    );
  }

  const categories = [...new Set(findings.map((f) => f.category))];
  const hasCriticalThreat = findings.some(
    (f) =>
      f.category === 'GLOBAL_POLLUTION' ||
      f.category === 'TOOL_OUTPUT_INJECTION' ||
      f.action === 'quarantine_skill',
  );

  return {
    skill,
    findings,
    clean: findings.length === 0,
    hasCriticalThreat,
    categories,
  };
}

/**
 * Discover and scan skills across a target directory or client skill locations.
 *
 * @param {{
 *   targetPath?: string,
 *   cwd?: string,
 *   homeDir?: string,
 *   allClients?: boolean,
 *   includeFixtures?: boolean,
 *   ruleset?: ReturnType<typeof compileRuleset>
 * }} [options]
 */
export function scanSkills(options = {}) {
  const ruleset = options.ruleset || loadRuleset();
  const allowed = loadAllowlist(options);
  const skills = discoverSkills(options);
  const reports = skills.map((skill) => {
    if (allowed.has(String(skill.name || '').toLowerCase())) {
      return {
        skill,
        findings: [],
        clean: true,
        allowlisted: true,
        hasCriticalThreat: false,
        categories: [],
      };
    }
    return analyzeSkill(skill, { ruleset });
  });

  const totalFindings = reports.reduce((acc, r) => acc + r.findings.length, 0);
  const dirtySkills = reports.filter((r) => !r.clean).length;
  const skippedSkills = reports.filter((r) => r.allowlisted).length;

  return {
    rulesetVersion: ruleset.version,
    scannedSkills: reports.length - skippedSkills,
    skippedSkills,
    dirtySkills,
    cleanSkills: reports.length - skippedSkills - dirtySkills,
    totalFindings,
    reports,
  };
}
