// src/services/api/elementumService.js
import * as db from '../dbConnector.js';
import { transformElementumResponse, transformElementumRequest } from '../../utils/transformers.js';


/**
 * 获取所有elementums
 * @returns {Promise<Array>} elementum数组
 */
export const getElementums = async () => {
  try {
    const query = `
      SELECT 
        e.*,
        s.name as source_name
      FROM 
        elementum e
      LEFT JOIN 
        source s ON e.source_id = s.id
      ORDER BY 
        e.name
    `;
    
    const result = await db.query(query);
    return result.rows.map(transformElementumResponse);
  } catch (error) {
    console.error('Error fetching elementums:', error);
    throw error;
  }
};

/**
 * 获取单个elementum
 * @param {string} id - elementum ID
 * @returns {Promise<Object>} elementum 对象
 */
export const getElementumById = async (id) => {
  try {
    const query = `
      SELECT 
        e.*,
        s.name as source_name  
      FROM 
        elementum e
      LEFT JOIN 
        source s ON e.source_id = s.id
      WHERE 
        e.id = $1
    `;
    
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      throw new Error(`Elementum with id ${id} not found`);
    }
    
    return transformElementumResponse(result.rows[0]);
  } catch (error) {
    console.error(`Error fetching elementum with id ${id}:`, error);
    throw error;
  }
};

/**
 * 创建新的elementum
 * @param {Object} elementumData - elementum 数据
 * @returns {Promise<Object>} 创建的 elementum
 */
export const createElementumData = async (elementumData) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 准备数据
    const transformedData = transformElementumRequest(elementumData);
    
    // 插入elementum
    const insertQuery = `
      INSERT INTO elementum (
        type, 
        code, 
        name, 
        description, 
        source_id, 
        is_instantiable,
        instance_schema
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7
      ) RETURNING *
    `;
    
    const params = [
      transformedData.type,
      transformedData.code,
      transformedData.name,
      transformedData.description,
      transformedData.source_id,
      transformedData.is_instantiable !== false,
      elementumData.instance_schema ? JSON.stringify(elementumData.instance_schema) : null
    ];
    
    const elementumResult = await client.query(insertQuery, params);
    const elementum = elementumResult.rows[0];
    
    // 提交事务
    await client.query('COMMIT');
    
    return transformElementumResponse(elementum);
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error('Error creating elementum:', error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 更新elementum
 * @param {string} id - elementum ID
 * @param {Object} elementumData - 更新的 elementum 数据
 * @returns {Promise<Object>} 更新后的 elementum
 */
export const updateElementumData = async (id, elementumData) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 准备数据
    const transformedData = transformElementumRequest(elementumData);
    
    // 更新elementum
    const updateQuery = `
      UPDATE elementum SET
        type = $1,
        code = $2,
        name = $3,
        description = $4,
        source_id = $5,
        is_instantiable = $6,
        instance_schema = $7,
        updated_at = NOW()
      WHERE id = $8
      RETURNING *
    `;
    
    const params = [
      transformedData.type,
      transformedData.code,
      transformedData.name,
      transformedData.description,
      transformedData.source_id,
      transformedData.is_instantiable !== false,
      elementumData.instance_schema ? JSON.stringify(elementumData.instance_schema) : null,
      id
    ];
    
    const result = await client.query(updateQuery, params);
    
    if (result.rows.length === 0) {
      throw new Error(`Elementum with id ${id} not found`);
    }
    
    const elementum = result.rows[0];
    
    // 提交事务
    await client.query('COMMIT');
    
    return transformElementumResponse(elementum);
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error(`Error updating elementum with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 删除elementum
 * @param {string} id - elementum ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deleteElementumData = async (id) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 首先删除依赖这个elementum的记录
    // 1. 删除属性
    await client.query('DELETE FROM property WHERE elementum_id = $1', [id]);
    
    // 2. 删除依赖关系
    await client.query('DELETE FROM dependency WHERE antecedent_id = $1 OR dependent_id = $1', [id]);
    
    // 3. 删除验证规则
    await client.query('DELETE FROM validation WHERE elementum_id = $1', [id]);
    
    // 4. 删除访问权限
    await client.query('DELETE FROM access_grant WHERE elementum_id = $1', [id]);
    
    // 5. 删除转换（praxis）关系
    await client.query(`
      DELETE FROM praxis 
      WHERE source_elementum_id = $1 OR target_elementum_id = $1
    `, [id]);
    
    // 最后删除elementum本身
    const result = await client.query('DELETE FROM elementum WHERE id = $1', [id]);
    
    // 提交事务
    await client.query('COMMIT');
    
    return result.rowCount > 0;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error(`Error deleting elementum with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 根据类型获取elementums
 * @param {string} type - elementum类型 (META, STRUCTURAL, COMPOSITE)
 * @returns {Promise<Array>} elementum数组
 */
export const getElementumsByType = async (type) => {
  try {
    const query = `
      SELECT 
        e.*,
        s.name as source_name
      FROM 
        elementum e
      LEFT JOIN 
        source s ON e.source_id = s.id
      WHERE 
        e.type = $1
      ORDER BY 
        e.name
    `;
    
    const result = await db.query(query, [type]);
    return result.rows.map(transformElementumResponse);
  } catch (error) {
    console.error(`Error fetching elementums of type ${type}:`, error);
    throw error;
  }
};

/**
 * 根据来源获取elementums
 * @param {string} sourceId - 来源ID
 * @returns {Promise<Array>} elementum数组
 */
export const getElementumsBySource = async (sourceId) => {
  try {
    const query = `
      SELECT 
        e.*,
        s.name as source_name
      FROM 
        elementum e
      LEFT JOIN 
        source s ON e.source_id = s.id
      WHERE 
        e.source_id = $1
      ORDER BY 
        e.name
    `;
    
    const result = await db.query(query, [sourceId]);
    return result.rows.map(transformElementumResponse);
  } catch (error) {
    console.error(`Error fetching elementums for source ${sourceId}:`, error);
    throw error;
  }
};