const NON_BLOCKING_PREDICATE_TYPES = new Set([
  "TRIGGER",
  "CONDITION",
  "CONSTRAINT",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function getFirstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }

  return undefined;
}

function getFirstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") {
      return value;
    }
  }

  return undefined;
}

function getFirstNumber(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }

  return undefined;
}

function normalizeEnumValues(...sources) {
  for (const source of sources) {
    if (Array.isArray(source)) {
      const values = source
        .map((value) => String(value).trim())
        .filter(Boolean);
      if (values.length > 0) {
        return values;
      }
    }

    if (typeof source === "string" && source.includes("|")) {
      const values = source
        .split("|")
        .map((value) => value.trim())
        .filter(Boolean);
      if (values.length > 0) {
        return values;
      }
    }
  }

  return [];
}

function formatFieldLabel(key) {
  return String(key || "This field")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function normalizeInputType(...values) {
  const raw = getFirstString(...values);
  if (!raw) return "";

  const normalized = raw.toLowerCase();

  if (["text", "string", "color", "color-picker"].includes(normalized)) {
    return "text";
  }

  if (
    [
      "textarea",
      "longtext",
      "long_text",
      "multiline",
      "multi-line",
      "text_area",
    ].includes(normalized)
  ) {
    return "textarea";
  }

  if (
    [
      "select",
      "dropdown",
      "enum",
      "radio",
      "multi-select",
      "multiselect",
      "multi_select",
    ].includes(normalized)
  ) {
    return "select";
  }

  if (["checkbox", "boolean", "bool", "toggle", "switch"].includes(normalized)) {
    return "checkbox";
  }

  if (["email", "e-mail"].includes(normalized)) {
    return "email";
  }

  if (["phone", "tel", "telephone", "mobile"].includes(normalized)) {
    return "tel";
  }

  if (["currency", "money", "amount", "price"].includes(normalized)) {
    return "currency";
  }

  if (
    [
      "number",
      "numeric",
      "integer",
      "int",
      "float",
      "decimal",
      "percent",
      "percentage",
      "range",
      "range-slider",
      "range_slider",
    ].includes(normalized)
  ) {
    return "number";
  }

  if (["date"].includes(normalized)) {
    return "date";
  }

  if (
    ["datetime", "datetime-local", "date_time", "date-time", "timestamp"].includes(
      normalized,
    )
  ) {
    return "datetime-local";
  }

  if (["time"].includes(normalized)) {
    return "time";
  }

  if (["url", "website", "link", "uri"].includes(normalized)) {
    return "url";
  }

  if (["reference"].includes(normalized)) {
    return "reference";
  }

  if (["file", "upload", "file-upload", "file_upload"].includes(normalized)) {
    return "file";
  }

  return normalized;
}

function hasMeaningfulValue(value, options = {}) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "boolean") return options.fieldPresent || value;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

function parseNumericValue(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : Number.NaN;
  }

  const normalized = String(value || "")
    .trim()
    .replace(/,/g, "");
  if (!normalized) return Number.NaN;

  return Number.parseFloat(normalized);
}

function isDateValue(value) {
  if (!value) return false;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value !== "string") return false;

  return (
    /^\d{4}-\d{2}-\d{2}/.test(value) ||
    /^\d{2}\/\d{2}\/\d{4}/.test(value) ||
    /^\d{2}-\d{2}-\d{4}/.test(value)
  );
}

function normalizeValidationRules(fieldConfig, property) {
  const configRules = isPlainObject(fieldConfig?.validationRules)
    ? fieldConfig.validationRules
    : {};
  const dbRules = isPlainObject(property?.validation_rules)
    ? property.validation_rules
    : {};

  const enumValues = normalizeEnumValues(
    configRules.enumValues,
    configRules.enum,
    configRules.enum_values,
    configRules.allowedValues,
    dbRules.enumValues,
    dbRules.enum,
    dbRules.enum_values,
    dbRules.allowedValues,
  );

  return {
    required: getFirstBoolean(
      configRules.required,
      fieldConfig?.required,
      dbRules.required,
      property?.required,
    ),
    pattern: getFirstString(configRules.pattern, dbRules.pattern),
    format: getFirstString(configRules.format, dbRules.format, fieldConfig?.format),
    minLength: getFirstNumber(
      configRules.minLength,
      configRules.min_length,
      dbRules.minLength,
      dbRules.min_length,
      property?.min_length,
    ),
    maxLength: getFirstNumber(
      configRules.maxLength,
      configRules.max_length,
      dbRules.maxLength,
      dbRules.max_length,
      property?.max_length,
    ),
    min: getFirstNumber(
      configRules.min,
      configRules.minimum,
      configRules.min_value,
      dbRules.min,
      dbRules.minimum,
      dbRules.min_value,
      property?.min_value,
    ),
    max: getFirstNumber(
      configRules.max,
      configRules.maximum,
      configRules.max_value,
      dbRules.max,
      dbRules.maximum,
      dbRules.max_value,
      property?.max_value,
    ),
    enumValues,
    errorMessage: getFirstString(
      configRules.errorMessage,
      dbRules.errorMessage,
      configRules.message,
      dbRules.message,
    ),
    requiredMessage: getFirstString(
      configRules.requiredMessage,
      dbRules.requiredMessage,
    ),
    patternMessage: getFirstString(
      configRules.patternMessage,
      dbRules.patternMessage,
    ),
    enumMessage: getFirstString(configRules.enumMessage, dbRules.enumMessage),
    minLengthMessage: getFirstString(
      configRules.minLengthMessage,
      dbRules.minLengthMessage,
    ),
    maxLengthMessage: getFirstString(
      configRules.maxLengthMessage,
      dbRules.maxLengthMessage,
    ),
    minMessage: getFirstString(configRules.minMessage, dbRules.minMessage),
    maxMessage: getFirstString(configRules.maxMessage, dbRules.maxMessage),
  };
}

function buildFieldDefinition(entity, property) {
  const fieldConfig = isPlainObject(entity?.instance_schema?.properties)
    ? entity.instance_schema.properties[property.key]
    : undefined;
  const rules = normalizeValidationRules(fieldConfig, property);

  return {
    key: property.key,
    label:
      fieldConfig?.displayLabel ||
      fieldConfig?.label ||
      formatFieldLabel(property.key),
    type: property?.value_type,
    valueType: property?.value_type,
    subType: property?.sub_type,
    uiHint: fieldConfig?.uiHint,
    format: fieldConfig?.format || rules.format || property?.sub_type,
    hidden: Boolean(fieldConfig?.hidden),
    readonly: Boolean(fieldConfig?.readonly),
    required: Boolean(
      rules.required ?? fieldConfig?.required ?? property?.required ?? false,
    ),
    validationRules: rules,
  };
}

function validateByInputType(inputType, value, label) {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) return "";

  switch (inputType) {
    case "email": {
      const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      return emailPattern.test(normalizedValue)
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    }
    case "tel": {
      const phonePattern = /^[+]?[0-9\s().-]{7,}$/;
      return phonePattern.test(normalizedValue)
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    }
    case "url": {
      try {
        const parsed = new URL(normalizedValue);
        return parsed.protocol === "http:" || parsed.protocol === "https:"
          ? ""
          : `Please enter a valid ${label.toLowerCase()}`;
      } catch {
        return `Please enter a valid ${label.toLowerCase()}`;
      }
    }
    case "number":
    case "currency":
      return Number.isFinite(parseNumericValue(normalizedValue))
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    case "date":
      return /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(
        normalizedValue,
      ) && !Number.isNaN(new Date(normalizedValue).getTime())
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    case "datetime-local":
      return !Number.isNaN(new Date(normalizedValue).getTime())
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    case "time":
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(normalizedValue)
        ? ""
        : `Please enter a valid ${label.toLowerCase()}`;
    default:
      return "";
  }
}

function validateFieldDefinition(definition, value, options = {}) {
  const rules = definition.validationRules || {};
  const label = definition.label || formatFieldLabel(definition.key);
  const inputType = normalizeInputType(
    definition.uiHint,
    definition.format,
    definition.subType,
    definition.type,
    definition.valueType,
  );

  if ((definition.hidden || definition.readonly) && !options.fieldPresent) {
    return "";
  }

  if (definition.required && !hasMeaningfulValue(value, options)) {
    return (
      rules.requiredMessage ||
      rules.errorMessage ||
      `${label} is required`
    );
  }

  if (!hasMeaningfulValue(value, options)) {
    return "";
  }

  if (Array.isArray(rules.enumValues) && rules.enumValues.length > 0) {
    const allowedValues = new Set(
      rules.enumValues
        .map((entry) => String(entry).trim())
        .filter(Boolean),
    );
    const isValidSelection = Array.isArray(value)
      ? value.every((entry) => allowedValues.has(String(entry).trim()))
      : allowedValues.has(String(value).trim());

    if (!isValidSelection) {
      return (
        rules.enumMessage ||
        rules.errorMessage ||
        `Please select a valid ${label.toLowerCase()}`
      );
    }
  }

  const inputTypeError = validateByInputType(inputType, value, label);
  if (inputTypeError) {
    return (
      rules.patternMessage || rules.errorMessage || inputTypeError
    );
  }

  if (rules.pattern) {
    try {
      const pattern = new RegExp(String(rules.pattern));
      if (!pattern.test(String(value))) {
        return (
          rules.patternMessage ||
          rules.errorMessage ||
          `Please enter a valid ${label.toLowerCase()}`
        );
      }
    } catch (error) {
      console.warn("[instanceValidation] Invalid regex pattern:", {
        fieldKey: definition.key,
        pattern: rules.pattern,
        error,
      });
    }
  }

  if (typeof value === "string") {
    if (
      typeof rules.minLength === "number" &&
      value.length < rules.minLength
    ) {
      return (
        rules.minLengthMessage ||
        rules.errorMessage ||
        `${label} must be at least ${rules.minLength} characters`
      );
    }

    if (
      typeof rules.maxLength === "number" &&
      value.length > rules.maxLength
    ) {
      return (
        rules.maxLengthMessage ||
        rules.errorMessage ||
        `${label} must be ${rules.maxLength} characters or fewer`
      );
    }
  }

  if (Array.isArray(value)) {
    if (
      typeof rules.minLength === "number" &&
      value.length < rules.minLength
    ) {
      return (
        rules.minLengthMessage ||
        rules.errorMessage ||
        `${label} must include at least ${rules.minLength} selection${
          rules.minLength === 1 ? "" : "s"
        }`
      );
    }

    if (
      typeof rules.maxLength === "number" &&
      value.length > rules.maxLength
    ) {
      return (
        rules.maxLengthMessage ||
        rules.errorMessage ||
        `${label} must include ${rules.maxLength} selection${
          rules.maxLength === 1 ? "" : "s"
        } or fewer`
      );
    }
  }

  const numericValue = parseNumericValue(value);
  if (Number.isFinite(numericValue)) {
    if (typeof rules.min === "number" && numericValue < rules.min) {
      return (
        rules.minMessage ||
        rules.errorMessage ||
        `${label} must be at least ${rules.min}`
      );
    }

    if (typeof rules.max === "number" && numericValue > rules.max) {
      return (
        rules.maxMessage ||
        rules.errorMessage ||
        `${label} must be ${rules.max} or less`
      );
    }
  }

  return "";
}

function looksLikeUuid(value) {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  );
}

function resolveOperandFieldKey(operand, propertyMaps) {
  if (typeof operand !== "string") {
    return undefined;
  }

  const normalizedOperand = operand.startsWith("@") ? operand.slice(1) : operand;

  if (propertyMaps.byId.has(normalizedOperand)) {
    return propertyMaps.byId.get(normalizedOperand)?.key;
  }

  if (normalizedOperand.includes(".")) {
    return normalizedOperand.split(".").pop();
  }

  return normalizedOperand;
}

function resolveOperandValue(operand, context) {
  if (operand === "TODAY" || operand === "NOW") {
    return new Date().toISOString().split("T")[0];
  }

  if (typeof operand !== "string") {
    return operand;
  }

  const fieldKey = resolveOperandFieldKey(operand, context.propertyMaps);
  if (fieldKey && Object.prototype.hasOwnProperty.call(context.fieldValues, fieldKey)) {
    return context.fieldValues[fieldKey];
  }

  if (looksLikeUuid(operand) && context.propertyMaps.byId.has(operand)) {
    const property = context.propertyMaps.byId.get(operand);
    if (property) {
      return context.fieldValues[property.key];
    }
  }

  return operand;
}

function evaluatePredicate(validation, context) {
  const predicate = validation?.predicate || validation;
  if (!predicate) {
    return { passed: true };
  }

  if (NON_BLOCKING_PREDICATE_TYPES.has(String(predicate.type || "").toUpperCase())) {
    return { passed: true };
  }

  const leftKey = resolveOperandFieldKey(predicate.left_operand, context.propertyMaps);
  if (!leftKey) {
    return { passed: true };
  }

  const leftValue = context.fieldValues[leftKey];
  const leftPresent = Object.prototype.hasOwnProperty.call(
    context.fieldPresence,
    leftKey,
  )
    ? Boolean(context.fieldPresence[leftKey])
    : Object.prototype.hasOwnProperty.call(context.fieldValues, leftKey);
  const rightValue = resolveOperandValue(predicate.right_operand, context);
  const operator = String(predicate.operator || "").toUpperCase();

  if (
    !leftPresent &&
    !["NOT_EQUALS", "IS_NOT_NULL", "IS_NULL"].includes(operator)
  ) {
    return { passed: true };
  }

  switch (operator) {
    case "EQUALS": {
      if (typeof rightValue === "string") {
        const cleanedUniqueToken = rightValue
          .trim()
          .replace(/^['"]+|['"]+$/g, "")
          .toUpperCase();
        if (
          cleanedUniqueToken === "@UNIQUE" ||
          cleanedUniqueToken === "@UNIQUE_PER_VERSION"
        ) {
          // Database-enforced uniqueness is verified transactionally against property_instance in instanceService.js
          return { passed: true };
        }
      }
      if (typeof rightValue === "string" && rightValue.includes("|")) {
        const allowedValues = rightValue
          .split("|")
          .map((value) => value.trim())
          .filter(Boolean);
        return { passed: allowedValues.includes(String(leftValue)) };
      }

      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return {
          passed:
            new Date(leftValue).getTime() === new Date(rightValue).getTime(),
        };
      }

      if (typeof leftValue === "boolean" || typeof rightValue === "boolean") {
        const toBoolStr = (v) =>
          v === true || v === 1 || String(v).toLowerCase() === "true"
            ? "true"
            : v === false || v === 0 || String(v).toLowerCase() === "false"
              ? "false"
              : String(v);
        return { passed: toBoolStr(leftValue) === toBoolStr(rightValue) };
      }

      return { passed: leftValue == rightValue };
    }
    case "NOT_EQUALS":
      if (rightValue === null || rightValue === "null") {
        return {
          passed: hasMeaningfulValue(leftValue, { fieldPresent: leftPresent }),
        };
      }
      if (typeof leftValue === "boolean" || typeof rightValue === "boolean") {
        const toBoolStr = (v) =>
          v === true || v === 1 || String(v).toLowerCase() === "true"
            ? "true"
            : v === false || v === 0 || String(v).toLowerCase() === "false"
              ? "false"
              : String(v);
        return { passed: toBoolStr(leftValue) !== toBoolStr(rightValue) };
      }
      return { passed: leftValue != rightValue };
    case "GREATER_THAN": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) > new Date(rightValue) };
      }
      const leftNum = parseNumericValue(leftValue);
      const rightNum = parseNumericValue(rightValue);
      if (!Number.isFinite(leftNum) && typeof leftValue === "string" && Number.isFinite(rightNum)) {
        return { passed: leftValue.length > rightNum };
      }
      return { passed: Number.isFinite(leftNum) && leftNum > rightNum };
    }
    case "LESS_THAN": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) < new Date(rightValue) };
      }
      const leftNum = parseNumericValue(leftValue);
      const rightNum = parseNumericValue(rightValue);
      if (!Number.isFinite(leftNum) && typeof leftValue === "string" && Number.isFinite(rightNum)) {
        return { passed: leftValue.length < rightNum };
      }
      return { passed: Number.isFinite(leftNum) && leftNum < rightNum };
    }
    case "GREATER_THAN_OR_EQUAL":
    case "PROP_GTE_PROP": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) >= new Date(rightValue) };
      }
      const leftNum = parseNumericValue(leftValue);
      const rightNum = parseNumericValue(rightValue);
      if (!Number.isFinite(leftNum) && typeof leftValue === "string" && Number.isFinite(rightNum)) {
        return { passed: leftValue.length >= rightNum };
      }
      return { passed: Number.isFinite(leftNum) && leftNum >= rightNum };
    }
    case "LESS_THAN_OR_EQUAL":
    case "PROP_LTE_PROP": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) <= new Date(rightValue) };
      }
      const leftNum = parseNumericValue(leftValue);
      const rightNum = parseNumericValue(rightValue);
      if (!Number.isFinite(leftNum) && typeof leftValue === "string" && Number.isFinite(rightNum)) {
        return { passed: leftValue.length <= rightNum };
      }
      return { passed: Number.isFinite(leftNum) && leftNum <= rightNum };
    }
    case "PROP_EQ_PROP":
      return { passed: leftValue == rightValue };
    case "PROP_NEQ_PROP":
      return { passed: leftValue != rightValue };
    case "PROP_GT_PROP": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) > new Date(rightValue) };
      }
      return {
        passed:
          Number.isFinite(parseNumericValue(leftValue)) &&
          parseNumericValue(leftValue) > parseNumericValue(rightValue),
      };
    }
    case "PROP_LT_PROP": {
      if (isDateValue(leftValue) && isDateValue(rightValue)) {
        return { passed: new Date(leftValue) < new Date(rightValue) };
      }
      return {
        passed:
          Number.isFinite(parseNumericValue(leftValue)) &&
          parseNumericValue(leftValue) < parseNumericValue(rightValue),
      };
    }
    case "IN": {
      const allowedValues = Array.isArray(rightValue)
        ? rightValue.map((v) => String(v).trim()).filter(Boolean)
        : String(rightValue || "")
            .split(/[|,]/)
            .map((v) => v.trim())
            .filter(Boolean);
      if (allowedValues.length === 0) return { passed: true };
      const leftStr = String(leftValue ?? "").trim();
      return {
        passed: allowedValues.some((v) => v.toLowerCase() === leftStr.toLowerCase()),
      };
    }
    case "CONTAINS":
      return { passed: String(leftValue || "").includes(String(rightValue || "")) };
    case "NOT_CONTAINS":
      return {
        passed: !String(leftValue || "").includes(String(rightValue || "")),
      };
    case "STARTS_WITH":
      return {
        passed: String(leftValue || "").startsWith(String(rightValue || "")),
      };
    case "ENDS_WITH":
      return {
        passed: String(leftValue || "").endsWith(String(rightValue || "")),
      };
    case "MATCHES_PATTERN":
    case "REGEX": {
      try {
        return {
          passed: new RegExp(String(rightValue || "")).test(String(leftValue || "")),
        };
      } catch {
        return { passed: true };
      }
    }
    case "IS_NULL":
      return {
        passed: !hasMeaningfulValue(leftValue, { fieldPresent: leftPresent }),
      };
    case "IS_NOT_NULL":
      return {
        passed: hasMeaningfulValue(leftValue, { fieldPresent: leftPresent }),
      };
    default:
      return { passed: true };
  }
}

export function validateEntityInput({
  entity,
  properties = [],
  validations = [],
  fieldValues = {},
  fieldPresence = {},
  skipMissingRequired = false,
  acceptedInputKeys = null,
}) {
  const fieldErrors = {};
  const errors = [];
  const acceptedSet = Array.isArray(acceptedInputKeys)
    ? new Set(acceptedInputKeys)
    : null;
  const propertyMaps = {
    byId: new Map(properties.map((property) => [property.id, property])),
    byKey: new Map(properties.map((property) => [property.key, property])),
  };
  const definitions = properties.map((property) => buildFieldDefinition(entity, property));

  for (const definition of definitions) {
    const fieldPresent = Object.prototype.hasOwnProperty.call(
      fieldPresence,
      definition.key,
    )
      ? Boolean(fieldPresence[definition.key])
      : Object.prototype.hasOwnProperty.call(fieldValues, definition.key);
    if (
      skipMissingRequired &&
      !fieldPresent &&
      (!acceptedSet || !acceptedSet.has(definition.key))
    ) {
      continue;
    }
    const message = validateFieldDefinition(
      definition,
      fieldValues[definition.key],
      { fieldPresent },
    );

    if (!message) {
      continue;
    }

    fieldErrors[definition.key] = message;
    errors.push({
      field: definition.key,
      label: definition.label,
      message,
      source: "field",
    });
  }

  const predicateContext = {
    propertyMaps,
    fieldValues,
    fieldPresence,
  };

  // Multiple EQUALS validations on the same left_operand are mutually exclusive under AND;
  // evaluate them generically as an OR enum group (passes if any EQUALS predicate for that field passes).
  const equalsGroups = new Map();
  const singleValidations = [];
  for (const validation of validations) {
    const pred = validation?.predicate || validation;
    const pType = String(pred?.type || validation?.type || "VALIDATION").toUpperCase();
    const op = String(pred?.operator || "").toUpperCase();
    const left = pred?.left_operand;
    if (
      !NON_BLOCKING_PREDICATE_TYPES.has(pType) &&
      op === "EQUALS" &&
      left &&
      !pred?.logic_operator &&
      pred?.right_operand !== null &&
      pred?.right_operand !== "null"
    ) {
      if (!equalsGroups.has(left)) equalsGroups.set(left, []);
      equalsGroups.get(left).push(validation);
    } else {
      singleValidations.push(validation);
    }
  }

  for (const group of equalsGroups.values()) {
    if (group.length === 1) {
      singleValidations.push(group[0]);
      continue;
    }
    const first = group[0];
    const pred = first?.predicate || first;
    const fieldKey =
      resolveOperandFieldKey(pred?.left_operand, propertyMaps) || "_form";
    if (skipMissingRequired && fieldKey !== "_form") {
      const fieldPresent = Object.prototype.hasOwnProperty.call(
        fieldPresence,
        fieldKey,
      )
        ? Boolean(fieldPresence[fieldKey])
        : Object.prototype.hasOwnProperty.call(fieldValues, fieldKey);
      if (!fieldPresent && (!acceptedSet || !acceptedSet.has(fieldKey))) {
        continue;
      }
    }
    const anyPassed = group.some(
      (v) => evaluatePredicate(v, predicateContext).passed,
    );
    if (anyPassed) continue;
    const message =
      first?.error_message || first?.message || `Validation failed for ${fieldKey}`;
    if (!fieldErrors[fieldKey]) {
      fieldErrors[fieldKey] = message;
    }
    errors.push({
      field: fieldKey,
      label: fieldKey === "_form" ? "Form" : formatFieldLabel(fieldKey),
      message,
      source: "predicate",
    });
  }

  for (const validation of singleValidations) {
    const predicate = validation?.predicate || validation;
    const fieldKey =
      resolveOperandFieldKey(predicate?.left_operand, propertyMaps) || "_form";
    if (skipMissingRequired && fieldKey !== "_form") {
      const fieldPresent = Object.prototype.hasOwnProperty.call(
        fieldPresence,
        fieldKey,
      )
        ? Boolean(fieldPresence[fieldKey])
        : Object.prototype.hasOwnProperty.call(fieldValues, fieldKey);
      // Skip ALL predicates (null-checks, regex, range, enum) on absent fields that are not
      // required/accepted by this operation (e.g. server-generated IDs or omitted optional fields).
      if (!fieldPresent && (!acceptedSet || !acceptedSet.has(fieldKey))) {
        continue;
      }
    }

    const result = evaluatePredicate(validation, predicateContext);
    if (result.passed) {
      continue;
    }

    const message =
      validation?.error_message ||
      validation?.message ||
      `Validation failed for ${fieldKey}`;

    if (!fieldErrors[fieldKey]) {
      fieldErrors[fieldKey] = message;
    }

    errors.push({
      field: fieldKey,
      label: fieldKey === "_form" ? "Form" : formatFieldLabel(fieldKey),
      message,
      source: "predicate",
    });
  }

  return {
    isValid: errors.length === 0,
    fieldErrors,
    errors,
  };
}

export class InstanceValidationError extends Error {
  constructor(validationResult, message = "Validation failed") {
    const firstErrorMessage =
      validationResult?.errors?.[0]?.message ||
      validationResult?.errors?.[0] ||
      message;
    super(firstErrorMessage);
    this.name = "InstanceValidationError";
    this.statusCode = 422;
    this.code = "VALIDATION_FAILED";
    this.fieldErrors = validationResult?.fieldErrors || {};
    this.errors = validationResult?.errors || [];
  }
}
