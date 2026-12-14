// new-functionality/cschema-vertical-extension-prompt-builder.js
// L2 Domain-Specific Vertical Extension Builder & Deterministic Composer
// Layers specialized L2 Elementums, Praxes (including VALIDATE_TRANSITION,
// VALIDATE_ANTECEDENT, VALIDATE_DEPENDENTS, VALIDATE_CONDITIONAL_VALUE),
// Predicates/Validations, Access Grants, and Cyclos onto an existing
// L0 Kernel + L1 Base CSchema without mutating existing Kernel definitions
// or wiping live tenant instances when deployed with clearFirst=false.

const KERNEL_ELEMENTUM_CODES = new Set(["W", "U", "b", "X", "a", "Z", "f", "g"]);
const KERNEL_PROPERTY_CODES = new Set([
  "↘", "❥", "☭", "✳", "⁼", "у", "✴", "☛",
  "☉", "☣", "н", "ב", "ж", "☪", "⒄", "✻", "❤",
]);

const CANDIDATE_ELEMENTUM_CODES = [
  ..."ABCDEFGHJKLMNPQRTVYcdehjklmnopqrstuvwxy",
  ..."ΓΔΘΛΞΠΣΦΨΩ",
  ..."БГДЖЗИЙКЛПФЦЧШЩЭЮЯ",
];

function normalizePropType(rawType) {
  const t = String(rawType || "s").trim();
  if (["s", "s'", "i", "f", "b", "d", "[s]", "(s)"].includes(t)) {
    return t === "(s)" ? "s" : t;
  }
  const lower = t.toLowerCase();
  if (lower === "int" || lower === "integer") return "i";
  if (lower === "float" || lower === "number" || lower === "decimal") return "f";
  if (lower === "bool" || lower === "boolean") return "b";
  if (lower === "date" || lower === "datetime" || lower === "timestamp") return "d";
  if (lower === "json" || lower === "object") return "s'";
  if (lower === "array") return "[s]";
  return "s";
}

function formatPropSignature(code, propSpec) {
  const reqSuffix = propSpec && propSpec.required ? "!" : "";
  const enumVals = Array.isArray(propSpec?.enumValues)
    ? propSpec.enumValues.map((v) => String(v).trim()).filter(Boolean)
    : [];
  if (enumVals.length > 0) {
    // In CSchema, enum fields are STRING `(s)` properties constrained by `(V:Elem,Prop,=,val,...)` predicates.
    // Square brackets `[...]` denote ARRAY properties in CschemaPopulatorService, so never emit `code[a|b]`.
    return `${code}(s)${reqSuffix}`;
  }
  const t = normalizePropType(propSpec?.type);
  if (t === "[s]") {
    return `${code}[(s)]${reqSuffix}`;
  }
  return `${code}(${t})${reqSuffix}`;
}

function parseBaseDictionaries(baseText) {
  const lines = String(baseText || "").replace(/\r\n/g, "\n").split("\n");
  const elementumByCode = new Map();
  const elementumCodeByName = new Map();
  const propByCode = new Map();
  const nonKernelPropCodeByName = new Map();
  const nonKernelPropCodeByNameAndSuffix = new Map();
  const elemPropCodeByElemAndName = new Map();
  const sourceCodes = new Set();
  const roleCodes = new Set();

  let section = "";
  let curElemCode = "";
  let elemState = "def";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#\s*Elementum Dictionary$/i.test(line)) {
      section = "elem_dict";
      continue;
    }
    if (/^#\s*Property Dictionary$/i.test(line)) {
      section = "prop_dict";
      continue;
    }
    if (/^#\s*Source Dictionary$/i.test(line)) {
      section = "src_dict";
      continue;
    }
    if (/^#\s*Role Dictionary$/i.test(line)) {
      section = "role_dict";
      continue;
    }
    if (/^#\s*Elementums$/i.test(line)) {
      section = "elementums";
      continue;
    }
    if (/^#\s*Property Mappings$/i.test(line)) {
      break;
    }

    if (section === "elem_dict") {
      const m = line.match(/^#\s*([^\s-]+)\s*-\s*(.+)$/);
      if (m) {
        const code = m[1].trim();
        const name = m[2].trim();
        elementumByCode.set(code, name);
        elementumCodeByName.set(name, code);
      }
    } else if (section === "prop_dict") {
      const m = line.match(/^#\s*(\S+?)(?:\(\[[^\]]+\]\)|\([^)]*\)|\[[^\]]*\])(!?)\s*-\s*(.+)$/);
      if (m) {
        const code = m[1].trim();
        const name = m[3].trim();
        const sigMatch = line.match(/^#\s*(\S+)\s*-\s*/);
        const signature = sigMatch ? sigMatch[1].trim() : `${code}(s)`;
        const suffix = signature.startsWith(code) ? signature.slice(code.length) : "(s)";
        propByCode.set(code, { code, name, signature, suffix });
        if (!KERNEL_PROPERTY_CODES.has(code)) {
          if (!nonKernelPropCodeByName.has(name)) {
            nonKernelPropCodeByName.set(name, { code, name, signature, suffix });
          }
          const nsKey = `${name}::${suffix}`;
          if (!nonKernelPropCodeByNameAndSuffix.has(nsKey)) {
            nonKernelPropCodeByNameAndSuffix.set(nsKey, { code, name, signature, suffix });
          }
        }
      }
    } else if (section === "src_dict") {
      const m = line.match(/^#\s*(\S+)\s*-\s*(.+)$/);
      if (m) sourceCodes.add(m[1].trim());
    } else if (section === "role_dict") {
      const m = line.match(/^#\s*(\S+)\s*-\s*(.+)$/);
      if (m) roleCodes.add(m[1].trim());
    } else if (section === "elementums") {
      if (!line || line.startsWith("#")) continue;
      if (line === ",") {
        curElemCode = "";
        elemState = "def";
        continue;
      }
      if (elemState === "def") {
        const em = line.match(/^([^\s,;/^]+)[;/^],/);
        curElemCode = em ? em[1] : "";
        elemState = "deps";
      } else if (elemState === "deps") {
        elemState = "props";
      } else if (elemState === "props") {
        if (curElemCode) {
          for (const tok of line.split(/\s+/)) {
            const pCode = tok.split(/[([\]]/)[0];
            const pMeta = propByCode.get(pCode);
            if (pMeta && pMeta.name) {
              elemPropCodeByElemAndName.set(`${curElemCode}.${pMeta.name}`, pCode);
            }
          }
        }
        elemState = "sep";
      }
    }
  }

  return {
    elementumByCode,
    elementumCodeByName,
    propByCode,
    nonKernelPropCodeByName,
    nonKernelPropCodeByNameAndSuffix,
    elemPropCodeByElemAndName,
    sourceCodes,
    roleCodes,
  };
}

function insertBeforeHeader(lines, headerRegex, newLinesToAppend) {
  if (!newLinesToAppend || newLinesToAppend.length === 0) return lines;
  const idx = lines.findIndex((l) => headerRegex.test(l.trim()));
  if (idx === -1) {
    return [...lines, ...newLinesToAppend];
  }
  let insertAt = idx;
  while (insertAt > 0 && lines[insertAt - 1].trim() === "") {
    insertAt--;
  }
  return [
    ...lines.slice(0, insertAt),
    ...newLinesToAppend,
    "",
    ...lines.slice(idx),
  ];
}

function appendToSection(lines, sectionHeaderRegex, itemsToAppend) {
  if (!itemsToAppend || itemsToAppend.length === 0) return lines;
  const startIdx = lines.findIndex((l) => sectionHeaderRegex.test(l.trim()));
  if (startIdx === -1) {
    return [
      ...lines,
      "",
      ...itemsToAppend,
    ];
  }
  const knownHeaders = [
    /^#\s*Property Mappings$/i,
    /^#\s*Predicates and Validations$/i,
    /^#\s*Access Grants$/i,
    /^#\s*Webhooks$/i,
    /^#\s*Cyclo Workflows$/i,
  ];
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (knownHeaders.some((re) => re.test(trimmed))) {
      endIdx = i;
      break;
    }
  }
  const existingSet = new Set(
    lines
      .slice(startIdx + 1, endIdx)
      .map((l) => l.trim())
      .filter(Boolean),
  );
  const deduped = itemsToAppend.filter((item) => {
    const t = String(item || "").trim();
    return t && !existingSet.has(t);
  });
  if (deduped.length === 0) return lines;

  let insertPos = endIdx;
  while (insertPos > startIdx + 1 && lines[insertPos - 1].trim() === "") {
    insertPos--;
  }
  return [
    ...lines.slice(0, insertPos),
    ...deduped,
    ...(endIdx < lines.length ? [""] : []),
    ...lines.slice(endIdx),
  ];
}

class CschemaVerticalExtensionPromptBuilder {
  buildExtensionPrompt(baseCschema, domainRequirements) {
    return `You are extending an existing M-System CSchema (L0 Kernel + L1 Base Ontology) with an L2 Domain-Specific Vertical Extension.

BASE L0 + L1 CSCHEMA (PRESERVE ALL EXISTING ELEMENTUMS, PROPERTIES, AND CODES — NEVER MODIFY KERNEL ELEMENTUMS W, U, b, X, a, Z, f, g):
${baseCschema}

L2 DOMAIN EXTENSION REQUIREMENTS:
${domainRequirements}

Return a SINGLE JSON object (no markdown fences, no commentary) describing ONLY the vertical L2 additions layered on top of the Base CSchema:
{
  "existingElementumExtensions": [
    {
      "code": "<existing non-Kernel 1-char Elementum code such as S or O, only if adding a new domain state/attribute onto an existing L1 Elementum>",
      "addProperties": [
        {
          "code": "<unused property code, e.g. p1>",
          "name": "<snake_case_property_key>",
          "type": "s" | "s'" | "i" | "f" | "b" | "d",
          "required": false,
          "enumValues": ["optional", "enum", "states"]
        }
      ]
    }
  ],
  "elementums": [
    {
      "code": "<unused SINGLE-CHARACTER Elementum code NOT in Base Elementum Dictionary, e.g. A, B, C, D, E, F, G, H, J, K, L, M, N, P, Q, R, T, V, Y>",
      "name": "<PascalCaseElementumName>",
      "kind": "STRUCTURAL" | "COMPOSITE" | "META",
      "source": "S2" | "S1",
      "upstream_antecedents": [
        { "code": "<ExistingL1OrNewL2SingleCharCode, e.g. I, S, O, or another L2 code>", "propagation": "r" | "c" | "s" }
      ],
      "downstream_dependents": [],
      "properties": [
        {
          "code": "<property code, e.g. p2>",
          "name": "<snake_case_property_key>",
          "type": "s" | "s'" | "i" | "f" | "b" | "d" | "[s]",
          "required": true | false,
          "enumValues": ["optional_state_1", "optional_state_2"]
        }
      ]
    }
  ],
  "praxes": [
    "<ElemCode.PropCode>(v:{\"type\":\"VALIDATE_TRANSITION\",\"allowed\":{\"open\":[\"verified\"]}})<ElemCode.PropCode>",
    "<AntecedentCode.AntecedentProp>(v:{\"type\":\"VALIDATE_ANTECEDENT\",\"when\":{\"<TargetProp>\":\"<val>\"},\"operator\":\"EQUALS\",\"value\":\"<RequiredLiteralAntecedentVal>\"})<DependentCode.TargetProp>",
    "<AntecedentCode.AntecedentIdProp>(v:{\"type\":\"VALIDATE_ANTECEDENT\",\"match_properties\":{\"<antecedent_prop_name>\":\"<target_fk_prop_name>\"}})<DependentCode.TargetFkProp>",
    "<DependentCode.DependentProp>(v:{\"type\":\"VALIDATE_DEPENDENTS\",\"when\":{\"<ParentProp>\":\"<val>\"},\"operator\":\"IN\",\"value\":[\"<AllowedChildVal1>\",\"<AllowedChildVal2>\"]})<ParentCode.ParentProp>",
    "<ElemCode.SourceProp>(v:{\"type\":\"VALIDATE_CONDITIONAL_VALUE\",\"when\":{\"<TargetProp>\":\"<val>\"},\"operator\":\"NOT_EQUALS\",\"value\":\"null\"})<ElemCode.TargetProp>"
  ],
  "validations": [
    "(V:<ElemCode>,<PropCode>,!=,null,\"<Error message>\")",
    "(C:<ElemCode>,<PropCode>,=,<val>,\"<Conditional error message>\")"
  ],
  "cyclos": [
    {
      "name": "<Multi-Step Domain Workflow Name>",
      "steps": [
        "<SrcCode.PropCode>(v:{...})<DstCode.PropCode>"
      ]
    }
  ]
}

CRITICAL M-SYSTEM VERTICAL EXTENSION RULES:
1. NEVER remove, rename, or alter any of the 8 L0 Kernel Elementums (W, U, b, X, a, Z, f, g) or existing L1 Elementums (such as I Entity, S SourceFile, O CodeOccurrence).
2. Every new L2 Elementum MUST use a unique SINGLE-CHARACTER code (1 char) not already present in \`# Elementum Dictionary\`.
3. Link L2 Elementums directly to existing L1 Elementums via \`upstream_antecedents\` (for example, linking subsystem/review/disposition Elementums to \`I\` Entity, \`S\` SourceFile, and/or \`O\` CodeOccurrence with \`"propagation": "r"\` for RESTRICT or \`"c"\` for CASCADE) so L1 and L2 share one unified dependency graph.
4. Notice \`existingElementumExtensions\` properties MUST set \`"required": false\` so existing live L1 instances remain valid after incremental deployment (\`clearFirst: false\`).
5. \`VALIDATE_DEPENDENTS\` syntax: \`<ChildElem.child_prop>(v:{"type":"VALIDATE_DEPENDENTS","when":{"<parent_prop>":"<trigger_val>"},"operator":"EQUALS"|"IN","value":...,"min_count":0})<ParentElem.parent_prop>\`. When \`ParentElem.parent_prop\` enters \`<trigger_val>\`, RSM enforces BOTH direct \`ChildElem\` dependents AND 2-hop intermediate coverage (\`ParentElem <- MidElem <- ChildElem\`, e.g. \`S <- O <- D\`): every \`MidElem\` instance linked to \`ParentElem\` must have at least one \`ChildElem\` dependent satisfying \`operator\`/\`value\`.
6. \`VALIDATE_ANTECEDENT\` syntax:
   - Literal antecedent check: \`<ParentElem.parent_prop>(v:{"type":"VALIDATE_ANTECEDENT","when":{"<child_prop>":"<trigger_val>"},"operator":"EQUALS"|"NOT_EQUALS"|"IN"|"NOT_IN"|"GREATER_THAN"|"GREATER_THAN_OR_EQUAL"|"LESS_THAN"|"LESS_THAN_OR_EQUAL"|"CONTAINS"|"NOT_CONTAINS","value":...})<ChildElem.child_prop>\` (MUST include literal \`"value"\`).
   - Foreign-key / cross-property equality check: \`<ParentElem.parent_prop>(v:{"type":"VALIDATE_ANTECEDENT","match_properties":{"<parent_prop_name>":"<child_prop_name>"}})<ChildElem.child_prop>\`.
   - STRICTLY FORBIDDEN: NEVER emit \`"operator":"EXPRESSION"\`, arbitrary JS/Python formulas, \`"operator":"EQUALS"\` without a literal \`"value"\`, or invented keys like \`value_from_target_property\`. Only the listed operators and \`match_properties\` are supported in CSchema praxes (multi-field arithmetic/date expressions belong in connector \`invariantCode\`, not CSchema praxes).
7. Output STRICT, PARSABLE JSON ONLY.`;
  }

  composeExtendedCschema(baseCschema, l2Spec) {
    if (!baseCschema || typeof baseCschema !== "string") {
      throw new Error("baseCschema must be a non-empty CSchema string");
    }
    if (!l2Spec || typeof l2Spec !== "object") {
      throw new Error("l2Spec must be a parsed JSON object");
    }

    const baseInfo = parseBaseDictionaries(baseCschema);
    const usedElemCodes = new Set(baseInfo.elementumByCode.keys());
    const usedPropCodes = new Set(baseInfo.propByCode.keys());
    const defaultSource = baseInfo.sourceCodes.has("S2")
      ? "S2"
      : Array.from(baseInfo.sourceCodes)[0] || "S1";
    const defaultRole = Array.from(baseInfo.roleCodes)[0] || "1";

    let propCounter = 1;
    const allocPropCode = (requestedCode) => {
      const clean = String(requestedCode || "").trim();
      if (
        clean &&
        /^[A-Za-z\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*$/u.test(clean) &&
        !usedPropCodes.has(clean) &&
        !KERNEL_PROPERTY_CODES.has(clean)
      ) {
        usedPropCodes.add(clean);
        return clean;
      }
      while (usedPropCodes.has(`p${propCounter}`)) {
        propCounter++;
      }
      const next = `p${propCounter++}`;
      usedPropCodes.add(next);
      return next;
    };

    const allocElemCode = (requestedCode) => {
      const clean = String(requestedCode || "").trim();
      if ([...clean].length === 1 && !usedElemCodes.has(clean) && !KERNEL_ELEMENTUM_CODES.has(clean)) {
        usedElemCodes.add(clean);
        return clean;
      }
      for (const candidate of CANDIDATE_ELEMENTUM_CODES) {
        if (!usedElemCodes.has(candidate) && !KERNEL_ELEMENTUM_CODES.has(candidate)) {
          usedElemCodes.add(candidate);
          return candidate;
        }
      }
      throw new Error("Exhausted single-character Elementum code pool in composeExtendedCschema");
    };

    const elemCodeRemap = new Map();
    const propCodeRemap = new Map();
    // Elementum-scoped property symbol table (`${elemCode}.${requestedCode} -> finalCode`)
    // prevents property code collisions (e.g. two Elementums both using `p002`/`p003`)
    // from silently clobbering earlier Elementums' validation/praxis/cyclo references!
    const elemScopedPropCodeRemap = new Map();
    const newElemDictLines = [];
    const newPropDictLines = [];
    const newElemBlocks = [];
    const newAccessGrantLines = [];
    const autoEnumValidationLines = [];

    const registerEnumValidations = (elemCode, propCode, propName, propSpec) => {
      const enumVals = Array.isArray(propSpec?.enumValues)
        ? propSpec.enumValues.map((v) => String(v).trim()).filter(Boolean)
        : [];
      if (enumVals.length > 0 && elemCode && propCode) {
        const msg = `${propName} must be one of: ${enumVals.join(", ")}`;
        for (const ev of enumVals) {
          autoEnumValidationLines.push(`(V:${elemCode},${propCode},=,${ev},"${msg}")`);
        }
      }
    };

    const resolveOrRegisterProperty = (propSpec, forceOptional = false, ownerElemCode = "") => {
      const propName = String(propSpec?.name || "").trim();
      if (!propName) return null;
      const effectiveSpec = forceOptional ? { ...propSpec, required: false } : propSpec;
      const requestedCode = String(propSpec?.code || "").trim();
      const desiredSuffix = formatPropSignature("__CODE__", effectiveSpec).slice("__CODE__".length);

      // Reuse an existing non-kernel property code ONLY if BOTH name AND exact type+required suffix match.
      // Otherwise allocate a fresh code so per-Elementum requiredness (`!` vs optional) never collides
      // with cschemaKernel's Property Dictionary signature consistency rule.
      const existingExact = baseInfo.nonKernelPropCodeByNameAndSuffix.get(`${propName}::${desiredSuffix}`);
      if (existingExact) {
        if (requestedCode && requestedCode !== existingExact.code) {
          propCodeRemap.set(requestedCode, existingExact.code);
        }
        propCodeRemap.set(propName, existingExact.code);
        if (ownerElemCode) {
          baseInfo.elemPropCodeByElemAndName.set(`${ownerElemCode}.${propName}`, existingExact.code);
          if (requestedCode) {
            elemScopedPropCodeRemap.set(`${ownerElemCode}.${requestedCode}`, existingExact.code);
          }
        }
        return { code: existingExact.code, name: propName, usageSig: existingExact.signature };
      }

      const finalCode = allocPropCode(requestedCode);
      if (requestedCode && requestedCode !== finalCode) {
        propCodeRemap.set(requestedCode, finalCode);
      }
      propCodeRemap.set(propName, finalCode);
      const dictSig = formatPropSignature(finalCode, effectiveSpec);
      newPropDictLines.push(`# ${dictSig} - ${propName}`);
      const meta = {
        code: finalCode,
        name: propName,
        signature: dictSig,
        suffix: desiredSuffix,
      };
      baseInfo.propByCode.set(finalCode, meta);
      if (!baseInfo.nonKernelPropCodeByName.has(propName)) {
        baseInfo.nonKernelPropCodeByName.set(propName, meta);
      }
      baseInfo.nonKernelPropCodeByNameAndSuffix.set(`${propName}::${desiredSuffix}`, meta);
      if (ownerElemCode) {
        baseInfo.elemPropCodeByElemAndName.set(`${ownerElemCode}.${propName}`, finalCode);
        if (requestedCode) {
          elemScopedPropCodeRemap.set(`${ownerElemCode}.${requestedCode}`, finalCode);
        }
      }
      return { code: finalCode, name: propName, usageSig: dictSig };
    };

    // 1. Register new L2 Elementum codes first so cross-L2 dependencies resolve cleanly
    const rawNewElementums = Array.isArray(l2Spec.elementums) ? l2Spec.elementums : [];
    const preparedElementums = [];
    for (const rawElem of rawNewElementums) {
      const elemName = String(rawElem?.name || "").trim();
      if (!elemName) continue;
      if (baseInfo.elementumCodeByName.has(elemName)) {
        const existingCode = baseInfo.elementumCodeByName.get(elemName);
        if (rawElem.code && rawElem.code !== existingCode) {
          elemCodeRemap.set(String(rawElem.code).trim(), existingCode);
        }
        continue;
      }
      const rawCode = String(rawElem?.code || "").trim();
      const finalCode = allocElemCode(rawCode);
      if (rawCode && rawCode !== finalCode) {
        elemCodeRemap.set(rawCode, finalCode);
      }
      baseInfo.elementumByCode.set(finalCode, elemName);
      baseInfo.elementumCodeByName.set(elemName, finalCode);
      newElemDictLines.push(`# ${finalCode} - ${elemName}`);
      preparedElementums.push({ rawElem, finalCode, elemName });
    }

    const resolveElemRef = (ref) => {
      const s = String(ref || "").trim();
      if (!s) return "";
      if (elemCodeRemap.has(s)) return elemCodeRemap.get(s);
      if (baseInfo.elementumByCode.has(s)) return s;
      if (baseInfo.elementumCodeByName.has(s)) return baseInfo.elementumCodeByName.get(s);
      return "";
    };

    // 2. Process optional property extensions on existing non-Kernel L1 Elementums
    let workingLines = String(baseCschema).replace(/\r\n/g, "\n").split("\n");
    const existingExts = Array.isArray(l2Spec.existingElementumExtensions)
      ? l2Spec.existingElementumExtensions
      : [];
    const addPropsByExistingCode = new Map();
    for (const ext of existingExts) {
      const targetCode = resolveElemRef(ext?.code || ext?.elementum || ext?.name);
      if (!targetCode || KERNEL_ELEMENTUM_CODES.has(targetCode)) continue;
      const addList = Array.isArray(ext?.addProperties) ? ext.addProperties : [];
      const sigs = [];
      for (const pSpec of addList) {
        const reg = resolveOrRegisterProperty(pSpec, true, targetCode);
        if (reg) {
          sigs.push(reg.usageSig);
          registerEnumValidations(targetCode, reg.code, reg.name, pSpec);
        }
      }
      if (sigs.length > 0) {
        addPropsByExistingCode.set(targetCode, [
          ...(addPropsByExistingCode.get(targetCode) || []),
          ...sigs,
        ]);
      }
    }

    if (addPropsByExistingCode.size > 0) {
      const elemStart = workingLines.findIndex((l) => /^#\s*Elementums$/i.test(l.trim()));
      const pmStart = workingLines.findIndex((l) => /^#\s*Property Mappings$/i.test(l.trim()));
      const elemEnd = pmStart !== -1 ? pmStart : workingLines.length;
      if (elemStart !== -1) {
        let curCode = "";
        let state = "def";
        for (let i = elemStart + 1; i < elemEnd; i++) {
          const t = workingLines[i].trim();
          if (!t || t.startsWith("#")) continue;
          if (t === ",") {
            curCode = "";
            state = "def";
            continue;
          }
          if (state === "def") {
            const m = t.match(/^([^\s,;/^]+)[;/^],/);
            curCode = m ? m[1] : "";
            state = "deps";
          } else if (state === "deps") {
            state = "props";
          } else if (state === "props") {
            if (curCode && addPropsByExistingCode.has(curCode)) {
              const extras = addPropsByExistingCode.get(curCode);
              const existingTokens = new Set(
                t.split(/\s+/).map((tok) => tok.split(/[([\]]/)[0]),
              );
              const filteredExtras = extras.filter(
                (sig) => !existingTokens.has(sig.split(/[([\]]/)[0]),
              );
              if (filteredExtras.length > 0) {
                workingLines[i] = `${workingLines[i].trimEnd()} ${filteredExtras.join(" ")}`;
              }
            }
            state = "sep";
          }
        }
      }
    }

    // 3. Build new L2 Elementum blocks
    for (const { rawElem, finalCode } of preparedElementums) {
      const kindRaw = String(rawElem?.kind || "STRUCTURAL").toUpperCase();
      const kindSym = kindRaw === "COMPOSITE" ? "/" : kindRaw === "META" ? "^" : ";";
      const reqSource = String(rawElem?.source || "").trim();
      const sourceCode = baseInfo.sourceCodes.has(reqSource) ? reqSource : defaultSource;

      const parseDepEntry = (entry) => {
        if (typeof entry === "string") {
          return { code: resolveElemRef(entry), prop: "r" };
        }
        if (entry && typeof entry === "object") {
          const c = resolveElemRef(entry.code || entry.elementum || entry.name);
          const pRaw = String(entry.propagation || "r").trim().toLowerCase();
          const prop =
            pRaw === "c" || pRaw === "cascade"
              ? "c"
              : pRaw === "s" || pRaw === "set_null"
                ? "s"
                : "r";
          return { code: c, prop };
        }
        return { code: "", prop: "r" };
      };

      const directEntries = (Array.isArray(rawElem?.downstream_dependents) ? rawElem.downstream_dependents : [])
        .map(parseDepEntry)
        .filter((d) => d.code && d.code !== finalCode);
      const inverseEntries = (Array.isArray(rawElem?.upstream_antecedents) ? rawElem.upstream_antecedents : [])
        .map(parseDepEntry)
        .filter((d) => d.code && d.code !== finalCode);

      const seenDirect = new Set();
      const dedupDirect = directEntries.filter((d) => (seenDirect.has(d.code) ? false : (seenDirect.add(d.code), true)));
      const seenInverse = new Set();
      const dedupInverse = inverseEntries.filter((d) => (seenInverse.has(d.code) ? false : (seenInverse.add(d.code), true)));

      const directStr = dedupDirect.map((d) => d.code).join("");
      const inverseStr = dedupInverse.map((d) => d.code).join("");
      const propsStr = [
        ...dedupDirect.map((d) => d.prop),
        ...dedupInverse.map((d) => d.prop),
      ].join("");

      const rawProps = Array.isArray(rawElem?.properties) ? rawElem.properties : [];
      const propUsageSigs = [];
      const seenElemProps = new Set();
      for (const pSpec of rawProps) {
        const reg = resolveOrRegisterProperty(pSpec, false, finalCode);
        if (reg && !seenElemProps.has(reg.code)) {
          seenElemProps.add(reg.code);
          propUsageSigs.push(reg.usageSig);
          registerEnumValidations(finalCode, reg.code, reg.name, pSpec);
        }
      }
      if (propUsageSigs.length === 0) {
        const fallbackProp = resolveOrRegisterProperty(
          { code: "", name: `${baseInfo.elementumByCode.get(finalCode).toLowerCase()}_name`, type: "s", required: true },
          false,
          finalCode,
        );
        propUsageSigs.push(fallbackProp.usageSig);
      }

      newElemBlocks.push(
        `${finalCode}${kindSym},${sourceCode}`,
        `{${directStr};${inverseStr};}{${propsStr}}`,
        propUsageSigs.join(" "),
        ",",
      );
      newAccessGrantLines.push(`(${defaultRole}[RWAD]${finalCode})`);
    }

    const propNameByCode = new Map();
    for (const [c, info] of baseInfo.propByCode.entries()) {
      if (info?.name) propNameByCode.set(c, info.name);
    }
    for (const [, info] of baseInfo.nonKernelPropCodeByName.entries()) {
      if (info?.code && info?.name) propNameByCode.set(info.code, info.name);
    }

    const resolvePropRef = (ref, elemCode = "") => {
      const s = String(ref || "").trim();
      if (!s) return "";
      if (elemCode) {
        const resolvedE = resolveElemRef(elemCode) || elemCode;
        const elemScopedCode = elemScopedPropCodeRemap.get(`${resolvedE}.${s}`);
        if (elemScopedCode) return elemScopedCode;
        const elemScoped = baseInfo.elemPropCodeByElemAndName.get(`${resolvedE}.${s}`);
        if (elemScoped) return elemScoped;
      }
      if (propCodeRemap.has(s)) return propCodeRemap.get(s);
      if (baseInfo.propByCode.has(s)) return s;
      if (baseInfo.nonKernelPropCodeByName.has(s)) return baseInfo.nonKernelPropCodeByName.get(s).code;
      return s;
    };

    const normalizePraxisLogicJson = (rawLogicStr, srcPropCode = "", tgtPropCode = "") => {
      try {
        const parsed = typeof rawLogicStr === "string" ? JSON.parse(rawLogicStr) : rawLogicStr;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return typeof rawLogicStr === "string" ? rawLogicStr : JSON.stringify(rawLogicStr);
        }
        if (parsed.when && typeof parsed.when === "object" && !Array.isArray(parsed.when)) {
          const normWhen = {};
          for (const [wk, wv] of Object.entries(parsed.when)) {
            const rawKey = wk.includes(".") ? wk.split(".").pop() : wk;
            const resolvedName = propNameByCode.get(rawKey) || propNameByCode.get(resolvePropRef(rawKey)) || rawKey;
            normWhen[resolvedName] = wv;
          }
          parsed.when = normWhen;
        }
        // Normalize malformed VALIDATE_ANTECEDENT cross-property equality into supported match_properties
        if (String(parsed.type || "").toUpperCase() === "VALIDATE_ANTECEDENT") {
          const srcPropName =
            propNameByCode.get(srcPropCode) ||
            propNameByCode.get(resolvePropRef(srcPropCode)) ||
            srcPropCode;
          const tgtPropName =
            propNameByCode.get(tgtPropCode) ||
            propNameByCode.get(resolvePropRef(tgtPropCode)) ||
            tgtPropCode;
          const dynRef =
            parsed.value_from_target_property ||
            parsed.target_property ||
            parsed.match_target_property;
          const opUpper = String(parsed.operator || "").trim().toUpperCase();
          const hasLiteralVal =
            parsed.value !== undefined || parsed.right_operand !== undefined;
          if (typeof dynRef === "string" && dynRef.trim() && srcPropName) {
            const resolvedTgt =
              propNameByCode.get(dynRef.trim()) ||
              propNameByCode.get(resolvePropRef(dynRef.trim())) ||
              dynRef.trim();
            parsed.match_properties = {
              ...(parsed.match_properties && typeof parsed.match_properties === "object"
                ? parsed.match_properties
                : {}),
              [srcPropName]: resolvedTgt,
            };
            delete parsed.value_from_target_property;
            delete parsed.target_property;
            delete parsed.match_target_property;
            if (!hasLiteralVal) delete parsed.operator;
          } else if (
            !hasLiteralVal &&
            (opUpper === "EQUALS" || opUpper === "=") &&
            srcPropName &&
            tgtPropName
          ) {
            parsed.match_properties = {
              ...(parsed.match_properties && typeof parsed.match_properties === "object"
                ? parsed.match_properties
                : {}),
              [srcPropName]: tgtPropName,
            };
            delete parsed.operator;
          }
        }
        // Normalize shorthand operators and reject unsupported operators (e.g. "EXPRESSION")
        // so silently-always-false praxes are never deployed into PostgreSQL.
        const OP_ALIASES = {
          "=": "EQUALS",
          "==": "EQUALS",
          "!=": "NOT_EQUALS",
          "<>": "NOT_EQUALS",
          ">": "GREATER_THAN",
          GT: "GREATER_THAN",
          ">=": "GREATER_THAN_OR_EQUAL",
          GTE: "GREATER_THAN_OR_EQUAL",
          "<": "LESS_THAN",
          LT: "LESS_THAN",
          "<=": "LESS_THAN_OR_EQUAL",
          LTE: "LESS_THAN_OR_EQUAL",
        };
        const SUPPORTED_PREDICATE_OPS = new Set([
          "EQUALS",
          "NOT_EQUALS",
          "IN",
          "NOT_IN",
          "CONTAINS",
          "NOT_CONTAINS",
          "GREATER_THAN",
          "GREATER_THAN_OR_EQUAL",
          "LESS_THAN",
          "LESS_THAN_OR_EQUAL",
        ]);
        const ptypeUpper = String(parsed.type || "").toUpperCase();
        if (
          (ptypeUpper === "VALIDATE_ANTECEDENT" ||
            ptypeUpper === "VALIDATE_CONDITIONAL_VALUE" ||
            ptypeUpper === "VALIDATE_DEPENDENTS") &&
          parsed.operator !== undefined
        ) {
          const rawOp = String(parsed.operator || "").trim().toUpperCase();
          const mappedOp = OP_ALIASES[rawOp] || rawOp;
          if (SUPPORTED_PREDICATE_OPS.has(mappedOp)) {
            parsed.operator = mappedOp;
          } else {
            const hasValidMatchProps =
              parsed.match_properties &&
              typeof parsed.match_properties === "object" &&
              Object.keys(parsed.match_properties).length > 0;
            if (ptypeUpper === "VALIDATE_ANTECEDENT" && hasValidMatchProps) {
              delete parsed.operator;
              delete parsed.value;
              delete parsed.right_operand;
              delete parsed.expression;
            } else {
              console.warn(
                `[CSchemaVerticalExtension] Dropping unsupported ${ptypeUpper} operator '${parsed.operator}' on ${srcPropCode} -> ${tgtPropCode}`,
              );
              return null;
            }
          }
        }
        return JSON.stringify(parsed);
      } catch (_) {
        return typeof rawLogicStr === "string" ? rawLogicStr : JSON.stringify(rawLogicStr || {});
      }
    };

    // Helper to rewrite any remapped elementum/property codes or full names inside praxis/validation/cyclo strings or objects
    const rewriteLineRefs = (rawEntry) => {
      if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
        const srcRaw = String(rawEntry.source || rawEntry.src || "").trim().replace(/^<|>$/g, "");
        const tgtRaw = String(rawEntry.target || rawEntry.dst || rawEntry.tgt || "").trim().replace(/^<|>$/g, "");
        const opRaw = String(rawEntry.op || rawEntry.nature || "v").trim().toLowerCase()[0] || "v";
        const logicObj = rawEntry.logic || rawEntry.transformation_logic || {};
        if (srcRaw.includes(".") && tgtRaw.includes(".")) {
          const sParts = srcRaw.split(".");
          const tParts = tgtRaw.split(".");
          const normObj = normalizePraxisLogicJson(logicObj, sParts[1] || "", tParts[1] || "");
          if (normObj === null) return "";
          rawEntry = `<${srcRaw}>(${opRaw}:${normObj})<${tgtRaw}>`;
        } else {
          return "";
        }
      }
      let line = String(rawEntry || "").trim();
      if (!line) return "";
      // Canonicalize optional angle brackets (`D.p2(v:{...})S.p1` -> `<D.p2>(v:{...})<S.p1>`)
      const bareMappingMatch = line.match(
        /^<?([^\s.<>()[\]]+)\.([^\s.<>()[\]]+)>?\s*\(([tvin]):(\{[\s\S]*\})\)\s*<?([^\s.<>()[\]]+)\.([^\s.<>()[\]]+)>?$/u,
      );
      if (bareMappingMatch) {
        const [, sE, sP, opChar, jsonPart, tE, tP] = bareMappingMatch;
        const finalSrcE = resolveElemRef(sE) || sE;
        const finalSrcP = resolvePropRef(sP, finalSrcE) || sP;
        const finalTgtE = resolveElemRef(tE) || tE;
        const finalTgtP = resolvePropRef(tP, finalTgtE) || tP;
        const normJson = normalizePraxisLogicJson(jsonPart, finalSrcP, finalTgtP);
        if (normJson === null) return "";
        return `<${finalSrcE}.${finalSrcP}>(${opChar}:${normJson})<${finalTgtE}.${finalTgtP}>`;
      }
      line = line.replace(/<([^\s.<>()[\]]+)\.([^\s.<>()[\]]+)>/g, (_m, eRef, pRef) => {
        const finalE = resolveElemRef(eRef) || eRef;
        const finalP = resolvePropRef(pRef, finalE) || pRef;
        return `<${finalE}.${finalP}>`;
      });
      line = line.replace(/\(([tvin]):(\{.*\})\)(?=<)/u, (_m, opChar, jsonPart) => {
        return `(${opChar}:${normalizePraxisLogicJson(jsonPart)})`;
      });
      line = line.replace(/^\(([VCT]):([^,]+),([^,]+),/u, (_m, kind, eRef, pRef) => {
        const finalE = resolveElemRef(eRef.trim()) || eRef.trim();
        const finalP = resolvePropRef(pRef.trim(), finalE) || pRef.trim();
        return `(${kind}:${finalE},${finalP},`;
      });
      return line;
    };

    const praxisLines = (Array.isArray(l2Spec.praxes) ? l2Spec.praxes : [])
      .map(rewriteLineRefs)
      .filter(Boolean);

    const validationLines = [
      ...autoEnumValidationLines,
      ...(Array.isArray(l2Spec.validations) ? l2Spec.validations : [])
        .map(rewriteLineRefs)
        .filter(Boolean),
    ];

    const cycloLines = [];
    for (const cyc of Array.isArray(l2Spec.cyclos) ? l2Spec.cyclos : []) {
      if (typeof cyc === "string" && cyc.trim()) {
        const raw = cyc.trim();
        if (raw.startsWith("#")) {
          cycloLines.push(raw);
        } else if (raw.startsWith("([")) {
          cycloLines.push(rewriteLineRefs(raw));
        } else {
          // Accept `Name: <step1> -> <step2>` or `<step1> -> <step2>` and normalize to CSchema Cyclo syntax
          const colonIdx = raw.indexOf(":");
          const ltIdx = raw.indexOf("<");
          let wfName = "";
          let stepBody = raw;
          if (colonIdx > 0 && (ltIdx < 0 || colonIdx < ltIdx)) {
            wfName = raw.slice(0, colonIdx).trim();
            stepBody = raw.slice(colonIdx + 1).trim();
          }
          const parts = stepBody.split(/\s*->\s*/).map(rewriteLineRefs).filter(Boolean);
          if (parts.length > 0) {
            if (wfName) cycloLines.push(`# Workflow: ${wfName}`);
            cycloLines.push(`([${parts.join("],[")}])`);
          }
        }
      } else if (cyc && typeof cyc === "object" && Array.isArray(cyc.steps)) {
        const steps = cyc.steps.map(rewriteLineRefs).filter(Boolean);
        if (steps.length > 0) {
          const wfName = cyc.name ? String(cyc.name).trim() : "";
          if (wfName) {
            cycloLines.push(`# Workflow: ${wfName}`);
          }
          cycloLines.push(`([${steps.join("],[")}])`);
        }
      }
    }

    if (Array.isArray(l2Spec.accessGrants)) {
      for (const ag of l2Spec.accessGrants) {
        const t = String(ag || "").trim();
        if (t) newAccessGrantLines.push(t);
      }
    }

    workingLines = insertBeforeHeader(workingLines, /^#\s*Property Dictionary$/i, newElemDictLines);
    workingLines = insertBeforeHeader(workingLines, /^#\s*Source Dictionary$/i, newPropDictLines);
    workingLines = insertBeforeHeader(workingLines, /^#\s*Property Mappings$/i, newElemBlocks);
    workingLines = appendToSection(workingLines, /^#\s*Property Mappings$/i, praxisLines);
    workingLines = appendToSection(workingLines, /^#\s*Predicates and Validations$/i, validationLines);
    workingLines = appendToSection(workingLines, /^#\s*Access Grants$/i, newAccessGrantLines);
    workingLines = appendToSection(workingLines, /^#\s*Cyclo Workflows$/i, cycloLines);

    return workingLines.join("\n").trim() + "\n";
  }
}

module.exports = CschemaVerticalExtensionPromptBuilder;
