// src/services/api/propertyService.js
import * as db from '../dbConnector.js';
import { transformPropertyResponse, transformPropertyRequest } from '../../utils/transformers.js';

/**
 * 获取所有属性
 * @returns {Promise<Array>} 属性数组
 */
export const getProperties = async () => {
  try {
    const query = `
      SELECT 
        p.*,
        e.name as elementum_name
      FROM 
        property p
      JOIN 
        elementum e ON p.elementum_id = e.id
      ORDER BY 
        e.name, p.key
    `;

    const result = await db.query(query);
    return result.rows.map(transformPropertyResponse);
  } catch (error) {
    console.error('Error fetching properties:', error);
    throw error;
  }
};

/**
 * 获取所有属性实例 (values for properties of specific elementum instances)
 * Joins property_instance with property to get the property key.
 * @returns {Promise<Array>} Property instance array, each with instance_id, property_key, and value
 */
export const getAllPropertyInstances = async () => {
  try {
    const query = `
      SELECT 
        pi.instance_id,
        p.key AS property_key, -- The string key of the property (e.g., "client_type")
        p.value_type,
        pi.value_string,
        pi.value_int,
        pi.value_float,
        pi.value_bool,
        pi.value_date,
        pi.value_json
      FROM 
        property_instance pi
      JOIN 
        property p ON pi.property_id = p.id
      ORDER BY
        pi.instance_id, p.key;
    `;
    const result = await db.query(query);

    // Transform the raw rows into a more usable format: { instance_id, property_key, value }
    return result.rows.map(row => {
      let value = null;
      if (row.value_string !== null) value = row.value_string;
      else if (row.value_int !== null) value = row.value_int;
      else if (row.value_float !== null) value = row.value_float;
      else if (row.value_bool !== null) value = row.value_bool;
      else if (row.value_date !== null) value = new Date(row.value_date); // Ensure Date object
      else if (row.value_json !== null) value = row.value_json; // Already JSON or needs parsing?
      
      return {
        instance_id: row.instance_id,
        property_key: row.property_key,
        value: value,
        value_type: row.value_type // Keep original value_type for reference
      };
    });
  } catch (error) {
    console.error('Error fetching all property instances:', error);
    throw error;
  }
};

/**
 * 根据Elementum获取属性
 * @param {string} elementumId - elementum ID
 * @returns {Promise<Array>} 属性数组
 */
export const getPropertiesByElementum = async (elementumId) => {
  try {
    const query = `
      SELECT 
        p.*,
        e.name as elementum_name
      FROM 
        property p
      JOIN 
        elementum e ON p.elementum_id = e.id
      WHERE 
        p.elementum_id = $1
      ORDER BY 
        p.key
    `;

    const result = await db.query(query, [elementumId]);
    return result.rows.map(transformPropertyResponse);
  } catch (error) {
    console.error(`Error fetching properties for elementum ${elementumId}:`, error);
    throw error;
  }
};

/**
 * 获取单个属性
 * @param {string} id - 属性ID
 * @returns {Promise<Object>} 属性对象
 */
export const getPropertyById = async (id) => {
  try {
    const query = `
      SELECT 
        p.*,
        e.name as elementum_name
      FROM 
        property p
      JOIN 
        elementum e ON p.elementum_id = e.id
      WHERE 
        p.id = $1
    `;

    const result = await db.query(query, [id]);

    if (result.rows.length === 0) {
      throw new Error(`Property with id ${id} not found`);
    }

    return transformPropertyResponse(result.rows[0]);
  } catch (error) {
    console.error(`Error fetching property with id ${id}:`, error);
    throw error;
  }
};

/**
 * 创建新的属性
 * @param {string} elementumId - elementum ID
 * @param {Object} propertyData - 属性数据
 * @returns {Promise<Object>} 创建的属性
 */
export const createPropertyData = async (elementumId, propertyData) => {
  try {
    // 准备数据
    const transformedData = transformPropertyRequest(propertyData);
    transformedData.elementum_id = elementumId;

    // 插入属性
    const insertQuery = `
      INSERT INTO property (
        elementum_id, 
        key, 
        value_type, 
        sub_type, 
        validation_rules, 
        required
      ) VALUES (
        $1, $2, $3, $4, $5, $6
      ) RETURNING *
    `;

    const params = [
      elementumId,
      transformedData.key,
      transformedData.value_type,
      transformedData.sub_type,
      transformedData.validation_rules ? JSON.stringify(transformedData.validation_rules) : null,
      transformedData.required !== false
    ];

    const result = await db.query(insertQuery, params);

    // 获取elementum名称用于响应
    const elementumQuery = `SELECT name FROM elementum WHERE id = $1`;
    const elementumResult = await db.query(elementumQuery, [elementumId]);

    const property = result.rows[0];
    property.elementum_name = elementumResult.rows[0]?.name;

    return transformPropertyResponse(property);
  } catch (error) {
    console.error('Error creating property:', error);
    throw error;
  }
};

/**
 * 批量创建属性
 * @param {string} elementumId - elementum ID
 * @param {Array} propertiesData - 属性数据数组
 * @returns {Promise<Array>} 创建的属性数组
 */
export const createPropertiesBatch = async (elementumId, propertiesData) => {
  const client = await db.getClient();

  try {
    // 开始事务
    await client.query('BEGIN');

    const createdProperties = [];

    // 获取elementum名称
    const elementumQuery = `SELECT name FROM elementum WHERE id = $1`;
    const elementumResult = await client.query(elementumQuery, [elementumId]);
    const elementumName = elementumResult.rows[0]?.name;

    // 逐个创建属性
    for (const propertyData of propertiesData) {
      const transformedData = transformPropertyRequest(propertyData);

      const insertQuery = `
        INSERT INTO property (
          elementum_id, 
          key, 
          value_type, 
          sub_type, 
          validation_rules, 
          required
        ) VALUES (
          $1, $2, $3, $4, $5, $6
        ) RETURNING *
      `;

      const params = [
        elementumId,
        transformedData.key,
        transformedData.value_type,
        transformedData.sub_type,
        transformedData.validation_rules ? JSON.stringify(transformedData.validation_rules) : null,
        transformedData.required !== false
      ];

      const result = await client.query(insertQuery, params);

      const property = result.rows[0];
      property.elementum_name = elementumName;

      createdProperties.push(transformPropertyResponse(property));
    }

    // 提交事务
    await client.query('COMMIT');

    return createdProperties;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error('Error creating properties batch:', error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 更新属性
 * @param {string} id - 属性ID
 * @param {Object} propertyData - 更新的属性数据
 * @returns {Promise<Object>} 更新后的属性
 */
export const updatePropertyData = async (id, propertyData) => {
  try {
    // 准备数据
    const transformedData = transformPropertyRequest(propertyData);

    // 更新属性
    const updateQuery = `
      UPDATE property SET
        key = $1,
        value_type = $2,
        sub_type = $3,
        validation_rules = $4,
        required = $5
      WHERE id = $6
      RETURNING *
    `;

    const params = [
      transformedData.key,
      transformedData.value_type,
      transformedData.sub_type,
      transformedData.validation_rules ? JSON.stringify(transformedData.validation_rules) : null,
      transformedData.required !== false,
      id
    ];

    const result = await db.query(updateQuery, params);

    if (result.rows.length === 0) {
      throw new Error(`Property with id ${id} not found`);
    }

    // 获取elementum名称用于响应
    const property = result.rows[0];
    const elementumQuery = `SELECT name FROM elementum WHERE id = $1`;
    const elementumResult = await db.query(elementumQuery, [property.elementum_id]);

    property.elementum_name = elementumResult.rows[0]?.name;

    return transformPropertyResponse(property);
  } catch (error) {
    console.error(`Error updating property with id ${id}:`, error);
    throw error;
  }
};

/**
 * 删除属性
 * @param {string} id - 属性ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deletePropertyData = async (id) => {
  try {
    // 首先检查这个属性是否被引用在property_instance表中
    const checkQuery = `
      SELECT COUNT(*) FROM property_instance WHERE property_id = $1
    `;

    const checkResult = await db.query(checkQuery, [id]);

    if (parseInt(checkResult.rows[0].count) > 0) {
      throw new Error(`Cannot delete property with id ${id} because it is referenced in instances`);
    }

    // 删除属性
    const deleteQuery = `DELETE FROM property WHERE id = $1`;
    const result = await db.query(deleteQuery, [id]);

    return result.rowCount > 0;
  } catch (error) {
    console.error(`Error deleting property with id ${id}:`, error);
    throw error;
  }
};

/**
 * 批量删除属性
 * @param {string} elementumId - elementum ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deletePropertiesByElementum = async (elementumId) => {
  const client = await db.getClient();

  try {
    // 开始事务
    await client.query('BEGIN');

    // 检查属性是否被引用
    const checkQuery = `
      SELECT COUNT(*) FROM property_instance pi
      JOIN property p ON pi.property_id = p.id
      WHERE p.elementum_id = $1
    `;

    const checkResult = await client.query(checkQuery, [elementumId]);

    if (parseInt(checkResult.rows[0].count) > 0) {
      throw new Error(`Cannot delete properties for elementum ${elementumId} because they are referenced in instances`);
    }

    // 删除属性
    const deleteQuery = `DELETE FROM property WHERE elementum_id = $1`;
    const result = await client.query(deleteQuery, [elementumId]);

    // 提交事务
    await client.query('COMMIT');

    return result.rowCount > 0;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error(`Error deleting properties for elementum ${elementumId}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};