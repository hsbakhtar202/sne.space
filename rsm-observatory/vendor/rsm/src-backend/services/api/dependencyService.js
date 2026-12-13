// src/services/api/dependencyService.js
import * as db from '../dbConnector.js';
import { transformDependencyResponse, transformDependencyRequest } from '../../utils/transformers.js';

/**
 * 获取所有依赖关系
 * @returns {Promise<Array>} 依赖关系数组
 */
export const getDependencies = async () => {
  try {
    const query = `
      SELECT 
        d.*,
        ant.name as antecedent_name,
        dep.name as dependent_name
      FROM 
        dependency d
      JOIN 
        elementum ant ON d.antecedent_id = ant.id
      JOIN 
        elementum dep ON d.dependent_id = dep.id
      ORDER BY 
        ant.name, dep.name
    `;
    
    const result = await db.query(query);
    return result.rows.map(transformDependencyResponse);
  } catch (error) {
    console.error('Error fetching dependencies:', error);
    throw error;
  }
};

/**
 * 根据Elementum获取依赖关系
 * @param {string} elementumId - elementum ID
 * @returns {Promise<Array>} 依赖关系数组
 */
export const getDependenciesByElementum = async (elementumId) => {
  try {
    const query = `
      SELECT 
        d.*,
        ant.name as antecedent_name,
        dep.name as dependent_name
      FROM 
        dependency d
      JOIN 
        elementum ant ON d.antecedent_id = ant.id
      JOIN 
        elementum dep ON d.dependent_id = dep.id
      WHERE 
        d.antecedent_id = $1 OR d.dependent_id = $1
      ORDER BY 
        ant.name, dep.name
    `;
    
    const result = await db.query(query, [elementumId]);
    return result.rows.map(transformDependencyResponse);
  } catch (error) {
    console.error(`Error fetching dependencies for elementum ${elementumId}:`, error);
    throw error;
  }
};

/**
 * 获取单个依赖关系
 * @param {string} id - 依赖关系ID
 * @returns {Promise<Object>} 依赖关系对象
 */
export const getDependencyById = async (id) => {
  try {
    const query = `
      SELECT 
        d.*,
        ant.name as antecedent_name,
        dep.name as dependent_name
      FROM 
        dependency d
      JOIN 
        elementum ant ON d.antecedent_id = ant.id
      JOIN 
        elementum dep ON d.dependent_id = dep.id
      WHERE 
        d.id = $1
    `;
    
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      throw new Error(`Dependency with id ${id} not found`);
    }
    
    return transformDependencyResponse(result.rows[0]);
  } catch (error) {
    console.error(`Error fetching dependency with id ${id}:`, error);
    throw error;
  }
};

/**
 * 创建新的依赖关系
 * @param {Object} dependencyData - 依赖关系数据
 * @returns {Promise<Object>} 创建的依赖关系
 */
export const createDependencyData = async (dependencyData) => {
  try {
    // 准备数据
    const transformedData = transformDependencyRequest(dependencyData);
    
    // 验证antecedent和dependent是否存在
    const checkElementumsQuery = `
      SELECT id FROM elementum WHERE id IN ($1, $2)
    `;
    
    const checkResult = await db.query(checkElementumsQuery, [
      transformedData.antecedent_id, 
      transformedData.dependent_id
    ]);
    
    if (checkResult.rows.length < 2) {
      throw new Error('One or both elementums do not exist');
    }
    
    // 插入依赖关系
    const insertQuery = `
      INSERT INTO dependency (
        antecedent_id, 
        dependent_id, 
        type, 
        propagation
      ) VALUES (
        $1, $2, $3, $4
      ) RETURNING *
    `;
    
    const params = [
      transformedData.antecedent_id,
      transformedData.dependent_id,
      transformedData.type,
      transformedData.propagation
    ];
    
    const result = await db.query(insertQuery, params);
    
    // 获取elementum名称
    const namesQuery = `
      SELECT id, name FROM elementum WHERE id IN ($1, $2)
    `;
    
    const namesResult = await db.query(namesQuery, [
      transformedData.antecedent_id, 
      transformedData.dependent_id
    ]);
    
    const dependency = result.rows[0];
    
    // 设置名称
    dependency.antecedent_name = namesResult.rows.find(
      row => row.id === dependency.antecedent_id
    )?.name || '';
    
    dependency.dependent_name = namesResult.rows.find(
      row => row.id === dependency.dependent_id
    )?.name || '';
    
    return transformDependencyResponse(dependency);
  } catch (error) {
    console.error('Error creating dependency:', error);
    throw error;
  }
};

/**
 * 更新依赖关系
 * @param {string} id - 依赖关系ID
 * @param {Object} dependencyData - 更新的依赖关系数据
 * @returns {Promise<Object>} 更新后的依赖关系
 */
export const updateDependencyData = async (id, dependencyData) => {
  try {
    // 准备数据
    const transformedData = transformDependencyRequest(dependencyData);
    
    // 验证antecedent和dependent是否存在
    const checkElementumsQuery = `
      SELECT id FROM elementum WHERE id IN ($1, $2)
    `;
    
    const checkResult = await db.query(checkElementumsQuery, [
      transformedData.antecedent_id, 
      transformedData.dependent_id
    ]);
    
    if (checkResult.rows.length < 2) {
      throw new Error('One or both elementums do not exist');
    }
    
    // 更新依赖关系
    const updateQuery = `
      UPDATE dependency SET
        antecedent_id = $1,
        dependent_id = $2,
        type = $3,
        propagation = $4
      WHERE id = $5
      RETURNING *
    `;
    
    const params = [
      transformedData.antecedent_id,
      transformedData.dependent_id,
      transformedData.type,
      transformedData.propagation,
      id
    ];
    
    const result = await db.query(updateQuery, params);
    
    if (result.rows.length === 0) {
      throw new Error(`Dependency with id ${id} not found`);
    }
    
    // 获取elementum名称
    const namesQuery = `
      SELECT id, name FROM elementum WHERE id IN ($1, $2)
    `;
    
    const namesResult = await db.query(namesQuery, [
      transformedData.antecedent_id, 
      transformedData.dependent_id
    ]);
    
    const dependency = result.rows[0];
    
    // 设置名称
    dependency.antecedent_name = namesResult.rows.find(
      row => row.id === dependency.antecedent_id
    )?.name || '';
    
    dependency.dependent_name = namesResult.rows.find(
      row => row.id === dependency.dependent_id
    )?.name || '';
    
    return transformDependencyResponse(dependency);
  } catch (error) {
    console.error(`Error updating dependency with id ${id}:`, error);
    throw error;
  }
};

/**
 * 获取指定Elementum作为依赖方的所有直接依赖关系
 * @param {string} dependentElementumId - 依赖方 elementum ID
 * @returns {Promise<Array>} 依赖关系数组 (包含 antecedent_name)
 */
export const getDependenciesByDependent = async (dependentElementumId) => {
  console.log(`DEBUG: dependencyService - getDependenciesByDependent called for dependent ID: ${dependentElementumId}`);
  try {
    const query = `
      SELECT 
        d.id,
        d.antecedent_id,
        d.dependent_id,
        d.type,
        d.propagation,
        ant.name as antecedent_name -- Include antecedent name
      FROM 
        dependency d
      JOIN 
        elementum ant ON d.antecedent_id = ant.id
      WHERE 
        d.dependent_id = $1
      -- Optional: Filter for types that require linking on creation, e.g., DIRECT
      -- AND d.type = 'DIRECT' 
      ORDER BY 
        ant.name
    `;
    
    const result = await db.query(query, [dependentElementumId]);
    console.log(`DEBUG: dependencyService - Found ${result.rows.length} dependencies for dependent ID: ${dependentElementumId}`);
    // We map here to ensure consistency, even though transformDependencyResponse might not use antecedent_name yet
    return result.rows.map(row => ({
      ...transformDependencyResponse(row),
      antecedent_name: row.antecedent_name // Explicitly add antecedent_name
    }));
  } catch (error) {
    console.error(`Error fetching dependencies for dependent elementum ${dependentElementumId}:`, error);
    throw error;
  }
};

/**
 * 删除依赖关系
 * @param {string} id - 依赖关系ID
 * @returns {Promise<boolean>} 删除是否成功
 */
export const deleteDependencyData = async (id) => {
  try {
    const deleteQuery = `DELETE FROM dependency WHERE id = $1`;
    const result = await db.query(deleteQuery, [id]);
    
    return result.rowCount > 0;
  } catch (error) {
    console.error(`Error deleting dependency with id ${id}:`, error);
    throw error;
  }
};

/**
 * NEW: Get the upstream dependency tree for a given elementum.
 * Recursively finds all antecedents (elementums the given one depends on).
 * @param {string} startElementumId - The ID of the elementum to start the tree from.
 * @param {number} maxDepth - Maximum recursion depth to prevent infinite loops (optional, default 5).
 * @returns {Promise<Object | null>} A nested object representing the dependency tree, or null if not found.
 * Tree structure: { id, name, type, description, children: [...] }
 */
export const getUpstreamDependencyTree = async (startElementumId, maxDepth = 5) => {
  console.log(`DEBUG: dependencyService - getUpstreamDependencyTree called for ID: ${startElementumId}, maxDepth: ${maxDepth}`);
  try {
    // Refined query to directly give parent-child relationships upwards
    const query = `
      WITH RECURSIVE upstream_hierarchy AS (
        -- Anchor: Start elementum
        SELECT 
          e.id as elementum_id,
          CAST(NULL AS UUID) as parent_id, -- Root has no parent in this context
          CAST(NULL AS UUID) as dependency_rule_id, -- No rule defines the root itself in this upstream context
          e.name,
          e.type,
          e.description,
          0 as depth
        FROM elementum e 
        WHERE e.id = $1
        
        UNION ALL
        
        -- Recursive: Find direct antecedents (parents)
        SELECT 
          d.antecedent_id as elementum_id, 
          d.dependent_id as parent_id,
          d.id as dependency_rule_id, -- Select the dependency rule ID
          ant.name,
          ant.type,
          ant.description,
          uh.depth + 1
        FROM dependency d
        JOIN elementum ant ON d.antecedent_id = ant.id
        JOIN upstream_hierarchy uh ON d.dependent_id = uh.elementum_id
        WHERE uh.depth < $2 AND d.antecedent_id IS NOT NULL
      )
      SELECT DISTINCT elementum_id, parent_id, name, type, description, depth,
             dependency_rule_id -- Include rule ID in final selection
      FROM upstream_hierarchy;
    `;
      
    const result = await db.query(query, [startElementumId, maxDepth]);
    const flatNodes = result.rows;
    console.log(`DEBUG: dependencyService - Refined query found ${flatNodes.length} nodes for upstream hierarchy.`);

    if (flatNodes.length === 0) {
      // If the start node wasn't even found, return null
      return null;
    }
    
    // If only the start node is found (no parents/antecedents)
    if (flatNodes.length === 1 && flatNodes[0].elementum_id === startElementumId) {
        const startNode = flatNodes[0];
        return {
            id: startNode.elementum_id,
            name: startNode.name,
            type: startNode.type,
            description: startNode.description,
            children: []
        };
    }

    // Build the tree using the parent_id links
    const nodesById = {};
    // Use Promise.all to fetch parallel dependencies concurrently while building nodes
    const nodePromises = flatNodes.map(async (node) => {
      // Fetch parallel dependencies (other direct children of this node's parent)
      // We actually want other elementums that depend on the *current* node (which is an antecedent in the upstream path)
      const parallelDeps = await getDownstreamDependents(node.elementum_id);
      
      nodesById[node.elementum_id] = {
         id: node.elementum_id,
         name: node.name,
         type: node.type,
         description: node.description,
         dependencyRuleId: node.dependency_rule_id, // Store the rule ID
         children: [],
         parallelChildren: parallelDeps // Store fetched parallel deps
      };
    });
    await Promise.all(nodePromises); // Wait for all parallel fetches to complete

    let root = null;
    flatNodes.forEach(node => {
        if (node.parent_id && nodesById[node.parent_id]) {
           nodesById[node.parent_id].children.push(nodesById[node.elementum_id]);
           // Filter out the current child from the parent's parallel list
           if (nodesById[node.parent_id].parallelChildren) {
               nodesById[node.parent_id].parallelChildren = 
                   nodesById[node.parent_id].parallelChildren.filter(pChild => pChild.id !== node.elementum_id);
           }
        } 
        if (node.elementum_id === startElementumId) {
           root = nodesById[node.elementum_id];
        }
    });

    // Final check for root node
    if (!root && nodesById[startElementumId]) {
        root = nodesById[startElementumId];
    }
      
    console.log("DEBUG: dependencyService - Constructed upstream tree with parallels:", root ? JSON.stringify(root, null, 2) : null);
    return root; // Return the constructed tree starting from startElementumId

  } catch (error) {
    console.error(`Error fetching upstream dependency tree for elementum ${startElementumId}:`, error);
    throw error; // Re-throw the error to be handled by the caller
  }
};

/**
 * NEW: Get direct downstream dependents for a given elementum.
 * Finds elementums that have the given ID as their antecedent in a dependency rule.
 * @param {string} antecedentId - The ID of the elementum acting as the antecedent.
 * @returns {Promise<Array>} Array of dependent elementum objects { id, name, type, description }
 */
export const getDownstreamDependents = async (antecedentId) => {
  console.log(`DEBUG: dependencyService - getDownstreamDependents called for antecedent ID: ${antecedentId}`);
  try {
    const query = `
      SELECT DISTINCT
        dep_elem.id,
        dep_elem.name,
        dep_elem.type,
        dep_elem.description
      FROM dependency d
      JOIN elementum dep_elem ON d.dependent_id = dep_elem.id
      WHERE d.antecedent_id = $1;
    `;
    const result = await db.query(query, [antecedentId]);
    console.log(`DEBUG: dependencyService - Found ${result.rows.length} downstream dependents for ${antecedentId}`);
    return result.rows; // Return basic details
  } catch (error) {
    console.error(`Error fetching downstream dependents for elementum ${antecedentId}:`, error);
    throw error; // Re-throw the error
  }
};

/**
 * Validates if a dependency operation is allowed based on propagation rules
 * @param {string} antecedentId - The ID of the antecedent elementum
 * @param {string} dependentId - The ID of the dependent elementum
 * @param {string} operation - The operation being performed ('CREATE', 'UPDATE', 'DELETE')
 * @returns {Promise<{isValid: boolean, message: string}>} Validation result with message
 */
export const validateDependencyPropagation = async (antecedentId, dependentId, operation) => {
  console.log(`DEBUG: Validating dependency propagation: ${operation} antecedent=${antecedentId}, dependent=${dependentId}`);
  try {
    // Find the dependency rule between these elementums
    const query = `
      SELECT 
        d.*,
        ant.name as antecedent_name,
        dep.name as dependent_name
      FROM 
        dependency d
      JOIN 
        elementum ant ON d.antecedent_id = ant.id
      JOIN 
        elementum dep ON d.dependent_id = dep.id
      WHERE 
        d.antecedent_id = $1 AND d.dependent_id = $2
    `;
    
    const result = await db.query(query, [antecedentId, dependentId]);
    
    if (result.rows.length === 0) {
      return { 
        isValid: false, 
        message: 'No dependency relationship exists between these elements' 
      };
    }
    
    const dependency = result.rows[0];
    const { type, propagation, antecedent_name, dependent_name } = dependency;
    
    // Apply rules based on dependency type and propagation rule
    switch(operation) {
      case 'CREATE':
        // For creating a dependent, enforce DIRECT dependencies with RESTRICT
        if (type === 'DIRECT' && propagation === 'RESTRICT') {
          // Need to check if antecedent instance exists
          return { 
            isValid: true, 
            message: `${antecedent_name} must exist for ${dependent_name} to be created (RESTRICT)`,
            isRequired: true
          };
        } 
        else if (type === 'DIRECT' && propagation === 'CASCADE') {
          return { 
            isValid: true, 
            message: `${antecedent_name} is required. Changes to ${antecedent_name} will cascade to ${dependent_name}`,
            isRequired: true
          };
        }
        else if (type === 'DIRECT' && propagation === 'SET_NULL') {
          return { 
            isValid: true, 
            message: `${antecedent_name} reference can be set to null if ${antecedent_name} is deleted`,
            isRequired: false
          };
        }
        else if (type === 'INVERSE') {
          // INVERSE dependencies affect the antecedent, not enforced when creating
          return { 
            isValid: true, 
            message: `Changes to ${dependent_name} will affect ${antecedent_name}`,
            isRequired: false
          };
        }
        else if (type === 'BIDIRECTIONAL') {
          return { 
            isValid: true, 
            message: `${antecedent_name} and ${dependent_name} mutually influence each other`,
            isRequired: propagation === 'RESTRICT'
          };
        }
        break;
        
      case 'UPDATE':
      case 'DELETE':
        // For updating/deleting antecedent, check CASCADE/RESTRICT/SET_NULL rules
        if (type === 'DIRECT' && propagation === 'RESTRICT') {
          return { 
            isValid: false, 
            message: `Cannot ${operation.toLowerCase()} ${antecedent_name} because ${dependent_name} depends on it`
          };
        }
        else if (type === 'DIRECT' && propagation === 'CASCADE') {
          return { 
            isValid: true, 
            message: `${operation}ing ${antecedent_name} will cascade changes to ${dependent_name}`
          };
        }
        else if (type === 'DIRECT' && propagation === 'SET_NULL') {
          return { 
            isValid: true, 
            message: `${dependent_name} references to ${antecedent_name} will be set to null`
          };
        }
        break;
    }
    
    // Default case
    return { 
      isValid: true, 
      message: 'Operation allowed with dependency type: ' + type + ', propagation: ' + propagation,
      isRequired: false
    };
    
  } catch (error) {
    console.error(`Error validating dependency propagation:`, error);
    throw error;
  }
};

/**
 * Check if a dependency has existing instances with dependent relationships
 * @param {string} antecedentId - The ID of the antecedent elementum
 * @param {string} dependentId - The ID of the dependent elementum
 * @returns {Promise<boolean>} True if dependencies exist
 */
export const hasDependentInstances = async (antecedentId, dependentId) => {
  try {
    // Query to check for any instances of dependent that reference antecedent instances
    const query = `
      SELECT COUNT(*) 
      FROM instance_dependency id
      JOIN elementum_instance ant_inst ON id.antecedent_instance_id = ant_inst.id
      JOIN elementum_instance dep_inst ON id.dependent_instance_id = dep_inst.id
      WHERE ant_inst.elementum_id = $1 AND dep_inst.elementum_id = $2
    `;
    
    const result = await db.query(query, [antecedentId, dependentId]);
    return parseInt(result.rows[0].count) > 0;
  } catch (error) {
    console.error(`Error checking for dependent instances:`, error);
    throw error;
  }
};

// Ensure service proxy exports it if needed (depends on serviceProxy setup)