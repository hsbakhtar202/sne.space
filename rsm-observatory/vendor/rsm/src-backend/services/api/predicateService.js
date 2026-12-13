// src/services/api/predicateService.js
import * as db from '../dbConnector.js';
import { getProperties } from './propertyService.js';
import { getElementums } from './elementumService.js';

// 获取所有谓词
export const getPredicates = async (type = null) => {
  console.log(`DEBUG: predicateService - getPredicates called with type: ${type}`);
  try {
    let query = 'SELECT * FROM predicate';
    let params = [];
    
    if (type) {
      query += ' WHERE type = $1';
      params = [type];
    }
    
    query += ' ORDER BY id';
    
    const result = await db.query(query, params);
    console.log(`DEBUG: predicateService - Found ${result.rows.length} predicates`);
    
    return result.rows;
  } catch (error) {
    console.error('Error fetching predicates:', error);
    throw error;
  }
};

// 获取单个谓词
export const getPredicateById = async (id) => {
  console.log(`DEBUG: predicateService - getPredicateById called for ID: ${id}`);
  try {
    const query = 'SELECT * FROM predicate WHERE id = $1';
    const result = await db.query(query, [id]);
    
    if (result.rows.length === 0) {
      console.warn(`DEBUG: predicateService - Predicate with ID ${id} not found.`);
      return null;
    }
    
    console.log(`DEBUG: predicateService - Found predicate:`, result.rows[0]);
    return result.rows[0];
  } catch (error) {
    console.error(`Error fetching predicate with id ${id}:`, error);
    throw error;
  }
};

// 创建新的谓词
export const createPredicateData = async (predicateData) => {
  console.log("DEBUG: predicateService - createPredicateData called with:", predicateData);
  try {
    const query = `
      INSERT INTO predicate (id, type, operator, left_operand, right_operand, logic_operator) 
      VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) 
      RETURNING *
    `;
    const params = [
      predicateData.type,
      predicateData.operator,
      predicateData.left_operand,
      predicateData.right_operand,
      predicateData.logic_operator || null
    ];
    
    const result = await db.query(query, params);
    console.log("DEBUG: predicateService - Created predicate:", result.rows[0]);
    
    return result.rows[0];
  } catch (error) {
    console.error('Error creating predicate:', error);
    throw error;
  }
};

// 更新谓词
export const updatePredicateData = async (id, predicateData) => {
  console.log(`DEBUG: predicateService - updatePredicateData called for ID: ${id}`, predicateData);
  try {
    const query = `
      UPDATE predicate 
      SET type = $1, operator = $2, left_operand = $3, right_operand = $4, logic_operator = $5
      WHERE id = $6 
      RETURNING *
    `;
    const params = [
      predicateData.type,
      predicateData.operator,
      predicateData.left_operand,
      predicateData.right_operand,
      predicateData.logic_operator || null,
      id
    ];
    
    const result = await db.query(query, params);
    
    if (result.rows.length === 0) {
      throw new Error(`Predicate with id ${id} not found`);
    }
    
    console.log("DEBUG: predicateService - Updated predicate:", result.rows[0]);
    return result.rows[0];
  } catch (error) {
    console.error(`Error updating predicate with id ${id}:`, error);
    throw error;
  }
};

// 删除谓词
export const deletePredicateData = async (id) => {
  console.log(`DEBUG: predicateService - deletePredicateData called for ID: ${id}`);
  try {
    const query = 'DELETE FROM predicate WHERE id = $1';
    const result = await db.query(query, [id]);
    
    console.log(`DEBUG: predicateService - Deleted predicate ${id}, rowCount: ${result.rowCount}`);
    return result.rowCount > 0;
  } catch (error) {
    console.error(`Error deleting predicate with id ${id}:`, error);
    throw error;
  }
};

// 评估谓词
export const evaluatePredicate = async (id, context) => {
  console.log(`DEBUG: predicateService - evaluatePredicate called for ID: ${id}`, context);
  try {
    // First get the predicate
    const predicate = await getPredicateById(id);
    if (!predicate) {
      throw new Error(`Predicate with id ${id} not found`);
    }
    
    // Basic evaluation logic - can be extended
    let result = false;
    
    switch (predicate.operator) {
      case 'EQUALS':
        if (predicate.type === 'VALIDATION' && predicate.right_operand) {
          // For validation predicates with pipe-separated values
          const validValues = predicate.right_operand.split('|');
          const contextValue = context[predicate.left_operand];
          result = validValues.includes(contextValue);
        }
        break;
      // Add more operators as needed
      default:
        console.warn(`Unknown predicate operator: ${predicate.operator}`);
    }
    
    console.log(`DEBUG: predicateService - Evaluation result: ${result}`);
    return { result, predicate, context };
  } catch (error) {
    console.error(`Error evaluating predicate ${id}:`, error);
    throw error;
  }
};

// 分析谓词并获取属性/元素关系
export const analyzePredicates = async () => {
  console.log('DEBUG: predicateService - analyzePredicates called');
  try {
    // Get all predicates
    const predicates = await getPredicates();
    
    // Get property and elementum data using existing services
    const [properties, elementums] = await Promise.all([
      getProperties(),
      getElementums()
    ]);
    
    // Create lookup maps using the correct field names
    const propertyMap = new Map(properties.map(p => [p.id, p.key]));
    const elementumMap = new Map(elementums.map(e => [e.id, e.name]));
    
    // Analyze each predicate
    const analyzedPredicates = predicates.map(predicate => {
      const analysis = {
        ...predicate,
        property_key: null,
        property_name: null,
        elementum_name: null,
        enum_values: null,
        validation_type: null
      };
      
      // Check if left_operand references a property
      if (propertyMap.has(predicate.left_operand)) {
        analysis.property_key = propertyMap.get(predicate.left_operand);
        analysis.property_name = analysis.property_key;
        
        // Try to find elementum by finding property relationships
        // This is a simplified lookup - in practice you'd need instance_property relationships
      }
      
      // Analyze right_operand for enum values
      if (predicate.right_operand && predicate.right_operand.includes('|')) {
        analysis.enum_values = predicate.right_operand.split('|');
        analysis.validation_type = 'ENUM';
      } else if (predicate.right_operand && predicate.right_operand.includes('@UNIQUE')) {
        analysis.validation_type = 'UNIQUE';
      } else if (predicate.operator === 'GREATER_THAN' || predicate.operator === 'LESS_THAN') {
        analysis.validation_type = 'NUMERIC';
      }
      
      return analysis;
    });
    
    // Group by type and validation type
    const grouped = {
      VALIDATION: {
        ENUM: analyzedPredicates.filter(p => p.type === 'VALIDATION' && p.validation_type === 'ENUM'),
        UNIQUE: analyzedPredicates.filter(p => p.type === 'VALIDATION' && p.validation_type === 'UNIQUE'),
        NUMERIC: analyzedPredicates.filter(p => p.type === 'VALIDATION' && p.validation_type === 'NUMERIC'),
        OTHER: analyzedPredicates.filter(p => p.type === 'VALIDATION' && !p.validation_type)
      },
      CONDITION: analyzedPredicates.filter(p => p.type === 'CONDITION'),
      TRIGGER: analyzedPredicates.filter(p => p.type === 'TRIGGER')
    };
    
    console.log(`DEBUG: predicateService - Analysis complete. Found ${analyzedPredicates.length} predicates`);
    console.log('Grouped predicates:', {
      VALIDATION_ENUM: grouped.VALIDATION.ENUM.length,
      VALIDATION_UNIQUE: grouped.VALIDATION.UNIQUE.length,
      VALIDATION_NUMERIC: grouped.VALIDATION.NUMERIC.length,
      VALIDATION_OTHER: grouped.VALIDATION.OTHER.length,
      CONDITION: grouped.CONDITION.length,
      TRIGGER: grouped.TRIGGER.length
    });
    
    return {
      all: analyzedPredicates,
      grouped,
      properties,
      elementums
    };
  } catch (error) {
    console.error('Error analyzing predicates:', error);
    throw error;
  }
};

// Enforce a predicate on all instances of a given elementum
export const enforcePredicate = async (predicateId, elementumId, updateStatus = false) => {
  console.log(`DEBUG: predicateService - enforcePredicate called for predicate ${predicateId} on elementum ${elementumId}`);
  
  try {
    // Get the predicate
    const predicate = await getPredicateById(predicateId);
    if (!predicate) {
      throw new Error(`Predicate with id ${predicateId} not found`);
    }
    
    // Get all instances of the elementum
    const instanceQuery = `
      SELECT ei.id, ei.status
      FROM elementum_instance ei
      WHERE ei.elementum_id = $1
    `;
    const instanceResult = await db.query(instanceQuery, [elementumId]);
    
    const validationResults = [];
    
    // Process each instance
    for (const instance of instanceResult.rows) {
      // Get properties for this instance
      const propertiesQuery = `
        SELECT 
          pi.*,
          p.key as property_key,
          p.id as property_id
        FROM property_instance pi
        JOIN property p ON pi.property_id = p.id
        WHERE pi.instance_id = $1
      `;
      const propertiesResult = await db.query(propertiesQuery, [instance.id]);
      
      // Build property map
      const properties = {};
      for (const prop of propertiesResult.rows) {
        let value = null;
        // Get value based on type
        if (prop.value_string !== null) value = prop.value_string;
        else if (prop.value_int !== null) value = prop.value_int;
        else if (prop.value_float !== null) value = prop.value_float;
        else if (prop.value_bool !== null) value = prop.value_bool;
        else if (prop.value_date !== null) value = prop.value_date;
        else if (prop.value_json !== null) value = prop.value_json;
        
        properties[prop.property_key] = value;
        properties[prop.property_id] = value; // Also map by ID
      }
      
      // Evaluate predicate
      let isValid = false;
      const leftValue = properties[predicate.left_operand];
      const rightValue = predicate.right_operand;
      
      switch (predicate.operator) {
        case 'EQUALS':
          if (predicate.type === 'VALIDATION' && rightValue && rightValue.includes('|')) {
            // Enum validation
            const validValues = rightValue.split('|');
            isValid = validValues.includes(leftValue);
          } else {
            isValid = leftValue == rightValue;
          }
          break;
        case 'NOT_EQUALS':
          isValid = leftValue != rightValue;
          break;
        case 'GREATER_THAN':
          isValid = Number(leftValue) > Number(rightValue);
          break;
        case 'LESS_THAN':
          isValid = Number(leftValue) < Number(rightValue);
          break;
        case 'CONTAINS':
          isValid = String(leftValue || '').includes(rightValue);
          break;
        case 'NOT_CONTAINS':
          isValid = !String(leftValue || '').includes(rightValue);
          break;
        case 'IS_NULL':
          isValid = leftValue === null || leftValue === undefined;
          break;
        case 'IS_NOT_NULL':
          isValid = leftValue !== null && leftValue !== undefined;
          break;
        case 'REGEX':
          try {
            const regex = new RegExp(rightValue);
            isValid = regex.test(String(leftValue || ''));
          } catch (e) {
            console.error(`Invalid regex pattern: ${rightValue}`);
            isValid = false;
          }
          break;
        default:
          console.warn(`Unknown operator: ${predicate.operator}`);
          isValid = true;
      }
      
      const result = {
        instance_id: instance.id,
        current_status: instance.status,
        predicate_valid: isValid,
        left_value: leftValue,
        right_value: rightValue,
        operator: predicate.operator
      };
      
      // Update instance status if requested and validation failed
      if (updateStatus && !isValid && instance.status === 'ACTIVE') {
        const updateQuery = `
          UPDATE elementum_instance 
          SET status = 'INVALID', updated_at = NOW()
          WHERE id = $1
        `;
        await db.query(updateQuery, [instance.id]);
        result.new_status = 'INVALID';
        result.status_updated = true;
      }
      
      validationResults.push(result);
    }
    
    // Summary statistics
    const summary = {
      predicate_id: predicateId,
      elementum_id: elementumId,
      total_instances: validationResults.length,
      valid_instances: validationResults.filter(r => r.predicate_valid).length,
      invalid_instances: validationResults.filter(r => !r.predicate_valid).length,
      status_updates: validationResults.filter(r => r.status_updated).length,
      results: validationResults
    };
    
    console.log(`DEBUG: predicateService - Enforcement complete. ${summary.invalid_instances} invalid out of ${summary.total_instances} instances`);
    return summary;
    
  } catch (error) {
    console.error('Error enforcing predicate:', error);
    throw error;
  }
};

// Test a predicate expression against a sample value
export const testPredicateExpression = async (operator, leftValue, rightValue) => {
  console.log(`DEBUG: predicateService - testPredicateExpression called`, { operator, leftValue, rightValue });
  
  try {
    let result = false;
    let details = {};
    
    switch (operator) {
      case 'EQUALS':
        if (rightValue && rightValue.includes('|')) {
          const validValues = rightValue.split('|');
          result = validValues.includes(leftValue);
          details.enum_values = validValues;
          details.matched_value = result ? leftValue : null;
        } else {
          result = leftValue == rightValue;
        }
        break;
      case 'NOT_EQUALS':
        result = leftValue != rightValue;
        break;
      case 'GREATER_THAN':
        result = Number(leftValue) > Number(rightValue);
        details.left_numeric = Number(leftValue);
        details.right_numeric = Number(rightValue);
        break;
      case 'LESS_THAN':
        result = Number(leftValue) < Number(rightValue);
        details.left_numeric = Number(leftValue);
        details.right_numeric = Number(rightValue);
        break;
      case 'CONTAINS':
        result = String(leftValue || '').includes(rightValue);
        break;
      case 'NOT_CONTAINS':
        result = !String(leftValue || '').includes(rightValue);
        break;
      case 'IS_NULL':
        result = leftValue === null || leftValue === undefined || leftValue === '';
        break;
      case 'IS_NOT_NULL':
        result = leftValue !== null && leftValue !== undefined && leftValue !== '';
        break;
      case 'REGEX':
        try {
          const regex = new RegExp(rightValue);
          result = regex.test(String(leftValue || ''));
          details.regex_valid = true;
          details.matches = String(leftValue || '').match(regex);
        } catch (e) {
          details.regex_valid = false;
          details.regex_error = e.message;
          result = false;
        }
        break;
      default:
        throw new Error(`Unknown operator: ${operator}`);
    }
    
    return {
      valid: result,
      operator,
      left_value: leftValue,
      right_value: rightValue,
      details
    };
    
  } catch (error) {
    console.error('Error testing predicate expression:', error);
    throw error;
  }
};