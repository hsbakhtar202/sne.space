// src/utils/constants.js

// API端点
export const API_ENDPOINTS = {
    ELEMENTUM: '/api/elementum',
    PROPERTY: '/api/property',
    INSTANCE: '/api/instance',
    DEPENDENCY: '/api/dependency',
    ROLE: '/api/role',
    ACCESS_GRANT: '/api/access_grant',
    PRAXIS: '/api/praxis',
    CYCLO: '/api/cyclo',
    WORKFLOW: '/api/workflow',    // 工作流端点
    WORKFLOW_NODE: '/api/workflow-node',  // 工作流节点端点
    VALIDATION: '/api/validation',
    PREDICATE: '/api/predicate',
    WEBHOOK: '/api/webhook',
    SOURCE: '/api/source',
    SYSTEM_EVENT: '/api/system_event',
    EXECUTION_LOG: '/api/execution_log'
  };
  
  // Elementum类型
  export const ELEMENTUM_TYPES = {
    META: 'META',
    STRUCTURAL: 'STRUCTURAL',
    COMPOSITE: 'COMPOSITE'
  };
  
  // 属性值类型
  export const PROPERTY_VALUE_TYPES = {
    STRING: 'STRING',
    INTEGER: 'INTEGER',
    FLOAT: 'FLOAT',
    BOOLEAN: 'BOOLEAN',
    DATE: 'DATE',
    ARRAY: 'ARRAY'
  };
  
  // 依赖类型
  export const DEPENDENCY_TYPES = {
    DIRECT: 'DIRECT',
    INVERSE: 'INVERSE',
    BIDIRECTIONAL: 'BIDIRECTIONAL'
  };
  
  // 传播类型
  export const PROPAGATION_TYPES = {
    CASCADE: 'CASCADE',
    RESTRICT: 'RESTRICT',
    SET_NULL: 'SET_NULL',
    NONE: 'NONE'
  };
  
  // 权限类型
  export const PERMISSION_TYPES = {
    READ: 'READ',
    WRITE: 'WRITE',
    DELETE: 'DELETE',
    ADMIN: 'ADMIN'
  };
  
  // 实例状态
  export const INSTANCE_STATUS = {
    DRAFT: 'DRAFT',
    ACTIVE: 'ACTIVE',
    ARCHIVED: 'ARCHIVED',
    DELETED: 'DELETED'
  };
  
  // Cyclo状态
  export const CYCLO_STATUS = {
    PENDING: 'PENDING',
    IN_PROGRESS: 'IN_PROGRESS',
    COMPLETED: 'COMPLETED',
    FAILED: 'FAILED',
    CANCELLED: 'CANCELLED'
  };
  
  // Praxis性质
  export const PRAXIS_NATURE = {
    TRANSFORM: 'TRANSFORM',
    VALIDATE: 'VALIDATE',
    NOTIFY: 'NOTIFY',
    INTEGRATE: 'INTEGRATE'
  };
  
  // 比较运算符
  export const COMPARISON_OPERATORS = {
    EQUALS: 'EQUALS',
    NOT_EQUALS: 'NOT_EQUALS',
    GREATER_THAN: 'GREATER_THAN',
    LESS_THAN: 'LESS_THAN',
    CONTAINS: 'CONTAINS',
    NOT_CONTAINS: 'NOT_CONTAINS'
  };
  
  // 逻辑运算符
  export const LOGIC_OPERATORS = {
    AND: 'AND',
    OR: 'OR',
    NOT: 'NOT'
  };
  
  // 数据源类型
  export const SOURCE_TYPES = {
    INTERNAL: 'INTERNAL',
    EXTERNAL: 'EXTERNAL',
    IMPORTED: 'IMPORTED'
  };
  
  // 验证方法
  export const VERIFICATION_METHODS = {
    MANUAL: 'MANUAL',
    API_KEY: 'API_KEY',
    OAUTH: 'OAUTH',
    DATABASE: 'DATABASE',
    FILE: 'FILE'
  };
  
  // 事件类型
  export const EVENT_TYPES = {
    CREATE: 'C',
    READ: 'R',
    UPDATE: 'U',
    DELETE: 'D',
    APPROVE: 'A',
    NOTIFY: 'N',
    PROCESS: 'P'
  };