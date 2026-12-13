// src/services/api/cycloService.js
import * as db from '../dbConnector.js';
import { transformCycloResponse, transformCycloRequest } from '../../utils/transformers.js';

// 获取所有工作流
export const getCyclos = async () => {
  console.log("DEBUG: cycloService - getCyclos called");
  try {
    const query = `
      SELECT c.* 
      FROM cyclo c 
      ORDER BY c.name -- Or c.created_at DESC
    `;
    const result = await db.query(query);
    console.log(`DEBUG: cycloService - Found ${result.rows.length} cyclo entries`);
    return result.rows.map(transformCycloResponse);
  } catch (error) {
    console.error("Error fetching cyclos:", error);
    throw error;
  }
};

// 获取单个工作流
export const getCycloById = async (id) => {
  try {
    const query = `
      SELECT *
      FROM cyclo
      WHERE id = $1
    `;
    
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      throw new Error(`Cyclo with id ${id} not found`);
    }
    
    return transformCycloResponse(result.rows[0]);
  } catch (error) {
    console.error(`Error fetching cyclo with id ${id}:`, error);
    throw error;
  }
};

// 创建新的工作流
export const createCycloData = async (cycloData) => {
  try {
    // 准备数据
    const transformedData = transformCycloRequest(cycloData);
    
    // 插入Cyclo
    const insertQuery = `
      INSERT INTO cyclo (
        name,
        description,
        status
      ) VALUES (
        $1, $2, $3
      ) RETURNING *
    `;
    
    const params = [
      transformedData.name,
      transformedData.description,
      transformedData.status || 'PENDING'
    ];
    
    const result = await db.query(insertQuery, params);
    
    return transformCycloResponse(result.rows[0]);
  } catch (error) {
    console.error('Error creating cyclo:', error);
    throw error;
  }
};

// 更新工作流
export const updateCycloData = async (id, cycloData) => {
  try {
    // 准备数据
    const transformedData = transformCycloRequest(cycloData);
    
    // 更新Cyclo
    const updateQuery = `
      UPDATE cyclo SET
        name = $1,
        description = $2,
        status = $3,
        updated_at = NOW()
      WHERE id = $4
      RETURNING *
    `;
    
    const params = [
      transformedData.name,
      transformedData.description,
      transformedData.status,
      id
    ];
    
    const result = await db.query(updateQuery, params);
    
    if (result.rows.length === 0) {
      throw new Error(`Cyclo with id ${id} not found`);
    }
    
    return transformCycloResponse(result.rows[0]);
  } catch (error) {
    console.error(`Error updating cyclo with id ${id}:`, error);
    throw error;
  }
};

// 删除工作流
export const deleteCycloData = async (id) => {
  console.log(`DEBUG: cycloService - deleteCyclo called for ${id}`);
  // TODO: Implement delete logic, potentially deleting related cyclo_praxis entries first
  // For now, just simulate success
  await db.query('DELETE FROM cyclo WHERE id = $1', [id]); // Basic delete
  console.log(`DEBUG: cycloService - Attempted delete for cyclo ${id}`);
  return true; // Assume success for now
};

// Proxy methods for API consistency
export const createCyclo = createCycloData;
export const updateCyclo = updateCycloData;
export const deleteCyclo = deleteCycloData;

// 获取工作流关联的Praxis
export const getCycloPraxesData = async (cycloId) => {
  try {
    const query = `
      SELECT cp.*, p.name as praxis_name
      FROM cyclo_praxis cp
      JOIN praxis p ON cp.praxis_id = p.id
      WHERE cp.cyclo_id = $1
      ORDER BY cp.sequence
    `;
    
    const result = await db.query(query, [cycloId]);
    return result.rows;
  } catch (error) {
    console.error(`Error fetching praxes for cyclo ${cycloId}:`, error);
    throw error;
  }
};

// 添加Praxis到工作流
export const addCycloPraxisData = async (cycloPraxisData) => {
  try {
    const { cyclo_id, praxis_id, sequence } = cycloPraxisData;
    
    // 插入关联记录
    const insertQuery = `
      INSERT INTO cyclo_praxis (
        cyclo_id,
        praxis_id,
        sequence
      ) VALUES (
        $1, $2, $3
      ) RETURNING *
    `;
    
    const result = await db.query(insertQuery, [cyclo_id, praxis_id, sequence]);
    
    // 获取praxis名称
    const praxisQuery = `SELECT name FROM praxis WHERE id = $1`;
    const praxisResult = await db.query(praxisQuery, [praxis_id]);
    
    const data = result.rows[0];
    data.praxis_name = praxisResult.rows[0]?.name || '';
    
    return data;
  } catch (error) {
    console.error('Error adding praxis to cyclo:', error);
    throw error;
  }
};

// 更新工作流中Praxis的顺序
export const updateCycloPraxisSequenceData = async (cycloPraxisId, sequence) => {
  try {
    const updateQuery = `
      UPDATE cyclo_praxis 
      SET sequence = $1
      WHERE id = $2
      RETURNING *
    `;
    
    const result = await db.query(updateQuery, [sequence, cycloPraxisId]);
    
    if (result.rows.length === 0) {
      throw new Error(`Cyclo praxis with id ${cycloPraxisId} not found`);
    }
    
    return result.rows[0];
  } catch (error) {
    console.error(`Error updating sequence for cyclo praxis ${cycloPraxisId}:`, error);
    throw error;
  }
};

// 从工作流中移除Praxis
export const removeCycloPraxisData = async (cycloPraxisId) => {
  try {
    // 检查是否存在
    const checkQuery = `SELECT id FROM cyclo_praxis WHERE id = $1`;
    const checkResult = await db.query(checkQuery, [cycloPraxisId]);
    
    if (checkResult.rows.length === 0) {
      throw new Error(`Cyclo praxis with id ${cycloPraxisId} not found`);
    }
    
    // 删除关联
    const deleteQuery = `DELETE FROM cyclo_praxis WHERE id = $1`;
    await db.query(deleteQuery, [cycloPraxisId]);
    
    return true;
  } catch (error) {
    console.error(`Error removing praxis from cyclo ${cycloPraxisId}:`, error);
    throw error;
  }
};

// Alias for API consistency
export const getCycloPraxes = getCycloPraxesData;
export const addCycloPraxis = addCycloPraxisData;
export const updateCycloPraxisSequence = updateCycloPraxisSequenceData;
export const removeCycloPraxis = removeCycloPraxisData;

// 获取所有工作流 (placeholder)
export const getWorkflows = async () => {
  console.log('getWorkflows called - currently not implemented directly in DB');
  return [];
};

// 获取单个工作流 (placeholder)
export const getWorkflowById = async (id) => {
  console.log(`getWorkflowById called with id ${id} - currently not implemented directly in DB`);
  return null;
};

// 创建新的工作流 (placeholder)
export const createWorkflowData = async (workflowData) => {
  console.log('createWorkflowData called - currently not implemented directly in DB');
  return { id: 'mock-' + Date.now(), ...workflowData };
};

// 更新工作流 (placeholder)
export const updateWorkflowData = async (id, workflowData) => {
  console.log(`updateWorkflowData called with id ${id} - currently not implemented directly in DB`);
  return { id, ...workflowData };
};

// 删除工作流 (placeholder)
export const deleteWorkflowData = async (id) => {
  console.log(`deleteWorkflowData called with id ${id} - currently not implemented directly in DB`);
  return true;
};

// 获取工作流节点 (placeholder)
export const getWorkflowNodes = async (workflowId) => {
  console.log(`getWorkflowNodes called with workflowId ${workflowId} - currently not implemented directly in DB`);
  return [];
};

// 添加工作流节点 (placeholder)
export const addWorkflowNode = async (workflowId, nodeData) => {
  console.log(`addWorkflowNode called for workflowId ${workflowId} - currently not implemented directly in DB`);
  return { id: 'mock-' + Date.now(), workflow_id: workflowId, ...nodeData };
};

// 更新工作流节点 (placeholder)
export const updateWorkflowNode = async (nodeId, nodeData) => {
  console.log(`updateWorkflowNode called for nodeId ${nodeId} - currently not implemented directly in DB`);
  return { id: nodeId, ...nodeData };
};

// 删除工作流节点 (placeholder)
export const deleteWorkflowNode = async (nodeId) => {
  console.log(`deleteWorkflowNode called for nodeId ${nodeId} - currently not implemented directly in DB`);
  return true;
};

// Alias for API consistency
export const createWorkflow = createWorkflowData;
export const updateWorkflow = updateWorkflowData;
export const deleteWorkflow = deleteWorkflowData;

/**
 * NEW: Finds the next potential praxis steps in any cyclos related to a completed praxis instance.
 * @param {string} instanceId - The ID of the instance involved in a completed praxis step.
 * @returns {Promise<Array>} Array of objects detailing the next potential steps.
 *  Each object: { cycloId, cycloName, nextPraxisId, nextPraxisName, sequence }
 */
export const getNextActionsForInstance = async (instanceId) => {
  console.log(`DEBUG: cycloService - getNextActionsForInstance called for instance ID: ${instanceId}`);
  if (!instanceId) {
     console.warn("DEBUG: cycloService - Missing instanceId.");
     return [];
  }

  try {
    const query = `
      SELECT DISTINCT
        c.id AS "cycloId",
        c.name AS "cycloName",
        cp_next.praxis_id AS "nextPraxisId",
        p_next.name AS "nextPraxisName",
        cp_next.sequence AS "sequence"
      FROM
        praxis_instance pi
      -- Join to the cyclo_praxis link for the *completed* step
      JOIN
        cyclo_praxis cp_completed ON pi.praxis_id = cp_completed.praxis_id
      -- Join to the cyclo_praxis link for the *next* step in the same cyclo
      JOIN
        cyclo_praxis cp_next ON cp_completed.cyclo_id = cp_next.cyclo_id
                             AND cp_next.sequence = cp_completed.sequence + 1
      -- Join to the cyclo table to get the cyclo name
      JOIN
        cyclo c ON cp_completed.cyclo_id = c.id
      -- Join to the praxis table for the *next* step to get its name
      JOIN
        praxis p_next ON cp_next.praxis_id = p_next.id
      WHERE
        pi.status = 'COMPLETED'
        AND (pi.source_instance_id = $1 OR pi.target_instance_id = $1)
      ORDER BY
        c.name, cp_next.sequence; -- Order by workflow name, then sequence
    `;

    const result = await db.query(query, [instanceId]);
    console.log(`DEBUG: cycloService - Found ${result.rows.length} potential next actions for instance ${instanceId}`);

    // The query aliases should match the expected frontend structure
    return result.rows;

  } catch (error) {
    console.error(`Error fetching next actions for instance ${instanceId}:`, error);
    // Depending on desired behavior, you might return empty array or throw
    // return []; 
    throw error; // Re-throw for now to make the caller aware
  }
};

/**
 * NEW: Get Cyclos relevant to a specific instance context.
 * Finds Cyclos that contain Praxis steps where the given instanceId
 * has participated (either as source or target) in a praxis_instance record.
 * @param {string} instanceId - The ID of the instance.
 * @returns {Promise<Array>} Array of Cyclo objects { id, name, status, created_at, ... }.
 */
export const getCyclosByInstanceContext = async (instanceId) => {
  console.log(`DEBUG: cycloService - getCyclosByInstanceContext called for instance ID: ${instanceId}`);
  if (!instanceId) {
    console.warn("DEBUG: cycloService - Missing instanceId.");
    return [];
  }

  try {
    const query = `
      SELECT DISTINCT
        c.id,
        c.name,
        c.status,
        c.created_at
      FROM
        cyclo c
      -- Join through cyclo_praxis to link cyclo to praxis steps
      JOIN
        cyclo_praxis cp ON c.id = cp.cyclo_id
      -- Join through praxis_instance to link praxis steps to actual executions
      JOIN
        praxis_instance pi ON cp.praxis_id = pi.praxis_id
      WHERE
        -- Check if the instance was either the source or the target
        pi.source_instance_id = $1 OR pi.target_instance_id = $1
      ORDER BY
        c.name; -- Order by cyclo name
    `;

    const result = await db.query(query, [instanceId]);
    console.log(`DEBUG: cycloService - Found ${result.rows.length} cyclos involving instance ${instanceId}`);

    // Use transformCycloResponse if needed, assuming it handles the fields selected
    return result.rows.map(transformCycloResponse); 

  } catch (error) {
    console.error(`Error fetching cyclos by instance context ${instanceId}:`, error);
    throw error; // Re-throw
  }
};

/**
 * REWRITTEN AGAIN: Get Workflow Statuses using cyclo_instance table and potential starts.
 * Finds active/recent cyclo_instance records relevant to the instanceId 
 * AND potential workflows that *could* be started by this instance.
 * Determines the next step for each based on progress.
 * @param {string} instanceId - The ID of the instance potentially involved.
 * @returns {Promise<Array>} Array of objects: { 
 *   cycloId, cycloName, 
 *   cycloInstanceId: uuid | null, 
 *   cycloInstanceStatus: string | 'READY', 
 *   currentSequence: number, 
 *   lastStepFinishedAt: timestamp | null, 
 *   nextStep: { sequence, praxisId, praxisName, sourceElementumId, targetElementumId, sourceElementumName, targetElementumName } | null 
 * }.
 */
export const getWorkflowStatusesForInstance = async (instanceId) => {
  console.log(`DEBUG: [REWRITTEN v2] cycloService - getWorkflowStatusesForInstance called for instance ID: ${instanceId}`);
  if (!instanceId) {
    console.warn("DEBUG: cycloService - Missing instanceId.");
    return [];
  }

  let client;
  try {
    client = await db.getClient();

    // Get the elementum_id for the current instance
    const instanceElemQuery = 'SELECT elementum_id FROM elementum_instance WHERE id = $1';
    const instanceElemResult = await client.query(instanceElemQuery, [instanceId]);
    if (instanceElemResult.rows.length === 0) {
      console.warn(`DEBUG: Instance ${instanceId} not found.`);
      return [];
    }
    const currentElementumId = instanceElemResult.rows[0].elementum_id;
    console.log(`DEBUG: Instance ${instanceId} has elementum_id ${currentElementumId}`);

    // --- 1. Find Existing Relevant Cyclo Instances --- 
    // Find active or recently finished cyclo_instances linked via context
    const relevantCycloInstancesQuery = `
      SELECT 
        ci.id as "cycloInstanceId",
        ci.cyclo_id as "cycloId",
        ci.status as "cycloInstanceStatus",
        ci.current_sequence as "currentSequence",
        c.name as "cycloName",
        ci.context_data as "contextData",
        -- Get the finished_at timestamp of the praxis_instance for the current_sequence step
        (SELECT pi.finished_at 
           FROM praxis_instance pi
           JOIN cyclo_praxis cp ON pi.praxis_id = cp.praxis_id
          WHERE cp.cyclo_id = ci.cyclo_id 
            AND cp.sequence = ci.current_sequence
            AND (pi.source_instance_id = $1 OR pi.target_instance_id = $1) -- Ensure it involved *this* instance
          ORDER BY pi.finished_at DESC NULLS LAST
          LIMIT 1
        ) as "lastStepFinishedAt"
      FROM cyclo_instance ci
      JOIN cyclo c ON ci.cyclo_id = c.id
      WHERE 
        -- Option A: Check context data (preferred if reliable)
        -- Cast instanceId parameter ($1) to text for comparison with JSONB text extraction
        (ci.context_data->>'initialSourceInstanceId' = $1::text OR ci.context_data->>'initialTargetInstanceId' = $1::text OR (jsonb_typeof(ci.context_data->'involvedInstanceIds') = 'array' AND (ci.context_data->'involvedInstanceIds') ? $1::text))
        -- Consider adding other context keys if used, e.g.: OR ci.context_data->>'triggeringInstanceId' = $1::text
        
        -- Option B: Fallback - check any linked praxis_instance (less efficient)
        -- (ci.context_data->>'initialSourceInstanceId' = $1 OR ci.context_data->>'initialTargetInstanceId' = $1)
      ORDER BY c.name;
    `;
    // Note: The context lookup is crucial and assumes IDs are stored correctly when cyclo_instance is created.
    const relevantResult = await client.query(relevantCycloInstancesQuery, [instanceId]);
    const existingInstances = relevantResult.rows;
    console.log(`DEBUG: Found ${existingInstances.length} existing/recent cyclo_instances for instance ${instanceId} via context.`);

    const processedCycloIds = new Set(existingInstances.map(ci => ci.cycloId));
    const workflowStatuses = [];

    // --- 2. Process Existing Instances --- 
    for (const ci of existingInstances) {
      let nextStep = null;
      // Only look for a next step if the workflow is still in progress
      if (ci.cycloInstanceStatus === 'PENDING' || ci.cycloInstanceStatus === 'IN_PROGRESS') {
          const nextSequence = ci.currentSequence + 1;
          // Query for the next step details
          const nextStepQuery = `
            SELECT
              cp.sequence, cp.praxis_id as "praxisId", p.name as "praxisName",
              p.source_elementum_id as "sourceElementumId", p.target_elementum_id as "targetElementumId",
              s_elem.name as "sourceElementumName", t_elem.name as "targetElementumName"
            FROM cyclo_praxis cp
            JOIN praxis p ON cp.praxis_id = p.id
            LEFT JOIN elementum s_elem ON p.source_elementum_id = s_elem.id
            LEFT JOIN elementum t_elem ON p.target_elementum_id = t_elem.id
            WHERE cp.cyclo_id = $1 AND cp.sequence = $2 LIMIT 1;
          `;
          const nextStepResult = await client.query(nextStepQuery, [ci.cycloId, nextSequence]);
          nextStep = nextStepResult.rows[0] || null; // Will be null if no more steps
      }
      
      workflowStatuses.push({
        cycloId: ci.cycloId,
        cycloName: ci.cycloName,
        cycloInstanceId: ci.cycloInstanceId,
        cycloInstanceStatus: ci.cycloInstanceStatus,
        currentSequence: ci.currentSequence,
        lastStepFinishedAt: ci.lastStepFinishedAt, // Add the timestamp
        nextStep: nextStep ? { 
          sequence: nextStep.sequence, 
          praxisId: nextStep.praxisId, 
          praxisName: nextStep.praxisName,
          sourceElementumId: nextStep.sourceElementumId,
          targetElementumId: nextStep.targetElementumId,
          sourceElementumName: nextStep.sourceElementumName,
          targetElementumName: nextStep.targetElementumName
        } : null 
      });
    }

    // --- 3. Find Potential Workflows (Step 1 not started for this context) --- 
    const potentialCyclosQuery = `
      SELECT 
        c.id as "cycloId",
        c.name as "cycloName",
        cp.sequence, -- Should be 1
        cp.praxis_id as "praxisId",
        p.name as "praxisName",
        p.source_elementum_id as "sourceElementumId",
        p.target_elementum_id as "targetElementumId",
        s_elem.name as "sourceElementumName",
        t_elem.name as "targetElementumName"
      FROM cyclo c
      JOIN cyclo_praxis cp ON c.id = cp.cyclo_id
      JOIN praxis p ON cp.praxis_id = p.id
      LEFT JOIN elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN elementum t_elem ON p.target_elementum_id = t_elem.id
      WHERE cp.sequence = 1
        AND (p.source_elementum_id = $1 OR p.target_elementum_id = $1) -- Step 1 matches current elementum
        AND c.id NOT IN (SELECT cyclo_id FROM cyclo_instance WHERE context_data->>'initialSourceInstanceId' = $2 OR context_data->>'initialTargetInstanceId' = $2)
        -- Exclude cyclos already started with this instance in context
      ORDER BY c.name;
    `;
    const potentialResult = await client.query(potentialCyclosQuery, [currentElementumId, instanceId]);
    console.log(`DEBUG: Found ${potentialResult.rows.length} potential workflows to start.`);

    for (const p_cyclo of potentialResult.rows) {
      // Only add if we haven't already processed an instance of this cyclo
      if (!processedCycloIds.has(p_cyclo.cycloId)) {
          workflowStatuses.push({
            cycloId: p_cyclo.cycloId,
            cycloName: p_cyclo.cycloName,
            cycloInstanceId: null, // No instance yet
            cycloInstanceStatus: 'READY', // Custom status for UI
            currentSequence: 0, // Not started
            lastStepFinishedAt: null,
            nextStep: { // Step 1 is the next step
              sequence: p_cyclo.sequence, 
              praxisId: p_cyclo.praxisId, 
              praxisName: p_cyclo.praxisName,
              sourceElementumId: p_cyclo.sourceElementumId,
              targetElementumId: p_cyclo.targetElementumId,
              sourceElementumName: p_cyclo.sourceElementumName,
              targetElementumName: p_cyclo.targetElementumName
            } 
          });
      }
    }

    // --- 4. Sort final list --- 
    workflowStatuses.sort((a, b) => a.cycloName.localeCompare(b.cycloName));

    console.log(`DEBUG: cycloService - Returning final ${workflowStatuses.length} workflow statuses for instance ${instanceId}`);
    return workflowStatuses;

  } catch (error) {
    console.error(`Error fetching workflow statuses V2 for instance ${instanceId}:`, error);
    throw error; // Re-throw
  } finally {
    if (client) {
      client.release();
    }
  }
};