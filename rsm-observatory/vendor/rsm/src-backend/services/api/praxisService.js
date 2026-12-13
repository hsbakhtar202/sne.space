// src/services/api/praxisService.js
import { apiClient } from '../../utils/apiClient.js';
import { API_ENDPOINTS } from '../../utils/constants.js';
import { transformPraxisResponse, transformPraxisRequest } from '../../utils/transformers.js';
import * as db from '../dbConnector.js';
import { evaluate } from 'mathjs';

// --- Helper functions (copied from instanceService.js for now) --- 
const getPropertyValue = (property) => {
  if (property.value_string !== null) return property.value_string;
  if (property.value_int !== null) return property.value_int;
  if (property.value_float !== null) return property.value_float;
  if (property.value_bool !== null) return property.value_bool;
  if (property.value_date !== null) return property.value_date;
  if (property.value_json !== null) return property.value_json;
  return null;
};

const getPropertyFieldName = (valueType) => {
  switch (valueType) {
    case 'STRING': return 'value_string';
    case 'INTEGER': return 'value_int';
    case 'FLOAT': return 'value_float';
    case 'BOOLEAN': return 'value_bool';
    case 'DATE': return 'value_date';
    case 'ARRAY': return 'value_json'; // Assuming ARRAY maps to jsonb
    default: return 'value_string';
  }
};
// --- End Helper Functions --- 

// 获取所有转换 (Rewritten to use direct DB access)
export const getPraxes = async () => {
  console.log("DEBUG: praxisService - getPraxes called");
  try {
    // Query the praxis table, joining elementum for names
    const query = `
      SELECT 
        p.*,
        s_elem.name as source_elementum_name,
        t_elem.name as target_elementum_name
      FROM 
        praxis p
      LEFT JOIN 
        elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN 
        elementum t_elem ON p.target_elementum_id = t_elem.id
      ORDER BY 
        p.name
    `;
    
    const result = await db.query(query);
    console.log(`DEBUG: praxisService - Found ${result.rows.length} total praxis rules`);

    // Add names before transforming
    const dataWithNames = result.rows.map(row => ({
      ...row,
      source_elementum_name: row.source_elementum_name,
      target_elementum_name: row.target_elementum_name
    }));

    return dataWithNames.map(transformPraxisResponse);

  } catch (error) {
    console.error('Error fetching praxes:', error);
    throw error;
  }
};

// 获取单个转换 - Rewritten to use direct DB access
export const getPraxisById = async (id) => {
  console.log(`DEBUG: praxisService - getPraxisById called for ID: ${id}`);
  try {
    // Query the praxis table, joining elementum for names
    const query = `
      SELECT 
        p.*,
        s_elem.name as source_elementum_name,
        t_elem.name as target_elementum_name
      FROM 
        praxis p
      LEFT JOIN 
        elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN 
        elementum t_elem ON p.target_elementum_id = t_elem.id
      WHERE 
        p.id = $1
    `;
    const result = await db.query(query, [id]);

    if (result.rows.length === 0) {
      console.warn(`DEBUG: praxisService - Praxis rule with ID ${id} not found.`);
      return null; // Or throw new Error(`Praxis rule with id ${id} not found`);
    }

    const praxisData = result.rows[0];
    console.log(`DEBUG: praxisService - Found praxis rule:`, praxisData);

    // Add names before transforming (redundant if transformer handles it, but safe)
    const dataWithNames = {
      ...praxisData,
      source_elementum_name: praxisData.source_elementum_name,
      target_elementum_name: praxisData.target_elementum_name
    };

    return transformPraxisResponse(dataWithNames);

  } catch (error) {
    console.error(`Error fetching praxis with id ${id}:`, error);
    throw error;
  }
};

// 创建新的转换
export const createPraxisData = async (praxisData) => {
  try {
    const transformedData = transformPraxisRequest(praxisData);
    const response = await apiClient.post(API_ENDPOINTS.PRAXIS, transformedData);
    return transformPraxisResponse(response.data);
  } catch (error) {
    console.error('Error creating praxis:', error);
    throw error;
  }
};

// 更新转换
export const updatePraxisData = async (id, praxisData) => {
  try {
    const transformedData = transformPraxisRequest(praxisData);
    const response = await apiClient.put(`${API_ENDPOINTS.PRAXIS}/${id}`, transformedData);
    return transformPraxisResponse(response.data);
  } catch (error) {
    console.error(`Error updating praxis with id ${id}:`, error);
    throw error;
  }
};

// 删除转换
export const deletePraxisData = async (id) => {
  try {
    await apiClient.delete(`${API_ENDPOINTS.PRAXIS}/${id}`);
    return true;
  } catch (error) {
    console.error(`Error deleting praxis with id ${id}:`, error);
    throw error;
  }
};

// 创建转换实例 - MODIFIED TO INCLUDE EXECUTION LOGIC
export const createPraxisInstanceData = async (praxisInstanceData) => {
  console.log("DEBUG: createPraxisInstanceData using DB query with data:", praxisInstanceData);
  if (!praxisInstanceData?.praxis_id || !praxisInstanceData?.source_instance_id || !praxisInstanceData?.target_instance_id) {
      const errorMsg = "Missing required fields (praxis_id, source_instance_id, target_instance_id) for creating praxis instance.";
      console.error(`DEBUG: ${errorMsg}`);
      throw new Error(errorMsg);
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    
    // --- Cyclo Instance Handling (supports multi-cyclo & out-of-order step execution) ---
    const activeCycloUpdates = [];

    // Fetch praxis metadata (nature) so non-transforming praxes (e.g. VALIDATE/NOTIFY) do not overwrite target values
    const praxisMetaResult = await client.query(
      'SELECT id, nature, name FROM praxis WHERE id = $1',
      [praxisInstanceData.praxis_id]
    );
    const praxisType = String(praxisMetaResult.rows[0]?.nature || '').toUpperCase();

    // Check ALL cyclos this praxis participates in (not LIMIT 1!)
    const cycloPraxisQuery = 'SELECT cyclo_id, sequence FROM cyclo_praxis WHERE praxis_id = $1 ORDER BY cyclo_id, sequence';
    const cycloPraxisResult = await client.query(cycloPraxisQuery, [praxisInstanceData.praxis_id]);

    for (const cpRow of cycloPraxisResult.rows) {
      const { cyclo_id, sequence } = cpRow;
      console.log(`DEBUG: Praxis rule ${praxisInstanceData.praxis_id} is part of Cyclo ${cyclo_id} at sequence ${sequence}.`);

      const findCycloInstanceQuery = `
        SELECT ci.* FROM cyclo_instance ci 
        WHERE ci.cyclo_id = $1 AND ci.status = 'IN_PROGRESS' 
        AND (
            ci.context_data->>'initialSourceInstanceId' = $2 OR ci.context_data->>'initialTargetInstanceId' = $2 OR
            ci.context_data->>'sourceInstanceId' = $2 OR ci.context_data->>'targetInstanceId' = $2 OR
            ci.context_data->>'initialSourceInstanceId' = $3 OR ci.context_data->>'initialTargetInstanceId' = $3 OR
            ci.context_data->>'sourceInstanceId' = $3 OR ci.context_data->>'targetInstanceId' = $3 OR
            (jsonb_typeof(ci.context_data->'involvedInstanceIds') = 'array' AND ((ci.context_data->'involvedInstanceIds') ? $2::text OR (ci.context_data->'involvedInstanceIds') ? $3::text))
        )
        LIMIT 1;
      `;
      const findResult = await client.query(findCycloInstanceQuery, [
         cyclo_id,
         praxisInstanceData.source_instance_id,
         praxisInstanceData.target_instance_id
      ]);

      let cycloInstance = null;
      if (findResult.rows.length > 0) {
        cycloInstance = findResult.rows[0];
        console.log(`DEBUG: Found existing IN_PROGRESS cyclo_instance: ${cycloInstance.id}`);
      } else {
        // Create an IN_PROGRESS cyclo_instance even if steps run out of strict sequence order
        const createCycloInstanceQuery = `
          INSERT INTO cyclo_instance (cyclo_id, status, current_sequence, started_at, context_data)
          VALUES ($1, 'IN_PROGRESS', 0, NOW(), $2) RETURNING *
        `;
        const initialContext = {
           triggeringPraxisId: praxisInstanceData.praxis_id,
           initialSourceInstanceId: praxisInstanceData.source_instance_id,
           initialTargetInstanceId: praxisInstanceData.target_instance_id,
           completedSequences: [],
        };
        const createResult = await client.query(createCycloInstanceQuery, [cyclo_id, initialContext]);
        cycloInstance = createResult.rows[0];
        console.log(`DEBUG: Created new cyclo_instance ${cycloInstance.id} for Cyclo ${cyclo_id} at sequence ${sequence}`);
      }

      const seqsResult = await client.query(
        'SELECT sequence FROM cyclo_praxis WHERE cyclo_id = $1 ORDER BY sequence',
        [cyclo_id]
      );
      const allSeqs = seqsResult.rows.map((r) => Number(r.sequence));
      activeCycloUpdates.push({ cycloInstance, sequence: Number(sequence), allSeqs });
    }
    // --- End Cyclo Instance Handling --- 
    
    // 1. Insert the initial Praxis Instance record
    const insertPraxisInstanceQuery = `
      INSERT INTO praxis_instance (praxis_id, source_instance_id, target_instance_id, status) 
      VALUES ($1, $2, $3, $4) RETURNING *
    `;
    const insertParams = [
      praxisInstanceData.praxis_id,
      praxisInstanceData.source_instance_id,
      praxisInstanceData.target_instance_id,
      'IN_PROGRESS' // Start as IN_PROGRESS
    ];
    const praxisInstanceResult = await client.query(insertPraxisInstanceQuery, insertParams);
    const praxisInstance = praxisInstanceResult.rows[0];
    console.log("DEBUG: Inserted praxis_instance record (status IN_PROGRESS):", praxisInstance);

    // --- Start Execution Logic --- 
    
    // 2. Fetch Property Mappings for this Praxis Rule
    const mappingsQuery = `
        SELECT 
          ppm.source_property_id, ppm.target_property_id, ppm.transformation_logic,
          sp.key as source_key, sp.value_type as source_type,
          tp.key as target_key, tp.value_type as target_type
        FROM praxis_property_mapping ppm
        JOIN property sp ON ppm.source_property_id = sp.id
        JOIN property tp ON ppm.target_property_id = tp.id
        WHERE ppm.praxis_id = $1
    `;
    const mappingsResult = await client.query(mappingsQuery, [praxisInstance.praxis_id]);
    const mappings = mappingsResult.rows;
    console.log(`DEBUG: Found ${mappings.length} property mappings for praxis ${praxisInstance.praxis_id}`);

    if (mappings.length > 0) {
       // 3. Fetch all source properties in one go
       const sourcePropIds = mappings.map(m => m.source_property_id);
       const sourceValuesQuery = `
          SELECT property_id, value_string, value_int, value_float, value_bool, value_date, value_json 
          FROM property_instance 
          WHERE instance_id = $1 AND property_id = ANY($2::uuid[])
       `;
       const sourceValuesResult = await client.query(sourceValuesQuery, [praxisInstance.source_instance_id, sourcePropIds]);
       const sourceValuesMap = new Map();
       sourceValuesResult.rows.forEach(row => {
          sourceValuesMap.set(row.property_id, row); // Store the whole row to use getPropertyValue later
       });
       console.log(`DEBUG: Fetched ${sourceValuesMap.size} source property values.`);

       // 4. Iterate through mappings and prepare target property updates/inserts
       for (const mapping of mappings) {
          const sourcePropRow = sourceValuesMap.get(mapping.source_property_id);
          if (sourcePropRow) {
             let sourceValue = getPropertyValue(sourcePropRow);
             console.log(`DEBUG: Mapping: ${mapping.source_key} -> ${mapping.target_key}. Source value:`, sourceValue);

             // --- Apply transformation_logic --- 
             let targetValue = sourceValue; // Default to direct copy
             let shouldUpsert = true;
             const logic = mapping.transformation_logic; // This is already JSONB from DB
             const logicType = (logic && typeof logic === 'object' && logic.type) ? String(logic.type).toUpperCase() : '';
             const nonMutatingTypes = new Set(['VALIDATE', 'VALIDATE_TRANSITION', 'VALIDATE_ANTECEDENT', 'VALIDATE_DEPENDENTS', 'VALIDATE_CONDITIONAL_VALUE', 'VALIDATE_COMPOSITE_LINK', 'VALIDATE_ELAPSED', 'DERIVE_MATRIX', 'OPERATIONAL_STEP', 'NOTIFY', 'TRIGGER', 'EVALUATE', 'DEFINE_FIELD', 'EXECUTE', 'APPLY_FORM', 'APPLY', 'ENCODE', 'EXTRACT']);

             if (praxisType === 'VALIDATE' || praxisType === 'NOTIFY' || nonMutatingTypes.has(logicType)) {
                shouldUpsert = false;
             } else if (logic && typeof logic === 'object' && logicType) {
                console.log(`DEBUG: Applying transformation logic:`, logic);
                try {
                   switch (logicType) {
                      case 'DIRECT':
                         break;
                      case 'MAP':
                         if (logic.mapping && typeof logic.mapping === 'object' && Object.prototype.hasOwnProperty.call(logic.mapping, String(sourceValue))) {
                           targetValue = logic.mapping[String(sourceValue)];
                         } else {
                           shouldUpsert = false;
                         }
                         break;
                      case 'CONCAT':
                         targetValue = `${logic.prefix || ''}${sourceValue}${logic.suffix || ''}`;
                         console.log(`DEBUG: -> CONCAT Result: ${targetValue}`);
                         break;
                      case 'FORMAT_DATE':
                         try {
                           if (sourceValue) {
                             const date = new Date(sourceValue); // Try parsing the source value
                             if (isNaN(date.getTime())) { // Check if parsing failed
                                throw new Error('Invalid source date value for formatting.');
                             }
                             // Basic YYYY-MM-DD format using built-in methods
                             const year = date.getFullYear();
                             const month = String(date.getMonth() + 1).padStart(2, '0'); // Months are 0-indexed
                             const day = String(date.getDate()).padStart(2, '0');
                             // TODO: Add support for more formats based on logic.format if needed
                             targetValue = `${year}-${month}-${day}`;
                             console.log(`DEBUG: -> FORMAT_DATE Result (YYYY-MM-DD): ${targetValue}`);
                           } else {
                              targetValue = null; // Handle null source value
                           }
                         } catch (dateError) {
                            console.error(`DEBUG: -> Error formatting date for value '${sourceValue}':`, dateError);
                            targetValue = sourceValue; // Fallback to original on error
                         }
                         break;
                      case 'COMPUTE':
                         if (logic.expression && typeof logic.expression === 'string') {
                           try {
                             const scope = { value: sourceValue };
                             targetValue = evaluate(logic.expression, scope);
                             console.log(`DEBUG: -> COMPUTE Result for expression "${logic.expression}": ${targetValue}`);
                           } catch (computeError) {
                             console.error(`DEBUG: -> Error computing expression "${logic.expression}" for value '${sourceValue}':`, computeError);
                             shouldUpsert = false;
                           }
                         } else {
                            shouldUpsert = false;
                         }
                         break;
                      case 'FUNCTION':
                         console.warn(`DEBUG: -> FUNCTION transformation type is restricted for security. Ignoring logic:`, logic);
                         shouldUpsert = false;
                         break;
                      default:
                         console.warn(`DEBUG: -> Unknown transformation logic type: ${logicType}. Skipping upsert.`);
                         shouldUpsert = false;
                   }
                } catch (transformError) {
                   console.error(`DEBUG: Error applying transformation logic for ${mapping.source_key} -> ${mapping.target_key}:`, transformError);
                   shouldUpsert = false;
                }
             }
             // --- End transformation_logic --- 

             if (shouldUpsert) {
               // Upsert logic for target property instance
               const targetValueField = getPropertyFieldName(mapping.target_type);
               const upsertQuery = `
                  INSERT INTO property_instance (instance_id, property_id, ${targetValueField}) 
                  VALUES ($1, $2, $3) 
                  ON CONFLICT (instance_id, property_id) 
                  DO UPDATE SET ${targetValueField} = EXCLUDED.${targetValueField}, id=property_instance.id
               `;
               try {
                  await client.query(upsertQuery, [praxisInstance.target_instance_id, mapping.target_property_id, targetValue]);
                  console.log(`DEBUG: Upserted target property ${mapping.target_key} with value:`, targetValue);
               } catch (upsertError) {
                  console.error(`DEBUG: Error upserting target property ${mapping.target_key} (ID: ${mapping.target_property_id}):`, upsertError);
                  throw upsertError; 
               }
             }
          } else {
             console.warn(`DEBUG: Source property ${mapping.source_key} (ID: ${mapping.source_property_id}) not found on source instance ${praxisInstance.source_instance_id}. Skipping mapping.`);
          }
       }
       
       // Update target instance's updated_at timestamp
       await client.query('UPDATE elementum_instance SET updated_at = NOW() WHERE id = $1', [praxisInstance.target_instance_id]);
       console.log(`DEBUG: Updated timestamp for target instance ${praxisInstance.target_instance_id}`);

    } else {
        console.log("DEBUG: No property mappings found for this praxis rule. Skipping transformation.");
    }
    // --- End Execution Logic --- 

    // 5. Update Praxis Instance status to COMPLETED
    const updatePraxisStatusQuery = `
       UPDATE praxis_instance 
       SET status = 'COMPLETED', finished_at = NOW() 
       WHERE id = $1 
       RETURNING *
    `;
    const updatedPraxisInstanceResult = await client.query(updatePraxisStatusQuery, [praxisInstance.id]);
    const updatedPraxisInstance = updatedPraxisInstanceResult.rows[0];
    console.log("DEBUG: Updated praxis_instance status to COMPLETED:", updatedPraxisInstance);

    // --- Cyclo Instance Update (all matching Cyclos, out-of-order aware) ---
    for (const { cycloInstance, sequence, allSeqs } of activeCycloUpdates) {
       const prevCtx = (cycloInstance.context_data && typeof cycloInstance.context_data === 'object')
          ? cycloInstance.context_data
          : {};
       const completedSet = new Set(Array.isArray(prevCtx.completedSequences) ? prevCtx.completedSequences.map(Number) : []);
       completedSet.add(sequence);
       const completedArr = Array.from(completedSet).sort((a, b) => a - b);
       const nextCycloSequence = Math.max(Number(cycloInstance.current_sequence || 0), sequence);
       const allCompleted = allSeqs.length > 0 && allSeqs.every((s) => completedSet.has(s));
       const nextCycloStatus = allCompleted ? 'COMPLETED' : 'IN_PROGRESS';
       const involvedSet = new Set([
          ...(Array.isArray(prevCtx.involvedInstanceIds) ? prevCtx.involvedInstanceIds : []),
          prevCtx.initialSourceInstanceId,
          prevCtx.initialTargetInstanceId,
          praxisInstanceData.source_instance_id,
          praxisInstanceData.target_instance_id,
       ].filter(Boolean).map(String));
       const nextCtx = {
          ...prevCtx,
          sourceInstanceId: praxisInstanceData.source_instance_id,
          targetInstanceId: praxisInstanceData.target_instance_id,
          involvedInstanceIds: Array.from(involvedSet),
          completedSequences: completedArr,
       };

       const finishedCol = Object.prototype.hasOwnProperty.call(cycloInstance, 'finished_at')
          ? 'finished_at'
          : 'completed_at';
       const updateCycloInstanceQuery = `
          UPDATE cyclo_instance 
          SET 
             current_sequence = $1, 
             status = $2, 
             context_data = $3,
             ${finishedCol} = CASE WHEN $4 THEN NOW() ELSE ${finishedCol} END
          WHERE id = $5
       `;
       await client.query(updateCycloInstanceQuery, [
          nextCycloSequence,
          nextCycloStatus,
          nextCtx,
          Boolean(allCompleted),
          cycloInstance.id
       ]);
       console.log(`DEBUG: Updated cyclo_instance ${cycloInstance.id} - Completed: [${completedArr.join(',')}], Status: ${nextCycloStatus}`);
    }
    // --- End Cyclo Instance Update --- 

    await client.query('COMMIT');
    console.log("DEBUG: Transaction committed successfully.");

    return updatedPraxisInstance; // Return the final praxis instance record

  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error during praxis instance creation/execution:', error);
    throw error;
  } finally {
    client.release();
  }
};

// 获取转换的属性映射 (Rewritten to use direct DB query)
export const getPraxisPropertyMappingsData = async (praxisId) => {
  console.log(`DEBUG: praxisService - getPraxisPropertyMappingsData called for praxis ID: ${praxisId}`);
  try {
    const query = `
      SELECT 
        ppm.id AS mapping_id,
        ppm.praxis_id,
        ppm.source_property_id,
        ppm.target_property_id,
        ppm.transformation_logic,
        sp.key AS source_property_key, -- Get source key
        tp.key AS target_property_key  -- Get target key
      FROM 
        praxis_property_mapping ppm
      JOIN 
        property sp ON ppm.source_property_id = sp.id
      JOIN 
        property tp ON ppm.target_property_id = tp.id
      WHERE 
        ppm.praxis_id = $1
      ORDER BY 
        sp.key -- Or some other logical order
    `;
    
    const result = await db.query(query, [praxisId]);
    console.log(`DEBUG: praxisService - Found ${result.rows.length} property mappings for praxis ${praxisId}`);
    
    // Transform response if needed (e.g., parse transformation_logic JSON)
    // For now, return raw rows with keys included
    return result.rows.map(row => ({
       id: row.mapping_id, // Use standard 'id' key for consistency?
       praxis_id: row.praxis_id,
       source_property_id: row.source_property_id,
       target_property_id: row.target_property_id,
       source_property_key: row.source_property_key,
       target_property_key: row.target_property_key,
       transformation_logic: row.transformation_logic // Already JSONB?
    })); 

  } catch (error) {
    console.error(`Error fetching property mappings for praxis ${praxisId}:`, error);
    throw error;
  }
};

/**
 * 获取指定类型的Praxis规则
 * @param {string} nature - Praxis nature (TRANSFORM, VALIDATE, NOTIFY, INTEGRATE)
 * @returns {Promise<Array>} Praxis规则数组
 */
export const getPraxisByNature = async (nature) => {
  console.log(`DEBUG: praxisService - getPraxisByNature called for nature: ${nature}`);
  try {
    const query = `
      SELECT 
        p.*,
        s_elem.name as source_elementum_name,
        t_elem.name as target_elementum_name
      FROM 
        praxis p
      LEFT JOIN 
        elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN 
        elementum t_elem ON p.target_elementum_id = t_elem.id
      WHERE 
        p.nature = $1
      ORDER BY 
        p.name
    `;
    
    const result = await db.query(query, [nature]);
    console.log(`DEBUG: praxisService - Found ${result.rows.length} praxis rules with nature ${nature}`);
    
    // Add names to the raw data before transforming if transformer doesn't handle them
    const dataWithNames = result.rows.map(row => ({
      ...row,
      source_elementum_name: row.source_elementum_name, // Already selected by query
      target_elementum_name: row.target_elementum_name  // Already selected by query
    }));
    
    // Use transformPraxisResponse which should ideally handle the names
    return dataWithNames.map(transformPraxisResponse); 

  } catch (error) {
    console.error(`Error fetching praxis rules with nature ${nature}:`, error);
    throw error;
  }
};

/**
 * 获取涉及指定Elementum（作为源或目标）的所有Praxis规则
 * @param {string} elementumId - Elementum ID
 * @returns {Promise<Array>} Praxis规则数组
 */
export const getPraxisByElementumInvolvement = async (elementumId) => {
  console.log(`DEBUG: praxisService - getPraxisByElementumInvolvement called for elementum ID: ${elementumId}`);
  try {
    const query = `
      SELECT 
        p.*,
        s_elem.name as source_elementum_name,
        t_elem.name as target_elementum_name
      FROM 
        praxis p
      LEFT JOIN 
        elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN 
        elementum t_elem ON p.target_elementum_id = t_elem.id
      WHERE 
        p.source_elementum_id = $1 OR p.target_elementum_id = $1
      ORDER BY 
        p.name
    `;
    
    const result = await db.query(query, [elementumId]);
    console.log(`DEBUG: praxisService - Found ${result.rows.length} praxis rules involving elementum ${elementumId}`);
    
    // Just pass the fetched data (including elementum names) to the transformer
    // The transformer should ideally handle passing these names through.
    return result.rows.map(transformPraxisResponse); 

  } catch (error) {
    console.error(`Error fetching praxis rules involving elementum ${elementumId}:`, error);
    throw error;
  }
};

/**
 * NEW: Get Praxis rules matching specific source and target Elementum IDs.
 * @param {string} sourceElementumId - Source Elementum ID
 * @param {string} targetElementumId - Target Elementum ID
 * @returns {Promise<Array>} Array of matching Praxis rule objects WITH detailed mappings
 */
export const getPraxisBySourceAndTargetElementum = async (sourceElementumId, targetElementumId) => {
  console.log(`DEBUG: praxisService - getPraxisBySourceAndTargetElementum called. Source=${sourceElementumId}, Target=${targetElementumId}`);
  if (!sourceElementumId || !targetElementumId) {
     console.warn("DEBUG: praxisService - Missing source or target Elementum ID.");
     return [];
  }
  try {
    // 1. Fetch the basic praxis rules matching source and target
    const praxisQuery = `
      SELECT 
        p.*,
        s_elem.name as source_elementum_name,
        t_elem.name as target_elementum_name
      FROM 
        praxis p
      LEFT JOIN 
        elementum s_elem ON p.source_elementum_id = s_elem.id
      LEFT JOIN 
        elementum t_elem ON p.target_elementum_id = t_elem.id
      WHERE 
        p.source_elementum_id = $1 AND p.target_elementum_id = $2
      ORDER BY 
        p.name
    `;
    
    const praxisResult = await db.query(praxisQuery, [sourceElementumId, targetElementumId]);
    const praxisRules = praxisResult.rows;
    console.log(`DEBUG: praxisService - Found ${praxisRules.length} praxis rules matching Source=${sourceElementumId}, Target=${targetElementumId}`);

    if (praxisRules.length === 0) {
        return []; // No rules found, return early
    }

    // 2. Extract the IDs of the found praxis rules
    const praxisRuleIds = praxisRules.map(rule => rule.id);

    // 3. Fetch all property mappings for these specific praxis rule IDs
    console.log("DEBUG: praxisService - Fetching property mappings for rule IDs:", praxisRuleIds);
    const mappingsQuery = `
      SELECT 
        ppm.id AS mapping_id,
        ppm.praxis_id,
        ppm.source_property_id,
        ppm.target_property_id,
        ppm.transformation_logic,
        sp.key AS source_property_key, -- Get source key
        tp.key AS target_property_key  -- Get target key
      FROM 
        praxis_property_mapping ppm
      JOIN 
        property sp ON ppm.source_property_id = sp.id
      JOIN 
        property tp ON ppm.target_property_id = tp.id
      WHERE 
        ppm.praxis_id = ANY($1::uuid[]) -- Use ANY for array of IDs
      ORDER BY 
        ppm.praxis_id, sp.key -- Order by rule then source key
    `;
    const mappingsResult = await db.query(mappingsQuery, [praxisRuleIds]);
    const allMappings = mappingsResult.rows;
    console.log(`DEBUG: praxisService - Found ${allMappings.length} total property mappings.`);

    // 4. Group mappings by praxis_id
    const mappingsByPraxisId = allMappings.reduce((acc, mapping) => {
        if (!acc[mapping.praxis_id]) {
           acc[mapping.praxis_id] = [];
        }
        // Add the relevant mapping details
        acc[mapping.praxis_id].push({
            id: mapping.mapping_id,
            source_property_id: mapping.source_property_id,
            target_property_id: mapping.target_property_id,
            source_property_key: mapping.source_property_key,
            target_property_key: mapping.target_property_key,
            transformation_logic: mapping.transformation_logic // Already JSONB
        });
        return acc;
    }, {});

    // 5. Combine praxis rules with their corresponding mappings
    const praxisRulesWithMappings = praxisRules.map(rule => ({
      ...rule, // Spread the original rule data (includes names etc.)
      property_mappings: mappingsByPraxisId[rule.id] || [] // Add the mappings array
    }));
    
    // 6. Transform the final combined data
    console.log("DEBUG: praxisService - Transforming final praxis rules with mappings...");
    return praxisRulesWithMappings.map(transformPraxisResponse);

  } catch (error) {
    console.error(`Error fetching praxis rules for Source=${sourceElementumId}, Target=${targetElementumId}:`, error);
    throw error;
  }
};

/**
 * 获取包含指定Praxis规则的所有Cyclo工作流
 * @param {string} praxisId - Praxis规则ID
 * @returns {Promise<Array>} Cyclo工作流数组
 */
export const getCyclosForPraxis = async (praxisId) => {
  console.log(`DEBUG: praxisService - getCyclosForPraxis called for praxis ID: ${praxisId}`);
  try {
    const query = `
      SELECT 
        c.id,
        c.name,
        c.status,
        cp.sequence -- Include sequence from the link table
      FROM 
        cyclo c
      JOIN 
        cyclo_praxis cp ON c.id = cp.cyclo_id
      WHERE 
        cp.praxis_id = $1
      ORDER BY 
        c.name, cp.sequence -- Order by name, then sequence within a cyclo
    `;
    
    const result = await db.query(query, [praxisId]);
    console.log(`DEBUG: praxisService - Found ${result.rows.length} cyclos associated with praxis ${praxisId}`);
    
    // Use transformCycloResponse if it exists and makes sense
    // return result.rows.map(transformCycloResponse); 
    // For now, return raw rows as transformer might not expect sequence
    return result.rows;

  } catch (error) {
    console.error(`Error fetching cyclos for praxis ${praxisId}:`, error);
    throw error;
  }
};

// Placeholder/Example delete function using db.query
export const deletePraxis = async (id) => {
  console.log(`DEBUG: praxisService - deletePraxis called for ID: ${id}`);
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    // Delete mappings first due to FK constraints
    await client.query('DELETE FROM praxis_property_mapping WHERE praxis_id = $1', [id]);
    // Delete cyclo links
    await client.query('DELETE FROM cyclo_praxis WHERE praxis_id = $1', [id]);
    // Delete praxis instances
    await client.query('DELETE FROM praxis_instance WHERE praxis_id = $1', [id]);
    // Delete the praxis rule itself
    const result = await client.query('DELETE FROM praxis WHERE id = $1', [id]);
    await client.query('COMMIT');
    console.log(`DEBUG: praxisService - Deleted praxis ${id}, rowCount: ${result.rowCount}`);
    return result.rowCount > 0;
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(`Error deleting praxis with id ${id}:`, error);
    throw error;
  } finally {
    client.release();
  }
};

// Ensure service proxy exports it if needed (depends on serviceProxy setup)