<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { auth, toast } from '../store.ts';
import {
  eventDetail,
  eventLabel,
  fmtBytes,
  fmtDateTime,
  fmtMs,
  itemStatus,
  submissionStatus,
} from '../utils.ts';

const route = useRoute();
const router = useRouter();
const itemId = computed(() => String(route.params.id ?? ''));

const detail = ref<any>(null);
const members = ref<any[]>([]);
const loading = ref(true);
const loadError = ref('');
const busy = ref('');
let timer: number | undefined;

const tz = computed(() => auth.org?.timezone);
const isPublic = computed(() => detail.value?.accessLevel === 'public');
const item = computed<any>(() => (isPublic.value ? detail.value : detail.value?.item ?? null));
const perms = computed<Record<string, boolean>>(() => detail.value?.permissions ?? {});
const submissions = computed<any[]>(() => detail.value?.submissions ?? []);
const latestSub = computed<any>(() => submissions.value.find((s: any) => s.isLatest) ?? submissions.value[0] ?? null);
const extensions = computed<any[]>(() => detail.value?.extensionRequests ?? []);
const pendingExtensions = computed(() => extensions.value.filter((x: any) => x.status === 'pending'));
const feedbacks = computed<any[]>(() => detail.value?.feedback ?? []);
const pendingFeedbacks = computed(() => feedbacks.value.filter((f: any) => f.status === 'pending'));
const summaries = computed<any[]>(() => detail.value?.publicSummaries ?? []);
const references = computed<any[]>(() => detail.value?.references ?? []);
const timeline = computed<any[]>(() => detail.value?.timeline ?? []);
const sourceMeeting = computed<any>(() => detail.value?.sourceMeeting ?? null);
const isOwner = computed(() => auth.user?.id === item.value?.ownerId);

const feedbackMeetings = computed(() => {
  const out: { id: string; title: string }[] = [];
  if (sourceMeeting.value) out.push({ id: sourceMeeting.value.id, title: sourceMeeting.value.title });
  for (const r of references.value) {
    if (!out.some((x) => x.id === r.meetingId)) out.push({ id: r.meetingId, title: r.meetingTitle });
  }
  return out;
});

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    detail.value = await api(`/items/${itemId.value}`);
    loadError.value = '';
    const d = detail.value;
    // sync organizer inputs from latest data
    if (d.accessLevel === 'full') {
      if (reviewerSel.value === null) reviewerSel.value = d.item.reviewerId ?? '';
      if (!summaryDirty.value) summaryText.value = d.item.publicSummary ?? '';
      for (const f of d.feedback ?? []) {
        if (f.status === 'pending' && fbSummary[f.id] === undefined) fbSummary[f.id] = f.suggestedSummary || d.item.publicSummary || '';
      }
    }
  } catch (e) {
    loadError.value = errorMessage(e);
    if (!silent) toast(loadError.value, 'error');
  } finally {
    loading.value = false;
  }
}

async function loadMembers() {
  try {
    const res = await api('/users');
    members.value = res.users ?? [];
  } catch {
    members.value = [];
  }
}

async function doAction(key: string, fn: () => Promise<any>, okMsg: string, after?: (res: any) => void) {
  if (busy.value) return;
  busy.value = key;
  try {
    const res = await fn();
    if (after) after(res);
    toast(typeof okMsg === 'string' ? okMsg : okMsg);
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

// ---------- owner actions ----------
const progressNote = ref('');
const blockNote = ref('');
const helpMsg = ref('');
const extForm = reactive({ newDueDate: '', reason: '' });
const submitNote = ref('');
const submitFiles = ref<File[]>([]);

function addProgress() {
  if (!progressNote.value.trim()) {
    toast('请填写进展说明', 'error');
    return;
  }
  void doAction('progress', () => api(`/items/${itemId.value}/progress`, { method: 'POST', body: { note: progressNote.value.trim() } }), '进展已更新', () => {
    progressNote.value = '';
  });
}

function toggleBlock() {
  if (item.value.blocked) {
    void doAction('block', () => api(`/items/${itemId.value}/block`, { method: 'POST', body: { blocked: false } }), '已解除受阻状态');
    return;
  }
  if (!blockNote.value.trim()) {
    toast('请填写受阻原因/需要协调的事项', 'error');
    return;
  }
  void doAction('block', () => api(`/items/${itemId.value}/block`, { method: 'POST', body: { blocked: true, note: blockNote.value.trim() } }), '已标记为受阻', () => {
    blockNote.value = '';
  });
}

function sendHelp() {
  if (!helpMsg.value.trim()) {
    toast('请填写需要组织者协助的内容', 'error');
    return;
  }
  void doAction('help', () => api(`/items/${itemId.value}/help`, { method: 'POST', body: { message: helpMsg.value.trim() } }), '已向组织者发出协助请求', () => {
    helpMsg.value = '';
  });
}

function requestExtension() {
  if (!extForm.newDueDate) {
    toast('请选择新的截止日期', 'error');
    return;
  }
  if (!extForm.reason.trim()) {
    toast('请填写延期原因', 'error');
    return;
  }
  void doAction('extension', () => api(`/items/${itemId.value}/extensions`, { method: 'POST', body: { newDueDate: extForm.newDueDate, reason: extForm.reason.trim() } }), '延期申请已提交，等待组织者审批', () => {
    extForm.newDueDate = '';
    extForm.reason = '';
  });
}

function onEvidenceFiles(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const picked = Array.from(input.files ?? []);
  for (const f of picked) {
    if (submitFiles.value.length >= 10) {
      toast('最多 10 份验收附件', 'error');
      break;
    }
    submitFiles.value.push(f);
  }
  input.value = '';
}

function removeEvidenceFile(idx: number) {
  submitFiles.value.splice(idx, 1);
}

function submitResult() {
  if (!submitNote.value.trim() && submitFiles.value.length === 0) {
    toast('请填写提交说明或上传验收附件', 'error');
    return;
  }
  const fd = new FormData();
  fd.append('note', submitNote.value.trim());
  for (const f of submitFiles.value) fd.append('files', f, f.name);
  void doAction(
    'submit',
    () => api(`/items/${itemId.value}/submit`, { method: 'POST', formData: fd }),
    '已提交，进入 AI 验收',
    () => {
      submitNote.value = '';
      submitFiles.value = [];
    },
  );
}

// ---------- reviewer actions ----------
const reviewNote = ref('');

function review(decision: 'close' | 'return') {
  if (!latestSub.value) return;
  if (decision === 'return' && !reviewNote.value.trim()) {
    toast('退回补充时请填写需要补充的内容', 'error');
    return;
  }
  if (decision === 'close' && !window.confirm('确认本提交已满足全部验收标准并办结事项？')) return;
  void doAction(
    'review',
    () => api(`/items/${itemId.value}/review`, { method: 'POST', body: { decision, note: reviewNote.value.trim(), submissionId: latestSub.value.id } }),
    decision === 'close' ? '已复核通过并办结事项' : '已退回负责人补充',
    () => {
      reviewNote.value = '';
    },
  );
}

// ---------- organizer actions ----------
const reviewerSel = ref<string | null>(null);
const summaryText = ref('');
const summaryDirty = ref(false);
const reassignTo = ref('');
const reassignReason = ref('');
const revokeReason = ref('');
const reopenReason = ref('');
const extNote = reactive<Record<string, string>>({});
const fbSummary = reactive<Record<string, string>>({});
const fbNote = reactive<Record<string, string>>({});

function setReviewer() {
  void doAction('reviewer', () => api(`/items/${itemId.value}/reviewer`, { method: 'POST', body: { reviewerId: reviewerSel.value || null } }), '复核人已更新');
}

function decideExtension(id: string, approve: boolean) {
  void doAction(
    'ext:' + id,
    () => api(`/extensions/${id}/decide`, { method: 'POST', body: { approve, note: extNote[id] ?? '' } }),
    approve ? '已批准延期，当前期限已更新并保留原期限' : '已驳回延期申请',
    () => {
      extNote[id] = '';
    },
  );
}

function reassign() {
  if (!reassignTo.value) {
    toast('请选择新的负责人', 'error');
    return;
  }
  if (!reassignReason.value.trim()) {
    toast('请填写改派原因', 'error');
    return;
  }
  if (!window.confirm('改派后将停止向原负责人发送催办提醒，并向新负责人派发该事项。继续？')) return;
  void doAction(
    'reassign',
    () => api(`/items/${itemId.value}/reassign`, { method: 'POST', body: { newOwnerId: reassignTo.value, reason: reassignReason.value.trim() } }),
    '已改派负责人',
    () => {
      reassignTo.value = '';
      reassignReason.value = '';
    },
  );
}

function revoke() {
  if (!revokeReason.value.trim()) {
    toast('请填写撤销原因', 'error');
    return;
  }
  if (!window.confirm('撤销后该事项将停止催办与验收，确认撤销？')) return;
  void doAction(
    'revoke',
    () => api(`/items/${itemId.value}/revoke`, { method: 'POST', body: { reason: revokeReason.value.trim() } }),
    '事项已撤销',
    () => {
      revokeReason.value = '';
    },
  );
}

function reopen() {
  if (!reopenReason.value.trim()) {
    toast('请填写重开原因', 'error');
    return;
  }
  if (!window.confirm('重开后会生成新的执行轮次并恢复催办，原办结记录保留。继续？')) return;
  void doAction(
    'reopen',
    () => api(`/items/${itemId.value}/reopen`, { method: 'POST', body: { reason: reopenReason.value.trim() } }),
    '事项已重新打开',
    () => {
      reopenReason.value = '';
    },
  );
}

function onSummaryInput() {
  summaryDirty.value = true;
}

async function suggestSummary() {
  if (busy.value) return;
  busy.value = 'suggest';
  try {
    const res = await api(`/items/${itemId.value}/summary/suggest`, { method: 'POST', body: {} });
    summaryText.value = res.summary ?? '';
    summaryDirty.value = true;
    toast('已生成建议摘要，仅含标题/状态/进度/确认时间，请核对后保存', 'info');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

function saveSummary() {
  if (!summaryText.value.trim()) {
    toast('公开摘要不能为空', 'error');
    return;
  }
  void doAction(
    'summary',
    () => api(`/items/${itemId.value}/public-summary`, { method: 'PUT', body: { summary: summaryText.value.trim() } }),
    '公开摘要已更新，并记录新的进度确认时间',
    () => {
      summaryDirty.value = false;
    },
  );
}

function reviewFeedback(fb: any, decision: 'approve' | 'reject') {
  if (decision === 'approve' && !(fbSummary[fb.id] ?? '').trim()) {
    toast('采纳反馈时请先填写要更新的公开摘要', 'error');
    return;
  }
  void doAction(
    'fb:' + fb.id,
    () => api(`/feedback/${fb.id}/review`, { method: 'POST', body: { decision, summary: fbSummary[fb.id], note: fbNote[fb.id] ?? '' } }),
    decision === 'approve' ? '已采纳反馈并发布新的公开摘要版本' : '已驳回该反馈（不会外发）',
    () => {
      fbNote[fb.id] = '';
    },
  );
}

// ---------- feedback form (non-organizer) ----------
const fbContent = ref('');
const fbSuggested = ref('');
const fbMeetingId = ref('');

function submitFeedback() {
  if (!fbContent.value.trim()) {
    toast('请填写反馈内容', 'error');
    return;
  }
  void doAction(
    'fbSubmit',
    () =>
      api(`/items/${itemId.value}/feedback`, {
        method: 'POST',
        body: {
          content: fbContent.value.trim(),
          suggestedSummary: fbSuggested.value.trim(),
          meetingId: fbMeetingId.value || undefined,
        },
      }),
    '反馈已提交，等待组织者审核后才可能进入公开摘要',
    () => {
      fbContent.value = '';
      fbSuggested.value = '';
    },
  );
}

function goBack() {
  if (sourceMeeting.value) router.push(`/meetings/${sourceMeeting.value.id}`);
  else router.push('/');
}

function aiDecisionMeta(dec: string | undefined) {
  if (dec === 'pass') return { label: 'AI 判定通过', cls: 'pill-green' };
  if (dec === 'review') return { label: 'AI 转人工复核', cls: 'pill-amber' };
  return { label: 'AI 验收中/未判定', cls: 'pill-gray' };
}

onMounted(() => {
  void load();
  void loadMembers();
  timer = window.setInterval(() => {
    if (detail.value && !isPublic.value && detail.value.item?.status === 'pending_acceptance') {
      void load(true);
    }
  }, 3000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="mb-2">
      <button class="btn btn-sm btn-ghost" @click="goBack">‹ {{ sourceMeeting ? '返回来源会议' : '返回工作台' }}</button>
    </div>

    <div v-if="loading" class="loading">正在加载事项…</div>
    <div v-else-if="loadError" class="card">
      <div class="empty">
        <strong>无法查看该事项</strong>
        {{ loadError }}
        <div class="mt-2"><button class="btn btn-sm" @click="router.push('/')">返回工作台</button></div>
      </div>
    </div>

    <template v-else-if="detail && item">
      <!-- ============ PUBLIC VIEW ============ -->
      <template v-if="isPublic">
        <div class="banner banner-info mb-2">
          <div>
            <div class="strong">公开视图</div>
            你当前仅可查看该事项的公开摘要与进度确认时间；完整纪要、录音、附件、验收证据与执行记录不对外公开。
            <span v-if="item.publicSummaryUpdatedAt"> 公开摘要更新于 {{ fmtDateTime(item.publicSummaryUpdatedAt, tz) }}。</span>
          </div>
        </div>
        <div class="card">
          <div class="card-body">
            <div class="row wrap" style="gap: 8px">
              <h1>{{ item.title }}</h1>
              <span class="pill" :class="itemStatus(item.status).cls">{{ itemStatus(item.status).label }}</span>
            </div>
            <div class="section-title mt-3">公开摘要</div>
            <div class="readonly-text pre-wrap">{{ item.publicSummary || '暂无公开摘要' }}</div>
            <div class="kv mt-3" style="max-width: 460px">
              <div class="k">进度确认时间</div>
              <div>{{ fmtDateTime(item.progressConfirmedAt, tz) }}</div>
              <div class="k">摘要更新时间</div>
              <div>{{ fmtDateTime(item.publicSummaryUpdatedAt, tz) }}</div>
            </div>
          </div>
        </div>
        <div v-if="references.length > 0" class="card">
          <div class="card-head"><h2>引用该事项的会议</h2></div>
          <div class="card-body">
            <div v-for="(r, i) in references" :key="i" class="sub-card">
              <div class="row between wrap">
                <router-link class="strong" :to="`/meetings/${r.meetingId}`">{{ r.meetingTitle }}</router-link>
                <span class="tiny muted">进度确认时间：{{ fmtDateTime(r.progressConfirmedAt, tz) }}</span>
              </div>
              <div class="small mt-1 pre-wrap">{{ r.summary }}</div>
            </div>
          </div>
        </div>
      </template>

      <!-- ============ FULL VIEW ============ -->
      <template v-else>
        <div class="card mb-2">
          <div class="card-body">
            <div class="row between top wrap">
              <div class="grow">
                <div class="row wrap" style="gap: 8px">
                  <h1>{{ item.title }}</h1>
                  <span class="pill" :class="itemStatus(item.status).cls">{{ itemStatus(item.status).label }}</span>
                  <span v-if="item.overdue" class="pill pill-red">已逾期 {{ Math.abs(Number(item.daysLeft ?? 0)) }} 天</span>
                  <span v-else-if="item.status === 'in_progress' && Number(item.daysLeft) === 0" class="pill pill-amber">今天到期</span>
                  <span v-else-if="item.dueSoon" class="pill pill-amber">明天到期</span>
                  <span v-if="item.blocked" class="pill pill-red">受阻</span>
                  <span v-if="item.reopenCount > 0" class="pill pill-gray">第 {{ item.cycle }} 轮 · 重开 {{ item.reopenCount }} 次</span>
                  <span v-if="item.closeReason === 'ai_accepted'" class="tag tag-ai">AI 验收自动办结</span>
                  <span v-if="item.closeReason === 'review_closed'" class="tag tag-manual">人工复核办结</span>
                </div>
                <div class="form-grid mt-2">
                  <div class="kv">
                    <div class="k">负责人</div>
                    <div>{{ item.ownerName || '-' }}</div>
                    <div class="k">组织者</div>
                    <div>{{ item.organizerName || '-' }}</div>
                    <div class="k">复核人</div>
                    <div>{{ item.reviewerName || '-' }}</div>
                  </div>
                  <div class="kv">
                    <div class="k">当前期限</div>
                    <div>
                      <span class="strong">{{ item.dueDate }}</span>
                      <span v-if="item.originalDueDate && item.originalDueDate !== item.dueDate" class="tiny muted">（原期限 {{ item.originalDueDate }}）</span>
                    </div>
                    <div class="k">来源会议</div>
                    <div>
                      <router-link v-if="sourceMeeting" :to="`/meetings/${sourceMeeting.id}`">{{ sourceMeeting.title }}</router-link>
                      <span v-else>-</span>
                    </div>
                    <div class="k">进度确认</div>
                    <div>{{ fmtDateTime(item.progressConfirmedAt, tz) }}</div>
                  </div>
                </div>
                <div v-if="item.blocked" class="banner banner-warn mt-2">当前标记为受阻{{ item.blockedNote ? '：' + item.blockedNote : '' }}</div>
              </div>
            </div>
          </div>
        </div>

        <!-- reviewer panel -->
        <div v-if="perms.canReview && latestSub" class="card mb-2">
          <div class="card-head">
            <h2>待你复核 <span class="pill pill-amber">第 {{ latestSub.version }} 版提交</span></h2>
            <span class="small muted">提交于 {{ fmtDateTime(latestSub.submittedAt, tz) }} · {{ latestSub.submittedByName }}</span>
          </div>
          <div class="card-body">
            <div class="banner banner-warn mb-2">
              AI 验收未能自动确认（存在未满足标准、不可定位证据或疑点），请依据下方验收标准、提交材料与 AI 意见，选择办结或退回补充。
            </div>
            <div v-if="latestSub.note" class="mb-2">
              <div class="section-title">负责人提交说明</div>
              <div class="readonly-text pre-wrap">{{ latestSub.note }}</div>
            </div>
            <div v-if="latestSub.aiResult" class="sub-card soft mb-2">
              <div class="row wrap" style="gap: 6px">
                <span class="pill" :class="aiDecisionMeta(latestSub.aiResult.decision).cls">{{ aiDecisionMeta(latestSub.aiResult.decision).label }}</span>
                <span v-if="latestSub.aiResult.modelVersion" class="tag">模型 {{ latestSub.aiResult.modelVersion }}</span>
              </div>
              <div class="small mt-1">{{ latestSub.aiResult.summary }}</div>
              <div v-if="(latestSub.aiResult.doubts ?? []).length > 0" class="banner banner-warn mt-2">
                <div>
                  <div class="strong">AI 疑点（{{ latestSub.aiResult.doubts.length }}）：</div>
                  <div v-for="(d, i) in latestSub.aiResult.doubts" :key="i">· {{ d }}</div>
                </div>
              </div>
              <div v-if="(latestSub.aiResult.drafts ?? []).length > 0" class="tiny muted mt-1">校验备注：{{ (latestSub.aiResult.drafts ?? []).join('；') }}</div>
            </div>
            <div class="field">
              <label class="field-label">复核意见（退回补充时必填；办结时可填写备注）</label>
              <textarea v-model="reviewNote" class="input" rows="2" placeholder="例如：缺少财务确认记录，请补充后重新提交" />
            </div>
            <div class="row wrap">
              <button class="btn btn-primary" :disabled="busy === 'review'" @click="review('close')">复核通过并办结</button>
              <button class="btn btn-danger" :disabled="busy === 'review'" @click="review('return')">退回补充</button>
              <span class="tiny muted">退回后负责人可重新提交，历史提交与验收结果全部保留。</span>
            </div>
          </div>
        </div>

        <!-- content + public summary -->
        <div class="card">
          <div class="card-head"><h2>事项内容与公开摘要</h2></div>
          <div class="card-body">
            <div class="form-grid">
              <div>
                <div class="section-title">事项要求</div>
                <div class="readonly-text pre-wrap">{{ item.requirement }}</div>
                <div class="section-title mt-3">验收标准（提交时生成快照）</div>
                <ol class="criteria-list">
                  <li v-for="(cr, i) in item.acceptanceCriteria" :key="i">
                    <span class="crit-num">{{ i + 1 }}</span>
                    <span>{{ cr }}</span>
                  </li>
                </ol>
                <template v-if="(item.originExcerpt ?? []).length > 0">
                  <div class="section-title mt-3">会议原文摘要</div>
                  <div v-for="(q, i) in item.originExcerpt" :key="i" class="quote">
                    “{{ q.quote }}”
                    <span v-if="q.segmentSeq || q.startMs !== undefined" class="tiny muted">
                      <span v-if="q.segmentSeq"> · 片段 #{{ q.segmentSeq }}</span>
                      <span v-if="q.startMs !== undefined && q.startMs !== null"> · {{ fmtMs(q.startMs) }}–{{ fmtMs(q.endMs) }}</span>
                    </span>
                  </div>
                </template>
              </div>
              <div>
                <div class="section-title">公开摘要（参会人与引用会议可见）</div>
                <div class="preview-box">
                  <div class="row wrap" style="gap: 6px">
                    <span class="strong">{{ item.title }}</span>
                    <span class="pill" :class="itemStatus(item.status).cls">{{ itemStatus(item.status).label }}</span>
                  </div>
                  <div class="small mt-1 pre-wrap">{{ item.publicSummary || '暂无公开摘要' }}</div>
                  <div class="tiny muted mt-1">进度确认时间：{{ fmtDateTime(item.progressConfirmedAt, tz) }} · 更新于 {{ fmtDateTime(item.publicSummaryUpdatedAt, tz) }}</div>
                </div>
                <template v-if="perms.canEditSummary">
                  <div class="mt-2">
                    <label class="field-label">编辑公开摘要（不包含内部执行细节、附件或证据引用）</label>
                    <textarea v-model="summaryText" class="input" rows="4" @input="onSummaryInput" />
                    <div class="row wrap mt-1">
                      <button v-if="perms.canSuggestSummary" class="btn btn-sm" :disabled="busy === 'suggest'" @click="suggestSummary">
                        {{ busy === 'suggest' ? '生成中…' : 'AI 建议摘要' }}
                      </button>
                      <button class="btn btn-sm btn-primary" :disabled="busy === 'summary'" @click="saveSummary">保存并确认进度</button>
                      <span class="tiny muted">保存会生成新版本并将进度确认时间更新为当前时间。</span>
                    </div>
                  </div>
                </template>
                <div v-if="summaries.length > 0" class="mt-3">
                  <div class="section-title">公开摘要版本历史</div>
                  <div v-for="s in summaries" :key="s.id" class="sub-card soft">
                    <div class="row between wrap">
                      <span class="strong small">v{{ s.version }} <span class="muted">· {{ s.approvedByName }} · {{ fmtDateTime(s.createdAt, tz) }}</span></span>
                      <span class="tiny muted">进度确认：{{ fmtDateTime(s.progressConfirmedAt, tz) }}</span>
                    </div>
                    <div class="small mt-1 pre-wrap">{{ s.summary }}</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- owner execution -->
        <div v-if="perms.canUpdateProgress || perms.canRequestHelp || perms.canRequestExtension || perms.canSubmit" class="card">
          <div class="card-head"><h2>执行与提交验收</h2></div>
          <div class="card-body">
            <div v-if="isOwner && item.status === 'pending_acceptance'" class="banner banner-info mb-2">
              已提交验收材料，AI 正在验收；页面会自动刷新状态。验收通过将自动办结，存在疑点则转复核人人工复核。
            </div>

            <template v-if="perms.canUpdateProgress">
              <div class="sub-card">
                <h3 class="mb-1">更新进展</h3>
                <textarea v-model="progressNote" class="input" rows="2" placeholder="同步当前进展、已完成内容或下一步计划" />
                <div class="mt-1"><button class="btn btn-sm btn-primary" :disabled="busy === 'progress'" @click="addProgress">保存进展</button></div>
              </div>
            </template>

            <div v-if="perms.canUpdateProgress" class="sub-card">
              <h3 class="mb-1">受阻与求助</h3>
              <div v-if="item.blocked" class="row wrap mb-2">
                <span class="small">当前受阻：{{ item.blockedNote || '未填写原因' }}</span>
                <button class="btn btn-sm" :disabled="busy === 'block'" @click="toggleBlock">解除受阻</button>
              </div>
              <template v-else>
                <div class="inline-form mb-2">
                  <input v-model="blockNote" class="input input-sm" style="flex: 1; min-width: 200px" placeholder="受阻原因 / 需要协调的事项" />
                  <button class="btn btn-sm" :disabled="busy === 'block'" @click="toggleBlock">标记受阻</button>
                </div>
              </template>
              <div v-if="perms.canRequestHelp" class="inline-form">
                <input v-model="helpMsg" class="input input-sm" style="flex: 1; min-width: 200px" placeholder="需要组织者协助的内容（会通知组织者）" />
                <button class="btn btn-sm" :disabled="busy === 'help'" @click="sendHelp">请求协助</button>
              </div>
            </div>

            <div v-if="perms.canRequestExtension" class="sub-card">
              <h3 class="mb-1">申请延期</h3>
              <div class="inline-form">
                <div>
                  <label class="field-label">新的截止日期</label>
                  <input v-model="extForm.newDueDate" class="input input-sm" type="date" :min="item.dueDate" />
                </div>
                <div style="flex: 1; min-width: 200px">
                  <label class="field-label">延期原因</label>
                  <input v-model="extForm.reason" class="input input-sm" placeholder="说明原因，需组织者批准后才会改期" />
                </div>
                <button class="btn btn-sm" :disabled="busy === 'extension'" @click="requestExtension">提交申请</button>
              </div>
              <div class="hint">未批准的申请不会改变当前期限；批准后保留原期限并更新当前期限。</div>
            </div>

            <div v-if="perms.canSubmit" class="sub-card">
              <h3 class="mb-1">提交结果与验收材料</h3>
              <div class="banner banner-info mb-2">
                提交后将冻结当前验收标准快照并进入 AI 验收。材料支持文字说明与 TXT/DOCX/PDF 附件（最多 10 份）；扫描图片或无法读取的附件会强制转人工复核。每次重新提交都会保留历史版本。
              </div>
              <div class="field">
                <label class="field-label">提交说明</label>
                <textarea v-model="submitNote" class="input" rows="3" placeholder="说明已完成的工作、成果位置及对应验收标准的依据" />
              </div>
              <div class="field">
                <label class="field-label">验收附件（TXT / DOCX / PDF）</label>
                <input type="file" accept=".txt,.docx,.pdf" multiple @change="onEvidenceFiles" />
                <div v-if="submitFiles.length > 0" class="row wrap mt-1">
                  <span v-for="(f, i) in submitFiles" :key="i" class="file-chip">
                    {{ f.name }} <span class="muted">({{ fmtBytes(f.size) }})</span>
                    <button class="btn btn-sm btn-ghost" style="padding: 0 4px" @click="removeEvidenceFile(i)">×</button>
                  </span>
                </div>
              </div>
              <button class="btn btn-primary" :disabled="busy === 'submit'" @click="submitResult">{{ busy === 'submit' ? '提交中…' : '提交验收' }}</button>
            </div>
          </div>
        </div>

        <!-- organizer actions -->
        <div v-if="perms.canOrganize" class="card">
          <div class="card-head"><h2>组织者操作</h2></div>
          <div class="card-body">
            <div class="sub-card">
              <h3 class="mb-1">复核人</h3>
              <div class="inline-form">
                <select v-model="reviewerSel" class="input input-sm" style="max-width: 280px">
                  <option value="">默认：组织者复核</option>
                  <option v-for="m in members" :key="m.id" :value="m.id">{{ m.displayName }}</option>
                </select>
                <button class="btn btn-sm" :disabled="busy === 'reviewer'" @click="setReviewer">更新复核人</button>
                <span class="tiny muted">AI 转人工时按当前复核人通知；待复核状态变更复核人会通知新复核人。</span>
              </div>
            </div>

            <div v-if="pendingExtensions.length > 0" class="sub-card">
              <h3 class="mb-1">待审批延期（{{ pendingExtensions.length }}）</h3>
              <div v-for="x in pendingExtensions" :key="x.id" class="mb-2" style="border-bottom: 1px dashed var(--line); padding-bottom: 8px">
                <div class="small">
                  <span class="strong">{{ x.requestedByName }}</span> 申请将期限从 {{ item.dueDate }} 调整为 <span class="strong">{{ x.newDueDate }}</span>
                  <div class="muted">原因：{{ x.reason }} · 申请于 {{ fmtDateTime(x.createdAt, tz) }}</div>
                </div>
                <div class="inline-form mt-1">
                  <input v-model="extNote[x.id]" class="input input-sm" style="flex: 1; min-width: 160px" placeholder="审批备注（可选）" />
                  <button class="btn btn-sm btn-primary" :disabled="busy === 'ext:' + x.id" @click="decideExtension(x.id, true)">批准延期</button>
                  <button class="btn btn-sm btn-danger" :disabled="busy === 'ext:' + x.id" @click="decideExtension(x.id, false)">驳回</button>
                </div>
              </div>
            </div>

            <div v-if="perms.canReassign" class="sub-card">
              <h3 class="mb-1">改派负责人</h3>
              <div class="inline-form">
                <select v-model="reassignTo" class="input input-sm" style="max-width: 220px">
                  <option value="">选择新负责人…</option>
                  <option v-for="m in members.filter((x) => x.id !== item.ownerId)" :key="m.id" :value="m.id">{{ m.displayName }}</option>
                </select>
                <input v-model="reassignReason" class="input input-sm" style="flex: 1; min-width: 180px" placeholder="改派原因" />
                <button class="btn btn-sm" :disabled="busy === 'reassign'" @click="reassign">改派</button>
              </div>
              <div class="hint">改派后停止向原负责人催办并通知新负责人；已发布事项不会因发言人标注更正而自动改派。</div>
            </div>

            <div v-if="perms.canRevoke || perms.canReopen" class="sub-card">
              <h3 class="mb-1">{{ perms.canRevoke ? '撤销事项' : '重新打开事项' }}</h3>
              <template v-if="perms.canRevoke">
                <div class="inline-form">
                  <input v-model="revokeReason" class="input input-sm" style="flex: 1; min-width: 200px" placeholder="撤销原因（必填）" />
                  <button class="btn btn-sm btn-danger" :disabled="busy === 'revoke'" @click="revoke">撤销事项</button>
                </div>
                <div class="hint">撤销后停止催办与验收，待验收中的提交会被标记为已撤销。</div>
              </template>
              <template v-else>
                <div class="inline-form">
                  <input v-model="reopenReason" class="input input-sm" style="flex: 1; min-width: 200px" placeholder="重开原因（例如复验未通过，需继续执行）" />
                  <button class="btn btn-sm" :disabled="busy === 'reopen'" @click="reopen">重新打开</button>
                </div>
                <div class="hint">重开会进入新的执行轮次、恢复催办，并保留此前全部提交与复核记录。</div>
              </template>
            </div>

            <div v-if="perms.canOrganize" class="sub-card">
              <h3 class="mb-1">反馈审核 <span v-if="pendingFeedbacks.length > 0" class="pill pill-amber">{{ pendingFeedbacks.length }} 条待审核</span></h3>
              <div v-if="feedbacks.length === 0" class="small muted">暂无成员反馈。未确认的反馈不会外发，也不会进入公开摘要。</div>
              <div v-for="fb in feedbacks" :key="fb.id" class="mb-2" style="border-bottom: 1px dashed var(--line); padding-bottom: 10px">
                <div class="row wrap" style="gap: 6px">
                  <span class="strong small">{{ fb.authorName }}</span>
                  <span class="pill" :class="fb.status === 'pending' ? 'pill-amber' : fb.status === 'approved' ? 'pill-green' : 'pill-gray'">
                    {{ fb.status === 'pending' ? '待审核' : fb.status === 'approved' ? '已采纳' : '已驳回' }}
                  </span>
                  <span class="tiny muted">{{ fmtDateTime(fb.createdAt, tz) }}</span>
                </div>
                <div class="small mt-1 pre-wrap">{{ fb.content }}</div>
                <div v-if="fb.suggestedSummary" class="tiny muted mt-1">建议摘要：{{ fb.suggestedSummary }}</div>
                <template v-if="fb.status === 'pending'">
                  <div class="field mt-2">
                    <label class="field-label">采纳后更新的公开摘要</label>
                    <textarea v-model="fbSummary[fb.id]" class="input" rows="2" />
                  </div>
                  <div class="inline-form">
                    <input v-model="fbNote[fb.id]" class="input input-sm" style="flex: 1; min-width: 160px" placeholder="驳回原因/审核备注（可选）" />
                    <button class="btn btn-sm btn-primary" :disabled="busy === 'fb:' + fb.id" @click="reviewFeedback(fb, 'approve')">采纳并发布新摘要</button>
                    <button class="btn btn-sm btn-danger" :disabled="busy === 'fb:' + fb.id" @click="reviewFeedback(fb, 'reject')">驳回</button>
                  </div>
                </template>
                <div v-else-if="fb.reviewNote" class="tiny muted mt-1">审核备注：{{ fb.reviewNote }}</div>
              </div>
            </div>
          </div>
        </div>

        <!-- submissions -->
        <div class="card">
          <div class="card-head">
            <h2>提交记录与验收证据 <span v-if="submissions.length > 0" class="pill pill-blue">{{ submissions.length }}</span></h2>
            <span class="small muted">旧版本保留，AI 结果永不覆盖新提交</span>
          </div>
          <div class="card-body">
            <div v-if="submissions.length === 0" class="empty" style="padding: 18px">
              <strong>尚未提交验收结果</strong>
              负责人提交文字说明或附件后，这里会记录每一版提交、验收标准快照、AI 逐条判定与人工复核结果。
            </div>
            <details v-for="s in submissions" :key="s.id" class="sub-card" :open="s.isLatest">
              <summary class="pointer" style="list-style: none">
                <div class="row wrap" style="gap: 6px">
                  <span class="strong">第 {{ s.version }} 版提交</span>
                  <span class="pill" :class="submissionStatus(s.status).cls">{{ submissionStatus(s.status).label }}</span>
                  <span v-if="s.isLatest" class="tag tag-manual">最新</span>
                  <span v-if="s.isLate" class="tag tag-warn">逾期提交</span>
                  <span class="tiny muted">{{ s.submittedByName }} · {{ fmtDateTime(s.submittedAt, tz) }}</span>
                  <span class="tiny muted" style="margin-left: auto">展开/收起 ▾</span>
                </div>
              </summary>
              <div class="mt-2">
                <div v-if="s.note" class="readonly-text small pre-wrap mb-2">{{ s.note }}</div>
                <div v-if="s.evidence.length > 0" class="mb-2">
                  <div class="section-title">提交附件与文本证据</div>
                  <div v-for="e in s.evidence" :key="e.id" class="sub-card soft" style="margin-bottom: 6px">
                    <div class="row between wrap">
                      <span class="small strong break">{{ e.kind === 'text' ? '提交说明（文本）' : e.originalFilename }}</span>
                      <span class="row wrap" style="gap: 6px">
                        <span v-if="e.kind !== 'text'" class="tiny muted">{{ fmtBytes(e.sizeBytes) }}</span>
                        <span v-if="e.kind !== 'text' && !e.extractable" class="tag tag-warn">无法提取文本{{ e.extractError ? '：' + e.extractError : '' }}</span>
                        <a v-if="e.kind !== 'text'" class="btn btn-sm" :href="`/api/evidence/${e.id}/download`" target="_blank" rel="noopener">下载</a>
                      </span>
                    </div>
                    <div v-if="e.textPreview" class="tiny muted mt-1 pre-wrap">提取文本预览：{{ e.textPreview.slice(0, 200) }}{{ e.textPreview.length >= 200 ? '…' : '' }}</div>
                  </div>
                </div>
                <div v-if="s.aiResult" class="sub-card soft mb-2">
                  <div class="row wrap" style="gap: 6px">
                    <span class="strong small">AI 验收结果</span>
                    <span class="pill" :class="aiDecisionMeta(s.aiResult.decision).cls">{{ aiDecisionMeta(s.aiResult.decision).label }}</span>
                    <span v-if="s.aiResult.rawDecision && s.aiResult.rawDecision !== s.aiResult.decision" class="tag tag-warn">模型原判 {{ s.aiResult.rawDecision === 'pass' ? '通过' : '存疑' }}，被服务端校验修正</span>
                    <span v-if="s.modelVersion" class="tag">模型 {{ s.modelVersion }}</span>
                    <span v-if="s.aiAttempts" class="tiny muted">尝试 {{ s.aiAttempts }} 次</span>
                  </div>
                  <div class="small mt-1">{{ s.aiResult.summary }}</div>
                  <div class="criteria-list mt-2">
                    <div v-for="(cr, i) in s.aiResult.criteria" :key="i" style="padding: 6px 0; border-bottom: 1px dashed var(--line)">
                      <div class="row wrap" style="gap: 6px">
                        <span class="crit-num">{{ i + 1 }}</span>
                        <span class="small strong grow">{{ cr.criterion }}</span>
                        <span class="pill" :class="cr.met ? 'pill-green' : 'pill-red'">{{ cr.met ? '已满足' : '未满足' }}</span>
                      </div>
                      <div v-for="(ev, j) in cr.evidence ?? []" :key="j" class="tiny muted mt-1" style="padding-left: 28px">
                        证据（{{ ev.source }}）：“{{ ev.quote }}”
                      </div>
                      <div v-for="(d, j) in cr.doubts ?? []" :key="'d' + j" class="tiny mt-1" style="padding-left: 28px; color: var(--warn)">疑点：{{ d }}</div>
                    </div>
                  </div>
                  <div v-if="(s.aiResult.doubts ?? []).length > 0" class="banner banner-warn mt-2">
                    <div>
                      <div class="strong">综合疑点：</div>
                      <div v-for="(d, i) in s.aiResult.doubts" :key="i">· {{ d }}</div>
                    </div>
                  </div>
                  <div v-if="(s.aiResult.drafts ?? []).length > 0" class="tiny muted mt-1">校验备注：{{ (s.aiResult.drafts ?? []).join('；') }}</div>
                </div>
                <div v-if="s.reviewResult" class="sub-card soft">
                  <div class="row wrap" style="gap: 6px">
                    <span class="strong small">人工复核结果</span>
                    <span class="pill" :class="s.reviewResult.decision === 'close' ? 'pill-green' : 'pill-red'">{{ s.reviewResult.decision === 'close' ? '复核通过' : '退回补充' }}</span>
                    <span class="tiny muted">{{ s.reviewResult.reviewerName }} · {{ fmtDateTime(s.reviewResult.at ?? s.decidedAt, tz) }}</span>
                  </div>
                  <div v-if="s.reviewResult.note" class="small mt-1 pre-wrap">{{ s.reviewResult.note }}</div>
                </div>
                <div v-if="s.criteriaSnapshot.length > 0" class="tiny muted mt-2">本版验收标准快照：{{ s.criteriaSnapshot.map((c: string, i: number) => `${i + 1}. ${c}`).join('；') }}</div>
              </div>
            </details>
          </div>
        </div>

        <!-- extension history -->
        <div v-if="extensions.length > 0" class="card">
          <div class="card-head"><h2>延期申请记录</h2></div>
          <div class="card-body tight">
            <div v-for="x in extensions" :key="x.id" class="sub-card soft">
              <div class="row wrap" style="gap: 6px">
                <span class="strong small">{{ x.requestedByName }}</span>
                <span class="pill" :class="x.status === 'pending' ? 'pill-amber' : x.status === 'approved' ? 'pill-green' : 'pill-gray'">
                  {{ x.status === 'pending' ? '待审批' : x.status === 'approved' ? '已批准' : '已驳回' }}
                </span>
                <span class="small">申请改期至 {{ x.newDueDate }}</span>
                <span class="tiny muted">{{ fmtDateTime(x.createdAt, tz) }}</span>
              </div>
              <div class="small muted mt-1">原因：{{ x.reason }}</div>
              <div v-if="x.decidedByName" class="tiny muted mt-1">{{ x.decidedByName }} 于 {{ fmtDateTime(x.decidedAt, tz) }} 处理{{ x.decisionNote ? '：' + x.decisionNote : '' }}</div>
            </div>
          </div>
        </div>

        <!-- non-organizer approved feedback list -->
        <div v-if="!perms.canOrganize && feedbacks.length > 0" class="card">
          <div class="card-head"><h2>已确认的成员反馈</h2></div>
          <div class="card-body tight">
            <div v-for="fb in feedbacks" :key="fb.id" class="sub-card soft">
              <div class="row wrap" style="gap: 6px">
                <span class="strong small">{{ fb.authorName }}</span>
                <span class="tiny muted">{{ fmtDateTime(fb.createdAt, tz) }}</span>
              </div>
              <div class="small mt-1 pre-wrap">{{ fb.content }}</div>
            </div>
          </div>
        </div>

        <div v-if="references.length > 0" class="card">
          <div class="card-head"><h2>引用该事项的会议</h2></div>
          <div class="card-body tight">
            <div v-for="(r, i) in references" :key="i" class="sub-card">
              <div class="row between wrap">
                <router-link class="strong" :to="`/meetings/${r.meetingId}`">{{ r.meetingTitle }}</router-link>
                <span class="tiny muted">进度确认时间：{{ fmtDateTime(r.progressConfirmedAt, tz) }}</span>
              </div>
              <div class="small mt-1 pre-wrap">{{ r.summary }}</div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>事项时间线</h2></div>
          <div class="card-body">
            <div class="timeline">
              <div v-for="ev in timeline" :key="ev.id" class="tl-item">
                <div class="tl-head">
                  <span class="strong">{{ eventLabel(ev.type) }}</span>
                  <span class="tiny muted">{{ ev.actorName }} · {{ fmtDateTime(ev.createdAt, tz) }}</span>
                </div>
                <div v-if="eventDetail(ev)" class="tl-detail">{{ eventDetail(ev) }}</div>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- ============ feedback form for non-organizers (public & full) ============ -->
      <div v-if="!perms.canOrganize" class="card">
        <div class="card-head">
          <h2>我想反馈进展或提出更正</h2>
          <span class="small muted">提交后需组织者审核，未确认反馈不会外发</span>
        </div>
        <div class="card-body">
          <div class="field">
            <label class="field-label">反馈内容</label>
            <textarea v-model="fbContent" class="input" rows="2" placeholder="例如：该事项实际已完成一半，最新进展是……" />
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="field-label">建议的公开摘要（可选）</label>
              <input v-model="fbSuggested" class="input" placeholder="仅供组织者审核时参考" />
            </div>
            <div v-if="feedbackMeetings.length > 0" class="field">
              <label class="field-label">关联会议</label>
              <select v-model="fbMeetingId" class="input">
                <option value="">自动关联</option>
                <option v-for="m in feedbackMeetings" :key="m.id" :value="m.id">{{ m.title }}</option>
              </select>
            </div>
          </div>
          <button class="btn btn-primary btn-sm" :disabled="busy === 'fbSubmit'" @click="submitFeedback">提交反馈</button>
        </div>
      </div>
    </template>
  </div>
</template>
