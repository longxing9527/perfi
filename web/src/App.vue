<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorMessage } from './api.ts';
import { auth, logout, refreshMe, toast, toastState } from './store.ts';
import { fmtDateTime } from './utils.ts';

const route = useRoute();
const router = useRouter();
const drawerOpen = ref(false);
const notifications = ref<any[]>([]);
const loadingNotifs = ref(false);
let timer: number | undefined;

const bare = computed(() => Boolean(route.meta.bare));
const user = computed(() => auth.user);
const initial = computed(() => (auth.user?.displayName || auth.user?.username || '?').slice(0, 1).toUpperCase());
const tz = computed(() => auth.org?.timezone);

async function openNotifications() {
  drawerOpen.value = true;
  loadingNotifs.value = true;
  try {
    const res = await api('/notifications');
    notifications.value = res.notifications ?? [];
    auth.unreadCount = res.unreadCount ?? 0;
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    loadingNotifs.value = false;
  }
}

async function openNotification(n: any) {
  try {
    if (!n.read_at) {
      const res = await api(`/notifications/${n.id}/read`, { method: 'POST', body: {} });
      n.read_at = new Date().toISOString();
      auth.unreadCount = res.unreadCount ?? Math.max(0, auth.unreadCount - 1);
    }
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
  drawerOpen.value = false;
  if (n.link) router.push(n.link);
  else if (n.item_id) router.push(`/items/${n.item_id}`);
}

async function markAllRead() {
  try {
    await api('/notifications/read-all', { method: 'POST', body: {} });
    const now = new Date().toISOString();
    for (const n of notifications.value) n.read_at = n.read_at ?? now;
    auth.unreadCount = 0;
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function doLogout() {
  await logout();
  router.push('/login');
}

const pageTitle = computed(() => (route.meta.title as string | undefined) ?? 'Perfi');

watch(
  () => auth.user?.id,
  (id) => {
    if (id) {
      void refreshMe().catch(() => undefined);
    }
  },
);

onMounted(() => {
  timer = window.setInterval(() => {
    if (auth.user) void refreshMe().catch(() => undefined);
  }, 30000);
});

onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div v-if="bare">
    <router-view />
  </div>
  <div v-else class="layout">
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark"><img src="/icon.svg" alt="Perfi 图标" /></div>
        <div>
          <div class="brand-name">Perfi · 会议智能督办</div>
          <div class="brand-sub">让每次会议都闭环</div>
        </div>
      </div>
      <nav class="nav">
        <div class="nav-label">工作</div>
        <router-link class="nav-link" to="/" :class="{ active: route.path === '/' }">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.6" /><rect x="14" y="3" width="7" height="7" rx="1.6" /><rect x="3" y="14" width="7" height="7" rx="1.6" /><rect x="14" y="14" width="7" height="7" rx="1.6" /></svg>
          工作台
        </router-link>
        <router-link class="nav-link" to="/board" :class="{ active: route.path === '/board' }">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2" /></svg>
          一张图
        </router-link>
        <router-link class="nav-link" to="/meetings" :class="{ active: route.path.startsWith('/meetings') }">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="3" /><path d="M8 3v4M16 3v4M3 10h18" /><path d="M8 14h3M8 17h6" /></svg>
          会议管理
        </router-link>
        <button class="nav-link" type="button" @click="openNotifications">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8" /><path d="M13.7 21a2 2 0 0 1-3.4 0" /></svg>
          通知中心
          <span v-if="auth.unreadCount > 0" class="nav-badge">{{ auth.unreadCount }}</span>
        </button>
        <div class="nav-label">个人</div>
        <router-link class="nav-link" to="/voiceprint" :class="{ active: route.path === '/voiceprint' }">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h2l2-6 3 12 3-16 3 14 2-4h3" /></svg>
          我的声纹
        </router-link>
        <router-link class="nav-link" to="/profile" :class="{ active: route.path === '/profile' }">
          <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4" /><path d="M4 21a8 8 0 0 1 16 0" /></svg>
          个人设置
        </router-link>
        <template v-if="user?.isAdmin">
          <div class="nav-label">管理</div>
          <router-link class="nav-link" to="/templates" :class="{ active: route.path === '/templates' }">
            <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h9l4 4v14H6z" /><path d="M14 3v5h5" /><path d="M9 13h7M9 17h5" /></svg>
            会议与纪要模版
          </router-link>
          <router-link class="nav-link" to="/admin" :class="{ active: route.path === '/admin' }">
            <svg class="nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2" /><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.1-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.56-1.1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.09a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.09a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03z" /></svg>
            组织与系统设置
          </router-link>
        </template>
      </nav>
      <div class="nav-foot">
        <div class="side-user">
          <div class="avatar">{{ initial }}</div>
          <div class="grow" style="min-width: 0">
            <div class="side-user-name ellipsis">{{ user?.displayName }}</div>
            <div class="side-user-org ellipsis">{{ auth.org?.name }}</div>
          </div>
        </div>
        <button class="btn btn-sm side-logout" @click="doLogout">退出登录</button>
        <div class="lx-mark" title="LongXing出品">LongXing出品</div>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <div class="topbar-title">
          {{ pageTitle }}
          <span v-if="auth.org?.name" class="topbar-org">{{ auth.org.name }}</span>
        </div>
        <div class="topbar-actions">
          <button class="btn btn-sm btn-ghost" type="button" @click="openNotifications">
            通知<span v-if="auth.unreadCount > 0" class="pill pill-red" style="margin-left: 4px">{{ auth.unreadCount }}</span>
          </button>
        </div>
      </header>
      <main class="content">
        <router-view />
      </main>
    </div>

    <div v-if="drawerOpen" class="drawer-backdrop" @click.self="drawerOpen = false">
      <div class="drawer">
        <div class="drawer-head">
          <div>
            <h2>通知中心</h2>
            <div class="small muted">{{ auth.unreadCount }} 条未读</div>
          </div>
          <div class="row">
            <button v-if="auth.unreadCount > 0" class="btn btn-sm" @click="markAllRead">全部已读</button>
            <button class="btn btn-sm btn-ghost" @click="drawerOpen = false">关闭</button>
          </div>
        </div>
        <div class="drawer-body">
          <div v-if="loadingNotifs" class="loading">加载中…</div>
          <div v-else-if="notifications.length === 0" class="empty">
            <strong>暂无通知</strong>
            督办提醒、派发和反馈消息会出现在这里。
          </div>
          <template v-else>
            <div v-for="n in notifications" :key="n.id" class="notif-item" :class="{ unread: !n.read_at }" @click="openNotification(n)">
              <div class="row between top">
                <div class="notif-title">{{ n.title }}</div>
                <span v-if="!n.read_at" class="pill pill-blue">未读</span>
              </div>
              <div class="notif-body">{{ n.body }}</div>
              <div class="tiny muted mt-1">{{ fmtDateTime(n.created_at, tz) }}</div>
            </div>
          </template>
        </div>
      </div>
    </div>

    <div class="toast-wrap">
      <div v-for="t in toastState.items" :key="t.id" class="toast" :class="`toast-${t.type}`">{{ t.message }}</div>
    </div>
  </div>
</template>

<style scoped>
.lx-mark { margin-top: 10px; text-align: center; font-size: 10px; color: #c7d2de; letter-spacing: 0.06em; user-select: none; opacity: 0.85; }
</style>
