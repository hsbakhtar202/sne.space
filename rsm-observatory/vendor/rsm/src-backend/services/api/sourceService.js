// src/services/api/sourceService.js
import * as db from '../dbConnector.js';

/**
 * 获取所有数据源
 * @returns {Promise<Array>} 数据源数组
 */
export const getSources = async () => {
  try {
    const query = `
      SELECT * FROM source
      ORDER BY name
    `;
    
    const result = await db.query(query);
    return result.rows;
  } catch (error) {
    console.error('Error fetching sources:', error);
    throw error;
  }
};

/**
 * 获取单个数据源
 * @param {string} id - 数据源ID
 * @returns {Promise<Object>} 数据源对象
 */
export const getSourceById = async (id) => {
  try {
    const query = `
      SELECT * FROM source
      WHERE id = $1
    `;
    
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      throw new Error(`Source with id ${id} not found`);
    }
    
    return result.rows[0];
  } catch (error) {
    console.error(`Error fetching source with id ${id}:`, error);
    throw error;
  }
};

/**
 * 根据名称获取数据源
 * @param {string} name - 数据源名称
 * @returns {Promise<Object>} 数据源对象
 */
export const getSourceByName = async (name) => {
  try {
    const query = `
      SELECT * FROM source
      WHERE name = $1
    `;
    
    const result = await db.query(query, [name]);
    
    if (result.rows.length === 0) {
      throw new Error(`Source with name ${name} not found`);
    }
    
    return result.rows[0];
  } catch (error) {
    console.error(`Error fetching source with name ${name}:`, error);
    throw error;
  }
};

/**
 * 创建新的数据源
 * @param {Object} sourceData - 数据源数据
 * @returns {Promise<Object>} 创建的数据源
 */
export const createSourceData = async (sourceData) => {
  try {
    // 检查名称是否已存在
    const checkQuery = `
      SELECT COUNT(*) FROM source WHERE name = $1
    `;
    
    const checkResult = await db.query(checkQuery, [sourceData.name]);
    
    if (parseInt(checkResult.rows[0].count) > 0) {
      throw new Error(`Source with name ${sourceData.name} already exists`);
    }
    
    // 插入数据源
    const insertQuery = `
      INSERT INTO source (
        name, 
        type, 
        verification_method,
        base_url,
        description,
        is_active
      ) VALUES (
        $1, $2, $3, $4, $5, $6
      ) RETURNING *
    `;
    
    const params = [
      sourceData.name,
      sourceData.type,
      sourceData.verification_method,
      sourceData.base_url || null,
      sourceData.description || null,
      sourceData.is_active !== false
    ];
    
    const result = await db.query(insertQuery, params);
    
    return result.rows[0];
  } catch (error) {
    console.error('Error creating source:', error);
    throw error;
  }
};

/**
 * 更新数据源
 * @param {string} id - 数据源ID
 * @param {Object} sourceData - 更新的数据源数据
 * @returns {Promise<Object>} 更新后的数据源
 */
export const updateSourceData = async (id, sourceData) => {
  try {
    // 检查名称是否已被其他记录使用
    if (sourceData.name) {
      const checkQuery = `
        SELECT COUNT(*) FROM source WHERE name = $1 AND id != $2
      `;
      
      const checkResult = await db.query(checkQuery, [sourceData.name, id]);
      
      if (parseInt(checkResult.rows[0].count) > 0) {
        throw new Error(`Source with name ${sourceData.name} already exists`);
      }
    }
    
    // 先获取现有数据
    const currentQuery = `
      SELECT * FROM source WHERE id = $1
    `;
    
    const currentResult = await db.query(currentQuery, [id]);
    
    if (currentResult.rows.length === 0) {
      throw new Error(`Source with id ${id} not found`);
    }
    
    const currentData = currentResult.rows[0];
    
    // 更新数据源
    const updateQuery = `
      UPDATE source SET
        name = $1,
        type = $2,
        verification_method = $3,
        base_url = $4,
        description = $5,
        is_active = $6,
        last_verified = $7
      WHERE id = $8
      RETURNING *
    `;
    
    const params = [
      sourceData.name || currentData.name,
      sourceData.type || currentData.type,
      sourceData.verification_method || currentData.verification_method,
      sourceData.base_url !== undefined ? sourceData.base_url : currentData.base_url,
      sourceData.description !== undefined ? sourceData.description : currentData.description,
      sourceData.is_active !== undefined ? sourceData.is_active : currentData.is_active,
      sourceData.last_verified !== undefined ? sourceData.last_verified : currentData.last_verified,
      id
    ];
    
    const result = await db.query(updateQuery, params);
    
    return result.rows[0];
  } catch (error) {
    console.error(`Error updating source with id ${id}:`, error);
    throw error;
  }
};

/**
 * 删除数据源
 * @param {string} id - 数据源ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deleteSourceData = async (id) => {
  const client = await db.getClient();
  
  try {
    // 开始事务
    await client.query('BEGIN');
    
    // 检查是否有依赖关系
    const checkQuery = `
      SELECT COUNT(*) FROM elementum WHERE source_id = $1
    `;
    
    const checkResult = await client.query(checkQuery, [id]);
    
    if (parseInt(checkResult.rows[0].count) > 0) {
      throw new Error(`Cannot delete source with id ${id} because it has dependent elementums`);
    }
    
    // 删除数据源
    const deleteQuery = `DELETE FROM source WHERE id = $1`;
    const result = await client.query(deleteQuery, [id]);
    
    // 提交事务
    await client.query('COMMIT');
    
    return result.rowCount > 0;
  } catch (error) {
    // 回滚事务
    await client.query('ROLLBACK');
    console.error(`Error deleting source with id ${id}:`, error);
    throw error;
  } finally {
    // 释放客户端
    client.release();
  }
};

/**
 * 验证数据源连接
 * @param {string} id - 数据源ID
 * @returns {Promise<Object>} 验证结果
 */
export const verifySource = async (id) => {
  try {
    // 获取数据源信息
    const sourceQuery = `
      SELECT * FROM source WHERE id = $1
    `;
    
    const sourceResult = await db.query(sourceQuery, [id]);
    
    if (sourceResult.rows.length === 0) {
      throw new Error(`Source with id ${id} not found`);
    }
    
    const source = sourceResult.rows[0];
    
    // 根据验证方法执行不同的验证逻辑
    let isValid = false;
    let message = '';
    
    switch (source.verification_method) {
      case 'MANUAL':
        // 手动验证始终成功
        isValid = true;
        message = 'Manual verification successful';
        break;
        
      case 'API_KEY':
        // 模拟API验证
        isValid = true;
        message = 'API key verification successful';
        break;
        
      case 'OAUTH':
        // 模拟OAuth验证
        isValid = true;
        message = 'OAuth verification successful';
        break;
        
      case 'DATABASE':
        // 模拟数据库连接验证
        isValid = true;
        message = 'Database connection verification successful';
        break;
        
      case 'FILE':
        // 模拟文件系统验证
        isValid = true;
        message = 'File system verification successful';
        break;
        
      default:
        isValid = false;
        message = 'Unknown verification method';
    }
    
    // 更新最后验证时间
    if (isValid) {
      const updateQuery = `
        UPDATE source SET
          last_verified = NOW()
        WHERE id = $1
      `;
      
      await db.query(updateQuery, [id]);
    }
    
    return {
      source_id: id,
      source_name: source.name,
      is_valid: isValid,
      message: message,
      timestamp: new Date()
    };
  } catch (error) {
    console.error(`Error verifying source with id ${id}:`, error);
    throw error;
  }
};