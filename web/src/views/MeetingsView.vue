<script setup lang="ts">
import { onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { auth, toast } from '../store.ts';
import { fmtDateTime, materialStatus, nowLocalInput } from '../utils.ts';

const route = useRoute();
const router = useRouter();

const meetings = ref<any[]>([]);
const teams = ref<any[]>([]);
const series = ref<any[]>([]);
const users = ref<any[]>([]);
const loading = ref(true);
const tz = auth.org?.timezone;

const filters = reactive({ q: '', seriesId: '', teamId: '', from: '', to: '' });

const showNew = ref(false);
const busy = ref(false);
const deletingId = ref('');

async function removeMeeting(m: any) {
  if (deletingId.value) return;
  if (Number(m.publishedCount ?? 0) > 0) {
    toast(`会议「${m.title}」已发布 ${m.publishedCount} 条督办事项，不能直接删除。请先处理对应督办事项，或保留会议作为来源记录。`, 'error');
    return;
  }
  const okGo = window.confirm(
    `确认删除会议「${m.title}」？\n\n将一并删除该会议的议题、参会记录、上传的录音/纪要文件、转写片段、草稿候选及相关通知，且不可恢复。其他会议的事项和引用不受影响。`,
  );
  if (!okGo) return;
  deletingId.value = m.id;
  try {
    await api(`/meetings/${m.id}`, { method: 'DELETE' });
    toast('会议已删除');
    await loadMeetings();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    deletingId.value = '';
  }
}
const newError = ref('');
const form = reactive({
  title: '',
  startedAt: nowLocalInput(),
  teamId: '',
  seriesId: '',
  participantIds: [] as string[],
  agendas: [{ title: '', content: '' }],
});

function queryString(): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) {
    if (v && v.trim()) p.set(k, v.trim());
  }
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function loadMeetings() {
  loading.value = true;
  try {
    const res = await api(`/meetings${queryString()}`);
    meetings.value = res.meetings ?? [];
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    loading.value = false;
  }
}

async function loadRefs() {
  try {
    const [t, s, u] = await Promise.all([api('/teams'), api('/series'), api('/users')]);
    teams.value = t.teams ?? [];
    series.value = s.series ?? [];
    users.value = u.users ?? [];
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

function openNew() {
  newError.value = '';
  form.title = '';
  form.startedAt = nowLocalInput();
  form.teamId = filters.teamId || '';
  form.seriesId = filters.seriesId || '';
  form.participantIds = [];
  form.agendas = [{ title: '', content: '' }];
  showNew.value = true;
}

async function createMeeting() {
  newError.value = '';
  if (!form.title.trim()) {
    newError.value = '请填写会议主题';
    return;
  }
  if (!form.startedAt) {
    newError.value = '请填写会议时间';
    return;
  }
  busy.value = true;
  try {
    const res = await api('/meetings', {
      method: 'POST',
      body: {
        title: form.title.trim(),
        startedAt: new Date(form.startedAt).toISOString(),
        teamId: form.teamId || null,
        seriesId: form.seriesId || null,
        participantIds: form.participantIds,
        agendas: form.agendas.filter((a) => a.title.trim()).map((a) => ({ title: a.title.trim(), content: a.content.trim() })),
      },
    });
    showNew.value = false;
    toast('会议已创建，可继续上传纪要或录音');
    router.push(`/meetings/${res.meeting.id}`);
  } catch (e) {
    newError.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

function resetFilters() {
  filters.q = '';
  filters.seriesId = '';
  filters.teamId = '';
  filters.from = '';
  filters.to = '';
  void loadMeetings();
}

watch(
  () => route.query.new,
  (v) => {
    if (v === '1') {
      openNew();
      router.replace({ path: '/meetings' });
    }
  },
  { immediate: true },
);

onMounted(() => {
  void loadRefs();
  void loadMeetings();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>会议管理</h1>
        <div class="sub">按系列、团队或日期查找会议；进入会议后可上传纪要、录音并核对督办事项。</div>
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" @click="openNew">新建会议</button>
      </div>
    </div>

    <div class="card mb-2">
      <div class="card-body" style="padding: 12px 14px">
        <form class="inline-form" @submit.prevent="loadMeetings">
          <div style="flex: 2; min-width: 180px">
            <label class="field-label">主题关键词</label>
            <input v-model="filters.q" class="input input-sm" placeholder="搜索会议主题" />
          </div>
          <div style="flex: 1; min-width: 130px">
            <label class="field-label">会议系列</label>
            <select v-model="filters.seriesId" class="input input-sm">
              <option value="">全部系列</option>
              <option v-for="s in series" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
          </div>
          <div style="flex: 1; min-width: 130px">
            <label class="field-label">所属团队</label>
            <select v-model="filters.teamId" class="input input-sm">
              <option value="">全部团队</option>
              <option v-for="t in teams" :key="t.id" :value="t.id">{{ t.name }}</option>
            </select>
          </div>
          <div>
            <label class="field-label">日期从</label>
            <input v-model="filters.from" class="input input-sm" type="date" />
          </div>
          <div>
            <label class="field-label">到</label>
            <input v-model="filters.to" class="input input-sm" type="date" />
          </div>
          <button class="btn btn-sm btn-primary" type="submit">检索</button>
          <button class="btn btn-sm btn-ghost" type="button" @click="resetFilters">重置</button>
        </form>
      </div>
    </div>

    <div v-if="loading" class="loading">正在加载会议…</div>
    <div v-else-if="meetings.length === 0" class="card">
      <div class="empty">
        <strong>{{ filters.q || filters.seriesId || filters.teamId || filters.from || filters.to ? '没有符合条件的会议' : '还没有会议' }}</strong>
        <span v-if="!(filters.q || filters.seriesId || filters.teamId || filters.from || filters.to)">新建会议后，上传文字纪要或录音，Perfi 会帮你提取候选事项并逐步督办。</span>
        <div class="mt-2">
          <button class="btn btn-primary btn-sm" @click="openNew">新建会议</button>
        </div>
      </div>
    </div>
    <div v-else class="card">
      <div class="card-body tight">
        <div v-for="m in meetings" :key="m.id" class="item-row" @click="router.push(`/meetings/${m.id}`)">
          <div class="grow" style="min-width: 0">
            <div class="row wrap" style="gap: 6px">
              <span class="item-title">{{ m.title }}</span>
              <span class="pill" :class="m.role === 'organizer' ? 'pill-blue' : 'pill-gray'">{{ m.role === 'organizer' ? '组织者' : '参会人' }}</span>
              <span v-if="m.seriesName" class="tag">系列 · {{ m.seriesName }}</span>
              <span v-if="m.teamName" class="tag">{{ m.teamName }}</span>
            </div>
            <div class="item-meta">
              <span>{{ fmtDateTime(m.startedAt, tz) }}</span>
              <span>组织者：{{ m.organizerName }}</span>
              <span>参会 {{ m.participantCount }} 人</span>
              <span>资料 {{ m.materialCount }} 份</span>
              <span>已发布事项 {{ m.publishedCount }}</span>
              <span v-if="m.draftCount > 0" class="pill pill-amber">待核对草稿 {{ m.draftCount }}</span>
              <span v-if="m.refCount > 0" class="pill pill-purple">跨会引用 {{ m.refCount }}</span>
              <span v-for="(st, i) in m.audioStatus" :key="i" class="pill" :class="materialStatus(st).cls">录音 · {{ materialStatus(st).label }}</span>
            </div>
          </div>
          <button
            v-if="m.role === 'organizer'"
            class="btn btn-sm btn-danger"
            :disabled="deletingId === m.id"
            title="删除会议及其资料、转写与草稿候选"
            @click.stop="removeMeeting(m)"
          >{{ deletingId === m.id ? '删除中…' : '删除' }}</button>
          <span class="muted" style="font-size: 18px">›</span>
        </div>
      </div>
    </div>

    <div v-if="showNew" class="modal-backdrop" @click.self="showNew = false">
      <div class="modal modal-lg">
        <div class="modal-head">
          <h2>新建会议</h2>
          <button class="btn btn-sm btn-ghost" @click="showNew = false">关闭</button>
        </div>
        <div class="modal-body">
          <form @submit.prevent="createMeeting">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">会议主题</label>
                <input v-model="form.title" class="input" maxlength="160" placeholder="例如：产品周会（12 月第 4 周）" />
              </div>
              <div class="field">
                <label class="field-label">会议时间</label>
                <input v-model="form.startedAt" class="input" type="datetime-local" />
                <div class="hint">用于解析“周五前”“下周三”等相对日期</div>
              </div>
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label">所属团队（可选）</label>
                <select v-model="form.teamId" class="input">
                  <option value="">不指定</option>
                  <option v-for="t in teams" :key="t.id" :value="t.id">{{ t.name }}</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label">会议系列（可选）</label>
                <select v-model="form.seriesId" class="input">
                  <option value="">不指定</option>
                  <option v-for="s in series" :key="s.id" :value="s.id">{{ s.name }}</option>
                </select>
                <div class="hint">同一系列会议在跨会回顾时会优先列出未结事项</div>
              </div>
            </div>
            <div class="field">
              <label class="field-label">参会人</label>
              <div class="row wrap" style="gap: 6px 14px">
                <label v-for="u in users" :key="u.id" class="check-row">
                  <input v-model="form.participantIds" type="checkbox" :value="u.id" />
                  <span>{{ u.displayName }} <span class="tiny muted">@{{ u.username }}</span></span>
                </label>
              </div>
              <div class="hint">组织者会自动加入参会人。只有参会人与组织者能查看完整纪要与录音。</div>
            </div>
            <div class="field">
              <label class="field-label">会议议题（可选）</label>
              <div v-for="(a, idx) in form.agendas" :key="idx" class="row" style="margin-bottom: 8px; align-items: flex-start">
                <input v-model="a.title" class="input" style="flex: 1" placeholder="议题标题" />
                <input v-model="a.content" class="input" style="flex: 2" placeholder="议题说明（可选）" />
                <button class="btn btn-sm btn-ghost" type="button" :disabled="form.agendas.length <= 1" @click="form.agendas.splice(idx, 1)">移除</button>
              </div>
              <button class="btn btn-sm" type="button" @click="form.agendas.push({ title: '', content: '' })">添加议题</button>
            </div>
            <div v-if="newError" class="banner banner-danger mb-2">{{ newError }}</div>
          </form>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="showNew = false">取消</button>
          <button class="btn btn-primary" :disabled="busy" @click="createMeeting">{{ busy ? '创建中…' : '创建会议' }}</button>
        </div>
      </div>
    </div>

  </div>
</template>
