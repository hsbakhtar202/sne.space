// src/services/api/accessGrantService.js
import * as db from '../dbConnector.js';
import { transformAccessGrantResponse, transformAccessGrantRequest } from '../../utils/transformers.js';

/**
 * 获取访问授权
 * @param {Object} params - 查询参数（roleId, elementumId, permission）
 * @returns {Promise<Array>} 授权数组
 */
export const getAccessGrants = async (params = {}) => {
  try {
    // 构建查询条件
    const conditions = [];
    const queryParams = [];
    
    if (params.roleId) {
      conditions.push(`ag.role_id = $${queryParams.length + 1}`);
      queryParams.push(params.roleId);
    }
    
    if (params.elementumId) {
      conditions.push(`ag.elementum_id = $${queryParams.length + 1}`);
      queryParams.push(params.elementumId);
    }
    
    if (params.permission) {
      conditions.push(`ag.permission = $${queryParams.length + 1}`);
      queryParams.push(params.permission);
    }
    
    // 构建WHERE子句
    const whereClause = conditions.length > 0 
      ? `WHERE ${conditions.join(' AND ')}` 
      : '';
    
    // 执行查询
    const query = `
      SELECT 
        ag.*,
        r.name as role_name,
        e.name as elementum_name
      FROM 
        access_grant ag
      JOIN 
        role r ON ag.role_id = r.id
      JOIN 
        elementum e ON ag.elementum_id = e.id
      ${whereClause}
      ORDER BY 
        r.name, e.name, ag.permission
    `;
    
    const result = await db.query(query, queryParams);
    return result.rows.map((row) => ({
      ...transformAccessGrantResponse(row),
      role_name: row.role_name,
      elementum_name: row.elementum_name,
    }));
  } catch (error) {
    console.error('Error fetching access grants:', error);
    throw error;
  }
};

/**
 * 添加访问授权
 * @param {Object} grantData - 授权数据
 * @returns {Promise<Object>} 创建的授权
 */
export const addAccessGrant = async (grantData) => {
  try {
    // 检查是否已存在相同的授权
    const checkQuery = `
      SELECT COUNT(*) FROM access_grant 
      WHERE role_id = $1 AND elementum_id = $2 AND permission = $3
    `;
    
    const checkParams = [
      grantData.role_id,
      grantData.elementum_id,
      grantData.permission
    ];
    
    const checkResult = await db.query(checkQuery, checkParams);
    
    if (parseInt(checkResult.rows[0].count) > 0) {
      throw new Error('This access grant already exists');
    }
    
    // 准备数据
    const transformedData = transformAccessGrantRequest(grantData);
    
    // 检查角色和elementum是否存在
    const existenceQuery = `
      SELECT 
        (SELECT COUNT(*) FROM role WHERE id = $1) as role_exists,
        (SELECT COUNT(*) FROM elementum WHERE id = $2) as elementum_exists
    `;
    
    const existenceParams = [
      transformedData.role_id,
      transformedData.elementum_id
    ];
    
    const existenceResult = await db.query(existenceQuery, existenceParams);
    
    if (parseInt(existenceResult.rows[0].role_exists) === 0) {
      throw new Error(`Role with id ${transformedData.role_id} not found`);
    }
    
    if (parseInt(existenceResult.rows[0].elementum_exists) === 0) {
      throw new Error(`Elementum with id ${transformedData.elementum_id} not found`);
    }
    
    // 插入授权
    const insertQuery = `
      INSERT INTO access_grant (
        role_id, 
        elementum_id, 
        permission
      ) VALUES (
        $1, $2, $3
      ) RETURNING *
    `;
    
    const insertParams = [
      transformedData.role_id,
      transformedData.elementum_id,
      transformedData.permission
    ];
    
    const result = await db.query(insertQuery, insertParams);
    
    // 获取角色和elementum名称
    const namesQuery = `
      SELECT 
        (SELECT name FROM role WHERE id = $1) as role_name,
        (SELECT name FROM elementum WHERE id = $2) as elementum_name
    `;
    
    const namesParams = [
      transformedData.role_id,
      transformedData.elementum_id
    ];
    
    const namesResult = await db.query(namesQuery, namesParams);
    
    const grant = result.rows[0];
    grant.role_name = namesResult.rows[0].role_name;
    grant.elementum_name = namesResult.rows[0].elementum_name;
    
    return transformAccessGrantResponse(grant);
  } catch (error) {
    console.error('Error adding access grant:', error);
    throw error;
  }
};

/**
 * 移除访问授权
 * @param {Object} params - 参数（grantId或组合roleId, elementumId, permission）
 * @returns {Promise<boolean>} 移除是否成功
 */
export const removeAccessGrant = async (params) => {
  try {
    let deleteQuery;
    let queryParams;
    
    if (params.grantId) {
      // 通过ID删除
      deleteQuery = `DELETE FROM access_grant WHERE id = $1`;
      queryParams = [params.grantId];
    } else if (params.roleId && params.elementumId && params.permission) {
      // 通过组合条件删除
      deleteQuery = `
        DELETE FROM access_grant 
        WHERE role_id = $1 AND elementum_id = $2 AND permission = $3
      `;
      queryParams = [params.roleId, params.elementumId, params.permission];
    } else if (params.roleId && params.elementumId) {
      // 删除角色对元素的所有权限
      deleteQuery = `
        DELETE FROM access_grant 
        WHERE role_id = $1 AND elementum_id = $2
      `;
      queryParams = [params.roleId, params.elementumId];
    } else {
      throw new Error('Invalid parameters for removing access grant');
    }
    
    const result = await db.query(deleteQuery, queryParams);
    
    return result.rowCount > 0;
  } catch (error) {
    console.error('Error removing access grant:', error);
    throw error;
  }
};

/**
 * Assign a user to a role
 * @param {Object} params - Parameters including roleId and systemUserId
 * @returns {Promise<Object>} Result of the assignment
 */
export const assignUserToRole = async (params) => {
  const { roleId, systemUserId } = params;
  
  if (!roleId || !systemUserId) {
    throw new Error('Both roleId and systemUserId are required for assignment');
  }
  
  try {
    // 1. Check if the role exists
    const roleCheckQuery = `SELECT * FROM role WHERE id = $1`;
    const roleCheckResult = await db.query(roleCheckQuery, [roleId]);
    
    if (roleCheckResult.rows.length === 0) {
      throw new Error(`Role with ID ${roleId} not found`);
    }
    
    const role = roleCheckResult.rows[0];
    
    // 2. Check if the system_user exists and get current access_grants
    const userCheckQuery = `SELECT * FROM system_user WHERE id = $1`;
    const userCheckResult = await db.query(userCheckQuery, [systemUserId]);
    
    if (userCheckResult.rows.length === 0) {
      throw new Error(`System user with ID ${systemUserId} not found`);
    }
    
    const user = userCheckResult.rows[0];
    const currentAccessGrants = user.access_grants || [];
    
    // 3. Get all the access grants for this role
    const roleGrantsQuery = `SELECT id FROM access_grant WHERE role_id = $1`;
    const roleGrantsResult = await db.query(roleGrantsQuery, [roleId]);
    const roleGrantIds = roleGrantsResult.rows.map(row => row.id);
    
    if (roleGrantIds.length === 0) {
      // Role exists but has no grants, consider this a partial success
      return {
        success: true,
        message: 'User assigned to role, but role has no access grants',
        isNewAssignment: true,
        roleName: role.name,
        grantCount: 0
      };
    }
    
    // 4. Check if the user already has all these role's grants
    const userAlreadyHasAllGrants = roleGrantIds.every(grantId => 
      currentAccessGrants.includes(grantId)
    );
    
    if (userAlreadyHasAllGrants) {
      return {
        success: true,
        message: 'User already has all access grants for this role',
        isNewAssignment: false,
        roleName: role.name
      };
    }
    
    // 5. Add the role's grants to the user's grants (remove duplicates)
    const newUserGrants = [...new Set([...currentAccessGrants, ...roleGrantIds])];
    
    const updateUserQuery = `
      UPDATE system_user 
      SET access_grants = $1 
      WHERE id = $2
      RETURNING id
    `;
    
    await db.query(updateUserQuery, [newUserGrants, systemUserId]);
    
    return {
      success: true,
      message: 'User successfully assigned to role by adding access grants',
      isNewAssignment: true,
      roleName: role.name,
      grantCount: roleGrantIds.length
    };
  } catch (error) {
    console.error('Error assigning user to role:', error);
    throw error;
  }
};