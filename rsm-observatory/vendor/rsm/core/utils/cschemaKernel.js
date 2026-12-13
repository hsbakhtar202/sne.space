import {
  isSystemManagedFieldKey,
  resolveValidationMessageFieldKey,
} from "./schemaFieldMetadata.js";

const SECTION_HEADERS = Object.freeze([
  "# Elementum Dictionary",
  "# Property Dictionary",
  "# Source Dictionary",
  "# Role Dictionary",
  "# Elementums",
  "# Property Mappings",
  "# Predicates and Validations",
  "# Access Grants",
  "# Webhooks",
  "# Cyclo Workflows",
]);

function normalizeWhitespace(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * @typedef {object} CschemaKernelElementum
 * @property {string} code
 * @property {string} name
 * @property {string} comment
 * @property {string} definitionLine
 * @property {string} dependencyLine
 * @property {string} propertyLine
 *
 * @typedef {object} CschemaKernelProperty
 * @property {string} code
 * @property {string} line
 * @property {string} name
 *
 * @typedef {object} CschemaKernelSource
 * @property {string} code
 * @property {string} line
 * @property {string} name
 *
 * @typedef {object} CschemaKernelIssue
 * @property {number} line
 * @property {"kernel" | "elementum" | "dependency" | "property_mapping" | "cyclo" | "dictionary" | "predicate"} section
 * @property {"error" | "warning"} severity
 * @property {string} code
 * @property {string} message
 *
 * @typedef {object} DictionaryEntryMatch
 * @property {number} lineIndex
 * @property {string} rawLine
 *
 * @typedef {object} ElementumBlock
 * @property {number} startLine
 * @property {string[]} lines
 */

/** @type {ReadonlyArray<Readonly<CschemaKernelElementum>>} */
export const CSCHEMA_KERNEL_ELEMENTUMS = Object.freeze([
  Object.freeze({
    code: "W",
    name: "FormTemplate",
    comment: "# FormTemplate (STRUCTURAL - form structure definitions)",
    definitionLine: "W;,S1",
    dependencyLine: "{ZU;;}{rr}",
    propertyLine: "↘(s)! ❥(s')! ☭(s)!",
  }),
  Object.freeze({
    code: "U",
    name: "LineCode",
    comment: "# LineCode (STRUCTURAL - field type definitions)",
    definitionLine: "U;,S1",
    dependencyLine: "{b;;}{r}",
    propertyLine: "✳(s)! ⁼(s)!",
  }),
  Object.freeze({
    code: "b",
    name: "ValueCapture",
    comment: "# ValueCapture (COMPOSITE - captured field values)",
    definitionLine: "b/,S1",
    dependencyLine: "{;UZ;}{rr}",
    propertyLine: "у(f) ✴(s')! ☛(s)",
  }),
  Object.freeze({
    code: "X",
    name: "RuleEngine",
    comment: "# RuleEngine (STRUCTURAL - executable logic/formulas)",
    definitionLine: "X;,S1",
    dependencyLine: "{a;;}{r}",
    propertyLine: "☉(s')! ☣(s)! ☭(s)!",
  }),
  Object.freeze({
    code: "a",
    name: "Calculation",
    comment: "# Calculation (COMPOSITE - computation execution records)",
    definitionLine: "a/,S1",
    dependencyLine: "{;XZ;}{rr}",
    propertyLine: "н(s')! ב(s')",
  }),
  Object.freeze({
    code: "Z",
    name: "CaptureRecord",
    comment: "# CaptureRecord (COMPOSITE - structured captured records)",
    definitionLine: "Z/,S1",
    dependencyLine: "{ab;W;}{rrr}",
    propertyLine: "ж(s') ☪(d)! ⒄(s)!",
  }),
  Object.freeze({
    code: "f",
    name: "ArtifactBundle",
    comment: "# ArtifactBundle (COMPOSITE - grouped supporting artifacts)",
    definitionLine: "f/,S1",
    dependencyLine: "{g;;}{c}",
    propertyLine: "✳(s)",
  }),
  Object.freeze({
    code: "g",
    name: "ImmutableEntry",
    comment: "# ImmutableEntry (COMPOSITE - append-only immutable records)",
    definitionLine: "g/,S1",
    dependencyLine: "{;f;}{c}",
    propertyLine: "✻(s')! ❤(f)!",
  }),
]);

/** @type {ReadonlyArray<Readonly<CschemaKernelProperty>>} */
export const CSCHEMA_KERNEL_PROPERTIES = Object.freeze([
  Object.freeze({
    code: "↘",
    line: "# ↘(s)! - form_code",
    name: "form_code",
  }),
  Object.freeze({
    code: "❥",
    line: "# ❥(s')! - template_schema_json",
    name: "template_schema_json",
  }),
  Object.freeze({
    code: "☭",
    line: "# ☭(s)! - version_tag",
    name: "version_tag",
  }),
  Object.freeze({
    code: "✳",
    line: "# ✳(s)! - description",
    name: "description",
  }),
  Object.freeze({ code: "⁼", line: "# ⁼(s)! - role_type", name: "role_type" }),
  Object.freeze({
    code: "у",
    line: "# у(f) - value_numeric",
    name: "value_numeric",
  }),
  Object.freeze({
    code: "✴",
    line: "# ✴(s')! - value_source_flag",
    name: "value_source_flag",
  }),
  Object.freeze({ code: "☛", line: "# ☛(s) - value_text", name: "value_text" }),
  Object.freeze({
    code: "☉",
    line: "# ☉(s')! - logic_json",
    name: "logic_json",
  }),
  Object.freeze({
    code: "☣",
    line: "# ☣(s)! - rule_name",
    name: "rule_name",
  }),
  Object.freeze({
    code: "н",
    line: "# н(s')! - input_snapshot_json",
    name: "input_snapshot_json",
  }),
  Object.freeze({
    code: "ב",
    line: "# ב(s') - output_result_json",
    name: "output_result_json",
  }),
  Object.freeze({
    code: "ж",
    line: "# ж(s') - external_ref_id",
    name: "external_ref_id",
  }),
  Object.freeze({
    code: "☪",
    line: "# ☪(d)! - issue_date",
    name: "issue_date",
  }),
  Object.freeze({ code: "⒄", line: "# ⒄(s)! - status", name: "status" }),
  Object.freeze({
    code: "✻",
    line: "# ✻(s')! - context_code",
    name: "context_code",
  }),
  Object.freeze({
    code: "❤",
    line: "# ❤(f)! - numeric_value",
    name: "numeric_value",
  }),
]);

/** @type {ReadonlyArray<Readonly<CschemaKernelSource>>} */
export const CSCHEMA_KERNEL_SOURCES = Object.freeze([
  Object.freeze({ code: "S1", line: "# S1 - System", name: "System" }),
]);

export const CSCHEMA_KERNEL_ELEMENTUM_CODES = Object.freeze(
  CSCHEMA_KERNEL_ELEMENTUMS.map((elementum) => elementum.code),
);

export const CSCHEMA_KERNEL_PROPERTY_CODES = Object.freeze(
  CSCHEMA_KERNEL_PROPERTIES.map((property) => property.code),
);

const CSCHEMA_REUSABLE_DOMAIN_KERNEL_PROPERTY_CODES = Object.freeze([
  "✳",
  "⒄",
  "✻",
  "❤",
]);

const CSCHEMA_RESERVED_KERNEL_PROPERTY_CODES = Object.freeze(
  CSCHEMA_KERNEL_PROPERTY_CODES.filter(
    (code) => !CSCHEMA_REUSABLE_DOMAIN_KERNEL_PROPERTY_CODES.includes(code),
  ),
);

export const CSCHEMA_KERNEL_SOURCE_CODES = Object.freeze(
  CSCHEMA_KERNEL_SOURCES.map((source) => source.code),
);

export const CSCHEMA_KERNEL_ENTITY_NAME_LIST = Object.freeze(
  CSCHEMA_KERNEL_ELEMENTUMS.map((elementum) => elementum.name),
);

export const CSCHEMA_KERNEL_ENTITY_NAMES = new Set(
  CSCHEMA_KERNEL_ENTITY_NAME_LIST,
);

export const CSCHEMA_KERNEL_ENTITY_KEYS = Object.freeze({
  FORM_TEMPLATE: "FormTemplate",
  LINE_CODE: "LineCode",
  VALUE_CAPTURE: "ValueCapture",
  RULE_ENGINE: "RuleEngine",
  CALCULATION: "Calculation",
  CAPTURE_RECORD: "CaptureRecord",
  ARTIFACT_BUNDLE: "ArtifactBundle",
  IMMUTABLE_ENTRY: "ImmutableEntry",
});

export const CSCHEMA_KERNEL_PROPERTY_KEYS = Object.freeze({
  DESCRIPTION: "description",
  STATUS: "status",
  CONTEXT_CODE: "context_code",
  NUMERIC_VALUE: "numeric_value",
});

const SECTION_HEADER_REGEXES = SECTION_HEADERS.map((header) => ({
  header,
  regex: new RegExp(
    `^#\\s*${escapeRegExp(header.replace(/^#\s*/, ""))}\\s*$`,
    "i",
  ),
}));

const ELEMENTUM_DEF_REGEX =
  /^([^\s;,/{}()[\]<>#]+;|;[^\s;,/{}()[\]<>#]+|[^\s;,/{}()[\]<>#]+\/)\s*,\s*([A-Za-z0-9_]+)$/u;
const DEPENDENCY_LINE_REGEX =
  /^\{([^;]*)?;([^;]*)?;?([^}]*)?}\s*\{([^}]*)\}\s*$/;
const PROPERTY_USAGE_REGEX =
  /(\S+?)(?:\(\[[^)]+\]\)|\([^)]+\)|\[(.*?)\])!?(\s+|$)/gu;
const PROPERTY_MAPPING_LINE_REGEX =
  /^<([^.\s>]+)\.([^>]+)>\s*\(([tvin])(?::(.+?))?\)\s*<([^.\s>]+)\.([^>]+)>$/u;
const CYCLO_WORKFLOW_LINE_REGEX = /^\(\[(.*)\]\)$/;
const CYCLO_STEP_EXTRACTION_REGEX =
  /<[^.\s>]+\.[^>]+>\s*\(([tvin])(?::.*?)?\)\s*<[^.\s>]+\.[^>]+>/gu;
const ACCESS_GRANT_LINE_REGEX = /^\(([^([\]\s]+)\[([^\]]*)\]([^)\s]+)\)$/u;
const ACCESS_GRANT_TOKEN_REGEX = /\(([^()[\]\s]+)\[([^\]]*)\]([^)\s]+)\)/gu;
const WEBHOOK_LINE_REGEX = /^\(([^,\s]+),\s*"([^"]*)",\s*\[([^\]]*)\]\)$/u;
/** @type {Readonly<Record<string, "C" | "U" | "D">>} */
const WEBHOOK_EVENT_ALIASES = Object.freeze({
  C: "C",
  CREATE: "C",
  CREATED: "C",
  U: "U",
  UPDATE: "U",
  UPDATED: "U",
  D: "D",
  DELETE: "D",
  DELETED: "D",
});

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeLineEndings(value) {
  return String(value || "").replace(/\r\n?/g, "\n");
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeHeaderName(value) {
  return String(value || "")
    .replace(/^#\s*/, "")
    .trim()
    .toLowerCase();
}

/**
 * @param {string[]} lines
 * @param {string} header
 * @returns {number}
 */
function getHeaderIndex(lines, header) {
  const target = normalizeHeaderName(header);
  return lines.findIndex((line) => normalizeHeaderName(line) === target);
}

/**
 * @param {string} line
 * @returns {boolean}
 */
function isKnownSectionHeader(line) {
  const trimmed = line.trim();
  return SECTION_HEADER_REGEXES.some(({ regex }) => regex.test(trimmed));
}

/**
 * @param {string[]} lines
 * @param {number} startIndex
 * @returns {number}
 */
function getNextSectionIndex(lines, startIndex) {
  for (let index = startIndex + 1; index < lines.length; index++) {
    if (isKnownSectionHeader(lines[index])) {
      return index;
    }
  }
  return lines.length;
}

/**
 * @param {string[]} lines
 * @param {string} header
 * @param {string[]} replacementLines
 * @returns {void}
 */
function replaceSectionLines(lines, header, replacementLines) {
  const headerIndex = getHeaderIndex(lines, header);
  if (headerIndex === -1) {
    lines.push("", header, ...replacementLines);
    return;
  }

  const startIndex = headerIndex + 1;
  const endIndex = getNextSectionIndex(lines, headerIndex);
  lines.splice(startIndex, endIndex - startIndex, ...replacementLines);
}

/**
 * @param {string[]} lines
 * @param {string} header
 * @param {Set<string>} codesToRemove
 * @returns {{ removed: number, examples: string[] }}
 */
function removeDictionaryEntries(lines, header, codesToRemove) {
  if (!codesToRemove || codesToRemove.size === 0) {
    return { removed: 0, examples: [] };
  }

  const headerIndex = getHeaderIndex(lines, header);
  if (headerIndex === -1) {
    return { removed: 0, examples: [] };
  }

  const startIndex = headerIndex + 1;
  const endIndex = getNextSectionIndex(lines, headerIndex);
  const replacementLines = [];
  let removed = 0;
  /** @type {string[]} */
  const examples = [];

  for (const line of lines.slice(startIndex, endIndex)) {
    const code = parseDictionaryCode(line);
    if (code && codesToRemove.has(code)) {
      removed += 1;
      if (examples.length < 5) {
        examples.push(line.trim());
      }
      continue;
    }
    replacementLines.push(line);
  }

  while (replacementLines.length > 0 && replacementLines[0].trim() === "") {
    replacementLines.shift();
  }

  lines.splice(startIndex, endIndex - startIndex, ...replacementLines);
  return { removed, examples };
}

/**
 * @param {string[]} lines
 * @returns {void}
 */
function ensureRequiredSections(lines) {
  for (let orderIndex = 0; orderIndex < SECTION_HEADERS.length; orderIndex++) {
    const header = SECTION_HEADERS[orderIndex];
    if (getHeaderIndex(lines, header) !== -1) {
      continue;
    }

    let insertAt = lines.length;
    for (
      let nextIndex = orderIndex + 1;
      nextIndex < SECTION_HEADERS.length;
      nextIndex++
    ) {
      const existingNextIndex = getHeaderIndex(
        lines,
        SECTION_HEADERS[nextIndex],
      );
      if (existingNextIndex !== -1) {
        insertAt = existingNextIndex;
        break;
      }
    }

    const sectionLines = insertAt === 0 ? [header, ""] : ["", header, ""];
    lines.splice(insertAt, 0, ...sectionLines);
  }
}

/**
 * @param {string} line
 * @returns {string}
 */
function parseDictionaryCode(line) {
  const match = line.trim().match(/^#\s*([^\s(\[]+)/u);
  return normalizeDictionaryReferenceCode(match?.[1] || "");
}

/**
 * @param {string} line
 * @returns {{ code: string, name: string } | null}
 */
function parseDictionaryEntry(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("#")) {
    return null;
  }
  const match = trimmed.match(
    /^#\s*([^\s(\[]+)(?:\s*(?:\(\[[^\]+]+\]|\[[^\]]+\]|\([^)]+\)))?!?\s*-\s*(.+)/u,
  );
  if (!match) {
    return null;
  }
  return {
    code: normalizeDictionaryReferenceCode(match[1]),
    name: match[2].trim(),
  };
}

/**
 * Elementum dictionary entries occasionally come back decorated with the same
 * leading/trailing ";" or "/" markers used in elementum definitions. The
 * validators and semantic parsers treat those markers as notation, not as part
 * of the logical elementum code, so normalize them away at the dictionary edge.
 *
 * @param {string | undefined} code
 * @returns {string}
 */
function normalizeDictionaryReferenceCode(code) {
  return String(code || "")
    .trim()
    .replace(/^[;/]+/u, "")
    .replace(/[;/]+$/u, "");
}

/**
 * @param {string} value
 * @param {string} code
 * @returns {string}
 */
function extractPropertySignatureFragment(value, code) {
  const normalized = String(value || "")
    .trim()
    .replace(/^#\s*/u, "")
    .replace(/\s+-\s+.*$/u, "")
    .trim();
  if (!normalized || !code || !normalized.startsWith(code)) {
    return "";
  }
  return normalized.slice(code.length).replace(/\s+/g, "").trim();
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function splitElementumCodes(value) {
  return [...String(value || "")].filter((code) => /^[^\s{};,]$/u.test(code));
}

/**
 * @param {Record<string, {
 *   directDeps?: string[],
 *   inverseDeps?: string[],
 *   properties?: string[],
 *   propertySignatures?: Record<string, string>,
 * }>} defs
 * @returns {Map<string, Set<string>>}
 */
function buildElementumAdjacency(defs) {
  const adjacency = new Map();

  /**
   * @param {string} code
   * @returns {Set<string>}
   */
  const ensureNode = (code) => {
    if (!adjacency.has(code)) {
      adjacency.set(code, new Set());
    }
    return adjacency.get(code);
  };

  for (const [code, elementum] of Object.entries(defs || {})) {
    const node = ensureNode(code);
    for (const dependency of [
      ...(elementum?.directDeps || []),
      ...(elementum?.inverseDeps || []),
    ]) {
      node.add(dependency);
      ensureNode(dependency).add(code);
    }
  }

  return adjacency;
}

/**
 * @param {string} fromCode
 * @param {string} toCode
 * @param {Map<string, Set<string>>} adjacency
 * @param {number} [maxDepth=1]
 * @returns {boolean}
 */
function isElementReachable(fromCode, toCode, adjacency, maxDepth = 1) {
  if (!fromCode || !toCode) {
    return false;
  }
  if (fromCode === toCode) {
    return true;
  }

  const visited = new Set([fromCode]);
  const queue = [{ code: fromCode, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth >= maxDepth) {
      continue;
    }

    for (const nextCode of adjacency.get(current.code) || []) {
      if (nextCode === toCode) {
        return true;
      }
      if (visited.has(nextCode)) {
        continue;
      }
      visited.add(nextCode);
      queue.push({ code: nextCode, depth: current.depth + 1 });
    }
  }

  return false;
}

/**
 * @param {string[]} lines
 * @param {string} header
 * @param {string[]} canonicalLines
 * @param {ReadonlyArray<string>} reservedCodes
 * @returns {void}
 */
function normalizeDictionarySection(
  lines,
  header,
  canonicalLines,
  reservedCodes,
) {
  const headerIndex = getHeaderIndex(lines, header);
  if (headerIndex === -1) {
    return;
  }

  const reserved = new Set(reservedCodes);
  const startIndex = headerIndex + 1;
  const endIndex = getNextSectionIndex(lines, headerIndex);
  const existingLines = lines.slice(startIndex, endIndex).filter((line) => {
    const code = parseDictionaryCode(line);
    return !code || !reserved.has(code);
  });

  const normalizedExistingLines = existingLines.filter((line, index) => {
    if (index === 0 && line.trim() === "") {
      return false;
    }
    return true;
  });

  lines.splice(
    startIndex,
    endIndex - startIndex,
    ...canonicalLines,
    ...normalizedExistingLines,
  );
}

/**
 * @param {string} line
 * @returns {string}
 */
function getElementumCodeFromDefinition(line) {
  const match = line.trim().match(ELEMENTUM_DEF_REGEX);
  if (!match) {
    return "";
  }
  return match[1].replace(/[;/]/g, "");
}

/**
 * @returns {string[]}
 */
function buildKernelElementumLines() {
  /** @type {string[]} */
  const lines = [];
  for (const elementum of CSCHEMA_KERNEL_ELEMENTUMS) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(
      elementum.comment,
      elementum.definitionLine,
      elementum.dependencyLine,
      elementum.propertyLine,
      ",",
    );
  }
  return lines;
}

/**
 * @param {string[]} lines
 * @returns {void}
 */
function normalizeElementumsSection(lines) {
  const headerIndex = getHeaderIndex(lines, "# Elementums");
  if (headerIndex === -1) {
    return;
  }

  const reserved = new Set(CSCHEMA_KERNEL_ELEMENTUM_CODES);
  const startIndex = headerIndex + 1;
  const endIndex = getNextSectionIndex(lines, headerIndex);
  const sectionLines = lines.slice(startIndex, endIndex);
  const keptLines = [];
  let pendingCommentLines = [];

  for (let index = 0; index < sectionLines.length; index++) {
    const line = sectionLines[index];
    const trimmed = line.trim();

    if (!trimmed) {
      if (pendingCommentLines.length > 0) {
        pendingCommentLines.push(line);
      } else {
        keptLines.push(line);
      }
      continue;
    }

    if (trimmed.startsWith("#")) {
      pendingCommentLines.push(line);
      continue;
    }

    const elementumCode = getElementumCodeFromDefinition(line);
    if (elementumCode && reserved.has(elementumCode)) {
      pendingCommentLines = [];
      while (
        index < sectionLines.length &&
        sectionLines[index].trim() !== ","
      ) {
        index++;
      }
      continue;
    }

    if (pendingCommentLines.length > 0) {
      keptLines.push(...pendingCommentLines);
      pendingCommentLines = [];
    }
    keptLines.push(line);
  }

  if (pendingCommentLines.length > 0) {
    keptLines.push(...pendingCommentLines);
  }

  const trimmedKeptLines = [...keptLines];
  while (trimmedKeptLines.length > 0 && trimmedKeptLines[0].trim() === "") {
    trimmedKeptLines.shift();
  }

  const replacementLines = buildKernelElementumLines();
  if (trimmedKeptLines.length > 0) {
    replacementLines.push("", ...trimmedKeptLines);
  }

  lines.splice(startIndex, endIndex - startIndex, ...replacementLines);
}

/**
 * @param {string} cschemaText
 * @returns {string}
 */
export function ensureCschemaKernelIntegrity(cschemaText) {
  const text = normalizeLineEndings(cschemaText).trim();
  const lines = text ? text.split("\n") : [];

  ensureRequiredSections(lines);
  normalizeDictionarySection(
    lines,
    "# Elementum Dictionary",
    CSCHEMA_KERNEL_ELEMENTUMS.map(
      (elementum) => `# ${elementum.code} - ${elementum.name}`,
    ),
    CSCHEMA_KERNEL_ELEMENTUM_CODES,
  );
  normalizeDictionarySection(
    lines,
    "# Property Dictionary",
    CSCHEMA_KERNEL_PROPERTIES.map((property) => property.line),
    CSCHEMA_KERNEL_PROPERTY_CODES,
  );
  normalizeDictionarySection(
    lines,
    "# Source Dictionary",
    CSCHEMA_KERNEL_SOURCES.map((source) => source.line),
    CSCHEMA_KERNEL_SOURCE_CODES,
  );
  normalizeElementumsSection(lines);

  return `${lines
    .join("\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trimEnd()}\n`;
}

/**
 * @param {string[]} lines
 * @param {string} header
 * @param {string} code
 * @returns {DictionaryEntryMatch | null}
 */
function findDictionaryEntry(lines, header, code) {
  const headerIndex = getHeaderIndex(lines, header);
  if (headerIndex === -1) {
    return null;
  }
  const endIndex = getNextSectionIndex(lines, headerIndex);
  for (let index = headerIndex + 1; index < endIndex; index++) {
    if (parseDictionaryCode(lines[index]) === code) {
      return { lineIndex: index, rawLine: lines[index] };
    }
  }
  return null;
}

/**
 * @param {string[]} lines
 * @returns {Map<string, ElementumBlock[]>}
 */
function extractElementumBlocks(lines) {
  const headerIndex = getHeaderIndex(lines, "# Elementums");
  if (headerIndex === -1) {
    return new Map();
  }

  /** @type {Map<string, ElementumBlock[]>} */
  const blocks = new Map();
  const endIndex = getNextSectionIndex(lines, headerIndex);
  let pendingStartIndex = null;

  for (let index = headerIndex + 1; index < endIndex; index++) {
    const trimmed = lines[index].trim();
    if (!trimmed) {
      if (pendingStartIndex === null) {
        pendingStartIndex = index;
      }
      continue;
    }

    if (trimmed.startsWith("#")) {
      if (pendingStartIndex === null) {
        pendingStartIndex = index;
      }
      continue;
    }

    const code = getElementumCodeFromDefinition(lines[index]);
    if (!code) {
      if (trimmed === ",") {
        pendingStartIndex = null;
      }
      continue;
    }

    const blockStart = pendingStartIndex ?? index;
    let blockEnd = index;
    while (blockEnd < endIndex && lines[blockEnd].trim() !== ",") {
      blockEnd++;
    }
    if (blockEnd < endIndex) {
      blockEnd++;
    }

    const existingBlocks = blocks.get(code) || [];
    existingBlocks.push({
      startLine: blockStart + 1,
      lines: lines.slice(blockStart, blockEnd),
    });
    blocks.set(code, existingBlocks);

    pendingStartIndex = null;
    index = blockEnd - 1;
  }

  return blocks;
}

/**
 * @param {ElementumBlock} block
 * @returns {string[]}
 */
function getComparableElementumLines(block) {
  return block.lines
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && line !== ",");
}

/**
 * Validate cross-references that the deploy parser requires in order to create
 * complete records. This intentionally stays syntax-light and focuses on
 * references that otherwise cause silent skips during population.
 *
 * @param {string} cschemaText
 * @returns {CschemaKernelIssue[]}
 */
export function validateCschemaReferenceIntegrity(cschemaText) {
  const lines = normalizeLineEndings(cschemaText).split("\n");
  /** @type {Record<string, { name: string, line: number }>} */
  const elementumDict = {};
  /** @type {Record<string, { name: string, line: number }>} */
  const propertyDict = {};
  /** @type {Record<string, { name: string, line: number }>} */
  const sourceDict = {};
  /** @type {Record<string, { name: string, line: number, sourceCode: string, properties: string[], dependencies: string[] }>} */
  const elementums = {};

  let currentSection = "NONE";
  let currentDictionary = "";
  let currentElementumCode = "";
  let elementumParseState = "def";

  const dictionaryHeaderRegex =
    /^#\s*(Elementum|Property|Source|Role)\s*Dictionary/i;
  const sectionHeaderRegex =
    /^#\s*(Elementums|Property Mappings|Predicates and Validations|Access Grants|Webhooks|Cyclo Workflows)/i;

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const trimmed = lines[index].trim();
    if (!trimmed) {
      continue;
    }

    const dictionaryMatch = trimmed.match(dictionaryHeaderRegex);
    if (dictionaryMatch) {
      currentSection = "DICT";
      currentDictionary = dictionaryMatch[1].toUpperCase();
      continue;
    }

    const sectionMatch = trimmed.match(sectionHeaderRegex);
    if (sectionMatch) {
      currentDictionary = "";
      currentElementumCode = "";
      elementumParseState = "def";
      currentSection =
        sectionMatch[1].toUpperCase().replace(/\s+/g, "") === "ELEMENTUMS"
          ? "ELEMENTUM"
          : "OTHER";
      continue;
    }

    if (currentSection === "DICT") {
      const entry = parseDictionaryEntry(lines[index]);
      if (!entry) {
        continue;
      }
      if (currentDictionary === "ELEMENTUM") {
        elementumDict[entry.code] = { name: entry.name, line: lineNumber };
      } else if (currentDictionary === "PROPERTY") {
        propertyDict[entry.code] = { name: entry.name, line: lineNumber };
      } else if (currentDictionary === "SOURCE") {
        sourceDict[entry.code] = { name: entry.name, line: lineNumber };
      }
      continue;
    }

    if (currentSection !== "ELEMENTUM" || trimmed.startsWith("#")) {
      continue;
    }

    const cleanLine = trimmed.split("#")[0].trim();
    if (!cleanLine) {
      continue;
    }
    if (cleanLine === ",") {
      currentElementumCode = "";
      elementumParseState = "def";
      continue;
    }

    if (elementumParseState === "def") {
      const match = cleanLine.match(ELEMENTUM_DEF_REGEX);
      if (!match) {
        continue;
      }
      currentElementumCode = match[1].replace(/[;/]/g, "");
      elementums[currentElementumCode] = {
        name: elementumDict[currentElementumCode]?.name || currentElementumCode,
        line: lineNumber,
        sourceCode: match[2],
        properties: [],
        dependencies: [],
      };
      elementumParseState = "deps";
      continue;
    }

    if (elementumParseState === "deps") {
      const match = cleanLine.match(DEPENDENCY_LINE_REGEX);
      if (match && elementums[currentElementumCode]) {
        const [, directDeps, inverseDeps, bidirectionalDeps] = match;
        elementums[currentElementumCode].dependencies.push(
          ...splitElementumCodes(directDeps),
          ...splitElementumCodes(inverseDeps),
          ...splitElementumCodes(bidirectionalDeps),
        );
        continue;
      }
      elementumParseState = "props";
    }

    if (elementumParseState === "props" && elementums[currentElementumCode]) {
      PROPERTY_USAGE_REGEX.lastIndex = 0;
      for (const match of cleanLine.matchAll(PROPERTY_USAGE_REGEX)) {
        elementums[currentElementumCode].properties.push(match[1].trim());
      }
      elementumParseState = "sep";
    }
  }

  /** @type {CschemaKernelIssue[]} */
  const issues = [];
  for (const [code, elementum] of Object.entries(elementums)) {
    if (!elementumDict[code]) {
      issues.push({
        line: elementum.line,
        section: "elementum",
        severity: "error",
        code: "ELEM_MISSING_FROM_DICT",
        message: `Elementum "${code}" is used in the Elementums section but is missing from the Elementum Dictionary.`,
      });
    }

    if (!sourceDict[elementum.sourceCode]) {
      issues.push({
        line: elementum.line,
        section: "elementum",
        severity: "error",
        code: "UNDEFINED_SOURCE",
        message: `${elementum.name} references source "${elementum.sourceCode}" which is not in the Source Dictionary.`,
      });
    }

    for (const propertyCode of elementum.properties) {
      if (!propertyDict[propertyCode]) {
        issues.push({
          line: elementum.line,
          section: "elementum",
          severity: "error",
          code: "PROP_MISSING_FROM_DICT",
          message: `${elementum.name} uses property "${propertyCode}" but that property is missing from the Property Dictionary.`,
        });
      }
    }

    for (const dependencyCode of elementum.dependencies) {
      if (!elementumDict[dependencyCode] && !elementums[dependencyCode]) {
        issues.push({
          line: elementum.line,
          section: "dependency",
          severity: "error",
          code: "UNDEFINED_DEP",
          message: `${elementum.name} references dependency "${dependencyCode}" which is not in the Elementum Dictionary.`,
        });
      }
    }
  }

  return issues;
}

/**
 * Parse a CSchema document for semantic cross-reference validation. This is the
 * shared source of truth used by generation APIs and the console linter for
 * checks that go beyond fixed kernel/reference integrity.
 *
 * @param {string} cschemaText
 * @returns {{
 *   elementumDict: Record<string, { name: string, line: number }>,
 *   propertyDict: Record<string, { name: string, line: number }>,
 *   roleDict: Record<string, { name: string, line: number }>,
 *   elementumDefs: Record<string, { code: string, name: string, sourceCode: string, line: number, properties: string[], directDeps: string[], inverseDeps: string[] }>,
 *   propertyMappings: Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }>,
 *   predicates: Array<{ line: number, type: string, elemCode: string, propCode: string, operator: string, rightOperand: string, message: string, raw: string }>,
 *   cycloWorkflows: Array<{ line: number, steps: Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }> }>,
 *   usedPropCodes: Set<string>
 * }}
 */
export function parseCschemaForSemanticValidation(cschemaText) {
  const lines = normalizeLineEndings(cschemaText).split("\n");
  /** @type {Record<string, { name: string, line: number, type?: string }>} */
  const elementumDict = {};
  /** @type {Record<string, { name: string, line: number, signature?: string }>} */
  const propertyDict = {};
  /** @type {Record<string, { name: string, line: number }>} */
  const roleDict = {};
  /** @type {Record<string, { code: string, name: string, sourceCode: string, line: number, properties: string[], propertySignatures: Record<string, string>, directDeps: string[], inverseDeps: string[] }>} */
  const elementumDefs = {};
  /** @type {Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }>} */
  const propertyMappings = [];
  /** @type {Array<{ line: number, type: string, elemCode: string, propCode: string, operator: string, rightOperand: string, message: string, raw: string }>} */
  const predicates = [];
  /** @type {Array<{ line: number, steps: Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }> }>} */
  const cycloWorkflows = [];
  /** @type {Set<string>} */
  const usedPropCodes = new Set();

  let currentSection = "NONE";
  let currentDictionary = "";
  let currentElementumCode = "";
  let elementumParseState = "def";
  let pendingElementumMetadata = null;

  const dictionaryHeaderRegex =
    /^#\s*(Elementum|Property|Source|Role)\s*Dictionary/i;
  const sectionHeaderRegex =
    /^#\s*(Elementums|Property Mappings|Predicates and Validations|Access Grants|Webhooks|Cyclo Workflows)/i;
  /**
   * @param {string} stepsString
   * @param {number} lineNumber
   * @returns {Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }>}
   */
  function parseCycloSteps(stepsString, lineNumber) {
    /** @type {Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null, raw: string }>} */
    const steps = [];
    CYCLO_STEP_EXTRACTION_REGEX.lastIndex = 0;
    const matches = stepsString.match(CYCLO_STEP_EXTRACTION_REGEX);
    if (!matches) {
      return steps;
    }

    for (const stepStr of matches) {
      const step = parseCschemaPropertyMappingLine(stepStr, lineNumber);
      if (step) {
        steps.push(step);
      }
    }
    return steps;
  }

  for (let index = 0; index < lines.length; index++) {
    const lineNumber = index + 1;
    const trimmed = lines[index].trim();
    if (!trimmed) {
      continue;
    }

    const dictionaryMatch = trimmed.match(dictionaryHeaderRegex);
    if (dictionaryMatch) {
      currentSection = "DICT";
      currentDictionary = dictionaryMatch[1].toUpperCase();
      continue;
    }

    const sectionMatch = trimmed.match(sectionHeaderRegex);
    if (sectionMatch) {
      const name = sectionMatch[1].toUpperCase().replace(/\s+/g, "");
      if (name === "ELEMENTUMS") currentSection = "ELEMENTUM";
      else if (name === "PROPERTYMAPPINGS") currentSection = "MAPPINGS";
      else if (name === "PREDICATESANDVALIDATIONS")
        currentSection = "PREDICATES";
      else if (name === "CYCLOWORKFLOWS") currentSection = "CYCLOS";
      else currentSection = "OTHER";

      currentDictionary = "";
      currentElementumCode = "";
      elementumParseState = "def";

      const afterHeader = trimmed
        .substring(trimmed.indexOf(sectionMatch[1]) + sectionMatch[1].length)
        .trim();
      if (afterHeader && currentSection === "CYCLOS") {
        const cycloMatch = afterHeader.match(CYCLO_WORKFLOW_LINE_REGEX);
        if (cycloMatch) {
          cycloWorkflows.push({
            line: lineNumber,
            steps: parseCycloSteps(cycloMatch[1], lineNumber),
          });
        }
      }
      continue;
    }

    if (currentSection === "ELEMENTUM" && trimmed.startsWith("#")) {
      const headerMatch = trimmed.match(
        /^#\s+(.+?)\s+\((META|STRUCTURAL|COMPOSITE)\b/i,
      );
      if (headerMatch) {
        pendingElementumMetadata = {
          name: normalizeWhitespace(headerMatch[1]),
          type: headerMatch[2].toUpperCase(),
          line: lineNumber,
        };
      }
      continue;
    }

    if (trimmed.startsWith("#") && currentSection !== "DICT") {
      continue;
    }

    if (currentSection === "DICT") {
      if (!trimmed.startsWith("#")) {
        continue;
      }
      const entry = parseDictionaryEntry(lines[index]);
      if (!entry) {
        continue;
      }
      if (currentDictionary === "ELEMENTUM") {
        const existing = elementumDict[entry.code];
        const pendingType =
          pendingElementumMetadata &&
          normalizeWhitespace(pendingElementumMetadata.name) ===
            normalizeWhitespace(entry.name)
            ? pendingElementumMetadata.type
            : existing?.type;
        elementumDict[entry.code] = {
          name: entry.name,
          line: lineNumber,
          ...(pendingType ? { type: pendingType } : {}),
        };
      } else if (currentDictionary === "PROPERTY") {
        propertyDict[entry.code] = {
          name: entry.name,
          line: lineNumber,
          signature: extractPropertySignatureFragment(lines[index], entry.code),
        };
      } else if (currentDictionary === "ROLE") {
        roleDict[entry.code] = { name: entry.name, line: lineNumber };
      }
      continue;
    }

    if (currentSection === "ELEMENTUM") {
      const cleanLine = trimmed.split("#")[0].trim();
      if (!cleanLine) {
        continue;
      }
      if (cleanLine === ",") {
        currentElementumCode = "";
        elementumParseState = "def";
        pendingElementumMetadata = null;
        continue;
      }

      if (elementumParseState === "def") {
        const match = cleanLine.match(ELEMENTUM_DEF_REGEX);
        if (match) {
          const code = match[1].replace(/[;/]/g, "");
          currentElementumCode = code;
          const pendingType = pendingElementumMetadata?.type;
          const pendingName = pendingElementumMetadata?.name;
          if (elementumDict[code]) {
            if (pendingType) {
              elementumDict[code].type = pendingType;
            }
            if (pendingName && !elementumDict[code].name) {
              elementumDict[code].name = pendingName;
            }
          } else {
            elementumDict[code] = {
              name: pendingName || code,
              line: lineNumber,
              ...(pendingType ? { type: pendingType } : {}),
            };
          }
          if (!elementumDefs[code]) {
            elementumDefs[code] = {
              code,
              name: elementumDict[code]?.name || code,
              sourceCode: match[2],
              line: lineNumber,
              properties: [],
              propertySignatures: {},
              directDeps: [],
              inverseDeps: [],
            };
          }
          elementumParseState = "deps";
        }
        continue;
      }

      if (elementumParseState === "deps") {
        const match = cleanLine.match(DEPENDENCY_LINE_REGEX);
        if (match && elementumDefs[currentElementumCode]) {
          const [, directStr, inverseStr] = match;
          if (directStr) {
            elementumDefs[currentElementumCode].directDeps = Array.from(
              new Set([
                ...elementumDefs[currentElementumCode].directDeps,
                ...splitElementumCodes(directStr),
              ]),
            );
          }
          if (inverseStr) {
            elementumDefs[currentElementumCode].inverseDeps = Array.from(
              new Set([
                ...elementumDefs[currentElementumCode].inverseDeps,
                ...splitElementumCodes(inverseStr),
              ]),
            );
          }
          continue;
        }
        elementumParseState = "props";
      }

      if (
        elementumParseState === "props" &&
        elementumDefs[currentElementumCode]
      ) {
        PROPERTY_USAGE_REGEX.lastIndex = 0;
        for (const match of cleanLine.matchAll(PROPERTY_USAGE_REGEX)) {
          const code = match[1].trim();
          if (code) {
            elementumDefs[currentElementumCode].properties.push(code);
            const signature = extractPropertySignatureFragment(match[0], code);
            if (signature) {
              elementumDefs[currentElementumCode].propertySignatures[code] =
                signature;
            }
            usedPropCodes.add(code);
          }
        }
        elementumParseState = "sep";
      }
      continue;
    }

    if (currentSection === "MAPPINGS") {
      const cleanLine = trimmed.split("#")[0].trim();
      if (!cleanLine) {
        continue;
      }
      const mapping = parseCschemaPropertyMappingLine(cleanLine, lineNumber);
      if (mapping) {
        propertyMappings.push(mapping);
        usedPropCodes.add(mapping.srcProp);
        usedPropCodes.add(mapping.tgtProp);
      }
      continue;
    }

    if (currentSection === "PREDICATES") {
      const predicate = parseCschemaPredicateLine(trimmed, lineNumber);
      if (predicate) {
        predicates.push(predicate);
        usedPropCodes.add(predicate.propCode);
      }
      continue;
    }

    if (currentSection === "CYCLOS") {
      const cycloMatch = trimmed.match(CYCLO_WORKFLOW_LINE_REGEX);
      if (cycloMatch) {
        cycloWorkflows.push({
          line: lineNumber,
          steps: parseCycloSteps(cycloMatch[1], lineNumber),
        });
      }
    }
  }

  return {
    elementumDict,
    propertyDict,
    roleDict,
    elementumDefs,
    propertyMappings,
    predicates,
    cycloWorkflows,
    usedPropCodes,
  };
}

/**
 * Validates that a generated CSchema includes an actual project domain model,
 * not just the fixed system kernel. Reference/semantic validation can consider
 * a kernel-only schema syntactically valid, but the generator flow must reject
 * it because downstream forms, seeds, workflows, and access grants need domain
 * elementums, domain properties, and roles.
 *
 * @param {string} cschemaText
 * @param {{ minDomainElementums?: number, minDomainProperties?: number, requireRoles?: boolean }} [options]
 * @returns {CschemaKernelIssue[]}
 */
export function validateCschemaGenerationCompleteness(
  cschemaText,
  options = {},
) {
  const { elementumDict, propertyDict, roleDict, elementumDefs } =
    parseCschemaForSemanticValidation(cschemaText);

  const minDomainElementums = options.minDomainElementums ?? 3;
  const minDomainProperties = options.minDomainProperties ?? 3;
  const requireRoles = options.requireRoles ?? true;

  const kernelElementums = new Set(CSCHEMA_KERNEL_ELEMENTUM_CODES);
  const kernelProperties = new Set(CSCHEMA_KERNEL_PROPERTY_CODES);
  const domainElementums = Object.keys(elementumDefs).filter(
    (code) => !kernelElementums.has(code),
  );
  const domainDictionaryEntries = Object.keys(elementumDict).filter(
    (code) => !kernelElementums.has(code),
  );
  const domainProperties = Object.keys(propertyDict).filter(
    (code) => !kernelProperties.has(code),
  );
  const usedPropertyCodes = new Set(
    Object.values(elementumDefs).flatMap((elementum) => elementum.properties),
  );
  const domainElementumsWithProperties = domainElementums.filter(
    (code) => (elementumDefs[code]?.properties || []).length > 0,
  );
  const unusedDomainElementDictionaryEntries = domainDictionaryEntries.filter(
    (code) => !elementumDefs[code],
  );
  const unusedDomainPropertyDictionaryEntries = domainProperties.filter(
    (code) => !usedPropertyCodes.has(code),
  );
  /** @type {CschemaKernelIssue[]} */
  const issues = [];

  if (
    domainElementums.length < minDomainElementums ||
    domainDictionaryEntries.length < minDomainElementums
  ) {
    issues.push({
      line: 1,
      section: "elementum",
      severity: "error",
      code: "DOMAIN_SCHEMA_INCOMPLETE",
      message: `Generated schema only contains ${domainElementums.length} domain elementum(s). Step 1 must generate the project-specific domain model, not only the fixed system kernel.`,
    });
  }

  if (domainProperties.length < minDomainProperties) {
    issues.push({
      line: 1,
      section: "dictionary",
      severity: "error",
      code: "DOMAIN_PROPERTIES_INCOMPLETE",
      message: `Generated schema only contains ${domainProperties.length} domain property atom(s). Step 1 must include semantic properties for the project-specific elementums.`,
    });
  }

  if (
    domainElementums.length > 0 &&
    domainElementumsWithProperties.length === 0
  ) {
    issues.push({
      line: 1,
      section: "elementum",
      severity: "error",
      code: "DOMAIN_ELEMENTUMS_WITHOUT_PROPERTIES",
      message:
        "Generated domain elementums do not define properties. Every domain elementum must have schema-backed properties.",
    });
  }

  if (requireRoles && Object.keys(roleDict).length === 0) {
    issues.push({
      line: 1,
      section: "dictionary",
      severity: "error",
      code: "ROLE_DICTIONARY_EMPTY",
      message:
        "Generated schema has no roles. Step 1 must include project roles so Step 4 can generate access grants.",
    });
  }

  if (unusedDomainElementDictionaryEntries.length > 0) {
    const [firstUnusedCode] = unusedDomainElementDictionaryEntries;
    const firstUnusedName = elementumDict[firstUnusedCode]?.name || "Unknown";
    issues.push({
      line: elementumDict[firstUnusedCode]?.line || 1,
      section: "dictionary",
      severity: "error",
      code: "DOMAIN_UNUSED_ELEMENTUM_DICTIONARY_ENTRY",
      message: `Generated schema leaves ${unusedDomainElementDictionaryEntries.length} domain elementum dictionary entr${unusedDomainElementDictionaryEntries.length === 1 ? "y" : "ies"} unused (for example ${firstUnusedCode}/${firstUnusedName}). Step 1 must use every listed domain elementum code or remove it from the dictionary.`,
    });
  }

  if (unusedDomainPropertyDictionaryEntries.length > 0) {
    const [firstUnusedPropCode] = unusedDomainPropertyDictionaryEntries;
    const firstUnusedPropName =
      propertyDict[firstUnusedPropCode]?.name || "Unknown";
    issues.push({
      line: propertyDict[firstUnusedPropCode]?.line || 1,
      section: "dictionary",
      severity: "error",
      code: "DOMAIN_UNUSED_PROPERTY_DICTIONARY_ENTRY",
      message: `Generated schema leaves ${unusedDomainPropertyDictionaryEntries.length} domain property atom${unusedDomainPropertyDictionaryEntries.length === 1 ? "" : "s"} unused (for example ${firstUnusedPropCode}/${firstUnusedPropName}). Step 1 must use every listed domain property atom or remove it from the dictionary.`,
    });
  }

  return issues;
}

/**
 * @param {Record<string, { properties: string[] }>} defs
 * @param {string} propCode
 * @returns {string[]}
 */
function findElementumsWithProperty(defs, propCode) {
  return Object.entries(defs)
    .filter(([, elementum]) => elementum.properties.includes(propCode))
    .map(([code]) => code);
}

/**
 * @param {string} line
 * @param {number} lineNumber
 * @returns {{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw: string, logicJson: any, logicParseError: string | null, raw: string } | null}
 */
export function parseCschemaPropertyMappingLine(line, lineNumber = 1) {
  const cleanLine = String(line || "")
    .trim()
    .split("#")[0]
    .trim();
  const match = cleanLine.match(PROPERTY_MAPPING_LINE_REGEX);
  if (!match) {
    return null;
  }

  const [, srcElem, srcProp, op, rawLogic = "", tgtElem, tgtProp] = match;
  const logicRaw = String(rawLogic || "").trim();
  let logicJson = null;
  let logicParseError = null;
  if (logicRaw) {
    try {
      logicJson = JSON.parse(logicRaw);
    } catch (error) {
      logicParseError = error instanceof Error ? error.message : "Invalid JSON";
    }
  }

  return {
    line: lineNumber,
    srcElem,
    srcProp,
    op,
    tgtElem,
    tgtProp,
    logicRaw,
    logicJson,
    logicParseError,
    raw: cleanLine,
  };
}

/**
 * @param {string} line
 * @param {number} lineNumber
 * @returns {Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw: string, logicJson: any, logicParseError: string | null, raw: string }>}
 */
export function parseCschemaCycloWorkflowLine(line, lineNumber = 1) {
  const trimmed = String(line || "").trim();
  const cycloMatch = trimmed.match(CYCLO_WORKFLOW_LINE_REGEX);
  if (!cycloMatch) {
    return [];
  }

  /** @type {Array<{ line: number, srcElem: string, srcProp: string, op: string, tgtElem: string, tgtProp: string, logicRaw: string, logicJson: any, logicParseError: string | null, raw: string }>} */
  const steps = [];
  CYCLO_STEP_EXTRACTION_REGEX.lastIndex = 0;
  const matches = cycloMatch[1].match(CYCLO_STEP_EXTRACTION_REGEX);
  if (!matches) {
    return steps;
  }

  for (const stepText of matches) {
    const step = parseCschemaPropertyMappingLine(stepText, lineNumber);
    if (step) {
      steps.push(step);
    }
  }

  return steps;
}

/**
 * @param {string} line
 * @param {number} lineNumber
 * @returns {{ line: number, type: string, elemCode: string, propCode: string, operator: string, rightOperand: string, message: string, raw: string } | null}
 */
export function parseCschemaPredicateLine(line, lineNumber = 1) {
  const cleanLine = String(line || "")
    .trim()
    .split("#")[0]
    .trim();
  if (!cleanLine) {
    return null;
  }

  const match = cleanLine.match(
    /^\(\s*([VCT]):([^,\s]+)\s*,\s*([^,\s]+)\s*,\s*([^,]+)\s*,\s*([\s\S]*?)\s*,\s*"([^"]*)"\s*\)$/u,
  );
  if (!match) {
    return null;
  }

  return {
    line: lineNumber,
    type: match[1],
    elemCode: match[2],
    propCode: match[3],
    operator: match[4],
    rightOperand: match[5],
    message: match[6],
    raw: cleanLine,
  };
}

/**
 * @param {{ type: string, elemCode: string, propCode: string, operator: string, rightOperand: string, message: string }} predicate
 * @param {string} propCode
 * @returns {string}
 */
function rewriteCschemaPredicatePropertyCode(predicate, propCode) {
  return `(${predicate.type}:${predicate.elemCode},${propCode},${predicate.operator},${predicate.rightOperand},"${predicate.message}")`;
}

/**
 * @param {{ type: string, elemCode: string, propCode: string, operator: string, rightOperand: string, message: string }} predicate
 * @param {{ propCode?: string, operator?: string, rightOperand?: string, message?: string }} overrides
 * @returns {string}
 */
function rewriteCschemaPredicateLine(predicate, overrides = {}) {
  const nextPropCode = overrides.propCode ?? predicate.propCode;
  const nextOperator = overrides.operator ?? predicate.operator;
  const nextRightOperand = overrides.rightOperand ?? predicate.rightOperand;
  const nextMessage = overrides.message ?? predicate.message;
  return `(${predicate.type}:${predicate.elemCode},${nextPropCode},${nextOperator},${nextRightOperand},"${nextMessage}")`;
}

/**
 * @param {string} signature
 * @returns {{ typeMarker: string, required: boolean }}
 */
function parsePropertySignatureMetadata(signature) {
  const match = String(signature || "")
    .trim()
    .match(/^\(([^)]*)\)(!)?$/u);
  return {
    typeMarker: match?.[1] || "",
    required: Boolean(match?.[2]),
  };
}

/**
 * @param {{ operator: string, rightOperand: string }} predicate
 * @returns {boolean}
 */
function isRequiredStylePredicate(predicate) {
  return (
    String(predicate?.operator || "").trim() === "!" &&
    String(predicate?.rightOperand || "").trim() === ""
  );
}

/**
 * @param {string} message
 * @returns {boolean}
 */
function isNonNegativeValidationMessage(message) {
  return /\bnon-?negative\b|must not be negative/i.test(String(message || ""));
}

/**
 * @param {string} elemCode
 * @param {Record<string, { properties: string[] }>} elementumDefs
 * @param {Record<string, { name: string }>} propertyDict
 * @returns {Array<{ key: string, code: string, name: string, label: string }>}
 */
function getElementumPredicateProperties(
  elemCode,
  elementumDefs,
  propertyDict,
) {
  return (elementumDefs[elemCode]?.properties || []).map((code) => {
    const name = propertyDict[code]?.name || code;
    return {
      key: name,
      code,
      name,
      label: name,
    };
  });
}

/**
 * Access grants may be emitted either one per line or concatenated as the
 * compact CSchema form: (1[RWA]W)(1[R]U).
 *
 * @param {string} line
 * @param {number} lineNumber
 * @returns {Array<{ line: number, roleCode: string, permissions: string, elementumCode: string, raw: string }>}
 */
export function parseCschemaAccessGrantLine(line, lineNumber = 1) {
  const cleanLine = String(line || "")
    .trim()
    .split("#")[0]
    .trim();
  /** @type {Array<{ line: number, roleCode: string, permissions: string, elementumCode: string, raw: string }>} */
  const grants = [];

  if (!cleanLine) {
    return grants;
  }

  const singleGrantMatch = cleanLine.match(ACCESS_GRANT_LINE_REGEX);
  if (singleGrantMatch) {
    grants.push({
      line: lineNumber,
      roleCode: singleGrantMatch[1],
      permissions: singleGrantMatch[2],
      elementumCode: singleGrantMatch[3],
      raw: cleanLine,
    });
    return grants;
  }

  ACCESS_GRANT_TOKEN_REGEX.lastIndex = 0;
  for (const match of cleanLine.matchAll(ACCESS_GRANT_TOKEN_REGEX)) {
    grants.push({
      line: lineNumber,
      roleCode: match[1],
      permissions: match[2],
      elementumCode: match[3],
      raw: match[0],
    });
  }

  return grants;
}

/**
 * @param {string} eventsText
 * @returns {string[]}
 */
export function normalizeCschemaWebhookEvents(eventsText) {
  const normalizedEvents = [];
  const seen = new Set();
  const rawTokens = String(eventsText || "")
    .trim()
    .split(/[\s,|]+/u)
    .filter(Boolean);

  for (const rawToken of rawTokens) {
    const token = rawToken.trim().toUpperCase();
    const tokensToNormalize =
      /^[CUD]+$/u.test(token) && token.length > 1 ? token.split("") : [token];

    for (const candidate of tokensToNormalize) {
      const eventCode = WEBHOOK_EVENT_ALIASES[candidate];
      if (eventCode && !seen.has(eventCode)) {
        seen.add(eventCode);
        normalizedEvents.push(eventCode);
      }
    }
  }

  return normalizedEvents;
}

/**
 * @param {string} line
 * @param {number} lineNumber
 * @returns {{ line: number, elementumCode: string, url: string, events: string[], raw: string } | null}
 */
export function parseCschemaWebhookLine(line, lineNumber = 1) {
  const cleanLine = String(line || "")
    .trim()
    .split("#")[0]
    .trim();
  const match = cleanLine.match(WEBHOOK_LINE_REGEX);
  if (!match) {
    return null;
  }

  const [, elementumCode, url, eventsText] = match;
  const events = normalizeCschemaWebhookEvents(eventsText);
  if (!elementumCode || !url.trim() || events.length === 0) {
    return null;
  }

  return {
    line: lineNumber,
    elementumCode,
    url: url.trim(),
    events,
    raw: `(${elementumCode},"${url.trim()}",[${events.join(",")}])`,
  };
}

/**
 * @param {{ srcElem: string, srcProp: string, tgtElem: string, tgtProp: string }} mapping
 * @param {Record<string, { properties: string[] }>} elementumDefs
 * @returns {boolean}
 */
function isValidMappingReference(mapping, elementumDefs) {
  return Boolean(
    elementumDefs[mapping.srcElem]?.properties.includes(mapping.srcProp) &&
      elementumDefs[mapping.tgtElem]?.properties.includes(mapping.tgtProp),
  );
}

/**
 * @param {{ srcElem: string, srcProp: string, op?: string, tgtElem: string, tgtProp: string }} mapping
 * @returns {string}
 */
function mappingSignature(mapping) {
  return `${mapping.srcElem}.${mapping.srcProp}>${mapping.tgtElem}.${mapping.tgtProp}(${mapping.op || ""})`;
}

/**
 * @param {string | undefined} key
 * @returns {boolean}
 */
function isTransformationPropertyReferenceKey(key) {
  const normalizedKey = String(key || "")
    .trim()
    .toLowerCase();
  return (
    normalizedKey === "field" ||
    normalizedKey === "fields" ||
    normalizedKey === "source" ||
    normalizedKey === "sources" ||
    normalizedKey === "input" ||
    normalizedKey === "inputs" ||
    normalizedKey === "deduction" ||
    normalizedKey === "deductions" ||
    normalizedKey === "property" ||
    normalizedKey === "properties" ||
    normalizedKey === "prop" ||
    normalizedKey === "props" ||
    normalizedKey === "required_set_from_target_property" ||
    normalizedKey === "required_set_antecedent_property" ||
    normalizedKey.endsWith("_prop_code") ||
    normalizedKey.endsWith("_property_code")
  );
}

/**
 * @param {string | undefined} key
 * @returns {boolean}
 */
function isTransformationElementReferenceKey(key) {
  const normalizedKey = String(key || "")
    .trim()
    .toLowerCase();
  return (
    normalizedKey === "element" ||
    normalizedKey === "elements" ||
    normalizedKey === "elementum" ||
    normalizedKey === "elementums" ||
    normalizedKey.endsWith("_elem") ||
    normalizedKey.endsWith("_element") ||
    normalizedKey.endsWith("_elementum")
  );
}

/**
 * @param {{ srcElem: string, tgtElem: string }} mapping
 * @param {Record<string, {
 *   properties: string[],
 *   directDeps?: string[],
 *   inverseDeps?: string[],
 *   propertySignatures?: Record<string, string>,
 * }>} elementumDefs
 * @returns {Set<string>}
 */
function getAllowedTransformationPropertyCodes(mapping, elementumDefs) {
  return new Set([
    ...(elementumDefs[mapping.srcElem]?.properties || []),
    ...(elementumDefs[mapping.tgtElem]?.properties || []),
  ]);
}

/**
 * @param {{ srcElem: string, tgtElem: string }} mapping
 * @param {Record<string, {
 *   properties: string[],
 *   directDeps?: string[],
 *   inverseDeps?: string[],
 *   propertySignatures?: Record<string, string>,
 * }>} elementumDefs
 * @param {Map<string, Set<string>>} adjacency
 * @returns {Set<string>}
 */
function getAllowedTransformationElementCodes(
  mapping,
  elementumDefs,
  adjacency,
) {
  const allowed = new Set([mapping.srcElem, mapping.tgtElem]);
  for (const candidateCode of Object.keys(elementumDefs || {})) {
    if (
      isElementReachable(mapping.srcElem, candidateCode, adjacency, 1) ||
      isElementReachable(mapping.tgtElem, candidateCode, adjacency, 1)
    ) {
      allowed.add(candidateCode);
    }
  }
  return allowed;
}

/**
 * @param {{ srcElem: string, srcProp: string, tgtElem: string, tgtProp: string, logicRaw?: string, logicJson?: any, logicParseError?: string | null }} mapping
 * @param {Record<string, { properties: string[] }>} elementumDefs
 * @returns {Array<{ code: string, message: string }>}
 */
function collectTransformationLogicReferenceIssues(mapping, elementumDefs, propertyDict = null) {
  if (!mapping.logicRaw) {
    return [];
  }

  if (mapping.logicParseError) {
    return [
      {
        code: "MAPPING_LOGIC_INVALID_JSON",
        message: `Transformation logic is not valid JSON: ${mapping.logicParseError}.`,
      },
    ];
  }

  if (!mapping.logicJson || typeof mapping.logicJson !== "object") {
    return [
      {
        code: "MAPPING_LOGIC_INVALID_JSON",
        message:
          "Transformation logic must deserialize to a JSON object when logic is provided.",
      },
    ];
  }

  const adjacency = buildElementumAdjacency(elementumDefs);
  const allowedProperties = getAllowedTransformationPropertyCodes(
    mapping,
    elementumDefs,
  );
  if (propertyDict && typeof propertyDict === "object") {
    for (const code of Array.from(allowedProperties)) {
      const keyName = propertyDict[code]?.name;
      if (keyName) {
        allowedProperties.add(keyName);
      }
    }
  }
  const allowedElements = getAllowedTransformationElementCodes(
    mapping,
    elementumDefs,
    adjacency,
  );
  /** @type {Array<{ code: string, message: string }>} */
  const issues = [];

  const elemHasPropCodeOrName = (elemCode, ref) => {
    const t = String(ref || "").trim();
    if (!t) return false;
    const codes = elementumDefs[elemCode]?.properties || [];
    if (codes.includes(t)) return true;
    return Boolean(
      propertyDict &&
        typeof propertyDict === "object" &&
        codes.some((c) => propertyDict[c]?.name === t),
    );
  };

  /**
   * @param {unknown} value
   * @param {string} parentKey
   * @returns {void}
   */
  const visit = (value, parentKey = "") => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, parentKey);
      }
      return;
    }

    if (value && typeof value === "object") {
      for (const [childKey, childValue] of Object.entries(value)) {
        if (
          childKey === "mapping" ||
          childKey === "matrix" ||
          childKey === "allowed" ||
          childKey === "match" ||
          childKey === "template" ||
          childKey === "expression"
        ) {
          continue;
        }
        if (
          childKey === "match_properties" &&
          childValue &&
          typeof childValue === "object" &&
          !Array.isArray(childValue)
        ) {
          for (const [antPropRef, tgtPropRef] of Object.entries(childValue)) {
            if (!elemHasPropCodeOrName(mapping.srcElem, antPropRef)) {
              issues.push({
                code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                message: `match_properties antecedent key "${antPropRef}" does not exist on ${mapping.srcElem}.`,
              });
            }
            if (!elemHasPropCodeOrName(mapping.tgtElem, tgtPropRef)) {
              issues.push({
                code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                message: `match_properties target value "${tgtPropRef}" does not exist on ${mapping.tgtElem}.`,
              });
            }
          }
          continue;
        }
        if (
          childKey === "filter_antecedent" &&
          childValue &&
          typeof childValue === "object" &&
          !Array.isArray(childValue)
        ) {
          for (const antPropRef of Object.keys(childValue)) {
            if (!elemHasPropCodeOrName(mapping.srcElem, antPropRef)) {
              issues.push({
                code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                message: `filter_antecedent key "${antPropRef}" does not exist on ${mapping.srcElem}.`,
              });
            }
          }
          continue;
        }
        if (
          (childKey === "when" || childKey === "immutable_when") &&
          childValue &&
          typeof childValue === "object" &&
          !Array.isArray(childValue)
        ) {
          for (const tgtPropRef of Object.keys(childValue)) {
            if (!elemHasPropCodeOrName(mapping.tgtElem, tgtPropRef)) {
              issues.push({
                code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                message: `${childKey} key "${tgtPropRef}" does not exist on ${mapping.tgtElem}.`,
              });
            }
          }
          continue;
        }
        if (
          childKey === "invalidate_on_change" &&
          childValue &&
          typeof childValue === "object" &&
          !Array.isArray(childValue)
        ) {
          const whenObj = childValue.when;
          if (whenObj && typeof whenObj === "object" && !Array.isArray(whenObj)) {
            for (const tgtPropRef of Object.keys(whenObj)) {
              if (!elemHasPropCodeOrName(mapping.tgtElem, tgtPropRef)) {
                issues.push({
                  code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                  message: `invalidate_on_change.when key "${tgtPropRef}" does not exist on ${mapping.tgtElem}.`,
                });
              }
            }
          }
          const setObj = childValue.set;
          if (setObj && typeof setObj === "object" && !Array.isArray(setObj)) {
            for (const tgtPropRef of Object.keys(setObj)) {
              if (!elemHasPropCodeOrName(mapping.tgtElem, tgtPropRef)) {
                issues.push({
                  code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
                  message: `invalidate_on_change.set key "${tgtPropRef}" does not exist on ${mapping.tgtElem}.`,
                });
              }
            }
          }
          continue;
        }
        if (
          childKey === "default_if_missing" ||
          childKey === "allowed_tokens" ||
          childKey === "min_set" ||
          childKey === "monotone"
        ) {
          continue;
        }
        if (childKey === "required_set_from_target_property" && typeof childValue === "string") {
          if (!elemHasPropCodeOrName(mapping.tgtElem, childValue)) {
            issues.push({
              code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
              message: `required_set_from_target_property "${childValue}" does not exist on ${mapping.tgtElem}.`,
            });
          }
          continue;
        }
        if (childKey === "required_set_antecedent_property" && typeof childValue === "string") {
          if (!elemHasPropCodeOrName(mapping.srcElem, childValue)) {
            issues.push({
              code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
              message: `required_set_antecedent_property "${childValue}" does not exist on ${mapping.srcElem}.`,
            });
          }
          continue;
        }
        visit(childValue, childKey);
      }
      return;
    }

    if (typeof value !== "string") {
      return;
    }

    const trimmed = value.trim();
    if (!trimmed) {
      return;
    }

    const dottedMatch = trimmed.match(/^([^.\s]+)\.([^.\s]+)$/u);
    if (dottedMatch) {
      const [, elemCode, propCode] = dottedMatch;
      if (!elementumDefs[elemCode]) {
        issues.push({
          code: "MAPPING_LOGIC_UNDEFINED_ELEMENTUM",
          message: `Transformation logic references undefined elementum "${elemCode}".`,
        });
        return;
      }
      if (!allowedElements.has(elemCode)) {
        issues.push({
          code: "MAPPING_LOGIC_DISCONNECTED_ELEMENTUM",
          message: `Transformation logic references ${elemCode}.${propCode}, but ${elemCode} is not the mapped elementum or a directly connected dependency.`,
        });
        return;
      }
      const elemPropCodes = elementumDefs[elemCode]?.properties || [];
      const hasPropCodeOrName =
        elemPropCodes.includes(propCode) ||
        (propertyDict &&
          typeof propertyDict === "object" &&
          elemPropCodes.some((c) => propertyDict[c]?.name === propCode));
      if (!hasPropCodeOrName) {
        issues.push({
          code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
          message: `Transformation logic references ${elemCode}.${propCode}, but property "${propCode}" is not assigned to ${elemCode}.`,
        });
      }
      return;
    }

    if (isTransformationPropertyReferenceKey(parentKey)) {
      if (!allowedProperties.has(trimmed)) {
        issues.push({
          code: "MAPPING_LOGIC_PROP_NOT_ON_ELEM",
          message: `Transformation logic references property "${trimmed}", but it does not exist on ${mapping.srcElem} or ${mapping.tgtElem}.`,
        });
      }
      return;
    }

    if (isTransformationElementReferenceKey(parentKey)) {
      if (!elementumDefs[trimmed]) {
        issues.push({
          code: "MAPPING_LOGIC_UNDEFINED_ELEMENTUM",
          message: `Transformation logic references undefined elementum "${trimmed}".`,
        });
        return;
      }
      if (!allowedElements.has(trimmed)) {
        issues.push({
          code: "MAPPING_LOGIC_DISCONNECTED_ELEMENTUM",
          message: `Transformation logic references elementum "${trimmed}", but it is not the mapped elementum or a directly connected dependency.`,
        });
      }
    }
  };

  visit(mapping.logicJson);

  return issues;
}

/**
 * @param {string} line
 * @param {Record<string, { signature?: string, name?: string, line?: number }>} propertyDict
 * @returns {{ line: string, repaired: number, examples: string[] }}
 */
function normalizePropertyUsageLineSignatures(line, propertyDict) {
  let repaired = 0;
  /** @type {string[]} */
  const examples = [];

  const normalizedLine = String(line || "").replace(
    PROPERTY_USAGE_REGEX,
    (match, code, _predicate, whitespace) => {
      const normalizedCode = String(code || "").trim();
      const expectedSignature = propertyDict[normalizedCode]?.signature || "";
      if (!normalizedCode || !expectedSignature) {
        return match;
      }

      const actualSignature = extractPropertySignatureFragment(
        String(match || "").trim(),
        normalizedCode,
      );
      if (!actualSignature || actualSignature === expectedSignature) {
        return match;
      }

      repaired += 1;
      if (examples.length < 5) {
        examples.push(
          `${normalizedCode}: ${actualSignature} -> ${expectedSignature}`,
        );
      }
      return `${normalizedCode}${expectedSignature}${whitespace || ""}`;
    },
  );

  return {
    line: normalizedLine,
    repaired,
    examples,
  };
}

/**
 * Sanitizes AI-generated executable CSchema sections against the actual schema
 * catalog. Invalid generated references are removed instead of allowing one bad
 * hallucinated mapping to block the entire step. This keeps validation strict
 * while making generation resilient.
 *
 * @param {string} cschemaText
 * @returns {{ cschema: string, warnings: string[] }}
 */
const REMAP_CANDIDATE_PROPERTY_CODES = [
  ..."ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ",
  ..."АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЭЮЯ",
  ..."αβγδεζηθικλμνξοπρστυφχψω",
  ..."абвгдежзийклмнопрстуфхцчшщыэюя",
];

function escapeRegexLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function remapReservedKernelPropertyReuse(text) {
  const { elementumDefs, propertyDict } = parseCschemaForSemanticValidation(text);
  const kernelElemCodes = new Set(CSCHEMA_KERNEL_ELEMENTUM_CODES);
  const reservedPropCodes = new Set(CSCHEMA_RESERVED_KERNEL_PROPERTY_CODES);

  const reusedCodes = new Set();
  for (const [elemCode, elem] of Object.entries(elementumDefs)) {
    if (kernelElemCodes.has(elemCode)) continue;
    for (const propCode of elem.properties) {
      if (reservedPropCodes.has(propCode)) reusedCodes.add(propCode);
    }
  }
  if (reusedCodes.size === 0) {
    return { text, warnings: [] };
  }

  const usedCodes = new Set([
    ...Object.keys(propertyDict),
    ...CSCHEMA_KERNEL_PROPERTY_CODES,
  ]);
  const lines = text.split("\n");
  const propDictHeader = getHeaderIndex(lines, "# Property Dictionary");
  // Recover the intended domain property name when the LLM declared a second `# <code>(...) - <domain_name>`
  // entry colliding with a System Kernel code (e.g., `# н(s) - category`, `# ж(s) - disposition`).
  const domainCollisionNames = new Map();
  if (propDictHeader !== -1) {
    const propDictEnd = getNextSectionIndex(lines, propDictHeader);
    for (let i = propDictHeader + 1; i < propDictEnd; i++) {
      const m = lines[i].trim().match(/^#\s*([^\s(]+)(?:\([^)]*\))?!?\s*-\s*([A-Za-z0-9_]+)/);
      if (!m) continue;
      const [, pCode, pName] = m;
      if (!reusedCodes.has(pCode)) continue;
      const kernelName = String(propertyDict[pCode]?.name || "").trim();
      if (pName && pName !== kernelName) {
        domainCollisionNames.set(pCode, pName);
      }
    }
  }

  const remap = new Map();
  const extraDictLines = [];
  for (const kcode of reusedCodes) {
    const fresh = REMAP_CANDIDATE_PROPERTY_CODES.find((c) => !usedCodes.has(c));
    if (!fresh) continue;
    usedCodes.add(fresh);
    const meta = propertyDict[kcode] || {};
    const recoveredName = domainCollisionNames.get(kcode);
    const rawName = recoveredName
      ? recoveredName.replace(/[^a-zA-Z0-9_]/g, "_")
      : `domain_${String(meta.name || meta.key || "value").replace(/[^a-zA-Z0-9_]/g, "_")}`;
    remap.set(kcode, fresh);
    extraDictLines.push(
      `# ${fresh} - ${rawName}`,
    );
  }
  if (remap.size === 0) {
    return { text, warnings: [] };
  }

  if (propDictHeader !== -1) {
    lines.splice(propDictHeader + 1, 0, ...extraDictLines);
  }

  const elementumsHeader = getHeaderIndex(lines, "# Elementums");
  if (elementumsHeader !== -1) {
    const elementumsEnd = getNextSectionIndex(lines, elementumsHeader);
    let state = "def";
    let curElem = "";
    for (let i = elementumsHeader + 1; i < elementumsEnd; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const clean = trimmed.split("#")[0].trim();
      if (!clean) continue;
      if (clean === ",") {
        state = "def";
        curElem = "";
      } else if (state === "def") {
        curElem = getElementumCodeFromDefinition(clean) || "";
        if (curElem) state = "deps";
      } else if (state === "deps") {
        state = "props";
      } else if (state === "props") {
        if (!kernelElemCodes.has(curElem)) {
          for (const [oldCode, newCode] of remap.entries()) {
            const re = new RegExp(`(^|\\s)${escapeRegexLiteral(oldCode)}(?=\\()`, "g");
            lines[i] = lines[i].replace(re, `$1${newCode}`);
          }
        }
        state = "sep";
      }
    }
  }

  // Also rewrite non-kernel references in Property Mappings, Predicates, and Cyclo Workflows
  const rewriteRefLine = (line) => {
    let out = line;
    for (const [oldCode, newCode] of remap.entries()) {
      const esc = escapeRegexLiteral(oldCode);
      // <Elem.prop> where Elem is not a kernel elementum
      out = out.replace(new RegExp(`<([A-Za-z0-9])\\.${esc}>`, "g"), (m, e) =>
        kernelElemCodes.has(e) ? m : `<${e}.${newCode}>`,
      );
      // (V:Elem,prop,...) where Elem is not a kernel elementum
      out = out.replace(new RegExp(`(\\(\\s*(?:[VCT]:)?([A-Za-z0-9])\\s*,\\s*)${esc}(?=\\s*,)`, "g"), (m, prefix, e) =>
        kernelElemCodes.has(e) ? m : `${prefix}${newCode}`,
      );
    }
    return out;
  };

  for (const headerName of ["# Property Mappings", "# Predicates and Validations", "# Cyclo Workflows"]) {
    const start = getHeaderIndex(lines, headerName);
    if (start === -1) continue;
    const end = getNextSectionIndex(lines, start);
    for (let i = start + 1; i < end; i++) {
      if (!lines[i].trim() || lines[i].trim().startsWith("#")) continue;
      lines[i] = rewriteRefLine(lines[i]);
    }
  }

  const warningList = [
    `Remapped ${remap.size} reserved kernel property code(s) reused on domain elementums (${Array.from(remap.entries()).map(([k, v]) => `${k}->${v}`).join(", ")}).`,
  ];
  return { text: lines.join("\n"), warnings: warningList };
}

export function sanitizeGeneratedCschemaRuntimeSections(cschemaText) {
  const normalizedInput = normalizeLineEndings(cschemaText);
  const { text, warnings: kernelRemapWarnings } =
    remapReservedKernelPropertyReuse(normalizedInput);
  const lines = text ? text.split("\n") : [];
  const { elementumDefs, propertyDict, propertyMappings, roleDict } =
    parseCschemaForSemanticValidation(text);

  /** @type {string[]} */
  const warnings = [...kernelRemapWarnings];
  let prunedDependencies = 0;
  let repairedPropertySignatures = 0;
  /** @type {string[]} */
  const propertySignatureExamples = [];
  const kernelPropertyCodes = new Set(CSCHEMA_KERNEL_PROPERTY_CODES);
  const usedElementumPropertyCodes = new Set(
    Object.values(elementumDefs).flatMap((elementum) => elementum.properties),
  );
  const unusedDomainPropertyCodes = new Set(
    Object.keys(propertyDict).filter(
      (code) =>
        !kernelPropertyCodes.has(code) && !usedElementumPropertyCodes.has(code),
    ),
  );

  const elementumsHeader = getHeaderIndex(lines, "# Elementums");
  if (elementumsHeader !== -1) {
    const elementumsEnd = getNextSectionIndex(lines, elementumsHeader);
    let elementumParseState = "def";
    let currentElementumCode = "";
    const kernelCodes = new Set(CSCHEMA_KERNEL_ELEMENTUM_CODES);

    for (let index = elementumsHeader + 1; index < elementumsEnd; index++) {
      const trimmed = lines[index].trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }

      const cleanLine = trimmed.split("#")[0].trim();
      if (!cleanLine) {
        continue;
      }

      if (cleanLine === ",") {
        elementumParseState = "def";
        currentElementumCode = "";
        continue;
      }

      if (elementumParseState === "def") {
        currentElementumCode = getElementumCodeFromDefinition(cleanLine);
        if (currentElementumCode) {
          elementumParseState = "deps";
        }
        continue;
      }

      if (elementumParseState === "deps") {
        if (!kernelCodes.has(currentElementumCode)) {
          const depMatch = cleanLine.match(DEPENDENCY_LINE_REGEX);
          if (depMatch) {
            const [fullMatch, directDeps, inverseDeps, bidirectionalDeps, propModes] = depMatch;
            const filterValid = (raw) =>
              splitElementumCodes(raw)
                .filter((code) => Boolean(elementumDefs[code]))
                .join("");
            const rebuilt = `{${filterValid(directDeps)};${filterValid(inverseDeps)};${filterValid(bidirectionalDeps)}}{${propModes || ""}}`;
            if (rebuilt !== fullMatch) {
              lines[index] = lines[index].replace(fullMatch, rebuilt);
              prunedDependencies++;
              warnings.push(
                `Pruned undefined dependency reference(s) on elementum ${currentElementumCode} (${fullMatch} -> ${rebuilt})`,
              );
            }
          }
        }
        elementumParseState = "props";
        continue;
      }

      if (elementumParseState === "props") {
        if (kernelCodes.has(currentElementumCode)) {
          elementumParseState = "sep";
          continue;
        }
        const normalized = normalizePropertyUsageLineSignatures(
          lines[index],
          propertyDict,
        );
        if (normalized.repaired > 0) {
          lines[index] = normalized.line;
          repairedPropertySignatures += normalized.repaired;
          propertySignatureExamples.push(...normalized.examples);
        }
        elementumParseState = "sep";
      }
    }
  }

  const {
    removed: removedUnusedPropertyEntries,
    examples: unusedPropertyEntryExamples,
  } = removeDictionaryEntries(
    lines,
    "# Property Dictionary",
    unusedDomainPropertyCodes,
  );

  const ID_LIKE_PROP_RE = /^(id|uuid|slug|number|email|name|title|.*_id|.+id)$/i;
  const STATE_LIKE_PROP_RE = /^(status|state|stage|enablement_?state|verification_?status|lifecycle_?state|workflow_?state|enabled|active|deleted)$/i;

  const repairOrDropIdTransitionMapping = (mapping) => {
    if (mapping.op !== "v" || !mapping.logicJson) {
      return { mapping, drop: false };
    }
    const parsedLogic = mapping.logicJson;
    if (
      !parsedLogic ||
      String(parsedLogic.type || "").toUpperCase() !== "VALIDATE_TRANSITION"
    ) {
      return { mapping, drop: false };
    }
    const srcPropName = String(
      propertyDict[mapping.srcProp]?.name || "",
    ).trim();
    if (!srcPropName || !ID_LIKE_PROP_RE.test(srcPropName)) {
      return { mapping, drop: false };
    }
    const elemDef = elementumDefs[mapping.srcElem];
    const candidateCode = (elemDef?.properties || []).find((pCode) => {
      const pName = String(propertyDict[pCode]?.name || "").trim();
      return pName && STATE_LIKE_PROP_RE.test(pName);
    });
    if (!candidateCode) {
      warnings.push(
        `Removed VALIDATE_TRANSITION bound to identifier property ${mapping.srcElem}.${mapping.srcProp} (${srcPropName}) with no state property on elementum`,
      );
      return { mapping, drop: true };
    }
    const targetCode =
      mapping.tgtElem === mapping.srcElem &&
      mapping.tgtProp === mapping.srcProp
        ? candidateCode
        : mapping.tgtProp;
    const repairedRaw = `<${mapping.srcElem}.${candidateCode}>(${mapping.op}:${mapping.logicRaw})<${mapping.tgtElem}.${targetCode}>`;
    warnings.push(
      `Repaired VALIDATE_TRANSITION property ${mapping.srcElem}.${mapping.srcProp} (${srcPropName}) -> ${mapping.srcElem}.${candidateCode} (${propertyDict[candidateCode]?.name})`,
    );
    return {
      mapping: {
        ...mapping,
        srcProp: candidateCode,
        tgtProp: targetCode,
        raw: repairedRaw,
      },
      drop: false,
    };
  };

  const validPropertyMappingLines = [];
  const validPropertyMappingSignatures = new Set();
  let removedPropertyMappings = 0;
  const propertyMappingExamples = [];

  const propertyMappingHeader = getHeaderIndex(lines, "# Property Mappings");
  if (propertyMappingHeader !== -1) {
    const propertyMappingEnd = getNextSectionIndex(
      lines,
      propertyMappingHeader,
    );
    for (
      let index = propertyMappingHeader + 1;
      index < propertyMappingEnd;
      index++
    ) {
      const trimmed = lines[index].trim();
      if (!trimmed || /^#\s*=+$/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith("#")) {
        validPropertyMappingLines.push(lines[index]);
        continue;
      }

      const parsedMapping = parseCschemaPropertyMappingLine(lines[index], index + 1);
      if (!parsedMapping) {
        removedPropertyMappings++;
        if (propertyMappingExamples.length < 5) {
          propertyMappingExamples.push(trimmed);
        }
        continue;
      }

      const { mapping, drop: dropTransition } = repairOrDropIdTransitionMapping(parsedMapping);
      if (dropTransition) {
        removedPropertyMappings++;
        if (propertyMappingExamples.length < 5) {
          propertyMappingExamples.push(parsedMapping.raw);
        }
        continue;
      }

      if (!isValidMappingReference(mapping, elementumDefs)) {
        removedPropertyMappings++;
        if (propertyMappingExamples.length < 5) {
          propertyMappingExamples.push(mapping.raw);
        }
        continue;
      }

      const mappingLogicIssues = collectTransformationLogicReferenceIssues(
        mapping,
        elementumDefs,
        propertyDict,
      );
      if (mappingLogicIssues.length > 0) {
        removedPropertyMappings++;
        if (propertyMappingExamples.length < 5) {
          propertyMappingExamples.push(
            `${mapping.raw} [${mappingLogicIssues[0].code}]`,
          );
        }
        continue;
      }

      const signature = mappingSignature(mapping);
      if (!validPropertyMappingSignatures.has(signature)) {
        validPropertyMappingSignatures.add(signature);
        validPropertyMappingLines.push(mapping.raw);
      }
    }
  } else {
    for (const rawMapping of propertyMappings) {
      const { mapping, drop: dropTransition } = repairOrDropIdTransitionMapping(rawMapping);
      if (!dropTransition && isValidMappingReference(mapping, elementumDefs)) {
        const signature = mappingSignature(mapping);
        if (!validPropertyMappingSignatures.has(signature)) {
          validPropertyMappingSignatures.add(signature);
          validPropertyMappingLines.push(mapping.raw);
        }
      }
    }
  }

  const validCycloLines = [];
  let removedCycloSteps = 0;
  let removedCycloWorkflows = 0;
  const cycloExamples = [];
  const cycloHeader = getHeaderIndex(lines, "# Cyclo Workflows");
  if (cycloHeader !== -1) {
    const cycloEnd = getNextSectionIndex(lines, cycloHeader);
    for (let index = cycloHeader + 1; index < cycloEnd; index++) {
      const trimmed = lines[index].trim();
      if (!trimmed || /^#\s*=+$/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith("#")) {
        validCycloLines.push(lines[index]);
        continue;
      }

      const steps = parseCschemaCycloWorkflowLine(lines[index], index + 1);
      const validSteps = [];
      for (const rawStep of steps) {
        const { mapping: step, drop: dropStep } = repairOrDropIdTransitionMapping(rawStep);
        if (dropStep) {
          removedCycloSteps++;
          if (cycloExamples.length < 5) {
            cycloExamples.push(rawStep.raw);
          }
          continue;
        }
        if (!isValidMappingReference(step, elementumDefs)) {
          removedCycloSteps++;
          if (cycloExamples.length < 5) {
            cycloExamples.push(step.raw);
          }
          continue;
        }

        const stepLogicIssues = collectTransformationLogicReferenceIssues(
          step,
          elementumDefs,
          propertyDict,
        );
        if (stepLogicIssues.length > 0) {
          removedCycloSteps++;
          if (cycloExamples.length < 5) {
            cycloExamples.push(`${step.raw} [${stepLogicIssues[0].code}]`);
          }
          continue;
        }

        validSteps.push(step.raw);
        if (step.op !== "v") {
          const signature = mappingSignature(step);
          if (!validPropertyMappingSignatures.has(signature)) {
            validPropertyMappingSignatures.add(signature);
            validPropertyMappingLines.push(step.raw);
          }
        }
      }

      if (validSteps.length === 0) {
        removedCycloWorkflows++;
        continue;
      }
      validCycloLines.push(`([${validSteps.join("],[")}])`);
    }
  }

  const validPredicateLines = [];
  let removedPredicates = 0;
  let repairedPredicates = 0;
  let normalizedPredicates = 0;
  const predicateExamples = [];
  const predicateRepairExamples = [];
  const predicateNormalizationExamples = [];
  const predicatesHeader = getHeaderIndex(
    lines,
    "# Predicates and Validations",
  );
  if (predicatesHeader !== -1) {
    const predicatesEnd = getNextSectionIndex(lines, predicatesHeader);
    for (let index = predicatesHeader + 1; index < predicatesEnd; index++) {
      const trimmed = lines[index].trim();
      if (!trimmed || /^#\s*=+$/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith("#")) {
        validPredicateLines.push(lines[index]);
        continue;
      }

      const predicate = parseCschemaPredicateLine(trimmed, index + 1);
      if (!predicate) {
        removedPredicates++;
        if (predicateExamples.length < 5) {
          predicateExamples.push(trimmed);
        }
        continue;
      }

      if (
        !elementumDefs[predicate.elemCode]?.properties.includes(
          predicate.propCode,
        )
      ) {
        removedPredicates++;
        if (predicateExamples.length < 5) {
          predicateExamples.push(trimmed);
        }
        continue;
      }

      if (
        typeof predicate.rightOperand === "string" &&
        predicate.rightOperand.trim() === predicate.propCode &&
        ["=", "!=", "<", ">", "<=", ">="].includes(predicate.operator)
      ) {
        removedPredicates++;
        if (predicateExamples.length < 5) {
          predicateExamples.push(trimmed);
        }
        continue;
      }

      const predicateProperties = getElementumPredicateProperties(
        predicate.elemCode,
        elementumDefs,
        propertyDict,
      );
      const currentFieldKey =
        propertyDict[predicate.propCode]?.name || predicate.propCode;
      const targetFieldKey = resolveValidationMessageFieldKey(
        currentFieldKey,
        predicate.message,
        predicateProperties,
      );
      const targetProperty = predicateProperties.find(
        (property) => property.key === targetFieldKey,
      );
      const rightOperandTrimmed = String(predicate.rightOperand || "").trim();
      const rightOperandReferencesProperty = Boolean(
        rightOperandTrimmed &&
          elementumDefs[predicate.elemCode]?.properties.includes(
            rightOperandTrimmed,
          ),
      );

      if (
        predicate.type === "T" &&
        !rightOperandReferencesProperty &&
        ID_LIKE_PROP_RE.test(currentFieldKey) &&
        predicate.operator === "=" &&
        rightOperandTrimmed.toLowerCase() !== "null"
      ) {
        const stateProp = predicateProperties.find((p) =>
          STATE_LIKE_PROP_RE.test(String(p.key || "").trim()),
        );
        if (!stateProp) {
          removedPredicates++;
          if (predicateExamples.length < 5) {
            predicateExamples.push(trimmed);
          }
          continue;
        }
        if (stateProp.code !== predicate.propCode) {
          repairedPredicates++;
          if (predicateRepairExamples.length < 5) {
            predicateRepairExamples.push(
              `${predicate.elemCode}.${predicate.propCode} -> ${predicate.elemCode}.${stateProp.code}`,
            );
          }
          predicate.propCode = stateProp.code;
        }
      }

      if (
        predicate.type === "V" &&
        !rightOperandReferencesProperty &&
        targetProperty?.code &&
        targetProperty.code !== predicate.propCode
      ) {
        repairedPredicates++;
        if (predicateRepairExamples.length < 5) {
          predicateRepairExamples.push(
            `${predicate.elemCode}.${predicate.propCode} -> ${predicate.elemCode}.${targetProperty.code}`,
          );
        }
        const repairedPredicateLine = rewriteCschemaPredicateLine(predicate, {
          propCode: targetProperty.code,
        });
        validPredicateLines.push(repairedPredicateLine);
        continue;
      }

      const predicateElementumDefs =
        /** @type {Record<string, { propertySignatures?: Record<string, string> }>} */ (
          elementumDefs
        );
      const predicatePropertyDict =
        /** @type {Record<string, { signature?: string }>} */ (propertyDict);
      const signature =
        predicateElementumDefs[predicate.elemCode]?.propertySignatures?.[
          predicate.propCode
        ] ||
        predicatePropertyDict[predicate.propCode]?.signature ||
        "";
      const signatureMeta = parsePropertySignatureMetadata(signature);

      if (isRequiredStylePredicate(predicate) && !signatureMeta.required) {
        removedPredicates++;
        if (predicateExamples.length < 5) {
          predicateExamples.push(
            `${trimmed} [OPTIONAL_FIELD_REQUIRED_PREDICATE]`,
          );
        }
        continue;
      }

      if (
        isNonNegativeValidationMessage(predicate.message) &&
        String(predicate.operator || "").trim() === ">" &&
        String(predicate.rightOperand || "").trim() === "0"
      ) {
        normalizedPredicates++;
        if (predicateNormalizationExamples.length < 5) {
          predicateNormalizationExamples.push(
            `${predicate.elemCode}.${predicate.propCode}: >0 -> >=0`,
          );
        }
        validPredicateLines.push(
          rewriteCschemaPredicateLine(predicate, {
            operator: ">=",
          }),
        );
        continue;
      }

      validPredicateLines.push(predicate.raw);
    }
  }

  const validAccessGrantLines = [];
  const validAccessGrantSignatures = new Set();
  let removedAccessGrants = 0;
  const accessExamples = [];
  const accessHeader = getHeaderIndex(lines, "# Access Grants");
  if (accessHeader !== -1) {
    const accessEnd = getNextSectionIndex(lines, accessHeader);
    for (let index = accessHeader + 1; index < accessEnd; index++) {
      const trimmed = lines[index].trim();
      if (!trimmed || /^#\s*=+$/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith("#")) {
        validAccessGrantLines.push(lines[index]);
        continue;
      }

      const grants = parseCschemaAccessGrantLine(lines[index], index + 1);
      if (grants.length === 0) {
        removedAccessGrants++;
        if (accessExamples.length < 5) {
          accessExamples.push(trimmed);
        }
        continue;
      }

      for (const grant of grants) {
        if (!roleDict[grant.roleCode] || !elementumDefs[grant.elementumCode]) {
          removedAccessGrants++;
          if (accessExamples.length < 5) {
            accessExamples.push(grant.raw);
          }
          continue;
        }

        const signature = `${grant.roleCode}[${grant.permissions}]${grant.elementumCode}`;
        if (!validAccessGrantSignatures.has(signature)) {
          validAccessGrantSignatures.add(signature);
          validAccessGrantLines.push(grant.raw);
        }
      }
    }
  }

  const validWebhookLines = [];
  let removedWebhooks = 0;
  const webhookExamples = [];
  const webhooksHeader = getHeaderIndex(lines, "# Webhooks");
  if (webhooksHeader !== -1) {
    const webhooksEnd = getNextSectionIndex(lines, webhooksHeader);
    for (let index = webhooksHeader + 1; index < webhooksEnd; index++) {
      const trimmed = lines[index].trim();
      if (!trimmed || /^#\s*=+$/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith("#")) {
        validWebhookLines.push(lines[index]);
        continue;
      }

      const webhook = parseCschemaWebhookLine(lines[index], index + 1);
      if (!webhook || !elementumDefs[webhook.elementumCode]) {
        removedWebhooks++;
        if (webhookExamples.length < 5) {
          webhookExamples.push(trimmed);
        }
        continue;
      }

      validWebhookLines.push(webhook.raw);
    }
  }

  replaceSectionLines(lines, "# Property Mappings", validPropertyMappingLines);
  replaceSectionLines(lines, "# Cyclo Workflows", validCycloLines);
  replaceSectionLines(
    lines,
    "# Predicates and Validations",
    validPredicateLines,
  );
  replaceSectionLines(lines, "# Access Grants", validAccessGrantLines);
  replaceSectionLines(lines, "# Webhooks", validWebhookLines);

  /**
   * @param {number} count
   * @param {string} label
   * @param {string[]} examples
   * @returns {void}
   */
  const summarizeRemoval = (count, label, examples) => {
    if (count <= 0) {
      return;
    }
    warnings.push(
      `${label}: removed ${count} invalid generated ${count === 1 ? "line" : "lines"}${examples.length > 0 ? ` (${examples.join("; ")})` : ""}.`,
    );
  };

  summarizeRemoval(
    removedPropertyMappings,
    "WORKFLOW_MAPPING_SANITIZED",
    propertyMappingExamples,
  );
  summarizeRemoval(removedCycloSteps, "CYCLO_STEP_SANITIZED", cycloExamples);
  summarizeRemoval(removedCycloWorkflows, "CYCLO_WORKFLOW_SANITIZED", []);
  summarizeRemoval(removedPredicates, "PREDICATE_SANITIZED", predicateExamples);
  if (repairedPredicates > 0) {
    warnings.push(
      `PREDICATE_TARGET_REPAIRED: repaired ${repairedPredicates} validation ${repairedPredicates === 1 ? "target" : "targets"}${predicateRepairExamples.length > 0 ? ` (${predicateRepairExamples.join("; ")})` : ""}.`,
    );
  }
  if (normalizedPredicates > 0) {
    warnings.push(
      `PREDICATE_NORMALIZED: normalized ${normalizedPredicates} generated validation ${normalizedPredicates === 1 ? "rule" : "rules"}${predicateNormalizationExamples.length > 0 ? ` (${predicateNormalizationExamples.join("; ")})` : ""}.`,
    );
  }
  if (repairedPropertySignatures > 0) {
    warnings.push(
      `PROPERTY_SIGNATURE_NORMALIZED: repaired ${repairedPropertySignatures} generated property ${repairedPropertySignatures === 1 ? "signature" : "signatures"}${propertySignatureExamples.length > 0 ? ` (${propertySignatureExamples.slice(0, 5).join("; ")})` : ""}.`,
    );
  }
  if (removedUnusedPropertyEntries > 0) {
    warnings.push(
      `UNUSED_DOMAIN_PROPERTY_PRUNED: removed ${removedUnusedPropertyEntries} unused generated domain property ${removedUnusedPropertyEntries === 1 ? "entry" : "entries"}${unusedPropertyEntryExamples.length > 0 ? ` (${unusedPropertyEntryExamples.join("; ")})` : ""}.`,
    );
  }
  summarizeRemoval(
    removedAccessGrants,
    "ACCESS_GRANT_SANITIZED",
    accessExamples,
  );
  summarizeRemoval(removedWebhooks, "WEBHOOK_SANITIZED", webhookExamples);

  return {
    cschema: `${lines
      .join("\n")
      .replace(/\n{4,}/g, "\n\n\n")
      .trimEnd()}\n`,
    warnings,
    stats: {
      prunedDependencies,
      removedPropertyMappings,
      removedCycloSteps,
      removedCycloWorkflows,
      removedPredicates,
      removedAccessGrants,
      removedWebhooks,
      totalDropped:
        prunedDependencies +
        removedPropertyMappings +
        removedCycloSteps +
        removedCycloWorkflows +
        removedPredicates +
        removedAccessGrants +
        removedWebhooks,
      examples: {
        propertyMappings: propertyMappingExamples,
        cycloSteps: cycloExamples,
        predicates: predicateExamples,
        accessGrants: accessExamples,
        webhooks: webhookExamples,
      },
    },
  };
}

/**
 * Validate semantic references that involve property mappings, cyclo workflows,
 * dictionary usage, and dependency shape warnings. This mirrors the console
 * linter so generated schemas can be rejected server-side before the editor is
 * populated with broken CSchema.
 *
 * @param {string} cschemaText
 * @returns {CschemaKernelIssue[]}
 */
export function validateCschemaSemanticIntegrity(cschemaText) {
  const {
    elementumDict,
    propertyDict,
    elementumDefs,
    propertyMappings,
    predicates,
    cycloWorkflows,
    usedPropCodes,
  } = parseCschemaForSemanticValidation(cschemaText);

  /** @type {CschemaKernelIssue[]} */
  const issues = [];

  /**
   * @param {string} elemCode
   * @param {string} propCode
   * @returns {boolean}
   */
  const elemHasProperty = (elemCode, propCode) =>
    Boolean(elementumDefs[elemCode]?.properties.includes(propCode));
  /**
   * @param {string} code
   * @returns {string}
   */
  const elemName = (code) => elementumDict[code]?.name || code;
  /**
   * @param {string} code
   * @returns {string}
   */
  const propName = (code) => propertyDict[code]?.name || code;
  const kernelCodes = new Set(CSCHEMA_KERNEL_ELEMENTUM_CODES);
  const reservedKernelPropCodes = new Set(
    CSCHEMA_RESERVED_KERNEL_PROPERTY_CODES,
  );

  for (const [elemCode, elementum] of Object.entries(elementumDefs)) {
    if (kernelCodes.has(elemCode)) {
      continue;
    }
    const seenSignatures = new Set();
    const normalizedElementum =
      /** @type {{ propertySignatures?: Record<string, string>, properties: string[] }} */ (
        elementum
      );
    const normalizedPropertyDict =
      /** @type {Record<string, { signature?: string }>} */ (propertyDict);
    for (const propCode of normalizedElementum.properties) {
      const expectedSignature =
        normalizedPropertyDict[propCode]?.signature || "";
      const actualSignature =
        normalizedElementum.propertySignatures?.[propCode] || "";
      if (
        !expectedSignature ||
        !actualSignature ||
        expectedSignature === actualSignature
      ) {
        continue;
      }

      const mismatchKey = `${elemCode}.${propCode}`;
      if (seenSignatures.has(mismatchKey)) {
        continue;
      }
      seenSignatures.add(mismatchKey);
      issues.push({
        line: elementum.line,
        section: "elementum",
        severity: "error",
        code: "PROPERTY_SIGNATURE_MISMATCH",
        message: `${elemName(elemCode)} uses property ${propName(propCode)} (${propCode}) as ${actualSignature}, but the Property Dictionary defines ${expectedSignature}. Reused semantic property codes must keep the same type and required marker everywhere.`,
      });
    }

    for (const propCode of elementum.properties) {
      if (!reservedKernelPropCodes.has(propCode)) {
        continue;
      }

      issues.push({
        line: elementum.line,
        section: "elementum",
        severity: "error",
        code: "KERNEL_PROP_REUSE_FORBIDDEN",
        message: `${elemName(elemCode)} reuses fixed system property ${propName(propCode)} (${propCode}) outside the system kernel. Use a domain-specific property code for that business concept instead of borrowing infrastructure-only kernel semantics.`,
      });
    }
  }

  for (const mapping of propertyMappings) {
    if (!elementumDefs[mapping.srcElem]) {
      issues.push({
        line: mapping.line,
        section: "property_mapping",
        severity: "error",
        code: "UNDEFINED_ELEMENTUM",
        message: `Source elementum "${mapping.srcElem}" is not defined in Elementums section.`,
      });
      continue;
    }
    if (!elementumDefs[mapping.tgtElem]) {
      issues.push({
        line: mapping.line,
        section: "property_mapping",
        severity: "error",
        code: "UNDEFINED_ELEMENTUM",
        message: `Target elementum "${mapping.tgtElem}" (${elemName(mapping.tgtElem)}) is not defined in Elementums section.`,
      });
      continue;
    }
    if (!elemHasProperty(mapping.srcElem, mapping.srcProp)) {
      const foundOn = findElementumsWithProperty(
        elementumDefs,
        mapping.srcProp,
      );
      issues.push({
        line: mapping.line,
        section: "property_mapping",
        severity: "error",
        code: "PROP_NOT_ON_ELEM",
        message: `"${propName(mapping.srcProp)}" (${mapping.srcProp}) is NOT a property of ${elemName(mapping.srcElem)}. ${foundOn.length > 0 ? `It exists on: ${foundOn.map((code) => elemName(code)).join(", ")}` : "Not assigned to any elementum"}.`,
      });
    }
    if (!elemHasProperty(mapping.tgtElem, mapping.tgtProp)) {
      const foundOn = findElementumsWithProperty(
        elementumDefs,
        mapping.tgtProp,
      );
      issues.push({
        line: mapping.line,
        section: "property_mapping",
        severity: "error",
        code: "PROP_NOT_ON_ELEM",
        message: `"${propName(mapping.tgtProp)}" (${mapping.tgtProp}) is NOT a property of ${elemName(mapping.tgtElem)}. ${foundOn.length > 0 ? `It exists on: ${foundOn.map((code) => elemName(code)).join(", ")}` : "Not assigned to any elementum"}.`,
      });
    }

    for (const issue of collectTransformationLogicReferenceIssues(
      mapping,
      elementumDefs,
      propertyDict,
    )) {
      issues.push({
        line: mapping.line,
        section: "property_mapping",
        severity: "error",
        code: issue.code,
        message: issue.message,
      });
    }
  }

  for (const predicate of predicates) {
    if (!elementumDefs[predicate.elemCode]) {
      issues.push({
        line: predicate.line,
        section: "predicate",
        severity: "error",
        code: "PREDICATE_UNDEFINED_ELEMENTUM",
        message: `Predicate references undefined elementum "${predicate.elemCode}".`,
      });
      continue;
    }

    if (!elemHasProperty(predicate.elemCode, predicate.propCode)) {
      const foundOn = findElementumsWithProperty(
        elementumDefs,
        predicate.propCode,
      );
      issues.push({
        line: predicate.line,
        section: "predicate",
        severity: "error",
        code: "PREDICATE_PROP_NOT_ON_ELEM",
        message: `"${propName(predicate.propCode)}" (${predicate.propCode}) is NOT a property of ${elemName(predicate.elemCode)}. ${foundOn.length > 0 ? `It exists on: ${foundOn.map((code) => elemName(code)).join(", ")}` : "Not assigned to any elementum"}.`,
      });
      continue;
    }

    const predicateProperties = getElementumPredicateProperties(
      predicate.elemCode,
      elementumDefs,
      propertyDict,
    );
    const currentFieldKey =
      propertyDict[predicate.propCode]?.name || predicate.propCode;
    const targetFieldKey = resolveValidationMessageFieldKey(
      currentFieldKey,
      predicate.message,
      predicateProperties,
    );
    const targetProperty = predicateProperties.find(
      (property) => property.key === targetFieldKey,
    );
    const rightOperandTrimmed = String(predicate.rightOperand || "").trim();
    const rightOperandReferencesProperty = Boolean(
      rightOperandTrimmed &&
        elementumDefs[predicate.elemCode]?.properties.includes(
          rightOperandTrimmed,
        ),
    );

    if (
      predicate.type === "V" &&
      !rightOperandReferencesProperty &&
      targetProperty?.code &&
      targetProperty.code !== predicate.propCode
    ) {
      issues.push({
        line: predicate.line,
        section: "predicate",
        severity: "warning",
        code: "PREDICATE_MESSAGE_FIELD_MISMATCH",
        message: `Validation message appears to target ${elemName(predicate.elemCode)}.${targetProperty.name}, but the predicate is attached to ${elemName(predicate.elemCode)}.${propName(predicate.propCode)}.`,
      });
    }
  }

  const propertyMappingSet = new Set(
    propertyMappings.map(
      (mapping) =>
        `${mapping.srcElem}.${mapping.srcProp}>${mapping.tgtElem}.${mapping.tgtProp}(${mapping.op})`,
    ),
  );
  const propertyMappingPairs = new Set(
    propertyMappings.map(
      (mapping) =>
        `${mapping.srcElem}.${mapping.srcProp}>${mapping.tgtElem}.${mapping.tgtProp}`,
    ),
  );
  /** @type {Record<string, string>} */
  const opNames = {
    t: "TRANSFORM",
    v: "VALIDATE",
    n: "NOTIFY",
    i: "INTEGRATE",
  };

  for (let cycloIndex = 0; cycloIndex < cycloWorkflows.length; cycloIndex++) {
    const cyclo = cycloWorkflows[cycloIndex];
    for (let stepIndex = 0; stepIndex < cyclo.steps.length; stepIndex++) {
      const step = cyclo.steps[stepIndex];
      const stepLabel = `Cyclo #${cycloIndex + 1}, step ${stepIndex + 1}`;

      if (!elementumDefs[step.srcElem]) {
        issues.push({
          line: step.line,
          section: "cyclo",
          severity: "error",
          code: "UNDEFINED_ELEMENTUM",
          message: `${stepLabel}: source elementum "${step.srcElem}" does not exist.`,
        });
        continue;
      }
      if (!elementumDefs[step.tgtElem]) {
        issues.push({
          line: step.line,
          section: "cyclo",
          severity: "error",
          code: "UNDEFINED_ELEMENTUM",
          message: `${stepLabel}: target elementum "${step.tgtElem}" does not exist.`,
        });
        continue;
      }

      const srcOnElem = elemHasProperty(step.srcElem, step.srcProp);
      const tgtOnElem = elemHasProperty(step.tgtElem, step.tgtProp);
      if (!srcOnElem) {
        const foundOn = findElementumsWithProperty(elementumDefs, step.srcProp);
        issues.push({
          line: step.line,
          section: "cyclo",
          severity: "error",
          code: "CYCLO_PROP_NOT_ON_ELEM",
          message: `${stepLabel}: "${propName(step.srcProp)}" (${step.srcProp}) is NOT a property of ${elemName(step.srcElem)}. ${foundOn.length > 0 ? `It exists on: ${foundOn.map((code) => elemName(code)).join(", ")}` : "It is not assigned to any elementum"}.`,
        });
      }
      if (!tgtOnElem) {
        const foundOn = findElementumsWithProperty(elementumDefs, step.tgtProp);
        issues.push({
          line: step.line,
          section: "cyclo",
          severity: "error",
          code: "CYCLO_PROP_NOT_ON_ELEM",
          message: `${stepLabel}: "${propName(step.tgtProp)}" (${step.tgtProp}) is NOT a property of ${elemName(step.tgtElem)}. ${foundOn.length > 0 ? `It exists on: ${foundOn.map((code) => elemName(code)).join(", ")}` : "It is not assigned to any elementum"}.`,
        });
      }

      if (srcOnElem && tgtOnElem && step.op !== "v") {
        const signature = `${step.srcElem}.${step.srcProp}>${step.tgtElem}.${step.tgtProp}(${step.op})`;
        const pair = `${step.srcElem}.${step.srcProp}>${step.tgtElem}.${step.tgtProp}`;
        if (!propertyMappingSet.has(signature)) {
          if (propertyMappingPairs.has(pair)) {
            issues.push({
              line: step.line,
              section: "cyclo",
              severity: "warning",
              code: "CYCLO_OP_MISMATCH",
              message: `${stepLabel}: ${elemName(step.srcElem)}.${propName(step.srcProp)} -> ${elemName(step.tgtElem)}.${propName(step.tgtProp)} (${opNames[step.op] || step.op}) exists in Property Mappings with a different operator.`,
            });
          } else if (step.op === "t" && step.srcElem !== step.tgtElem) {
            issues.push({
              line: step.line,
              section: "cyclo",
              severity: "warning",
              code: "CYCLO_NO_PROP_MAPPING",
              message: `${stepLabel}: ${elemName(step.srcElem)}.${propName(step.srcProp)} -> ${elemName(step.tgtElem)}.${propName(step.tgtProp)} (${opNames[step.op] || step.op}) is not in Property Mappings section.`,
            });
          }
        }
      }

      for (const issue of collectTransformationLogicReferenceIssues(
        step,
        elementumDefs,
        propertyDict,
      )) {
        issues.push({
          line: step.line,
          section: "cyclo",
          severity: "error",
          code: issue.code,
          message: `${stepLabel}: ${issue.message}`,
        });
      }
    }
  }

  for (const [code, entry] of Object.entries(elementumDict)) {
    if (!elementumDefs[code]) {
      issues.push({
        line: entry.line,
        section: "dictionary",
        severity: "warning",
        code: "UNUSED_ELEM_CODE",
        message: `Elementum "${code}" (${entry.name}) defined in dictionary but never used in Elementums section.`,
      });
    }
  }

  for (const [code, entry] of Object.entries(propertyDict)) {
    if (isSystemManagedFieldKey(entry.name)) {
      issues.push({
        line: entry.line,
        section: "dictionary",
        severity: "warning",
        code: "SYSTEM_MANAGED_PROP",
        message: `Property "${code}" (${entry.name}) is system-managed and should not be modeled as an editable domain property.`,
      });
    }

    if (!usedPropCodes.has(code)) {
      issues.push({
        line: entry.line,
        section: "dictionary",
        severity: "warning",
        code: "UNUSED_PROP_CODE",
        message: `Property "${code}" (${entry.name}) defined in dictionary but never used.`,
      });
    }
  }

  /** @type {Record<string, string[]>} */
  const dependsOn = {};
  for (const [code, elementum] of Object.entries(elementumDefs)) {
    dependsOn[code] = [...elementum.inverseDeps].filter((dependency) =>
      Boolean(elementumDefs[dependency]),
    );
  }
  const visited = new Set();
  const inStack = new Set();
  /** @type {string[][]} */
  const cycles = [];
  /**
   * @param {string} node
   * @param {string[]} path
   * @returns {void}
   */
  const dfs = (node, path) => {
    if (inStack.has(node)) {
      const cycleStart = path.indexOf(node);
      if (cycleStart >= 0) {
        cycles.push([...path.slice(cycleStart), node]);
      }
      return;
    }
    if (visited.has(node)) {
      return;
    }
    visited.add(node);
    inStack.add(node);
    path.push(node);
    for (const dependency of dependsOn[node] || []) {
      dfs(dependency, path);
    }
    path.pop();
    inStack.delete(node);
  };
  for (const code of Object.keys(elementumDefs)) {
    dfs(code, []);
  }
  const seenCycles = new Set();
  for (const cycle of cycles) {
    const key = [...cycle.slice(0, -1)].sort().join(",");
    if (seenCycles.has(key)) {
      continue;
    }
    seenCycles.add(key);
    issues.push({
      line: elementumDefs[cycle[0]]?.line || 1,
      section: "dependency",
      severity: "warning",
      code: "CIRCULAR_DEP",
      message: `Circular dependency: ${cycle.map((code) => elemName(code)).join(" -> ")}. Verify this cycle is intentional.`,
    });
  }

  for (const [code, elementum] of Object.entries(elementumDefs)) {
    const hasInverseDeps = elementum.inverseDeps.length > 0;
    const hasDirectDeps = elementum.directDeps.length > 0;
    const isDependedOnByOthers = Object.values(elementumDefs).some(
      (other) =>
        other.inverseDeps.includes(code) || other.directDeps.includes(code),
    );
    if (!hasInverseDeps && !hasDirectDeps && !isDependedOnByOthers) {
      issues.push({
        line: elementum.line,
        section: "dependency",
        severity: "warning",
        code: "ORPHAN_ELEMENTUM",
        message: `${elemName(code)} (${code}) is an orphan - no dependencies in either direction.`,
      });
    }
  }

  return issues;
}

/**
 * @param {string} cschemaText
 * @returns {CschemaKernelIssue[]}
 */
export function validateCschemaKernelIntegrity(cschemaText) {
  const lines = normalizeLineEndings(cschemaText).split("\n");
  /** @type {CschemaKernelIssue[]} */
  const issues = [];

  for (const header of SECTION_HEADERS) {
    if (getHeaderIndex(lines, header) === -1) {
      issues.push({
        line: 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_SECTION_MISSING",
        message: `Missing required CSchema section "${header}".`,
      });
    }
  }

  for (const elementum of CSCHEMA_KERNEL_ELEMENTUMS) {
    const expectedLine = `# ${elementum.code} - ${elementum.name}`;
    const entry = findDictionaryEntry(
      lines,
      "# Elementum Dictionary",
      elementum.code,
    );
    if (!entry) {
      issues.push({
        line: 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_ELEMENTUM_DICT_MISSING",
        message: `Missing system kernel elementum dictionary entry "${expectedLine}".`,
      });
    } else if (entry.rawLine.trim() !== expectedLine) {
      issues.push({
        line: entry.lineIndex + 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_ELEMENTUM_DICT_CHANGED",
        message: `System kernel dictionary entry for "${elementum.code}" must be "${expectedLine}".`,
      });
    }
  }

  for (const property of CSCHEMA_KERNEL_PROPERTIES) {
    const entry = findDictionaryEntry(
      lines,
      "# Property Dictionary",
      property.code,
    );
    if (!entry) {
      issues.push({
        line: 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_PROPERTY_DICT_MISSING",
        message: `Missing system kernel property dictionary entry "${property.line}".`,
      });
    } else if (entry.rawLine.trim() !== property.line) {
      issues.push({
        line: entry.lineIndex + 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_PROPERTY_DICT_CHANGED",
        message: `System kernel property "${property.code}" must be "${property.line}".`,
      });
    }
  }

  for (const source of CSCHEMA_KERNEL_SOURCES) {
    const entry = findDictionaryEntry(
      lines,
      "# Source Dictionary",
      source.code,
    );
    if (!entry) {
      issues.push({
        line: 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_SOURCE_DICT_MISSING",
        message: `Missing system kernel source dictionary entry "${source.line}".`,
      });
    } else if (entry.rawLine.trim() !== source.line) {
      issues.push({
        line: entry.lineIndex + 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_SOURCE_DICT_CHANGED",
        message: `System kernel source "${source.code}" must be "${source.line}".`,
      });
    }
  }

  const blocks = extractElementumBlocks(lines);
  for (const elementum of CSCHEMA_KERNEL_ELEMENTUMS) {
    const matchingBlocks = blocks.get(elementum.code) || [];
    if (matchingBlocks.length === 0) {
      issues.push({
        line: 1,
        section: "kernel",
        severity: "error",
        code: "KERNEL_ELEMENTUM_MISSING",
        message: `Missing fixed system kernel elementum "${elementum.name}" (${elementum.code}).`,
      });
      continue;
    }

    if (matchingBlocks.length > 1) {
      issues.push({
        line: matchingBlocks[1].startLine,
        section: "kernel",
        severity: "error",
        code: "KERNEL_ELEMENTUM_DUPLICATE",
        message: `System kernel elementum "${elementum.name}" (${elementum.code}) is defined more than once.`,
      });
    }

    const comparableLines = getComparableElementumLines(matchingBlocks[0]);
    const expectedLines = [
      elementum.definitionLine,
      elementum.dependencyLine,
      elementum.propertyLine,
    ];
    if (JSON.stringify(comparableLines) !== JSON.stringify(expectedLines)) {
      issues.push({
        line: matchingBlocks[0].startLine,
        section: "kernel",
        severity: "error",
        code: "KERNEL_ELEMENTUM_CHANGED",
        message: `System kernel elementum "${elementum.name}" (${elementum.code}) must use the fixed definition: ${expectedLines.join(" / ")}.`,
      });
    }
  }

  return issues;
}
