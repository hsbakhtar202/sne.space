import express from 'express';
import cors from 'cors';
import path from 'path';
import { runWithProjectSchema, pool } from './dbConnector.js';

const app = express();
const PORT = 3050;

// Middleware
app.use(cors({
  origin: ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:4000'],
  credentials: true
}));
app.use(express.json());

// Import API services
import * as elementumService from './api/elementumService.js';
import * as instanceService from './api/instanceService.js';
import * as propertyService from './api/propertyService.js';
import * as dependencyService from './api/dependencyService.js';
import * as sourceService from './api/sourceService.js';
import * as validationService from './api/validationService.js';
import * as accessGrantService from './api/accessGrantService.js';
import * as praxisService from './api/praxisService.js';
import * as cycloService from './api/cycloService.js';
import * as predicateService from './api/predicateService.js';

// Map of service modules
const services = {
  elementum: elementumService,
  instance: instanceService,
  property: propertyService,
  dependency: dependencyService,
  source: sourceService,
  validation: validationService,
  accessGrant: accessGrantService,
  praxis: praxisService,
  cyclo: cycloService,
  predicate: predicateService,
};

/**
 * Lookup project schema name from slug
 * Uses the platform database (public schema) to find project
 */
async function getProjectSchemaFromSlug(slug) {
  if (!slug) return null;
  try {
    const result = await pool.query(
      'SELECT id FROM projects WHERE slug = $1',
      [slug]
    );
    if (result.rows.length === 0) return null;
    // Schema name format: project_<uuid_with_underscores>
    const projectId = result.rows[0].id;
    return `project_${projectId.replace(/-/g, '_')}`;
  } catch (error) {
    console.error('Error looking up project:', error);
    return null;
  }
}

/**
 * Handle service call (shared logic)
 */
async function handleServiceCall(req, res) {
  try {
    let service, method, params;
    
    if (req.method === 'GET') {
      service = req.query.service;
      method = req.query.method;
      params = req.query.params ? JSON.parse(req.query.params) : [];
    } else if (req.method === 'POST') {
      ({ service, method, params = [] } = req.body);
    }
    
    console.log(`[${new Date().toISOString()}] ${req.method} /api/service - Service: ${service}, Method: ${method}`, params);
    
    if (!service || !method) {
      return res.status(400).json({ error: 'Service and method are required' });
    }
    
    if (!services[service]) {
      return res.status(404).json({ error: `Service "${service}" not found` });
    }
    
    if (typeof services[service][method] !== 'function') {
      return res.status(404).json({ error: `Method "${method}" not found in service "${service}"` });
    }
    
    const result = await services[service][method](...params);
    
    console.log(`[${new Date().toISOString()}] Success: ${service}.${method} returned:`, result);
    res.json(result);
    
  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error in service call:`, error);
    res.status(error.statusCode || 500).json({
      error: error.message || 'Internal server error',
      code: error.code,
      fieldErrors: error.fieldErrors,
      errors: error.errors,
      stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
}

// Project-scoped API endpoint: /p/:projectSlug/api/service
// All queries hit the project's isolated PostgreSQL schema
app.all('/p/:projectSlug/api/service', async (req, res) => {
  const { projectSlug } = req.params;
  const schemaName = await getProjectSchemaFromSlug(projectSlug);
  
  if (!schemaName) {
    return res.status(404).json({ error: `Project "${projectSlug}" not found` });
  }
  
  console.log(`[Multi-tenant] Request for project "${projectSlug}" → schema "${schemaName}"`);
  
  // Execute handler within project schema context
  await runWithProjectSchema(schemaName, () => handleServiceCall(req, res));
});

// Default API endpoint (public schema, backwards compatible)
app.all('/api/service', handleServiceCall);

// Full schema config endpoint - returns elementums + properties + dependencies
// in the same shape as interface-config.json (replaces the static file)
async function buildSchemaConfig() {
  const elementums = await elementumService.getElementums();
  const allProperties = await propertyService.getProperties();
  const allDeps = await dependencyService.getDependencies();

  const elementum_definitions = {};
  for (const el of elementums) {
    const elProps = allProperties
      .filter(p => p.elementum_id === el.id)
      .map(p => ({
        uuid: p.id,
        key: p.key,
        value_type: p.value_type,
        sub_type: p.sub_type || null,
        required: p.required !== false,
        validation_rules: p.validation_rules || null,
      }));

    const direct = allDeps
      .filter(d => d.antecedent_id === el.id)
      .map(d => ({
        uuid: d.id,
        name: d.dependent_name,
        elementumType: d.dependent_name,
        antecedent_name: d.antecedent_name,
        dependent_name: d.dependent_name,
        type: d.type,
        propagation: d.propagation,
      }));
    const inverse = allDeps
      .filter(d => d.dependent_id === el.id)
      .map(d => ({
        uuid: d.id,
        name: d.antecedent_name,
        elementumType: d.antecedent_name,
        antecedent_name: d.antecedent_name,
        dependent_name: d.dependent_name,
        type: d.type,
        propagation: d.propagation,
      }));

    elementum_definitions[el.name] = {
      uuid: el.id,
      code: el.code,
      type: el.type,
      description: el.description,
      is_instantiable: el.is_instantiable,
      source_id: el.source_id,
      instance_schema: el.instance_schema || null,
      properties: elProps,
      dependencies: { direct, inverse, bidirectional: [] },
    };
  }

  return { elementum_definitions };
}

// Project-scoped schema config
app.get('/p/:projectSlug/api/schema-config', async (req, res) => {
  try {
    const schemaName = await getProjectSchemaFromSlug(req.params.projectSlug);
    if (!schemaName) return res.status(404).json({ error: `Project not found` });
    const result = await runWithProjectSchema(schemaName, buildSchemaConfig);
    res.json(result);
  } catch (error) {
    console.error('Error building schema config:', error);
    res.status(500).json({ error: error.message });
  }
});

// Default schema config (public schema)
app.get('/api/schema-config', async (req, res) => {
  try {
    res.json(await buildSchemaConfig());
  } catch (error) {
    console.error('Error building schema config:', error);
    res.status(500).json({ error: error.message });
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ 
    status: 'OK', 
    timestamp: new Date().toISOString(),
    port: PORT,
    availableServices: Object.keys(services)
  });
});

// Start server
app.listen(PORT, () => {
  console.log(`🚀 Backend API Server running on http://localhost:${PORT}`);
  console.log(`📊 Available services: ${Object.keys(services).join(', ')}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
  console.log(`📡 API endpoint: http://localhost:${PORT}/api/service`);
}); 
