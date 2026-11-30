import axios from 'axios';

export const apiClient = axios.create({
  baseURL: '/api',
  timeout: 120000,
});

apiClient.interceptors.request.use((cfg) => {
  const token = localStorage.getItem('compass_token');
  if (token) {
    cfg.headers.Authorization = `Bearer ${token}`;
  }
  return cfg;
});

apiClient.interceptors.response.use(
  (resp) => resp,
  (err) => {
    if (err?.response?.status === 401 && !window.location.pathname.startsWith('/login')) {
      localStorage.removeItem('compass_token');
      localStorage.removeItem('compass_user');
      window.location.href = '/login';
    }
    const msg = err?.response?.data?.error || err.message || '请求失败';
    return Promise.reject(new Error(msg));
  }
);
