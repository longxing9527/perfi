<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { api, errorMessage } from '../api.ts';
import { refreshMe, toast } from '../store.ts';
import { CHANNEL_LABEL, OUTBOX_STATUS, fmtDateTime } from '../utils.ts';

type TabKey = 'members' | 'text' | 'speech' | 'notify' | 'outbox';

const activeTab = ref<TabKey>('members');
const settings = ref<any>(null);
const summary = ref<any>(null);
const users = ref<any[]>([]);
const teams = ref<any[]>([]);
const loading = ref(true);
const busy = ref('');
const testResult = ref<{ target: string; ok: boolean; message: string } | null>(null);
const tz = computed(() => settings.value?.org?.timezone ?? 'Asia/Shanghai');
const placeholderHintText = '{{title}}、{{meetingTime}}、{{location}}、{{host}}、{{attendees}}、{{recorder}}、{{overview}}、{{topics}}、{{decisionsTable}}、{{otherNotes}}';

const timezones = ['Asia/Shanghai', 'Asia/Hong_Kong', 'Asia/Taipei', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Bangkok', 'UTC', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Los_Angeles'];

// ---------- forms ----------
const orgForm = reactive({ name: '', timezone: 'Asia/Shanghai' });
const textForm = reactive({ mode: 'mock', baseUrl: '', model: '', apiKey: '', clearApiKey: false });
const trForm = reactive({
  provider: 'local',
  local: {
    engine: 'placeholder',
    whisperBin: '',
    whisperModelPath: '',
    diarizationEngine: 'sherpa',
    sherpaSegmentationModel: '',
    sherpaEmbeddingModel: '',
    sherpaNumSpeakers: '-1',
  },
  api: { baseUrl: '', model: '', apiKey: '', clearApiKey: false },
});
const emailForm = reactive({ enabled: false, host: '', port: 587, secure: false, username: '', password: '', from: '', timeoutMs: 10000, clearPassword: false });
const webhookForm = reactive({ enabled: false, url: '', timeoutMs: 5000, secret: '', clearSecret: false });
const remForm = reactive({
  publishNotifyOwner: true,
  dueBeforeDays: 1,
  dueToday: true,
  overdueAsk: { enabled: true, afterDays: 1, repeatEveryDays: 0, target: 'owner' },
  overdueEscalate: { enabled: true, afterDays: 3, repeatEveryDays: 0, target: 'organizer' },
  helpNotifyOrganizer: true,
});
const minutesForm = reactive({ autoGenerate: true, systemPrompt: '', aiReviewEnabled: true });
const defaultSystemPrompt = ref('');
const voiceForm = reactive({
  matchThreshold: 0.82,
  uncertainThreshold: 0.6,
  consistencyThreshold: 0.75,
  micSampleMinMs: 6000,
  micSampleMaxMs: 20000,
  uploadSampleMinMs: 3000,
  uploadSampleMaxMs: 180000,
});

function syncForms() {
  const s = settings.value;
  if (!s) return;
  orgForm.name = s.org?.name ?? '';
  orgForm.timezone = s.org?.timezone ?? 'Asia/Shanghai';
  textForm.mode = s.textProvider?.mode ?? 'mock';
  textForm.baseUrl = s.textProvider?.baseUrl ?? '';
  textForm.model = s.textProvider?.model ?? '';
  textForm.apiKey = '';
  textForm.clearApiKey = false;
  trForm.provider = s.transcription?.provider ?? 'local';
  Object.assign(trForm.local, s.transcription?.local ?? {});
  trForm.local.diarizationEngine = s.transcription?.local?.diarizationEngine === 'placeholder' ? 'placeholder' : 'sherpa';
  trForm.api.baseUrl = s.transcription?.api?.baseUrl ?? '';
  trForm.api.model = s.transcription?.api?.model ?? '';
  trForm.api.apiKey = '';
  trForm.api.clearApiKey = false;
  Object.assign(emailForm, {
    enabled: s.email?.enabled ?? false,
    host: s.email?.host ?? '',
    port: s.email?.port ?? 587,
    secure: s.email?.secure ?? false,
    username: s.email?.username ?? '',
    password: '',
    from: s.email?.from ?? '',
    timeoutMs: s.email?.timeoutMs ?? 10000,
    clearPassword: false,
  });
  Object.assign(webhookForm, {
    enabled: s.webhook?.enabled ?? false,
    url: s.webhook?.url ?? '',
    timeoutMs: s.webhook?.timeoutMs ?? 5000,
    secret: '',
    clearSecret: false,
  });
  if (s.reminders) {
    Object.assign(remForm, s.reminders);
    Object.assign(remForm.overdueAsk, s.reminders.overdueAsk ?? {});
    Object.assign(remForm.overdueEscalate, s.reminders.overdueEscalate ?? {});
  }
  if (s.voice) Object.assign(voiceForm, s.voice);
  if (s.minutes) {
    minutesForm.autoGenerate = Boolean(s.minutes.autoGenerate);
    minutesForm.systemPrompt = s.minutes.systemPrompt ?? '';
    minutesForm.aiReviewEnabled = s.minutes.aiReviewEnabled !== false;
    defaultSystemPrompt.value = s.minutes.defaultSystemPrompt ?? '';
  }
}

async function loadAll() {
  loading.value = true;
  try {
    const [s, u, t, sum] = await Promise.all([api('/admin/settings'), api('/admin/users'), api('/teams'), api('/admin/summary')]);
    settings.value = s.settings;
    users.value = u.users ?? [];
    teams.value = t.teams ?? [];
    summary.value = sum;
    syncForms();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    loading.value = false;
  }
}

async function loadSummary() {
  try {
    summary.value = await api('/admin/summary');
  } catch {
    // ignore
  }
}

async function reloadDirectory() {
  try {
    const [u, t] = await Promise.all([api('/admin/users'), api('/teams')]);
    users.value = u.users ?? [];
    teams.value = t.teams ?? [];
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function saveSection(section: string, body: Record<string, unknown>, okMsg: string) {
  if (busy.value) return;
  busy.value = 'save:' + section;
  try {
    const res = await api(`/admin/settings/${section}`, { method: 'PUT', body });
    settings.value = res.settings;
    syncForms();
    toast(okMsg);
    void loadSummary();
    if (section === 'org') void refreshMe().catch(() => undefined);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function testTarget(target: string, override: Record<string, unknown>) {
  if (busy.value) return;
  busy.value = 'test:' + target;
  testResult.value = null;
  try {
    const res = await api('/admin/settings/test', { method: 'POST', body: { target, override } });
    testResult.value = { target, ok: Boolean(res.ok), message: String(res.message ?? '') };
  } catch (e) {
    testResult.value = { target, ok: false, message: errorMessage(e) };
  } finally {
    busy.value = '';
  }
}

// ---------- members ----------
const newUser = reactive({ username: '', displayName: '', email: '', password: '', isAdmin: false, teamIds: [] as string[] });
const editUser = reactive({ id: '', username: '', displayName: '', email: '', isAdmin: false, active: true, password: '', teamIds: [] as string[] });
const userModalOpen = ref(false);
const newTeam = reactive({ name: '', description: '' });
const teamModalOpen = ref(false);
const teamForm = reactive({ id: '', name: '', description: '', memberIds: [] as string[] });

async function createUser() {
  if (!newUser.username.trim() || !newUser.password) {
    toast('请填写账号与初始密码（至少 8 位）', 'error');
    return;
  }
  if (busy.value) return;
  busy.value = 'createUser';
  try {
    await api('/admin/users', {
      method: 'POST',
      body: {
        username: newUser.username.trim(),
        displayName: newUser.displayName.trim() || newUser.username.trim(),
        email: newUser.email.trim(),
        password: newUser.password,
        isAdmin: newUser.isAdmin,
        active: true,
        teamIds: newUser.teamIds,
      },
    });
    toast('成员已创建');
    Object.assign(newUser, { username: '', displayName: '', email: '', password: '', isAdmin: false, teamIds: [] });
    await reloadDirectory();
    await loadSummary();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

function openEditUser(u: any) {
  Object.assign(editUser, {
    id: u.id,
    username: u.username,
    displayName: u.displayName ?? '',
    email: u.email ?? '',
    isAdmin: Boolean(u.isAdmin),
    active: Boolean(u.active),
    password: '',
    teamIds: [...(u.teamIds ?? [])],
  });
  userModalOpen.value = true;
}

async function saveUser() {
  if (busy.value) return;
  if (!editUser.displayName.trim()) {
    toast('显示姓名不能为空', 'error');
    return;
  }
  busy.value = 'saveUser';
  try {
    const body: Record<string, unknown> = {
      displayName: editUser.displayName.trim(),
      email: editUser.email.trim(),
      isAdmin: editUser.isAdmin,
      active: editUser.active,
      teamIds: editUser.teamIds,
    };
    if (editUser.password.trim()) body.password = editUser.password;
    await api(`/admin/users/${editUser.id}`, { method: 'PATCH', body });
    toast('成员信息已保存');
    userModalOpen.value = false;
    await reloadDirectory();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

function teamName(id: string): string {
  return teams.value.find((t) => t.id === id)?.name ?? id;
}

async function createTeam() {
  if (!newTeam.name.trim()) {
    toast('请填写团队名称', 'error');
    return;
  }
  if (busy.value) return;
  busy.value = 'createTeam';
  try {
    await api('/admin/teams', { method: 'POST', body: { name: newTeam.name.trim(), description: newTeam.description.trim() } });
    toast('团队已创建');
    newTeam.name = '';
    newTeam.description = '';
    await reloadDirectory();
    await loadSummary();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

function openEditTeam(t: any) {
  Object.assign(teamForm, {
    id: t.id,
    name: t.name ?? '',
    description: t.description ?? '',
    memberIds: [...(t.memberIds ?? [])],
  });
  teamModalOpen.value = true;
}

async function saveTeam() {
  if (!teamForm.name.trim()) {
    toast('请填写团队名称', 'error');
    return;
  }
  if (busy.value) return;
  busy.value = 'saveTeam';
  try {
    await api(`/admin/teams/${teamForm.id}`, { method: 'PATCH', body: { name: teamForm.name.trim(), description: teamForm.description.trim(), memberIds: teamForm.memberIds } });
    toast('团队已更新');
    teamModalOpen.value = false;
    await reloadDirectory();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function deleteTeam(t: any) {
  if (!window.confirm(`确认删除团队「${t.name}」？关联会议的所属团队将被清空。`)) return;
  if (busy.value) return;
  busy.value = 'deleteTeam';
  try {
    await api(`/admin/teams/${t.id}`, { method: 'DELETE' });
    toast('团队已删除');
    await reloadDirectory();
    await loadSummary();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

// ---------- settings saves / tests ----------
function saveOrg() {
  void saveSection('org', { name: orgForm.name.trim(), timezone: orgForm.timezone.trim() }, '组织信息已保存');
}

function saveText() {
  void saveSection(
    'text-provider',
    {
      mode: textForm.mode,
      baseUrl: textForm.baseUrl.trim(),
      model: textForm.model.trim(),
      ...(textForm.apiKey.trim() ? { apiKey: textForm.apiKey.trim() } : {}),
      ...(textForm.clearApiKey ? { clearApiKey: true } : {}),
    },
    '文本模型设置已保存',
  );
}

function testText() {
  void testTarget('text', {
    mode: textForm.mode,
    baseUrl: textForm.baseUrl.trim() || undefined,
    model: textForm.model.trim() || undefined,
    apiKey: textForm.apiKey.trim() || undefined,
  });
}

function saveTranscription() {
  void saveSection(
    'transcription',
    {
      provider: trForm.provider,
      local: { ...trForm.local },
      api: {
        baseUrl: trForm.api.baseUrl.trim(),
        model: trForm.api.model.trim(),
        ...(trForm.api.apiKey.trim() ? { apiKey: trForm.api.apiKey.trim() } : {}),
        ...(trForm.api.clearApiKey ? { clearApiKey: true } : {}),
      },
    },
    '转写设置已保存（仅影响之后新创建的转写任务，已有任务保持创建时的提供方）',
  );
}

function testTranscription() {
  void testTarget('transcription', {
    provider: trForm.provider,
    local: {
      engine: trForm.local.engine,
      whisperBin: trForm.local.whisperBin.trim() || undefined,
      whisperModelPath: trForm.local.whisperModelPath.trim() || undefined,
      diarizationEngine: trForm.local.diarizationEngine,
      sherpaSegmentationModel: trForm.local.sherpaSegmentationModel.trim() || undefined,
      sherpaEmbeddingModel: trForm.local.sherpaEmbeddingModel.trim() || undefined,
      sherpaNumSpeakers: trForm.local.sherpaNumSpeakers.trim() || undefined,
    },
    api: {
      baseUrl: trForm.api.baseUrl.trim() || undefined,
      model: trForm.api.model.trim() || undefined,
      apiKey: trForm.api.apiKey.trim() || undefined,
    },
  });
}

function saveVoice() {
  void saveSection('voice', { ...voiceForm }, '语音与声纹阈值已保存');
}

function saveEmail() {
  void saveSection(
    'email',
    {
      enabled: emailForm.enabled,
      host: emailForm.host.trim(),
      port: Number(emailForm.port),
      secure: emailForm.secure,
      username: emailForm.username.trim(),
      from: emailForm.from.trim(),
      timeoutMs: Number(emailForm.timeoutMs),
      ...(emailForm.password ? { password: emailForm.password } : {}),
      ...(emailForm.clearPassword ? { clearPassword: true } : {}),
    },
    '邮件渠道设置已保存',
  );
}

function testEmail() {
  void testTarget('email', {
    host: emailForm.host.trim() || undefined,
    port: Number(emailForm.port),
    secure: emailForm.secure,
    username: emailForm.username.trim() || undefined,
    password: emailForm.password || undefined,
    timeoutMs: Number(emailForm.timeoutMs),
  });
}

function saveWebhook() {
  void saveSection(
    'webhook',
    {
      enabled: webhookForm.enabled,
      url: webhookForm.url.trim(),
      timeoutMs: Number(webhookForm.timeoutMs),
      ...(webhookForm.secret ? { secret: webhookForm.secret } : {}),
      ...(webhookForm.clearSecret ? { clearSecret: true } : {}),
    },
    'Webhook 设置已保存',
  );
}

function testWebhook() {
  void testTarget('webhook', {
    url: webhookForm.url.trim() || undefined,
    timeoutMs: Number(webhookForm.timeoutMs),
    secret: webhookForm.secret || undefined,
  });
}

function saveReminders() {
  void saveSection(
    'reminders',
    {
      publishNotifyOwner: remForm.publishNotifyOwner,
      dueBeforeDays: Number(remForm.dueBeforeDays),
      dueToday: remForm.dueToday,
      overdueAsk: { ...remForm.overdueAsk, afterDays: Number(remForm.overdueAsk.afterDays), repeatEveryDays: Number(remForm.overdueAsk.repeatEveryDays) },
      overdueEscalate: { ...remForm.overdueEscalate, afterDays: Number(remForm.overdueEscalate.afterDays), repeatEveryDays: Number(remForm.overdueEscalate.repeatEveryDays) },
      helpNotifyOrganizer: remForm.helpNotifyOrganizer,
    },
    '提醒规则已保存',
  );
}

// ---------- outbox ----------
const outbox = ref<any[]>([]);
const outboxFilter = ref('failed');
const outboxLoading = ref(false);

async function loadOutbox() {
  outboxLoading.value = true;
  try {
    const res = await api('/admin/outbox' + (outboxFilter.value ? `?status=${outboxFilter.value}` : ''));
    outbox.value = res.outbox ?? [];
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    outboxLoading.value = false;
  }
}

function changeFilter(v: string) {
  outboxFilter.value = v;
  void loadOutbox();
}

function switchTab(t: TabKey) {
  activeTab.value = t;
  testResult.value = null;
  if (t === 'outbox') {
    void loadOutbox();
    void loadSummary();
  }
}

async function retryOutbox(id: string) {
  if (busy.value) return;
  busy.value = 'retry:' + id;
  try {
    await api(`/admin/outbox/${id}/retry`, { method: 'POST', body: {} });
    toast('已重新加入发送队列');
    await loadOutbox();
    await loadSummary();
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

onMounted(() => {
  void loadAll();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>组织与系统设置</h1>
        <div class="sub">成员与团队、文本模型、录音转写、声纹阈值、邮件/Webhook 与提醒规则；密钥类配置仅保存在服务端加密存储中，不会回显。</div>
      </div>
    </div>

    <div v-if="loading" class="loading">正在加载设置…</div>
    <div v-else-if="!settings" class="card">
      <div class="empty">
        <strong>无法加载设置</strong>
        <button class="btn btn-sm mt-2" @click="loadAll">重试</button>
      </div>
    </div>

    <template v-else>
      <div v-if="summary" class="stats">
        <div class="stat"><div class="num">{{ summary.counts?.users ?? 0 }}</div><div class="lbl">成员</div></div>
        <div class="stat"><div class="num">{{ summary.counts?.meetings ?? 0 }}</div><div class="lbl">会议</div></div>
        <div class="stat primary"><div class="num">{{ summary.counts?.items ?? 0 }}</div><div class="lbl">督办事项</div></div>
        <div class="stat" :class="summary.counts?.failedOutbox > 0 ? 'danger' : ''">
          <div class="num">{{ summary.counts?.failedOutbox ?? 0 }}</div>
          <div class="lbl">发送失败待处理（待发送 {{ summary.counts?.pendingOutbox ?? 0 }} · 待执行任务 {{ summary.counts?.pendingJobs ?? 0 }}）</div>
        </div>
      </div>

      <div class="tabs">
        <button class="tab" :class="{ active: activeTab === 'members' }" @click="switchTab('members')">成员与团队 <span class="count">{{ users.length }}</span></button>
        <button class="tab" :class="{ active: activeTab === 'text' }" @click="switchTab('text')">文本模型</button>
        <button class="tab" :class="{ active: activeTab === 'speech' }" @click="switchTab('speech')">转写与声纹</button>
        <button class="tab" :class="{ active: activeTab === 'notify' }" @click="switchTab('notify')">通知与提醒</button>
        <button class="tab" :class="{ active: activeTab === 'outbox' }" @click="switchTab('outbox')">
          发送记录 <span v-if="summary?.counts?.failedOutbox > 0" class="count">{{ summary.counts.failedOutbox }}</span>
        </button>
      </div>

      <!-- ================= MEMBERS ================= -->
      <template v-if="activeTab === 'members'">
        <div class="card">
          <div class="card-head"><h2>成员列表</h2><span class="small muted">至少保留一名启用中的管理员</span></div>
          <div class="card-body">
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr><th>姓名</th><th>账号</th><th>邮箱</th><th>角色 / 状态</th><th>团队</th><th></th></tr>
                </thead>
                <tbody>
                  <tr v-for="u in users" :key="u.id">
                    <td class="strong">{{ u.displayName }}</td>
                    <td class="mono">{{ u.username }}</td>
                    <td class="small">{{ u.email || '-' }}</td>
                    <td>
                      <span class="pill" :class="u.isAdmin ? 'pill-purple' : 'pill-gray'">{{ u.isAdmin ? '管理员' : '成员' }}</span>
                      <span class="pill" :class="u.active ? 'pill-green' : 'pill-red'" style="margin-left: 4px">{{ u.active ? '启用' : '已停用' }}</span>
                    </td>
                    <td class="small">
                      <span v-if="(u.teamIds ?? []).length === 0" class="muted">-</span>
                      <span v-for="tid in u.teamIds" :key="tid" class="tag" style="margin: 1px 3px 1px 0">{{ teamName(tid) }}</span>
                    </td>
                    <td class="right"><button class="btn btn-sm" @click="openEditUser(u)">编辑</button></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>添加成员</h2></div>
          <div class="card-body">
            <div class="form-grid-3">
              <div class="field">
                <label class="field-label">账号</label>
                <input v-model="newUser.username" class="input" placeholder="2-32 位字母、数字、._-" />
              </div>
              <div class="field">
                <label class="field-label">显示姓名</label>
                <input v-model="newUser.displayName" class="input" placeholder="例如：李雷" />
              </div>
              <div class="field">
                <label class="field-label">邮箱（邮件通知用，可选）</label>
                <input v-model="newUser.email" class="input" type="email" placeholder="name@example.com" />
              </div>
              <div class="field">
                <label class="field-label">初始密码（至少 8 位）</label>
                <input v-model="newUser.password" class="input" type="password" autocomplete="new-password" />
              </div>
              <div class="field">
                <label class="field-label">角色</label>
                <label class="check-row"><input v-model="newUser.isAdmin" type="checkbox" /><span>管理员（可进入本设置页）</span></label>
              </div>
              <div class="field">
                <label class="field-label">所属团队</label>
                <div class="row wrap" style="gap: 4px 12px">
                  <label v-for="t in teams" :key="t.id" class="check-row"><input v-model="newUser.teamIds" type="checkbox" :value="t.id" /><span class="small">{{ t.name }}</span></label>
                  <span v-if="teams.length === 0" class="tiny muted">暂无团队</span>
                </div>
              </div>
            </div>
            <button class="btn btn-primary" :disabled="busy === 'createUser'" @click="createUser">添加成员</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>团队</h2></div>
          <div class="card-body">
            <div v-if="teams.length === 0" class="empty" style="padding: 14px"><strong>还没有团队</strong>团队可用于会议归属与列表筛选。</div>
            <div v-for="t in teams" :key="t.id" class="sub-card">
              <div class="row between wrap">
                <div class="grow">
                  <div class="strong">{{ t.name }}</div>
                  <div v-if="t.description" class="small muted">{{ t.description }}</div>
                  <div class="tiny muted mt-1">成员：{{ (t.memberIds ?? []).map((id: string) => users.find((u) => u.id === id)?.displayName ?? id).join('、') || '暂无' }}</div>
                </div>
                <div class="btn-group">
                  <button class="btn btn-sm" @click="openEditTeam(t)">编辑团队</button>
                  <button class="btn btn-sm btn-danger" :disabled="busy === 'deleteTeam'" @click="deleteTeam(t)">删除</button>
                </div>
              </div>
            </div>
            <div class="divider"></div>
            <div class="inline-form">
              <div style="flex: 1; min-width: 180px">
                <label class="field-label">新团队名称</label>
                <input v-model="newTeam.name" class="input input-sm" maxlength="60" placeholder="例如：产品部" />
              </div>
              <div style="flex: 2; min-width: 200px">
                <label class="field-label">说明（可选）</label>
                <input v-model="newTeam.description" class="input input-sm" placeholder="团队说明" />
              </div>
              <button class="btn btn-sm btn-primary" :disabled="busy === 'createTeam'" @click="createTeam">创建团队</button>
            </div>
          </div>
        </div>
      </template>

      <!-- ================= TEXT PROVIDER ================= -->
      <template v-if="activeTab === 'text'">
        <div class="card">
          <div class="card-head"><h2>文本模型（事项提取、AI 验收、摘要建议）</h2></div>
          <div class="card-body">
            <div class="banner banner-info mb-2">
              默认使用内置规则引擎 Mock：完全离线、结果确定、无需密钥，可跑通完整流程。切换为 OpenAI 兼容接口后，需要填写 Base URL、模型名与 API Key；调用失败会按策略重试，验收重试耗尽后自动转人工复核，不会自动切换模型或伪造结果。
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label">运行模式</label>
                <select v-model="textForm.mode" class="input">
                  <option value="mock">内置 Mock 规则引擎（离线确定性）</option>
                  <option value="openai">OpenAI 兼容接口（真实模型）</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label">API Key {{ settings.textProvider?.apiKeyConfigured ? '（已配置）' : '（未配置）' }}</label>
                <input v-model="textForm.apiKey" class="input" type="password" autocomplete="new-password" :placeholder="settings.textProvider?.apiKeyConfigured ? '已加密保存，留空表示不修改' : '填入新的 API Key'" />
                <label v-if="settings.textProvider?.apiKeyConfigured" class="check-row mt-1"><input v-model="textForm.clearApiKey" type="checkbox" /><span class="small">清除已保存的 API Key</span></label>
              </div>
              <div class="field">
                <label class="field-label">Base URL</label>
                <input v-model="textForm.baseUrl" class="input" placeholder="例如：https://api.openai.com/v1" />
                <div class="hint">服务会调用 {Base URL}/chat/completions；若已包含 /chat/completions 则直接使用。</div>
              </div>
              <div class="field">
                <label class="field-label">模型名称</label>
                <input v-model="textForm.model" class="input" placeholder="例如：gpt-4o-mini / deepseek-chat" />
              </div>
            </div>
            <div class="row wrap">
              <button class="btn btn-primary" :disabled="busy === 'save:text-provider'" @click="saveText">保存文本模型设置</button>
              <button class="btn" :disabled="busy === 'test:text'" @click="testText">{{ busy === 'test:text' ? '测试中…' : '测试连接（使用当前表单值）' }}</button>
            </div>
            <div v-if="testResult && testResult.target === 'text'" class="banner mt-2" :class="testResult.ok ? 'banner-ok' : 'banner-danger'">
              {{ testResult.ok ? '连接成功：' : '连接失败：' }}{{ testResult.message }}
            </div>
          </div>
        </div>
      </template>

      <!-- ================= SPEECH / VOICE ================= -->
      <template v-if="activeTab === 'speech'">
        <div class="card">
          <div class="card-head"><h2>录音转写</h2><span class="small muted">转写提供方在任务创建时固定，重试不会切换提供方</span></div>
          <div class="card-body">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">转写提供方（用于新上传的录音）</label>
                <select v-model="trForm.provider" class="input">
                  <option value="local">本地转写（离线，可断网完成）</option>
                  <option value="api">独立转写 API（OpenAI 兼容 /audio/transcriptions）</option>
                </select>
              </div>
              <div class="field">
                <label class="field-label">当前状态说明</label>
                <div class="small muted">
                  本地引擎：{{ settings.transcription?.local?.engine === 'whisper_cpp' ? 'whisper.cpp' : '占位 DSP 引擎' }} ·
                  说话人区分：
                  <template v-if="settings.voiceEngine?.active === 'sherpa-onnx'">sherpa-onnx（已生效）</template>
                  <template v-else-if="settings.voiceEngine?.configured === 'sherpa'">sherpa-onnx 未就绪，当前回退占位 DSP</template>
                  <template v-else>占位 DSP</template>
                </div>
              </div>
            </div>

            <div v-if="trForm.provider === 'local'" class="sub-card soft mb-2">
              <h3 class="mb-2">本地转写引擎</h3>
              <div class="form-grid">
                <div class="field">
                  <label class="field-label">语音识别引擎</label>
                  <select v-model="trForm.local.engine" class="input">
                    <option value="placeholder">占位 DSP 引擎（无需模型，可离线，仅分段/区分说话人并输出占位文字）</option>
                    <option value="whisper_cpp">whisper.cpp（本地可执行文件 + 模型，需自行安装）</option>
                  </select>
                </div>
                <div class="field">
                  <label class="field-label">说话人区分引擎</label>
                  <select v-model="trForm.local.diarizationEngine" class="input">
                    <option value="sherpa">sherpa-onnx（默认，神经网络说话人分离 + 声纹匹配）</option>
                    <option value="placeholder">占位 DSP 聚类（无需模型，仅用于测试/低配环境）</option>
                  </select>
                </div>
              </div>
              <template v-if="trForm.local.engine === 'whisper_cpp'">
                <div class="form-grid">
                  <div class="field">
                    <label class="field-label">whisper.cpp 可执行文件路径</label>
                    <input v-model="trForm.local.whisperBin" class="input" placeholder="例如：/opt/whisper.cpp/build/bin/whisper-cli" />
                  </div>
                  <div class="field">
                    <label class="field-label">whisper.cpp 模型文件路径（GGML）</label>
                    <input v-model="trForm.local.whisperModelPath" class="input" placeholder="例如：/opt/whisper.cpp/models/ggml-small.bin" />
                  </div>
                </div>
                <div class="hint mb-2">模型文件需自行准备，系统不会自动下载权重；支持 WAV/MP3/M4A/AAC/OGG/OPUS/FLAC/WMA/AMR/WebM 等常见音频，非 WAV 统一经 ffmpeg 转换为 16k 单声道 WAV。</div>
              </template>
              <div v-if="trForm.local.diarizationEngine === 'sherpa' && settings.voiceEngine?.fallbackReason" class="banner banner-warn mb-2">
                当前已回退占位 DSP 引擎：{{ settings.voiceEngine?.fallbackReason }}
              </div>
              <template v-if="trForm.local.diarizationEngine === 'sherpa'">
                <div class="hint mb-2">
                  内置 sherpa-onnx 运行时（随应用安装，无需单独安装 CLI）。默认模型目录为
                  <span class="mono">~/perfi-models/sherpa-models/</span>，下载命令见应用目录 <span class="mono">models/README.txt</span>；
                  模型文件缺失时会自动回退到占位 DSP 引擎并在此提示。更换声纹模型后，已登记的声纹需要重新登记。
                </div>
                <div class="form-grid">
                  <div class="field">
                    <label class="field-label">说话人分割模型（pyannote segmentation）</label>
                    <input v-model="trForm.local.sherpaSegmentationModel" class="input" placeholder="~/perfi-models/sherpa-models/sherpa-onnx-pyannote-segmentation-3-0/model.onnx" />
                  </div>
                  <div class="field">
                    <label class="field-label">声纹嵌入模型（3D-Speaker ONNX）</label>
                    <input v-model="trForm.local.sherpaEmbeddingModel" class="input" placeholder="~/perfi-models/sherpa-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx" />
                  </div>
                  <div class="field">
                    <label class="field-label">说话人数量（-1 自动；已知人数时填写更准）</label>
                    <input v-model="trForm.local.sherpaNumSpeakers" class="input" placeholder="-1" />
                  </div>
                </div>
              </template>
            </div>

            <div v-else class="sub-card soft mb-2">
              <h3 class="mb-2">独立转写 API 配置</h3>
              <div class="form-grid">
                <div class="field">
                  <label class="field-label">Base URL</label>
                  <input v-model="trForm.api.baseUrl" class="input" placeholder="例如：https://api.openai.com/v1" />
                  <div class="hint">调用 {Base URL}/audio/transcriptions（multipart）。</div>
                </div>
                <div class="field">
                  <label class="field-label">模型名称</label>
                  <input v-model="trForm.api.model" class="input" placeholder="例如：whisper-1" />
                </div>
                <div class="field">
                  <label class="field-label">API Key {{ settings.transcription?.api?.apiKeyConfigured ? '（已配置）' : '（未配置）' }}</label>
                  <input v-model="trForm.api.apiKey" class="input" type="password" autocomplete="new-password" :placeholder="settings.transcription?.api?.apiKeyConfigured ? '已加密保存，留空表示不修改' : '填入转写 API Key'" />
                  <label v-if="settings.transcription?.api?.apiKeyConfigured" class="check-row mt-1"><input v-model="trForm.api.clearApiKey" type="checkbox" /><span class="small">清除已保存的转写 API Key</span></label>
                </div>
              </div>
              <div class="hint">优先请求带时间戳的分段结果；若接口不返回时间戳，会先按说话人分段裁剪音频再逐段转写。API 与本地转写失败时不会自动互相切换。</div>
            </div>

            <div class="row wrap">
              <button class="btn btn-primary" :disabled="busy === 'save:transcription'" @click="saveTranscription">保存转写设置</button>
              <button class="btn" :disabled="busy === 'test:transcription'" @click="testTranscription">{{ busy === 'test:transcription' ? '测试中…' : '测试转写配置' }}</button>
            </div>
            <div v-if="testResult && testResult.target === 'transcription'" class="banner mt-2" :class="testResult.ok ? 'banner-ok' : 'banner-danger'">
              {{ testResult.ok ? '可用：' : '不可用：' }}{{ testResult.message }}
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>声纹与语音匹配阈值</h2></div>
          <div class="card-body">
            <div class="form-grid-3">
              <div class="field">
                <label class="field-label">匹配阈值（≥ 即自动标注）</label>
                <input v-model.number="voiceForm.matchThreshold" class="input" type="number" step="0.01" min="0.3" max="0.99" />
              </div>
              <div class="field">
                <label class="field-label">不确定阈值（≥ 提示“可能是”，不自动指派）</label>
                <input v-model.number="voiceForm.uncertainThreshold" class="input" type="number" step="0.01" min="0.1" max="0.95" />
              </div>
              <div class="field">
                <label class="field-label">麦克风三次样本一致性阈值</label>
                <input v-model.number="voiceForm.consistencyThreshold" class="input" type="number" step="0.01" min="0.3" max="0.99" />
              </div>
              <div class="field">
                <label class="field-label">麦克风样本最短时长（毫秒）</label>
                <input v-model.number="voiceForm.micSampleMinMs" class="input" type="number" />
              </div>
              <div class="field">
                <label class="field-label">麦克风样本最长时长（毫秒）</label>
                <input v-model.number="voiceForm.micSampleMaxMs" class="input" type="number" />
              </div>
              <div class="field">
                <label class="field-label">上传/历史样本最短时长（毫秒）</label>
                <input v-model.number="voiceForm.uploadSampleMinMs" class="input" type="number" />
              </div>
              <div class="field">
                <label class="field-label">上传/历史样本最长时长（毫秒）</label>
                <input v-model.number="voiceForm.uploadSampleMaxMs" class="input" type="number" />
              </div>
            </div>
            <div class="hint mb-2">阈值适用于之后进行的声纹登记与录音匹配；声纹特征由当前说话人区分引擎计算，如需更换引擎版本需成员重新登记。</div>
            <button class="btn btn-primary" :disabled="busy === 'save:voice'" @click="saveVoice">保存语音与声纹阈值</button>
          </div>
        </div>

        <div class="card mt-2">
          <div class="card-head">
            <h2>会议纪要生成与系统提示词</h2>
            <span class="small muted">各会议系列的模板与编写要求在「纪要模板」页配置；此处为全局开关与通用系统提示词</span>
          </div>
          <div class="card-body">
            <label class="check-row mb-2">
              <input v-model="minutesForm.autoGenerate" type="checkbox" />
              <span>音频转写完成后自动按会议所属系列的默认模板生成会议纪要（无系列时用通用模板）</span>
            </label>
            <label class="check-row mb-2">
              <input v-model="minutesForm.aiReviewEnabled" type="checkbox" />
              <span>开启在线大模型时，生成初稿后自动做一轮 AI 复核修订（离线或规则引擎时自动跳过）</span>
            </label>
            <div class="field">
              <label class="field-label">全局系统提示词（对所有纪要模板生效，可与模板内置编写提示词叠加）</label>
              <textarea v-model="minutesForm.systemPrompt" class="input" rows="7" />
              <div class="hint">留空保存即恢复默认系统提示词。模板硬性结构要求与防幻觉输出约束由系统自动拼接，不受此处修改影响。</div>
            </div>
            <div class="btn-group">
              <button class="btn btn-primary" :disabled="busy === 'save:minutes'" @click="saveSection('minutes', { ...minutesForm }, '已保存会议纪要系统提示词与开关')">保存设置</button>
              <button class="btn" type="button" :disabled="!defaultSystemPrompt" @click="minutesForm.systemPrompt = defaultSystemPrompt">恢复默认系统提示词</button>
              <router-link class="btn" to="/templates">前往配置会议系列与模板 →</router-link>
            </div>
          </div>
        </div>
      </template>

      <!-- ================= NOTIFY ================= -->
      <template v-if="activeTab === 'notify'">
        <div class="card">
          <div class="card-head"><h2>组织信息</h2></div>
          <div class="card-body">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">组织名称</label>
                <input v-model="orgForm.name" class="input" maxlength="80" />
              </div>
              <div class="field">
                <label class="field-label">组织时区</label>
                <input v-model="orgForm.timezone" class="input" list="tz-list" placeholder="Asia/Shanghai" />
                <datalist id="tz-list">
                  <option v-for="z in timezones" :key="z" :value="z" />
                </datalist>
                <div class="hint">决定到期日、逾期天数、提醒与列表日期过滤所用的“今天”。</div>
              </div>
            </div>
            <button class="btn btn-primary" :disabled="busy === 'save:org'" @click="saveOrg">保存组织信息</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>提醒规则</h2><span class="small muted">仅对执行中事项催办；待验收暂停、办结/撤销/改派停止</span></div>
          <div class="card-body">
            <div class="form-grid-3">
              <label class="check-row"><input v-model="remForm.publishNotifyOwner" type="checkbox" /><span>发布事项时通知负责人</span></label>
              <label class="check-row"><input v-model="remForm.dueToday" type="checkbox" /><span>到期当天提醒负责人</span></label>
              <label class="check-row"><input v-model="remForm.helpNotifyOrganizer" type="checkbox" /><span>负责人求助时通知组织者</span></label>
            </div>
            <div class="field mt-2" style="max-width: 260px">
              <label class="field-label">到期前提前几天提醒（0 表示关闭）</label>
              <input v-model.number="remForm.dueBeforeDays" class="input" type="number" min="0" max="30" />
            </div>
            <div class="sub-card">
              <h3 class="mb-1">逾期催办</h3>
              <div class="form-grid-3">
                <label class="check-row"><input v-model="remForm.overdueAsk.enabled" type="checkbox" /><span>启用逾期催办</span></label>
                <div class="field"><label class="field-label">逾期满几天后催办</label><input v-model.number="remForm.overdueAsk.afterDays" class="input" type="number" min="0" max="365" /></div>
                <div class="field">
                  <label class="field-label">周期重复（天，0 表示不重复）</label>
                  <input v-model.number="remForm.overdueAsk.repeatEveryDays" class="input" type="number" min="0" max="365" />
                </div>
                <div class="field">
                  <label class="field-label">催办对象</label>
                  <select v-model="remForm.overdueAsk.target" class="input">
                    <option value="owner">仅负责人</option>
                    <option value="organizer">仅组织者</option>
                    <option value="both">负责人与组织者</option>
                  </select>
                </div>
              </div>
            </div>
            <div class="sub-card">
              <h3 class="mb-1">逾期升级</h3>
              <div class="form-grid-3">
                <label class="check-row"><input v-model="remForm.overdueEscalate.enabled" type="checkbox" /><span>启用升级提醒</span></label>
                <div class="field"><label class="field-label">逾期满几天后升级</label><input v-model.number="remForm.overdueEscalate.afterDays" class="input" type="number" min="0" max="365" /></div>
                <div class="field">
                  <label class="field-label">周期重复（天，0 表示不重复）</label>
                  <input v-model.number="remForm.overdueEscalate.repeatEveryDays" class="input" type="number" min="0" max="365" />
                </div>
                <div class="field">
                  <label class="field-label">升级对象</label>
                  <select v-model="remForm.overdueEscalate.target" class="input">
                    <option value="owner">仅负责人</option>
                    <option value="organizer">仅组织者</option>
                    <option value="both">负责人与组织者</option>
                  </select>
                </div>
              </div>
            </div>
            <div class="hint mb-2">提醒由调度器定期检查，同一周期/同一逾期档位自动去重；服务停机期间错过的提醒在恢复后按事项最新状态补发仍有效的提醒（已办结、撤销、待验收或已改派的不再发送给原负责人）。</div>
            <button class="btn btn-primary" :disabled="busy === 'save:reminders'" @click="saveReminders">保存提醒规则</button>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>邮件通知（SMTP）</h2><span class="small muted">站内通知始终启用；邮件按成员邮箱发送</span></div>
          <div class="card-body">
            <label class="check-row mb-2"><input v-model="emailForm.enabled" type="checkbox" /><span>启用邮件通知</span></label>
            <div class="form-grid-3">
              <div class="field"><label class="field-label">SMTP 主机</label><input v-model="emailForm.host" class="input" placeholder="smtp.example.com" /></div>
              <div class="field"><label class="field-label">端口</label><input v-model.number="emailForm.port" class="input" type="number" min="1" max="65535" /></div>
              <div class="field"><label class="field-label">加密方式</label><label class="check-row" style="margin-top: 8px"><input v-model="emailForm.secure" type="checkbox" /><span>SSL/TLS（端口通常 465；关闭时使用 STARTTLS/明文）</span></label></div>
              <div class="field"><label class="field-label">用户名</label><input v-model="emailForm.username" class="input" autocomplete="off" /></div>
              <div class="field">
                <label class="field-label">密码 {{ settings.email?.passwordConfigured ? '（已配置）' : '（未配置）' }}</label>
                <input v-model="emailForm.password" class="input" type="password" autocomplete="new-password" :placeholder="settings.email?.passwordConfigured ? '已加密保存，留空表示不修改' : 'SMTP 密码/授权码'" />
                <label v-if="settings.email?.passwordConfigured" class="check-row mt-1"><input v-model="emailForm.clearPassword" type="checkbox" /><span class="small">清除已保存的密码</span></label>
              </div>
              <div class="field"><label class="field-label">发件人（From）</label><input v-model="emailForm.from" class="input" placeholder="Perfi <noreply@example.com>" /></div>
              <div class="field"><label class="field-label">超时（毫秒）</label><input v-model.number="emailForm.timeoutMs" class="input" type="number" min="1000" max="60000" /></div>
            </div>
            <div class="row wrap">
              <button class="btn btn-primary" :disabled="busy === 'save:email'" @click="saveEmail">保存邮件设置</button>
              <button class="btn" :disabled="busy === 'test:email'" @click="testEmail">{{ busy === 'test:email' ? '测试中…' : '测试 SMTP 连接（使用当前表单值）' }}</button>
            </div>
            <div v-if="testResult && testResult.target === 'email'" class="banner mt-2" :class="testResult.ok ? 'banner-ok' : 'banner-danger'">{{ testResult.message }}</div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Webhook 通知</h2><span class="small muted">POST JSON，含事件编号与 HMAC 签名</span></div>
          <div class="card-body">
            <label class="check-row mb-2"><input v-model="webhookForm.enabled" type="checkbox" /><span>启用 Webhook 通知</span></label>
            <div class="form-grid">
              <div class="field"><label class="field-label">Webhook 地址（http/https）</label><input v-model="webhookForm.url" class="input" placeholder="https://hooks.example.com/perfi" /></div>
              <div class="field">
                <label class="field-label">签名密钥 {{ settings.webhook?.secretConfigured ? '（已配置）' : '（未配置）' }}</label>
                <input v-model="webhookForm.secret" class="input" type="password" autocomplete="new-password" :placeholder="settings.webhook?.secretConfigured ? '已加密保存，留空表示不修改' : '用于 X-Perfi-Signature 签名'" />
                <label v-if="settings.webhook?.secretConfigured" class="check-row mt-1"><input v-model="webhookForm.clearSecret" type="checkbox" /><span class="small">清除已保存的签名密钥</span></label>
              </div>
              <div class="field"><label class="field-label">超时（毫秒）</label><input v-model.number="webhookForm.timeoutMs" class="input" type="number" min="500" max="30000" /></div>
            </div>
            <div class="hint mb-2">请求头包含 <span class="mono">X-Perfi-Event</span>、<span class="mono">X-Perfi-Event-Id</span>，配置密钥后附带 <span class="mono">X-Perfi-Signature: sha256=HMAC(原始请求体)</span>。Webhook 与邮件遵循与站内通知相同的可见范围与取消规则。</div>
            <div class="row wrap">
              <button class="btn btn-primary" :disabled="busy === 'save:webhook'" @click="saveWebhook">保存 Webhook 设置</button>
              <button class="btn" :disabled="busy === 'test:webhook'" @click="testWebhook">{{ busy === 'test:webhook' ? '测试中…' : '测试 Webhook（使用当前表单值）' }}</button>
            </div>
            <div v-if="testResult && testResult.target === 'webhook'" class="banner mt-2" :class="testResult.ok ? 'banner-ok' : 'banner-danger'">{{ testResult.message }}</div>
          </div>
        </div>
      </template>

      <!-- ================= OUTBOX ================= -->
      <template v-if="activeTab === 'outbox'">
        <div class="card">
          <div class="card-head">
            <h2>通知发送记录与失败重试</h2>
            <div class="btn-group">
              <button class="btn btn-sm" :class="outboxFilter === 'failed' ? 'btn-primary' : ''" @click="changeFilter('failed')">发送失败</button>
              <button class="btn btn-sm" :class="outboxFilter === 'pending' ? 'btn-primary' : ''" @click="changeFilter('pending')">待发送</button>
              <button class="btn btn-sm" :class="outboxFilter === 'cancelled' ? 'btn-primary' : ''" @click="changeFilter('cancelled')">已取消</button>
              <button class="btn btn-sm" :class="outboxFilter === '' ? 'btn-primary' : ''" @click="changeFilter('')">全部记录</button>
              <button class="btn btn-sm btn-ghost" @click="loadOutbox">刷新</button>
            </div>
          </div>
          <div class="card-body">
            <div class="banner banner-info mb-2">
              发送失败的通知会保留并自动重试；达到上限后标记为失败，可在此手动重试。发送前会按事项最新状态检查，已办结/撤销/待验收/已改派的通知会自动取消而不是发送给过期接收人。列表中“已取消”为过期提醒记录。
            </div>
            <div v-if="outboxLoading" class="loading">加载中…</div>
            <div v-else-if="outbox.length === 0" class="empty">
              <strong>当前筛选条件下没有记录</strong>
              发送失败、待重试与已取消的通知会保留在这里。
            </div>
            <div v-else class="table-wrap">
              <table class="table">
                <thead>
                  <tr><th>渠道</th><th>事件类型</th><th>接收人</th><th>事项</th><th>状态</th><th>尝试</th><th>最后错误 / 时间</th><th></th></tr>
                </thead>
                <tbody>
                  <tr v-for="o in outbox" :key="o.id">
                    <td class="small strong">{{ CHANNEL_LABEL[o.channel] ?? o.channel }}</td>
                    <td class="small mono">{{ o.eventType }}</td>
                    <td class="small">{{ o.recipient }}</td>
                    <td class="small">
                      <router-link v-if="o.itemId" :to="`/items/${o.itemId}`">查看事项</router-link>
                      <span v-else class="muted">-</span>
                    </td>
                    <td>
                      <span class="pill" :class="OUTBOX_STATUS[o.status]?.cls ?? 'pill-gray'">{{ OUTBOX_STATUS[o.status]?.label ?? o.status }}</span>
                    </td>
                    <td class="small">{{ o.attempts }}</td>
                    <td class="small">
                      <div v-if="o.lastError" style="color: var(--danger); max-width: 280px" class="break">{{ o.lastError }}</div>
                      <div class="tiny muted">创建 {{ fmtDateTime(o.createdAt, tz) }}</div>
                      <div v-if="o.sentAt" class="tiny muted">发送 {{ fmtDateTime(o.sentAt, tz) }}</div>
                      <div v-if="o.status === 'pending' && o.nextAttemptAt" class="tiny muted">下次重试 {{ fmtDateTime(o.nextAttemptAt, tz) }}</div>
                    </td>
                    <td class="right">
                      <button v-if="o.status === 'failed' || o.status === 'pending'" class="btn btn-sm" :disabled="busy === 'retry:' + o.id" @click="retryOutbox(o.id)">
                        {{ busy === 'retry:' + o.id ? '重试中…' : '重试发送' }}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </template>

      <!-- user edit modal -->
      <div v-if="userModalOpen" class="modal-backdrop" @click.self="userModalOpen = false">
        <div class="modal">
          <div class="modal-head">
            <h2>编辑成员：{{ editUser.username }}</h2>
            <button class="btn btn-sm btn-ghost" @click="userModalOpen = false">关闭</button>
          </div>
          <div class="modal-body">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">显示姓名</label>
                <input v-model="editUser.displayName" class="input" />
              </div>
              <div class="field">
                <label class="field-label">邮箱</label>
                <input v-model="editUser.email" class="input" type="email" />
              </div>
            </div>
            <div class="field">
              <label class="field-label">重置密码（留空表示不修改；修改后该成员需重新登录）</label>
              <input v-model="editUser.password" class="input" type="password" autocomplete="new-password" placeholder="至少 8 位" />
            </div>
            <div class="row wrap mb-2">
              <label class="check-row"><input v-model="editUser.isAdmin" type="checkbox" /><span>管理员</span></label>
              <label class="check-row"><input v-model="editUser.active" type="checkbox" /><span>启用账号</span></label>
            </div>
            <div class="field">
              <label class="field-label">所属团队</label>
              <div class="row wrap" style="gap: 4px 12px">
                <label v-for="t in teams" :key="t.id" class="check-row"><input v-model="editUser.teamIds" type="checkbox" :value="t.id" /><span class="small">{{ t.name }}</span></label>
                <span v-if="teams.length === 0" class="tiny muted">暂无团队</span>
              </div>
            </div>
            <div class="hint">停用成员后其无法登录，也不能被指派为负责人或参会人；至少保留一名启用中的管理员。</div>
          </div>
          <div class="modal-foot">
            <button class="btn" @click="userModalOpen = false">取消</button>
            <button class="btn btn-primary" :disabled="busy === 'saveUser'" @click="saveUser">保存修改</button>
          </div>
        </div>
      </div>

      <!-- team edit modal -->
      <div v-if="teamModalOpen" class="modal-backdrop" @click.self="teamModalOpen = false">
        <div class="modal">
          <div class="modal-head">
            <h2>编辑团队</h2>
            <button class="btn btn-sm btn-ghost" @click="teamModalOpen = false">关闭</button>
          </div>
          <div class="modal-body">
            <div class="field">
              <label class="field-label">团队名称</label>
              <input v-model="teamForm.name" class="input" maxlength="60" />
            </div>
            <div class="field">
              <label class="field-label">说明</label>
              <input v-model="teamForm.description" class="input" />
            </div>
            <div class="field">
              <label class="field-label">团队成员</label>
              <div class="row wrap" style="gap: 4px 12px">
                <label v-for="u in users" :key="u.id" class="check-row"><input v-model="teamForm.memberIds" type="checkbox" :value="u.id" /><span class="small">{{ u.displayName }} <span class="muted">@{{ u.username }}</span></span></label>
              </div>
            </div>
          </div>
          <div class="modal-foot">
            <button class="btn" @click="teamModalOpen = false">取消</button>
            <button class="btn btn-primary" :disabled="busy === 'saveTeam'" @click="saveTeam">保存团队</button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
