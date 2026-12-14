// src/services/db/dbConnector.js
import pkg from 'pg';
import { AsyncLocalStorage } from 'async_hooks';
const { Pool, types } = pkg;

// Guarantee PostgreSQL TIMESTAMP WITHOUT TIME ZONE (OID 1114) is ALWAYS parsed as UTC,
// immune to the host OS local timezone (prevents +/- host-offset calendar-day shifts).
types.setTypeParser(1114, (val) => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s) return null;
  const iso = s.includes('T') ? s : s.replace(' ', 'T');
  return /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(iso) ? new Date(iso) : new Date(`${iso}Z`);
});

// AsyncLocalStorage for project schema context (multi-tenancy)
export const projectContext = new AsyncLocalStorage();

// 数据库配置，从环境变量获取或使用默认值
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME || 'msystem',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '0753',
  max: 20, // 连接池最大连接数
  idleTimeoutMillis: 30000, // 连接最大空闲时间
  connectionTimeoutMillis: 2000, // 连接超时
};

/**
 * 创建数据库连接池
 */
const createPool = () => {
  console.log('创建PostgreSQL连接池');
  try {
    return new Pool(dbConfig);
  } catch (error) {
    console.error('创建连接池出错:', error);
    throw error;
  }
};

// 创建并导出连接池
export const pool = createPool();

/**
 * Set project context for current async execution
 * @param {string} schemaName - PostgreSQL schema name (e.g., "project_abc123")
 * @param {Function} fn - Function to execute within context
 */
export const runWithProjectSchema = (schemaName, fn) => {
  return projectContext.run({ schemaName }, fn);
};

/**
 * Get current project schema from context
 * @returns {string|null} Current schema name or null
 */
export const getCurrentProjectSchema = () => {
  const ctx = projectContext.getStore();
  return ctx?.schemaName || null;
};

/**
 * 执行SQL查询 (automatically uses project schema if set in context)
 * @param {string} text - SQL查询语句
 * @param {Array} params - 查询参数
 * @returns {Promise<Object>} 查询结果
 */
export const query = async (text, params = []) => {
  const schemaName = getCurrentProjectSchema();
  
  console.log('执行SQL查询:', { text, params, schema: schemaName || 'public' });
  
  const start = Date.now();
  try {
    // If project schema is set, use a client with search_path
    if (schemaName) {
      const client = await pool.connect();
      try {
        await client.query(`SET search_path TO ${schemaName}, public`);
        const result = await client.query(text, params);
        const duration = Date.now() - start;
        console.log('查询结果:', { 
          rowCount: result.rowCount,
          duration: `${duration}ms`,
          schema: schemaName
        });
        return result;
      } finally {
        try {
          await client.query('SET search_path TO public');
        } catch {}
        client.release();
      }
    }
    
    // Default: use pool directly (public schema)
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    
    console.log('查询结果:', { 
      rowCount: result.rowCount,
      duration: `${duration}ms`
    });
    
    return result;
  } catch (error) {
    console.error('查询出错:', error);
    throw error;
  }
};

/**
 * 获取数据库客户端（用于事务）
 * @returns {Promise<Object>} 数据库客户端和释放函数
 */
export const getClient = async () => {
  console.log('获取数据库客户端');
  const schemaName = getCurrentProjectSchema();
  
  try {
    const client = await pool.connect();
    await client.query(
      schemaName ? `SET search_path TO ${schemaName}, public` : 'SET search_path TO public'
    );
    const originalRelease = client.release;
    
    // 重写release方法以便记录客户端使用时间
    client.release = () => {
      console.log('释放数据库客户端');
      originalRelease.apply(client);
    };
    
    return client;
  } catch (error) {
    console.error('获取数据库客户端出错:', error);
    throw error;
  }
};

/**
 * 使用事务执行SQL查询
 * @param {Function} callback - 回调函数，接收client作为参数
 * @returns {Promise<any>} 回调函数的返回值
 */
export const withTransaction = async (callback) => {
  const client = await getClient();
  
  try {
    await client.query('BEGIN');
    console.log('开始事务');
    
    const result = await callback(client);
    
    await client.query('COMMIT');
    console.log('提交事务');
    
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('事务回滚:', error);
    throw error;
  } finally {
    client.release();
  }
};