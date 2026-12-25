import { createRouter, createWebHistory } from 'vue-router';
import { auth, loadSetupStatus, refreshMe } from './store.ts';
import SetupView from './views/SetupView.vue';
import LoginView from './views/LoginView.vue';
import DashboardView from './views/DashboardView.vue';
import BoardView from './views/BoardView.vue';
import MeetingsView from './views/MeetingsView.vue';
import MeetingDetailView from './views/MeetingDetailView.vue';
import ItemDetailView from './views/ItemDetailView.vue';
import VoiceprintView from './views/VoiceprintView.vue';
import TemplatesView from './views/TemplatesView.vue';
import AdminView from './views/AdminView.vue';
import ProfileView from './views/ProfileView.vue';

declare module 'vue-router' {
  interface RouteMeta {
    title?: string;
    bare?: boolean;
    requiresAuth?: boolean;
    admin?: boolean;
  }
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/setup', component: SetupView, meta: { title: '初始化', bare: true } },
    { path: '/login', component: LoginView, meta: { title: '登录', bare: true } },
    { path: '/', component: DashboardView, meta: { title: '工作台', requiresAuth: true } },
    { path: '/board', component: BoardView, meta: { title: '督办一张图', requiresAuth: true } },
    { path: '/meetings', component: MeetingsView, meta: { title: '会议管理', requiresAuth: true } },
    { path: '/meetings/:id', component: MeetingDetailView, meta: { title: '会议详情', requiresAuth: true } },
    { path: '/templates', component: TemplatesView, meta: { title: '会议与纪要模版', requiresAuth: true, admin: true } },
    { path: '/items/:id', component: ItemDetailView, meta: { title: '事项详情', requiresAuth: true } },
    { path: '/voiceprint', component: VoiceprintView, meta: { title: '个人声纹', requiresAuth: true } },
    { path: '/admin', component: AdminView, meta: { title: '组织设置', requiresAuth: true, admin: true } },
    { path: '/profile', component: ProfileView, meta: { title: '个人设置', requiresAuth: true } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
  scrollBehavior() {
    return { top: 0 };
  },
});

router.beforeEach(async (to) => {
  if (!auth.loaded) {
    try {
      await loadSetupStatus();
    } catch {
      // offline or server unavailable: let the page show its own error
    }
  }
  if (!auth.initialized && to.path !== '/setup') return '/setup';
  if (auth.initialized && to.path === '/setup') {
    return auth.user ? '/' : '/login';
  }
  if (to.meta.requiresAuth) {
    if (!auth.user) {
      const ok = await refreshMe().catch(() => false);
      if (!ok) return { path: '/login', query: { redirect: to.fullPath } };
    }
    if (to.meta.admin && !auth.user?.isAdmin) return '/';
  }
  if (to.path === '/login' && auth.user) return '/';
  return true;
});
