// src/utils/transformers.js

// Elementum转换器
export const transformElementumResponse = (data) => {
  return {
    id: data.id,
    type: data.type,
    code: data.code,
    name: data.name,
    description: data.description,
    created_at: data.created_at,
    updated_at: data.updated_at,
    source_id: data.source_id,
    is_instantiable: data.is_instantiable !== false, // 默认值为true
    instance_schema: data.instance_schema,
    version: data.version,
    properties: data.properties || [],
    dependencies: data.dependencies || []
  };
};

export const transformElementumRequest = (data) => {
  return {
    type: data.type,
    code: data.code,
    name: data.name,
    description: data.description,
    source_id: data.source_id,
    is_instantiable: data.is_instantiable,
    instance_schema: data.instance_schema
  };
};

// Property转换器
export const transformPropertyResponse = (data) => {
  return {
    id: data.id,
    elementum_id: data.elementum_id,
    key: data.key,
    value_type: data.value_type,
    sub_type: data.sub_type,
    validation_rules: data.validation_rules,
    required: data.required !== false, // 默认值为true
    elementum_name: data.elementum_name // Preserve elementum_name from JOIN query
  };
};

export const transformPropertyRequest = (data) => {
  return {
    key: data.key,
    value_type: data.value_type,
    sub_type: data.sub_type,
    validation_rules: data.validation_rules,
    required: data.required
  };
};

// Instance转换器
export const transformInstanceResponse = (data) => {
  console.log("DEBUG: transformInstanceResponse received data:", data);
  const transformed = {
    id: data.id,
    elementum_id: data.elementum_id,
    elementum_name: data.elementum_name,
    status: data.status,
    created_at: data.created_at,
    updated_at: data.updated_at,
    parent_instance_id: data.parent_instance_id,
    properties: data.properties || [],
    computed_display_name: data.computed_display_name || null
  };
  console.log("DEBUG: transformInstanceResponse returning:", transformed);
  return transformed;
};

export const transformInstanceRequest = (data) => {
  return {
    elementum_id: data.elementum_id,
    status: data.status,
    parent_instance_id: data.parent_instance_id
  };
};

// Dependency转换器
export const transformDependencyResponse = (data) => {
  return {
    id: data.id,
    antecedent_id: data.antecedent_id,
    dependent_id: data.dependent_id,
    type: data.type,
    propagation: data.propagation,
    antecedent_name: data.antecedent_name || null,
    dependent_name: data.dependent_name || null
  };
};

export const transformDependencyRequest = (data) => {
  return {
    antecedent_id: data.antecedent_id,
    dependent_id: data.dependent_id,
    type: data.type,
    propagation: data.propagation
  };
};

// Role转换器
export const transformRoleResponse = (data) => {
  return {
    id: data.id,
    name: data.name,
    description: data.description
  };
};

export const transformRoleRequest = (data) => {
  return {
    name: data.name,
    description: data.description
  };
};

// AccessGrant转换器
export const transformAccessGrantResponse = (data) => {
  return {
    id: data.id,
    elementum_id: data.elementum_id,
    role_id: data.role_id,
    permission: data.permission
  };
};

export const transformAccessGrantRequest = (data) => {
  return {
    elementum_id: data.elementum_id,
    role_id: data.role_id,
    permission: data.permission
  };
};

// Praxis转换器
export const transformPraxisResponse = (data) => {
  return {
    id: data.id,
    name: data.name,
    nature: data.nature,
    threshold: data.threshold,
    source_elementum_id: data.source_elementum_id,
    target_elementum_id: data.target_elementum_id,
    source_elementum_name: data.source_elementum_name || null,
    target_elementum_name: data.target_elementum_name || null,
    property_mappings: data.property_mappings || []
  };
};

export const transformPraxisRequest = (data) => {
  return {
    name: data.name,
    nature: data.nature,
    threshold: data.threshold,
    source_elementum_id: data.source_elementum_id,
    target_elementum_id: data.target_elementum_id,
    property_mappings: data.property_mappings
  };
};

// Cyclo转换器
export const transformCycloResponse = (data) => {
  return {
    id: data.id,
    name: data.name,
    description: data.description,
    status: data.status,
    created_at: data.created_at,
    updated_at: data.updated_at,
    properties: data.properties || []
  };
};

export const transformCycloRequest = (data) => {
  return {
    name: data.name,
    description: data.description,
    status: data.status
  };
};
