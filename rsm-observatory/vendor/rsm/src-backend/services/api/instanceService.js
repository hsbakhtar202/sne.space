// src/services/api/instanceService.js
import * as db from "../dbConnector.js";
import { transformInstanceResponse } from "../../utils/transformers.js";
import {
  InstanceValidationError,
  validateEntityInput,
} from "./instanceValidation.js";

export class InstanceConcurrencyError extends Error {
  constructor(message, details = {}) {
    super(message || "Optimistic concurrency check failed");
    this.name = "InstanceConcurrencyError";
    this.statusCode = 409;
    this.code = "CONCURRENCY_CONFLICT";
    this.fieldErrors = details.fieldErrors || {};
    this.errors = details.errors || [
      {
        field: details.field || "_concurrency",
        message: this.message,
        source: "optimistic_concurrency",
      },
    ];
  }
}

const normalizeValueCategory = (valueType) => {
  const t = String(valueType || "STRING").trim().toUpperCase();
  if (t === "INTEGER" || t === "FLOAT" || t === "NUMBER") return "NUMBER";
  if (t === "BOOLEAN" || t === "BOOL") return "BOOLEAN";
  if (t === "ARRAY" || t === "JSON" || t === "OBJECT") return "JSON";
  if (t === "DATE") return "DATE";
  return "STRING";
};

const canonicalizeJsonValue = (val) => {
  let parsed = val;
  if (typeof val === "string") {
    try {
      parsed = JSON.parse(val);
    } catch (_e) {
      return String(val);
    }
  }
  if (Array.isArray(parsed)) {
    return `[${parsed.map(canonicalizeJsonValue).join(",")}]`;
  }
  if (parsed && typeof parsed === "object") {
    const keys = Object.keys(parsed).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJsonValue(parsed[k])}`).join(",")}}`;
  }
  return JSON.stringify(parsed);
};

const areTypedPropertyValuesEqual = (valA, typeA, valB, typeB) => {
  if (
    valA === undefined ||
    valA === null ||
    (typeof valA === "string" && valA.trim() === "") ||
    valB === undefined ||
    valB === null ||
    (typeof valB === "string" && valB.trim() === "")
  ) {
    return false;
  }
  const catA = normalizeValueCategory(typeA);
  const catB = normalizeValueCategory(typeB);
  if (catA !== catB) {
    // Allow STRING <-> NUMBER equality for foreign-key / external_id comparisons (e.g. '2' == 2)
    if (
      (catA === "NUMBER" && catB === "STRING") ||
      (catA === "STRING" && catB === "NUMBER")
    ) {
      if (typeof valA === "boolean" || typeof valB === "boolean") return false;
      const sA = String(valA).trim();
      const sB = String(valB).trim();
      if (!sA || !sB) return false;
      const nA = Number(sA);
      const nB = Number(sB);
      return Number.isFinite(nA) && Number.isFinite(nB) && nA === nB;
    }
    return false;
  }
  if (catA === "NUMBER") {
    if (typeof valA === "boolean" || typeof valB === "boolean") return false;
    const nA = Number(valA);
    const nB = Number(valB);
    return !Number.isNaN(nA) && !Number.isNaN(nB) && nA === nB;
  }
  if (catA === "BOOLEAN") {
    const toBool = (v) => {
      if (typeof v === "boolean") return v;
      const s = String(v).trim().toLowerCase();
      if (s === "true") return true;
      if (s === "false") return false;
      return null;
    };
    const bA = toBool(valA);
    const bB = toBool(valB);
    return bA !== null && bA === bB;
  }
  if (catA === "JSON") {
    return canonicalizeJsonValue(valA) === canonicalizeJsonValue(valB);
  }
  return String(valA) === String(valB);
};

const parseRequiredTokenSet = (rawVal) => {
  if (rawVal === undefined || rawVal === null) return [];
  if (Array.isArray(rawVal)) {
    return Array.from(
      new Set(rawVal.map((x) => String(x ?? "").trim()).filter(Boolean)),
    );
  }
  const str = String(rawVal).trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(parsed.map((x) => String(x ?? "").trim()).filter(Boolean)),
        );
      }
    } catch (_e) {
      // fall through to delimiter split
    }
  }
  return Array.from(
    new Set(
      str
        .split(/[,|]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
};

/**
 * 辅助函数：获取属性值，根据类型转换
 * @param {Object} property - 属性实例对象
 * @returns {any} 转换后的属性值
 */
const getPropertyValue = (property) => {
  if (property.value_string !== null) return property.value_string;
  if (property.value_int !== null) return property.value_int;
  if (property.value_float !== null) return property.value_float;
  if (property.value_bool !== null) return property.value_bool;
  if (property.value_date !== null) return property.value_date;
  if (property.value_json !== null) return property.value_json;
  return null;
};

/**
 * 辅助函数：根据属性类型获取字段名
 * @param {string} valueType - 属性值类型
 * @returns {string} 对应的字段名
 */
const getPropertyFieldName = (valueType) => {
  switch (valueType) {
    case "STRING":
      return "value_string";
    case "INTEGER":
      return "value_int";
    case "FLOAT":
      return "value_float";
    case "BOOLEAN":
      return "value_bool";
    case "DATE":
      return "value_date";
    case "ARRAY":
      return "value_json";
    default:
      return "value_string";
  }
};

const getValidationContext = async (client, elementumId) => {
  const [elementumResult, propertiesResult, validationsResult] = await Promise.all([
    client.query(
      `
        SELECT id, name, instance_schema
        FROM elementum
        WHERE id = $1
      `,
      [elementumId],
    ),
    client.query(
      `
        SELECT
          p.id,
          p.key,
          p.value_type,
          p.sub_type,
          p.required,
          p.validation_rules
        FROM property p
        WHERE p.elementum_id = $1
        ORDER BY p.key
      `,
      [elementumId],
    ),
    client.query(
      `
        SELECT
          v.id,
          v.error_message,
          v.priority,
          p.id as predicate_id,
          p.type as predicate_type,
          p.operator as predicate_operator,
          p.left_operand as predicate_left_operand,
          p.right_operand as predicate_right_operand,
          p.logic_operator as predicate_logic_operator
        FROM validation v
        JOIN predicate p ON v.predicate_id = p.id
        WHERE v.elementum_id = $1
        ORDER BY v.priority DESC
      `,
      [elementumId],
    ),
  ]);

  if (elementumResult.rows.length === 0) {
    throw new Error(`Elementum with id ${elementumId} not found`);
  }

  return {
    entity: elementumResult.rows[0],
    properties: propertiesResult.rows,
    validations: validationsResult.rows.map((row) => ({
      id: row.id,
      error_message: row.error_message,
      priority: row.priority,
      predicate: {
        id: row.predicate_id,
        type: row.predicate_type,
        operator: row.predicate_operator,
        left_operand: row.predicate_left_operand,
        right_operand: row.predicate_right_operand,
        logic_operator: row.predicate_logic_operator,
      },
    })),
  };
};

const validateIncomingProperties = async (
  client,
  elementumId,
  propertyPayload = [],
  existingFieldValues = {},
  existingFieldPresence = {},
  validationOptions = {},
) => {
  const context = await getValidationContext(client, elementumId);
  const propertiesById = new Map(
    context.properties.map((property) => [property.id, property]),
  );
  const fieldValues = { ...existingFieldValues };
  const fieldPresence = { ...existingFieldPresence };

  for (const payloadItem of propertyPayload) {
    const property = propertiesById.get(payloadItem?.property_id);
    if (!property) {
      continue;
    }

    fieldValues[property.key] = payloadItem.value;
    fieldPresence[property.key] = true;
  }

  const validation = validateEntityInput({
    entity: context.entity,
    properties: context.properties,
    validations: context.validations,
    fieldValues,
    fieldPresence,
    skipMissingRequired: Boolean(validationOptions?.skipMissingRequired),
    acceptedInputKeys:
      validationOptions?.acceptedInputKeys ||
      validationOptions?.enforcedRequiredKeys ||
      null,
  });

  if (!validation.isValid) {
    throw new InstanceValidationError(validation);
  }

  return { ...context, fieldValues, fieldPresence };
};

/**
 * Transactionally enforce `@UNIQUE` / `@UNIQUE_PER_VERSION` validations at the PostgreSQL database level
 * using `pg_advisory_xact_lock` + a live check against `property_instance` so duplicate external identities
 * (or any unique-constrained property) are impossible even under concurrent writes or `skipValidation=true`.
 */
const enforceDbUniqueValidations = async (
  client,
  elementumId,
  propertyPayload = [],
  excludeInstanceId = null,
) => {
  if (!elementumId || !Array.isArray(propertyPayload) || propertyPayload.length === 0) {
    return;
  }

  const incomingByPropId = new Map();
  for (const item of propertyPayload) {
    if (item && item.property_id && item.value !== undefined && item.value !== null) {
      const s = typeof item.value === "string" ? item.value.trim() : String(item.value).trim();
      if (s !== "") {
        incomingByPropId.set(String(item.property_id), item.value);
      }
    }
  }
  if (incomingByPropId.size === 0) {
    return;
  }

  const uniqueRulesRes = await client.query(
    `
      SELECT
        v.error_message,
        prop.id AS property_id,
        prop.key AS property_key,
        prop.value_type,
        p.right_operand
      FROM validation v
      JOIN predicate p ON v.predicate_id = p.id
      JOIN property prop ON prop.id::text = p.left_operand::text
      WHERE v.elementum_id = $1
        AND UPPER(TRIM(BOTH '''"' FROM COALESCE(p.right_operand, ''))) IN ('@UNIQUE', '@UNIQUE_PER_VERSION')
    `,
    [elementumId],
  );

  if (uniqueRulesRes.rows.length === 0) {
    return;
  }

  const errors = [];
  const fieldErrors = {};

  for (const rule of uniqueRulesRes.rows) {
    const propId = String(rule.property_id);
    if (!incomingByPropId.has(propId)) {
      continue;
    }
    const rawVal = incomingByPropId.get(propId);
    const valueType = String(rule.value_type || "STRING").toUpperCase();

    let col = "value_string";
    let coercedVal = null;
    if (valueType === "INTEGER") {
      col = "value_int";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    } else if (valueType === "FLOAT") {
      col = "value_float";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    } else if (valueType === "BOOLEAN") {
      col = "value_bool";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    } else if (valueType === "DATE") {
      col = "value_date";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    } else if (valueType === "ARRAY") {
      col = "value_json";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    } else {
      col = "value_string";
      coercedVal = coerceDbPropertyValue(valueType, col, rawVal);
    }

    if (coercedVal === null || coercedVal === undefined || String(coercedVal).trim() === "") {
      continue;
    }

    const lockKey = `rsm_unique:${elementumId}:${propId}:${String(coercedVal)}`;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);

    const dupParams = [elementumId, propId, coercedVal];
    let excludeClause = "";
    if (excludeInstanceId) {
      dupParams.push(excludeInstanceId);
      excludeClause = `AND ei.id <> $4`;
    }

    const dupRes = await client.query(
      `
        SELECT ei.id AS existing_instance_id
        FROM property_instance pi
        JOIN elementum_instance ei ON ei.id = pi.instance_id
        WHERE ei.elementum_id = $1
          AND pi.property_id = $2
          AND pi.${col} = $3
          ${excludeClause}
        LIMIT 1
      `,
      dupParams,
    );

    if (dupRes.rows.length > 0) {
      const existingId = dupRes.rows[0].existing_instance_id;
      const msg =
        rule.error_message ||
        `Duplicate value '${coercedVal}' for unique property '${rule.property_key}' (existing instance ${existingId}).`;
      fieldErrors[rule.property_key] = msg;
      errors.push({
        field: rule.property_key,
        label: rule.property_key,
        code: "UNIQUE_VIOLATION",
        value: coercedVal,
        existingInstanceId: existingId,
        message: msg,
        source: "db_unique_constraint",
      });
    }
  }

  if (errors.length > 0) {
    throw new InstanceValidationError({
      isValid: false,
      errors,
      fieldErrors,
      summary: errors.map((e) => e.message).join("; "),
    });
  }
};

const escapeConditionRegex = (s) =>
  String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isEmptyConditionVal = (val) =>
  val === undefined ||
  val === null ||
  (typeof val === "string" && val.trim() === "");

const buildDateStorageColumns = (rawVal, subType = null) => {
  if (rawVal === undefined || rawVal === null) {
    return { valueDate: null, valueString: null, valueJson: null };
  }
  const normalizedSubType = String(subType || "").trim().toUpperCase();
  if (rawVal instanceof Date) {
    if (Number.isNaN(rawVal.getTime())) {
      const err = new Error("Invalid DATE value: Invalid Date object");
      err.statusCode = 400;
      throw err;
    }
    const iso = rawVal.toISOString();
    if (normalizedSubType === "CALENDAR_DATE") {
      const dateOnly = iso.slice(0, 10);
      return {
        valueDate: `${dateOnly}T00:00:00.000Z`,
        valueString: dateOnly,
        valueJson: { temporal_kind: "CALENDAR_DATE", date: dateOnly },
      };
    }
    return {
      valueDate: iso,
      valueString: null,
      valueJson: { temporal_kind: "UTC_INSTANT", utc: iso },
    };
  }
  const s = String(rawVal).trim();
  if (!s) {
    return { valueDate: null, valueString: null, valueJson: null };
  }
  // 1. Civil Calendar Date: YYYY-MM-DD (never coerced into an offset-shifted UTC instant)
  if (
    /^\d{4}-\d{2}-\d{2}$/.test(s) ||
    (normalizedSubType === "CALENDAR_DATE" && /^\d{4}-\d{2}-\d{2}/.test(s))
  ) {
    const dateOnly = s.slice(0, 10);
    const checkDate = new Date(`${dateOnly}T00:00:00.000Z`);
    if (Number.isNaN(checkDate.getTime()) || checkDate.toISOString().slice(0, 10) !== dateOnly) {
      const err = new Error(`Invalid CALENDAR_DATE value: "${s}"`);
      err.statusCode = 400;
      throw err;
    }
    return {
      valueDate: `${dateOnly}T00:00:00.000Z`,
      valueString: dateOnly,
      valueJson: { temporal_kind: "CALENDAR_DATE", date: dateOnly },
    };
  }
  // 2. Datetime with optional explicit offset (UTC instant, zoned datetime, or unanchored local datetime)
  const mDt = s.match(
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i,
  );
  if (mDt) {
    const datePart = mDt[1];
    const timePart = mDt[2].length === 5 ? `${mDt[2]}:00` : mDt[2];
    const rawTz = mDt[3] ? mDt[3].toUpperCase() : "";
    const normalizedTz =
      rawTz && rawTz !== "Z" && /^[+-]\d{4}$/.test(rawTz)
        ? `${rawTz.slice(0, 3)}:${rawTz.slice(3)}`
        : rawTz;

    if (normalizedSubType === "LOCAL_DATETIME" && !normalizedTz) {
      const localIso = `${datePart}T${timePart}`;
      const wallParsed = new Date(`${localIso}Z`);
      if (!Number.isNaN(wallParsed.getTime())) {
        return {
          valueDate: wallParsed.toISOString(),
          valueString: localIso,
          valueJson: { temporal_kind: "LOCAL_DATETIME", local: localIso },
        };
      }
    }

    const parseTz = normalizedTz || "Z";
    const parsed = new Date(`${datePart}T${timePart}${parseTz}`);
    if (!Number.isNaN(parsed.getTime())) {
      const utcIso = parsed.toISOString();
      const hasNonZeroOffset =
        Boolean(normalizedTz) &&
        normalizedTz !== "Z" &&
        normalizedTz !== "+00:00" &&
        normalizedTz !== "-00:00";
      if (
        hasNonZeroOffset &&
        (normalizedSubType === "ZONED_DATETIME" || normalizedSubType === "LOCAL_DATETIME")
      ) {
        const zonedIso = `${datePart}T${timePart}${normalizedTz}`;
        return {
          valueDate: utcIso,
          valueString: zonedIso,
          valueJson: {
            temporal_kind: "ZONED_DATETIME",
            utc: utcIso,
            raw: zonedIso,
            offset: normalizedTz,
          },
        };
      }
      if (hasNonZeroOffset) {
        return {
          valueDate: utcIso,
          valueString: null,
          valueJson: {
            temporal_kind: "UTC_INSTANT",
            utc: utcIso,
            original_raw: `${datePart}T${timePart}${normalizedTz}`,
            original_offset: normalizedTz,
          },
        };
      }
      return {
        valueDate: utcIso,
        valueString: null,
        valueJson: { temporal_kind: "UTC_INSTANT", utc: utcIso },
      };
    }
  }
  const err = new Error(`Invalid DATE value: "${s}"`);
  err.statusCode = 400;
  throw err;
};

const coerceDbPropertyValue = (valueType, valueField, rawVal, subType = null) => {
  if (rawVal === undefined || rawVal === null) return null;
  if (valueField === "value_json") {
    return JSON.stringify(rawVal);
  }
  if (valueField === "value_int") {
    if (typeof rawVal === "boolean") return rawVal ? 1 : 0;
    if (typeof rawVal === "number") {
      return Number.isFinite(rawVal) ? Math.round(rawVal) : null;
    }
    const s = String(rawVal).trim();
    if (!s) return null;
    const sl = s.toLowerCase();
    if (sl === "true") return 1;
    if (sl === "false") return 0;
    const n = Number(s);
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  if (valueField === "value_float") {
    if (typeof rawVal === "boolean") return rawVal ? 1 : 0;
    if (typeof rawVal === "number") return Number.isFinite(rawVal) ? rawVal : null;
    const s = String(rawVal).trim();
    if (!s) return null;
    const sl = s.toLowerCase();
    if (sl === "true") return 1;
    if (sl === "false") return 0;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (valueField === "value_bool") {
    if (typeof rawVal === "boolean") return rawVal;
    const sl = String(rawVal).trim().toLowerCase();
    if (!sl) return null;
    if (sl === "true" || sl === "1" || sl === "yes") return true;
    if (sl === "false" || sl === "0" || sl === "no") return false;
    return Boolean(rawVal);
  }
  if (valueField === "value_date") {
    return buildDateStorageColumns(rawVal, subType).valueDate;
  }
  if (valueField === "value_string") {
    return typeof rawVal === "object" ? JSON.stringify(rawVal) : String(rawVal);
  }
  return rawVal;
};

const evaluateSimplePredicate = (actualValue, operator, rightOperand) => {
  const rawOp = String(operator || "").trim().toUpperCase();
  const opAliasMap = {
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
  const op = opAliasMap[rawOp] || rawOp;
  const rhs = rightOperand === null || rightOperand === undefined ? "" : String(rightOperand);
  const rhsLower = rhs.trim().toLowerCase();

  if (op === "NOT_EQUALS" && rhsLower === "null") {
    return !isEmptyConditionVal(actualValue);
  }
  if (op === "EQUALS" && rhsLower === "null") {
    return isEmptyConditionVal(actualValue);
  }
  if (isEmptyConditionVal(actualValue)) {
    return false;
  }

  const lhsStr = String(actualValue).trim();
  const lhsLower = lhsStr.toLowerCase();
  const compareOrdered = (cmpFn) => {
    const nL = Number(lhsStr);
    const nR = Number(rhs.trim());
    if (lhsStr !== "" && rhs.trim() !== "" && !Number.isNaN(nL) && !Number.isNaN(nR)) {
      return cmpFn(nL, nR);
    }
    const dL = Date.parse(lhsStr);
    const dR = Date.parse(rhs.trim());
    if (!Number.isNaN(dL) && !Number.isNaN(dR)) {
      return cmpFn(dL, dR);
    }
    return false;
  };
  switch (op) {
    case "EQUALS":
      return lhsLower === rhsLower;
    case "NOT_EQUALS":
      return lhsLower !== rhsLower;
    case "IN": {
      const allowed = rhs
        .split(/[|,]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return allowed.length === 0 || allowed.includes(lhsLower);
    }
    case "NOT_IN": {
      const disallowed = rhs
        .split(/[|,]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return !disallowed.includes(lhsLower);
    }
    case "CONTAINS":
      return lhsLower.includes(rhsLower);
    case "NOT_CONTAINS":
      return !lhsLower.includes(rhsLower);
    case "GREATER_THAN":
      return compareOrdered((a, b) => a > b);
    case "GREATER_THAN_OR_EQUAL":
      return compareOrdered((a, b) => a >= b);
    case "LESS_THAN":
      return compareOrdered((a, b) => a < b);
    case "LESS_THAN_OR_EQUAL":
      return compareOrdered((a, b) => a <= b);
    default:
      return false;
  }
};

const extractReferencedSiblingKeys = (errorMessage, allPropKeys, selfPropKey) => {
  if (!errorMessage) return [];
  const referenced = [];
  for (const key of allPropKeys) {
    if (!key || key === selfPropKey) continue;
    const re = new RegExp(`\\b${escapeConditionRegex(key)}\\b`, "i");
    if (re.test(errorMessage)) {
      referenced.push(key);
    }
  }
  return referenced;
};

const validateConditionPredicates = async (
  client,
  elementumId,
  context,
  fieldValues = {},
  dependencyLinks = [],
  options = {},
) => {
  const fieldErrors = {};
  const errors = [];
  const acceptedKeys = Array.isArray(options?.acceptedInputKeys) && options.acceptedInputKeys.length > 0
    ? new Set(options.acceptedInputKeys.map((k) => String(k).toLowerCase()))
    : null;

  // 1. Same-entity conditional-required CONDITION predicates
  //    e.g., IF Incident.status = 'resolved' THEN resolution_code & resolution_notes must be present
  const ownCondRes = await client.query(
    `
      SELECT
        p.operator,
        p.right_operand,
        prop.key AS property_key,
        v.error_message
      FROM validation v
      JOIN predicate p ON p.id = v.predicate_id
      JOIN property prop ON prop.id::text = p.left_operand
      WHERE v.elementum_id = $1
        AND p.type = 'CONDITION'
    `,
    [elementumId],
  );

  const ownPropKeys = (context?.properties || []).map((p) => p.key).filter(Boolean);
  for (const row of ownCondRes.rows) {
    const siblingKeys = extractReferencedSiblingKeys(
      row.error_message,
      ownPropKeys,
      row.property_key,
    );
    if (siblingKeys.length === 0) continue;
    if (!evaluateSimplePredicate(fieldValues[row.property_key], row.operator, row.right_operand)) {
      continue;
    }
    const missingSiblings = siblingKeys.filter((sk) => {
      if (acceptedKeys && !acceptedKeys.has(sk.toLowerCase())) {
        return false;
      }
      return isEmptyConditionVal(fieldValues[sk]);
    });
    if (missingSiblings.length > 0) {
      const msg =
        row.error_message ||
        `Required field(s) missing when ${row.property_key} = '${row.right_operand}': ${missingSiblings.join(", ")}`;
      for (const sk of missingSiblings) {
        fieldErrors[sk] = msg;
      }
      errors.push({
        field: missingSiblings[0],
        label: missingSiblings.join(", "),
        message: msg,
        source: "condition_predicate",
      });
    }
  }

  // 2. Cross-entity antecedent eligibility CONDITION predicates on dependency_links
  //    Skip (antecedent_elementum_id, prop_key) pairs already governed by an edge-scoped
  //    VALIDATE_ANTECEDENT praxis on this target elementum (prevents caller_id vs assigned_to collision!).
  const coveredAntecedentRes = await client.query(
    `
      SELECT DISTINCT px.source_elementum_id, sp.key AS source_prop_key
      FROM praxis_property_mapping ppm
      JOIN praxis px ON px.id = ppm.praxis_id
      JOIN property sp ON sp.id = ppm.source_property_id
      WHERE px.target_elementum_id = $1
        AND ppm.transformation_logic->>'type' = 'VALIDATE_ANTECEDENT'
    `,
    [elementumId],
  );
  const edgeScopedCovered = new Set(
    coveredAntecedentRes.rows.map((r) => `${r.source_elementum_id}:${r.source_prop_key}`),
  );

  const links = Array.isArray(dependencyLinks) ? dependencyLinks : [];
  const checkedAntecedents = new Set();
  for (const link of links) {
    const antId = link?.antecedent_instance_id;
    if (!antId || checkedAntecedents.has(antId)) continue;
    checkedAntecedents.add(antId);

    const antInstRes = await client.query(
      `SELECT i.id, i.elementum_id, e.name AS elementum_name
       FROM elementum_instance i
       JOIN elementum e ON e.id = i.elementum_id
       WHERE i.id = $1`,
      [antId],
    );
    if (antInstRes.rows.length === 0) continue;
    const antInst = antInstRes.rows[0];

    const antCondRes = await client.query(
      `
        SELECT
          p.operator,
          p.right_operand,
          prop.key AS property_key,
          v.error_message
        FROM validation v
        JOIN predicate p ON p.id = v.predicate_id
        JOIN property prop ON prop.id::text = p.left_operand
        WHERE v.elementum_id = $1
          AND p.type = 'CONDITION'
      `,
      [antInst.elementum_id],
    );
    if (antCondRes.rows.length === 0) continue;

    const antPropsMetaRes = await client.query(
      `SELECT key FROM property WHERE elementum_id = $1`,
      [antInst.elementum_id],
    );
    const antAllKeys = antPropsMetaRes.rows.map((r) => r.key).filter(Boolean);

    const antValsRes = await client.query(
      `
        SELECT pi.*, p.key AS property_key, p.value_type
        FROM property_instance pi
        JOIN property p ON pi.property_id = p.id
        WHERE pi.instance_id = $1
      `,
      [antId],
    );
    const antValues = {};
    for (const pr of antValsRes.rows) {
      antValues[pr.property_key] = getPropertyValue(pr);
    }

    // Group antecedent eligibility conditions by property_key
    const groupsByProp = new Map();
    for (const row of antCondRes.rows) {
      if (edgeScopedCovered.has(`${antInst.elementum_id}:${row.property_key}`)) {
        continue;
      }
      // Skip same-entity conditional-required rules (belong to mutations of the antecedent itself)
      const siblingKeys = extractReferencedSiblingKeys(
        row.error_message,
        antAllKeys,
        row.property_key,
      );
      if (siblingKeys.length > 0) continue;
      // Skip read/search-only filter conditions (not write-linking invariants)
      if (/\b(search|query|list|view)\b/i.test(row.error_message || "")) continue;
      if (!groupsByProp.has(row.property_key)) {
        groupsByProp.set(row.property_key, []);
      }
      groupsByProp.get(row.property_key).push(row);
    }

    for (const [propKey, rules] of groupsByProp.entries()) {
      const actualVal = antValues[propKey];
      const eqRules = rules.filter((r) => String(r.operator || "").toUpperCase() === "EQUALS");
      const otherRules = rules.filter((r) => String(r.operator || "").toUpperCase() !== "EQUALS");

      if (eqRules.length > 0 && !isEmptyConditionVal(actualVal)) {
        const matchedAny = eqRules.some((r) =>
          evaluateSimplePredicate(actualVal, r.operator, r.right_operand),
        );
        if (!matchedAny) {
          const allowedStr = eqRules.map((r) => r.right_operand).join(", ");
          const msg =
            eqRules[0].error_message ||
            `${antInst.elementum_name}.${propKey} must be one of [${allowedStr}], got '${actualVal}'`;
          const errField = link.source_field || `${antInst.elementum_name}.${propKey}`;
          fieldErrors[errField] = msg;
          errors.push({
            field: errField,
            label: `${antInst.elementum_name}.${propKey}`,
            message: msg,
            source: "antecedent_condition",
          });
        }
      }

      for (const r of otherRules) {
        const isNotNullCheck =
          String(r.operator || "").toUpperCase() === "NOT_EQUALS" &&
          String(r.right_operand || "").trim().toLowerCase() === "null";
        if (!isNotNullCheck && isEmptyConditionVal(actualVal)) continue;
        if (!evaluateSimplePredicate(actualVal, r.operator, r.right_operand)) {
          const msg =
            r.error_message ||
            `${antInst.elementum_name}.${propKey} failed condition (${r.operator} ${r.right_operand})`;
          const errField = link.source_field || `${antInst.elementum_name}.${propKey}`;
          fieldErrors[errField] = msg;
          errors.push({
            field: errField,
            label: `${antInst.elementum_name}.${propKey}`,
            message: msg,
            source: "antecedent_condition",
          });
        }
      }
    }
  }

  if (errors.length > 0) {
    throw new InstanceValidationError({
      isValid: false,
      fieldErrors,
      errors,
    });
  }
};

const evaluateTriggerPredicates = async (
  client,
  elementumId,
  fieldValues = {},
  incomingPropKeys = null,
) => {
  const trigRes = await client.query(
    `
      SELECT
        p.operator,
        p.right_operand,
        prop.key AS property_key,
        v.error_message
      FROM validation v
      JOIN predicate p ON p.id = v.predicate_id
      JOIN property prop ON prop.id::text = p.left_operand
      WHERE v.elementum_id = $1
        AND p.type = 'TRIGGER'
    `,
    [elementumId],
  );
  const fired = [];
  for (const row of trigRes.rows) {
    if (incomingPropKeys && !incomingPropKeys.has(row.property_key)) continue;
    if (evaluateSimplePredicate(fieldValues[row.property_key], row.operator, row.right_operand)) {
      fired.push({
        property_key: row.property_key,
        operator: row.operator,
        right_operand: row.right_operand,
        message: row.error_message || `Triggered on ${row.property_key} ${row.operator} ${row.right_operand}`,
      });
    }
  }
  return fired;
};

const validateDerivedMatrices = async (
  client,
  elementumId,
  fieldValues = {},
  incomingPropKeys = null,
  options = {},
) => {
  const res = await client.query(
    `
      SELECT tp.key AS property_key, ppm.transformation_logic
      FROM praxis_property_mapping ppm
      JOIN praxis px ON px.id = ppm.praxis_id
      JOIN property tp ON tp.id = ppm.target_property_id
      WHERE px.source_elementum_id = $1
        AND px.target_elementum_id = $1
        AND ppm.transformation_logic->>'type' = 'DERIVE_MATRIX'
    `,
    [elementumId],
  );
  if (res.rows.length === 0) return;

  const acceptedKeys =
    Array.isArray(options?.acceptedInputKeys) && options.acceptedInputKeys.length > 0
      ? new Set(options.acceptedInputKeys.map((k) => String(k).toLowerCase()))
      : null;

  const fieldErrors = {};
  const errors = [];

  for (const row of res.rows) {
    const logic =
      typeof row.transformation_logic === "string"
        ? JSON.parse(row.transformation_logic)
        : row.transformation_logic;
    const inputs = Array.isArray(logic?.inputs) ? logic.inputs.map(String) : [];
    const targetKey = String(logic?.target || row.property_key || "").trim();
    const matrix = logic?.matrix;
    if (inputs.length === 0 || !targetKey || !matrix || typeof matrix !== "object") {
      continue;
    }
    // Only enforce when at least one input was explicitly written in this call
    if (incomingPropKeys && !inputs.some((k) => incomingPropKeys.has(k))) {
      continue;
    }
    // All input fields must have non-empty values to compute the matrix lookup
    if (inputs.some((k) => isEmptyConditionVal(fieldValues[k]))) {
      continue;
    }
    // Respect tool parameter scope so partial tools that don't accept targetKey can't deadlock
    if (acceptedKeys && !acceptedKeys.has(targetKey.toLowerCase())) {
      continue;
    }

    const normMatrix = {};
    for (const [mk, mv] of Object.entries(matrix)) {
      normMatrix[String(mk).trim().toLowerCase()] = String(mv).trim();
    }
    const lookupKey = inputs
      .map((k) => String(fieldValues[k]).trim().toLowerCase())
      .join("|");
    if (!Object.prototype.hasOwnProperty.call(normMatrix, lookupKey)) {
      continue;
    }

    const expected = normMatrix[lookupKey];
    const actual = fieldValues[targetKey];
    const actualMissing = isEmptyConditionVal(actual);
    if (actualMissing || String(actual).trim().toLowerCase() !== expected.toLowerCase()) {
      const inputsDesc = inputs.map((k) => `${k}='${fieldValues[k]}'`).join(" and ");
      const msg = `Derived property '${targetKey}' must be '${expected}' when ${inputsDesc} (got ${actualMissing ? "missing" : `'${actual}'`}). Please set ${targetKey}='${expected}'.`;
      fieldErrors[targetKey] = msg;
      errors.push({
        field: targetKey,
        label: targetKey,
        message: msg,
        source: "praxis_derive_matrix",
      });
    }
  }

  if (errors.length > 0) {
    throw new InstanceValidationError({
      isValid: false,
      fieldErrors,
      errors,
    });
  }
};

const matchesWhenGuard = (whenClause, fieldValues = {}) => {
  if (!whenClause || typeof whenClause !== "object" || Array.isArray(whenClause)) {
    return true;
  }
  const entries = Object.entries(whenClause);
  if (entries.length === 0) return true;
  for (const [k, expectedSpec] of entries) {
    const actualVal = fieldValues[k];
    if (expectedSpec && typeof expectedSpec === "object" && !Array.isArray(expectedSpec)) {
      const op = String(expectedSpec.operator || "EQUALS").toUpperCase();
      const rhs = expectedSpec.value !== undefined ? expectedSpec.value : expectedSpec.right_operand;
      const isNullCheck =
        (op === "NOT_EQUALS" || op === "EQUALS" || op === "IS_NULL" || op === "IS_NOT_NULL") &&
        (op === "IS_NULL" || op === "IS_NOT_NULL" || String(rhs ?? "").trim().toLowerCase() === "null");
      if (!isNullCheck && isEmptyConditionVal(actualVal)) return false;
      if (op === "NOT_IN") {
        const vals = Array.isArray(rhs)
          ? rhs.map((v) => String(v).trim().toLowerCase())
          : String(rhs ?? "").split("|").map((v) => v.trim().toLowerCase()).filter(Boolean);
        if (vals.includes(String(actualVal ?? "").trim().toLowerCase())) return false;
      } else if (!evaluateSimplePredicate(actualVal, op, rhs)) {
        return false;
      }
    } else if (Array.isArray(expectedSpec)) {
      if (isEmptyConditionVal(actualVal)) return false;
      const vals = expectedSpec.map((v) => String(v).trim().toLowerCase());
      if (!vals.includes(String(actualVal).trim().toLowerCase())) return false;
    } else {
      const rhs = String(expectedSpec ?? "");
      if (rhs.includes("|")) {
        if (isEmptyConditionVal(actualVal)) return false;
        if (!evaluateSimplePredicate(actualVal, "IN", rhs)) return false;
      } else {
        const isNullCheck = rhs.trim().toLowerCase() === "null";
        if (!isNullCheck && isEmptyConditionVal(actualVal)) return false;
        if (!evaluateSimplePredicate(actualVal, "EQUALS", rhs)) return false;
      }
    }
  }
  return true;
};

/**
 * Pure M-System VALIDATE Praxis executor over the live elementum_instance + instance_dependency graph:
 * 1. VALIDATE_ANTECEDENT: Edge-scoped (optionally `when`-guarded) antecedent invariant (<A.prop>(v:...)<B.fk_prop>)
 * 2. VALIDATE_CONDITIONAL_VALUE: Same-entity conditional value/enum invariant (<E.cond_prop>(v:...)<E.target_prop>)
 * 3. VALIDATE_COMPOSITE_LINK: Composite graph membership proof (<Composite.prop>(v:...)<B.fk_prop>)
 * 4. VALIDATE_ELAPSED: Temporal duration invariant (<E.ts_prop>(v:...)<E.status_prop>)
 */
const validateGraphPraxes = async (
  client,
  elementumId,
  fieldValues = {},
  incomingPropKeys = null,
  dependencyLinks = [],
  existingInstanceId = null,
  options = {},
) => {
  const praxisRes = await client.query(
    `
      SELECT
        px.source_elementum_id,
        se.name AS source_elem_name,
        sp.key AS source_prop_key,
        tp.key AS target_prop_key,
        ppm.transformation_logic
      FROM praxis_property_mapping ppm
      JOIN praxis px ON px.id = ppm.praxis_id
      JOIN elementum se ON se.id = px.source_elementum_id
      JOIN property sp ON sp.id = ppm.source_property_id
      JOIN property tp ON tp.id = ppm.target_property_id
      WHERE px.target_elementum_id = $1
        AND ppm.transformation_logic->>'type' IN (
          'VALIDATE_ANTECEDENT',
          'VALIDATE_DEPENDENTS',
          'VALIDATE_CONDITIONAL_VALUE',
          'VALIDATE_COMPOSITE_LINK',
          'VALIDATE_ELAPSED'
        )
    `,
    [elementumId],
  );
  if (praxisRes.rows.length === 0) return;

  const acceptedKeys =
    Array.isArray(options?.acceptedInputKeys) && options.acceptedInputKeys.length > 0
      ? new Set(options.acceptedInputKeys.map((k) => String(k).toLowerCase()))
      : null;

  const links = Array.isArray(dependencyLinks) ? dependencyLinks : [];
  const fieldErrors = {};
  const errors = [];

  const targetPropTypesRes = await client.query(
    `SELECT key, value_type, required FROM property WHERE elementum_id = $1`,
    [elementumId],
  );
  const targetPropTypes = {};
  const targetPropRequired = {};
  for (const tpr of targetPropTypesRes.rows) {
    targetPropTypes[tpr.key] = tpr.value_type;
    targetPropRequired[tpr.key] = Boolean(tpr.required);
  }

  const antMetaCache = new Map();
  const getAntMeta = async (antId) => {
    if (antMetaCache.has(antId)) return antMetaCache.get(antId);
    const iRes = await client.query(
      `SELECT i.id, i.elementum_id, e.name AS elementum_name
       FROM elementum_instance i
       JOIN elementum e ON e.id = i.elementum_id
       WHERE i.id = $1`,
      [antId],
    );
    if (iRes.rows.length === 0) {
      antMetaCache.set(antId, null);
      return null;
    }
    const pRes = await client.query(
      `SELECT pi.*, p.key AS property_key, p.value_type
       FROM property_instance pi
       JOIN property p ON pi.property_id = p.id
       WHERE pi.instance_id = $1`,
      [antId],
    );
    const vals = {};
    const types = {};
    for (const pr of pRes.rows) {
      vals[pr.property_key] = getPropertyValue(pr);
      types[pr.property_key] = pr.value_type;
    }
    const entry = { ...iRes.rows[0], values: vals, types };
    antMetaCache.set(antId, entry);
    return entry;
  };

  let existingAntByElemName = null;
  const loadExistingAnts = async () => {
    if (existingAntByElemName !== null) return existingAntByElemName;
    existingAntByElemName = new Map();
    if (!existingInstanceId) return existingAntByElemName;
    const exRes = await client.query(
      `SELECT idp.antecedent_instance_id, e.name AS elem_name
       FROM instance_dependency idp
       JOIN elementum_instance ai ON ai.id = idp.antecedent_instance_id
       JOIN elementum e ON e.id = ai.elementum_id
       WHERE idp.dependent_instance_id = $1`,
      [existingInstanceId],
    );
    for (const r of exRes.rows) {
      if (!existingAntByElemName.has(r.elem_name)) {
        existingAntByElemName.set(r.elem_name, []);
      }
      existingAntByElemName.get(r.elem_name).push(r.antecedent_instance_id);
    }
    return existingAntByElemName;
  };

  for (const row of praxisRes.rows) {
    const logic =
      typeof row.transformation_logic === "string"
        ? JSON.parse(row.transformation_logic)
        : row.transformation_logic;
    const ltype = String(logic?.type || "").toUpperCase();

    if (ltype === "VALIDATE_ANTECEDENT") {
      const targetKey = row.target_prop_key;
      const whenClause =
        logic?.when && typeof logic.when === "object" && !Array.isArray(logic.when)
          ? logic.when
          : null;
      if (whenClause && !matchesWhenGuard(whenClause, fieldValues)) {
        continue;
      }
      let matchProps =
        logic?.match_properties &&
        typeof logic.match_properties === "object" &&
        !Array.isArray(logic.match_properties)
          ? { ...logic.match_properties }
          : null;
      const dynTargetProp =
        typeof logic?.value_from_target_property === "string"
          ? logic.value_from_target_property.trim()
          : typeof logic?.target_property === "string"
            ? logic.target_property.trim()
            : typeof logic?.match_target_property === "string"
              ? logic.match_target_property.trim()
              : "";
      const hasLiteralRhs =
        logic?.value !== undefined || logic?.right_operand !== undefined;
      const rawOpUpper = String(logic?.operator || "").trim().toUpperCase();
      if (dynTargetProp) {
        matchProps = { ...(matchProps || {}), [row.source_prop_key]: dynTargetProp };
      } else if (!hasLiteralRhs && !matchProps && (rawOpUpper === "EQUALS" || rawOpUpper === "=")) {
        matchProps = { [row.source_prop_key]: targetKey };
      }
      const filterAnt =
        logic?.filter_antecedent &&
        typeof logic.filter_antecedent === "object" &&
        !Array.isArray(logic.filter_antecedent)
          ? logic.filter_antecedent
          : null;
      const quantifier = String(logic?.quantifier || "ALL").trim().toUpperCase();
      const reqSetTargetProp =
        typeof logic?.required_set_from_target_property === "string"
          ? logic.required_set_from_target_property.trim()
          : "";
      const reqSetAntProp =
        typeof logic?.required_set_antecedent_property === "string"
          ? logic.required_set_antecedent_property.trim()
          : "";

      const triggerKeys = new Set([
        targetKey,
        ...(whenClause ? Object.keys(whenClause) : []),
        ...(matchProps ? Object.values(matchProps).map(String) : []),
        ...(reqSetTargetProp ? [reqSetTargetProp] : []),
      ]);
      if (
        incomingPropKeys &&
        links.length === 0 &&
        ![...triggerKeys].some((tk) => incomingPropKeys.has(tk))
      ) {
        continue;
      }

      const scopedLinks = links.filter(
        (l) =>
          l?.antecedent_instance_id &&
          l?.source_field &&
          String(l.source_field).toLowerCase() === String(targetKey).toLowerCase(),
      );
      const candidateAntIds = [];
      const seenCandidateIds = new Set();
      const pushCandidate = (cid) => {
        if (cid && !seenCandidateIds.has(cid)) {
          seenCandidateIds.add(cid);
          candidateAntIds.push(cid);
        }
      };

      if (scopedLinks.length > 0) {
        for (const l of scopedLinks) pushCandidate(l.antecedent_instance_id);
      } else {
        let incomingTouchedSourceElem = false;
        for (const l of links) {
          if (!l?.antecedent_instance_id || l?.source_field) continue;
          const m = await getAntMeta(l.antecedent_instance_id);
          if (m && m.elementum_id === row.source_elementum_id) {
            incomingTouchedSourceElem = true;
            pushCandidate(l.antecedent_instance_id);
          }
        }
        const shouldIncludeCommitted =
          existingInstanceId &&
          (!incomingTouchedSourceElem || options?.replaceDependencyRules === false);
        if (shouldIncludeCommitted) {
          const exMap = await loadExistingAnts();
          for (const exId of exMap.get(row.source_elem_name) || []) {
            pushCandidate(exId);
          }
        }
      }

      const candidateMetas = [];
      for (const antId of candidateAntIds) {
        const antMeta = await getAntMeta(antId);
        if (!antMeta || antMeta.elementum_id !== row.source_elementum_id) continue;
        if (filterAnt) {
          let matchesFilter = true;
          for (const [fk, fv] of Object.entries(filterAnt)) {
            if (String(antMeta.values[fk] ?? "") !== String(fv ?? "")) {
              matchesFilter = false;
              break;
            }
          }
          if (!matchesFilter) continue;
        }
        candidateMetas.push(antMeta);
      }

      const hasValuePredicate =
        logic?.value !== undefined ||
        logic?.right_operand !== undefined;
      // Standard SQL foreign-key semantics: if a match_properties FK check targets ONLY optional
      // (`required: false`) properties that are currently null/unset and no antecedent was linked,
      // skip the FK check unless explicitly marked require_present/allow_missing=false.
      if (
        matchProps &&
        !hasValuePredicate &&
        quantifier !== "REQUIRED_SET" &&
        logic?.require_present !== true &&
        logic?.allow_missing !== false &&
        candidateMetas.length === 0
      ) {
        const matchTargetKeys = Object.values(matchProps).map((k) => String(k || "").trim()).filter(Boolean);
        if (
          matchTargetKeys.length > 0 &&
          matchTargetKeys.every((tk) => !targetPropRequired[tk] && isEmptyConditionVal(fieldValues[tk]))
        ) {
          continue;
        }
      }
      const strictPresence =
        Boolean(matchProps) ||
        quantifier === "REQUIRED_SET" ||
        quantifier === "ANY" ||
        logic?.require_present === true ||
        logic?.allow_missing === false;

      const evaluateAntecedentCandidate = (antMeta) => {
        if (hasValuePredicate) {
          const actualVal = antMeta.values[row.source_prop_key];
          const op = String(logic.operator || "EQUALS").toUpperCase();
          const rhs = logic.value !== undefined ? logic.value : logic.right_operand;
          const isNullCheck =
            (op === "NOT_EQUALS" || op === "EQUALS") &&
            String(rhs ?? "").trim().toLowerCase() === "null";
          if (!isNullCheck && isEmptyConditionVal(actualVal)) {
            if (!strictPresence && logic.allow_missing !== false) {
              // Legacy permissive behavior when neither match_properties nor strict quantifier is active
            } else {
              return {
                ok: false,
                reason: `${row.source_elem_name}(${antMeta.id}).${row.source_prop_key} must satisfy ${op} '${rhs}' for ${targetKey} (got null/missing)`,
              };
            }
          } else {
            const passed =
              op === "NOT_IN"
                ? !String(rhs ?? "")
                    .split("|")
                    .map((v) => v.trim().toLowerCase())
                    .filter(Boolean)
                    .includes(String(actualVal ?? "").trim().toLowerCase())
                : evaluateSimplePredicate(actualVal, op, rhs);
            if (!passed) {
              return {
                ok: false,
                reason: `${row.source_elem_name}(${antMeta.id}).${row.source_prop_key} must satisfy ${op} '${rhs}' for ${targetKey} (got '${actualVal}')`,
              };
            }
          }
        }

        if (matchProps) {
          for (const [antKey, tgtKeyRaw] of Object.entries(matchProps)) {
            const tgtKey = String(tgtKeyRaw || "").trim();
            const antVal = antMeta.values[antKey];
            const tgtVal = fieldValues[tgtKey];
            if (isEmptyConditionVal(antVal) || isEmptyConditionVal(tgtVal)) {
              return {
                ok: false,
                reason: `${row.source_elem_name}(${antMeta.id}).${antKey} and target.${tgtKey} must both be non-empty (got antecedent='${antVal ?? "null"}', target='${tgtVal ?? "null"}')`,
              };
            }
            const eq = areTypedPropertyValuesEqual(
              antVal,
              antMeta.types[antKey],
              tgtVal,
              targetPropTypes[tgtKey],
            );
            if (!eq) {
              return {
                ok: false,
                reason: `${row.source_elem_name}(${antMeta.id}).${antKey} ('${antVal}') does not match target.${tgtKey} ('${tgtVal}')`,
              };
            }
          }
        }

        return { ok: true, reason: "" };
      };

      const recordAntError = (defaultMsg) => {
        const msg = logic.message ? `${logic.message} (${defaultMsg})` : defaultMsg;
        fieldErrors[targetKey] = msg;
        errors.push({
          field: targetKey,
          label: targetKey,
          message: msg,
          source: "praxis_validate_antecedent",
        });
      };

      if (quantifier === "REQUIRED_SET") {
        const requiredTokens = parseRequiredTokenSet(fieldValues[reqSetTargetProp]);
        if (!reqSetTargetProp || !reqSetAntProp || requiredTokens.length === 0) {
          recordAntError(
            `Required antecedent set '${reqSetTargetProp}' on ${targetKey} is empty or missing`,
          );
          continue;
        }
        const missingDetails = [];
        for (const reqTok of requiredTokens) {
          const matchingTokenAnts = candidateMetas.filter(
            (am) => String(am.values[reqSetAntProp] ?? "").trim() === reqTok,
          );
          if (matchingTokenAnts.length === 0) {
            missingDetails.push(`${reqTok} (no linked ${row.source_elem_name} with ${reqSetAntProp}='${reqTok}')`);
            continue;
          }
          const evalResults = matchingTokenAnts.map(evaluateAntecedentCandidate);
          if (!evalResults.some((r) => r.ok)) {
            missingDetails.push(`${reqTok} (${evalResults[0].reason})`);
          }
        }
        if (missingDetails.length > 0) {
          recordAntError(
            `Missing or invalid ${row.source_elem_name} for required ${reqSetAntProp} [${requiredTokens.join(", ")}]: ${missingDetails.join("; ")}`,
          );
        }
      } else if (quantifier === "ANY") {
        if (candidateMetas.length === 0) {
          recordAntError(
            `At least one linked ${row.source_elem_name} antecedent is required for ${targetKey}`,
          );
        } else {
          const evalResults = candidateMetas.map(evaluateAntecedentCandidate);
          if (!evalResults.some((r) => r.ok)) {
            recordAntError(evalResults[0].reason);
          }
        }
      } else {
        if (candidateMetas.length === 0 && strictPresence) {
          recordAntError(
            `Linked ${row.source_elem_name} antecedent is required for ${targetKey}`,
          );
        } else {
          for (const antMeta of candidateMetas) {
            const res = evaluateAntecedentCandidate(antMeta);
            if (!res.ok) {
              recordAntError(res.reason);
            }
          }
        }
      }
    } else if (ltype === "VALIDATE_CONDITIONAL_VALUE") {
      const targetKey = String(logic?.target || row.target_prop_key || "").trim();
      const whenClause =
        logic?.when && typeof logic.when === "object" && !Array.isArray(logic.when)
          ? logic.when
          : null;
      if (!targetKey || !whenClause || !matchesWhenGuard(whenClause, fieldValues)) {
        continue;
      }
      const whenKeys = Object.keys(whenClause);
      if (
        incomingPropKeys &&
        !incomingPropKeys.has(targetKey) &&
        !whenKeys.some((wk) => incomingPropKeys.has(wk))
      ) {
        continue;
      }
      const actualVal = fieldValues[targetKey];
      const actualMissing = isEmptyConditionVal(actualVal);
      if (actualMissing) {
        if (logic.allow_missing === true) continue;
        if (acceptedKeys && !acceptedKeys.has(targetKey.toLowerCase())) continue;
      }
      const op = String(logic.operator || "IN").toUpperCase();
      const rhs = logic.value !== undefined ? logic.value : logic.right_operand;
      let passed = false;
      if (!actualMissing) {
        if (op === "NOT_IN") {
          const disallowed = Array.isArray(rhs)
            ? rhs.map((v) => String(v).trim().toLowerCase())
            : String(rhs ?? "").split("|").map((v) => v.trim().toLowerCase()).filter(Boolean);
          passed = !disallowed.includes(String(actualVal).trim().toLowerCase());
        } else {
          passed = evaluateSimplePredicate(actualVal, op, rhs);
        }
      } else if (op === "IS_NULL") {
        passed = true;
      }
      if (!passed) {
        const msg =
          logic.message ||
          `Field '${targetKey}' must satisfy ${op} '${rhs}' under current condition (got ${actualMissing ? "missing" : `'${actualVal}'`})`;
        fieldErrors[targetKey] = msg;
        errors.push({
          field: targetKey,
          label: targetKey,
          message: msg,
          source: "praxis_validate_conditional_value",
        });
      }
    } else if (ltype === "VALIDATE_COMPOSITE_LINK") {
      const matchSpec = logic?.match;
      if (!matchSpec || typeof matchSpec !== "object") continue;
      const matchEntries = Object.entries(matchSpec);
      if (matchEntries.length < 2) continue;
      const targetFields = matchEntries.map(([, fk]) => String(fk));
      if (incomingPropKeys && !targetFields.some((fk) => incomingPropKeys.has(fk))) {
        continue;
      }

      const resolvedAntIds = [];
      let allResolved = true;
      for (const [antElemName, fkField] of matchEntries) {
        let matchedId = null;
        const byField = links.find(
          (l) =>
            l?.antecedent_instance_id &&
            l?.source_field &&
            String(l.source_field).toLowerCase() === String(fkField).toLowerCase(),
        );
        if (byField) {
          const m = await getAntMeta(byField.antecedent_instance_id);
          if (m && m.elementum_name === antElemName) {
            matchedId = byField.antecedent_instance_id;
          }
        }
        // Only fall back to unlabeled links (never steal a link tagged with a DIFFERENT source_field like caller_id!)
        if (!matchedId) {
          for (const l of links) {
            if (!l?.antecedent_instance_id || l?.source_field) continue;
            const m = await getAntMeta(l.antecedent_instance_id);
            if (m && m.elementum_name === antElemName) {
              matchedId = l.antecedent_instance_id;
              break;
            }
          }
        }
        if (!matchedId && existingInstanceId && !isEmptyConditionVal(fieldValues[fkField])) {
          const exMap = await loadExistingAnts();
          const exIds = exMap.get(antElemName) || [];
          if (exIds.length === 1) {
            matchedId = exIds[0];
          }
        }
        if (!matchedId) {
          allResolved = false;
          break;
        }
        resolvedAntIds.push(matchedId);
      }
      if (!allResolved) continue;

      if (logic.allow_missing !== false) {
        const observedRes = await client.query(
          `
            SELECT 1
            FROM elementum_instance ci
            JOIN instance_dependency idp ON idp.dependent_instance_id = ci.id
            WHERE ci.elementum_id = $1
              AND idp.antecedent_instance_id = ANY($2::uuid[])
            LIMIT 1
          `,
          [row.source_elementum_id, resolvedAntIds],
        );
        if (observedRes.rows.length === 0) continue;
      }

      const proofRes = await client.query(
        `
          SELECT ci.id
          FROM elementum_instance ci
          JOIN instance_dependency idp ON idp.dependent_instance_id = ci.id
          WHERE ci.elementum_id = $1
            AND idp.antecedent_instance_id = ANY($2::uuid[])
          GROUP BY ci.id
          HAVING COUNT(DISTINCT idp.antecedent_instance_id) = $3
          LIMIT 1
        `,
        [row.source_elementum_id, resolvedAntIds, resolvedAntIds.length],
      );
      if (proofRes.rows.length === 0) {
        const msg =
          logic.message ||
          `No valid ${row.source_elem_name} composite links (${targetFields.join(", ")}) in M-System graph.`;
        const errField = row.target_prop_key || targetFields[0];
        fieldErrors[errField] = msg;
        errors.push({
          field: errField,
          label: errField,
          message: msg,
          source: "praxis_validate_composite_link",
        });
      }
    } else if (ltype === "VALIDATE_ELAPSED") {
      const targetKey = row.target_prop_key;
      const sourceKey = row.source_prop_key;
      if (incomingPropKeys && !incomingPropKeys.has(targetKey)) continue;
      const onVal = logic?.on_value;
      if (
        onVal !== undefined &&
        String(fieldValues[targetKey] ?? "").trim().toLowerCase() !==
          String(onVal).trim().toLowerCase()
      ) {
        continue;
      }
      const tsVal = fieldValues[sourceKey];
      const minHours = Number(logic?.min_hours ?? 0);
      if (isEmptyConditionVal(tsVal) || !Number.isFinite(minHours) || minHours <= 0) {
        continue;
      }
      const parsedMs = new Date(tsVal).getTime();
      if (Number.isNaN(parsedMs)) continue;
      const elapsedHours = (Date.now() - parsedMs) / 3600000;
      if (elapsedHours < minHours) {
        const msg =
          logic.message ||
          `${sourceKey} must be at least ${minHours} hours old before setting ${targetKey}='${fieldValues[targetKey]}' (elapsed: ${elapsedHours.toFixed(1)}h).`;
        fieldErrors[targetKey] = msg;
        errors.push({
          field: targetKey,
          label: targetKey,
          message: msg,
          source: "praxis_validate_elapsed",
        });
      }
    } else if (ltype === "VALIDATE_DEPENDENTS") {
      const targetKey = row.target_prop_key;
      const whenClause =
        logic?.when && typeof logic.when === "object" && !Array.isArray(logic.when)
          ? logic.when
          : null;
      if (whenClause && !matchesWhenGuard(whenClause, fieldValues)) {
        continue;
      }
      const whenKeys = whenClause ? Object.keys(whenClause) : [];
      if (
        incomingPropKeys &&
        !incomingPropKeys.has(targetKey) &&
        !whenKeys.some((wk) => incomingPropKeys.has(wk))
      ) {
        continue;
      }
      const minCount = Number(logic?.min_count ?? 0);
      if (!existingInstanceId) {
        if (Number.isFinite(minCount) && minCount > 0) {
          const msg =
            logic.message ||
            `${targetKey} requires at least ${minCount} ${row.source_elem_name} dependent instance(s), found 0.`;
          fieldErrors[targetKey] = msg;
          errors.push({
            field: targetKey,
            label: targetKey,
            message: msg,
            source: "praxis_validate_dependents",
          });
        }
        continue;
      }

      const allChildIds = new Set();
      const directDepRes = await client.query(
        `
          SELECT ci.id
          FROM instance_dependency idp
          JOIN elementum_instance ci ON ci.id = idp.dependent_instance_id
          WHERE idp.antecedent_instance_id = $1
            AND ci.elementum_id = $2
        `,
        [existingInstanceId, row.source_elementum_id],
      );
      for (const dr of directDepRes.rows) {
        allChildIds.add(dr.id);
      }

      // Check 2-hop schema paths (ParentElem <- MidElem <- ChildElem in `dependency` table)
      const twoHopSchemaRes = await client.query(
        `
          SELECT DISTINCT d_mid.dependent_id AS mid_elementum_id, em.name AS mid_elem_name
          FROM dependency d_mid
          JOIN dependency d_leaf ON d_leaf.antecedent_id = d_mid.dependent_id
          JOIN elementum em ON em.id = d_mid.dependent_id
          WHERE d_mid.antecedent_id = $1
            AND d_leaf.dependent_id = $2
            AND d_mid.dependent_id <> $1
            AND d_mid.dependent_id <> $2
        `,
        [elementumId, row.source_elementum_id],
      );

      const uncoveredIntermediates = [];
      for (const midSchema of twoHopSchemaRes.rows) {
        const midInstRes = await client.query(
          `
            SELECT mi.id
            FROM instance_dependency idp
            JOIN elementum_instance mi ON mi.id = idp.dependent_instance_id
            WHERE idp.antecedent_instance_id = $1
              AND mi.elementum_id = $2
          `,
          [existingInstanceId, midSchema.mid_elementum_id],
        );
        for (const mr of midInstRes.rows) {
          const leafRes = await client.query(
            `
              SELECT ci.id
              FROM instance_dependency idp
              JOIN elementum_instance ci ON ci.id = idp.dependent_instance_id
              WHERE idp.antecedent_instance_id = $1
                AND ci.elementum_id = $2
            `,
            [mr.id, row.source_elementum_id],
          );
          if (leafRes.rows.length === 0 && logic.require_all_intermediates !== false) {
            const midMeta = await getAntMeta(mr.id);
            const summaryPairs = Object.entries(midMeta?.values || {})
              .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
              .slice(0, 3)
              .map(([k, v]) => `${k}=${JSON.stringify(String(v).slice(0, 60))}`);
            uncoveredIntermediates.push(
              summaryPairs.length > 0
                ? `${midSchema.mid_elem_name}:${mr.id} (${summaryPairs.join(", ")})`
                : `${midSchema.mid_elem_name}:${mr.id}`,
            );
          }
          for (const lr of leafRes.rows) {
            allChildIds.add(lr.id);
          }
        }
      }

      if (Number.isFinite(minCount) && minCount > 0 && allChildIds.size < minCount) {
        const msg =
          logic.message ||
          `${targetKey} requires at least ${minCount} ${row.source_elem_name} dependent instance(s), found ${allChildIds.size}.`;
        fieldErrors[targetKey] = msg;
        errors.push({
          field: targetKey,
          label: targetKey,
          message: msg,
          source: "praxis_validate_dependents",
        });
      }

      const op = String(logic.operator || "EQUALS").toUpperCase();
      const rhsRaw = logic.value !== undefined ? logic.value : logic.right_operand;
      const rhsNorm = Array.isArray(rhsRaw) ? rhsRaw.join("|") : rhsRaw;
      const isNullCheck =
        (op === "NOT_EQUALS" || op === "EQUALS") &&
        String(rhsNorm ?? "").trim().toLowerCase() === "null";

      const failingChildren = [];
      for (const childId of allChildIds) {
        const childMeta = await getAntMeta(childId);
        if (!childMeta || childMeta.elementum_id !== row.source_elementum_id) continue;
        const actualVal = childMeta.values[row.source_prop_key];
        if (!isNullCheck && isEmptyConditionVal(actualVal)) {
          if (logic.allow_missing === true) continue;
          failingChildren.push(`${row.source_elem_name}:${childId} (${row.source_prop_key}=null)`);
          continue;
        }
        const passed =
          op === "NOT_IN"
            ? !String(rhsNorm ?? "")
                .split(/[|,]/)
                .map((v) => v.trim().toLowerCase())
                .filter(Boolean)
                .includes(String(actualVal ?? "").trim().toLowerCase())
            : evaluateSimplePredicate(actualVal, op, rhsNorm);
        if (!passed) {
          failingChildren.push(
            `${row.source_elem_name}:${childId} (${row.source_prop_key}=${JSON.stringify(actualVal)})`,
          );
        }
      }

      if (uncoveredIntermediates.length > 0 || failingChildren.length > 0) {
        const parts = [];
        if (uncoveredIntermediates.length > 0) {
          parts.push(
            `uncovered intermediate instance(s) missing ${row.source_elem_name} dependent: ${uncoveredIntermediates.slice(0, 10).join("; ")}${uncoveredIntermediates.length > 10 ? ` (+${uncoveredIntermediates.length - 10} more)` : ""}`,
          );
        }
        if (failingChildren.length > 0) {
          parts.push(
            `unsatisfied ${row.source_elem_name}.${row.source_prop_key} (expected ${op} ${JSON.stringify(rhsRaw)}): ${failingChildren.slice(0, 10).join("; ")}${failingChildren.length > 10 ? ` (+${failingChildren.length - 10} more)` : ""}`,
          );
        }
        const msg =
          logic.message ||
          `Cannot set ${targetKey}=${JSON.stringify(fieldValues[targetKey])}: ${parts.join(" | ")}`;
        fieldErrors[targetKey] = msg;
        errors.push({
          field: targetKey,
          label: targetKey,
          message: msg,
          source: "praxis_validate_dependents",
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new InstanceValidationError({
      isValid: false,
      fieldErrors,
      errors,
    });
  }
};

/**
 * Native M-System Dependency Integrity Enforcer (ℛ):
 * 1. Verifies every supplied dependency_link points to an existing antecedent instance matching its dependency rule.
 * 2. When requireDependencies=true (or requiredAntecedents is provided), enforces that every non-pending RESTRICT
 *    STRUCTURAL/COMPOSITE antecedent declared in the schema's `dependency` table is satisfied by a live instance.
 *    This makes reified COMPOSITE membership invariants (e.g. IncidentAssignment -> GroupMember) pure 1-hop
 *    M-System dependency checks with zero SQL joins or FK-role hacks.
 */
const validateRequiredDependencies = async (
  client,
  elementumId,
  dependencyLinks = [],
  options = {},
) => {
  const links = Array.isArray(dependencyLinks) ? dependencyLinks : [];
  const requireDependencies = Boolean(options?.requireDependencies);
  const explicitRequired = Array.isArray(options?.requiredAntecedents)
    ? new Set(options.requiredAntecedents.map((n) => String(n).trim()).filter(Boolean))
    : null;
  const pendingSet = new Set(
    Array.isArray(options?.pendingAntecedents)
      ? options.pendingAntecedents.map((n) => String(n).trim()).filter(Boolean)
      : [],
  );

  const elemRes = await client.query(
    `SELECT name, type FROM elementum WHERE id = $1`,
    [elementumId],
  );
  const elemName = elemRes.rows[0]?.name || "Elementum";

  const depRulesRes = await client.query(
    `
      SELECT
        d.id AS rule_id,
        d.antecedent_id,
        d.propagation,
        ae.name AS antecedent_name,
        ae.type AS antecedent_type
      FROM dependency d
      JOIN elementum ae ON ae.id = d.antecedent_id
      WHERE d.dependent_id = $1
    `,
    [elementumId],
  );
  const ruleById = new Map(depRulesRes.rows.map((r) => [r.rule_id, r]));

  const fieldErrors = {};
  const errors = [];
  const satisfiedAntecedentIds = new Set();
  const satisfiedAntecedentNames = new Set();

  for (const link of links) {
    if (!link?.antecedent_instance_id) continue;
    const antRes = await client.query(
      `SELECT i.id, i.elementum_id, e.name AS elementum_name
       FROM elementum_instance i
       JOIN elementum e ON e.id = i.elementum_id
       WHERE i.id = $1`,
      [link.antecedent_instance_id],
    );
    if (antRes.rows.length === 0) {
      const msg = `Antecedent instance '${link.antecedent_instance_id}' does not exist in M-System graph.`;
      fieldErrors._dependency = msg;
      errors.push({ field: "_dependency", label: "Dependency", message: msg, source: "dependency" });
      continue;
    }
    const ant = antRes.rows[0];
    if (link.dependency_rule_id && ruleById.has(link.dependency_rule_id)) {
      const rule = ruleById.get(link.dependency_rule_id);
      if (rule.antecedent_id !== ant.elementum_id) {
        const msg = `Dependency mismatch on ${elemName}: expected antecedent ${rule.antecedent_name}, got ${ant.elementum_name}.`;
        fieldErrors[rule.antecedent_name] = msg;
        errors.push({ field: rule.antecedent_name, label: rule.antecedent_name, message: msg, source: "dependency" });
        continue;
      }
    }
    satisfiedAntecedentIds.add(ant.elementum_id);
    satisfiedAntecedentNames.add(ant.elementum_name);
  }

  if (requireDependencies || explicitRequired) {
    for (const rule of depRulesRes.rows) {
      if (pendingSet.has(rule.antecedent_name)) continue;
      const isRequired = explicitRequired
        ? explicitRequired.has(rule.antecedent_name)
        : String(rule.propagation || "").toUpperCase() === "RESTRICT" &&
          ["STRUCTURAL", "COMPOSITE"].includes(String(rule.antecedent_type || "").toUpperCase());
      if (!isRequired) continue;
      if (
        !satisfiedAntecedentIds.has(rule.antecedent_id) &&
        !satisfiedAntecedentNames.has(rule.antecedent_name)
      ) {
        const msg =
          options?.dependencyErrorMessage ||
          `Cannot instantiate ${elemName}: missing required ${rule.antecedent_name} dependency in M-System graph.`;
        fieldErrors[rule.antecedent_name] = msg;
        errors.push({
          field: rule.antecedent_name,
          label: rule.antecedent_name,
          message: msg,
          source: "dependency_required",
        });
      }
    }
  }

  if (errors.length > 0) {
    throw new InstanceValidationError({
      isValid: false,
      fieldErrors,
      errors,
    });
  }
};

/**
 * Helper function to find display name within a properties array
 * @param {Array} properties - Array of property objects { property_key, value }
 * @returns {string | null} The found display name or null
 */
const findDisplayNameInProps = (properties) => {
  if (!properties || !Array.isArray(properties)) {
    return null;
  }
  const preferredKeys = [
    "name",
    "dba_name",
    "legal_name",
    "title",
    "label",
    "key",
    "first_name",
    "identifier",
  ];

  for (const key of preferredKeys) {
    const prop = properties.find((p) => p.property_key === key);
    if (prop && prop.value) {
      if (key === "first_name") {
        const lastNameProp = properties.find(
          (p) => p.property_key === "last_name",
        );
        return lastNameProp?.value
          ? `${prop.value} ${lastNameProp.value}`
          : String(prop.value);
      } else {
        return String(prop.value);
      }
    }
  }
  return null;
};

/**
 * 获取所有实例
 * @param {Object} params - 查询参数（elementum_id, status, parent_instance_id）
 * @returns {Promise<Array>} 实例数组
 */
export const getInstances = async (params = {}) => {
  let client; // Use a single client for potential multi-query transaction
  try {
    client = await db.getClient(); // Get client from pool
    // 构建查询条件
    const conditions = [];
    const queryParams = [];

    if (params.elementum_id) {
      conditions.push(`i.elementum_id = $${queryParams.length + 1}`);
      queryParams.push(params.elementum_id);
    }

    if (params.status) {
      conditions.push(`i.status = $${queryParams.length + 1}`);
      queryParams.push(params.status);
    }

    if (params.parent_instance_id) {
      conditions.push(`i.parent_instance_id = $${queryParams.length + 1}`);
      queryParams.push(params.parent_instance_id);
    }

    // 构建WHERE子句
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // 执行查询
    const query = `
      SELECT 
        i.*,
        e.name as elementum_name,
        e.type as elementum_type
      FROM 
        elementum_instance i
      JOIN 
        elementum e ON i.elementum_id = e.id
      ${whereClause}
      ORDER BY 
        i.created_at DESC
    `;

    const result = await client.query(query, queryParams);

    // 获取每个实例的属性值
    const instances = [];

    for (const row of result.rows) {
      const instanceData = {
        ...row,
        properties: [],
        computed_display_name: null,
      };

      // Fetch direct properties
      const propertiesQuery = `
        SELECT pi.*, p.key as property_key, p.value_type
        FROM property_instance pi
        JOIN property p ON pi.property_id = p.id
        WHERE pi.instance_id = $1
      `;
      const propertiesResult = await client.query(propertiesQuery, [row.id]);

      instanceData.properties = propertiesResult.rows.map((prop) => ({
        id: prop.id,
        property_id: prop.property_id,
        property_key: prop.property_key,
        value_type: prop.value_type,
        value: getPropertyValue(prop),
      }));

      // Attempt 1: Find display name in direct properties
      instanceData.computed_display_name = findDisplayNameInProps(
        instanceData.properties,
      );

      // Attempt 2: If no direct name, look for antecedent and its name
      if (!instanceData.computed_display_name) {
        const antecedentQuery = `
          SELECT antecedent_instance_id 
          FROM instance_dependency 
          WHERE dependent_instance_id = $1 
          ORDER BY created_at DESC 
          LIMIT 1
        `;
        const antecedentResult = await client.query(antecedentQuery, [row.id]);
        if (antecedentResult.rows.length > 0) {
          const antecedentId = antecedentResult.rows[0].antecedent_instance_id;
          const antecedentPropsQuery = `
            SELECT pi.*, p.key as property_key, p.value_type
            FROM property_instance pi
            JOIN property p ON pi.property_id = p.id
            WHERE pi.instance_id = $1
          `;
          const antecedentPropsResult = await client.query(
            antecedentPropsQuery,
            [antecedentId],
          );
          const antecedentProperties = antecedentPropsResult.rows.map(
            (prop) => ({
              property_key: prop.property_key,
              value: getPropertyValue(prop),
            }),
          );
          instanceData.computed_display_name =
            findDisplayNameInProps(antecedentProperties);
        }
      }

      // Attempt 3: Fallback to elementum_name if still no computed_display_name
      if (!instanceData.computed_display_name && instanceData.elementum_name) {
        instanceData.computed_display_name = instanceData.elementum_name;
      }

      instances.push(transformInstanceResponse(instanceData));
    }

    return instances;
  } catch (error) {
    console.error("Error fetching instances:", error);
    throw error;
  } finally {
    if (client) {
      client.release(); // Release client back to pool
    }
  }
};

/**
 * 获取单个实例
 * @param {string} id - 实例ID
 * @returns {Promise<Object>} 实例对象
 */
export const getInstanceById = async (id) => {
  try {
    console.log(`DEBUG: Getting instance by ID: ${id}`);

    // 获取实例基本信息
    const query = `
      SELECT 
        i.*,
        e.name as elementum_name,
        e.type as elementum_type
      FROM 
        elementum_instance i
      JOIN 
        elementum e ON i.elementum_id = e.id
      WHERE 
        i.id = $1
    `;

    const result = await db.query(query, [id]);

    if (result.rows.length === 0) {
      throw new Error(`Instance with id ${id} not found`);
    }

    const instanceData = { ...result.rows[0], properties: [] };
    console.log(`DEBUG: Retrieved base instance data for ${id}:`, instanceData);

    // 获取实例的属性值
    const propertiesQuery = `
      SELECT 
        pi.*,
        p.key as property_key,
        p.value_type
      FROM 
        property_instance pi
      JOIN 
        property p ON pi.property_id = p.id
      WHERE 
        pi.instance_id = $1
    `;

    const propertiesResult = await db.query(propertiesQuery, [id]);
    console.log(
      `DEBUG: Retrieved ${propertiesResult.rows.length} property values for instance ${id}`,
    );

    // 处理属性值，根据类型转换
    instanceData.properties = propertiesResult.rows.map((prop) => {
      const value = getPropertyValue(prop);
      // Add detailed log for each property object being created
      const propertyDetail = {
        id: prop.id,
        property_id: prop.property_id,
        property_key: prop.property_key, // Make sure key exists here
        value_type: prop.value_type,
        value: value,
      };
      console.log(
        `DEBUG: Instance ${id} Property Detail:`,
        JSON.stringify(propertyDetail),
      );
      return propertyDetail;
    });

    // Calculate computed_display_name for the single instance
    instanceData.computed_display_name = findDisplayNameInProps(
      instanceData.properties,
    );
    // Antecedent lookup for name is less relevant for a direct fetch by ID, but can be added if desired.
    // For now, prioritize direct properties or elementum_name.
    if (!instanceData.computed_display_name && instanceData.elementum_name) {
      instanceData.computed_display_name = instanceData.elementum_name;
    }

    const transformedInstance = transformInstanceResponse(instanceData);
    console.log(`DEBUG: Transformed instance data:`, transformedInstance);

    // Final check before returning
    console.log(
      `DEBUG: getInstanceById FINALLY RETURNING for ID ${id}:`,
      JSON.stringify(transformedInstance, null, 2),
    );

    return transformedInstance;
  } catch (error) {
    console.error(`Error fetching instance with id ${id}:`, error);
    throw error;
  }
};

/**
 * 获取elementum的所有实例
 * @param {string} elementumId - elementum ID
 * @returns {Promise<Array>} 实例数组
 */
export const getInstancesByElementum = async (elementumId) => {
  try {
    return getInstances({ elementum_id: elementumId });
  } catch (error) {
    console.error(
      `Error fetching instances for elementum ${elementumId}:`,
      error,
    );
    throw error;
  }
};

/**
 * 创建新实例
 * @param {Object} instanceData - 实例数据
 * @returns {Promise<Object>} 创建的实例
 */
export const createInstanceData = async (instanceData, options = {}) => {
  const externalClient = options?.txClient || null;
  const client = externalClient || (await db.getClient());
  let inTransaction = false;

  try {
    console.log("DEBUG: Creating instance with data:", instanceData);

    // Check if properties array is present and valid
    if (!instanceData.properties || !Array.isArray(instanceData.properties)) {
      console.error(
        "DEBUG: Invalid properties array in instance data:",
        instanceData.properties,
      );
      instanceData.properties = [];
    }

    const dryRun = Boolean(options?.dryRun || instanceData?.dryRun);
    const skipValidation = Boolean(
      options?.skipValidation || instanceData?.skipValidation,
    );
    const skipMissingRequired = Boolean(
      options?.skipMissingRequired || instanceData?.skipMissingRequired,
    );
    const acceptedInputKeys =
      options?.acceptedInputKeys ||
      instanceData?.acceptedInputKeys ||
      options?.enforcedRequiredKeys ||
      instanceData?.enforcedRequiredKeys ||
      null;
    const toolAcceptedKeys =
      options?.toolAcceptedKeys ||
      instanceData?.toolAcceptedKeys ||
      acceptedInputKeys;

    const mutationPraxesCreateRes = skipValidation
      ? { rows: [] }
      : await client.query(
          `
            SELECT tp.id AS property_id, tp.key AS property_key, ppm.transformation_logic
            FROM praxis_property_mapping ppm
            JOIN praxis px ON px.id = ppm.praxis_id
            JOIN property tp ON tp.id = ppm.target_property_id
            WHERE px.source_elementum_id = $1
              AND px.target_elementum_id = $1
              AND ppm.transformation_logic->>'type' = 'VALIDATE_MUTATION'
          `,
          [instanceData.elementum_id],
        );

    if (mutationPraxesCreateRes.rows.length > 0) {
      const providedNonEmptyPropIds = new Set(
        instanceData.properties
          .filter((p) => p && p.property_id && !isEmptyConditionVal(p.value))
          .map((p) => p.property_id),
      );
      for (const row of mutationPraxesCreateRes.rows) {
        const logic =
          typeof row.transformation_logic === "string"
            ? JSON.parse(row.transformation_logic)
            : row.transformation_logic;
        if (
          logic &&
          logic.default_if_missing !== undefined &&
          !providedNonEmptyPropIds.has(row.property_id)
        ) {
          const existingIdx = instanceData.properties.findIndex(
            (p) => p && p.property_id === row.property_id,
          );
          if (existingIdx >= 0) {
            instanceData.properties[existingIdx] = {
              ...instanceData.properties[existingIdx],
              value: String(logic.default_if_missing),
            };
          } else {
            instanceData.properties.push({
              property_id: row.property_id,
              value: String(logic.default_if_missing),
            });
          }
          providedNonEmptyPropIds.add(row.property_id);
        }
      }
    }

    const createValidationCtx = skipValidation
      ? { fieldValues: {}, properties: [], validations: [] }
      : await validateIncomingProperties(
          client,
          instanceData.elementum_id,
          instanceData.properties,
          {},
          {},
          { skipMissingRequired, acceptedInputKeys },
        );

    const skipPolicyChecks = Boolean(
      skipValidation || options?.skipPolicyChecks || instanceData?.skipPolicyChecks,
    );
    if (!skipPolicyChecks && mutationPraxesCreateRes.rows.length > 0) {
      const mutErrors = [];
      const mutFieldErrors = {};
      for (const row of mutationPraxesCreateRes.rows) {
        const logic =
          typeof row.transformation_logic === "string"
            ? JSON.parse(row.transformation_logic)
            : row.transformation_logic;
        if (!logic) continue;
        const val = createValidationCtx.fieldValues[row.property_key];
        const tokens = parseRequiredTokenSet(val);
        if (String(logic.monotone || "").toUpperCase() === "SUPERSET") {
          if (tokens.length === 0) {
            const msg =
              logic.message ||
              `Monotone SUPERSET property '${row.property_key}' cannot be empty`;
            mutFieldErrors[row.property_key] = msg;
            mutErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_validate_mutation",
            });
            continue;
          }
          if (Array.isArray(logic.min_set) && logic.min_set.length > 0) {
            const tokSet = new Set(tokens);
            const missingMin = logic.min_set
              .map((t) => String(t).trim())
              .filter((t) => t && !tokSet.has(t));
            if (missingMin.length > 0) {
              const msg =
                logic.message ||
                `Property '${row.property_key}' is missing required tokens: ${missingMin.join(", ")}`;
              mutFieldErrors[row.property_key] = msg;
              mutErrors.push({
                field: row.property_key,
                label: row.property_key,
                message: msg,
                source: "praxis_validate_mutation",
              });
              continue;
            }
          }
        }
        if (Array.isArray(logic.allowed_tokens) && tokens.length > 0) {
          const allowedSet = new Set(logic.allowed_tokens.map((t) => String(t).trim()));
          const invalidToks = tokens.filter((t) => !allowedSet.has(t));
          if (invalidToks.length > 0) {
            const msg =
              logic.message ||
              `Invalid token(s) [${invalidToks.join(", ")}] in '${row.property_key}'; allowed: ${[...allowedSet].join(", ")}`;
            mutFieldErrors[row.property_key] = msg;
            mutErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_validate_mutation",
            });
          }
        }
      }
      if (mutErrors.length > 0) {
        throw new InstanceValidationError({
          isValid: false,
          fieldErrors: mutFieldErrors,
          errors: mutErrors,
        });
      }
    }
    const createDepLinks =
      instanceData.dependency_links || options?.dependency_links || [];
    if (!skipPolicyChecks) {
      await validateConditionPredicates(
        client,
        instanceData.elementum_id,
        createValidationCtx,
        createValidationCtx.fieldValues,
        createDepLinks,
        { acceptedInputKeys: toolAcceptedKeys },
      );
    }

    const incomingCreateKeys = new Set(Object.keys(createValidationCtx.fieldValues || {}));
    if (!skipPolicyChecks) {
      await validateDerivedMatrices(
        client,
        instanceData.elementum_id,
        createValidationCtx.fieldValues,
        incomingCreateKeys,
        { acceptedInputKeys: toolAcceptedKeys },
      );
      await validateGraphPraxes(
        client,
        instanceData.elementum_id,
        createValidationCtx.fieldValues,
        incomingCreateKeys,
        createDepLinks,
        null,
        { acceptedInputKeys: toolAcceptedKeys },
      );
      await validateRequiredDependencies(
        client,
        instanceData.elementum_id,
        createDepLinks,
        {
          requireDependencies: Boolean(
            options?.requireDependencies || instanceData?.requireDependencies,
          ),
          requiredAntecedents:
            options?.requiredAntecedents || instanceData?.requiredAntecedents,
          pendingAntecedents:
            options?.pendingAntecedents || instanceData?.pendingAntecedents,
          dependencyErrorMessage:
            options?.dependencyErrorMessage || instanceData?.dependencyErrorMessage,
        },
      );
    }

    const createTriggeredRules = await evaluateTriggerPredicates(
      client,
      instanceData.elementum_id,
      createValidationCtx.fieldValues,
      incomingCreateKeys,
    );

    if (dryRun) {
      await enforceDbUniqueValidations(
        client,
        instanceData.elementum_id,
        instanceData.properties,
        null,
      );
      return {
        dryRun: true,
        valid: true,
        ...(createTriggeredRules.length > 0 ? { triggered_rules: createTriggeredRules } : {}),
      };
    }

    // 开始事务
    if (!externalClient) {
      await client.query("BEGIN");
      inTransaction = true;
    }

    // Transactionally enforce DB-level @UNIQUE constraints (even if skipValidation=true)
    await enforceDbUniqueValidations(
      client,
      instanceData.elementum_id,
      instanceData.properties,
      null,
    );

    // 插入实例基本信息
    const insertQuery = `
      INSERT INTO elementum_instance (
        elementum_id, 
        status, 
        parent_instance_id
      ) VALUES (
        $1, $2, $3
      ) RETURNING *
    `;

    const params = [
      instanceData.elementum_id,
      instanceData.status || "DRAFT",
      instanceData.parent_instance_id || null,
    ];

    const result = await client.query(insertQuery, params);
    const instance = result.rows[0];

    console.log("DEBUG: Created instance:", instance);

    // 获取elementum信息
    const elementumQuery = `
      SELECT name, type FROM elementum WHERE id = $1
    `;

    const elementumResult = await client.query(elementumQuery, [
      instanceData.elementum_id,
    ]);

    instance.elementum_name = elementumResult.rows[0]?.name;
    instance.elementum_type = elementumResult.rows[0]?.type;

    // 如果有属性值，则插入
    if (instanceData.properties && instanceData.properties.length > 0) {
      console.log("DEBUG: Processing properties:", instanceData.properties);

      for (const prop of instanceData.properties) {
        if (!prop || !prop.property_id) {
          const err = new Error(
            `Missing property_id in createInstanceData property payload: ${JSON.stringify(prop)}`,
          );
          err.statusCode = 400;
          throw err;
        }

        // 获取属性类型 (atomic: unknown or cross-elementum property_id MUST abort transaction)
        const propertyQuery = `
          SELECT key, value_type, sub_type, required, elementum_id
          FROM property
          WHERE id = $1
        `;

        const propertyResult = await client.query(propertyQuery, [
          prop.property_id,
        ]);

        if (propertyResult.rows.length === 0) {
          const err = new Error(
            `Property with id ${prop.property_id} not found (transaction rolled back)`,
          );
          err.statusCode = 400;
          throw err;
        }

        const property = propertyResult.rows[0];
        if (
          instanceData.elementum_id &&
          String(property.elementum_id) !== String(instanceData.elementum_id)
        ) {
          const err = new Error(
            `Property ${prop.property_id} (${property.key}) does not belong to elementum ${instanceData.elementum_id}`,
          );
          err.statusCode = 400;
          throw err;
        }

        const valueField = getPropertyFieldName(property.value_type);
        let processedValue = prop.value;
        if (
          property.value_type === "ARRAY" &&
          typeof prop.value === "string"
        ) {
          try {
            processedValue = JSON.parse(prop.value);
          } catch (e) {
            console.error(`DEBUG: Error parsing array value: ${e.message}`);
            processedValue = [prop.value];
          }
        }

        if (valueField === "value_date") {
          const dateCols = buildDateStorageColumns(processedValue, property.sub_type);
          await client.query(
            `
              INSERT INTO property_instance (
                instance_id,
                property_id,
                value_date,
                value_string,
                value_json
              ) VALUES (
                $1, $2, $3, $4, $5
              )
            `,
            [
              instance.id,
              prop.property_id,
              dateCols.valueDate,
              dateCols.valueString,
              dateCols.valueJson ? JSON.stringify(dateCols.valueJson) : null,
            ],
          );
        } else {
          const dbParamValue = coerceDbPropertyValue(
            property.value_type,
            valueField,
            processedValue,
            property.sub_type,
          );
          const insertPropertyQuery = `
            INSERT INTO property_instance (
              instance_id,
              property_id,
              ${valueField}
            ) VALUES (
              $1, $2, $3
            )
          `;
          await client.query(insertPropertyQuery, [
            instance.id,
            prop.property_id,
            dbParamValue,
          ]);
        }

        console.log(`DEBUG: Inserted property value for ${property.key}`);
      }
    } else {
      console.log("DEBUG: No properties to process");
    }

    // Insert dependency links if provided (atomic: ANY invalid or failing link MUST roll back transaction)
    if (
      instanceData.dependency_links &&
      Array.isArray(instanceData.dependency_links) &&
      instanceData.dependency_links.length > 0
    ) {
      console.log(
        `DEBUG: Processing ${instanceData.dependency_links.length} dependency links`,
      );
      const insertLinkQuery = `
        INSERT INTO instance_dependency (
          antecedent_instance_id, 
          dependent_instance_id, 
          dependency_rule_id
        ) VALUES ($1, $2, $3)
      `;
      const seenCreateDepLinks = new Set();
      for (const link of instanceData.dependency_links) {
        if (!link || !link.antecedent_instance_id || !link.dependency_rule_id) {
          const err = new Error(
            `Invalid dependency link object in createInstanceData: ${JSON.stringify(link)}`,
          );
          err.statusCode = 400;
          throw err;
        }
        const depSig = `${link.antecedent_instance_id}:${link.dependency_rule_id}`;
        if (seenCreateDepLinks.has(depSig)) continue;
        seenCreateDepLinks.add(depSig);
        await client.query(insertLinkQuery, [
          link.antecedent_instance_id,
          instance.id, // The newly created instance is the dependent
          link.dependency_rule_id,
        ]);
        console.log(
          `DEBUG: Inserted instance dependency link: Antecedent=${link.antecedent_instance_id}, Dependent=${instance.id}, Rule=${link.dependency_rule_id}`,
        );
      }
    } else {
      console.log("DEBUG: No dependency links provided to process.");
    }

    if (externalClient) {
      return {
        id: instance.id,
        elementum_id: instance.elementum_id,
        elementum_name: instance.elementum_name,
        elementum_type: instance.elementum_type,
        status: instance.status,
      };
    }

    // 提交事务
    await client.query("COMMIT");
    inTransaction = false;

    // 获取完整的实例（带属性值）
    const completeInstance = await getInstanceById(instance.id);
    console.log("DEBUG: Returning complete instance:", completeInstance);

    return completeInstance;
  } catch (error) {
    // 回滚事务
    if (inTransaction && !externalClient) {
      await client.query("ROLLBACK");
    }
    console.error("Error creating instance:", error);
    throw error;
  } finally {
    // 释放客户端
    if (!externalClient) {
      client.release();
    }
  }
};

/**
 * 更新实例
 * @param {string} id - 实例ID
 * @param {Object} instanceData - 更新的实例数据
 * @returns {Promise<Object>} 更新后的实例
 */
export const updateInstanceData = async (id, instanceData) => {
  const client = await db.getClient();
  let inTransaction = false;

  try {
    console.log("DEBUG: Updating instance with ID:", id);
    console.log("DEBUG: Update data:", instanceData);

    // Check if properties array is present and valid
    if (!instanceData.properties || !Array.isArray(instanceData.properties)) {
      console.error(
        "DEBUG: Invalid properties array in instance data:",
        instanceData.properties,
      );
      instanceData.properties = [];
    }

    const existingInstanceResult = await client.query(
      `
        SELECT id, elementum_id
        FROM elementum_instance
        WHERE id = $1
      `,
      [id],
    );

    if (existingInstanceResult.rows.length === 0) {
      throw new Error(`Instance with id ${id} not found`);
    }

    await validateIncomingProperties(
      client,
      existingInstanceResult.rows[0].elementum_id,
      instanceData.properties,
    );

    // 开始事务
    await client.query("BEGIN");
    inTransaction = true;

    // 更新实例基本信息
    const updateQuery = `
      UPDATE elementum_instance SET
        status = $1,
        parent_instance_id = $2,
        updated_at = NOW()
      WHERE id = $3
      RETURNING *
    `;

    const params = [
      instanceData.status || "DRAFT",
      instanceData.parent_instance_id || null,
      id,
    ];

    const result = await client.query(updateQuery, params);

    if (result.rows.length === 0) {
      throw new Error(`Instance with id ${id} not found`);
    }

    const instance = result.rows[0];
    console.log("DEBUG: Updated instance base info:", instance);

    // 如果有属性值，则更新
    if (instanceData.properties && instanceData.properties.length > 0) {
      console.log(
        "DEBUG: Processing property updates:",
        instanceData.properties,
      );

      // 删除现有的属性值
      await client.query(
        "DELETE FROM property_instance WHERE instance_id = $1",
        [id],
      );
      console.log("DEBUG: Deleted existing property values");

      // 插入新的属性值 (atomic: ANY missing/unknown property or SQL error rolls back the entire update)
      const targetElementumId = existingInstanceResult.rows[0].elementum_id;
      for (const prop of instanceData.properties) {
        if (!prop || !prop.property_id) {
          const err = new Error(
            `Missing property_id in updateInstanceData property payload: ${JSON.stringify(prop)}`,
          );
          err.statusCode = 400;
          throw err;
        }

        const propertyQuery = `
          SELECT key, value_type, sub_type, required, elementum_id
          FROM property
          WHERE id = $1
        `;

        const propertyResult = await client.query(propertyQuery, [
          prop.property_id,
        ]);

        if (propertyResult.rows.length === 0) {
          const err = new Error(
            `Property with id ${prop.property_id} not found (transaction rolled back)`,
          );
          err.statusCode = 400;
          throw err;
        }

        const property = propertyResult.rows[0];
        if (String(property.elementum_id) !== String(targetElementumId)) {
          const err = new Error(
            `Property ${prop.property_id} (${property.key}) does not belong to elementum ${targetElementumId}`,
          );
          err.statusCode = 400;
          throw err;
        }

        const valueField = getPropertyFieldName(property.value_type);
        let processedValue = prop.value;
        if (
          property.value_type === "ARRAY" &&
          typeof prop.value === "string"
        ) {
          try {
            processedValue = JSON.parse(prop.value);
          } catch (e) {
            console.error(`DEBUG: Error parsing array value: ${e.message}`);
            processedValue = [prop.value];
          }
        }

        if (valueField === "value_date") {
          const dateCols = buildDateStorageColumns(processedValue, property.sub_type);
          await client.query(
            `
              INSERT INTO property_instance (
                instance_id,
                property_id,
                value_date,
                value_string,
                value_json
              ) VALUES (
                $1, $2, $3, $4, $5
              )
            `,
            [
              id,
              prop.property_id,
              dateCols.valueDate,
              dateCols.valueString,
              dateCols.valueJson ? JSON.stringify(dateCols.valueJson) : null,
            ],
          );
        } else {
          const dbParamValue = coerceDbPropertyValue(
            property.value_type,
            valueField,
            processedValue,
            property.sub_type,
          );
          const insertPropertyQuery = `
            INSERT INTO property_instance (
              instance_id,
              property_id,
              ${valueField}
            ) VALUES (
              $1, $2, $3
            )
          `;
          await client.query(insertPropertyQuery, [
            id,
            prop.property_id,
            dbParamValue,
          ]);
        }

        console.log(`DEBUG: Inserted property value for ${property.key}`);
      }
    } else {
      console.log("DEBUG: No properties to update");
    }

    // Update dependency links if provided (atomic: ANY invalid/failing link rolls back the entire update)
    if (
      instanceData.dependency_links &&
      Array.isArray(instanceData.dependency_links)
    ) {
      // First, delete existing links where this instance is the dependent
      console.log(
        `DEBUG: Deleting existing instance dependency links for dependent instance: ${id}`,
      );
      const deleteLinksQuery = `DELETE FROM instance_dependency WHERE dependent_instance_id = $1`;
      const deleteResult = await client.query(deleteLinksQuery, [id]);
      console.log(
        `DEBUG: Deleted ${deleteResult.rowCount} existing instance dependency links.`,
      );

      // Then, insert the new links provided
      if (instanceData.dependency_links.length > 0) {
        console.log(
          `DEBUG: Inserting ${instanceData.dependency_links.length} new dependency links`,
        );
        const insertLinkQuery = `
            INSERT INTO instance_dependency (
              antecedent_instance_id, 
              dependent_instance_id, 
              dependency_rule_id
            ) VALUES ($1, $2, $3)
          `;
        const seenUpdateDepLinks = new Set();
        for (const link of instanceData.dependency_links) {
          if (!link || !link.antecedent_instance_id || !link.dependency_rule_id) {
            const err = new Error(
              `Invalid dependency link object in updateInstanceData: ${JSON.stringify(link)}`,
            );
            err.statusCode = 400;
            throw err;
          }
          const depSig = `${link.antecedent_instance_id}:${link.dependency_rule_id}`;
          if (seenUpdateDepLinks.has(depSig)) continue;
          seenUpdateDepLinks.add(depSig);
          await client.query(insertLinkQuery, [
            link.antecedent_instance_id,
            id, // The instance being updated is the dependent
            link.dependency_rule_id,
          ]);
          console.log(
            `DEBUG: Inserted instance dependency link: Antecedent=${link.antecedent_instance_id}, Dependent=${id}, Rule=${link.dependency_rule_id}`,
          );
        }
      } else {
        console.log("DEBUG: No new dependency links provided to insert.");
      }
    } else {
      // If dependency_links is not provided in the update, assume existing links should be kept?
      // Or should they be deleted? Current logic deletes them if the array is empty.
      // If dependency_links is undefined/null (not an empty array), we do nothing.
      console.log(
        "DEBUG: No 'dependency_links' array provided in update data. Existing links remain unchanged (unless properties were updated).",
      );
      // If you want to DELETE links when the array is missing, add the DELETE query here.
    }

    // 提交事务
    await client.query("COMMIT");
    inTransaction = false;

    // 获取完整的实例（带属性值）
    const completeInstance = await getInstanceById(id);
    console.log(
      "DEBUG: Returning complete updated instance:",
      completeInstance,
    );

    return completeInstance;
  } catch (error) {
    // 回滚事务
    if (inTransaction) {
      await client.query("ROLLBACK");
    }
    console.error(`Error updating instance with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 删除实例
 * @param {string} id - 实例ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deleteInstanceData = async (id) => {
  const client = await db.getClient();
  let inTransaction = false;
  let triggerDisabled = false;

  console.log(
    `DEBUG: instanceService - deleteInstanceData started for ID: ${id}`,
  );

  try {
    // Temporarily disable the trigger BEFORE transaction (if it exists)
    // Do this OUTSIDE the transaction to avoid aborting the transaction if trigger doesn't exist
    console.log(
      `DEBUG: instanceService - Attempting to disable enforce_dependencies trigger on elementum_instance`,
    );
    try {
      await client.query(
        "ALTER TABLE elementum_instance DISABLE TRIGGER enforce_dependencies;",
      );
      triggerDisabled = true;
      console.log(`DEBUG: instanceService - Successfully disabled trigger`);
    } catch (triggerError) {
      // Trigger might not exist, which is fine - just log and continue
      if (triggerError.code === "42704") {
        console.log(
          `DEBUG: instanceService - Trigger does not exist (42704), continuing without trigger disable`,
        );
      } else {
        throw triggerError; // Re-throw if it's a different error
      }
    }

    // Now start the transaction for actual deletion operations
    console.log(
      `DEBUG: instanceService - BEGIN transaction for deleting ${id}`,
    );
    await client.query("BEGIN");
    inTransaction = true;

    // 首先删除属性值
    console.log(
      `DEBUG: instanceService - Deleting property_instance rows for instance ${id}`,
    );
    const propDeleteResult = await client.query(
      "DELETE FROM property_instance WHERE instance_id = $1",
      [id],
    );
    console.log(
      `DEBUG: instanceService - Deleted ${propDeleteResult.rowCount} property_instance rows`,
    );

    // 然后删除实例
    console.log(
      `DEBUG: instanceService - Deleting elementum_instance row for instance ${id}`,
    );
    const instanceDeleteResult = await client.query(
      "DELETE FROM elementum_instance WHERE id = $1",
      [id],
    );
    console.log(
      `DEBUG: instanceService - Deleted ${instanceDeleteResult.rowCount} elementum_instance row`,
    );

    // If rowCount is 0, the instance might not exist, which is fine (idempotent delete)
    if (instanceDeleteResult.rowCount === 0) {
      console.log(
        `DEBUG: instanceService - Instance ${id} did not exist in database (rowCount is 0). Treating as successful deletion (idempotent).`,
      );
    }

    // 提交事务
    console.log(
      `DEBUG: instanceService - COMMIT transaction for deleting ${id}`,
    );
    await client.query("COMMIT");
    inTransaction = false;

    console.log(
      `DEBUG: instanceService - deleteInstanceData returning: true (success)`,
    );
    return true;
  } catch (error) {
    console.error(
      `DEBUG: instanceService - Error during deleteInstanceData for ID ${id}:`,
      error,
    );

    // Ensure transaction is rolled back if still active
    if (inTransaction) {
      try {
        console.log(
          `DEBUG: instanceService - Rolling back failed transaction for ${id}`,
        );
        await client.query("ROLLBACK");
        inTransaction = false;
      } catch (rollbackError) {
        console.error(
          "CRITICAL: Failed to rollback transaction!",
          rollbackError,
        );
        // Transaction rollback failed, but we continue to cleanup
      }
    }

    console.error(`Error deleting instance with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端 & Ensure trigger is re-enabled if it was disabled
    if (triggerDisabled) {
      try {
        console.log(
          `DEBUG: instanceService - Re-enabling enforce_dependencies trigger in finally block for ${id}`,
        );
        await client.query(
          "ALTER TABLE elementum_instance ENABLE TRIGGER enforce_dependencies;",
        );
      } catch (enableTriggerError) {
        console.error(
          "CRITICAL: Failed to re-enable trigger in finally block!",
          enableTriggerError,
        );
      }
    }

    console.log(
      `DEBUG: instanceService - Releasing client after deleting ${id}`,
    );
    client.release();
  }
};

/**
 * 更新实例属性
 * @param {string} id - 实例ID
 * @param {Array} propertyValues - 属性值数组
 * @returns {Promise<Object>} 更新后的实例
 */
export const updateInstanceProperties = async (
  id,
  propertyValues,
  options = {},
) => {
  const dryRun = Boolean(options && options.dryRun);
  const externalClient = options?.txClient || null;
  const client = externalClient || (await db.getClient());
  let inTransaction = false;

  try {
    // Convert object format to array format if needed
    let propsArray = propertyValues;
    if (!Array.isArray(propertyValues)) {
      propsArray = Object.entries(propertyValues || {}).map(([propertyId, value]) => ({
        property_id: propertyId,
        value: value,
      }));
    }

    // 开始事务
    if (!externalClient) {
      await client.query("BEGIN");
      inTransaction = true;
    }

    // 获取实例信息 (FOR UPDATE serializes concurrent updates to the same instance)
    const instanceQuery = `
      SELECT 
        i.*,
        e.name as elementum_name,
        e.type as elementum_type
      FROM 
        elementum_instance i
      JOIN 
        elementum e ON i.elementum_id = e.id
      WHERE 
        i.id = $1
      FOR UPDATE OF i
    `;

    const instanceResult = await client.query(instanceQuery, [id]);

    if (instanceResult.rows.length === 0) {
      throw new Error(`Instance with id ${id} not found`);
    }

    const instance = instanceResult.rows[0];
    instance.properties = [];

    // Resolve property keys to UUIDs when callers pass property key names instead of UUIDs
    const elemPropsCatalogRes = await client.query(
      `SELECT id, key, value_type FROM property WHERE elementum_id = $1`,
      [instance.elementum_id],
    );
    const propUuidSet = new Set(elemPropsCatalogRes.rows.map((r) => r.id));
    const propKeyToUuid = new Map(elemPropsCatalogRes.rows.map((r) => [r.key, r.id]));
    const elemPropTypesByKey = {};
    for (const r of elemPropsCatalogRes.rows) {
      elemPropTypesByKey[r.key] = r.value_type;
    }
    propsArray = propsArray.map((item) => {
      if (!item || !item.property_id) return item;
      if (propUuidSet.has(item.property_id)) return item;
      const mappedUuid = propKeyToUuid.get(String(item.property_id));
      return mappedUuid ? { ...item, property_id: mappedUuid } : item;
    });

    const existingPropertiesResult = await client.query(
      `
        SELECT
          pi.*,
          p.key as property_key,
          p.value_type
        FROM property_instance pi
        JOIN property p ON pi.property_id = p.id
        WHERE pi.instance_id = $1
      `,
      [id],
    );

    const existingFieldValues = {};
    const existingFieldPresence = {};
    const existingFieldTypes = {};

    existingPropertiesResult.rows.forEach((propertyRow) => {
      existingFieldValues[propertyRow.property_key] = getPropertyValue(propertyRow);
      existingFieldPresence[propertyRow.property_key] = true;
      existingFieldTypes[propertyRow.property_key] = propertyRow.value_type;
    });

    // Optimistic concurrency Compare-And-Swap (CAS) check against committed values
    if (
      options?.expectedProperties &&
      typeof options.expectedProperties === "object" &&
      !Array.isArray(options.expectedProperties)
    ) {
      for (const [expKey, expVal] of Object.entries(options.expectedProperties)) {
        const curVal = existingFieldValues[expKey];
        const vType = existingFieldTypes[expKey] || elemPropTypesByKey[expKey] || "STRING";
        const expEmpty = isEmptyConditionVal(expVal);
        const curEmpty = isEmptyConditionVal(curVal);
        const matches =
          expEmpty && curEmpty
            ? true
            : areTypedPropertyValuesEqual(curVal, vType, expVal, vType);
        if (!matches) {
          throw new InstanceConcurrencyError(
            `Concurrency conflict on ${instance.elementum_name}(${id}).${expKey}: expected '${expVal}', observed '${curVal ?? "null"}'`,
            { field: expKey },
          );
        }
      }
    }

    const updateSkipValidation = Boolean(options && options.skipValidation);
    const mutationPraxesUpdateRes = updateSkipValidation
      ? { rows: [] }
      : await client.query(
          `
            SELECT tp.id AS property_id, tp.key AS property_key, ppm.transformation_logic
            FROM praxis_property_mapping ppm
            JOIN praxis px ON px.id = ppm.praxis_id
            JOIN property tp ON tp.id = ppm.target_property_id
            WHERE px.source_elementum_id = $1
              AND px.target_elementum_id = $1
              AND ppm.transformation_logic->>'type' = 'VALIDATE_MUTATION'
          `,
          [instance.elementum_id],
        );

    if (mutationPraxesUpdateRes.rows.length > 0 && propsArray.length > 0) {
      const incomingMapPre = new Map(propsArray.map((p) => [p.property_id, p.value]));
      for (const row of mutationPraxesUpdateRes.rows) {
        const logic =
          typeof row.transformation_logic === "string"
            ? JSON.parse(row.transformation_logic)
            : row.transformation_logic;
        if (!logic || !incomingMapPre.has(row.property_id)) continue;
        const oldVal = existingFieldValues[row.property_key];
        const newVal = incomingMapPre.get(row.property_id);
        if (String(oldVal ?? "") === String(newVal ?? "")) continue;
        const invSpec = logic.invalidate_on_change;
        if (invSpec && typeof invSpec === "object" && !Array.isArray(invSpec)) {
          const whenOk =
            !invSpec.when ||
            (typeof invSpec.when === "object" &&
              !Array.isArray(invSpec.when) &&
              matchesWhenGuard(invSpec.when, existingFieldValues));
          if (whenOk && invSpec.set && typeof invSpec.set === "object") {
            for (const [resetKey, resetVal] of Object.entries(invSpec.set)) {
              const resetPropUuid = propKeyToUuid.get(resetKey);
              if (resetPropUuid && !incomingMapPre.has(resetPropUuid)) {
                const strResetVal = resetVal == null ? "" : String(resetVal);
                propsArray.push({ property_id: resetPropUuid, value: strResetVal });
                incomingMapPre.set(resetPropUuid, strResetVal);
              }
            }
          }
        }
      }
    }

    const updateAcceptedInputKeys =
      (options && (options.acceptedInputKeys || options.enforcedRequiredKeys)) || null;
    const updateToolAcceptedKeys =
      (options && options.toolAcceptedKeys) || updateAcceptedInputKeys;
    const updateValidationCtx = updateSkipValidation
      ? { fieldValues: existingFieldValues, properties: [], validations: [] }
      : await validateIncomingProperties(
          client,
          instance.elementum_id,
          propsArray,
          existingFieldValues,
          existingFieldPresence,
          {
            skipMissingRequired: Boolean(options && options.skipMissingRequired),
            acceptedInputKeys: updateAcceptedInputKeys,
          },
        );

    // Transactionally enforce DB-level @UNIQUE constraints (excluding this instance)
    await enforceDbUniqueValidations(
      client,
      instance.elementum_id,
      propsArray,
      id,
    );

    const skipUpdatePolicyChecks = Boolean(
      updateSkipValidation || (options && options.skipPolicyChecks),
    );
    if (!skipUpdatePolicyChecks && mutationPraxesUpdateRes.rows.length > 0 && propsArray.length > 0) {
      const incomingByPropIdMut = new Map(propsArray.map((p) => [p.property_id, p.value]));
      const mutErrors = [];
      const mutFieldErrors = {};
      for (const row of mutationPraxesUpdateRes.rows) {
        if (!incomingByPropIdMut.has(row.property_id)) continue;
        const logic =
          typeof row.transformation_logic === "string"
            ? JSON.parse(row.transformation_logic)
            : row.transformation_logic;
        if (!logic) continue;
        const oldVal = existingFieldValues[row.property_key];
        const newVal = incomingByPropIdMut.get(row.property_id);
        if (
          logic.immutable === true &&
          oldVal !== undefined &&
          oldVal !== null &&
          String(oldVal) !== String(newVal ?? "")
        ) {
          const msg =
            logic.message ||
            `Property '${row.property_key}' on ${instance.elementum_name} is immutable after creation`;
          mutFieldErrors[row.property_key] = msg;
          mutErrors.push({
            field: row.property_key,
            label: row.property_key,
            message: msg,
            source: "praxis_validate_mutation_immutable",
          });
          continue;
        }
        const newTokens = parseRequiredTokenSet(newVal);
        if (String(logic.monotone || "").toUpperCase() === "SUPERSET") {
          if (newTokens.length === 0) {
            const msg =
              logic.message ||
              `Monotone SUPERSET property '${row.property_key}' on ${instance.elementum_name} cannot be empty`;
            mutFieldErrors[row.property_key] = msg;
            mutErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_validate_mutation_monotone",
            });
            continue;
          }
          const oldTokens = parseRequiredTokenSet(oldVal);
          const newSet = new Set(newTokens);
          const removedTokens = oldTokens.filter((t) => !newSet.has(t));
          if (removedTokens.length > 0) {
            const msg =
              logic.message ||
              `Cannot remove [${removedTokens.join(", ")}] from monotone SUPERSET property '${row.property_key}' on ${instance.elementum_name}`;
            mutFieldErrors[row.property_key] = msg;
            mutErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_validate_mutation_monotone",
            });
            continue;
          }
          if (Array.isArray(logic.min_set) && logic.min_set.length > 0) {
            const missingMin = logic.min_set
              .map((t) => String(t).trim())
              .filter((t) => t && !newSet.has(t));
            if (missingMin.length > 0) {
              const msg =
                logic.message ||
                `Property '${row.property_key}' on ${instance.elementum_name} is missing required tokens: ${missingMin.join(", ")}`;
              mutFieldErrors[row.property_key] = msg;
              mutErrors.push({
                field: row.property_key,
                label: row.property_key,
                message: msg,
                source: "praxis_validate_mutation_monotone",
              });
              continue;
            }
          }
        }
        if (Array.isArray(logic.allowed_tokens) && newTokens.length > 0) {
          const allowedSet = new Set(logic.allowed_tokens.map((t) => String(t).trim()));
          const invalidToks = newTokens.filter((t) => !allowedSet.has(t));
          if (invalidToks.length > 0) {
            const msg =
              logic.message ||
              `Invalid token(s) [${invalidToks.join(", ")}] in '${row.property_key}'; allowed: ${[...allowedSet].join(", ")}`;
            mutFieldErrors[row.property_key] = msg;
            mutErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_validate_mutation_allowed_tokens",
            });
          }
        }
      }
      if (mutErrors.length > 0) {
        throw new InstanceValidationError({
          isValid: false,
          fieldErrors: mutFieldErrors,
          errors: mutErrors,
        });
      }
    }
    const updateDepLinks = (options && options.dependency_links) || [];
    if (!skipUpdatePolicyChecks) {
      await validateConditionPredicates(
        client,
        instance.elementum_id,
        updateValidationCtx,
        updateValidationCtx.fieldValues,
        updateDepLinks,
        { acceptedInputKeys: updateToolAcceptedKeys },
      );
    }

    const updatePropById = new Map(
      (updateValidationCtx.properties || []).map((p) => [p.id, p.key]),
    );
    const incomingUpdateKeys = new Set(
      propsArray.map((p) => updatePropById.get(p?.property_id)).filter(Boolean),
    );
    if (!skipUpdatePolicyChecks) {
      await validateDerivedMatrices(
        client,
        instance.elementum_id,
        updateValidationCtx.fieldValues,
        incomingUpdateKeys,
        { acceptedInputKeys: updateToolAcceptedKeys },
      );
      await validateGraphPraxes(
        client,
        instance.elementum_id,
        updateValidationCtx.fieldValues,
        incomingUpdateKeys,
        updateDepLinks,
        id,
        { acceptedInputKeys: updateToolAcceptedKeys },
      );
    }

    const updateTriggeredRules = await evaluateTriggerPredicates(
      client,
      instance.elementum_id,
      updateValidationCtx.fieldValues,
      incomingUpdateKeys,
    );

    // Enforce praxis VALIDATE_TRANSITION state-machine rules generically
    const transitionResult = await client.query(
      `
        SELECT tp.id AS property_id, tp.key AS property_key, ppm.transformation_logic
        FROM praxis_property_mapping ppm
        JOIN praxis px ON px.id = ppm.praxis_id
        JOIN property tp ON tp.id = ppm.target_property_id
        WHERE px.source_elementum_id = $1
          AND px.target_elementum_id = $1
          AND ppm.transformation_logic->>'type' = 'VALIDATE_TRANSITION'
      `,
      [instance.elementum_id],
    );
    if (transitionResult.rows.length > 0) {
      const incomingByPropId = new Map(
        propsArray.map((p) => [p.property_id, p.value]),
      );
      const transitionErrors = [];
      const fieldErrors = {};
      for (const row of transitionResult.rows) {
        const logic =
          typeof row.transformation_logic === "string"
            ? JSON.parse(row.transformation_logic)
            : row.transformation_logic;
        if (
          propsArray.length > 0 &&
          logic?.immutable_when &&
          typeof logic.immutable_when === "object" &&
          !Array.isArray(logic.immutable_when) &&
          matchesWhenGuard(logic.immutable_when, existingFieldValues)
        ) {
          const msg =
            logic.message ||
            `Invalid transition: ${instance.elementum_name} instance is immutable while ${JSON.stringify(logic.immutable_when)}`;
          fieldErrors[row.property_key] = msg;
          transitionErrors.push({
            field: row.property_key,
            label: row.property_key,
            message: msg,
            source: "praxis_transition_immutable",
          });
          continue;
        }
        if (!incomingByPropId.has(row.property_id)) continue;
        const oldVal = existingFieldValues[row.property_key];
        const newVal = incomingByPropId.get(row.property_id);
        if (oldVal === undefined || oldVal === null || String(oldVal) === String(newVal)) {
          continue;
        }
        const allowedMap = logic?.allowed;
        if (allowedMap && typeof allowedMap === "object" && Object.prototype.hasOwnProperty.call(allowedMap, String(oldVal))) {
          const allowedNext = Array.isArray(allowedMap[String(oldVal)])
            ? allowedMap[String(oldVal)].map(String)
            : [];
          if (!allowedNext.includes(String(newVal))) {
            const msg = `Invalid transition for ${row.property_key}: '${oldVal}' -> '${newVal}'. Allowed next values: ${allowedNext.join(", ") || "none"}`;
            fieldErrors[row.property_key] = msg;
            transitionErrors.push({
              field: row.property_key,
              label: row.property_key,
              message: msg,
              source: "praxis_transition",
            });
          }
        }
      }
      if (transitionErrors.length > 0) {
        throw new InstanceValidationError({
          isValid: false,
          fieldErrors,
          errors: transitionErrors,
        });
      }
    }

    if (dryRun) {
      if (!externalClient) {
        await client.query("ROLLBACK");
        inTransaction = false;
      }
      return {
        id,
        dryRun: true,
        valid: true,
        ...(updateTriggeredRules.length > 0 ? { triggered_rules: updateTriggeredRules } : {}),
      };
    }

    // 更新实例的标记为已更新
    await client.query(
      `
      UPDATE elementum_instance SET
        updated_at = NOW()
      WHERE id = $1
    `,
      [id],
    );

    // 处理每个属性值 (atomic: unknown/cross-elementum property_id rolls back entire update)
    for (const prop of propsArray) {
      if (!prop || !prop.property_id) {
        const err = new Error(
          `Missing property_id in updateInstanceProperties payload: ${JSON.stringify(prop)}`,
        );
        err.statusCode = 400;
        throw err;
      }
      const propertyQuery = `
        SELECT key, value_type, sub_type, elementum_id FROM property WHERE id = $1
      `;

      const propertyResult = await client.query(propertyQuery, [
        prop.property_id,
      ]);
      if (propertyResult.rows.length === 0) {
        const err = new Error(
          `Property with id ${prop.property_id} not found (transaction rolled back)`,
        );
        err.statusCode = 400;
        throw err;
      }
      const propMeta = propertyResult.rows[0];
      if (String(propMeta.elementum_id) !== String(instance.elementum_id)) {
        const err = new Error(
          `Property ${prop.property_id} (${propMeta.key}) does not belong to elementum ${instance.elementum_id}`,
        );
        err.statusCode = 400;
        throw err;
      }
      const valueType = propMeta.value_type;
      const subType = propMeta.sub_type;

      const valueField = getPropertyFieldName(valueType);
      let normalizedPropValue = prop.value;
      if (valueType === "ARRAY" && typeof prop.value === "string") {
        try {
          normalizedPropValue = JSON.parse(prop.value);
        } catch (_e) {
          normalizedPropValue = [prop.value];
        }
      }

      const checkQuery = `
        SELECT id FROM property_instance 
        WHERE instance_id = $1 AND property_id = $2
      `;

      const checkResult = await client.query(checkQuery, [
        id,
        prop.property_id,
      ]);

      if (valueField === "value_date") {
        const dateCols = buildDateStorageColumns(normalizedPropValue, subType);
        const dateJsonStr = dateCols.valueJson ? JSON.stringify(dateCols.valueJson) : null;
        if (checkResult.rows.length > 0) {
          const propertyUpdateResult = await client.query(
            `
              UPDATE property_instance SET
                value_date = $1,
                value_string = $2,
                value_json = $3
              WHERE id = $4
              RETURNING *
            `,
            [dateCols.valueDate, dateCols.valueString, dateJsonStr, checkResult.rows[0].id],
          );
          instance.properties.push({
            id: propertyUpdateResult.rows[0].id,
            property_id: prop.property_id,
            value_type: valueType,
            value: dateCols.valueString ?? dateCols.valueDate,
          });
        } else {
          const propertyInsertResult = await client.query(
            `
              INSERT INTO property_instance (
                instance_id,
                property_id,
                value_date,
                value_string,
                value_json
              ) VALUES (
                $1, $2, $3, $4, $5
              ) RETURNING *
            `,
            [id, prop.property_id, dateCols.valueDate, dateCols.valueString, dateJsonStr],
          );
          instance.properties.push({
            id: propertyInsertResult.rows[0].id,
            property_id: prop.property_id,
            value_type: valueType,
            value: dateCols.valueString ?? dateCols.valueDate,
          });
        }
      } else {
        const dbPropValue = coerceDbPropertyValue(
          valueType,
          valueField,
          normalizedPropValue,
          subType,
        );
        if (checkResult.rows.length > 0) {
          const propertyUpdateQuery = `
            UPDATE property_instance SET
              ${valueField} = $1
            WHERE id = $2
            RETURNING *
          `;
          const propertyUpdateResult = await client.query(
            propertyUpdateQuery,
            [dbPropValue, checkResult.rows[0].id],
          );
          instance.properties.push({
            id: propertyUpdateResult.rows[0].id,
            property_id: prop.property_id,
            value_type: valueType,
            value: normalizedPropValue,
          });
        } else {
          const propertyInsertQuery = `
            INSERT INTO property_instance (
              instance_id, 
              property_id, 
              ${valueField}
            ) VALUES (
              $1, $2, $3
            ) RETURNING *
          `;
          const propertyInsertResult = await client.query(
            propertyInsertQuery,
            [id, prop.property_id, dbPropValue],
          );
          instance.properties.push({
            id: propertyInsertResult.rows[0].id,
            property_id: prop.property_id,
            value_type: valueType,
            value: normalizedPropValue,
          });
        }
      }
    }

    // Optional: update instance_dependency links for specified rules (atomic: malformed links throw & rollback)
    if (
      options &&
      Array.isArray(options.dependency_links) &&
      options.dependency_links.length > 0
    ) {
      for (const link of options.dependency_links) {
        if (!link || !link.antecedent_instance_id || !link.dependency_rule_id) {
          const err = new Error(
            `Invalid dependency link object in updateInstanceProperties: ${JSON.stringify(link)}`,
          );
          err.statusCode = 400;
          throw err;
        }
      }
      const ruleIds = [
        ...new Set(
          options.dependency_links.map((l) => l.dependency_rule_id),
        ),
      ];
      if (ruleIds.length > 0) {
        if (options.replaceDependencyRules !== false) {
          await client.query(
            `DELETE FROM instance_dependency WHERE dependent_instance_id = $1 AND dependency_rule_id = ANY($2::uuid[])`,
            [id, ruleIds],
          );
        }
        const seenUpdDepLinks = new Set();
        for (const link of options.dependency_links) {
          const depSig = `${link.antecedent_instance_id}:${link.dependency_rule_id}`;
          if (seenUpdDepLinks.has(depSig)) continue;
          seenUpdDepLinks.add(depSig);
          await client.query(
            `INSERT INTO instance_dependency (antecedent_instance_id, dependent_instance_id, dependency_rule_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (antecedent_instance_id, dependent_instance_id, dependency_rule_id) DO NOTHING`,
            [link.antecedent_instance_id, id, link.dependency_rule_id],
          );
        }
      }
    }

    // 提交事务
    if (!externalClient) {
      await client.query("COMMIT");
      inTransaction = false;
    }

    // 获取属性键名
    for (const prop of instance.properties) {
      const propertyKeyQuery = `
        SELECT key FROM property WHERE id = $1
      `;

      const propertyKeyResult = await client.query(propertyKeyQuery, [
        prop.property_id,
      ]);
      prop.property_key = propertyKeyResult.rows[0]?.key || "";
    }

    return transformInstanceResponse(instance);
  } catch (error) {
    // 回滚事务
    if (inTransaction && !externalClient) {
      await client.query("ROLLBACK");
    }
    console.error(`Error updating properties for instance ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    if (!externalClient) {
      client.release();
    }
  }
};

/**
 * 验证实例
 * @param {string} id - 实例ID
 * @returns {Promise<Object>} 验证结果
 */
export const validateInstance = async (id) => {
  try {
    // 获取实例信息
    const instanceQuery = `
      SELECT 
        i.*,
        e.id as elementum_id
      FROM 
        elementum_instance i
      JOIN 
        elementum e ON i.elementum_id = e.id
      WHERE 
        i.id = $1
    `;

    const instanceResult = await db.query(instanceQuery, [id]);

    if (instanceResult.rows.length === 0) {
      throw new Error(`Instance with id ${id} not found`);
    }

    const instance = instanceResult.rows[0];

    // 获取elementum的验证规则
    const validationsQuery = `
      SELECT 
        v.*,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand
      FROM 
        validation v
      JOIN 
        predicate p ON v.predicate_id = p.id
      WHERE 
        v.elementum_id = $1
      ORDER BY 
        v.priority
    `;

    const validationsResult = await db.query(validationsQuery, [
      instance.elementum_id,
    ]);

    // 获取实例的属性值
    const propertiesQuery = `
      SELECT 
        pi.*,
        p.key as property_key,
        p.value_type
      FROM 
        property_instance pi
      JOIN 
        property p ON pi.property_id = p.id
      WHERE 
        pi.instance_id = $1
    `;

    const propertiesResult = await db.query(propertiesQuery, [id]);

    // 处理属性值
    // Map properties by PROPERTY ID for easier lookup using predicate operands
    const propertiesById = new Map();
    for (const prop of propertiesResult.rows) {
      const value = getPropertyValue(prop);
      propertiesById.set(prop.property_id, {
        key: prop.property_key,
        value: value,
        value_type: prop.value_type,
      });
    }
    console.log("DEBUG: Populated propertiesById map:", propertiesById);

    // 执行验证
    const errors = [];
    const passedChecks = []; // <-- Add array for passed checks

    for (const validation of validationsResult.rows) {
      const {
        predicate_operator,
        predicate_left_operand: leftOperandId, // Now holds Property ID (UUID)
        predicate_right_operand: rightOperand, // Holds comparison value OR another Property ID
        error_message,
        predicate_type,
      } = validation;

      // Skip CONDITION types
      if (predicate_type === "CONDITION") {
        console.log(
          `DEBUG: Skipping validation [${error_message}] because predicate_type is CONDITION.`,
        );
        continue;
      }

      console.log(
        `DEBUG: Evaluating Validation: [${error_message}] Operator: ${predicate_operator}, LeftID: ${leftOperandId}, Right: ${rightOperand}`,
      );

      // 获取左操作数 (Property) 的值
      const leftProperty = propertiesById.get(leftOperandId);
      const leftValue = leftProperty?.value;
      console.log(
        `DEBUG: Left property (ID: ${leftOperandId}, Key: ${leftProperty?.key}) Value:`,
        leftValue,
      );

      if (leftProperty === undefined) {
        console.warn(
          `WARN: Property definition for left operand ID ${leftOperandId} not found in instance properties. Skipping validation [${error_message}].`,
        );
        continue; // Skip if the property doesn't even exist on the instance
      }

      let isValid = true;

      switch (predicate_operator) {
        case "EQUALS":
          // Check for Pipe-separated list (like for jurisdiction_level)
          if (String(rightOperand).includes("|")) {
            const allowedValues = String(rightOperand).split("|");
            isValid = allowedValues.includes(String(leftValue));
            console.log(
              `DEBUG: Check [EQUALS - IN_LIST]: Value '${leftValue}' in [${allowedValues.join(", ")}]? ${isValid}`,
            );
          } else if (rightOperand === "TODAY") {
            // --- Custom Rule: Date vs TODAY ---
            const dateValue = leftValue;
            // Could add logic here to check other properties if needed (e.g., status)
            console.log(
              `DEBUG: Custom Rule Check: Date (${dateValue}) vs TODAY`,
            );
            if (dateValue) {
              const date = new Date(dateValue);
              const today = new Date();
              date.setHours(0, 0, 0, 0);
              today.setHours(0, 0, 0, 0);
              // Exact logic depends on the rule text, e.g., <= TODAY, == TODAY?
              // Assuming rule means Date <= TODAY
              isValid = date <= today;
              console.log(
                `DEBUG: Comparing ${date.toDateString()} <= ${today.toDateString()} -> ${isValid}`,
              );
            } else {
              isValid = true; // Assume valid if no date?
            }
          } else {
            // Standard equality check
            isValid = String(leftValue) == String(rightOperand);
            console.log(
              `DEBUG: Check [EQUALS]: '${String(leftValue)}' == '${String(rightOperand)}'? ${isValid}`,
            );
          }
          break;

        case "NOT_EQUALS":
          // Check for explicit comparison to the string "null" to act as a required check
          if (rightOperand === "null") {
            isValid =
              leftValue !== null &&
              leftValue !== undefined &&
              String(leftValue).trim() !== "";
            console.log(
              `DEBUG: Check [NOT_EQUALS 'null' (Required)]: Value '${leftValue}' is present? ${isValid}`,
            );
          } else {
            // Standard inequality check
            isValid = String(leftValue) != String(rightOperand);
            console.log(
              `DEBUG: Check [NOT_EQUALS]: '${String(leftValue)}' != '${String(rightOperand)}'? ${isValid}`,
            );
          }
          break;

        // --- Cross-Property Comparison Operators ---
        case "PROP_EQ_PROP":
        case "PROP_NEQ_PROP":
        case "PROP_GTE_PROP":
        case "PROP_LTE_PROP":
        case "PROP_GT_PROP":
        case "PROP_LT_PROP": {
          // Right operand MUST be a property ID (UUID) for these
          const rightProperty = propertiesById.get(rightOperand);
          if (!rightProperty) {
            console.warn(
              `WARN: Right operand ID ${rightOperand} for operator ${predicate_operator} not found in instance properties. Skipping validation [${error_message}].`,
            );
            isValid = false; // Or true? False seems safer if comparison can't be made.
            break;
          }
          const rightValue = rightProperty?.value;
          console.log(
            `DEBUG: Check [${predicate_operator}]: Left (ID ${leftOperandId}, Val ${leftValue}) vs Right (ID ${rightOperand}, Key ${rightProperty.key}, Val ${rightValue})`,
          );

          if (
            leftValue !== undefined &&
            leftValue !== null &&
            rightValue !== undefined &&
            rightValue !== null
          ) {
            let comparisonResult = false;
            // Determine comparison type (Date or Number)
            if (leftProperty?.value_type === "DATE") {
              const leftDate = new Date(leftValue);
              const rightDate = new Date(rightValue);
              switch (predicate_operator) {
                case "PROP_EQ_PROP":
                  comparisonResult = leftDate.getTime() === rightDate.getTime();
                  break;
                case "PROP_NEQ_PROP":
                  comparisonResult = leftDate.getTime() !== rightDate.getTime();
                  break;
                case "PROP_GTE_PROP":
                  comparisonResult = leftDate >= rightDate;
                  break;
                case "PROP_LTE_PROP":
                  comparisonResult = leftDate <= rightDate;
                  break;
                case "PROP_GT_PROP":
                  comparisonResult = leftDate > rightDate;
                  break;
                case "PROP_LT_PROP":
                  comparisonResult = leftDate < rightDate;
                  break;
              }
            } else {
              // Default to numeric comparison
              const leftNum = Number(leftValue);
              const rightNum = Number(rightValue);
              switch (predicate_operator) {
                case "PROP_EQ_PROP":
                  comparisonResult = leftNum == rightNum;
                  break;
                case "PROP_NEQ_PROP":
                  comparisonResult = leftNum != rightNum;
                  break;
                case "PROP_GTE_PROP":
                  comparisonResult = leftNum >= rightNum;
                  break;
                case "PROP_LTE_PROP":
                  comparisonResult = leftNum <= rightNum;
                  break;
                case "PROP_GT_PROP":
                  comparisonResult = leftNum > rightNum;
                  break;
                case "PROP_LT_PROP":
                  comparisonResult = leftNum < rightNum;
                  break;
              }
            }
            isValid = comparisonResult;
          } else {
            // If one or both values are missing, is the comparison valid?
            // Let's assume FALSE for comparisons like >=, >, <=, <
            // Let's assume FALSE for EQ and TRUE for NEQ ? This needs business logic clarification.
            // For now, let's default to INVALID if values are missing for cross-prop checks.
            isValid = false;
            console.log(
              `DEBUG: Skipping ${predicate_operator} comparison as one or both values are missing.`,
            );
          }
          break;
        }
        // --- Standard Value Comparison Operators ---
        case "GREATER_THAN":
          if (
            leftProperty?.value_type === "DATE" &&
            leftValue &&
            rightOperand
          ) {
            isValid = new Date(leftValue) > new Date(rightOperand);
          } else {
            // Check if rightOperand is a number string before comparing
            isValid =
              !isNaN(Number(rightOperand)) &&
              Number(leftValue) > Number(rightOperand);
          }
          console.log(
            `DEBUG: Check [GREATER_THAN]: '${leftValue}' > '${rightOperand}'? ${isValid}`,
          );
          break;

        case "LESS_THAN":
          if (
            leftProperty?.value_type === "DATE" &&
            leftValue &&
            rightOperand
          ) {
            isValid = new Date(leftValue) < new Date(rightOperand);
          } else {
            isValid =
              !isNaN(Number(rightOperand)) &&
              Number(leftValue) < Number(rightOperand);
          }
          console.log(
            `DEBUG: Check [LESS_THAN]: '${leftValue}' < '${rightOperand}'? ${isValid}`,
          );
          break;

        case "CONTAINS":
          isValid = String(leftValue).includes(String(rightOperand));
          console.log(
            `DEBUG: Check [CONTAINS]: '${leftValue}' includes '${rightOperand}'? ${isValid}`,
          );
          break;

        case "NOT_CONTAINS":
          isValid = !String(leftValue).includes(String(rightOperand));
          console.log(
            `DEBUG: Check [NOT_CONTAINS]: '${leftValue}' does not include '${rightOperand}'? ${isValid}`,
          );
          break;

        default:
          console.warn(`Unsupported predicate operator: ${predicate_operator}`);
          isValid = true;
      }

      // --- Record Result ---
      console.log(
        `DEBUG: Final validation result for [${error_message}]: ${isValid}`,
      );
      if (!isValid) {
        errors.push(error_message);
      } else {
        passedChecks.push(error_message); // <-- Store message if valid
      }
    }

    // --- Modify Return Value ---
    const finalResult = {
      valid: errors.length === 0,
      // Combine passed and failed, marking each
      results: [
        ...passedChecks.map((message) => ({ message, passed: true })),
        ...errors.map((message) => ({ message, passed: false })),
      ],
    };
    console.log("DEBUG: Returning validation result:", finalResult);
    return finalResult;
  } catch (error) {
    console.error(`Error validating instance ${id}:`, error);
    throw error;
  }
};

/**
 * 获取指定实例作为依赖方的所有实例依赖链接
 * Fetches instance dependency links where the given instance is the DEPENDENT.
 * Includes computed display name for the ANTECEDENT instance.
 * @param {string} dependentInstanceId - The ID of the dependent instance.
 * @returns {Promise<Array>} Array of dependency link objects.
 */
export const getInstanceDependencies = async (dependentInstanceId) => {
  console.log(
    `DEBUG: instanceService - getInstanceDependencies called for dependent instance ID: ${dependentInstanceId}`,
  );
  let client;
  try {
    client = await db.getClient();
    const linkQuery = `
      SELECT 
        idp.id as link_id,
        idp.dependency_rule_id,
        idp.antecedent_instance_id,
        idp.created_at as link_created_at,
        ant_inst.elementum_id as antecedent_elementum_id,
        ant_elem.name as antecedent_elementum_name
      FROM 
        instance_dependency idp
      JOIN 
        elementum_instance ant_inst ON idp.antecedent_instance_id = ant_inst.id
      JOIN 
        elementum ant_elem ON ant_inst.elementum_id = ant_elem.id
      WHERE 
        idp.dependent_instance_id = $1
      ORDER BY 
        ant_elem.name, idp.created_at
    `;

    const linkResult = await client.query(linkQuery, [dependentInstanceId]);
    console.log(
      `DEBUG: instanceService - Found ${linkResult.rows.length} raw instance dependency links.`,
    );

    const dependenciesWithNames = [];

    for (const link of linkResult.rows) {
      const antecedentId = link.antecedent_instance_id;
      let computedAntecedentName = null;
      let antecedentProperties = []; // Initialize for logging

      if (antecedentId) {
        console.log(
          `DEBUG: -> Processing link for antecedent ID: ${antecedentId}`,
        );
        const antecedentPropsQuery = `
            SELECT pi.*, p.key as property_key, p.value_type
            FROM property_instance pi
            JOIN property p ON pi.property_id = p.id
            WHERE pi.instance_id = $1
          `;
        const antecedentPropsResult = await client.query(antecedentPropsQuery, [
          antecedentId,
        ]);
        console.log(
          `DEBUG: -> Fetched ${antecedentPropsResult.rowCount} properties for antecedent ${antecedentId}.`,
        );

        antecedentProperties = antecedentPropsResult.rows.map((prop) => ({
          property_key: prop.property_key,
          value: getPropertyValue(prop),
        }));

        // *** Added Detailed Log ***
        console.log(
          `DEBUG: -> Antecedent ${antecedentId} properties for name search:`,
          JSON.stringify(antecedentProperties),
        );

        computedAntecedentName = findDisplayNameInProps(antecedentProperties);

        // *** Added Detailed Log ***
        console.log(
          `DEBUG: -> Result of findDisplayNameInProps for antecedent ${antecedentId}:`,
          computedAntecedentName,
        );
      } else {
        console.log(
          `DEBUG: -> Skipping name lookup for link ${link.link_id} due to missing antecedentId.`,
        );
      }

      dependenciesWithNames.push({
        ...link,
        antecedent_computed_display_name: computedAntecedentName,
      });
    }

    console.log(
      `DEBUG: instanceService - Returning ${dependenciesWithNames.length} dependencies with computed names.`,
    );
    return dependenciesWithNames;
  } catch (error) {
    console.error(
      `Error fetching instance dependencies for dependent instance ${dependentInstanceId}:`,
      error,
    );
    throw error;
  } finally {
    if (client) {
      client.release();
    }
  }
};

// Proxy methods for API consistency
export const createInstance = createInstanceData;
export const updateInstance = updateInstanceData;
export const deleteInstance = deleteInstanceData;

/**
 * NEW: Get instances related to a specific instance via dependency links.
 * Fetches instances of a targetElementumId that are linked to relatedInstanceId.
 * @param {Object} options
 * @param {string} options.targetElementumId - The elementum ID of the instances to retrieve.
 * @param {string} options.relatedInstanceId - The ID of the instance to find relations for.
 * @param {'antecedent' | 'dependent'} options.relationshipType -
 *    'antecedent': Find instances of targetElementumId that are DEPENDENT on relatedInstanceId (as antecedent).
 *    'dependent': Find instances of targetElementumId that are ANTECEDENT to relatedInstanceId (as dependent).
 * @returns {Promise<Array>} Array of instance objects with computed names.
 */
export const getRelatedInstances = async ({
  targetElementumId,
  relatedInstanceId,
  relationshipType,
}) => {
  console.log(`DEBUG: instanceService - getRelatedInstances called with:`, {
    targetElementumId,
    relatedInstanceId,
    relationshipType,
  });
  let client;
  try {
    client = await db.getClient();

    if (!targetElementumId || !relatedInstanceId || !relationshipType) {
      throw new Error(
        "Missing required parameters: targetElementumId, relatedInstanceId, relationshipType",
      );
    }

    let instanceJoinField, linkFilterField;
    if (relationshipType === "antecedent") {
      // Find DEPENDENT instances of targetElementumId linked to relatedInstanceId (antecedent)
      instanceJoinField = "idp.dependent_instance_id";
      linkFilterField = "idp.antecedent_instance_id";
    } else if (relationshipType === "dependent") {
      // Find ANTECEDENT instances of targetElementumId linked to relatedInstanceId (dependent)
      instanceJoinField = "idp.antecedent_instance_id";
      linkFilterField = "idp.dependent_instance_id";
    } else {
      throw new Error(
        `Invalid relationshipType: ${relationshipType}. Must be 'antecedent' or 'dependent'.`,
      );
    }

    // Query to find the linked instances of the target type
    const query = `
      SELECT DISTINCT
        inst.id,
        inst.elementum_id,
        inst.status,
        inst.created_at,
        inst.updated_at,
        elem.name as elementum_name
      FROM instance_dependency idp
      JOIN elementum_instance inst ON ${instanceJoinField} = inst.id
      JOIN elementum elem ON inst.elementum_id = elem.id
      WHERE 
        ${linkFilterField} = $1 
        AND inst.elementum_id = $2
      ORDER BY
        elem.name, inst.created_at DESC;
    `;

    const result = await client.query(query, [
      relatedInstanceId,
      targetElementumId,
    ]);
    console.log(
      `DEBUG: instanceService - Found ${result.rows.length} related instances.`,
    );

    // Now fetch properties and compute display names for each found instance
    const instancesWithDetails = [];
    for (const inst of result.rows) {
      // Fetch properties (similar logic to getInstances)
      const propertiesQuery = `
          SELECT pi.*, p.key as property_key, p.value_type
          FROM property_instance pi
          JOIN property p ON pi.property_id = p.id
          WHERE pi.instance_id = $1
       `;
      const propertiesResult = await client.query(propertiesQuery, [inst.id]);
      const properties = propertiesResult.rows.map((prop) => ({
        property_key: prop.property_key,
        value: getPropertyValue(prop),
      }));

      const computedName = findDisplayNameInProps(properties);

      // Include necessary fields, INCLUDING properties
      instancesWithDetails.push({
        id: inst.id,
        elementum_id: inst.elementum_id,
        elementum_name: inst.elementum_name,
        computed_display_name: computedName,
        properties: properties, // Uncommented and include full properties
      });
    }

    console.log(
      `DEBUG: instanceService - Returning ${instancesWithDetails.length} related instances with details.`,
    );
    return instancesWithDetails;
  } catch (error) {
    console.error(`Error in getRelatedInstances:`, error);
    throw error;
  } finally {
    if (client) {
      client.release();
    }
  }
};

/**
 * NEW: Finds the specific antecedent instance linked to a dependent instance via a specific rule.
 * @param {Object} options
 * @param {string} options.dependentInstanceId - The ID of the known dependent instance.
 * @param {string} options.ruleId - The ID of the dependency rule defining the relationship.
 * @returns {Promise<string | null>} The ID of the antecedent instance, or null if not found.
 */
export const getLinkedAntecedentInstance = async ({
  dependentInstanceId,
  ruleId,
}) => {
  console.log(
    `DEBUG: instanceService - getLinkedAntecedentInstance called with:`,
    { dependentInstanceId, ruleId },
  );
  if (!dependentInstanceId || !ruleId) {
    console.warn(
      "DEBUG: getLinkedAntecedentInstance - Missing dependentInstanceId or ruleId.",
    );
    return null;
  }
  try {
    const query = `
      SELECT antecedent_instance_id 
      FROM instance_dependency 
      WHERE dependent_instance_id = $1 AND dependency_rule_id = $2
      LIMIT 1;
    `;
    const params = [dependentInstanceId, ruleId];
    // Log the exact query and params
    console.log(
      `DEBUG: instanceService - Executing getLinkedAntecedentInstance query: ${query.replace("$1", `'${params[0]}'`).replace("$2", `'${params[1]}'`)}`,
    );
    const result = await db.query(query, params);
    // Log the raw result
    console.log(`DEBUG: instanceService - Raw result from DB:`, result.rows);
    const antecedentId = result.rows[0]?.antecedent_instance_id || null;
    console.log(
      `DEBUG: instanceService - Found antecedent_instance_id: ${antecedentId}`,
    );
    return antecedentId;
  } catch (error) {
    console.error(
      `Error in getLinkedAntecedentInstance for dependent ${dependentInstanceId}, rule ${ruleId}:`,
      error,
    );
    throw error; // Re-throw
  }
};

/**
 * Get instances directly dependent on a given antecedent instance.
 * Fetches instance dependency links where the given instance is the ANTECEDENT.
 * Includes computed display name for the DEPENDENT instance.
 * @param {string} antecedentInstanceId - The ID of the antecedent instance.
 * @returns {Promise<Array>} Array of dependent instance link objects with details.
 */
export const getDirectDownstreamInstances = async (antecedentInstanceId) => {
  console.log(
    `DEBUG: instanceService - getDirectDownstreamInstances called for antecedent instance ID: ${antecedentInstanceId}`,
  );
  let client;
  try {
    client = await db.getClient();
    const linkQuery = `
      SELECT 
        idp.id as link_id,
        idp.dependency_rule_id,
        idp.dependent_instance_id,
        idp.created_at as link_created_at,
        dep_inst.elementum_id as dependent_elementum_id,
        dep_elem.name as dependent_elementum_name
      FROM 
        instance_dependency idp
      JOIN 
        elementum_instance dep_inst ON idp.dependent_instance_id = dep_inst.id
      JOIN 
        elementum dep_elem ON dep_inst.elementum_id = dep_elem.id
      WHERE 
        idp.antecedent_instance_id = $1
      ORDER BY 
        dep_elem.name, idp.created_at
    `;

    const linkResult = await client.query(linkQuery, [antecedentInstanceId]);
    console.log(
      `DEBUG: instanceService - Found ${linkResult.rows.length} raw direct downstream instance dependency links.`,
    );

    const downstreamInstancesWithNames = [];

    for (const link of linkResult.rows) {
      const dependentId = link.dependent_instance_id;
      let computedDependentName = null;
      let dependentProperties = []; // Initialize for logging

      if (dependentId) {
        console.log(
          `DEBUG: -> Processing link for dependent ID: ${dependentId}`,
        );
        const dependentPropsQuery = `
            SELECT pi.*, p.key as property_key, p.value_type
            FROM property_instance pi
            JOIN property p ON pi.property_id = p.id
            WHERE pi.instance_id = $1
          `;
        const dependentPropsResult = await client.query(dependentPropsQuery, [
          dependentId,
        ]);
        console.log(
          `DEBUG: -> Fetched ${dependentPropsResult.rowCount} properties for dependent ${dependentId}.`,
        );

        dependentProperties = dependentPropsResult.rows.map((prop) => ({
          property_key: prop.property_key,
          value: getPropertyValue(prop),
        }));

        console.log(
          `DEBUG: -> Dependent ${dependentId} properties for name search:`,
          JSON.stringify(dependentProperties),
        );

        computedDependentName = findDisplayNameInProps(dependentProperties);

        console.log(
          `DEBUG: -> Result of findDisplayNameInProps for dependent ${dependentId}:`,
          computedDependentName,
        );
      } else {
        console.log(
          `DEBUG: -> Skipping name lookup for link ${link.link_id} due to missing dependentId.`,
        );
      }

      // Structure the output to match expected fields in InstanceViewPage
      downstreamInstancesWithNames.push({
        link_id: link.link_id,
        dependency_rule_id: link.dependency_rule_id,
        dependent_instance_id: link.dependent_instance_id,
        dependent_elementum_id: link.dependent_elementum_id,
        dependent_elementum_name: link.dependent_elementum_name,
        dependent_computed_display_name: computedDependentName,
        // Add other fields from dep_inst if needed (e.g., status)
      });
    }

    console.log(
      `DEBUG: instanceService - Returning ${downstreamInstancesWithNames.length} downstream instances with computed names.`,
    );
    return downstreamInstancesWithNames;
  } catch (error) {
    console.error(
      `Error fetching direct downstream instances for antecedent ${antecedentInstanceId}:`,
      error,
    );
    throw error;
  } finally {
    if (client) {
      client.release();
    }
  }
};

/**
 * NEW: Fetches all instance dependency link records directly.
 * @returns {Promise<Array>} Array of all instance_dependency rows.
 */
export const getAllInstanceDependencyLinks = async () => {
  console.log("DEBUG: instanceService - getAllInstanceDependencyLinks called");
  try {
    const query = `
      SELECT 
        id, 
        antecedent_instance_id, 
        dependent_instance_id, 
        dependency_rule_id,
        created_at
      FROM 
        instance_dependency
      ORDER BY created_at DESC; -- Optional ordering
    `;
    const result = await db.query(query);
    console.log(
      `DEBUG: instanceService - Fetched ${result.rows.length} raw instance_dependency links.`,
    );
    // No transformation needed here, returning raw rows as DataPatternResolver expects property names
    return result.rows;
  } catch (error) {
    console.error("Error fetching all instance dependency links:", error);
    throw error;
  }
};

/**
 * Pure M-System graph lookup: finds COMPOSITE instances of `compositeElementumId`
 * that link to ALL specified `antecedentInstanceIds` via `instance_dependency`.
 * Also returns `observedCount` (count of composite instances touching ANY of those antecedents)
 * so callers can distinguish "no membership record exists in observed graph" from "cold-start unsynced".
 */
export const findCompositeInstancesByAntecedents = async (
  compositeElementumId,
  antecedentInstanceIds = [],
) => {
  const uniqueIds = Array.from(
    new Set(
      (Array.isArray(antecedentInstanceIds) ? antecedentInstanceIds : []).filter(Boolean),
    ),
  );
  if (!compositeElementumId || uniqueIds.length === 0) {
    return { matches: [], observedCount: 0 };
  }
  const client = await db.getClient();
  try {
    const obsRes = await client.query(
      `
        SELECT COUNT(DISTINCT ci.id)::int AS cnt
        FROM elementum_instance ci
        JOIN instance_dependency idp ON idp.dependent_instance_id = ci.id
        WHERE ci.elementum_id = $1
          AND idp.antecedent_instance_id = ANY($2::uuid[])
      `,
      [compositeElementumId, uniqueIds],
    );
    const observedCount = Number(obsRes.rows[0]?.cnt || 0);
    if (observedCount === 0) {
      return { matches: [], observedCount: 0 };
    }
    const matchRes = await client.query(
      `
        SELECT ci.id
        FROM elementum_instance ci
        JOIN instance_dependency idp ON idp.dependent_instance_id = ci.id
        WHERE ci.elementum_id = $1
          AND idp.antecedent_instance_id = ANY($2::uuid[])
        GROUP BY ci.id
        HAVING COUNT(DISTINCT idp.antecedent_instance_id) = $3
      `,
      [compositeElementumId, uniqueIds, uniqueIds.length],
    );
    return {
      matches: matchRes.rows.map((r) => r.id),
      observedCount,
    };
  } finally {
    client.release();
  }
};

/**
 * Domain-independent atomic multi-instance transaction with deterministic row locking
 * and optimistic concurrency Compare-And-Swap (`expectedProperties`).
 *
 * Each operation in `operations`:
 *   - `{ op: "create", ref?: string, instanceData: {...}, options?: {...} }`
 *   - `{ op: "update", id: string, properties: {...}|[...], options?: { expectedProperties?: {...}, dependency_links?: [...], ... } }`
 *   - `{ op: "delete", id: string }`
 */
export const commitInstanceBatch = async (operations = []) => {
  if (!Array.isArray(operations) || operations.length === 0) {
    return { committed: true, results: [], refs: {} };
  }
  const client = await db.getClient();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;

    // Lock all existing target instances in deterministic UUID sort order to prevent deadlocks
    const lockIds = Array.from(
      new Set(
        operations
          .filter((o) => o && (o.op === "update" || o.op === "delete") && o.id && !String(o.id).startsWith("@"))
          .map((o) => String(o.id)),
      ),
    ).sort();
    if (lockIds.length > 0) {
      await client.query(
        `SELECT id FROM elementum_instance WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
        [lockIds],
      );
    }

    const refs = {};
    const resolveRef = (raw) => {
      if (typeof raw !== "string") return raw;
      if (raw.startsWith("@") && refs[raw.slice(1)]) return refs[raw.slice(1)];
      if (refs[raw]) return refs[raw];
      return raw;
    };

    const results = [];
    for (let idx = 0; idx < operations.length; idx++) {
      const item = operations[idx] || {};
      const opType = String(item.op || "").toLowerCase();

      if (opType === "create") {
        const instData = { ...(item.instanceData || {}) };
        if (Array.isArray(instData.dependency_links)) {
          instData.dependency_links = instData.dependency_links.map((l) =>
            l && l.antecedent_instance_id
              ? { ...l, antecedent_instance_id: resolveRef(l.antecedent_instance_id) }
              : l,
          );
        }
        const created = await createInstanceData(instData, {
          ...(item.options || {}),
          txClient: client,
        });
        if (item.ref && created?.id) {
          refs[item.ref] = created.id;
        }
        results.push({ index: idx, op: "create", ref: item.ref || null, id: created?.id, result: created });
      } else if (opType === "update") {
        const targetId = resolveRef(item.id);
        const updOpts = { ...(item.options || {}), txClient: client };
        if (Array.isArray(updOpts.dependency_links)) {
          updOpts.dependency_links = updOpts.dependency_links.map((l) =>
            l && l.antecedent_instance_id
              ? { ...l, antecedent_instance_id: resolveRef(l.antecedent_instance_id) }
              : l,
          );
        }
        const updated = await updateInstanceProperties(targetId, item.properties || {}, updOpts);
        results.push({ index: idx, op: "update", id: targetId, result: updated });
      } else if (opType === "delete") {
        const targetId = resolveRef(item.id);
        // Check RESTRICT dependents inside the same transaction before deleting
        const restrictCheck = await client.query(
          `
            SELECT idp.dependent_instance_id, d.propagation, e.name AS dependent_elem_name
            FROM instance_dependency idp
            JOIN dependency d ON d.id = idp.dependency_rule_id
            JOIN elementum_instance di ON di.id = idp.dependent_instance_id
            JOIN elementum e ON e.id = di.elementum_id
            WHERE idp.antecedent_instance_id = $1
          `,
          [targetId],
        );
        const blocking = restrictCheck.rows.filter(
          (r) => String(r.propagation || "RESTRICT").toUpperCase() === "RESTRICT",
        );
        if (blocking.length > 0) {
          throw new InstanceValidationError({
            isValid: false,
            fieldErrors: { _dependencies: `RESTRICT dependents block deletion of ${targetId}` },
            errors: [
              {
                field: "_dependencies",
                message: `Cannot delete ${targetId}: ${blocking.length} RESTRICT dependent(s) exist (${blocking.map((b) => `${b.dependent_elem_name}:${b.dependent_instance_id}`).join(", ")})`,
                source: "dependency_restrict",
              },
            ],
          });
        }
        await client.query(
          `DELETE FROM instance_dependency WHERE dependent_instance_id = $1 OR antecedent_instance_id = $1`,
          [targetId],
        );
        await client.query(`DELETE FROM property_instance WHERE instance_id = $1`, [targetId]);
        await client.query(`DELETE FROM elementum_instance WHERE id = $1`, [targetId]);
        results.push({ index: idx, op: "delete", id: targetId, deleted: true });
      } else {
        throw new Error(`Unsupported commitInstanceBatch op '${item.op}' at index ${idx}`);
      }
    }

    await client.query("COMMIT");
    inTransaction = false;
    return { committed: true, results, refs };
  } catch (error) {
    if (inTransaction) {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
  }
};

