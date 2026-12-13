/**
 * Shared rule-engine runtime core.
 *
 * This is the single processing implementation used by:
 * - business/processors/ruleEngineConsole.ts
 * - business/processors/ruleEngineConsole.js
 * - local rule-engine fallback in business/services/api/apiService.ts
 */

import { normalizeFormInputType } from "../../../core/utils/schemaFieldMetadata.js";

/**
 * @typedef {Record<string, unknown>} SourceRecord
 *
 * @typedef {Object} FieldMapping
 * @property {string} fieldId
 * @property {string} sourceField
 * @property {string} elementumProperty
 * @property {string} targetField
 * @property {number} confidence
 * @property {string} reasoning
 * @property {string} businessPurpose
 * @property {boolean} required
 *
 * @typedef {Object} RuleSuggestion
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {string} category
 * @property {number} confidence
 * @property {string} reasoning
 *
 * @typedef {Object} FieldOverride
 * @property {string} displayLabel
 * @property {string} uiHint
 * @property {string} placeholder
 * @property {boolean} isRequired
 * @property {string} jsonPath
 * @property {"high" | "medium"} priority
 * @property {string} grouping
 *
 * @typedef {Object} EditingConfig
 * @property {Record<string, FieldOverride>} fieldOverrides
 * @property {unknown[]} businessRules
 * @property {Record<string, string>} mappingConfig
 * @property {{ lastUpdated: string, version: string, confidence: number }} metadata
 *
 * @typedef {Object} StandardizedSchemaProperty
 * @property {"number" | "string"} type
 * @property {string} title
 * @property {string} target
 *
 * @typedef {Object} StandardizedSchema
 * @property {"object"} type
 * @property {Record<string, StandardizedSchemaProperty>} properties
 *
 * @typedef {Object} RuleEngineStatistics
 * @property {number} totalMappings
 * @property {number} highConfidenceMappings
 * @property {number} rulesGenerated
 * @property {string[]} elementsUsed
 *
 * @typedef {Object} SchemaPropertyCandidate
 * @property {string} elementumName
 * @property {string} propertyKey
 * @property {string} [label]
 * @property {string} [valueType]
 * @property {boolean} [required]
 *
 * @typedef {Object} SchemaMappingCandidate
 * @property {SchemaPropertyCandidate} property
 * @property {number} score
 * @property {string} reason
 *
 * @typedef {Object} InputSummary
 * @property {SourceRecord} sourceData
 * @property {string} dataSource
 * @property {number} fieldCount
 * @property {number} maxDepth
 * @property {number} totalPaths
 * @property {number} arrayCount
 * @property {number} complexityScore
 *
 * @typedef {Object} RuleEngineInput
 * @property {SourceRecord} [sourceData]
 * @property {string} [targetDomain]
 * @property {string} [dataSource]
 * @property {unknown} [targetSchema]
 * @property {unknown} [schema]
 *
 * @typedef {Object} RuleEngineResult
 * @property {true} success
 * @property {InputSummary} inputSummary
 * @property {FieldMapping[]} fieldMappings
 * @property {RuleSuggestion[]} ruleSuggestions
 * @property {EditingConfig} editingConfig
 * @property {StandardizedSchema} standardizedSchema
 * @property {number} processingTime
 * @property {RuleEngineStatistics} statistics
 */

/**
 * @param {SourceRecord | null | undefined} data
 * @returns {number}
 */
function countFields(data) {
  if (!data || typeof data !== "object") {
    return 0;
  }

  return Object.keys(data).length;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeIdentifier(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * @param {unknown} schema
 * @returns {SchemaPropertyCandidate[]}
 */
function extractSchemaPropertyCandidates(schema) {
  if (!schema || typeof schema !== "object") {
    return [];
  }

  const root = /** @type {Record<string, unknown>} */ (schema);
  const nestedSchema =
    root.schema && typeof root.schema === "object"
      ? /** @type {Record<string, unknown>} */ (root.schema)
      : {};
  const elementums =
    root.elementums || root.entities || nestedSchema.elementums;

  if (Array.isArray(elementums)) {
    return elementums.flatMap((elementum) => {
      if (!elementum || typeof elementum !== "object") {
        return [];
      }

      const elem = /** @type {Record<string, unknown>} */ (elementum);
      const elementumName = String(elem.name || elem.code || "").trim();
      const properties = Array.isArray(elem.properties) ? elem.properties : [];
      if (!elementumName || properties.length === 0) {
        return [];
      }

      return properties.flatMap((property) => {
        if (!property || typeof property !== "object") {
          return [];
        }

        const prop = /** @type {Record<string, unknown>} */ (property);
        const propertyKey = String(prop.key || prop.name || "").trim();
        if (!propertyKey) {
          return [];
        }

        return [
          {
            elementumName,
            propertyKey,
            label:
              typeof prop.label === "string"
                ? prop.label
                : typeof prop.displayLabel === "string"
                  ? prop.displayLabel
                  : typeof prop.name === "string"
                    ? prop.name
                    : propertyKey,
            valueType:
              typeof prop.value_type === "string"
                ? prop.value_type
                : typeof prop.type === "string"
                  ? prop.type
                  : undefined,
            required: Boolean(prop.required),
          },
        ];
      });
    });
  }

  return Object.entries(root).flatMap(([elementumName, maybeProperties]) => {
    if (!maybeProperties || typeof maybeProperties !== "object") {
      return [];
    }

    const properties = /** @type {Record<string, unknown>} */ (maybeProperties);

    return Object.entries(properties)
      .map(([propertyKey, metadata]) => {
        const meta =
          metadata && typeof metadata === "object"
            ? /** @type {Record<string, unknown>} */ (metadata)
            : {};

        return {
          elementumName,
          propertyKey,
          label:
            typeof meta.label === "string"
              ? meta.label
              : typeof meta.title === "string"
                ? meta.title
                : propertyKey,
          valueType:
            typeof meta.type === "string"
              ? meta.type
              : typeof meta.value_type === "string"
                ? meta.value_type
                : undefined,
          required: Boolean(meta.required),
        };
      })
      .filter((candidate) => candidate.elementumName && candidate.propertyKey);
  });
}

/**
 * @param {unknown} fieldName
 * @param {unknown} value
 * @param {SchemaPropertyCandidate[]} schemaProperties
 * @returns {SchemaMappingCandidate | null}
 */
function resolveSchemaMapping(fieldName, value, schemaProperties) {
  if (schemaProperties.length === 0) {
    return null;
  }

  const fieldText = String(fieldName || "");
  const normalizedField = normalizeIdentifier(fieldText);
  const fieldWords = new Set(
    fieldText
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  let best = null;

  for (const property of schemaProperties) {
    const propertyText = `${property.propertyKey} ${property.label || ""}`;
    const normalizedPropertyKey = normalizeIdentifier(property.propertyKey);
    const normalizedPropertyText = normalizeIdentifier(propertyText);
    const propertyWords = propertyText
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    let score = 0;
    const reasons = [];

    if (normalizedField === normalizedPropertyKey) {
      score += 0.65;
      reasons.push("exact property key match");
    } else if (normalizedPropertyText.includes(normalizedField)) {
      score += 0.45;
      reasons.push("schema label contains field name");
    } else if (normalizedField.includes(normalizedPropertyKey)) {
      score += 0.4;
      reasons.push("field name contains schema property key");
    }

    const matchedWords = propertyWords.filter((word) => fieldWords.has(word));
    if (matchedWords.length > 0) {
      score += Math.min(0.25, matchedWords.length * 0.08);
      reasons.push(`shared words: ${matchedWords.join(", ")}`);
    }

    const valueType = String(property.valueType || "").toLowerCase();
    if (
      (typeof value === "number" &&
        ["integer", "float", "number"].includes(valueType)) ||
      (typeof value === "boolean" &&
        ["boolean", "checkbox"].includes(valueType)) ||
      (typeof value === "string" &&
        ["string", "text", "date", "datetime", "uuid"].includes(valueType))
    ) {
      score += 0.1;
      reasons.push("value type compatible");
    }

    if (!best || score > best.score) {
      best = {
        property,
        score,
        reason: reasons.join("; ") || "closest schema property",
      };
    }
  }

  return best && best.score >= 0.25 ? best : null;
}

/**
 * @param {unknown} fieldName
 * @param {unknown} value
 * @param {SchemaPropertyCandidate[]} schemaProperties
 * @returns {{ target: string, schemaMatch: SchemaMappingCandidate | null }}
 */
function mapToElementumProperty(fieldName, value, schemaProperties) {
  const schemaMatch = resolveSchemaMapping(fieldName, value, schemaProperties);

  if (schemaMatch) {
    return {
      target: `${schemaMatch.property.elementumName}.${schemaMatch.property.propertyKey}`,
      schemaMatch,
    };
  }

  return {
    target: "",
    schemaMatch: null,
  };
}

/**
 * @param {unknown} fieldName
 * @param {unknown} value
 * @param {SchemaMappingCandidate | null} schemaMatch
 * @returns {number}
 */
function calculateConfidence(fieldName, value, schemaMatch) {
  if (schemaMatch) {
    return Math.min(0.98, 0.55 + schemaMatch.score);
  }

  return 0.1;
}

/**
 * @param {unknown} fieldName
 * @param {string} targetDomain
 * @param {SchemaMappingCandidate | null} schemaMatch
 * @returns {string}
 */
function inferBusinessPurpose(fieldName, targetDomain, schemaMatch) {
  if (schemaMatch) {
    return `${schemaMatch.property.elementumName}.${schemaMatch.property.propertyKey}`;
  }
  return "unmapped_field";
}

/**
 * @param {unknown} fieldId
 * @returns {string}
 */
function generateDisplayLabel(fieldId) {
  return String(fieldId || "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

/**
 * @param {unknown} fieldId
 * @returns {string}
 */
function inferUIHint(fieldId) {
  const value = String(fieldId || "").toLowerCase();
  if (value.includes("date")) return normalizeFormInputType("date");
  if (value.includes("email")) return normalizeFormInputType("email");
  if (value.includes("phone")) return normalizeFormInputType("phone");
  if (
    value.includes("amount") ||
    value.includes("total") ||
    value.includes("cost") ||
    value.includes("price") ||
    value.includes("value")
  ) {
    return normalizeFormInputType("number");
  }
  return normalizeFormInputType("text") || "text";
}

/**
 * @param {unknown} fieldId
 * @returns {string}
 */
function inferGrouping(fieldId) {
  const value = String(fieldId || "").toLowerCase();
  if (
    value.includes("name") ||
    value.includes("email") ||
    value.includes("phone")
  ) {
    return "contact";
  }
  if (
    value.includes("amount") ||
    value.includes("total") ||
    value.includes("cost") ||
    value.includes("price") ||
    value.includes("value")
  ) {
    return "financial";
  }
  return "general";
}

/**
 * @param {SourceRecord | null | undefined} sourceData
 * @param {string} targetDomain
 * @param {SchemaPropertyCandidate[]} schemaProperties
 * @returns {FieldMapping[]}
 */
function generateFieldMappings(sourceData, targetDomain, schemaProperties) {
  if (!sourceData || typeof sourceData !== "object") {
    return [];
  }

  return Object.entries(sourceData).map(([key, value]) => {
    const { target, schemaMatch } = mapToElementumProperty(
      key,
      value,
      schemaProperties,
    );

    return {
      fieldId: key,
      sourceField: key,
      elementumProperty: target,
      targetField: target,
      confidence: calculateConfidence(key, value, schemaMatch),
      reasoning: schemaMatch
        ? `Field "${key}" mapped against active schema: ${schemaMatch.reason}`
        : `Field "${key}" has no active-schema match. Manual mapping is required before committing.`,
      businessPurpose: inferBusinessPurpose(key, targetDomain, schemaMatch),
      required: false,
    };
  });
}

/**
 * @param {SourceRecord | null | undefined} sourceData
 * @returns {RuleSuggestion[]}
 */
function generateRuleSuggestions(sourceData) {
  /** @type {RuleSuggestion[]} */
  const suggestions = [];

  if (
    sourceData &&
    typeof sourceData === "object" &&
    Object.keys(sourceData).length > 0
  ) {
    suggestions.push({
      id: "mapping_review_rule",
      name: "Mapping Review",
      description: "Review inferred mappings before committing them downstream",
      category: "validation",
      confidence: 0.7,
      reasoning: "Generated from shared rule-engine runtime",
    });
  }

  return suggestions;
}

/**
 * @param {FieldMapping[]} fieldMappings
 * @returns {EditingConfig}
 */
function generateEditingConfig(fieldMappings) {
  /** @type {Record<string, FieldOverride>} */
  const fieldOverrides = {};
  /** @type {Record<string, string>} */
  const mappingConfig = {};
  let totalConfidence = 0;

  for (const mapping of fieldMappings) {
    totalConfidence += mapping.confidence;

    fieldOverrides[mapping.fieldId] = {
      displayLabel: generateDisplayLabel(mapping.fieldId),
      uiHint: inferUIHint(mapping.fieldId),
      placeholder: `Enter ${String(mapping.fieldId).toLowerCase()}`,
      isRequired: mapping.confidence > 0.7,
      jsonPath: mapping.fieldId,
      priority: mapping.confidence > 0.8 ? "high" : "medium",
      grouping: inferGrouping(mapping.fieldId),
    };

    if (mapping.elementumProperty) {
      mappingConfig[mapping.fieldId] = mapping.elementumProperty;
    }
  }

  return {
    fieldOverrides,
    businessRules: [],
    mappingConfig,
    metadata: {
      lastUpdated: new Date().toISOString(),
      version: "2.0",
      confidence:
        fieldMappings.length > 0 ? totalConfidence / fieldMappings.length : 0,
    },
  };
}

/**
 * @param {FieldMapping[]} fieldMappings
 * @param {SourceRecord} sourceData
 * @returns {StandardizedSchema}
 */
function createStandardizedSchema(fieldMappings, sourceData) {
  /** @type {Record<string, StandardizedSchemaProperty>} */
  const properties = {};

  for (const mapping of fieldMappings) {
    properties[mapping.fieldId] = {
      type:
        typeof sourceData?.[mapping.fieldId] === "number" ? "number" : "string",
      title: generateDisplayLabel(mapping.fieldId),
      target: mapping.elementumProperty,
    };
  }

  return {
    type: "object",
    properties,
  };
}

/**
 * @param {FieldMapping[]} fieldMappings
 * @param {RuleSuggestion[]} ruleSuggestions
 * @returns {RuleEngineStatistics}
 */
function generateStatistics(fieldMappings, ruleSuggestions) {
  let highConfidenceMappings = 0;
  /** @type {Set<string>} */
  const elementsUsed = new Set();

  for (const item of fieldMappings) {
    if (item.confidence >= 0.8) {
      highConfidenceMappings += 1;
    }
    if (item.elementumProperty) {
      elementsUsed.add(item.elementumProperty.split(".")[0]);
    }
  }

  return {
    totalMappings: fieldMappings.length,
    highConfidenceMappings,
    rulesGenerated: ruleSuggestions.length,
    elementsUsed: [...elementsUsed],
  };
}

/**
 * @param {SourceRecord} sourceData
 * @param {string} dataSource
 * @param {number} fieldCount
 * @returns {InputSummary}
 */
function generateInputSummary(sourceData, dataSource, fieldCount) {
  return {
    sourceData,
    dataSource,
    fieldCount,
    maxDepth: 1,
    totalPaths: fieldCount,
    arrayCount: Array.isArray(sourceData) ? 1 : 0,
    complexityScore: fieldCount,
  };
}

/**
 * @param {RuleEngineInput | null | undefined} input
 * @returns {Promise<RuleEngineResult>}
 */
export async function processRuleEngineData(input) {
  const startTime = Date.now();
  const sourceData = input?.sourceData ?? {};
  const targetDomain = input?.targetDomain || "general";
  const dataSource = input?.dataSource || "manual";
  const fieldCount = countFields(sourceData);
  const targetSchema = input?.targetSchema ?? input?.schema ?? null;
  const schemaProperties = extractSchemaPropertyCandidates(targetSchema);

  const fieldMappings = generateFieldMappings(
    sourceData,
    targetDomain,
    schemaProperties,
  );
  const ruleSuggestions = generateRuleSuggestions(sourceData);
  const editingConfig = generateEditingConfig(fieldMappings);
  const standardizedSchema = createStandardizedSchema(
    fieldMappings,
    sourceData,
  );
  const statistics = generateStatistics(fieldMappings, ruleSuggestions);
  const inputSummary = generateInputSummary(sourceData, dataSource, fieldCount);

  return {
    success: true,
    inputSummary,
    fieldMappings,
    ruleSuggestions,
    editingConfig,
    standardizedSchema,
    processingTime: Date.now() - startTime,
    statistics,
  };
}

export default {
  processRuleEngineData,
};
