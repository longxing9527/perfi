<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorMessage, uploadFile } from '../api.ts';
import { auth, toast } from '../store.ts';
import { fieldOriginLabel, fmtBytes, fmtDateTime, fmtMs, itemStatus, materialStatus, segMatch, todayDateStr } from '../utils.ts';
import PublishReview from '../components/PublishReview.vue';
import MeetingMinutesCard from '../components/MeetingMinutesCard.vue';

const route = useRoute();
const router = useRouter();
const meetingId = computed(() => String(route.params.id ?? ''));

const detail = ref<any>(null);
const members = ref<any[]>([]);
const loading = ref(true);
const loadError = ref('');
const uploadMinutesBusy = ref(false);
const uploadAudioBusy = ref(false);
const minutesInput = ref<HTMLInputElement | null>(null);
const audioInput = ref<HTMLInputElement | null>(null);
let timer: number | undefined;

const isOrganizer = computed(() => Boolean(detail.value?.isOrganizer));
const meeting = computed(() => detail.value?.meeting ?? {});
const participants = computed(() => detail.value?.participants ?? []);
const nonParticipantMembers = computed(() => members.value.filter((x) => !participants.value.some((p: any) => p.id === x.id)));
const tz = computed(() => detail.value?.timezone ?? auth.org?.timezone);
const materials = computed<any[]>(() => detail.value?.materials ?? []);
const refs = computed<any[]>(() => detail.value?.refs ?? []);
const candidates = computed<any[]>(() => detail.value?.candidates ?? []);
const drafts = computed(() => candidates.value.filter((c) => c.status === 'draft'));
const publishedCandidates = computed(() => candidates.value.filter((c) => c.status === 'published'));
const closedCandidates = computed(() => candidates.value.filter((c) => c.status === 'discarded'));
const publishedItems = computed<any[]>(() => detail.value?.publishedItems ?? []);
const extractionRuns = computed<any[]>(() => detail.value?.extractionRuns ?? []);

const audioMaterialIds = computed(() => new Set(materials.value.filter((m) => m.kind === 'audio').map((m) => m.id)));
const audioSegments = computed<any[]>(() => (detail.value?.segments ?? []).filter((s: any) => audioMaterialIds.value.has(s.materialId)));
const speakerGroups = computed(() => {
  const map = new Map<string, { key: string; materialId: string; speakerKey: string; label: string; count: number; names: string[] }>();
  for (const s of audioSegments.value) {
    const k = `${s.materialId}|${s.speakerKey}`;
    let g = map.get(k);
    if (!g) {
      g = { key: k, materialId: s.materialId, speakerKey: s.speakerKey, label: s.speakerLabel || s.speakerKey, count: 0, names: [] };
      map.set(k, g);
    }
    g.count += 1;
    const nm = s.displayName || (s.matchStatus === 'uncertain' && s.suggestedName ? `可能是 ${s.suggestedName}` : '');
    if (nm && !g.names.includes(nm)) g.names.push(nm);
  }
  return [...map.values()];
});

const hasPendingWork = computed(() => {
  if (!detail.value) return false;
  if (materials.value.some((m) => ['pending', 'processing', 'retrying'].includes(m.status))) return true;
  return extractionRuns.value.some((r) => ['pending', 'running'].includes(r.status));
});

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    detail.value = await api(`/meetings/${meetingId.value}`);
    loadError.value = '';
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

async function onMinutesPicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  uploadMinutesBusy.value = true;
  try {
    await uploadFile(`/meetings/${meetingId.value}/materials/minutes`, file);
    toast('纪要已上传，正在分段并提取候选事项');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    uploadMinutesBusy.value = false;
    input.value = '';
  }
}

async function onAudioPicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  uploadAudioBusy.value = true;
  try {
    await uploadFile(`/meetings/${meetingId.value}/materials/audio`, file);
    toast('录音已上传，转写任务已进入队列');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    uploadAudioBusy.value = false;
    input.value = '';
  }
}

const deletingMeeting = ref(false);

async function deleteCurrentMeeting() {
  if (deletingMeeting.value) return;
  const m = meeting.value;
  if (publishedItems.value.length > 0) {
    toast(`该会议已关联 ${publishedItems.value.length} 条督办事项，不能直接删除。请先处理对应督办事项，或保留会议作为来源记录。`, 'error');
    return;
  }
  const okGo = window.confirm(
    `确认删除会议「${m.title}」？\n\n将一并删除该会议的议题、参会记录、上传的录音/纪要文件、转写片段、草稿候选及相关通知，且不可恢复。其他会议的事项和引用不受影响。`,
  );
  if (!okGo) return;
  deletingMeeting.value = true;
  try {
    await api(`/meetings/${m.id}`, { method: 'DELETE' });
    toast('会议已删除');
    await router.push('/meetings');
  } catch (e) {
    toast(errorMessage(e), 'error');
    deletingMeeting.value = false;
  }
}

async function retryTranscription(materialId: string) {
  try {
    await api(`/materials/${materialId}/retry-transcription`, { method: 'POST', body: {} });
    toast('已重新开始转写');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function retryExtraction(materialId: string) {
  try {
    await api(`/materials/${materialId}/retry-extraction`, { method: 'POST', body: {} });
    toast('已重新提交提取任务');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

// ---------- segments ----------
const segEdit = reactive({ id: '', mode: 'user', userId: '', name: '' });
const batchChoice = reactive<Record<string, string>>({});
const splitState = reactive({ id: '', atMs: 0, textOffset: 0 });
const textEdit = reactive({ id: '', text: '', busy: false });

function segName(s: any): string {
  if (s.displayName) return s.displayName;
  if (s.matchStatus === 'uncertain' && s.suggestedName) return `可能是 ${s.suggestedName}`;
  if (s.matchStatus === 'overlap') return `${s.speakerLabel || s.speakerKey}（多人重叠）`;
  return s.speakerLabel || s.speakerKey;
}

function confidenceText(v: any): string {
  const n = Number(v ?? 0);
  if (!n) return '';
  return `置信度 ${(n * 100).toFixed(0)}%`;
}

function startSegEdit(s: any) {
  if (segEdit.id === s.id) {
    segEdit.id = '';
    return;
  }
  segEdit.id = s.id;
  segEdit.mode = s.assignedUserId ? 'user' : s.displayName ? 'name' : 'user';
  segEdit.userId = s.assignedUserId ?? '';
  segEdit.name = s.displayName && !s.assignedUserId ? s.displayName : '';
  splitState.id = '';
  textEdit.id = '';
}

function applySegEdit(s: any) {
  const body: Record<string, unknown> = {};
  if (segEdit.mode === 'clear') {
    body.clear = true;
  } else if (segEdit.mode === 'name') {
    if (!segEdit.name.trim()) {
      toast('请输入要标注的姓名', 'error');
      return;
    }
    body.displayName = segEdit.name.trim();
  } else {
    if (!segEdit.userId) {
      toast('请选择成员，或改为自定义姓名/清除标注', 'error');
      return;
    }
    body.userId = segEdit.userId;
  }
  void (async () => {
    try {
      const res = await api(`/segments/${s.id}/rename`, { method: 'POST', body });
      Object.assign(s, res.segment);
      segEdit.id = '';
      const affected = res.affectedCandidates ?? [];
      toast(affected.length > 0 ? `已更新发言人标注；重新核查了 ${affected.length} 条草稿候选（已发布事项不自动改派）` : '已更新发言人标注（仅作用于本次会议）');
      await load(true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  })();
}

function startSplit(s: any) {
  if (splitState.id === s.id) {
    splitState.id = '';
    return;
  }
  splitState.id = s.id;
  splitState.atMs = Math.round(((Number(s.startMs) + Number(s.endMs)) / 2));
  splitState.textOffset = Math.floor(s.text.length / 2);
  segEdit.id = '';
  textEdit.id = '';
}

function startTextEdit(s: any) {
  if (textEdit.id === s.id) {
    textEdit.id = '';
    return;
  }
  textEdit.id = s.id;
  textEdit.text = s.text;
  textEdit.busy = false;
  segEdit.id = '';
  splitState.id = '';
}

async function applyTextEdit(s: any) {
  if (textEdit.busy) return;
  const next = textEdit.text.replace(/\r\n/g, '\n').trim();
  if (!next) {
    toast('片段文字不能为空', 'error');
    return;
  }
  textEdit.busy = true;
  try {
    const res = await api(`/segments/${s.id}/text`, { method: 'POST', body: { text: next } });
    Object.assign(s, res.segment);
    textEdit.id = '';
    toast(res.segment.textEdited ? '已保存校对文字；后续提取事项会使用新文字' : '已保存文字');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    textEdit.busy = false;
  }
}

function restoreOriginalInEditor(s: any) {
  if (s.originalText != null) textEdit.text = s.originalText;
}

function applySplit(s: any) {
  void (async () => {
    try {
      const res = await api(`/segments/${s.id}/split`, { method: 'POST', body: { atMs: splitState.atMs, textOffset: splitState.textOffset } });
      splitState.id = '';
      const affected = res.affectedCandidates ?? [];
      toast(affected.length > 0 ? `片段已拆分；重新核查了 ${affected.length} 条草稿候选` : '片段已拆分为两段');
      await load(true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  })();
}

function applyBatch(g: { key: string; materialId: string; speakerKey: string }) {
  const val = batchChoice[g.key] ?? '';
  if (!val) {
    toast('请先选择要批量标注的成员或操作', 'error');
    return;
  }
  const body: Record<string, unknown> = { speakerKey: g.speakerKey, materialId: g.materialId };
  if (val === 'clear') body.clear = true;
  else if (val.startsWith('u:')) body.userId = val.slice(2);
  else if (val.startsWith('name:')) body.displayName = val.slice(5);
  void (async () => {
    try {
      const res = await api(`/meetings/${meetingId.value}/segments/batch-rename`, { method: 'POST', body });
      batchChoice[g.key] = '';
      const affected = res.affectedCandidates ?? [];
      toast(`已批量更新 ${res.updated ?? 0} 个片段${affected.length > 0 ? `；重新核查了 ${affected.length} 条草稿候选` : ''}`);
      await load(true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  })();
}

// ---------- candidates ----------
const reviewCandidate = ref<any>(null);
const manualOpen = ref(false);
const manualBusy = ref(false);
const manualError = ref('');
const manual = reactive({ title: '', requirement: '', ownerUserId: '', dueDate: '', criteriaText: '', publicSummary: '' });
const manualQuotes = ref<{ segmentId: string; quote: string; label: string; checked: boolean }[]>([]);
const mergeTarget = reactive<Record<string, string>>({});
const lastPublished = ref<{ itemId: string; idempotent: boolean } | null>(null);

function src(c: any, field: string): { label: string; cls: string } {
  const origin = c.fieldSources?.[field]?.origin;
  const label = origin === 'original' ? '原文' : origin === 'manual' ? '人工' : origin === 'ai' ? 'AI 补充' : fieldOriginLabel(origin);
  const cls = origin === 'original' ? 'tag-ok' : origin === 'manual' ? 'tag-manual' : 'tag-ai';
  return { label, cls };
}

function onCandidateUpdated(updated: any) {
  const idx = candidates.value.findIndex((c) => c.id === updated.id);
  if (idx >= 0) candidates.value[idx] = updated;
}

async function onPublished(res: { itemId: string; idempotent: boolean }) {
  reviewCandidate.value = null;
  lastPublished.value = res;
  toast(res.idempotent ? '该候选事项此前已发布，未重复派发' : '事项已发布并派发通知');
  await load(true);
}

function discardCandidate(c: any) {
  if (!window.confirm(`确认忽略候选事项「${c.title}」？忽略后不会发布。`)) return;
  void (async () => {
    try {
      await api(`/candidates/${c.id}/discard`, { method: 'POST', body: { reason: '' } });
      toast('已忽略该候选事项');
      await load(true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  })();
}

function mergeInto(primary: any) {
  const secondaryId = mergeTarget[primary.id];
  if (!secondaryId) {
    toast('请先选择要合并进来的另一条候选事项', 'error');
    return;
  }
  if (!window.confirm('合并后，被合并的候选事项将变为已忽略，内容并入当前候选。继续？')) return;
  void (async () => {
    try {
      await api(`/meetings/${meetingId.value}/candidates/merge`, { method: 'POST', body: { primaryId: primary.id, secondaryId } });
      mergeTarget[primary.id] = '';
      toast('候选事项已合并');
      await load(true);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  })();
}

function openManual() {
  manualError.value = '';
  manual.title = '';
  manual.requirement = '';
  manual.ownerUserId = '';
  manual.dueDate = todayDateStr(tz.value);
  manual.criteriaText = '';
  manual.publicSummary = '';
  manualQuotes.value = audioSegments.value.slice(0, 40).map((s: any) => ({
    segmentId: s.id,
    quote: s.text.slice(0, 300),
    label: `[${segName(s)}] ${s.text.slice(0, 70)}${s.text.length > 70 ? '…' : ''}`,
    checked: false,
  }));
  manualOpen.value = true;
}

async function createManual() {
  manualError.value = '';
  const criteria = manual.criteriaText.split('\n').map((x) => x.trim()).filter(Boolean);
  if (!manual.title.trim() || !manual.requirement.trim() || !manual.ownerUserId || !manual.dueDate || criteria.length === 0) {
    manualError.value = '请填写标题、要求、负责人、截止日期和至少一条验收标准（每行一条）';
    return;
  }
  manualBusy.value = true;
  try {
    const sourceQuotes = manualQuotes.value.filter((q) => q.checked).map((q) => ({ quote: q.quote, segmentId: q.segmentId }));
    await api(`/meetings/${meetingId.value}/candidates`, {
      method: 'POST',
      body: {
        title: manual.title.trim(),
        requirement: manual.requirement.trim(),
        ownerUserId: manual.ownerUserId,
        dueDate: manual.dueDate,
        acceptanceCriteria: criteria,
        publicSummary: manual.publicSummary.trim(),
        sourceQuotes,
      },
    });
    manualOpen.value = false;
    toast('已手工添加候选事项，请继续核对发布');
    await load(true);
  } catch (e) {
    manualError.value = errorMessage(e);
  } finally {
    manualBusy.value = false;
  }
}

// ---------- refs ----------
const refOpen = ref(false);
const refLoading = ref(false);
const refList = ref<any[]>([]);
const refSelected = ref<any>(null);
const refSummary = ref('');
const refBusy = ref(false);

async function openRefModal() {
  refOpen.value = true;
  refSelected.value = null;
  refSummary.value = '';
  refLoading.value = true;
  try {
    const res = await api(`/meetings/${meetingId.value}/ref-candidates`);
    refList.value = res.items ?? [];
  } catch (e) {
    toast(errorMessage(e), 'error');
    refList.value = [];
  } finally {
    refLoading.value = false;
  }
}

function selectRefItem(it: any) {
  refSelected.value = it;
  refSummary.value = it.publicSummary ?? '';
}

async function confirmRef() {
  if (!refSelected.value) return;
  refBusy.value = true;
  try {
    const summaryChanged = refSummary.value.trim() !== String(refSelected.value.publicSummary ?? '').trim();
    await api(`/meetings/${meetingId.value}/refs`, {
      method: 'POST',
      body: { itemId: refSelected.value.id, summary: summaryChanged ? refSummary.value.trim() : undefined },
    });
    refOpen.value = false;
    toast(summaryChanged ? '已引用事项并确认新的公开摘要版本' : '已引用事项（沿用公开摘要与进度确认时间）');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    refBusy.value = false;
  }
}

onMounted(() => {
  void load();
  void loadMembers();
  timer = window.setInterval(() => {
    if (hasPendingWork.value) void load(true);
  }, 4000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div>
    <div class="mb-2">
      <button class="btn btn-sm btn-ghost" @click="router.push('/meetings')">‹ 返回会议列表</button>
    </div>

    <div v-if="loading" class="loading">正在加载会议…</div>
    <div v-else-if="loadError" class="card">
      <div class="empty">
        <strong>无法查看该会议</strong>
        {{ loadError }}
        <div class="mt-2"><button class="btn btn-sm" @click="router.push('/meetings')">返回会议列表</button></div>
      </div>
    </div>

    <template v-else-if="detail">
      <div class="card mb-2">
        <div class="card-body">
          <div class="row between top wrap">
            <div class="grow">
              <div class="row wrap" style="gap: 8px">
                <h1>{{ meeting.title }}</h1>
                <span class="pill" :class="isOrganizer ? 'pill-blue' : 'pill-gray'">{{ isOrganizer ? '我是组织者' : '我是参会人' }}</span>
              </div>
              <div class="item-meta mt-1">
                <span>会议时间：{{ fmtDateTime(meeting.startedAt, tz) }}</span>
                <span>组织者：{{ meeting.organizer?.displayName }}</span>
                <span v-if="meeting.teamName">团队：{{ meeting.teamName }}</span>
                <span v-if="meeting.seriesName">系列：{{ meeting.seriesName }}</span>
                <span>时区：{{ tz }}</span>
              </div>
            </div>
            <div v-if="isOrganizer" class="btn-group">
              <button class="btn btn-primary" :disabled="uploadMinutesBusy" @click="minutesInput?.click()">
                {{ uploadMinutesBusy ? '上传中…' : '上传文字纪要' }}
              </button>
              <button class="btn" :disabled="uploadAudioBusy" @click="audioInput?.click()">
                {{ uploadAudioBusy ? '上传中…' : '上传会议录音' }}
              </button>
              <button class="btn btn-danger" :disabled="deletingMeeting" title="永久删除本会议及其录音、转写与草稿候选" @click="deleteCurrentMeeting">
                {{ deletingMeeting ? '删除中…' : '删除会议' }}
              </button>
              <input ref="minutesInput" type="file" accept=".txt,.docx" style="display: none" @change="onMinutesPicked" />
              <input
                ref="audioInput"
                type="file"
                accept=".wav,.mp3,.m4a,.mp4,.aac,.ogg,.oga,.opus,.flac,.wma,.webm,.amr,.3gp,.aiff,.aif,audio/*"
                style="display: none"
                @change="onAudioPicked"
              />
            </div>
          </div>

          <div class="divider"></div>
          <div class="form-grid">
            <div>
              <div class="section-title">会议议题</div>
              <div v-if="(detail.agendas ?? []).length === 0" class="small muted">未填写议题</div>
              <div v-for="a in detail.agendas" :key="a.id" class="mb-1">
                <div class="strong small">{{ a.position + 1 }}. {{ a.title }}</div>
                <div v-if="a.content" class="small muted pre-wrap">{{ a.content }}</div>
              </div>
            </div>
            <div>
              <div class="section-title">参会人</div>
              <div class="row wrap" style="gap: 6px">
                <span v-for="p in participants" :key="p.id" class="tag" :title="p.hasVoiceprint ? '已登记声纹' : '未登记声纹'">
                  {{ p.displayName }}<span v-if="p.hasVoiceprint" style="color: var(--ok)"> · 声纹</span>
                </span>
              </div>
              <div class="hint">仅参会人与组织者可见完整纪要、录音与转写片段；参会人默认只能看到已发布事项的公开摘要与进度确认时间。</div>
            </div>
          </div>
          <div v-if="!isOrganizer" class="banner banner-info mt-2">
            你以参会人身份查看本会议：可查看纪要资料与转写片段，但不能修改发言人标注、候选事项或录音；已发布事项仅显示公开摘要与进度确认时间。
          </div>
        </div>
      </div>

      <!-- materials -->
      <div class="card">
        <div class="card-head">
          <h2>资料与录音</h2>
          <span class="small muted">文字纪要：TXT/DOCX；录音：WAV/MP3/M4A/AAC/OGG/OPUS/FLAC/WMA/AMR/WebM 等（MP4 提取音轨）</span>
        </div>
        <div class="card-body tight">
          <div v-if="materials.length === 0" class="empty">
            <strong>还没有上传资料</strong>
            <template v-if="isOrganizer">上传文字纪要（如会议记录、纪要文档）或会议录音后，Perfi 会自动分段并提取候选督办事项。</template>
            <template v-else>组织者尚未上传纪要或录音。</template>
          </div>
          <div v-for="mt in materials" :key="mt.id" class="sub-card">
            <div class="row between top wrap">
              <div class="grow" style="min-width: 0">
                <div class="row wrap" style="gap: 6px">
                  <span class="strong break">{{ mt.originalFilename }}</span>
                  <span class="pill" :class="materialStatus(mt.status).cls">{{ materialStatus(mt.status).label }}</span>
                  <span class="tag">{{ mt.kind === 'audio' ? '录音' : '文字纪要' }}</span>
                  <span class="tiny muted">{{ fmtBytes(mt.sizeBytes) }}</span>
                  <span v-if="mt.kind === 'audio' && mt.durationMs" class="tiny muted">时长 {{ fmtMs(mt.durationMs) }}</span>
                </div>
                <div class="tiny muted mt-1">
                  上传人：{{ mt.uploadedByName }} · {{ fmtDateTime(mt.createdAt, tz) }}
                  <span v-if="mt.engine || mt.provider"> · 引擎：{{ mt.engine || mt.provider }}</span>
                  <span v-if="mt.queuePosition"> · 队列第 {{ mt.queuePosition }} 位</span>
                </div>
                <div v-if="mt.kind === 'audio' && ['pending', 'processing', 'retrying'].includes(mt.status)" class="mt-1" style="max-width: 460px">
                  <div class="progress">
                    <div class="progress-bar" :class="mt.status === 'retrying' ? 'warn' : ''" :style="`width: ${Math.max(4, Number(mt.progress ?? 0))}%`"></div>
                  </div>
                  <div class="tiny muted mt-1">
                    {{ mt.status === 'retrying' ? '转写失败正在重试' : mt.status === 'pending' ? '等待转写' : '正在转写' }} · {{ mt.progress ?? 0 }}%
                    <span v-if="mt.errorMessage"> · {{ mt.errorMessage }}</span>
                  </div>
                </div>
                <div v-if="mt.status === 'failed' && mt.errorMessage" class="banner banner-danger mt-1">{{ mt.errorMessage }}</div>
              </div>
              <div class="btn-group">
                <a class="btn btn-sm" :href="`/api/materials/${mt.id}/file?download=1`" target="_blank" rel="noopener">下载</a>
                <button
                  v-if="isOrganizer && mt.kind === 'audio' && ['failed', 'ready'].includes(mt.status)"
                  class="btn btn-sm"
                  @click="retryTranscription(mt.id)"
                >
                  {{ mt.status === 'failed' ? '重试转写' : '重新转写' }}
                </button>
                <button
                  v-if="isOrganizer && mt.status === 'ready' && !extractionRuns.some((r) => r.materialId === mt.id && ['pending', 'running'].includes(r.status))"
                  class="btn btn-sm"
                  @click="retryExtraction(mt.id)"
                >
                  重新提取事项
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- standard meeting minutes -->
      <MeetingMinutesCard :meeting-id="meetingId" :is-organizer="isOrganizer" :timezone="tz" />

      <!-- transcript proofreading -->
      <div class="card">
        <div class="card-head">
          <h2>转写片段校对</h2>
          <span class="small muted">{{ audioSegments.length }} 个录音片段</span>
        </div>
        <div class="card-body">
          <div v-if="audioSegments.length === 0" class="empty" style="padding: 18px">
            <strong>暂无录音转写片段</strong>
            上传会议录音并完成转写后，可在这里编辑文字、校对发言人标注、批量改名或拆分片段。
          </div>
          <template v-else>
            <div v-if="isOrganizer" class="banner banner-info mb-2">
              文字编辑、发言人改名或拆分片段只作用于本次会议，不会修改其他会议的记录；修改文字后点击「重新提取事项」可按新文字提取候选，已生成的候选与已发布事项不会被自动改写（点击「重新转写」会覆盖全部人工校对）。
            </div>
            <div v-if="isOrganizer && speakerGroups.length > 0" class="sub-card soft mb-2">
              <div class="section-title">批量标注发言人</div>
              <div v-for="g in speakerGroups" :key="g.key" class="inline-form" style="margin-bottom: 8px">
                <div style="min-width: 200px; flex: 1">
                  <div class="strong small">{{ g.label }} <span class="muted">· {{ g.count }} 段</span></div>
                  <div class="tiny muted">{{ g.names.length > 0 ? '当前：' + g.names.join('、') : '未标注发言人' }}</div>
                </div>
                <select v-model="batchChoice[g.key]" class="input input-sm" style="max-width: 190px">
                  <option value="">选择批量操作…</option>
                  <optgroup label="标注为成员">
                    <option v-for="m in members" :key="m.id" :value="'u:' + m.id">{{ m.displayName }}</option>
                  </optgroup>
                  <option value="clear">清除标注</option>
                </select>
                <button class="btn btn-sm" @click="applyBatch(g)">应用</button>
              </div>
              <div class="tiny muted">批量操作会覆盖该发言人在本资料中的全部片段标注。</div>
            </div>

            <div v-for="s in audioSegments" :key="s.id" class="seg">
              <div class="seg-head">
                <span class="seg-time">{{ fmtMs(s.startMs) }} – {{ fmtMs(s.endMs) }}</span>
                <span class="strong">{{ segName(s) }}</span>
                <span class="pill" :class="segMatch(s.matchStatus).cls">{{ segMatch(s.matchStatus).label }}</span>
                <span v-if="s.matchConfidence" class="tiny muted">{{ confidenceText(s.matchConfidence) }}</span>
                <span v-if="!s.solo" class="tag tag-warn">多人重叠，不自动匹配</span>
                <span v-if="s.textEdited" class="pill pill-blue" title="文字经过人工校对">已校对</span>
                <span class="tiny muted">#{{ s.seq }}</span>
                <span class="grow"></span>
                <template v-if="isOrganizer && s.editable">
                  <button class="btn btn-sm btn-ghost" @click="startTextEdit(s)">{{ textEdit.id === s.id ? '收起' : '编辑文字' }}</button>
                  <button class="btn btn-sm btn-ghost" @click="startSegEdit(s)">{{ segEdit.id === s.id ? '收起' : '改名' }}</button>
                  <button class="btn btn-sm btn-ghost" @click="startSplit(s)">{{ splitState.id === s.id ? '收起' : '拆分' }}</button>
                </template>
              </div>
              <div class="seg-text">{{ s.text }}</div>
              <div v-if="s.textEdited" class="tiny muted mt-1">识别原文：{{ s.originalText }}</div>

              <div v-if="isOrganizer && textEdit.id === s.id" class="sub-card soft mt-1">
                <label class="field-label">校对片段文字</label>
                <textarea
                  v-model="textEdit.text"
                  class="input"
                  rows="3"
                  maxlength="10000"
                  placeholder="请输入修正后的转写文字"
                  @keyup.meta.enter="applyTextEdit(s)"
                  @keyup.ctrl.enter="applyTextEdit(s)"
                ></textarea>
                <div class="inline-form mt-1">
                  <button class="btn btn-sm btn-primary" :disabled="textEdit.busy || !textEdit.text.trim()" @click="applyTextEdit(s)">
                    {{ textEdit.busy ? '保存中…' : '保存文字' }}
                  </button>
                  <button
                    v-if="s.textEdited"
                    type="button"
                    class="btn btn-sm"
                    title="将编辑框内容恢复为首次识别的原文，需再点保存生效"
                    @click="restoreOriginalInEditor(s)"
                  >恢复识别原文</button>
                  <button type="button" class="btn btn-sm btn-ghost" :disabled="textEdit.busy" @click="textEdit.id = ''">取消</button>
                  <span class="tiny muted grow">{{ textEdit.text.length }} / 10000 字 · 支持 Ctrl/⌘ + Enter 快捷保存</span>
                </div>
              </div>

              <div v-if="isOrganizer && segEdit.id === s.id" class="sub-card soft mt-1">
                <div class="inline-form">
                  <select v-model="segEdit.mode" class="input input-sm" style="max-width: 150px">
                    <option value="user">标注为成员</option>
                    <option value="name">自定义姓名</option>
                    <option value="clear">清除标注</option>
                  </select>
                  <select v-if="segEdit.mode === 'user'" v-model="segEdit.userId" class="input input-sm" style="max-width: 200px">
                    <option value="">请选择成员</option>
                    <option v-for="p in participants" :key="p.id" :value="p.id">{{ p.displayName }}（参会人）</option>
                    <option v-for="m in nonParticipantMembers" :key="m.id" :value="m.id">{{ m.displayName }}</option>
                  </select>
                  <input v-if="segEdit.mode === 'name'" v-model="segEdit.name" class="input input-sm" style="max-width: 200px" maxlength="40" placeholder="显示姓名，如：外部嘉宾 王工" />
                  <button class="btn btn-sm btn-primary" @click="applySegEdit(s)">保存标注</button>
                  <button class="btn btn-sm btn-ghost" @click="segEdit.id = ''">取消</button>
                </div>
                <div class="tiny muted mt-1">标注仅影响本会议；若该片段为重叠多人语音，标注为成员后会按单人片段处理。</div>
              </div>

              <div v-if="isOrganizer && splitState.id === s.id" class="sub-card soft mt-1">
                <div class="inline-form">
                  <div>
                    <label class="field-label">切分时间点（毫秒）</label>
                    <input v-model.number="splitState.atMs" class="input input-sm" type="number" :min="s.startMs + 1" :max="s.endMs - 1" style="width: 130px" />
                  </div>
                  <div>
                    <label class="field-label">文字切分位置（字符）</label>
                    <input v-model.number="splitState.textOffset" class="input input-sm" type="number" min="0" :max="s.text.length" style="width: 130px" />
                  </div>
                  <button class="btn btn-sm btn-primary" @click="applySplit(s)">确认拆分</button>
                  <button class="btn btn-sm btn-ghost" @click="splitState.id = ''">取消</button>
                </div>
                <div class="tiny muted mt-1">拆分会生成两个片段并重新编号，可用于区分同一段语音中的不同发言人；拆分后请分别为两段标注发言人。</div>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- candidates (organizer only) -->
      <div v-if="isOrganizer" class="card">
        <div class="card-head">
          <h2>候选事项 <span class="pill pill-amber">{{ drafts.length }} 条待核对</span></h2>
          <div class="btn-group">
            <button class="btn btn-sm" @click="openManual">手工补项</button>
            <button class="btn btn-sm btn-ghost" @click="load(true)">刷新</button>
          </div>
        </div>
        <div class="card-body">
          <div v-if="extractionRuns.length > 0" class="mb-2">
            <div v-for="r in extractionRuns.slice(0, 4)" :key="r.id" class="banner mb-1" :class="r.status === 'failed' ? 'banner-danger' : ['pending', 'running'].includes(r.status) ? 'banner-info' : 'banner-ok'">
              <div>
                <span class="strong">
                  {{ r.status === 'failed' ? '提取失败' : r.status === 'done' ? '提取完成' : r.status === 'running' ? '正在提取候选事项…' : '提取任务排队中…' }}
                </span>
                <span v-if="r.provider"> · 模型 {{ r.provider }}</span>
                <span class="tiny"> · {{ fmtDateTime(r.createdAt, tz) }}</span>
                <span v-if="r.errorMessage">：{{ r.errorMessage }}</span>
              </div>
            </div>
          </div>

          <div v-if="lastPublished" class="banner banner-ok mb-2">
            <div class="row between wrap grow">
              <span>{{ lastPublished.idempotent ? '该候选此前已发布，未重复派发通知。' : '事项已发布并派发通知。' }}</span>
              <router-link class="btn btn-sm" :to="`/items/${lastPublished.itemId}`">查看事项详情</router-link>
            </div>
          </div>

          <div v-if="drafts.length === 0" class="empty" style="padding: 18px">
            <strong>暂无待核对的候选事项</strong>
            <template v-if="materials.length === 0">上传纪要或录音后，AI 会自动提取；也可以点击「手工补项」直接添加。</template>
            <template v-else-if="extractionRuns.some((r) => ['pending', 'running'].includes(r.status))">正在提取中，请稍候…</template>
            <template v-else>已处理的候选均已发布或忽略；如需补充遗漏事项，可点击「手工补项」。</template>
          </div>

          <div v-for="c in drafts" :key="c.id" class="sub-card">
            <div class="row between top wrap">
              <div class="grow" style="min-width: 0">
                <div class="row wrap" style="gap: 6px">
                  <span class="strong">{{ c.title }}</span>
                  <span class="tag" :class="src(c, 'title').cls">{{ src(c, 'title').label }}</span>
                  <span v-if="c.ownerAmbiguous" class="tag tag-warn">负责人重名/多名候选</span>
                  <span v-if="c.dueRelative" class="tag tag-warn">相对日期换算</span>
                  <span v-if="!c.valid" class="pill pill-red">待补全</span>
                </div>
                <div class="small mt-1 pre-wrap">{{ c.requirement }}</div>
                <div class="kv mt-2">
                  <div class="k">负责人</div>
                  <div>
                    <template v-if="c.ownerUserId">
                      <span class="strong">{{ c.ownerName }}</span>
                      <span class="tag" :class="src(c, 'owner').cls" style="margin-left: 4px">{{ src(c, 'owner').label }}</span>
                    </template>
                    <span v-else class="pill pill-red">未明确负责人</span>
                    <div v-if="c.ownerNote" class="tiny muted">{{ c.ownerNote }}</div>
                    <div v-if="c.ownerWarning" class="tiny" style="color: var(--warn)">{{ c.ownerWarning }}</div>
                  </div>
                  <div class="k">截止日期</div>
                  <div>
                    <span class="strong">{{ c.dueDate || '未填写' }}</span>
                    <span class="tag" :class="src(c, 'due_date').cls" style="margin-left: 4px">{{ src(c, 'due_date').label }}</span>
                    <span v-if="c.dueRaw" class="tiny muted"> · 原文“{{ c.dueRaw }}”</span>
                  </div>
                  <div class="k">验收标准</div>
                  <div>
                    <span class="tag" :class="src(c, 'acceptance_criteria').cls">{{ src(c, 'acceptance_criteria').label }}</span>
                    <ol class="criteria-list mt-1">
                      <li v-for="(cr, i) in c.acceptanceCriteria" :key="i">
                        <span class="crit-num">{{ i + 1 }}</span>
                        <span class="small">{{ cr }}</span>
                      </li>
                    </ol>
                  </div>
                </div>
                <div v-if="(c.sourceQuotes ?? []).length > 0" class="mt-2">
                  <div class="tiny muted mb-1">原文出处</div>
                  <div v-for="(q, i) in c.sourceQuotes.slice(0, 2)" :key="i" class="quote small">“{{ q.quote }}”</div>
                </div>
                <div v-if="(c.validationErrors ?? []).length > 0" class="banner banner-warn mt-2">
                  <div>
                    <div class="strong">发布前需要补全：</div>
                    <div v-for="(er, i) in c.validationErrors" :key="i">· {{ er.message }}</div>
                  </div>
                </div>
              </div>
              <div class="col" style="align-items: stretch; min-width: 150px">
                <button class="btn btn-primary" @click="reviewCandidate = c">核对并发布</button>
                <button class="btn btn-sm" @click="discardCandidate(c)">忽略</button>
              </div>
            </div>
            <div v-if="drafts.length > 1" class="inline-form mt-2">
              <span class="tiny muted">合并重复候选：</span>
              <select v-model="mergeTarget[c.id]" class="input input-sm" style="max-width: 240px">
                <option value="">选择要并入本条的其他候选…</option>
                <option v-for="o in drafts.filter((x) => x.id !== c.id)" :key="o.id" :value="o.id">{{ o.title }}</option>
              </select>
              <button class="btn btn-sm" @click="mergeInto(c)">并入当前候选</button>
            </div>
          </div>

          <template v-if="publishedCandidates.length > 0">
            <div class="divider"></div>
            <div class="section-title">已发布候选（{{ publishedCandidates.length }}）</div>
            <div v-for="c in publishedCandidates" :key="c.id" class="sub-card soft">
              <div class="row between wrap">
                <div>
                  <span class="strong">{{ c.title }}</span>
                  <span class="pill pill-green" style="margin-left: 6px">已发布</span>
                  <span class="tiny muted"> · 负责人 {{ c.ownerName || '-' }} · 期限 {{ c.dueDate }}</span>
                </div>
                <router-link v-if="c.publishedItemId" class="btn btn-sm" :to="`/items/${c.publishedItemId}`">查看事项</router-link>
              </div>
            </div>
          </template>

          <template v-if="closedCandidates.length > 0">
            <div class="divider"></div>
            <div class="section-title">已忽略 / 已合并（{{ closedCandidates.length }}）</div>
            <div v-for="c in closedCandidates" :key="c.id" class="small muted mb-1">
              <span class="dim">{{ c.title }}</span>
              <span v-if="c.mergedInto" class="tag" style="margin-left: 6px">已合并到其他候选</span>
              <span v-else class="tag" style="margin-left: 6px">已忽略</span>
            </div>
          </template>
        </div>
      </div>

      <!-- cross-meeting refs -->
      <div class="card">
        <div class="card-head">
          <h2>跨会引用 <span v-if="refs.length > 0" class="pill pill-purple">{{ refs.length }}</span></h2>
          <button v-if="isOrganizer" class="btn btn-sm" @click="openRefModal">引用往期事项</button>
        </div>
        <div class="card-body">
          <div v-if="refs.length === 0" class="empty" style="padding: 18px">
            <strong>本次会议尚未引用往期督办事项</strong>
            <template v-if="isOrganizer">在上次会议或同一会议系列中仍未办结的事项，可引用到本次会议回顾；引用时会确认公开摘要与进度时间。</template>
            <template v-else>暂无跨会引用事项。</template>
          </div>
          <div v-for="r in refs" :key="r.id" class="sub-card">
            <div class="row between wrap">
              <div class="grow" style="min-width: 0">
                <div class="row wrap" style="gap: 6px">
                  <router-link class="strong" :to="`/items/${r.itemId}`">{{ r.itemTitle }}</router-link>
                  <span class="pill" :class="itemStatus(r.itemStatus).cls">{{ itemStatus(r.itemStatus).label }}</span>
                  <span v-if="r.sourceMeetingTitle" class="tag">来源会议：{{ r.sourceMeetingTitle }}</span>
                </div>
                <div class="small mt-1 pre-wrap">{{ r.summary }}</div>
                <div class="tiny muted mt-1">进度确认时间：{{ fmtDateTime(r.progressConfirmedAt, tz) }} · 引用时间：{{ fmtDateTime(r.createdAt, tz) }}</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- published items -->
      <div class="card">
        <div class="card-head">
          <h2>已发布事项 <span v-if="publishedItems.length > 0" class="pill pill-blue">{{ publishedItems.length }}</span></h2>
          <span class="small muted">参会人仅能看到公开摘要与进度确认时间</span>
        </div>
        <div class="card-body tight">
          <div v-if="publishedItems.length === 0" class="empty" style="padding: 18px">
            <strong>本会议暂无已发布事项</strong>
            <template v-if="isOrganizer">核对候选事项并发布后，事项会出现在这里并进入督办。</template>
          </div>
          <div v-for="it in publishedItems" :key="it.id" class="item-row" @click="router.push(`/items/${it.id}`)">
            <div class="grow" style="min-width: 0">
              <div class="row wrap" style="gap: 6px">
                <span class="item-title">{{ it.title }}</span>
                <span class="pill" :class="itemStatus(it.status).cls">{{ itemStatus(it.status).label }}</span>
                <span v-if="it.canViewFull === false" class="tag">仅公开摘要</span>
                <span v-if="it.overdue" class="pill pill-red">已逾期</span>
                <span v-if="it.blocked" class="pill pill-red">受阻</span>
              </div>
              <div v-if="it.canViewFull" class="item-meta">
                <span>负责人：{{ it.ownerName }}</span>
                <span>期限：{{ it.dueDate }}</span>
                <span>复核人：{{ it.reviewerName || it.organizerName }}</span>
                <span>进度确认：{{ fmtDateTime(it.progressConfirmedAt, tz) }}</span>
              </div>
              <div class="small mt-1 pre-wrap">{{ it.publicSummary }}</div>
              <div v-if="it.canViewFull === false" class="tiny muted mt-1">进度确认时间：{{ fmtDateTime(it.progressConfirmedAt, tz) }}</div>
            </div>
            <span class="muted" style="font-size: 18px">›</span>
          </div>
        </div>
      </div>

      <!-- publish review modal -->
      <PublishReview
        v-if="reviewCandidate"
        :key="reviewCandidate.id"
        :candidate="reviewCandidate"
        :meeting="meeting"
        :participants="participants"
        :members="members"
        @close="reviewCandidate = null"
        @updated="onCandidateUpdated"
        @published="onPublished"
      />

      <!-- manual candidate modal -->
      <div v-if="manualOpen" class="modal-backdrop" @click.self="manualOpen = false">
        <div class="modal modal-lg">
          <div class="modal-head">
            <div>
              <h2>手工补项</h2>
              <div class="small muted">补充 AI 遗漏的督办事项；原文引用可选自转写片段，必须是逐字原文</div>
            </div>
            <button class="btn btn-sm btn-ghost" @click="manualOpen = false">关闭</button>
          </div>
          <div class="modal-body">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">事项标题</label>
                <input v-model="manual.title" class="input" maxlength="200" />
              </div>
              <div class="field">
                <label class="field-label">负责人</label>
                <select v-model="manual.ownerUserId" class="input">
                  <option value="">请选择负责人</option>
                  <option v-for="m in members" :key="m.id" :value="m.id">{{ m.displayName }} (@{{ m.username }})</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label class="field-label">事项要求</label>
              <textarea v-model="manual.requirement" class="input" rows="3" />
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label">截止日期</label>
                <input v-model="manual.dueDate" class="input" type="date" />
              </div>
              <div class="field">
                <label class="field-label">验收标准（每行一条）</label>
                <textarea v-model="manual.criteriaText" class="input" rows="3" placeholder="提交报价方案文档&#10;财务核对成本记录" />
              </div>
            </div>
            <div class="field">
              <label class="field-label">公开摘要（可选）</label>
              <input v-model="manual.publicSummary" class="input" maxlength="2000" />
            </div>
            <div v-if="manualQuotes.length > 0" class="field">
              <label class="field-label">原文引用（可选，勾选逐字片段）</label>
              <div style="max-height: 160px; overflow-y: auto; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px">
                <label v-for="q in manualQuotes" :key="q.segmentId" class="check-row" style="margin-bottom: 4px">
                  <input v-model="q.checked" type="checkbox" />
                  <span class="small">{{ q.label }}</span>
                </label>
              </div>
            </div>
            <div v-if="manualError" class="banner banner-danger">{{ manualError }}</div>
          </div>
          <div class="modal-foot">
            <button class="btn" @click="manualOpen = false">取消</button>
            <button class="btn btn-primary" :disabled="manualBusy" @click="createManual">{{ manualBusy ? '保存中…' : '添加为候选事项' }}</button>
          </div>
        </div>
      </div>

      <!-- ref picker modal -->
      <div v-if="refOpen" class="modal-backdrop" @click.self="refOpen = false">
        <div class="modal modal-lg">
          <div class="modal-head">
            <div>
              <h2>引用往期事项</h2>
              <div class="small muted">同系列会议的未结事项优先展示；引用只同步公开摘要与进度确认时间，不包含内部执行细节</div>
            </div>
            <button class="btn btn-sm btn-ghost" @click="refOpen = false">关闭</button>
          </div>
          <div class="modal-body">
            <div v-if="refLoading" class="loading">正在查找可引用事项…</div>
            <div v-else-if="refList.length === 0" class="empty">
              <strong>没有可引用的未结事项</strong>
              只有你可见的、未办结且未被本次会议引用过的其他会议事项才会出现在这里。
            </div>
            <template v-else>
              <div class="split">
                <div>
                  <div class="section-title">选择事项</div>
                  <div v-for="it in refList" :key="it.id" class="sub-card pointer" :class="{ selected: refSelected?.id === it.id }" @click="selectRefItem(it)">
                    <div class="row wrap" style="gap: 6px">
                      <span v-if="it.sameSeries" class="pill pill-purple">同系列优先</span>
                      <span class="strong">{{ it.title }}</span>
                      <span class="pill" :class="itemStatus(it.status).cls">{{ itemStatus(it.status).label }}</span>
                    </div>
                    <div class="tiny muted mt-1">
                      负责人 {{ it.ownerName }} · 期限 {{ it.dueDate }}
                      <span v-if="it.sourceMeetingTitle"> · 来源：{{ it.sourceMeetingTitle }}</span>
                    </div>
                    <div class="small muted mt-1 ellipsis">{{ it.publicSummary }}</div>
                  </div>
                </div>
                <div>
                  <div class="section-title">摘要预览与进度确认</div>
                  <div v-if="!refSelected" class="empty" style="padding: 18px">请从左侧选择一个事项查看即将引用的公开摘要。</div>
                  <template v-else>
                    <div class="field">
                      <label class="field-label">公开摘要（可编辑，改动后将生成新版本并确认进度）</label>
                      <textarea v-model="refSummary" class="input" rows="5" />
                    </div>
                    <div class="preview-box">
                      <div class="row wrap" style="gap: 6px">
                        <span class="strong">{{ refSelected.title }}</span>
                        <span class="pill" :class="itemStatus(refSelected.status).cls">{{ itemStatus(refSelected.status).label }}</span>
                      </div>
                      <div class="small mt-1 pre-wrap">{{ refSummary || refSelected.publicSummary || '（未填写摘要）' }}</div>
                      <div class="tiny muted mt-1">
                        <template v-if="refSummary.trim() !== String(refSelected.publicSummary ?? '').trim()">
                          已修改摘要：确认引用后将生成新的公开摘要版本，进度确认时间更新为当前时间。
                        </template>
                        <template v-else>
                          未修改摘要：沿用公开摘要与进度确认时间 {{ fmtDateTime(refSelected.progressConfirmedAt, tz) }}。
                        </template>
                      </div>
                      <div class="tiny muted mt-1">仅以上公开内容会显示在本次会议回顾中；完整纪要、附件与验收证据不会同步。</div>
                    </div>
                  </template>
                </div>
              </div>
            </template>
          </div>
          <div class="modal-foot">
            <button class="btn" @click="refOpen = false">取消</button>
            <button class="btn btn-primary" :disabled="!refSelected || refBusy" @click="confirmRef">{{ refBusy ? '引用中…' : '确认引用' }}</button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
