// src/services/api/validationService.js
import * as db from '../dbConnector.js';

/**
 * 获取所有验证规则
 * @returns {Promise<Array>} 验证规则数组
 */
export const getValidations = async () => {
  try {
    const query = `
      SELECT 
        v.*,
        e.name as elementum_name,
        p.id as predicate_id,
        p.type as predicate_type,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand,
        p.logic_operator as predicate_logic_operator
      FROM 
        validation v
      JOIN 
        elementum e ON v.elementum_id = e.id
      JOIN 
        predicate p ON v.predicate_id = p.id
      ORDER BY 
        e.name, v.priority
    `;
    
    const result = await db.query(query);
    
    // 格式化结果
    return result.rows.map(row => {
      const validation = {
        id: row.id,
        elementum_id: row.elementum_id,
        elementum_name: row.elementum_name,
        predicate_id: row.predicate_id,
        error_message: row.error_message,
        priority: row.priority,
        predicate: {
          id: row.predicate_id,
          type: row.predicate_type,
          operator: row.predicate_operator,
          left_operand: row.predicate_left_operand,
          right_operand: row.predicate_right_operand,
          logic_operator: row.predicate_logic_operator
        }
      };
      
      return validation;
    });
  } catch (error) {
    console.error('Error fetching validations:', error);
    throw error;
  }
};

/**
 * 获取单个验证规则
 * @param {string} id - 验证规则ID
 * @returns {Promise<Object>} 验证规则对象
 */
export const getValidationById = async (id) => {
  try {
    const query = `
      SELECT 
        v.*,
        e.name as elementum_name,
        p.id as predicate_id,
        p.type as predicate_type,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand,
        p.logic_operator as predicate_logic_operator
      FROM 
        validation v
      JOIN 
        elementum e ON v.elementum_id = e.id
      JOIN 
        predicate p ON v.predicate_id = p.id
      WHERE 
        v.id = $1
    `;
    
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      throw new Error(`Validation with id ${id} not found`);
    }
    
    const row = result.rows[0];
    
    // 格式化结果
    const validation = {
      id: row.id,
      elementum_id: row.elementum_id,
      elementum_name: row.elementum_name,
      predicate_id: row.predicate_id,
      error_message: row.error_message,
      priority: row.priority,
      predicate: {
        id: row.predicate_id,
        type: row.predicate_type,
        operator: row.predicate_operator,
        left_operand: row.predicate_left_operand,
        right_operand: row.predicate_right_operand,
        logic_operator: row.predicate_logic_operator
      }
    };
    
    return validation;
  } catch (error) {
    console.error(`Error fetching validation with id ${id}:`, error);
    throw error;
  }
};

/**
 * 获取元素的验证规则
 * @param {string} elementumId - elementum ID
 * @returns {Promise<Array>} 验证规则数组
 */
export const getValidationsByElementum = async (elementumId) => {
  try {
    const query = `
      SELECT 
        v.*,
        e.name as elementum_name,
        p.id as predicate_id,
        p.type as predicate_type,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand,
        p.logic_operator as predicate_logic_operator
      FROM 
        validation v
      JOIN 
        elementum e ON v.elementum_id = e.id
      JOIN 
        predicate p ON v.predicate_id = p.id
      WHERE 
        v.elementum_id = $1
      ORDER BY 
        v.priority
    `;
    
    const result = await db.query(query, [elementumId]);
    
    // 格式化结果
    return result.rows.map(row => {
      const validation = {
        id: row.id,
        elementum_id: row.elementum_id,
        elementum_name: row.elementum_name,
        predicate_id: row.predicate_id,
        error_message: row.error_message,
        priority: row.priority,
        predicate: {
          id: row.predicate_id,
          type: row.predicate_type,
          operator: row.predicate_operator,
          left_operand: row.predicate_left_operand,
          right_operand: row.predicate_right_operand,
          logic_operator: row.predicate_logic_operator
        }
      };
      
      return validation;
    });
  } catch (error) {
    console.error(`Error fetching validations for elementum ${elementumId}:`, error);
    throw error;
  }
};

/**
 * 创建新的验证规则
 * @param {Object} validationData - 验证规则数据
 * @returns {Promise<Object>} 创建的验证规则
 */
export const createValidationData = async (validationData) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 检查elementum是否存在
    const checkElementumQuery = `
      SELECT COUNT(*) FROM elementum WHERE id = $1
    `;
    
    const checkElementumResult = await client.query(checkElementumQuery, [validationData.elementum_id]);
    
    if (parseInt(checkElementumResult.rows[0].count) === 0) {
      throw new Error(`Elementum with id ${validationData.elementum_id} not found`);
    }
    
    // 检查predicate是否存在
    const checkPredicateQuery = `
      SELECT COUNT(*) FROM predicate WHERE id = $1
    `;
    
    const checkPredicateResult = await client.query(checkPredicateQuery, [validationData.predicate_id]);
    
    if (parseInt(checkPredicateResult.rows[0].count) === 0) {
      throw new Error(`Predicate with id ${validationData.predicate_id} not found`);
    }
    
    // 插入验证规则
    const insertQuery = `
      INSERT INTO validation (
        elementum_id, 
        predicate_id, 
        error_message, 
        priority
      ) VALUES (
        $1, $2, $3, $4
      ) RETURNING *
    `;
    
    const insertParams = [
      validationData.elementum_id,
      validationData.predicate_id,
      validationData.error_message,
      validationData.priority || 1
    ];
    
    const result = await client.query(insertQuery, insertParams);
    
    // 获取elementum和predicate信息
    const detailsQuery = `
      SELECT 
        e.name as elementum_name,
        p.type as predicate_type,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand,
        p.logic_operator as predicate_logic_operator
      FROM 
        elementum e,
        predicate p
      WHERE 
        e.id = $1 AND p.id = $2
    `;
    
    const detailsParams = [
      validationData.elementum_id,
      validationData.predicate_id
    ];
    
    const detailsResult = await client.query(detailsQuery, detailsParams);
    
    // 提交事务
    await client.query('COMMIT');
    
    // 格式化结果
    const row = result.rows[0];
    const details = detailsResult.rows[0];
    
    const validation = {
      id: row.id,
      elementum_id: row.elementum_id,
      elementum_name: details.elementum_name,
      predicate_id: row.predicate_id,
      error_message: row.error_message,
      priority: row.priority,
      predicate: {
        id: row.predicate_id,
        type: details.predicate_type,
        operator: details.predicate_operator,
        left_operand: details.predicate_left_operand,
        right_operand: details.predicate_right_operand,
        logic_operator: details.predicate_logic_operator
      }
    };
    
    return validation;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error('Error creating validation:', error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 更新验证规则
 * @param {string} id - 验证规则ID
 * @param {Object} validationData - 更新的验证规则数据
 * @returns {Promise<Object>} 更新后的验证规则
 */
export const updateValidationData = async (id, validationData) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 检查验证规则是否存在
    const checkValidationQuery = `
      SELECT * FROM validation WHERE id = $1
    `;
    
    const checkValidationResult = await client.query(checkValidationQuery, [id]);
    
    if (checkValidationResult.rows.length === 0) {
      throw new Error(`Validation with id ${id} not found`);
    }
    
    const currentValidation = checkValidationResult.rows[0];
    
    // 检查elementum是否存在
    if (validationData.elementum_id && validationData.elementum_id !== currentValidation.elementum_id) {
      const checkElementumQuery = `
        SELECT COUNT(*) FROM elementum WHERE id = $1
      `;
      
      const checkElementumResult = await client.query(checkElementumQuery, [validationData.elementum_id]);
      
      if (parseInt(checkElementumResult.rows[0].count) === 0) {
        throw new Error(`Elementum with id ${validationData.elementum_id} not found`);
      }
    }
    
    // 检查predicate是否存在
    if (validationData.predicate_id && validationData.predicate_id !== currentValidation.predicate_id) {
      const checkPredicateQuery = `
        SELECT COUNT(*) FROM predicate WHERE id = $1
      `;
      
      const checkPredicateResult = await client.query(checkPredicateQuery, [validationData.predicate_id]);
      
      if (parseInt(checkPredicateResult.rows[0].count) === 0) {
        throw new Error(`Predicate with id ${validationData.predicate_id} not found`);
      }
    }
    
    // 更新验证规则
    const updateQuery = `
      UPDATE validation SET
        elementum_id = $1,
        predicate_id = $2,
        error_message = $3,
        priority = $4
      WHERE id = $5
      RETURNING *
    `;
    
    const updateParams = [
      validationData.elementum_id || currentValidation.elementum_id,
      validationData.predicate_id || currentValidation.predicate_id,
      validationData.error_message || currentValidation.error_message,
      validationData.priority || currentValidation.priority,
      id
    ];
    
    const result = await client.query(updateQuery, updateParams);
    
    // 获取elementum和predicate信息
    const detailsQuery = `
      SELECT 
        e.name as elementum_name,
        p.type as predicate_type,
        p.operator as predicate_operator,
        p.left_operand as predicate_left_operand,
        p.right_operand as predicate_right_operand,
        p.logic_operator as predicate_logic_operator
      FROM 
        elementum e,
        predicate p
      WHERE 
        e.id = $1 AND p.id = $2
    `;
    
    const detailsParams = [
      result.rows[0].elementum_id,
      result.rows[0].predicate_id
    ];
    
    const detailsResult = await client.query(detailsQuery, detailsParams);
    
    // 提交事务
    await client.query('COMMIT');
    
    // 格式化结果
    const row = result.rows[0];
    const details = detailsResult.rows[0];
    
    const validation = {
      id: row.id,
      elementum_id: row.elementum_id,
      elementum_name: details.elementum_name,
      predicate_id: row.predicate_id,
      error_message: row.error_message,
      priority: row.priority,
      predicate: {
        id: row.predicate_id,
        type: details.predicate_type,
        operator: details.predicate_operator,
        left_operand: details.predicate_left_operand,
        right_operand: details.predicate_right_operand,
        logic_operator: details.predicate_logic_operator
      }
    };
    
    return validation;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error(`Error updating validation with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 删除验证规则
 * @param {string} id - 验证规则ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deleteValidationData = async (id) => {
  try {
    const query = `DELETE FROM validation WHERE id = $1`;
    const result = await db.query(query, [id]);
    
    return result.rowCount > 0;
  } catch (error) {
    console.error(`Error deleting validation with id ${id}:`, error);
    throw error;
  }
};

/**
 * 验证实例
 * @param {string} instanceId - 实例ID
 * @returns {Promise<Object>} 验证结果
 */
export const validateInstance = async (instanceId) => {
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
    
    const instanceResult = await db.query(instanceQuery, [instanceId]);
    
    if (instanceResult.rows.length === 0) {
      throw new Error(`Instance with id ${instanceId} not found`);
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
    
    const validationsResult = await db.query(validationsQuery, [instance.elementum_id]);
    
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
    
    const propertiesResult = await db.query(propertiesQuery, [instanceId]);
    
    // 处理属性值
    const properties = {};
    
    for (const prop of propertiesResult.rows) {
      let value = null;
      
      // 根据属性类型获取值
      if (prop.value_string !== null) value = prop.value_string;
      if (prop.value_int !== null) value = prop.value_int;
      if (prop.value_float !== null) value = prop.value_float;
      if (prop.value_bool !== null) value = prop.value_bool;
      if (prop.value_date !== null) value = prop.value_date;
      if (prop.value_json !== null) value = prop.value_json;
      
      properties[prop.property_key] = value;
    }
    
    // 执行验证
    const errors = [];
    
    for (const validation of validationsResult.rows) {
      const { predicate_operator, predicate_left_operand, predicate_right_operand, error_message } = validation;
      
      // 获取属性值
      const propertyValue = properties[predicate_left_operand];
      
      // 执行比较
      let isValid = true;
      
      switch (predicate_operator) {
        case 'EQUALS':
          isValid = propertyValue == predicate_right_operand;
          break;
        case 'NOT_EQUALS':
          isValid = propertyValue != predicate_right_operand;
          break;
        case 'GREATER_THAN':
          isValid = propertyValue > predicate_right_operand;
          break;
        case 'LESS_THAN':
          isValid = propertyValue < predicate_right_operand;
          break;
        case 'CONTAINS':
          isValid = String(propertyValue).includes(predicate_right_operand);
          break;
        case 'NOT_CONTAINS':
          isValid = !String(propertyValue).includes(predicate_right_operand);
          break;
        default:
          isValid = true;
      }
      
      if (!isValid) {
        errors.push(error_message);
      }
    }
    
    return {
      valid: errors.length === 0,
      errors: errors
    };
  } catch (error) {
    console.error(`Error validating instance ${instanceId}:`, error);
    throw error;
  }
};