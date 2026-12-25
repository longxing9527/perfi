<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, errorMessage, uploadFile } from '../api.ts';
import { auth, toast } from '../store.ts';
import { fmtDateTime } from '../utils.ts';

const props = defineProps<{
  meetingId: string;
  isOrganizer: boolean;
  timezone?: string;
}>();

const data = ref<any>(null);
const loading = ref(true);
const busy = ref('');
const error = ref('');
const engineChoice = ref<'auto' | 'rule'>('auto');
const selectedTemplateId = ref('');
const extraInstruction = ref('');
const showInstruction = ref(false);
const showQualityList = ref(false);
const highlightId = ref('');
const openSources = ref<Record<string, boolean>>({});
let timer: number | undefined;

const isAdmin = computed(() => Boolean(auth.user?.isAdmin));
const minutes = computed(() => data.value?.minutes ?? null);
const hasContent = computed(() => Boolean(minutes.value?.hasContent && minutes.value?.doc));
const isGenerating = computed(() => ['pending', 'running'].includes(minutes.value?.status));
const isDraft = computed(() => (minutes.value?.reviewStatus ?? 'draft') !== 'confirmed');

const templates = computed<any[]>(() => data.value?.availableTemplates ?? []);
const selectedTemplate = computed(() => templates.value.find((t) => t.id === selectedTemplateId.value) ?? null);

const groupedTemplates = computed(() => {
  const groups = new Map<string, any[]>();
  for (const t of templates.value) {
    const key = t.seriesId ? t.seriesName || '其他系列' : '通用兜底';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(t);
  }
  return [...groups.entries()].map(([label, items]) => ({ label, items }));
});

const statusBadge = computed(() => {
  const m = minutes.value;
  if (!m) return { label: '未生成', cls: 'pill-gray' };
  if (m.status === 'running') return { label: '正在生成纪要…', cls: 'pill-blue' };
  if (m.status === 'pending') return { label: '排队等待生成…', cls: 'pill-blue' };
  if (m.status === 'failed') return { label: m.hasContent ? '本次重新生成失败（显示旧版）' : '生成失败', cls: 'pill-red' };
  if (m.reviewStatus === 'confirmed') return { label: `已定稿 · 第 ${m.version} 版`, cls: 'pill-green' };
  if (m.edited) return { label: `草稿待确认（已上传修改稿） · 第 ${m.version} 版`, cls: 'pill-amber' };
  return { label: `草稿待确认 · 第 ${m.version} 版`, cls: 'pill-amber' };
});

const quality = computed<any>(() => minutes.value?.quality ?? null);
const qualityErrors = computed(() => (quality.value?.issues ?? []).filter((i: any) => i.level === 'error'));
const qualityWarns = computed(() => (quality.value?.issues ?? []).filter((i: any) => i.level === 'warn'));
const qualityInfos = computed(() => (quality.value?.issues ?? []).filter((i: any) => i.level === 'info'));

const spec = computed<any>(() => minutes.value?.spec ?? null);
const layout = computed<any>(() => minutes.value?.layout ?? null);

function fontPx(pt: number | undefined, fallback = 16): string {
  return `${((Number(pt) || fallback) * 1.333).toFixed(1)}px`;
}
function lineHeight(): number {
  const l = layout.value;
  if (!l) return 1.75;
  const lh = (Number(l.lineTwips) / 20) / (Number(l.bodySizePt) || 16);
  return Math.min(2.6, Math.max(1.25, lh || 1.75));
}
const paperStyle = computed(() => {
  const l = layout.value;
  const padTop = Math.round(((Number(l?.marginsCm?.top) || 3.7) / 2.54) * 96 * 0.5 + 14);
  return {
    fontFamily: `"${l?.bodyFont || '仿宋_GB2312'}", "FangSong", "STFangsong", "Songti SC", serif`,
    fontSize: fontPx(l?.bodySizePt, 16),
    lineHeight: String(lineHeight()),
    paddingTop: `${padTop}px`,
  };
});
const redheadStyle = computed(() => {
  const l = layout.value;
  const color = l?.redheadColor ? `#${l.redheadColor}` : '#c00000';
  return {
    fontFamily: `"${l?.redheadFont || '方正小标宋简体'}", "STZhongsong", "SimSun", serif`,
    fontSize: fontPx(l?.redheadSizePt, 30),
    color,
    borderBottomColor: color,
    ...(minutes.value?.templateId === 'tpl-general' ? { marginTop: '34px' } : {}),
  };
});
const titleStyle = computed(() => {
  const l = layout.value;
  return {
    fontFamily: `"${l?.titleFont || '方正小标宋简体'}", "STZhongsong", "SimSun", serif`,
    fontSize: fontPx(l?.titleSizePt, 22),
  };
});
const h1Style = computed(() => ({ fontFamily: `"${layout.value?.h1Font || '黑体'}", SimHei, sans-serif` }));
const itemTitleStyle = computed(() => {
  const s = spec.value;
  const l = layout.value;
  if (s?.itemTitleRole === 'kai') return { fontFamily: `"${l?.kaiFont || '楷体_GB2312'}", KaiTi, STKaiti, serif`, fontWeight: '400' };
  if (s?.itemTitleRole === 'kaiBold') return { fontFamily: `"${l?.kaiFont || '楷体_GB2312'}", KaiTi, STKaiti, serif`, fontWeight: '700' };
  if (s?.itemTitleRole === 'black') return { fontFamily: `"${l?.itemTitleFont || '黑体'}", SimHei, sans-serif`, fontWeight: '600' };
  return {};
});
const leadStyle = computed(() => ({ fontFamily: `"${layout.value?.leadFont || '黑体'}", SimHei, sans-serif`, fontWeight: '600' }));
const fmtMeetingDate = computed(() => data.value?.meetingDateYmd || '');

function focusIssue(issue: any) {
  if (!issue.blockId) return;
  highlightId.value = issue.blockId;
  void nextTick(() => {
    const el = document.querySelector(`[data-block-id="${issue.blockId}"]`);
    if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
      (el as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
  window.setTimeout(() => {
    if (highlightId.value === issue.blockId) highlightId.value = '';
  }, 2400);
}

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    const res = await api(`/meetings/${props.meetingId}/minutes`);
    data.value = res;
    error.value = '';
    const ids = (res.availableTemplates ?? []).map((t: any) => t.id);
    if (!selectedTemplateId.value || !ids.includes(selectedTemplateId.value)) {
      const cur = res.minutes?.templateId && ids.includes(res.minutes.templateId) ? res.minutes.templateId : res.defaultTemplateId;
      selectedTemplateId.value = ids.includes(cur) ? cur : ids[0] ?? '';
    }
  } catch (e) {
    error.value = errorMessage(e);
    if (!silent) toast(error.value, 'error');
  } finally {
    loading.value = false;
  }
}

async function generate() {
  if (busy.value) return;
  if (minutes.value?.hasContent && (minutes.value?.edited || minutes.value?.uploadedRevision)) {
    if (!window.confirm('重新生成将覆盖当前正文及已上传的修改稿，是否继续？')) return;
  }
  busy.value = 'generate';
  try {
    await api(`/meetings/${props.meetingId}/minutes/generate`, {
      method: 'POST',
      body: {
        templateId: selectedTemplateId.value || undefined,
        extraInstruction: extraInstruction.value.trim(),
        engine: engineChoice.value,
      },
    });
    toast('已提交纪要生成任务，稍候自动刷新');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function confirmMinutes() {
  if (busy.value) return;
  busy.value = 'confirm';
  try {
    const res = await api(`/meetings/${props.meetingId}/minutes/confirm`, { method: 'POST', body: {} });
    data.value = res;
    toast('会议纪要已确认定稿，下载 Word 将使用正式文件名');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function reopenMinutes() {
  if (busy.value) return;
  busy.value = 'reopen';
  try {
    const res = await api(`/meetings/${props.meetingId}/minutes/reopen`, { method: 'POST', body: {} });
    data.value = res;
    toast('已退回草稿状态，可下载修改后重新上传，确认定稿后导出正式文件名');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

// ---------------- revised Word upload ----------------
const uploadInput = ref<HTMLInputElement | null>(null);

function triggerUpload() {
  if (busy.value || isGenerating.value) return;
  uploadInput.value?.click();
}

async function onRevisionFileChange(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || busy.value) return;
  if (minutes.value?.uploadedRevision && !window.confirm(`重新上传将替换当前修改稿「${minutes.value.uploadedRevision.filename}」并退回草稿状态，是否继续？`)) {
    return;
  }
  if (!minutes.value?.uploadedRevision && !isDraft.value) {
    if (!window.confirm('当前纪要已定稿，上传新修改稿将退回草稿状态，确认定稿后才恢复正式文件名，是否继续？')) return;
  }
  busy.value = 'upload';
  try {
    const res = await uploadFile(`/meetings/${props.meetingId}/minutes/upload`, file);
    data.value = res;
    showQualityList.value = false;
    toast('修改稿已上传（状态为草稿），核对预览无误后请点击「确认定稿」');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

const previewDoc = computed(() => minutes.value?.doc ?? null);
const previewBlocks = computed<any[]>(() => minutes.value?.decoratedBlocks ?? []);

const docNoVisible = computed(() => {
  const s = spec.value;
  if (!s) return false;
  return Boolean(s.docNoEnabled || (s.redheadEnabled && s.redheadMetaMode === 'docNoCenter'));
});
const redheadMetaVisible = computed(() => {
  const s = spec.value;
  if (!s || !s.redheadEnabled) return false;
  return s.redheadMetaMode === 'leftDeptRightDate' || s.redheadMetaMode === 'centerDate';
});

watch(
  () => props.meetingId,
  () => {
    selectedTemplateId.value = '';
    extraInstruction.value = '';
    void load();
  },
);

onMounted(() => {
  void load();
  timer = window.setInterval(() => {
    if (isGenerating.value) void load(true);
  }, 3000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div class="card mb-2 minutes-card">
    <div class="card-head">
      <div class="row wrap" style="gap: 8px; align-items: center">
        <h2>会议纪要</h2>
        <span v-if="!loading || minutes" class="pill" :class="statusBadge.cls">{{ statusBadge.label }}</span>
        <span v-if="minutes?.hasContent" class="tag" :class="minutes.templateId === 'tpl-general' ? '' : 'tag-manual'">
          {{ minutes.templateName }}
        </span>
        <span v-if="minutes?.providerText" class="tiny muted">{{ minutes.providerText }}</span>
      </div>
      <div class="btn-group">
        <template v-if="minutes?.hasContent">
          <a class="btn btn-sm btn-primary" :href="`/api/meetings/${meetingId}/minutes/export?format=docx`" download>
            下载 Word{{ isDraft ? '（草稿）' : '' }}
          </a>
          <a class="btn btn-sm" :href="`/api/meetings/${meetingId}/minutes/export?format=md`" download>下载 Markdown</a>
          <template v-if="isOrganizer">
            <input ref="uploadInput" type="file" accept=".docx,.doc,.wps,.txt" style="display: none" @change="onRevisionFileChange" />
            <button class="btn btn-sm" :disabled="isGenerating || Boolean(busy)" @click="triggerUpload">
              {{ busy === 'upload' ? '上传中…' : minutes.uploadedRevision ? '重新上传修改稿' : '上传修改稿' }}
            </button>
            <button v-if="isDraft" class="btn btn-sm btn-primary" :disabled="isGenerating || Boolean(busy)" @click="confirmMinutes">
              {{ busy === 'confirm' ? '确认中…' : '确认定稿' }}
            </button>
            <button v-else class="btn btn-sm" :disabled="isGenerating || Boolean(busy)" @click="reopenMinutes">
              {{ busy === 'reopen' ? '处理中…' : '重新打开修改' }}
            </button>
          </template>
        </template>
      </div>
    </div>

    <div class="card-body">
      <div v-if="error" class="banner banner-danger mb-2">{{ error }}</div>

      <!-- revision workflow guide -->
      <div v-if="isOrganizer && minutes?.hasContent" class="flow-guide mb-2">
        <div class="row wrap" style="gap: 6px; align-items: center">
          <span class="flow-step">1 下载 Word</span>
          <span class="muted">→</span>
          <span class="flow-step">2 本地修改</span>
          <span class="muted">→</span>
          <span class="flow-step" :class="{ 'flow-step-active': !minutes.uploadedRevision }">3 上传修改稿</span>
          <span class="muted">→</span>
          <span class="flow-step" :class="{ 'flow-step-active': !isDraft }">4 确认定稿</span>
          <span class="tiny muted" style="margin-left: 6px">支持 .docx（推荐，下载时原样保留排版）/ .doc / .wps / .txt</span>
        </div>
      </div>

      <!-- generation controls -->
      <div v-if="isOrganizer" class="gen-bar mb-2">
        <div class="row wrap" style="gap: 8px; align-items: center">
          <label class="small muted">纪要模板：</label>
          <select v-model="selectedTemplateId" class="input input-sm" style="max-width: 340px; width: auto" :disabled="isGenerating || busy === 'generate'">
            <optgroup v-for="g in groupedTemplates" :key="g.label" :label="g.label">
              <option v-for="t in g.items" :key="t.id" :value="t.id">
                {{ t.name }}{{ t.isDefault ? '（默认）' : '' }}{{ t.hasMaster ? ' · 母版还原' : '' }}
              </option>
            </optgroup>
          </select>
          <label class="small muted">生成方式：</label>
          <select v-model="engineChoice" class="input input-sm" style="width: auto" :disabled="isGenerating || busy === 'generate'">
            <option value="auto">跟随系统文本模型（配置了大模型则 AI 生成并自动复核）</option>
            <option value="rule">强制内置离线规则引擎</option>
          </select>
          <button class="btn btn-sm btn-ghost" type="button" @click="showInstruction = !showInstruction">
            {{ showInstruction ? '收起补充说明' : '补充说明' }}
          </button>
          <button class="btn btn-sm btn-primary" :disabled="isGenerating || busy === 'generate'" @click="generate">
            {{ isGenerating ? '生成中…' : minutes?.hasContent ? '按所选模板重新生成' : '生成会议纪要' }}
          </button>
        </div>
        <div v-if="selectedTemplate" class="tiny muted mt-1">
          {{ selectedTemplate.description || '' }}
          <span v-if="minutes?.hasContent && minutes.templateId !== selectedTemplate.id">（当前正文由「{{ minutes.templateName }}」生成；重新生成将套用「{{ selectedTemplate.name }}」）</span>
        </div>
        <div v-if="showInstruction" class="mt-2">
          <textarea
            v-model="extraInstruction"
            class="input"
            rows="2"
            placeholder="可选：给本次生成的补充要求，例如“突出安全生产与井控要求，条目控制在 12 条以内”"
            :disabled="isGenerating || busy === 'generate'"
          />
        </div>
      </div>

      <!-- empty state -->
      <div v-if="!loading && !minutes" class="empty" style="padding: 22px">
        <strong>尚未生成会议纪要</strong>
        <template v-if="isOrganizer">
          <div class="small muted mt-1">上传音频完成转写后会自动按会议系列的默认模板生成；也可上传文字纪要后选择模板点击右上角「生成会议纪要」。</div>
        </template>
        <template v-else>
          <div class="small muted mt-1">组织者生成会议纪要后，参会人可在这里在线查看并下载 Word。</div>
        </template>
      </div>

      <div v-if="minutes && (minutes.status === 'failed' || isGenerating)" class="mt-1 mb-2">
        <div v-if="isGenerating" class="banner banner-info">
          正在按「{{ selectedTemplate?.name || minutes.templateName }}」整理会议纪要（生成初稿 → 输出前质检 → 在线大模型复核），页面每 3 秒自动刷新。
          <span v-if="minutes.hasContent" class="muted">（当前下方展示的是上一版纪要）</span>
        </div>
        <div v-else-if="minutes.status === 'failed'" class="banner banner-danger">
          会议纪要生成失败：{{ minutes.errorMessage || '模型服务异常' }}
          <span v-if="isOrganizer">。可切换模板或生成方式后重试。</span>
        </div>
      </div>

      <!-- quality summary -->
      <div v-if="minutes?.hasContent && quality" class="quality-bar mb-2">
        <div class="row wrap" style="gap: 8px; align-items: center">
          <span class="strong small">输出前质检</span>
          <span class="pill" :class="quality.errorCount ? 'pill-red' : 'pill-green'">{{ quality.errorCount }} 项错误</span>
          <span class="pill" :class="quality.warnCount ? 'pill-amber' : 'pill-gray'">{{ quality.warnCount }} 项提示</span>
          <span v-if="quality.infoCount" class="pill pill-blue">{{ quality.infoCount }} 条建议</span>
          <span v-if="quality.aiReviewed" class="tag tag-ai">AI 已复核修订</span>
          <span v-else class="tag">未做 AI 复核</span>
          <span v-if="quality.manualEdited" class="tag tag-manual">已上传修改稿</span>
          <button class="btn btn-sm btn-ghost" type="button" @click="showQualityList = !showQualityList">
            {{ showQualityList ? '收起质检明细' : '查看质检明细' }}
          </button>
          <span class="tiny muted">检查时间 {{ fmtDateTime(quality.checkedAt, timezone) }}</span>
        </div>
        <div v-if="quality.aiReviewSummary" class="small mt-1"><span class="muted">AI 复核说明：</span>{{ quality.aiReviewSummary }}</div>
        <div v-if="showQualityList" class="mt-2">
          <div v-if="(quality.issues ?? []).length === 0" class="banner banner-ok">机器规则质检未发现问题，内容与格式符合当前模板要求。</div>
          <div
            v-for="issue in quality.issues"
            :key="issue.id"
            class="quality-item"
            :class="`qi-${issue.level}`"
            @click="focusIssue(issue)"
          >
            <span class="qi-level">{{ issue.level === 'error' ? '错误' : issue.level === 'warn' ? '提示' : '建议' }}</span>
            <span class="qi-cat">{{ issue.category }}</span>
            <span class="grow">{{ issue.message }}<template v-if="issue.suggestion">（建议：{{ issue.suggestion }}）</template></span>
            <span v-if="issue.blockId" class="tiny muted">定位 →</span>
          </div>
        </div>
      </div>

      <div v-if="minutes?.uploadedRevision" class="banner banner-info mb-2">
        已上传修改稿：<strong>{{ minutes.uploadedRevision.filename }}</strong>。下方为修改稿文字预览；<strong>下载 Word 将原样返回你上传的 Word 文件</strong>（完整保留 Word 排版、字体、红头与表格）。核对无误后点击「确认定稿」。
      </div>

      <!-- ================= PREVIEW MODE ================= -->
      <div v-if="hasContent && previewDoc && spec" class="minutes-paper" :style="paperStyle">
        <!-- masthead -->
        <template v-if="spec.redheadEnabled">
          <div class="m-redhead" :style="redheadStyle">{{ previewDoc.redheadTitle || '（未填写红头文字）' }}</div>
          <div v-if="spec.redheadMetaMode === 'docNoCenter'" class="m-redmeta m-redmeta-center" :style="{ borderBottomColor: redheadStyle.color }">
            {{ previewDoc.docNo || '〔年份〕  号' }}
          </div>
          <div v-else-if="spec.redheadMetaMode === 'leftDeptRightDate'" class="m-redmeta m-redmeta-split" :style="{ borderBottomColor: redheadStyle.color }">
            <span>{{ data?.series?.issueDept || '（印发单位）' }}</span>
            <span>{{ fmtMeetingDate }}</span>
          </div>
          <div v-else-if="spec.redheadMetaMode === 'centerDate'" class="m-redmeta m-redmeta-center" :style="{ borderBottomColor: redheadStyle.color }">
            {{ fmtMeetingDate }}
          </div>
        </template>
        <template v-else-if="docNoVisible">
          <div class="m-docno">{{ previewDoc.docNo || '〔年份〕  号' }}</div>
        </template>

        <h3 v-if="spec.titleMode === 'titleOnly' || spec.titleMode === 'docNoTitle'" class="m-title" :style="titleStyle">{{ previewDoc.title }}</h3>

        <template v-for="b in previewBlocks" :key="b.id">
          <div v-if="b.kind === 'subtitle'" class="m-subtitle" :data-block-id="b.id" :class="{ 'hl': highlightId === b.id }">{{ b.text }}</div>

          <div v-else-if="b.kind === 'meta'" class="m-meta" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">
            <div v-for="(it, k) in b.metaItems" :key="k"><span class="m-meta-label">{{ it.label }}：</span>{{ it.value }}</div>
          </div>

          <p v-else-if="b.kind === 'lead'" class="m-p" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">{{ b.plainText }}</p>

          <p v-else-if="b.kind === 'h1'" class="m-h1" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id" :style="h1Style">{{ b.plainText }}</p>

          <p v-else-if="b.kind === 'speakerHead'" class="m-speaker" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">{{ b.plainText }}</p>

          <p v-else-if="b.kind === 'item'" class="m-p m-item" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">
            <template v-if="b.numLabel">{{ b.numLabel }}</template>
            <template v-if="(b.heading || '').trim()">
              <span
                :class="spec.itemTitleRole === 'kai' ? 'm-kai-regular' : spec.itemTitleRole === 'kaiBold' ? 'm-kai' : spec.itemTitleRole === 'black' ? 'm-black' : ''"
                :style="itemTitleStyle"
              >{{ (b.heading || '').trim().endsWith('。') ? (b.heading || '').trim() : (b.heading || '').trim() + '。' }}</span>
            </template>
            {{ b.text }}
          </p>

          <p v-else-if="b.kind === 'paragraph'" class="m-p" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">
            <span v-if="(b.heading || '').trim()" class="m-black" :style="leadStyle">{{ (b.heading || '').trim() }}{{ /[：:。！？]$/.test((b.heading || '').trim()) ? '' : '：' }}</span>{{ b.text }}
          </p>

          <p v-else-if="b.kind === 'attendees' || b.kind === 'closingNote'" class="m-attendee" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">
            <span v-if="b.label" class="m-black">{{ b.label }}：</span>{{ b.text }}
          </p>

          <div v-else-if="b.kind === 'imprint'" class="m-imprint" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id" :style="{ borderTopColor: redheadStyle.color }">
            <span>{{ b.left }}</span>
            <span>{{ b.right }}</span>
          </div>

          <table v-else-if="b.kind === 'table'" class="m-table" :class="{ 'hl': highlightId === b.id }" :data-block-id="b.id">
            <thead>
              <tr><th v-for="(h, ci) in b.headers" :key="ci">{{ h }}</th></tr>
            </thead>
            <tbody>
              <tr v-for="(row, ri) in b.rows" :key="ri">
                <td v-for="(cell, ci) in row" :key="ci" :class="{ center: ci === 0 }">{{ cell }}</td>
              </tr>
            </tbody>
          </table>

          <details v-if="b.sources && b.sources.length" class="m-src">
            <summary>核对原文片段（{{ b.sources.length }} 条）</summary>
            <div v-for="s in b.sources" :key="s.seq" class="m-src-line">#{{ s.seq }} {{ s.speaker }}：{{ s.text }}</div>
          </details>
        </template>

        <div class="m-foot tiny muted">
          由 {{ minutes.providerText || 'Perfi' }} 整理 · 模板「{{ minutes.templateName }}」 · 第 {{ minutes.version }} 版{{ minutes.uploadedRevision ? '（已上传修改稿）' : '' }} · 最近更新 {{ fmtDateTime(minutes.updatedAt, timezone) }}
          <div v-if="isOrganizer">提示：按「下载 Word → 本地修改 → 上传修改稿 → 确认定稿」流转。未上传修改稿时下载的 Word 1:1 保留模板母版；上传修改稿后下载 Word 原样返回你上传的文件。草稿文件名带「（草稿）」，确认定稿后为正式文件名。</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.gen-bar { background: #f8fbfd; border: 1px solid #e6eff6; border-radius: 10px; padding: 10px 12px; }
.quality-bar { background: #fbfdff; border: 1px solid #e6eff6; border-radius: 10px; padding: 10px 12px; }
.quality-item { display: flex; gap: 8px; align-items: flex-start; padding: 6px 8px; border-radius: 8px; font-size: 12.5px; cursor: pointer; line-height: 1.55; }
.quality-item:hover { background: #f1f8fd; }
.qi-error { background: #fff5f6; }
.qi-warn { background: #fffaf0; }
.qi-info { background: #f7fafc; }
.qi-level { font-weight: 700; flex-shrink: 0; }
.qi-error .qi-level { color: #b02f3a; }
.qi-warn .qi-level { color: #8f5a00; }
.qi-info .qi-level { color: #4a5d73; }
.qi-cat { color: #64748b; flex-shrink: 0; }

.minutes-paper {
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 40px 54px 34px;
  max-width: 860px;
  margin-left: auto;
  margin-right: auto;
  box-shadow: 0 4px 18px rgba(15, 40, 70, 0.05);
  color: #111827;
}
.m-redhead {
  text-align: center;
  font-weight: 700;
  letter-spacing: 2px;
  line-height: 1.35;
  padding-bottom: 6px;
}
.m-redmeta { font-size: 0.95em; padding: 4px 0 8px; border-bottom: 2px solid #c00000; margin-bottom: 18px; }
.m-redmeta-center { text-align: center; }
.m-redmeta-split { display: flex; justify-content: space-between; }
.m-docno { text-align: center; margin-bottom: 16px; }
.m-title { text-align: center; font-weight: 600; margin: 6px 0 20px; line-height: 1.45; }
.m-subtitle { text-align: center; font-family: "楷体_GB2312", KaiTi, STKaiti, serif; font-size: 1.05em; margin: 0 0 16px; }
.m-meta { padding-bottom: 12px; margin-bottom: 14px; border-bottom: 2px solid #c00000; }
.m-meta-label { font-family: "黑体", SimHei, sans-serif; font-weight: 600; }
.m-p { text-indent: 2em; margin: 3px 0; text-align: justify; word-break: break-word; }
.m-h1 { font-weight: 600; margin: 10px 0 4px; text-indent: 2em; }
.m-speaker { font-family: "黑体", SimHei, sans-serif; font-weight: 600; margin: 10px 0 4px; text-indent: 2em; }
.m-black { font-family: "黑体", SimHei, sans-serif; font-weight: 600; }
.m-kai { font-family: "楷体_GB2312", KaiTi, STKaiti, serif; font-weight: 700; }
.m-kai-regular { font-family: "楷体_GB2312", KaiTi, STKaiti, serif; font-weight: 400; }
.m-item { text-indent: 0; padding-left: 2em; }
.m-attendee { margin: 6px 0 2px; text-indent: 0; word-break: break-word; }
.m-imprint { display: flex; justify-content: space-between; margin-top: 26px; padding-top: 6px; border-top: 2px solid #c00000; font-size: 0.95em; }
.m-table { width: 100%; border-collapse: collapse; margin: 10px 0 12px; font-size: 13px; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
.m-table th, .m-table td { border: 1px solid #475569; padding: 7px 9px; text-align: left; vertical-align: middle; line-height: 1.55; }
.m-table th { background: #f1f5f9; font-weight: 600; text-align: center; }
.m-table td.center { text-align: center; }
.hl { outline: 2px solid #f59e0b; outline-offset: 3px; background: #fffbeb; border-radius: 3px; }
.m-src { margin: 2px 0 6px 2em; font-size: 12px; color: #64748b; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
.m-src summary { cursor: pointer; user-select: none; }
.m-src-line { margin-top: 3px; line-height: 1.5; }
.m-foot { margin-top: 20px; padding-top: 10px; border-top: 1px dashed #e2e8f0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; line-height: 1.7; }

.flow-guide { background: #f5f9ff; border: 1px solid #dbeafe; border-radius: 10px; padding: 8px 12px; font-size: 13px; }
.flow-step { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #fff; border: 1px solid #e2e8f0; color: #475569; font-weight: 500; }
.flow-step-active { background: #eff6ff; border-color: #3b82f6; color: #1d4ed8; font-weight: 600; }
</style>
