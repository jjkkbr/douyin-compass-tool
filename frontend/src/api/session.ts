import { ref } from 'vue';

interface SessionUser {
  id: number;
  username: string;
  displayName: string;
  role: string;
}

function loadSessionUser(): SessionUser | null {
  try {
    return JSON.parse(localStorage.getItem('compass_user') ?? 'null');
  } catch {
    return null;
  }
}

export const currentUser = ref(loadSessionUser());
export const changingPassword = ref(false);

export function saveSession(token: string, user: SessionUser): void {
  localStorage.setItem('compass_token', token);
  localStorage.setItem('compass_user', JSON.stringify(user));
  currentUser.value = user;
}

export function clearSession(): void {
  localStorage.removeItem('compass_token');
  localStorage.removeItem('compass_user');
  currentUser.value = null;
}
