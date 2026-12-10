import axios from 'axios';
import { changingPassword, clearSession } from './session';

export const apiClient = axios.create({
  baseURL: `${import.meta.env.BASE_URL}api`,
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
  async (err) => {
    const token = localStorage.getItem('compass_token');
    const auth = err?.config?.headers?.Authorization;
    if (err?.response?.status === 401 && !window.location.pathname.endsWith('/login')
      && (!changingPassword.value || err?.config?.url === '/auth/change-password')
      && (!token || auth === `Bearer ${token}`)) {
      clearSession();
      window.location.href = `${import.meta.env.BASE_URL}login`;
    }
    const body = err?.response?.data;
    const message = body instanceof Blob && body.type.includes('application/json')
      ? await readBlobError(body)
      : body?.error;
    throw new Error(message || err.message || '请求失败');
  }
);

async function readBlobError(blob: Blob): Promise<string | undefined> {
  try {
    return JSON.parse(await blob.text()).error;
  } catch {
    return undefined;
  }
}
