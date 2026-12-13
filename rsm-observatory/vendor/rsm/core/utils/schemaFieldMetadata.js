// @ts-nocheck

const SYSTEM_MANAGED_FIELD_KEYS = new Set([
  "id",
  "created_at",
  "updated_at",
  "uuid",
  "elementum_id",
  "computed_display_name",
]);

const SYSTEM_MANAGED_PREFIXES = ["computed_", "system_", "auto_"];
const ACTIVE_FLAG_KEYS = new Set([
  "is_active",
  "active",
  "enabled",
  "is_enabled",
]);
const DEFAULT_CARD_HIDDEN_FIELDS = [
  "id",
  "created_at",
  "updated_at",
  "uuid",
  "elementum_id",
  "computed_display_name",
];
const SMARTFORM_SUPPORTED_UI_HINTS = Object.freeze([
  "text",
  "textarea",
  "email",
  "tel",
  "url",
  "search",
  "number",
  "currency",
  "checkbox",
  "radio",
  "date",
  "datetime-local",
  "time",
  "select",
  "multi_select",
  "reference_selector",
  "color-picker",
  "range-slider",
  "field_splitter",
  "file",
]);

export function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function getFirstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }

  return undefined;
}

export function getFirstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") {
      return value;
    }
  }

  return undefined;
}

export function getFirstNumber(...values) {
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

export function getFirstStepValue(...values) {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }

    if (typeof value === "string" && value.trim() !== "") {
      const trimmed = value.trim();
      if (trimmed.toLowerCase() === "any") {
        return "any";
      }

      const parsed = Number.parseFloat(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }

  return undefined;
}

function getFirstAcceptValue(...values) {
  for (const value of values) {
    if (Array.isArray(value)) {
      const normalized = value
        .map((item) => String(item || "").trim())
        .filter(Boolean)
        .join(",");
      if (normalized) return normalized;
    }

    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
  }

  return undefined;
}

export function normalizeFieldLookupKey(value) {
  return String(value || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s\-/.]+/g, "_")
    .replace(/_+/g, "_")
    .toLowerCase();
}

export function getDependencySelectorFieldKey(entityName) {
  const base = normalizeFieldLookupKey(entityName);
  return base ? `${base}_id` : "";
}

export function getDependencySelectorFieldCandidates(entityName) {
  const base = normalizeFieldLookupKey(entityName);
  if (!base) return new Set();

  return new Set([
    base,
    `${base}_id`,
    `${base}_ref`,
    `${base}_uuid`,
    `${base}_instance_id`,
  ]);
}

function getDependencyRelationshipEntityType(relationship) {
  return getFirstString(
    relationship?.entityType,
    relationship?.elementumName,
    relationship?.antecedent_name,
    relationship?.name,
    relationship?.label,
  );
}

function getDependencyRelationshipRequired(relationship) {
  return Boolean(
    getFirstBoolean(
      relationship?.required,
      relationship?.isRequired,
      relationship?.mandatory,
      relationship?.is_mandatory,
      relationship?.mustExist,
    ),
  );
}

function getDependencyRelationshipFieldKey(relationship, entityType) {
  const explicitFieldKey = getFirstString(
    relationship?.fieldKey,
    relationship?.propertyKey,
    relationship?.selectorKey,
    relationship?.referenceFieldKey,
    relationship?.formFieldKey,
  );

  if (explicitFieldKey) {
    return explicitFieldKey;
  }

  return getDependencySelectorFieldKey(entityType);
}

export function getRequiredDependencySelectors(entity) {
  const inverseRelationships = Array.isArray(
    entity?.instance_schema?.dependencies?.relationships?.inverse,
  )
    ? entity.instance_schema.dependencies.relationships.inverse
    : [];
  const selectors = [];
  const seenEntityTypes = new Set();

  for (const relationship of inverseRelationships) {
    if (!getDependencyRelationshipRequired(relationship)) {
      continue;
    }

    const entityType = getDependencyRelationshipEntityType(relationship);
    const normalizedEntityType = normalizeFieldLookupKey(entityType);
    if (!normalizedEntityType || seenEntityTypes.has(normalizedEntityType)) {
      continue;
    }

    seenEntityTypes.add(normalizedEntityType);

    const fieldKey = getDependencyRelationshipFieldKey(
      relationship,
      entityType,
    );
    const fieldKeys = new Set();
    if (fieldKey) {
      fieldKeys.add(normalizeFieldLookupKey(fieldKey));
    }
    getDependencySelectorFieldCandidates(entityType).forEach((candidate) => {
      fieldKeys.add(normalizeFieldLookupKey(candidate));
    });

    selectors.push({
      entityType,
      normalizedEntityType,
      label: getFirstString(relationship?.label, entityType) || entityType,
      fieldKey,
      fieldKeys: Array.from(fieldKeys).filter(Boolean),
    });
  }

  return selectors;
}

export function getRequiredDependencySelectorForField(
  entity,
  fieldKey,
  referenceEntityType,
) {
  const selectors = getRequiredDependencySelectors(entity);
  const normalizedFieldKey = normalizeFieldLookupKey(fieldKey);
  const normalizedReferenceEntityType =
    normalizeFieldLookupKey(referenceEntityType);

  if (normalizedReferenceEntityType) {
    const exactSelector = selectors.find(
      (selector) =>
        selector.normalizedEntityType === normalizedReferenceEntityType &&
        (!normalizedFieldKey ||
          selector.fieldKeys.includes(normalizedFieldKey)),
    );
    if (exactSelector) {
      return exactSelector;
    }
  }

  if (normalizedFieldKey) {
    return (
      selectors.find((selector) =>
        selector.fieldKeys.includes(normalizedFieldKey),
      ) || null
    );
  }

  return null;
}

export function isRequiredDependencySelectorField(
  entity,
  fieldKey,
  referenceEntityType,
) {
  return Boolean(
    getRequiredDependencySelectorForField(
      entity,
      fieldKey,
      referenceEntityType,
    ),
  );
}

export function inferDependencySelectorEntityType(fieldKey) {
  const normalized = normalizeFieldLookupKey(fieldKey).replace(
    /(_instance_id|_uuid|_ref|_id)$/i,
    "",
  );
  if (!normalized) return "";

  return normalized
    .split("_")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export function humanizeFieldKey(key) {
  return String(key || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\/]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function normalizeLabelForComparison(value) {
  return String(value || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-/]+/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const COMMON_SCHEMA_FIELD_ALIASES = Object.freeze({
  active: ["is_active", "active"],
  cost: ["cost_amount", "unit_cost", "cost_value"],
  name: ["name_or_title", "display_name", "name", "title"],
  price: ["unit_amount", "price_amount", "sale_price", "list_price"],
  unit_cost: ["cost_amount", "unit_cost", "cost_value"],
  variant_name: ["name_or_title", "display_name", "variant_name"],
});

function resolveSchemaFieldKeyAlias(
  requestedKey,
  schemaPropertyKeys = [],
  fieldConfigMap = {},
) {
  const rawKey = String(requestedKey || "").trim();
  if (!rawKey) {
    return "";
  }

  if (schemaPropertyKeys.includes(rawKey)) {
    return rawKey;
  }

  const normalizedRequested = normalizeFieldLookupKey(rawKey);
  const normalizedRequestedLabel = normalizeLabelForComparison(rawKey);
  const normalizedSchemaPairs = schemaPropertyKeys.map((fieldKey) => ({
    fieldKey,
    normalizedKey: normalizeFieldLookupKey(fieldKey),
    normalizedLabel: normalizeLabelForComparison(
      fieldConfigMap?.[fieldKey]?.displayLabel || fieldKey,
    ),
  }));

  const exactNormalizedMatch = normalizedSchemaPairs.find(
    (candidate) => candidate.normalizedKey === normalizedRequested,
  );
  if (exactNormalizedMatch) {
    return exactNormalizedMatch.fieldKey;
  }

  const labelMatch = normalizedSchemaPairs.find(
    (candidate) => candidate.normalizedLabel === normalizedRequestedLabel,
  );
  if (labelMatch) {
    return labelMatch.fieldKey;
  }

  const aliasCandidates =
    COMMON_SCHEMA_FIELD_ALIASES[normalizedRequested] || [];
  for (const alias of aliasCandidates) {
    const match = normalizedSchemaPairs.find(
      (candidate) => candidate.normalizedKey === normalizeFieldLookupKey(alias),
    );
    if (match) {
      return match.fieldKey;
    }
  }

  return "";
}

function normalizeFieldAliasForMessageMatch(value) {
  return normalizeLabelForComparison(value)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function compactFieldAlias(value) {
  return normalizeFieldAliasForMessageMatch(value).replace(/[^a-z0-9]/g, "");
}

const GENERIC_VALIDATION_FIELD_ALIASES = new Set([
  "id",
  "key",
  "code",
  "name",
  "type",
  "kind",
  "status",
  "state",
  "date",
  "time",
  "value",
  "amount",
  "total",
  "notes",
  "description",
  "active",
]);

function getValidationPropertyKey(property) {
  return getFirstString(
    property?.key,
    property?.name,
    property?.fieldKey,
    property?.property_key,
    property?.propertyKey,
  );
}

function getValidationPropertyAliases(property) {
  const key = getValidationPropertyKey(property);
  return Array.from(
    new Set(
      [
        key,
        property?.name,
        property?.label,
        property?.display_label,
        property?.displayLabel,
        property?.fieldLabel,
        key ? humanizeFieldKey(key) : undefined,
      ]
        .filter((value) => typeof value === "string" && value.trim() !== "")
        .map((value) => String(value).trim()),
    ),
  );
}

function messageMentionsFieldAlias(message, alias) {
  const normalizedAlias = normalizeFieldAliasForMessageMatch(alias);
  const compactAlias = compactFieldAlias(alias);

  if (
    normalizedAlias.length < 4 ||
    compactAlias.length < 4 ||
    GENERIC_VALIDATION_FIELD_ALIASES.has(normalizedAlias) ||
    GENERIC_VALIDATION_FIELD_ALIASES.has(compactAlias)
  ) {
    return false;
  }

  const normalizedMessage = ` ${normalizeFieldAliasForMessageMatch(message)} `;
  const compactMessage = compactFieldAlias(message);
  return (
    normalizedMessage.includes(` ${normalizedAlias} `) ||
    compactMessage.includes(compactAlias)
  );
}

/**
 * When a generated validation line has a valid property code but an error
 * message that clearly names a different property on the same entity, prefer
 * the message-targeted property. This prevents rules like
 * accounting_export_status >= 0 with "Hourly rate cannot be negative" from
 * blocking the wrong field while staying schema-driven and deterministic.
 */
export function resolveValidationMessageFieldKey(
  currentFieldKey,
  message,
  properties = [],
) {
  const currentKey = getFirstString(currentFieldKey) || "";
  const messageText = String(message || "");
  if (
    !messageText.trim() ||
    !Array.isArray(properties) ||
    properties.length === 0
  ) {
    return currentKey;
  }

  const explicitLeadMatch = messageText.trim().match(/^Invalid\s+([A-Za-z0-9_]+)\s*:/i);
  if (explicitLeadMatch) {
    const leadName = explicitLeadMatch[1].toLowerCase();
    const leadProp = properties.find(
      (property) => getValidationPropertyKey(property).toLowerCase() === leadName,
    );
    if (leadProp) {
      return getValidationPropertyKey(leadProp);
    }
  }

  const currentProperty = properties.find(
    (property) => getValidationPropertyKey(property) === currentKey,
  );
  if (
    currentProperty &&
    getValidationPropertyAliases(currentProperty).some((alias) =>
      messageMentionsFieldAlias(messageText, alias),
    )
  ) {
    return currentKey;
  }

  const matches = [];
  for (const property of properties) {
    const key = getValidationPropertyKey(property);
    if (!key || key === currentKey) {
      continue;
    }

    const aliases = getValidationPropertyAliases(property);
    const matchedAlias = aliases
      .filter((alias) => messageMentionsFieldAlias(messageText, alias))
      .sort(
        (a, b) => compactFieldAlias(b).length - compactFieldAlias(a).length,
      )[0];

    if (matchedAlias) {
      matches.push({
        key,
        score: compactFieldAlias(matchedAlias).length,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score);
  if (matches.length === 1 || matches[0]?.score > matches[1]?.score) {
    return matches[0].key;
  }

  return currentKey;
}

export function resolveValidationMessageOperator(
  operator,
  rightOperand,
  message,
) {
  const normalizedOperator = String(operator || "")
    .trim()
    .toUpperCase();
  const messageText = normalizeLabelForComparison(message);
  const numericRightOperand = Number.parseFloat(
    String(rightOperand ?? "").trim(),
  );

  if (
    normalizedOperator !== "EQUALS" ||
    !Number.isFinite(numericRightOperand) ||
    !messageText
  ) {
    return normalizedOperator;
  }

  // Compatibility for schemas deployed before >= and <= were persisted as
  // first-class operators. Future deployments keep the explicit operator.
  if (
    /\b(cannot|can not|must not|should not)\s+be\s+negative\b/u.test(
      messageText,
    ) ||
    /\bnon negative\b/u.test(messageText) ||
    /\bnot\s+negative\b/u.test(messageText) ||
    /\b(greater than or equal|at least|minimum)\b/u.test(messageText)
  ) {
    return "GREATER_THAN_OR_EQUAL";
  }

  if (/\b(greater than|positive|more than)\b/u.test(messageText)) {
    return "GREATER_THAN";
  }

  if (
    /\b(less than or equal|at most|maximum|cannot exceed|can not exceed)\b/u.test(
      messageText,
    )
  ) {
    return "LESS_THAN_OR_EQUAL";
  }

  if (/\b(less than|below|under)\b/u.test(messageText)) {
    return "LESS_THAN";
  }

  return normalizedOperator;
}

export function isGenericFieldLabel(label, fieldKey) {
  const normalizedLabel = normalizeLabelForComparison(label);
  const normalizedKey = normalizeLabelForComparison(fieldKey);
  const humanizedKey = normalizeLabelForComparison(humanizeFieldKey(fieldKey));

  return (
    normalizedLabel !== "" &&
    (normalizedLabel === normalizedKey || normalizedLabel === humanizedKey)
  );
}

export function isSystemManagedFieldKey(key) {
  const normalized = normalizeFieldLookupKey(key);
  return (
    SYSTEM_MANAGED_FIELD_KEYS.has(normalized) ||
    SYSTEM_MANAGED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

export function isActiveFlagFieldKey(key) {
  return ACTIVE_FLAG_KEYS.has(normalizeFieldLookupKey(key));
}

export function getSmartFormSupportedUiHints() {
  return [...SMARTFORM_SUPPORTED_UI_HINTS];
}

function normalizeUiHintToken(value) {
  const normalized = normalizeFieldLookupKey(value);
  if (!normalized) return "";

  const aliases = {
    bool_input: "checkbox",
    boolean_input: "checkbox",
    checkbox_input: "checkbox",
    color: "color-picker",
    color_input: "color-picker",
    color_picker: "color-picker",
    colour_input: "color-picker",
    colour_picker: "color-picker",
    currency_input: "currency",
    date_input: "date",
    date_picker: "date",
    date_time: "datetime-local",
    date_time_input: "datetime-local",
    datetime_input: "datetime-local",
    datetime_local: "datetime-local",
    datetime_local_input: "datetime-local",
    datetime_picker: "datetime-local",
    decimal_input: "number",
    dropdown: "select",
    dropdown_input: "select",
    email_input: "email",
    enum_input: "select",
    file_input: "file",
    file_upload: "file",
    float_input: "number",
    integer_input: "number",
    long_text_input: "textarea",
    longtext_input: "textarea",
    lookup_input: "search",
    money_input: "currency",
    multi_select_input: "multi_select",
    multiselect_input: "multi_select",
    number_input: "number",
    numeric_input: "number",
    phone_input: "tel",
    radio_group: "radio",
    radio_group_input: "radio",
    range: "range-slider",
    range_input: "range-slider",
    range_slider: "range-slider",
    range_slider_input: "range-slider",
    reference_input: "reference_selector",
    search_input: "search",
    select_dropdown: "select",
    select_input: "select",
    slider: "range-slider",
    slider_input: "range-slider",
    tel_input: "tel",
    phone: "tel",
    telephone: "tel",
    telephone_input: "tel",
    text_area: "textarea",
    text_area_input: "textarea",
    text_input: "text",
    textarea_input: "textarea",
    time_input: "time",
    timestamp_input: "datetime-local",
    upload_input: "file",
    url_input: "url",
  };

  return aliases[normalized] || normalized;
}

export function normalizeEnumOptionValue(value) {
  if (isPlainRecord(value)) {
    return String(
      value.value ??
        value.key ??
        value.id ??
        value.code ??
        value.label ??
        value.name ??
        "",
    ).trim();
  }

  return String(value ?? "").trim();
}

export function normalizeEnumString(source) {
  const trimmed = String(source || "").trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map(normalizeEnumOptionValue).filter(Boolean);
      }
    } catch {
      // Fall through to delimiter parsing for hand-authored schema values.
    }
  }

  const delimiter = trimmed.includes("|")
    ? "|"
    : trimmed.includes("\n")
      ? "\n"
      : trimmed.includes(",")
        ? ","
        : null;

  return (delimiter ? trimmed.split(delimiter) : [trimmed])
    .map((value) => value.trim())
    .filter(Boolean);
}

export function normalizeEnumValues(...sources) {
  for (const source of sources) {
    if (Array.isArray(source)) {
      const values = source.map(normalizeEnumOptionValue).filter(Boolean);
      if (values.length > 0) return values;
    }

    if (typeof source === "string") {
      const values = normalizeEnumString(source);
      if (values.length > 0) return values;
    }
  }

  return [];
}

function hasEnumCandidateValue(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function normalizeEnumMatchKey(value) {
  return String(normalizeEnumOptionValue(value) || "")
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-/]+/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function resolveEnumOptionValue(value, enumValues = []) {
  if (!hasEnumCandidateValue(value) || enumValues.length === 0) return null;

  const normalizedValue = String(normalizeEnumOptionValue(value) || "").trim();
  const exactMatch = enumValues.find(
    (option) => String(option).trim() === normalizedValue,
  );
  if (exactMatch !== undefined) return exactMatch;

  const valueMatchKey = normalizeEnumMatchKey(normalizedValue);
  if (!valueMatchKey) return null;

  return (
    enumValues.find(
      (option) => normalizeEnumMatchKey(option) === valueMatchKey,
    ) || null
  );
}

export function normalizeEnumFieldValue(value, enumValues = []) {
  if (!hasEnumCandidateValue(value) || enumValues.length === 0) {
    return Array.isArray(value) ? [] : "";
  }

  if (Array.isArray(value)) {
    return value
      .map((entry) => resolveEnumOptionValue(entry, enumValues))
      .filter(Boolean);
  }

  return resolveEnumOptionValue(value, enumValues) || "";
}

export function isEnumFieldSelectionValid(value, enumValues = []) {
  if (!hasEnumCandidateValue(value) || enumValues.length === 0) return true;
  if (Array.isArray(value)) {
    return value.every((entry) =>
      Boolean(resolveEnumOptionValue(entry, enumValues)),
    );
  }
  return Boolean(resolveEnumOptionValue(value, enumValues));
}

function parseRuleRecord(value) {
  if (isPlainRecord(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim() !== "") {
    try {
      const parsed = JSON.parse(value);
      return isPlainRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  return {};
}

export function getValidationRuleSource(config) {
  const camelRules = parseRuleRecord(config?.validationRules);
  if (Object.keys(camelRules).length > 0) return camelRules;
  return parseRuleRecord(config?.validation_rules);
}

export function getPropertyValidationRuleSource(property) {
  const snakeRules = parseRuleRecord(property?.validation_rules);
  if (Object.keys(snakeRules).length > 0) return snakeRules;
  return parseRuleRecord(property?.validationRules);
}

export function getReferenceEntityType(config, property) {
  const rules = getValidationRuleSource(config);
  const propertyRules = getPropertyValidationRuleSource(property);
  return getFirstString(
    rules.referenceEntityType,
    rules.entityType,
    propertyRules.referenceEntityType,
    propertyRules.entityType,
    config?.referenceEntityType,
    config?.entityType,
    config?.referenceElementum,
    config?.sourceElementum,
    config?.targetElementum,
    config?.relationshipBehavior?.referenceElementum,
    config?.relationshipBehavior?.sourceElementum,
    config?.relationshipBehavior?.targetElementum,
    property?.referenceEntityType,
    property?.entityType,
    property?.reference_elementum,
    property?.source_elementum,
    property?.target_elementum,
  );
}

export function isFieldHidden(config, property) {
  return Boolean(
    config?.hidden ||
    config?.isHidden ||
    config?.uiHidden ||
    config?.hiddenInForms ||
    config?.visible === false ||
    property?.hidden ||
    property?.is_hidden,
  );
}

export function isFieldReadonly(config, property) {
  return Boolean(
    config?.readonly ||
    config?.readOnly ||
    config?.isReadonly ||
    config?.isReadOnly ||
    config?.disabled ||
    property?.readonly ||
    property?.read_only ||
    property?.is_readonly,
  );
}

export function getPreferredFieldLabel(key, config, property) {
  const configLabel = getFirstString(
    config?.label,
    config?.displayLabel,
    config?.display_label,
  );
  const schemaLabel = getFirstString(
    property?.display_label,
    property?.displayLabel,
    property?.label,
  );

  if (configLabel && (!schemaLabel || !isGenericFieldLabel(configLabel, key))) {
    return configLabel;
  }

  return schemaLabel || configLabel || humanizeFieldKey(key);
}

export function getEnumValuesFromSchema(config, property) {
  const configRules = getValidationRuleSource(config);
  const propertyRules = getPropertyValidationRuleSource(property);

  return normalizeEnumValues(
    config?.enumValues,
    config?.enum,
    config?.enum_values,
    config?.allowedValues,
    config?.options,
    config?.choices,
    config?.values,
    configRules.enumValues,
    configRules.enum,
    configRules.enum_values,
    configRules.allowedValues,
    configRules.options,
    configRules.choices,
    configRules.values,
    property?.enumValues,
    property?.enum,
    property?.enum_values,
    property?.allowedValues,
    property?.options,
    property?.choices,
    property?.values,
    propertyRules.enumValues,
    propertyRules.enum,
    propertyRules.enum_values,
    propertyRules.allowedValues,
    propertyRules.options,
    propertyRules.choices,
    propertyRules.values,
  );
}

export function normalizeValidationRules(config, property) {
  const configRules = getValidationRuleSource(config);
  const propertyRules = getPropertyValidationRuleSource(property);
  const enumValues = getEnumValuesFromSchema(config, property);
  const normalized = {
    ...propertyRules,
    ...configRules,
  };

  const required = getFirstBoolean(
    configRules.required,
    config?.required,
    config?.isRequired,
    propertyRules.required,
    property?.required,
  );
  const pattern = getFirstString(configRules.pattern, propertyRules.pattern);
  const format = getFirstString(
    configRules.format,
    propertyRules.format,
    config?.format,
  );
  const minLength = getFirstNumber(
    configRules.minLength,
    configRules.min_length,
    propertyRules.minLength,
    propertyRules.min_length,
    property?.min_length,
  );
  const maxLength = getFirstNumber(
    configRules.maxLength,
    configRules.max_length,
    propertyRules.maxLength,
    propertyRules.max_length,
    property?.max_length,
  );
  const min = getFirstNumber(
    configRules.min,
    configRules.minimum,
    configRules.min_value,
    propertyRules.min,
    propertyRules.minimum,
    propertyRules.min_value,
    property?.min_value,
  );
  const max = getFirstNumber(
    configRules.max,
    configRules.maximum,
    configRules.max_value,
    propertyRules.max,
    propertyRules.maximum,
    propertyRules.max_value,
    property?.max_value,
  );
  const step = getFirstStepValue(
    configRules.step,
    configRules.step_value,
    configRules.increment,
    propertyRules.step,
    propertyRules.step_value,
    propertyRules.increment,
    property?.step,
    property?.step_value,
    property?.increment,
  );
  const accept = getFirstAcceptValue(
    config?.accept,
    config?.acceptedTypes,
    config?.accepted_types,
    config?.mimeTypes,
    config?.mime_types,
    config?.fileTypes,
    config?.file_types,
    configRules.accept,
    configRules.acceptedTypes,
    configRules.accepted_types,
    configRules.mimeTypes,
    configRules.mime_types,
    configRules.fileTypes,
    configRules.file_types,
    property?.accept,
    property?.acceptedTypes,
    property?.accepted_types,
    property?.mimeTypes,
    property?.mime_types,
    property?.fileTypes,
    property?.file_types,
    propertyRules.accept,
    propertyRules.acceptedTypes,
    propertyRules.accepted_types,
    propertyRules.mimeTypes,
    propertyRules.mime_types,
    propertyRules.fileTypes,
    propertyRules.file_types,
  );

  if (typeof required === "boolean") normalized.required = required;
  if (pattern) normalized.pattern = pattern;
  if (format) normalized.format = format;
  if (typeof minLength === "number") normalized.minLength = minLength;
  if (typeof maxLength === "number") normalized.maxLength = maxLength;
  if (typeof min === "number") normalized.min = min;
  if (typeof max === "number") normalized.max = max;
  if (step !== undefined) normalized.step = step;
  if (accept) normalized.accept = accept;
  if (enumValues.length > 0) {
    normalized.enumValues = enumValues;
    normalized.enum = enumValues;
  }

  const errorMessage = getFirstString(
    configRules.errorMessage,
    propertyRules.errorMessage,
    configRules.message,
    propertyRules.message,
  );
  const requiredMessage = getFirstString(
    configRules.requiredMessage,
    propertyRules.requiredMessage,
  );
  const patternMessage = getFirstString(
    configRules.patternMessage,
    propertyRules.patternMessage,
  );
  const enumMessage = getFirstString(
    configRules.enumMessage,
    propertyRules.enumMessage,
  );
  const minLengthMessage = getFirstString(
    configRules.minLengthMessage,
    propertyRules.minLengthMessage,
  );
  const maxLengthMessage = getFirstString(
    configRules.maxLengthMessage,
    propertyRules.maxLengthMessage,
  );
  const minMessage = getFirstString(
    configRules.minMessage,
    propertyRules.minMessage,
  );
  const maxMessage = getFirstString(
    configRules.maxMessage,
    propertyRules.maxMessage,
  );

  if (errorMessage) normalized.errorMessage = errorMessage;
  if (requiredMessage) normalized.requiredMessage = requiredMessage;
  if (patternMessage) normalized.patternMessage = patternMessage;
  if (enumMessage) normalized.enumMessage = enumMessage;
  if (minLengthMessage) normalized.minLengthMessage = minLengthMessage;
  if (maxLengthMessage) normalized.maxLengthMessage = maxLengthMessage;
  if (minMessage) normalized.minMessage = minMessage;
  if (maxMessage) normalized.maxMessage = maxMessage;

  return Object.keys(normalized).length > 0 ? normalized : {};
}

export function normalizeSchemaUiHint(config, property, rules) {
  const validationRules = rules || normalizeValidationRules(config, property);
  const rawHint = normalizeUiHintToken(
    getFirstString(
      config?.uiHint,
      config?.ui_hint,
      config?.componentType,
      config?.inputType,
      config?.type,
      config?.format,
      property?.uiHint,
      property?.ui_hint,
      property?.type,
      property?.sub_type,
      property?.value_type,
    ),
  );
  const valueType = String(
    property?.value_type || property?.type || config?.value_type || "",
  )
    .trim()
    .toLowerCase();
  const signature = `${property?.key || config?.propertyKey || ""} ${
    config?.displayLabel ||
    config?.display_label ||
    config?.label ||
    property?.label ||
    ""
  }`.toLowerCase();
  const normalizedFieldKey = normalizeFieldLookupKey(
    property?.key || config?.propertyKey || config?.key || "",
  );
  const semanticKey = normalizeFieldLookupKey(signature);
  const enumValues = Array.isArray(validationRules.enumValues)
    ? validationRules.enumValues
    : getEnumValuesFromSchema(config, property);

  if (getReferenceEntityType(config, property)) return "reference_selector";
  if (
    ["field_splitter", "field-splitter", "splitter"].includes(rawHint || "")
  ) {
    return "field_splitter";
  }
  if (
    ["checkbox", "boolean", "bool", "toggle", "switch"].includes(rawHint || "")
  ) {
    return "checkbox";
  }
  if (
    isActiveFlagFieldKey(property?.key || config?.propertyKey || config?.key)
  ) {
    return "checkbox";
  }
  if (
    ["reference", "reference_selector", "reference-selector"].includes(
      rawHint || "",
    )
  ) {
    return "reference_selector";
  }
  if (
    ["multi-select", "multiselect", "multi_select"].includes(rawHint || "") ||
    valueType === "array"
  ) {
    return "multi_select";
  }
  if (["color-picker", "color_picker", "color"].includes(rawHint || "")) {
    return "color-picker";
  }
  if (
    ["range-slider", "range_slider", "range", "slider"].includes(rawHint || "")
  ) {
    return "range-slider";
  }
  if (enumValues.length > 0) {
    return rawHint === "radio" ? "radio" : "select";
  }
  if (["select", "dropdown", "enum"].includes(rawHint || "")) {
    return "select";
  }
  if (rawHint === "radio") {
    return "radio";
  }
  if (/(^|_)(email|e_mail)($|_)/.test(semanticKey)) return "email";
  if (/(^|_)(phone|mobile|tel|telephone|fax)($|_)/.test(semanticKey))
    return "tel";
  if (/(^|_)(website|url|link|uri)($|_)/.test(semanticKey)) return "url";
  if (/(^|_)(search|lookup)($|_)/.test(semanticKey)) return "search";
  if (/(^|_)(datetime|date_time|timestamp)($|_)/.test(semanticKey))
    return "datetime-local";
  if (/(^|_)(file|upload|attachment|image|photo|avatar)($|_)/.test(semanticKey))
    return "file";
  if (/(^|_)(date|dob|deadline|due)($|_)/.test(semanticKey)) return "date";
  if (
    /(^|_)(amount|price|cost|fee|subtotal|total|balance|value)($|_)/.test(
      normalizedFieldKey,
    )
  ) {
    return "currency";
  }
  // Keep name-based numeric inference conservative. Identifier-style fields
  // such as registration_number, document_number, or reference_number should
  // stay text unless the schema or explicit config marks them numeric.
  if (
    /(^|_)(rate|ratio|percent|percentage|quantity|qty|count|score|points|hours|duration|threshold|limit)($|_)/.test(
      normalizedFieldKey,
    )
  ) {
    return "number";
  }
  if (["text", "string", "uuid"].includes(rawHint || "")) {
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
    ].includes(rawHint || "")
  ) {
    return "textarea";
  }
  if (["email", "e-mail"].includes(rawHint || "")) return "email";
  if (
    ["phone", "tel", "telephone", "mobile", "mobile_number"].includes(
      rawHint || "",
    )
  ) {
    return "tel";
  }
  if (["currency", "money", "amount", "price"].includes(rawHint || ""))
    return "currency";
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
    ].includes(rawHint || "")
  ) {
    return "number";
  }
  if (rawHint === "date") return "date";
  if (
    [
      "datetime",
      "datetime-local",
      "date_time",
      "date-time",
      "timestamp",
    ].includes(rawHint || "")
  ) {
    return "datetime-local";
  }
  if (rawHint === "time") return "time";
  if (
    ["file", "upload", "file-upload", "file_upload", "attachment"].includes(
      rawHint || "",
    )
  ) {
    return "file";
  }
  if (["url", "website", "link", "uri"].includes(rawHint || "")) return "url";
  if (["search", "lookup"].includes(rawHint || "")) return "search";
  if (["bool", "boolean"].includes(valueType)) return "checkbox";
  if (valueType === "date") return "date";
  if (["datetime", "timestamp"].includes(valueType)) return "datetime-local";
  if (["int", "integer", "float", "decimal", "number"].includes(valueType))
    return "number";
  if (["file", "upload", "attachment"].includes(valueType)) return "file";
  if (valueType === "json") return "textarea";
  if (["string", "text", "uuid"].includes(valueType)) return "text";
  if (
    /(^|_)(is|has|can|allow)/.test(String(property?.key || "").toLowerCase())
  ) {
    return "checkbox";
  }

  return rawHint || "text";
}

export function normalizeSmartFormUiHint(
  uiHint,
  config = {},
  property = {},
  rules,
) {
  const sourceConfig = isPlainRecord(config) ? { ...config } : {};
  if (typeof uiHint === "string" && uiHint.trim() !== "") {
    sourceConfig.uiHint = uiHint.trim();
  }

  const normalized = normalizeSchemaUiHint(sourceConfig, property || {}, rules);
  const smartFormAliases = {
    "file-upload": "file",
    file_upload: "file",
    "multi-select": "multi_select",
    multiselect: "multi_select",
    phone: "tel",
  };
  const canonical = smartFormAliases[normalized] || normalized;

  return SMARTFORM_SUPPORTED_UI_HINTS.includes(canonical) ? canonical : "text";
}

export function normalizeSchemaDrivenFieldConfig(
  fieldKey,
  rawConfig,
  property,
) {
  const config = isPlainRecord(rawConfig) ? { ...rawConfig } : {};
  const propertyKey =
    getFirstString(fieldKey, config.propertyKey, config.key, property?.key) ||
    "";
  const rules = normalizeValidationRules(
    config,
    property || { key: propertyKey },
  );
  const enumValues = getEnumValuesFromSchema(
    config,
    property || { key: propertyKey },
  );
  const systemManaged = isSystemManagedFieldKey(propertyKey);
  let uiHint = normalizeSmartFormUiHint(
    config.uiHint,
    config,
    property || { key: propertyKey },
    rules,
  );

  if (enumValues.length > 0) {
    const valueType = String(
      property?.value_type || property?.type || config?.value_type || "",
    )
      .trim()
      .toLowerCase();
    uiHint =
      uiHint === "multi_select" || valueType === "array"
        ? "multi_select"
        : uiHint === "radio"
          ? "radio"
          : "select";
    rules.enumValues = enumValues;
    rules.enum = enumValues;
  }

  if (isActiveFlagFieldKey(propertyKey)) {
    uiHint = "checkbox";
  }

  if (property?.required === true) {
    rules.required = true;
  }

  return {
    displayLabel: getPreferredFieldLabel(
      propertyKey,
      config,
      property || { key: propertyKey },
    ),
    ...config,
    propertyKey,
    uiHint,
    validationRules: rules,
    ...(systemManaged
      ? {
          hidden: true,
          readonly: true,
          readOnly: true,
          isAutoGenerated: true,
        }
      : {}),
  };
}

function getFieldGroupKeys(groupFields) {
  return Array.isArray(groupFields)
    ? groupFields
        .map((fieldKey) =>
          typeof fieldKey === "string" ? fieldKey.trim() : "",
        )
        .filter(Boolean)
    : [];
}

function getSchemaConfigFieldKeys(nextProperties, schemaPropertyKeys) {
  const orderedKeys =
    Array.isArray(schemaPropertyKeys) && schemaPropertyKeys.length > 0
      ? schemaPropertyKeys
      : Object.keys(nextProperties);

  return orderedKeys.filter(
    (fieldKey) =>
      typeof fieldKey === "string" &&
      fieldKey.trim() !== "" &&
      !isSystemManagedFieldKey(fieldKey) &&
      nextProperties[fieldKey],
  );
}

function isLongFormFieldConfig(config) {
  const uiHint = getFirstString(config?.uiHint, config?.inputType);
  return typeof uiHint === "string" && uiHint.toLowerCase() === "textarea";
}

function pushUniqueFieldKey(target, fieldKey, maxLength) {
  if (
    typeof fieldKey !== "string" ||
    fieldKey.trim() === "" ||
    target.includes(fieldKey) ||
    target.length >= maxLength
  ) {
    return;
  }

  target.push(fieldKey);
}

function scoreCardField(
  fieldKey,
  config,
  { secondary = false, orderIndex = 0 },
) {
  const normalizedFieldKey = normalizeFieldLookupKey(fieldKey);
  if (!normalizedFieldKey || isLongFormFieldConfig(config)) {
    return Number.NEGATIVE_INFINITY;
  }

  const uiHint = getFirstString(config?.uiHint, config?.inputType) || "text";
  let score = Math.max(0, 100 - orderIndex);

  if (
    /(^|_)(name_or_title|display_name|name|title|label|subject)(_|$)/.test(
      normalizedFieldKey,
    )
  ) {
    score += secondary ? 18 : 80;
  }

  if (
    /(^|_)(code|reference|registration|document)(_|number|_code|_id|$)/.test(
      normalizedFieldKey,
    )
  ) {
    score += secondary ? 28 : 55;
  }

  if (/(^|_)(email|phone|mobile|contact)(_|$)/.test(normalizedFieldKey)) {
    score += secondary ? 26 : 42;
  }

  if (/(^|_)(status|state|phase)(_|$)/.test(normalizedFieldKey)) {
    score += secondary ? 34 : 24;
  }

  if (
    /(^|_)(date|time|start|end|due|effective|created|updated|scheduled|approved|confirmed|completed)(_|$)/.test(
      normalizedFieldKey,
    )
  ) {
    score += secondary ? 32 : 12;
  }

  if (secondary) {
    const uiHintWeights = {
      reference_selector: 30,
      select: 24,
      multi_select: 18,
      radio: 20,
      checkbox: 18,
      date: 24,
      "datetime-local": 24,
      time: 20,
      currency: 20,
      number: 16,
      tel: 18,
      email: 18,
      search: 14,
      url: 12,
      text: 8,
      file: 4,
    };
    score += uiHintWeights[uiHint] ?? 6;
  } else if (["email", "tel", "search"].includes(uiHint)) {
    score += 8;
  }

  if (config?.validationRules?.required) {
    score += 3;
  }

  return score;
}

function deriveCardDisplayFields(nextProperties, schemaPropertyKeys) {
  const visibleFieldKeys = getSchemaConfigFieldKeys(
    nextProperties,
    schemaPropertyKeys,
  );
  const primaryFields = [];
  const secondaryFields = [];
  const rankedPrimaryFields = visibleFieldKeys
    .map((fieldKey, orderIndex) => ({
      fieldKey,
      orderIndex,
      score: scoreCardField(fieldKey, nextProperties[fieldKey], {
        secondary: false,
        orderIndex,
      }),
    }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort(
      (left, right) =>
        right.score - left.score || left.orderIndex - right.orderIndex,
    );

  rankedPrimaryFields.forEach(({ fieldKey }) => {
    pushUniqueFieldKey(primaryFields, fieldKey, 2);
  });

  if (primaryFields.length === 0 && visibleFieldKeys.length > 0) {
    pushUniqueFieldKey(primaryFields, visibleFieldKeys[0], 2);
  }

  visibleFieldKeys.forEach((fieldKey) => {
    if (primaryFields.length >= 2) {
      return;
    }

    if (isLongFormFieldConfig(nextProperties[fieldKey])) {
      return;
    }

    pushUniqueFieldKey(primaryFields, fieldKey, 2);
  });
  visibleFieldKeys
    .filter((fieldKey) => !primaryFields.includes(fieldKey))
    .map((fieldKey, orderIndex) => ({
      fieldKey,
      orderIndex,
      score: scoreCardField(fieldKey, nextProperties[fieldKey], {
        secondary: true,
        orderIndex,
      }),
    }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort(
      (left, right) =>
        right.score - left.score || left.orderIndex - right.orderIndex,
    )
    .forEach(({ fieldKey }) => {
      pushUniqueFieldKey(secondaryFields, fieldKey, 3);
    });

  return { primaryFields, secondaryFields };
}

function normalizeSeedFieldGroups(groups, nextProperties, schemaPropertyKeys) {
  const seenLayoutFields = new Set();
  const normalizedGroups = (Array.isArray(groups) ? groups : []).reduce(
    (acc, group) => {
      if (!isPlainRecord(group)) return acc;

      const fields = getFieldGroupKeys(group.fields).filter((fieldKey) => {
        const normalizedFieldKey = normalizeFieldLookupKey(fieldKey);
        if (!normalizedFieldKey || isSystemManagedFieldKey(fieldKey))
          return false;
        if (!nextProperties[fieldKey]) return false;
        if (seenLayoutFields.has(normalizedFieldKey)) return false;
        seenLayoutFields.add(normalizedFieldKey);
        return true;
      });

      if (fields.length > 0) {
        acc.push({ ...group, fields });
      }
      return acc;
    },
    [],
  );

  const missingVisibleFields = schemaPropertyKeys.filter((fieldKey) => {
    const normalizedFieldKey = normalizeFieldLookupKey(fieldKey);
    if (!normalizedFieldKey || isSystemManagedFieldKey(fieldKey)) return false;
    if (!nextProperties[fieldKey]) return false;
    return !seenLayoutFields.has(normalizedFieldKey);
  });

  if (missingVisibleFields.length > 0) {
    const existingGroupIds = new Set(
      normalizedGroups
        .map((group) => (typeof group.id === "string" ? group.id : ""))
        .filter(Boolean),
    );
    const fallbackGroupId = existingGroupIds.has("schema_fields")
      ? `schema_fields_${normalizedGroups.length + 1}`
      : "schema_fields";
    normalizedGroups.push({
      id: normalizedGroups.length > 0 ? fallbackGroupId : "default",
      title: normalizedGroups.length > 0 ? "Additional Fields" : "Fields",
      fields: missingVisibleFields,
    });
  }

  return normalizedGroups.map((group, index) => ({
    ...group,
    id:
      getFirstString(group.id) ||
      (index === 0 ? "default" : `group_${index + 1}`),
    title:
      getFirstString(group.title) ||
      (index === 0 ? "Fields" : `Group ${index + 1}`),
    order: getFirstNumber(group.order) ?? index + 1,
    collapsible: getFirstBoolean(group.collapsible, false) ?? false,
    collapsed: getFirstBoolean(group.collapsed, false) ?? false,
    fields: getFieldGroupKeys(group.fields),
  }));
}

function getDependencyEntityName(dependency, direction = "inverse") {
  if (!isPlainRecord(dependency)) {
    return typeof dependency === "string" ? dependency.trim() : "";
  }

  if (direction === "direct") {
    return getFirstString(
      dependency.elementumName,
      dependency.entityType,
      dependency.name,
      dependency.dependent_name,
      dependency.targetElementum,
    );
  }

  return getFirstString(
    dependency.elementumName,
    dependency.entityType,
    dependency.name,
    dependency.antecedent_name,
    dependency.referenceElementum,
    dependency.sourceElementum,
  );
}

function buildNormalizedDependencyEntry(
  actualDependency,
  direction = "inverse",
) {
  const entityName = getDependencyEntityName(actualDependency, direction);
  if (!entityName) {
    return null;
  }

  const existingEntry = isPlainRecord(actualDependency) ? actualDependency : {};
  const relationshipType =
    getFirstString(
      existingEntry.relationshipType,
      existingEntry.relationship_type,
      existingEntry.dependency_type,
      existingEntry.type,
      "DIRECT",
    ) || "DIRECT";

  return {
    ...existingEntry,
    elementumName: entityName,
    entityType: entityName,
    label:
      getFirstString(existingEntry.label, humanizeFieldKey(entityName)) ||
      humanizeFieldKey(entityName),
    relationshipType,
    required:
      getFirstBoolean(
        existingEntry.required,
        existingEntry.isRequired,
        direction === "inverse",
      ) ?? direction === "inverse",
  };
}

function normalizeDependencyRelationships(
  generatedEntries,
  actualDependencies = [],
  direction = "inverse",
) {
  const actualEntries = Array.isArray(actualDependencies)
    ? actualDependencies
        .map((dependency) =>
          buildNormalizedDependencyEntry(dependency, direction),
        )
        .filter(Boolean)
    : [];
  const actualEntriesByKey = new Map(
    actualEntries.map((entry) => [
      normalizeFieldLookupKey(entry.elementumName),
      entry,
    ]),
  );
  const normalizedGeneratedEntries = Array.isArray(generatedEntries)
    ? generatedEntries
        .map((entry) => {
          const entityName = getDependencyEntityName(entry, direction);
          if (!entityName) {
            return null;
          }

          const actualEntry = actualEntriesByKey.get(
            normalizeFieldLookupKey(entityName),
          );
          if (!actualEntry) {
            return null;
          }

          return {
            ...actualEntry,
            ...(isPlainRecord(entry) ? entry : {}),
            elementumName: actualEntry.elementumName,
            entityType: actualEntry.entityType,
            label:
              getFirstString(entry?.label, actualEntry.label) ||
              actualEntry.label,
            relationshipType:
              getFirstString(
                entry?.relationshipType,
                entry?.relationship_type,
                actualEntry.relationshipType,
              ) || actualEntry.relationshipType,
          };
        })
        .filter(Boolean)
    : [];

  const merged = new Map(
    actualEntries.map((entry) => [
      normalizeFieldLookupKey(entry.elementumName),
      entry,
    ]),
  );

  normalizedGeneratedEntries.forEach((entry) => {
    merged.set(normalizeFieldLookupKey(entry.elementumName), entry);
  });

  return Array.from(merged.values());
}

function normalizeTableDisplayConfig(
  tableDisplay,
  normalizedFieldKeys,
  nextProperties,
  derivedCardDisplayFields,
) {
  const source = isPlainRecord(tableDisplay) ? { ...tableDisplay } : {};
  const requestedVisibleColumns = Array.isArray(source.visibleColumns)
    ? source.visibleColumns
    : Array.isArray(source.columns)
      ? source.columns.map((column) =>
          isPlainRecord(column)
            ? column.key || column.field || column.accessor
            : column,
        )
      : [];
  const resolvedVisibleColumns = Array.from(
    new Set(
      requestedVisibleColumns
        .map((columnKey) =>
          resolveSchemaFieldKeyAlias(
            columnKey,
            normalizedFieldKeys,
            nextProperties,
          ),
        )
        .filter(Boolean),
    ),
  );
  const fallbackVisibleColumns = Array.from(
    new Set([
      ...derivedCardDisplayFields.primaryFields,
      ...derivedCardDisplayFields.secondaryFields,
      ...normalizedFieldKeys,
    ]),
  ).slice(0, 6);
  const visibleColumns =
    resolvedVisibleColumns.length > 0
      ? resolvedVisibleColumns
      : fallbackVisibleColumns;
  const configuredColumns = Array.isArray(source.columns)
    ? source.columns
        .map((column) => {
          if (!isPlainRecord(column)) {
            return null;
          }

          const resolvedKey = resolveSchemaFieldKeyAlias(
            column.key || column.field || column.accessor,
            normalizedFieldKeys,
            nextProperties,
          );
          if (!resolvedKey) {
            return null;
          }

          return {
            ...column,
            key: resolvedKey,
            label:
              getFirstString(
                column.label,
                nextProperties?.[resolvedKey]?.displayLabel,
              ) || humanizeFieldKey(resolvedKey),
          };
        })
        .filter(Boolean)
    : [];
  const columns =
    configuredColumns.length > 0
      ? configuredColumns
      : visibleColumns.map((fieldKey) => ({
          key: fieldKey,
          label:
            getFirstString(nextProperties?.[fieldKey]?.displayLabel) ||
            humanizeFieldKey(fieldKey),
        }));
  const defaultSort = isPlainRecord(source.defaultSort)
    ? { ...source.defaultSort }
    : {};
  const normalizedSortColumn = resolveSchemaFieldKeyAlias(
    defaultSort.column || defaultSort.key || defaultSort.field,
    visibleColumns,
    nextProperties,
  );

  return {
    ...source,
    columns,
    visibleColumns,
    defaultSort: normalizedSortColumn
      ? {
          ...defaultSort,
          column: normalizedSortColumn,
          direction: getFirstString(defaultSort.direction, "asc") || "asc",
        }
      : undefined,
  };
}

function coerceConfigBoolean(value, fallback) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "n", "off", ""].includes(normalized)) {
      return false;
    }
  }

  return fallback;
}

function normalizeCardDisplayActions(actions) {
  if (!Array.isArray(actions)) {
    return [];
  }

  return actions
    .map((actionConfig, index) => {
      if (!isPlainRecord(actionConfig)) {
        return null;
      }

      const resolvedAction =
        getFirstString(
          actionConfig.action,
          actionConfig.actionType,
          actionConfig.target,
          actionConfig.mode,
          actionConfig.intent,
          actionConfig.id,
        ) || "view";
      const resolvedLabel =
        getFirstString(actionConfig.label, actionConfig.title) ||
        humanizeFieldKey(resolvedAction);
      const resolvedId =
        getFirstString(actionConfig.id) ||
        normalizeFieldLookupKey(`${resolvedAction}_${resolvedLabel}`) ||
        `action_${index + 1}`;

      return {
        ...actionConfig,
        id: resolvedId,
        label: resolvedLabel,
        action: resolvedAction,
      };
    })
    .filter(Boolean);
}

function normalizeWorkflowTrigger(rule = {}) {
  const rawTrigger = getFirstString(
    rule.trigger,
    rule.event,
    rule.mode,
    rule.when,
  );
  const normalizedTrigger = String(rawTrigger || "")
    .trim()
    .toLowerCase();

  switch (normalizedTrigger) {
    case "oncreate":
    case "create":
    case "on_create":
      return "onCreate";
    case "onupdate":
    case "update":
    case "on_update":
      return "onUpdate";
    case "onparentchange":
    case "parentchange":
    case "parent_change":
    case "on_parent_change":
      return "onParentChange";
    case "onfieldchange":
    case "fieldchange":
    case "field_change":
    case "on_field_change":
      return "onFieldChange";
    case "onselect":
    case "select":
    case "on_select":
      return getFirstString(rule.requiresParent)
        ? "onParentChange"
        : "onFieldChange";
    default:
      return getFirstString(rule.requiresParent)
        ? "onParentChange"
        : "onUpdate";
  }
}

function normalizePraxisExecutionConfig(praxisExecutionConfig) {
  if (!isPlainRecord(praxisExecutionConfig)) {
    return undefined;
  }

  const normalizedRules = Array.isArray(praxisExecutionConfig.auto_populate)
    ? praxisExecutionConfig.auto_populate
        .map((rule, index) => {
          if (!isPlainRecord(rule)) {
            return null;
          }

          const praxisId = getFirstString(
            rule.praxis_id,
            rule.praxisId,
            rule.id,
          );
          if (!praxisId) {
            return null;
          }

          return {
            ...rule,
            praxis_id: praxisId,
            trigger: normalizeWorkflowTrigger(rule),
            enabled: coerceConfigBoolean(rule.enabled, true),
            notifyOnExecution: coerceConfigBoolean(
              rule.notifyOnExecution,
              false,
            ),
          };
        })
        .filter(Boolean)
    : [];

  return {
    ...praxisExecutionConfig,
    auto_populate: normalizedRules,
  };
}

function normalizeWorkflowDefinitions(
  workflows,
  normalizedFieldKeys,
  nextProperties,
) {
  if (!Array.isArray(workflows)) {
    return [];
  }

  return workflows
    .map((workflow) => {
      if (!isPlainRecord(workflow)) {
        return null;
      }

      const normalizedSteps = Array.isArray(workflow.steps)
        ? workflow.steps
            .map((step, index) => {
              if (!isPlainRecord(step)) {
                return null;
              }

              const resolvedFields = Array.isArray(step.fields)
                ? Array.from(
                    new Set(
                      step.fields
                        .map((fieldKey) =>
                          resolveSchemaFieldKeyAlias(
                            fieldKey,
                            normalizedFieldKeys,
                            nextProperties,
                          ),
                        )
                        .filter(Boolean),
                    ),
                  )
                : [];

              return {
                ...step,
                id:
                  getFirstString(step.id) ||
                  normalizeFieldLookupKey(
                    `${step.title || step.name || `step_${index + 1}`}`,
                  ) ||
                  `step_${index + 1}`,
                title:
                  getFirstString(step.title, step.name) || `Step ${index + 1}`,
                fields: resolvedFields,
              };
            })
            .filter(Boolean)
        : [];

      const resolvedId =
        getFirstString(workflow.id) ||
        normalizeFieldLookupKey(
          workflow.name ||
            workflow.title ||
            `workflow_${normalizedSteps.length || 1}`,
        ) ||
        "workflow";

      return {
        ...workflow,
        id: resolvedId,
        name:
          getFirstString(workflow.name, workflow.title, workflow.displayName) ||
          humanizeFieldKey(resolvedId),
        steps: normalizedSteps,
      };
    })
    .filter(Boolean);
}

function normalizeFieldKeyedMetadataRecord(
  source,
  normalizedFieldKeys,
  nextProperties,
) {
  if (!isPlainRecord(source)) {
    return {};
  }

  return Object.entries(source).reduce((accumulator, [rawKey, value]) => {
    const resolvedKey = resolveSchemaFieldKeyAlias(
      rawKey,
      normalizedFieldKeys,
      nextProperties,
    );
    if (!resolvedKey) {
      return accumulator;
    }

    accumulator[resolvedKey] = value;
    return accumulator;
  }, {});
}

export function normalizeSchemaDrivenSeedFormConfig(
  config,
  properties = [],
  entityName = "",
  options = {},
) {
  const nextConfig = isPlainRecord(config) ? { ...config } : {};
  const normalizedOptions = isPlainRecord(options) ? options : {};
  const schemaProperties = Array.isArray(properties)
    ? properties.filter((property) => property?.key)
    : [];
  const propertyMap = new Map(
    schemaProperties.map((property) => [property.key, property]),
  );
  const schemaPropertyKeys = schemaProperties
    .map((property) => property?.key)
    .filter(
      (fieldKey) => typeof fieldKey === "string" && fieldKey.trim() !== "",
    );
  const rawProperties = isPlainRecord(nextConfig.properties)
    ? nextConfig.properties
    : isPlainRecord(nextConfig.fieldOverrides)
      ? nextConfig.fieldOverrides
      : {};
  const keysToNormalize =
    schemaPropertyKeys.length > 0
      ? schemaPropertyKeys
      : Object.keys(rawProperties).filter(
          (fieldKey) => !isSystemManagedFieldKey(fieldKey),
        );
  const nextProperties = {};

  keysToNormalize.forEach((fieldKey) => {
    nextProperties[fieldKey] = normalizeSchemaDrivenFieldConfig(
      fieldKey,
      rawProperties[fieldKey],
      propertyMap.get(fieldKey),
    );
  });

  nextConfig.properties = nextProperties;
  const normalizedElementumName =
    getFirstString(
      entityName,
      nextConfig.elementumName,
      nextConfig.formLayout?.elementumName,
      nextConfig.cardDisplay?.elementumName,
      nextConfig.display?.displayName,
      nextConfig.displayName,
    ) || "Entity";
  const preferredDisplayName = humanizeFieldKey(normalizedElementumName);
  const configuredDisplayName = getFirstString(
    nextConfig.displayName,
    nextConfig.display?.displayName,
  );
  const displayNameMatchesEntity =
    configuredDisplayName &&
    normalizeFieldLookupKey(configuredDisplayName) ===
      normalizeFieldLookupKey(normalizedElementumName);
  nextConfig.elementumName = normalizedElementumName;
  nextConfig.displayName =
    displayNameMatchesEntity || !configuredDisplayName
      ? configuredDisplayName || preferredDisplayName
      : preferredDisplayName;
  const normalizedFieldKeys = getSchemaConfigFieldKeys(
    nextProperties,
    schemaPropertyKeys,
  );
  const derivedCardDisplayFields = deriveCardDisplayFields(
    nextProperties,
    normalizedFieldKeys,
  );
  const existingDependencies = isPlainRecord(nextConfig.dependencies)
    ? { ...nextConfig.dependencies }
    : {};
  const dependencyRelationships = isPlainRecord(
    existingDependencies.relationships,
  )
    ? existingDependencies.relationships
    : {};
  const normalizedInverseDependencies = normalizeDependencyRelationships(
    dependencyRelationships.inverse,
    normalizedOptions.inverseDependencies,
    "inverse",
  );
  const normalizedDirectDependencies = normalizeDependencyRelationships(
    dependencyRelationships.direct,
    normalizedOptions.directDependencies,
    "direct",
  );

  const formLayout = isPlainRecord(nextConfig.formLayout)
    ? { ...nextConfig.formLayout }
    : {};
  formLayout.fieldGroups = normalizeSeedFieldGroups(
    formLayout.fieldGroups,
    nextProperties,
    schemaPropertyKeys,
  );
  nextConfig.formLayout = {
    ...formLayout,
    elementumName:
      getFirstString(formLayout.elementumName, normalizedElementumName) ||
      normalizedElementumName,
    version: getFirstString(formLayout.version, "1.0") || "1.0",
    layout:
      getFirstString(formLayout.layout, "single-column") || "single-column",
    fieldGroups: formLayout.fieldGroups,
    conditionalRules: Array.isArray(formLayout.conditionalRules)
      ? formLayout.conditionalRules
      : [],
    submitBehavior: getFirstString(formLayout.submitBehavior, "both") || "both",
    allowDrafts: getFirstBoolean(formLayout.allowDrafts, true) ?? true,
    autoSave: getFirstBoolean(formLayout.autoSave, false) ?? false,
    autoSaveInterval: getFirstNumber(formLayout.autoSaveInterval, 30) ?? 30,
    validateOnChange:
      getFirstBoolean(formLayout.validateOnChange, true) ?? true,
    validateOnBlur: getFirstBoolean(formLayout.validateOnBlur, true) ?? true,
    showValidationSummary:
      getFirstBoolean(formLayout.showValidationSummary, true) ?? true,
    submitButtonText:
      getFirstString(formLayout.submitButtonText, "Submit") || "Submit",
    cancelButtonText:
      getFirstString(formLayout.cancelButtonText, "Cancel") || "Cancel",
  };
  nextConfig.dependencies = {
    ...existingDependencies,
    relationships: {
      inverse: normalizedInverseDependencies,
      direct: normalizedDirectDependencies,
    },
    showUpstream:
      getFirstBoolean(existingDependencies.showUpstream, true) ?? true,
    showDownstream:
      getFirstBoolean(existingDependencies.showDownstream, true) ?? true,
  };

  const hiddenFields = new Set([
    ...(isPlainRecord(nextConfig.cardDisplay) &&
    Array.isArray(nextConfig.cardDisplay.hiddenFields)
      ? nextConfig.cardDisplay.hiddenFields.filter(
          (field) => typeof field === "string",
        )
      : []),
    ...DEFAULT_CARD_HIDDEN_FIELDS,
  ]);

  const existingCardDisplay = isPlainRecord(nextConfig.cardDisplay)
    ? { ...nextConfig.cardDisplay }
    : {};
  const configuredPrimaryFields = getFieldGroupKeys(
    existingCardDisplay.primaryFields,
  ).filter((fieldKey) => normalizedFieldKeys.includes(fieldKey));
  const configuredSecondaryFields = getFieldGroupKeys(
    existingCardDisplay.secondaryFields,
  ).filter(
    (fieldKey) =>
      normalizedFieldKeys.includes(fieldKey) &&
      !configuredPrimaryFields.includes(fieldKey),
  );

  nextConfig.cardDisplay = {
    ...existingCardDisplay,
    elementumName:
      getFirstString(
        existingCardDisplay.elementumName,
        normalizedElementumName,
      ) || normalizedElementumName,
    primaryFields:
      configuredPrimaryFields.length > 0
        ? configuredPrimaryFields
        : derivedCardDisplayFields.primaryFields,
    secondaryFields:
      configuredSecondaryFields.length > 0
        ? configuredSecondaryFields
        : derivedCardDisplayFields.secondaryFields,
    hiddenFields: Array.from(hiddenFields),
    composedParts:
      normalizedDirectDependencies.length > 0
        ? normalizedDirectDependencies.map(
            (relationship) => relationship.elementumName,
          )
        : Array.isArray(existingCardDisplay.composedParts)
          ? existingCardDisplay.composedParts.filter(
              (fieldKey) => typeof fieldKey === "string",
            )
          : [],
    maxComposedItems:
      getFirstNumber(existingCardDisplay.maxComposedItems, 10) ?? 10,
    actions: normalizeCardDisplayActions(existingCardDisplay.actions),
    showTimestamps:
      coerceConfigBoolean(existingCardDisplay.showTimestamps, true) ?? true,
    showMetadata:
      coerceConfigBoolean(existingCardDisplay.showMetadata, false) ?? false,
    allowInlineEdit:
      coerceConfigBoolean(existingCardDisplay.allowInlineEdit, false) ?? false,
    cardSize:
      getFirstString(existingCardDisplay.cardSize, "normal") || "normal",
  };
  nextConfig.display = {
    ...(isPlainRecord(nextConfig.display) ? nextConfig.display : {}),
    displayName: nextConfig.displayName,
    category:
      getFirstString(
        nextConfig.display?.category,
        nextConfig.category,
        "general",
      ) || "general",
    color:
      getFirstString(
        nextConfig.display?.color,
        nextConfig.color,
        "bg-gray-500",
      ) || "bg-gray-500",
  };
  nextConfig.tableDisplay = normalizeTableDisplayConfig(
    nextConfig.tableDisplay,
    normalizedFieldKeys,
    nextProperties,
    derivedCardDisplayFields,
  );
  nextConfig.workflows = normalizeWorkflowDefinitions(
    nextConfig.workflows,
    normalizedFieldKeys,
    nextProperties,
  );
  const workflowSettings = isPlainRecord(nextConfig.workflowSettings)
    ? nextConfig.workflowSettings
    : {};
  nextConfig.workflowSettings = {
    ...workflowSettings,
    enableWorkflows:
      coerceConfigBoolean(workflowSettings.enableWorkflows, true) ?? true,
    showEmptyWorkflows:
      coerceConfigBoolean(workflowSettings.showEmptyWorkflows, false) ?? false,
    autoSuggestWorkflows:
      coerceConfigBoolean(workflowSettings.autoSuggestWorkflows, false) ??
      false,
    workflowCompletionNotifications:
      coerceConfigBoolean(
        workflowSettings.workflowCompletionNotifications,
        false,
      ) ?? false,
    autoStart: coerceConfigBoolean(workflowSettings.autoStart, false) ?? false,
    requireApproval:
      coerceConfigBoolean(workflowSettings.requireApproval, false) ?? false,
    allowParallel:
      coerceConfigBoolean(workflowSettings.allowParallel, true) ?? true,
  };
  nextConfig.praxisExecutionConfig = normalizePraxisExecutionConfig(
    nextConfig.praxisExecutionConfig,
  );

  const existingBusinessVocabulary = isPlainRecord(
    nextConfig.businessVocabulary,
  )
    ? nextConfig.businessVocabulary
    : {};
  nextConfig.businessVocabulary = {
    ...existingBusinessVocabulary,
    fieldLabels: normalizeFieldKeyedMetadataRecord(
      existingBusinessVocabulary.fieldLabels,
      normalizedFieldKeys,
      nextProperties,
    ),
    contextualHelp: normalizeFieldKeyedMetadataRecord(
      existingBusinessVocabulary.contextualHelp,
      normalizedFieldKeys,
      nextProperties,
    ),
    enumTranslations: normalizeFieldKeyedMetadataRecord(
      existingBusinessVocabulary.enumTranslations,
      normalizedFieldKeys,
      nextProperties,
    ),
  };

  return nextConfig;
}

export function normalizeFormInputType(...values) {
  const raw = getFirstString(...values);
  if (!raw) return "";

  const normalized = raw.toLowerCase();
  const uiHint = normalizeSchemaUiHint({ uiHint: normalized }, {}, {});
  if (uiHint === "reference_selector") return "reference";
  return uiHint;
}

export function getStoredInstancePropertyValue(prop) {
  return (
    prop?.value ??
    prop?.value_string ??
    prop?.value_integer ??
    prop?.value_int ??
    prop?.value_float ??
    prop?.value_boolean ??
    prop?.value_bool ??
    prop?.value_date ??
    prop?.value_json
  );
}

export function getInstancePropertyByKey(instance, key) {
  const normalizedKey = String(key || "").trim();
  if (!normalizedKey || !Array.isArray(instance?.properties)) {
    return undefined;
  }

  return instance.properties.find(
    (prop) =>
      String(prop?.property_key || prop?.key || "").trim() === normalizedKey,
  );
}

export function getInstancePropertyValueByKey(instance, key) {
  return getStoredInstancePropertyValue(
    getInstancePropertyByKey(instance, key),
  );
}

function parseMaybeJsonRecord(value) {
  if (isPlainRecord(value)) {
    return value;
  }

  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }

  try {
    const parsed = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function humanizeTemplateType(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  const labels = {
    form: "Intake Form",
    wizard: "Wizard",
    pdf: "PDF Document",
    email: "Email Template",
    dashboard: "Dashboard",
    report: "Report",
    website: "Web Page",
    widget: "Embed Widget",
    api: "API Endpoint",
    puck: "Template",
    view: "Template",
  };

  return labels[normalized] || humanizeFieldKey(normalized || "template");
}

function inferTemplateTypeFromFormCode(value) {
  const raw = String(value || "")
    .trim()
    .toUpperCase();
  if (!raw) return "";

  const prefixes = [
    ["VIEW_FORM_", "form"],
    ["FORM_", "form"],
    ["VIEW_WIZARD_", "wizard"],
    ["VIEW_PDF_", "pdf"],
    ["PDF_", "pdf"],
    ["VIEW_EMAIL_", "email"],
    ["EMAIL_", "email"],
    ["VIEW_DASHBOARD_", "dashboard"],
    ["DASHBOARD_", "dashboard"],
    ["VIEW_REPORT_", "report"],
    ["REPORT_", "report"],
    ["VIEW_WIDGET_", "widget"],
    ["WIDGET_", "widget"],
    ["API_ENDPOINT_", "api"],
  ];

  return prefixes.find(([prefix]) => raw.startsWith(prefix))?.[1] || "";
}

function humanizeFormCode(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";

  const stripped = raw
    .replace(/^VIEW_(FORM|PDF|EMAIL|DASHBOARD|REPORT|WIDGET|WIZARD)_/i, "")
    .replace(/^API_ENDPOINT_/i, "")
    .replace(/^FORM_/i, "");

  return humanizeFieldKey(stripped || raw);
}

export function deriveFormTemplateDisplayName(instance) {
  const templateSchema = parseMaybeJsonRecord(
    getInstancePropertyValueByKey(instance, "template_schema_json") ??
      instance?.template_schema_json,
  );
  const formCode =
    getInstancePropertyValueByKey(instance, "form_code") ?? instance?.form_code;

  if (!templateSchema && !formCode) {
    return "";
  }

  const rawTemplateType =
    getFirstString(
      templateSchema?.type,
      templateSchema?.viewType,
      templateSchema?.templateType,
      templateSchema?.kind,
    ) || "";
  const inferredTemplateType = inferTemplateTypeFromFormCode(formCode);
  const normalizedRawTemplateType = rawTemplateType.trim().toLowerCase();
  const templateType =
    inferredTemplateType &&
    (!normalizedRawTemplateType ||
      ["puck", "puck-view", "puck_view", "view", "template"].includes(
        normalizedRawTemplateType,
      ))
      ? inferredTemplateType
      : rawTemplateType;

  if (templateType.toLowerCase() === "api") {
    const provider = getFirstString(
      templateSchema?.providerDisplayName,
      templateSchema?.provider,
      templateSchema?.name,
    );
    const method = getFirstString(templateSchema?.method);
    const path = getFirstString(templateSchema?.path, templateSchema?.endpoint);
    const pieces = [provider, [method, path].filter(Boolean).join(" ")].filter(
      Boolean,
    );
    return pieces.length > 0
      ? `${pieces.join(" - ")} (${humanizeTemplateType(templateType)})`
      : "";
  }

  const templateName = getFirstString(
    templateSchema?.name,
    templateSchema?.title,
    templateSchema?.root?.props?.title,
    templateSchema?.metadata?.name,
  );
  const baseName = templateName || humanizeFormCode(formCode);
  if (!baseName) return "";

  const typeLabel = humanizeTemplateType(templateType);
  const boundEntity = getFirstString(
    templateSchema?.boundEntityType,
    templateSchema?.entityType,
  );
  const suffix = [typeLabel, boundEntity].filter(Boolean).join(" · ");
  return suffix ? `${baseName} (${suffix})` : baseName;
}

export function deriveSchemaAwareInstanceDisplayName(
  instance,
  fallbackEntityType = "Record",
  preferredKeys = [],
) {
  const entityName = getFirstString(
    instance?.elementum_name,
    instance?.elementumType,
    fallbackEntityType,
  );
  const templateDisplayName =
    entityName === "FormTemplate" ||
    getInstancePropertyByKey(instance, "template_schema_json")
      ? deriveFormTemplateDisplayName(instance)
      : "";
  if (templateDisplayName) {
    return templateDisplayName;
  }

  const firstName = getInstancePropertyValueByKey(instance, "first_name");
  const lastName = getInstancePropertyValueByKey(instance, "last_name");
  if (firstName) {
    return lastName ? `${firstName} ${lastName}` : String(firstName);
  }

  const computedDisplayName =
    typeof instance?.computed_display_name === "string"
      ? instance.computed_display_name.trim()
      : "";
  const genericEntityNames = new Set(
    [fallbackEntityType, entityName]
      .map((value) =>
        String(value || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const displayKeys = [
    ...(Array.isArray(preferredKeys) ? preferredKeys : []),
    "name_or_title",
    "display_name",
    "name",
    "title",
    "label",
    "key",
    "identifier",
    "document_number",
    "reference_number",
    "external_ref_id",
    "email_address",
    "phone_number",
    "street_line1",
    "street_line2",
    "address_line1",
    "address_line2",
    "full_name",
    "legal_name",
    "code",
    "description",
  ];

  for (const key of displayKeys) {
    const value = getInstancePropertyValueByKey(instance, key);
    if (value !== undefined && value !== null && String(value).trim() !== "") {
      return String(value);
    }
  }

  if (
    computedDisplayName &&
    !genericEntityNames.has(computedDisplayName.toLowerCase())
  ) {
    return computedDisplayName;
  }

  if (instance?.id) {
    return `${entityName || fallbackEntityType} ${String(instance.id).slice(0, 8)}...`;
  }

  return computedDisplayName || entityName || fallbackEntityType;
}

export function buildSchemaFieldDefinition(key, config, property) {
  const fieldKey =
    getFirstString(key, config?.propertyKey, config?.key, property?.key) || "";
  const rules = normalizeValidationRules(config, property);
  const systemManaged = isSystemManagedFieldKey(fieldKey);
  const uiHint = normalizeSchemaUiHint(
    config,
    property || { key: fieldKey },
    rules,
  );

  return {
    key: fieldKey,
    label: getPreferredFieldLabel(fieldKey, config, property),
    type: uiHint,
    valueType: property?.value_type || config?.value_type || null,
    subType: property?.sub_type || config?.sub_type || null,
    uiHint,
    format: config?.format || rules.format || property?.sub_type,
    required: Boolean(
      rules.required ??
      config?.required ??
      config?.isRequired ??
      property?.required ??
      false,
    ),
    hidden: isFieldHidden(config, property) || systemManaged,
    readonly: isFieldReadonly(config, property) || systemManaged,
    systemManaged,
    validationRules: rules,
    enumOptions: Array.isArray(rules.enumValues) ? rules.enumValues : [],
    referenceEntityType: getReferenceEntityType(config, property),
  };
}

export function getSchemaEntityFields(entity = {}) {
  const instanceSchemaProperties = isPlainRecord(
    entity?.instance_schema?.properties,
  )
    ? entity.instance_schema.properties
    : {};
  const dbProperties = Array.isArray(entity?.properties)
    ? entity.properties
    : [];
  const dbPropertyMap = new Map(
    dbProperties
      .filter((property) => property?.key)
      .map((property) => [property.key, property]),
  );
  const allKeys = Array.from(
    new Set([
      ...Object.keys(instanceSchemaProperties),
      ...dbPropertyMap.keys(),
    ]),
  );

  return allKeys
    .filter((key) => key && !isSystemManagedFieldKey(key))
    .map((key) => {
      const config = isPlainRecord(instanceSchemaProperties[key])
        ? instanceSchemaProperties[key]
        : {};
      const property = dbPropertyMap.get(key) || { key };
      const definition = buildSchemaFieldDefinition(key, config, property);
      return definition.hidden ? null : definition;
    })
    .filter(Boolean);
}

export function getSchemaEntityFieldKeys(entity = {}) {
  return getSchemaEntityFields(entity).map((field) => field.key);
}
