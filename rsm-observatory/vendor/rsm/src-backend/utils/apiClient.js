// src/utils/apiClient.js
import axios from 'axios';

// 判断是否在浏览器环境中
const isBrowser = typeof window !== 'undefined';

// 创建一个axios实例
const apiClient = axios.create({
  baseURL: process.env.REACT_APP_API_BASE_URL || '/api',
  timeout: 30000, // 30秒超时
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  }
});

// 是否使用mock数据
const useMockData = true; // 设置为true以使用mock数据

// Mock数据存储
const mockData = {
  // 模拟数据源数据
  sources: [
    { id: 'src-1', name: 'CRM系统', type: 'API', url: 'https://crm-api.example.com', description: '客户关系管理系统API' },
    { id: 'src-2', name: '财务数据库', type: 'DATABASE', url: 'jdbc:mysql://finance-db.example.com:3306/finance', description: '财务系统数据库' },
    { id: 'src-3', name: '用户文件服务', type: 'FILE', url: 'https://files.example.com/users', description: '用户上传文件存储服务' },
    { id: 'src-4', name: '内部系统', type: 'OTHER', url: 'internal://system', description: '内部系统数据源' }
  ],
  
  // 模拟角色数据
  roles: [
    { id: 'role-1', name: '管理员', description: '系统管理员，拥有所有权限' },
    { id: 'role-2', name: '操作员', description: '系统操作员，拥有基本操作权限' },
    { id: 'role-3', name: '审核员', description: '数据审核人员，拥有审核权限' },
    { id: 'role-4', name: '访客', description: '系统访客，只有查看权限' }
  ],
  
  // 模拟elementum数据
  elementums: [
    { id: 'elem-1', name: '用户', code: 'USER', type: 'STRUCTURAL', source_id: 'src-1', description: '系统用户对象', is_instantiable: true },
    { id: 'elem-2', name: '组织', code: 'ORG', type: 'STRUCTURAL', source_id: 'src-1', description: '组织结构对象', is_instantiable: true },
    { id: 'elem-3', name: '订单', code: 'ORDER', type: 'COMPOSITE', source_id: 'src-2', description: '订单对象', is_instantiable: true },
    { id: 'elem-4', name: '产品', code: 'PRODUCT', type: 'STRUCTURAL', source_id: 'src-3', description: '产品对象', is_instantiable: true },
    { id: 'elem-5', name: '权限', code: 'PERMISSION', type: 'META', source_id: 'src-4', description: '权限对象', is_instantiable: false }
  ],
  
  // 模拟实例数据
  instances: [
    { id: 'inst-1', elementum_id: 'elem-1', name: '用户001', properties: { email: 'user001@example.com', status: 'ACTIVE' } },
    { id: 'inst-2', elementum_id: 'elem-1', name: '用户002', properties: { email: 'user002@example.com', status: 'INACTIVE' } },
    { id: 'inst-3', elementum_id: 'elem-2', name: '研发部', properties: { code: 'RD', parent_id: null } },
    { id: 'inst-4', elementum_id: 'elem-2', name: '市场部', properties: { code: 'MKT', parent_id: null } },
    { id: 'inst-5', elementum_id: 'elem-3', name: '订单#12345', properties: { total: 1000, status: 'PAID' } }
  ],
  
  // 模拟依赖关系数据
  dependencies: [
    { id: 'dep-1', antecedent_id: 'elem-1', dependent_id: 'elem-2', type: 'COMPOSITION', propagation: 'CASCADE' },
    { id: 'dep-2', antecedent_id: 'elem-2', dependent_id: 'elem-3', type: 'ASSOCIATION', propagation: 'RESTRICT' },
    { id: 'dep-3', antecedent_id: 'elem-3', dependent_id: 'elem-4', type: 'AGGREGATION', propagation: 'SET_NULL' }
  ],
  
  // 模拟验证规则数据
  validations: [
    { id: 'val-1', elementum_id: 'elem-1', name: '电子邮件格式', rule_type: 'FORMAT', settings: { pattern: 'email' } },
    { id: 'val-2', elementum_id: 'elem-3', name: '订单金额校验', rule_type: 'RANGE', settings: { min: 0, max: 1000000 } }
  ],
  
  // 模拟工作流数据
  workflows: [
    { id: 'wf-1', name: '订单审批流程', type: 'APPROVAL', status: 'ACTIVE', description: '订单创建后的多级审批流程' },
    { id: 'wf-2', name: '用户注册流程', type: 'DATA_PROCESSING', status: 'ACTIVE', description: '新用户注册后的数据处理流程' }
  ],
  
  // 模拟权限授权数据
  accessGrants: [
    { role_id: 'role-1', elementum_id: 'elem-1', permission: 'READ' },
    { role_id: 'role-1', elementum_id: 'elem-1', permission: 'WRITE' },
    { role_id: 'role-1', elementum_id: 'elem-1', permission: 'DELETE' },
    { role_id: 'role-1', elementum_id: 'elem-1', permission: 'ADMIN' },
    { role_id: 'role-1', elementum_id: 'elem-2', permission: 'READ' },
    { role_id: 'role-1', elementum_id: 'elem-2', permission: 'WRITE' },
    { role_id: 'role-2', elementum_id: 'elem-1', permission: 'READ' },
    { role_id: 'role-2', elementum_id: 'elem-2', permission: 'READ' },
    { role_id: 'role-3', elementum_id: 'elem-1', permission: 'READ' },
    { role_id: 'role-3', elementum_id: 'elem-2', permission: 'READ' },
    { role_id: 'role-3', elementum_id: 'elem-3', permission: 'READ' },
    { role_id: 'role-4', elementum_id: 'elem-1', permission: 'READ' }
  ]
};

// 请求拦截器
apiClient.interceptors.request.use(
  config => {
    // 只在浏览器环境中访问localStorage
    if (isBrowser) {
      // 从localStorage获取token
      const token = localStorage.getItem('auth_token');
      
      // 如果token存在，则添加到请求头
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
    }
    
    return config;
  },
  error => {
    return Promise.reject(error);
  }
);

// 响应拦截器
apiClient.interceptors.response.use(
  response => {
    return response;
  },
  error => {
    // 如果使用mock数据并且是404错误，返回mock数据
    if (useMockData) {
      console.warn('API请求失败，返回mock数据:', error.config?.url || 'unknown URL');
      
      // 检查是否是特定API路径
      const urlPath = error.config?.url ? error.config.url.split('?')[0] : ''; // 去除查询参数
      
      // 处理特定API的mock数据
      if (urlPath.includes('/source')) {
        return Promise.resolve({
          data: mockData.sources,
          status: 200
        });
      } else if (urlPath.includes('/role')) {
        return Promise.resolve({
          data: mockData.roles,
          status: 200
        });
      } else if (urlPath.includes('/elementum')) {
        return Promise.resolve({
          data: mockData.elementums,
          status: 200
        });
      } else if (urlPath.includes('/instance')) {
        return Promise.resolve({
          data: mockData.instances,
          status: 200
        });
      } else if (urlPath.includes('/dependency')) {
        return Promise.resolve({
          data: mockData.dependencies,
          status: 200
        });
      } else if (urlPath.includes('/validation')) {
        return Promise.resolve({
          data: mockData.validations,
          status: 200
        });
      } else if (urlPath.includes('/workflow')) {
        return Promise.resolve({
          data: mockData.workflows,
          status: 200
        });
      } else if (urlPath.includes('/access-grant')) {
        // 处理权限查询参数
        let filteredGrants = [...mockData.accessGrants];
        
        if (error.config?.url && isBrowser) {
          try {
            const url = new URL(error.config.url, window.location.origin);
            const roleId = url.searchParams.get('roleId');
            const elementumId = url.searchParams.get('elementumId');
            
            if (roleId) {
              filteredGrants = filteredGrants.filter(grant => grant.role_id === roleId);
            }
            
            if (elementumId) {
              filteredGrants = filteredGrants.filter(grant => grant.elementum_id === elementumId);
            }
          } catch (err) {
            console.error('Error parsing URL:', err);
          }
        }
        
        return Promise.resolve({
          data: filteredGrants,
          status: 200
        });
      }
      
      // 如果没有特定的mock数据，根据请求类型返回默认结构
      if (error.config?.method === 'get') {
        // 如果URL包含ID (例如 /api/something/123)，返回单个对象
        if (error.config.url && /\/\d+$/.test(error.config.url)) {
          return Promise.resolve({
            data: {},
            status: 200
          });
        } else {
          // 否则返回空数组
          return Promise.resolve({
            data: [],
            status: 200
          });
        }
      } else if ((error.config?.method === 'post' || error.config?.method === 'put') && error.config?.data) {
        // POST和PUT请求通常期望返回创建或更新的对象
        return Promise.resolve({
          data: { id: 'mock-' + Date.now(), ...JSON.parse(error.config.data || '{}') },
          status: 200
        });
      } else if (error.config?.method === 'delete') {
        // DELETE请求通常期望返回成功状态
        return Promise.resolve({
          data: { success: true },
          status: 200
        });
      }
    }
    
    // 处理错误响应
    if (error.response) {
      // 服务器响应但状态码不在2xx范围内
      console.error('API Error Response:', error.response.data);
      
      // 如果是401未授权，可能是token过期，清除本地存储并重定向到登录页
      if (error.response.status === 401 && isBrowser) {
        localStorage.removeItem('auth_token');
        window.location.href = '/login';
      }
      
      // 包装错误对象以提供更多信息
      return Promise.reject({
        ...error,
        message: error.response.data.message || 'Server error occurred',
        status: error.response.status
      });
    } else if (error.request) {
      // 发出请求但没有收到响应
      console.error('API Request Error:', error.request);
      return Promise.reject({
        ...error,
        message: 'No response received from server'
      });
    } else {
      // 设置请求时发生错误
      console.error('API Error:', error.message);
      return Promise.reject(error);
    }
  }
);

export { apiClient };