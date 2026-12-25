import { reactive } from 'vue';
import { api, ApiError } from './api.ts';

export interface MeUser {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  isAdmin: boolean;
  active: boolean;
  teamIds: string[];
}

export interface OrgInfo {
  name: string;
  timezone: string;
}

export const auth = reactive<{
  loaded: boolean;
  initialized: boolean;
  user: MeUser | null;
  org: OrgInfo | null;
  unreadCount: number;
  hasVoiceprint: boolean;
}>({
  loaded: false,
  initialized: true,
  user: null,
  org: null,
  unreadCount: 0,
  hasVoiceprint: false,
});

export async function loadSetupStatus(): Promise<{ initialized: boolean; orgName: string; timezone: string }> {
  const res = await api('/setup/status');
  auth.initialized = res.initialized;
  return res;
}

export async function refreshMe(): Promise<boolean> {
  try {
    const res = await api('/me');
    auth.user = res.user;
    auth.org = res.org;
    auth.unreadCount = res.unreadCount ?? 0;
    auth.hasVoiceprint = res.hasVoiceprint;
    auth.initialized = true;
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      auth.user = null;
      return false;
    }
    throw e;
  } finally {
    auth.loaded = true;
  }
}

export async function logout(): Promise<void> {
  try {
    await api('/auth/logout', { method: 'POST', body: {} });
  } finally {
    auth.user = null;
    auth.unreadCount = 0;
  }
}

export const toastState = reactive<{ items: { id: number; type: 'success' | 'error' | 'info'; message: string }[] }>({ items: [] });
let toastId = 0;

export function toast(message: string, type: 'success' | 'error' | 'info' = 'success'): void {
  const id = ++toastId;
  toastState.items.push({ id, type, message });
  setTimeout(() => {
    const idx = toastState.items.findIndex((t) => t.id === id);
    if (idx >= 0) toastState.items.splice(idx, 1);
  }, type === 'error' ? 5000 : 3200);
}
