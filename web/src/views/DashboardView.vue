<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { auth, toast } from '../store.ts';
import { fmtDateTime, itemStatus } from '../utils.ts';

const router = useRouter();
const data = ref<any>(null);
const loading = ref(true);
const activeTab = ref<'owned' | 'reviewing' | 'organized'>('owned');
let timer: number | undefined;

const tz = computed(() => auth.org?.timezone);
const counts = computed(() => data.value?.counts ?? { ownedActive: 0, reviewing: 0, organizedActive: 0, unreadNotifications: 0 });
const lists = computed(() => ({
  owned: data.value?.owned ?? [],
  reviewing: data.value?.reviewing ?? [],
  organized: data.value?.organized ?? [],
}));
const current = computed(() => lists.value[activeTab.value]);
const today = computed(() => data.value?.today ?? '');

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    data.value = await api('/dashboard');
  } catch (e) {
    if (!silent) toast(errorMessage(e), 'error');
  } finally {
    loading.value = false;
  }
}

function dueText(it: any) {
  if (it.status !== 'in_progress') return '';
  if (it.overdue) return `已逾期 ${Math.abs(Number(it.daysLeft ?? 0))} 天`;
  if (Number(it.daysLeft) === 0) return '今天到期';
  if (it.dueSoon) return '明天到期';
  return '';
}

function dueClass(it: any) {
  if (it.overdue) return 'pill pill-red';
  if (it.dueSoon) return 'pill pill-amber';
  return 'pill pill-gray';
}

function shouldPoll(): boolean {
  if (!data.value) return false;
  const all = [...lists.value.owned, ...lists.value.organized, ...lists.value.reviewing];
  return all.some((i) => i.status === 'pending_acceptance');
}

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    if (shouldPoll()) void load(true);
  }, 4000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="hero">
      <svg class="hero-sparkle sp-1" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 0c.7 6.2 5.1 10.6 12 12-6.9 1.4-11.3 5.8-12 12-.7-6.2-5.1-10.6-12-12C6.9 10.6 11.3 6.2 12 0z" /></svg>
      <svg class="hero-sparkle sp-2" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 0c.7 6.2 5.1 10.6 12 12-6.9 1.4-11.3 5.8-12 12-.7-6.2-5.1-10.6-12-12C6.9 10.6 11.3 6.2 12 0z" /></svg>
      <svg class="hero-sparkle sp-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 0c.7 6.2 5.1 10.6 12 12-6.9 1.4-11.3 5.8-12 12-.7-6.2-5.1-10.6-12-12C6.9 10.6 11.3 6.2 12 0z" /></svg>
      <div class="hero-copy">
        <div class="hero-eyebrow">Perfi · 会议智能督办</div>
        <h1>{{ auth.user?.displayName }}，欢迎回来</h1>
        <div class="hero-accent">让每次会议都闭环</div>
        <div class="sub">{{ today }} · {{ auth.org?.name }} · 到期与逾期按组织时区计算</div>
      </div>
      <div class="btn-group hero-actions">
        <button class="btn btn-white" @click="router.push({ path: '/meetings', query: { new: '1' } })">新建会议</button>
        <button class="btn" @click="router.push('/meetings')">上传纪要 / 录音</button>
      </div>
    </div>

    <div class="stats">
      <div class="stat primary" :style="activeTab === 'owned' ? 'border-color: var(--primary)' : ''" @click="activeTab = 'owned'">
        <div class="num">{{ counts.ownedActive }}</div>
        <div class="lbl">我负责的进行中事项</div>
      </div>
      <div class="stat amber" :style="activeTab === 'reviewing' ? 'border-color: var(--primary)' : ''" @click="activeTab = 'reviewing'">
        <div class="num">{{ counts.reviewing }}</div>
        <div class="lbl">等我复核</div>
      </div>
      <div class="stat" :style="activeTab === 'organized' ? 'border-color: var(--primary)' : ''" @click="activeTab = 'organized'">
        <div class="num">{{ counts.organizedActive }}</div>
        <div class="lbl">我组织的进行中事项</div>
      </div>
      <div class="stat" @click="router.push('/meetings')">
        <div class="num">{{ auth.unreadCount }}</div>
        <div class="lbl">未读通知</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div class="tabs" style="border-bottom: 0; margin-bottom: 0">
          <button class="tab" :class="{ active: activeTab === 'owned' }" @click="activeTab = 'owned'">
            我负责的 <span class="count">{{ lists.owned.length }}</span>
          </button>
          <button class="tab" :class="{ active: activeTab === 'reviewing' }" @click="activeTab = 'reviewing'">
            等我复核 <span class="count">{{ lists.reviewing.length }}</span>
          </button>
          <button class="tab" :class="{ active: activeTab === 'organized' }" @click="activeTab = 'organized'">
            我组织的 <span class="count">{{ lists.organized.length }}</span>
          </button>
        </div>
        <button class="btn btn-sm" @click="load()">刷新</button>
      </div>
      <div class="card-body tight">
        <div v-if="loading" class="loading">正在加载工作台…</div>
        <div v-else-if="current.length === 0" class="empty">
          <strong>
            {{ activeTab === 'owned' ? '暂无分配给你的督办事项' : activeTab === 'reviewing' ? '当前没有等待你复核的提交' : '你还没有组织过会议或事项' }}
          </strong>
          <template v-if="activeTab === 'owned'">会议组织者发布事项后会出现在这里；你也可以在会议详情里查看已发布事项。</template>
          <template v-else-if="activeTab === 'reviewing'">当 AI 验收无法确认或出现疑点时，提交会转给复核人；复核人会收到通知。</template>
          <template v-else>
            <button class="btn btn-primary btn-sm mt-2" @click="router.push({ path: '/meetings', query: { new: '1' } })">新建会议并上传纪要</button>
          </template>
        </div>
        <div v-else>
          <div v-for="it in current" :key="it.id" class="item-row" @click="router.push(`/items/${it.id}`)">
            <div class="grow" style="min-width: 0">
              <div class="row wrap" style="gap: 6px">
                <span class="item-title">{{ it.title }}</span>
                <span class="pill" :class="itemStatus(it.status).cls">{{ itemStatus(it.status).label }}</span>
                <span v-if="it.blocked" class="pill pill-red">受阻</span>
                <span v-if="it.reopenCount > 0" class="pill pill-gray">重开 {{ it.reopenCount }} 次</span>
              </div>
              <div class="item-meta">
                <span>负责人：{{ it.ownerName || '-' }}</span>
                <span>期限：{{ it.dueDate }}</span>
                <span v-if="it.sourceMeetingTitle">来源会议：{{ it.sourceMeetingTitle }}</span>
                <span v-if="activeTab === 'reviewing' && it.latestSubmissionVersion">最新提交：第 {{ it.latestSubmissionVersion }} 版</span>
                <span v-if="activeTab === 'reviewing' && it.overdue">已逾期</span>
                <span v-if="activeTab === 'organized' && it.progressConfirmedAt">进度确认：{{ fmtDateTime(it.progressConfirmedAt, tz) }}</span>
              </div>
            </div>
            <span v-if="dueText(it)" :class="dueClass(it)">{{ dueText(it) }}</span>
            <span class="muted small" v-else-if="it.status === 'done'">办结于 {{ fmtDateTime(it.closedAt, tz) }}</span>
            <span class="muted" style="font-size: 18px">›</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
