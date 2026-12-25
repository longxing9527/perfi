<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { api, errorMessage } from '../api.ts';
import { toast } from '../store.ts';

interface SeriesItem {
  id: string;
  name: string;
  description: string;
  redhead_title: string;
  issue_dept: string;
  doc_no_prefix: string;
  default_attendees_note: string;
  leader_titles: string;
  series_prompt: string;
  default_template_id: string;
  is_preset?: number;
  isPreset?: boolean;
  canManage?: boolean;
  templateCount?: number;
}

const loading = ref(true);
const busy = ref('');
const seriesList = ref<SeriesItem[]>([]);
const templates = ref<any[]>([]);
const selectedSeriesId = ref<string>('');

const selectedSeries = computed(() => seriesList.value.find((s) => s.id === selectedSeriesId.value) ?? null);
const generalTemplates = computed(() => templates.value.filter((t) => !t.seriesId));
const seriesTemplates = computed(() => (selectedSeriesId.value ? templates.value.filter((t) => t.seriesId === selectedSeriesId.value) : []));
const selectableSeriesTemplates = computed(() => [...seriesTemplates.value, ...generalTemplates.value]);

const seriesForm = reactive({
  name: '',
  description: '',
  redheadTitle: '',
  issueDept: '',
  docNoPrefix: '',
  defaultAttendeesNote: '',
  leaderTitles: '',
  seriesPrompt: '',
  defaultTemplateId: '',
});

const newSeriesForm = reactive({ name: '', description: '' });
const showNewSeries = ref(false);

const GROUP_MODE_OPTIONS = [
  { value: 'leader', label: '按领导分组（h1 领导标题 + 下属条目）' },
  { value: 'leaderInline', label: '按发言领导自然分段（段落引导语，无大标题）' },
  { value: 'unit', label: '按被调研单位/考察对象分章' },
  { value: 'decisionThenLeader', label: '会议决策事项 + 厂领导要求 双板块' },
  { value: 'taskListThenLeader', label: '任务清单 + 主要领导讲话 混合' },
  { value: 'none', label: '不分大组（自然段落 / 会议认为·会议要求）' },
];
const ITEM_NUMBER_OPTIONS = [
  { value: 'dot', label: '1. 2. 3.（阿拉伯数字加点）' },
  { value: 'dun', label: '1、2、3、（阿拉伯数字加顿号）' },
  { value: 'parenCn', label: '（一）（二）（三）' },
  { value: 'none', label: '不编号' },
];
const ITEM_TITLE_OPTIONS = [
  { value: 'none', label: '无主题句（条目直接写正文）' },
  { value: 'black', label: '黑体主题句 + 正文' },
  { value: 'kai', label: '楷体小标题句（不加粗，国标第二层）+ 正文' },
  { value: 'kaiBold', label: '楷体加粗小标题句 + 正文' },
];
const TITLE_MODE_OPTIONS = [
  { value: 'redheadOnly', label: '仅红头，无大标题' },
  { value: 'titleOnly', label: '居中大标题' },
  { value: 'docNoTitle', label: '文号 + 居中大标题' },
  { value: 'none', label: '无红头无大标题' },
];
const REDHEAD_META_OPTIONS = [
  { value: 'none', label: '无副行' },
  { value: 'docNoCenter', label: '居中“〔年份〕 号”+ 红线' },
  { value: 'leftDeptRightDate', label: '左单位 右日期 + 红线' },
  { value: 'centerDate', label: '居中日期 + 红线' },
];
const ATTENDEE_MODE_OPTIONS = [
  { value: 'none', label: '无名单段' },
  { value: 'labeled', label: '带“出席：”前缀的名单' },
  { value: 'categorized', label: '分类名单（参加会议的有：）' },
  { value: 'single', label: '“参会人员：”名单' },
];
const IMPRINT_MODE_OPTIONS = [
  { value: 'none', label: '无印发栏' },
  { value: 'deptDateYinfa', label: '印发单位 左 / 日期印发 右' },
  { value: 'deptDatePlain', label: '印发单位 左 / 日期 右（无“印发”）' },
];

function emptySpec() {
  return {
    groupMode: 'leader',
    itemNumber: 'dot',
    itemTitleRole: 'none',
    leadEnabled: true,
    metaGridEnabled: false,
    titleMode: 'redheadOnly',
    docNoEnabled: false,
    redheadEnabled: true,
    redheadMetaMode: 'docNoCenter',
    h1Colon: false,
    leaderHeadSuffix: '',
    closingSectionTitle: '',
    attendeeMode: 'none',
    attendeeLabelsText: '',
    imprintMode: 'none',
  };
}
function emptyLayout() {
  return {
    bodyFont: '仿宋_GB2312',
    bodySizePt: 16,
    lineTwips: 560,
    titleFont: '方正小标宋简体',
    titleSizePt: 22,
    h1Font: '黑体',
    leadFont: '黑体',
    itemTitleFont: '黑体',
    kaiFont: '楷体_GB2312',
    redheadFont: '方正小标宋简体',
    redheadSizePt: 30,
    redheadColor: 'FF0000',
    marginsCm: { top: 3.7, bottom: 3.5, left: 2.8, right: 2.6 },
    pageNumberStyle: 'fullDash',
  };
}

const modalOpen = ref(false);
const modalMode = ref<'new' | 'edit'>('edit');
const modalTemplateId = ref('');
const tplForm = reactive({
  seriesId: '' as string | null,
  name: '',
  description: '',
  enabled: true,
  isDefault: false,
  promptText: '',
  structureSummary: '',
  redheadTitle: '',
  issueDept: '',
  docNoPrefix: '',
  spec: emptySpec() as any,
  layout: emptyLayout() as any,
});
const pendingMasterFile = ref<File | null>(null);
const pendingMasterInput = ref<HTMLInputElement | null>(null);
const modalIsGeneral = ref(false);

function syncSeriesForm(s: SeriesItem | null) {
  if (!s) return;
  seriesForm.name = s.name ?? '';
  seriesForm.description = s.description ?? '';
  seriesForm.redheadTitle = s.redhead_title ?? '';
  seriesForm.issueDept = s.issue_dept ?? '';
  seriesForm.docNoPrefix = s.doc_no_prefix ?? '';
  seriesForm.defaultAttendeesNote = s.default_attendees_note ?? '';
  seriesForm.leaderTitles = s.leader_titles ?? '';
  seriesForm.seriesPrompt = s.series_prompt ?? '';
  seriesForm.defaultTemplateId = s.default_template_id ?? '';
}

async function load(keepSelection = true) {
  loading.value = true;
  try {
    const [s, t] = await Promise.all([api('/series'), api('/minutes-templates')]);
    seriesList.value = s.series ?? [];
    templates.value = t.templates ?? [];
    if (!keepSelection || !selectedSeriesId.value || !seriesList.value.some((x) => x.id === selectedSeriesId.value)) {
      selectedSeriesId.value = seriesList.value[0]?.id ?? '';
    }
    syncSeriesForm(selectedSeries.value);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    loading.value = false;
  }
}

function selectSeries(id: string) {
  selectedSeriesId.value = id;
  syncSeriesForm(selectedSeries.value);
}

async function createSeries() {
  if (busy.value) return;
  if (!newSeriesForm.name.trim()) {
    toast('请填写会议系列名称', 'error');
    return;
  }
  busy.value = 'create-series';
  try {
    const res = await api('/series', { method: 'POST', body: { name: newSeriesForm.name.trim(), description: newSeriesForm.description.trim() } });
    newSeriesForm.name = '';
    newSeriesForm.description = '';
    showNewSeries.value = false;
    await load(true);
    selectSeries(res.series.id);
    toast('会议系列已创建，可继续配置红头、文号前缀与模板');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function saveSeries() {
  const s = selectedSeries.value;
  if (!s || busy.value) return;
  busy.value = 'save-series';
  try {
    await api(`/series/${s.id}`, {
      method: 'PUT',
      body: {
        name: seriesForm.name,
        description: seriesForm.description,
        redheadTitle: seriesForm.redheadTitle,
        issueDept: seriesForm.issueDept,
        docNoPrefix: seriesForm.docNoPrefix,
        defaultAttendeesNote: seriesForm.defaultAttendeesNote,
        leaderTitles: seriesForm.leaderTitles,
        seriesPrompt: seriesForm.seriesPrompt,
        defaultTemplateId: seriesForm.defaultTemplateId,
      },
    });
    toast('会议系列配置已保存');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function deleteSeries() {
  const s = selectedSeries.value;
  if (!s) return;
  if (!window.confirm(`确定删除会议系列「${s.name}」吗？该系列下的模板会保留为“未绑定系列”模板，历史会议不受影响。`)) return;
  busy.value = 'delete-series';
  try {
    await api(`/series/${s.id}`, { method: 'DELETE' });
    selectedSeriesId.value = '';
    toast('会议系列已删除');
    await load(false);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

// ---------------- template modal ----------------
function fillModalFromTemplate(t: any) {
  modalTemplateId.value = t.id;
  modalIsGeneral.value = Boolean(t.isGeneral);
  tplForm.seriesId = t.seriesId ?? null;
  tplForm.name = t.name ?? '';
  tplForm.description = t.description ?? '';
  tplForm.enabled = t.enabled !== false;
  tplForm.isDefault = Boolean(t.isDefault);
  tplForm.promptText = t.promptText ?? '';
  tplForm.structureSummary = t.structureSummary ?? '';
  tplForm.redheadTitle = t.masterMeta?.redheadTitle ?? '';
  tplForm.issueDept = t.masterMeta?.issueDept ?? '';
  tplForm.docNoPrefix = t.masterMeta?.docNoPrefix ?? '';
  const sp = { ...emptySpec(), ...(t.spec ?? {}) };
  tplForm.spec = { ...sp, attendeeLabelsText: (sp.attendeeLabels ?? []).join('、') };
  tplForm.layout = { ...emptyLayout(), ...(t.layout ?? {}), marginsCm: { ...emptyLayout().marginsCm, ...(t.layout?.marginsCm ?? {}) } };
  pendingMasterFile.value = null;
}

function openEditTemplate(t: any) {
  fillModalFromTemplate(t);
  modalMode.value = 'edit';
  modalOpen.value = true;
}

function openNewTemplate(seriesId?: string | null) {
  modalTemplateId.value = '';
  modalIsGeneral.value = false;
  tplForm.seriesId = seriesId ?? selectedSeriesId.value ?? null;
  tplForm.name = '';
  tplForm.description = '';
  tplForm.enabled = true;
  tplForm.isDefault = false;
  tplForm.promptText = '';
  tplForm.structureSummary = '';
  tplForm.redheadTitle = selectedSeries.value?.redhead_title ?? '';
  tplForm.issueDept = selectedSeries.value?.issue_dept ?? '';
  tplForm.docNoPrefix = selectedSeries.value?.doc_no_prefix ?? '';
  tplForm.spec = emptySpec();
  tplForm.layout = emptyLayout();
  pendingMasterFile.value = null;
  modalMode.value = 'new';
  modalOpen.value = true;
}

function onMasterPicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) pendingMasterFile.value = file;
  input.value = '';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取母版文件失败'));
    reader.readAsDataURL(file);
  });
}

async function saveTemplate() {
  if (busy.value) return;
  if (!tplForm.name.trim()) {
    toast('请填写模板名称', 'error');
    return;
  }
  busy.value = 'save-template';
  try {
    const specPayload = { ...tplForm.spec, attendeeLabels: String(tplForm.spec.attendeeLabelsText || '').split(/[、,，\s]+/).map((x: string) => x.trim()).filter(Boolean) };
    delete specPayload.attendeeLabelsText;
    const basePayload: Record<string, unknown> = {
      seriesId: modalIsGeneral.value ? null : tplForm.seriesId || null,
      name: tplForm.name.trim(),
      description: tplForm.description.trim(),
      enabled: tplForm.enabled,
      isDefault: modalIsGeneral.value ? false : tplForm.isDefault,
      promptText: tplForm.promptText,
      spec: specPayload,
      layout: tplForm.layout,
      structureSummary: tplForm.structureSummary,
      redheadTitle: tplForm.redheadTitle,
      issueDept: tplForm.issueDept,
      docNoPrefix: tplForm.docNoPrefix,
    };
    if (modalMode.value === 'new') {
      if (pendingMasterFile.value) {
        basePayload.masterBase64 = await fileToBase64(pendingMasterFile.value);
        basePayload.masterFilename = pendingMasterFile.value.name;
      }
      await api('/minutes-templates', { method: 'POST', body: basePayload });
      toast('纪要模板已创建');
    } else {
      if (pendingMasterFile.value) {
        const fd = new FormData();
        fd.append('file', pendingMasterFile.value, pendingMasterFile.value.name);
        fd.append('applyDetectedLayout', '0');
        await api(`/minutes-templates/${modalTemplateId.value}/master`, { method: 'POST', formData: fd });
        pendingMasterFile.value = null;
      }
      await api(`/minutes-templates/${modalTemplateId.value}`, { method: 'PUT', body: basePayload });
      toast('纪要模板已保存');
    }
    modalOpen.value = false;
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function setDefaultTemplate(t: any) {
  if (busy.value) return;
  busy.value = `default-${t.id}`;
  try {
    await api(`/minutes-templates/${t.id}`, { method: 'PUT', body: { isDefault: true } });
    toast(`已将「${t.name}」设为默认模板`);
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function toggleTemplate(t: any) {
  if (busy.value) return;
  busy.value = `toggle-${t.id}`;
  try {
    await api(`/minutes-templates/${t.id}`, { method: 'PUT', body: { enabled: !t.enabled } });
    toast(t.enabled ? '模板已停用' : '模板已启用');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function deleteTemplate(t: any) {
  if (busy.value) return;
  if (!window.confirm(`确定删除模板「${t.name}」吗？已生成的历史纪要不受影响。`)) return;
  busy.value = `del-${t.id}`;
  try {
    await api(`/minutes-templates/${t.id}`, { method: 'DELETE' });
    toast('模板已删除');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

// ---------------- extract from sample ----------------
const extractOpen = ref(false);
const extractMode = ref<'file' | 'text'>('file');
const extractFile = ref<File | null>(null);
const extractText = ref('');
const extractHintName = ref('');
const extractBusy = ref(false);
const extractDraft = ref<any>(null);
const extractTargetSeriesId = ref('');
const extractInput = ref<HTMLInputElement | null>(null);

function onExtractFile(ev: Event) {
  const input = ev.target as HTMLInputElement;
  extractFile.value = input.files?.[0] ?? null;
}

async function runExtract() {
  if (extractBusy.value) return;
  if (extractMode.value === 'file' && !extractFile.value) {
    toast('请选择一篇纪要样例文件（.docx / .doc / .wps / .txt）', 'error');
    return;
  }
  if (extractMode.value === 'text' && extractText.value.trim().length < 30) {
    toast('请粘贴完整的会议纪要正文（至少 30 字）', 'error');
    return;
  }
  extractBusy.value = true;
  extractDraft.value = null;
  try {
    let res: any;
    if (extractMode.value === 'file' && extractFile.value) {
      const fd = new FormData();
      fd.append('file', extractFile.value, extractFile.value.name);
      if (extractHintName.value.trim()) fd.append('hintName', extractHintName.value.trim());
      res = await api('/minutes-templates/extract', { method: 'POST', formData: fd });
    } else {
      res = await api('/minutes-templates/extract', { method: 'POST', body: { pastedText: extractText.value.trim(), hintName: extractHintName.value.trim() } });
    }
    extractDraft.value = res.draft;
    extractTargetSeriesId.value = selectedSeriesId.value;
    toast('样例分析完成，请核对骨架与编写提示词后保存为模板');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    extractBusy.value = false;
  }
}

async function saveExtractedTemplate() {
  const d = extractDraft.value;
  if (!d || extractBusy.value) return;
  extractBusy.value = true;
  try {
    await api('/minutes-templates', {
      method: 'POST',
      body: {
        seriesId: extractTargetSeriesId.value || null,
        name: d.name,
        description: d.description,
        spec: d.spec,
        layout: d.layout,
        promptText: d.promptText,
        structureSummary: d.structureSummary,
        redheadTitle: d.redheadTitle,
        issueDept: d.issueDept,
        docNoPrefix: d.docNoPrefix,
        masterBase64: d.masterBase64 || '',
        masterFilename: d.masterFilename || '',
      },
    });
    toast(`已根据样例保存模板「${d.name}」`);
    extractDraft.value = null;
    extractFile.value = null;
    extractText.value = '';
    extractHintName.value = '';
    extractOpen.value = false;
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    extractBusy.value = false;
  }
}

function specSummary(spec: any): string {
  if (!spec) return '';
  const gm = GROUP_MODE_OPTIONS.find((o) => o.value === spec.groupMode)?.label?.split('（')[0] ?? spec.groupMode;
  const num = ITEM_NUMBER_OPTIONS.find((o) => o.value === spec.itemNumber)?.label?.split('（')[0] ?? spec.itemNumber;
  const parts = [gm, num];
  if (spec.redheadEnabled) parts.push(spec.redheadMetaMode === 'docNoCenter' ? '红头+文号' : spec.redheadMetaMode === 'leftDeptRightDate' ? '红头+单位日期' : '红头');
  else if (spec.docNoEnabled) parts.push('无红头带文号');
  if (spec.titleMode === 'titleOnly' || spec.titleMode === 'docNoTitle') parts.push('居中大标题');
  if (spec.itemTitleRole === 'black') parts.push('黑体主题句');
  if (spec.itemTitleRole === 'kai') parts.push('楷体小标题（国标第二层）');
  if (spec.itemTitleRole === 'kaiBold') parts.push('楷体加粗小标题');
  if (spec.attendeeMode !== 'none') parts.push('含名单段');
  if (spec.imprintMode !== 'none') parts.push('印发栏');
  return parts.join(' · ');
}

onMounted(() => {
  void load(false);
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 class="page-title">会议与纪要模版</h1>
        <div class="sub">定义会议系列并为每个系列配置多套纪要模板（红头、文号前缀、印发单位、领导职务规范、编写提示词与 Word 母版）；未绑定模板时自动使用通用兜底模板。</div>
      </div>
      <div class="btn-group">
        <button class="btn" @click="showNewSeries = !showNewSeries">＋ 新建会议系列</button>
        <button class="btn btn-primary" @click="extractOpen = !extractOpen">从纪要样例提炼模板</button>
      </div>
    </div>

    <!-- extract from sample -->
    <div v-if="extractOpen" class="card mb-2">
      <div class="card-head">
        <h2>从一篇新纪要样例提炼模板</h2>
        <button class="btn btn-sm btn-ghost" @click="extractOpen = false">收起</button>
      </div>
      <div class="card-body">
        <p class="small muted mb-2">
          上传一篇真实会议纪要（Word .docx/.doc/.wps 或 .txt），系统会解析其版式参数（字体字号、行距、页边距、红头位置）、结构骨架（分组方式、条目编号、主题句风格、名单与印发栏）以及内容编写方法，生成可直接使用的模板与编写提示词。开启在线大模型时会进一步抽象写作规则。
        </p>
        <div class="row wrap mb-2" style="gap: 8px; align-items: center">
          <label class="row small" style="gap: 4px; align-items: center"><input v-model="extractMode" type="radio" value="file" /> 上传样例文件</label>
          <label class="row small" style="gap: 4px; align-items: center"><input v-model="extractMode" type="radio" value="text" /> 粘贴纪要正文</label>
          <input v-model="extractHintName" class="input input-sm" style="width: 240px" placeholder="模板名称（可选，留空自动命名）" />
        </div>
        <div v-if="extractMode === 'file'" class="row wrap" style="gap: 8px; align-items: center">
          <input ref="extractInput" type="file" accept=".docx,.doc,.wps,.txt" style="display: none" @change="onExtractFile" />
          <button class="btn btn-sm" @click="extractInput?.click()">选择样例文件</button>
          <span class="small muted">{{ extractFile ? extractFile.name : '支持 .docx / .doc / .wps / .txt，≤10MB（.doc/.wps 需本机安装 LibreOffice）' }}</span>
        </div>
        <div v-else>
          <textarea v-model="extractText" class="input" rows="8" placeholder="粘贴一篇完整的会议纪要正文（含标题、导语、条目、名单、印发栏等）" />
        </div>
        <div class="row mt-2" style="gap: 8px">
          <button class="btn btn-primary" :disabled="extractBusy" @click="runExtract">{{ extractBusy ? '正在分析样例…' : '开始提炼模板' }}</button>
        </div>

        <div v-if="extractDraft" class="extract-result mt-3">
          <div class="section-title">提炼结果预览（可修改后保存）</div>
          <div class="form-grid">
            <div class="field">
              <label class="field-label">模板名称</label>
              <input v-model="extractDraft.name" class="input" />
            </div>
            <div class="field">
              <label class="field-label">归属会议系列</label>
              <select v-model="extractTargetSeriesId" class="input">
                <option value="">不绑定系列（通用模板池）</option>
                <option v-for="s in seriesList" :key="s.id" :value="s.id">{{ s.name }}</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label class="field-label">模板说明</label>
            <input v-model="extractDraft.description" class="input" />
          </div>
          <div class="field">
            <label class="field-label">识别出的版式与结构要点</label>
            <div class="row wrap mb-1" style="gap: 6px">
              <span v-for="tag in specSummary(extractDraft.spec).split(' · ')" :key="tag" class="tag">{{ tag }}</span>
              <span v-if="extractDraft.hasMaster" class="tag tag-ok">Word 母版 1:1 还原</span>
              <span class="tag">正文 {{ extractDraft.layout?.bodyFont }} {{ extractDraft.layout?.bodySizePt }}pt · 行距 {{ extractDraft.layout?.lineTwips }}</span>
            </div>
            <pre class="skeleton-pre">{{ extractDraft.structureSummary }}</pre>
          </div>
          <div class="field">
            <label class="field-label">模板编写提示词（生成纪要时作为模板级写作要求）</label>
            <textarea v-model="extractDraft.promptText" class="input" rows="9" />
          </div>
          <div class="row" style="gap: 8px">
            <button class="btn btn-primary" :disabled="extractBusy" @click="saveExtractedTemplate">{{ extractBusy ? '保存中…' : '保存为新模板' }}</button>
            <button class="btn" @click="extractDraft = null">放弃</button>
          </div>
        </div>
      </div>
    </div>

    <!-- new series form -->
    <div v-if="showNewSeries" class="card mb-2">
      <div class="card-head"><h2>新建会议系列</h2></div>
      <div class="card-body">
        <div class="form-grid">
          <div class="field">
            <label class="field-label">系列名称</label>
            <input v-model="newSeriesForm.name" class="input" maxlength="80" placeholder="例如：安全生产例会" />
          </div>
          <div class="field">
            <label class="field-label">说明（可选）</label>
            <input v-model="newSeriesForm.description" class="input" maxlength="500" placeholder="系列用途、适用范围" />
          </div>
        </div>
        <div class="btn-group">
          <button class="btn btn-primary" :disabled="busy === 'create-series'" @click="createSeries">创建系列</button>
          <button class="btn" @click="showNewSeries = false">取消</button>
        </div>
      </div>
    </div>

    <div v-if="loading" class="loading">加载中…</div>

    <div v-else class="tpl-layout">
      <!-- left: series list -->
      <div class="tpl-side">
        <div class="card">
          <div class="card-head"><h3>会议系列（{{ seriesList.length }}）</h3></div>
          <div class="card-body tight">
            <div
              v-for="s in seriesList"
              :key="s.id"
              class="series-item"
              :class="{ active: s.id === selectedSeriesId }"
              @click="selectSeries(s.id)"
            >
              <div class="row between">
                <span class="strong">{{ s.name }}</span>
                <span v-if="s.isPreset" class="pill pill-blue">预置</span>
              </div>
              <div class="tiny muted mt-1">{{ s.templateCount ?? 0 }} 套模板{{ s.redhead_title ? ' · ' + s.redhead_title : '' }}</div>
            </div>
          </div>
        </div>

        <div class="card mt-2">
          <div class="card-head"><h3>通用兜底模板</h3></div>
          <div class="tiny muted" style="padding: 8px 12px 0; line-height: 1.6">
            版式依据 <strong>GB/T 9704-2012《党政机关公文格式》</strong>制定（纪要标志按 10.3、层级字体按 7.3.3 执行，其余要素结合本单位纪要实际编排）。
          </div>
          <div class="card-body tight">
            <div v-for="t in generalTemplates" :key="t.id" class="series-item" :class="{ active: false }">
              <div class="row between">
                <span class="strong">{{ t.name }}</span>
                <span v-if="t.isGeneral" class="pill pill-purple">兜底</span>
              </div>
              <div class="tiny muted mt-1">{{ t.description }}</div>
              <div class="btn-group mt-1">
                <button class="btn btn-sm" @click="openEditTemplate(t)">查看 / 编辑</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- right: selected series config & templates -->
      <div class="tpl-main">
        <div v-if="selectedSeries" class="card">
          <div class="card-head">
            <h2>{{ selectedSeries.name }} · 系列配置</h2>
            <div class="btn-group">
              <span v-if="selectedSeries.isPreset" class="pill pill-blue">预置系列</span>
              <span v-if="!selectedSeries.canManage" class="pill pill-gray">只读（仅管理员/创建者可改）</span>
            </div>
          </div>
          <div class="card-body">
            <div class="form-grid">
              <div class="field">
                <label class="field-label">系列名称</label>
                <input v-model="seriesForm.name" class="input" :disabled="!selectedSeries.canManage" />
              </div>
              <div class="field">
                <label class="field-label">说明</label>
                <input v-model="seriesForm.description" class="input" :disabled="!selectedSeries.canManage" />
              </div>
              <div class="field">
                <label class="field-label">红头名称（红头模板默认显示）</label>
                <input v-model="seriesForm.redheadTitle" class="input" :disabled="!selectedSeries.canManage" placeholder="如：公司经理办公会纪要" />
              </div>
              <div class="field">
                <label class="field-label">印发单位 / 办公室（印发栏左、红头副行左）</label>
                <input v-model="seriesForm.issueDept" class="input" :disabled="!selectedSeries.canManage" placeholder="如：公司综合办公室" />
              </div>
              <div class="field">
                <label class="field-label">文号前缀（年份按会议年份动态替换）</label>
                <input v-model="seriesForm.docNoPrefix" class="input" :disabled="!selectedSeries.canManage" placeholder="如：〔2026〕，留空则显示〔会议年份〕  号" />
              </div>
              <div class="field">
                <label class="field-label">默认模板</label>
                <select v-model="seriesForm.defaultTemplateId" class="input" :disabled="!selectedSeries.canManage">
                  <option value="">不指定（使用通用兜底模板）</option>
                  <option v-for="t in selectableSeriesTemplates" :key="t.id" :value="t.id">{{ t.name }}{{ t.seriesId ? '' : '（通用）' }}</option>
                </select>
              </div>
            </div>
            <div class="field">
              <label class="field-label">默认出席范围（写入导语）</label>
              <input v-model="seriesForm.defaultAttendeesNote" class="input" :disabled="!selectedSeries.canManage" placeholder="如：采油厂首席专家以上厂领导出席会议，机关部室中心、基层单位主要负责人参加会议" />
            </div>
            <div class="field">
              <label class="field-label">领导职务规范表（每行“姓名：职务”，用于纠正录音同音错字、规范称谓；填写顺序可作为职务排序参考）</label>
              <textarea v-model="seriesForm.leaderTitles" class="input" rows="5" :disabled="!selectedSeries.canManage" placeholder="林正清：党委书记&#10;周明远：厂长" />
            </div>
            <div class="field">
              <label class="field-label">系列补充提示词（该系列所有模板共享的写作要求）</label>
              <textarea v-model="seriesForm.seriesPrompt" class="input" rows="3" :disabled="!selectedSeries.canManage" />
            </div>
            <div class="btn-group">
              <button v-if="selectedSeries.canManage" class="btn btn-primary" :disabled="busy === 'save-series'" @click="saveSeries">
                {{ busy === 'save-series' ? '保存中…' : '保存系列配置' }}
              </button>
              <button v-if="selectedSeries.canManage && !selectedSeries.isPreset" class="btn btn-danger" :disabled="busy === 'delete-series'" @click="deleteSeries">删除系列</button>
            </div>
          </div>
        </div>

        <div v-if="selectedSeries" class="card mt-2">
          <div class="card-head">
            <h2>系列纪要模板（{{ seriesTemplates.length }}）</h2>
            <button v-if="selectedSeries.canManage" class="btn btn-sm btn-primary" @click="openNewTemplate(selectedSeries.id)">＋ 新建模板</button>
          </div>
          <div class="card-body">
            <div v-if="seriesTemplates.length === 0" class="empty" style="padding: 18px">
              <strong>该系列还没有专属模板</strong>
              生成该系列会议纪要时会自动使用通用兜底模板；可点击右上角「新建模板」或「从纪要样例提炼模板」添加。
            </div>
            <div v-for="t in seriesTemplates" :key="t.id" class="tpl-card">
              <div class="row between wrap" style="gap: 8px; align-items: flex-start">
                <div class="grow">
                  <div class="row wrap" style="gap: 6px; align-items: center">
                    <span class="strong">{{ t.name }}</span>
                    <span v-if="t.isDefault" class="pill pill-green">系列默认</span>
                    <span v-if="!t.enabled" class="pill pill-gray">已停用</span>
                    <span v-if="t.hasMaster" class="tag tag-ok">Word 母版 1:1 还原</span>
                    <span v-else class="tag">代码排版</span>
                  </div>
                  <div class="small muted mt-1">{{ t.description || '（无说明）' }}</div>
                  <div class="row wrap mt-1" style="gap: 5px">
                    <span v-for="tag in specSummary(t.spec).split(' · ')" :key="tag" class="tag">{{ tag }}</span>
                    <span class="tag">{{ t.layout?.bodyFont }} {{ t.layout?.bodySizePt }}pt · 行距 {{ t.layout?.lineTwips }}</span>
                    <span v-if="t.masterFilename" class="tag">母版：{{ t.masterFilename }}</span>
                  </div>
                </div>
                <div class="btn-group" style="justify-content: flex-end">
                  <button class="btn btn-sm" @click="openEditTemplate(t)">编辑</button>
                  <template v-if="t.canManage">
                    <button v-if="!t.isDefault && t.enabled" class="btn btn-sm" :disabled="Boolean(busy)" @click="setDefaultTemplate(t)">设为默认</button>
                    <button class="btn btn-sm" :disabled="Boolean(busy)" @click="toggleTemplate(t)">{{ t.enabled ? '停用' : '启用' }}</button>
                    <button v-if="!t.isGeneral" class="btn btn-sm btn-danger" :disabled="Boolean(busy)" @click="deleteTemplate(t)">删除</button>
                  </template>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- template editor modal -->
    <div v-if="modalOpen" class="modal-backdrop" @click.self="modalOpen = false">
      <div class="modal" style="max-width: 980px">
        <div class="modal-head">
          <h2>{{ modalMode === 'new' ? '新建纪要模板' : '编辑纪要模板' }}</h2>
          <button class="btn btn-sm btn-ghost" @click="modalOpen = false">关闭</button>
        </div>
        <div class="modal-body">
          <div v-if="modalIsGeneral" class="banner banner-info mb-2">
            本通用模板版式依据 <strong>GB/T 9704-2012《党政机关公文格式》</strong>制定：纪要标志按 10.3（红色小标宋、居中、距版心上边缘 35mm），第二层“（一）”按 7.3.3 用楷体；其余要素结合本单位纪要实际编排。
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="field-label">模板名称</label>
              <input v-model="tplForm.name" class="input" maxlength="60" />
            </div>
            <div class="field">
              <label class="field-label">绑定会议系列</label>
              <select v-model="tplForm.seriesId" class="input" :disabled="modalIsGeneral">
                <option :value="null">不绑定系列（通用模板池）</option>
                <option v-for="s in seriesList" :key="s.id" :value="s.id">{{ s.name }}</option>
              </select>
            </div>
          </div>
          <div class="field">
            <label class="field-label">模板说明</label>
            <input v-model="tplForm.description" class="input" maxlength="200" />
          </div>
          <div class="row wrap mb-2" style="gap: 16px">
            <label class="row small" style="gap: 6px; align-items: center"><input v-model="tplForm.enabled" type="checkbox" /> 启用（可在生成纪要时选择）</label>
            <label v-if="!modalIsGeneral" class="row small" style="gap: 6px; align-items: center"><input v-model="tplForm.isDefault" type="checkbox" /> 设为该系列默认模板</label>
          </div>

          <div class="section-title">Word 母版与版式参数</div>
          <div class="sub-card mb-2">
            <div class="row wrap" style="gap: 8px; align-items: center">
              <input ref="pendingMasterInput" type="file" accept=".docx,.doc,.wps" style="display: none" @change="onMasterPicked" />
              <button class="btn btn-sm" type="button" @click="pendingMasterInput?.click()">上传 / 替换 Word 母版</button>
              <span class="small muted">
                当前母版：{{ pendingMasterFile ? `${pendingMasterFile.name}（保存后生效）` : modalMode === 'edit' && templates.find((x) => x.id === modalTemplateId)?.masterFilename ? templates.find((x) => x.id === modalTemplateId)?.masterFilename : '未使用母版（纯代码排版）' }}
              </span>
            </div>
            <div class="hint mt-1">有母版时导出将 1:1 保留母版的红头艺术字/文本框、页眉页脚、页面设置与样式表，仅替换文号、红头副行日期与正文；无母版时按下方字体字号与页边距生成标准公文版式。</div>
            <details class="mt-2">
              <summary class="small strong pointer">字体、字号、行距与页边距（点击展开）</summary>
              <div class="form-grid-3 mt-2">
                <div class="field"><label class="field-label tiny">正文字体</label><input v-model="tplForm.layout.bodyFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">正文字号(pt)</label><input v-model.number="tplForm.layout.bodySizePt" class="input input-sm" type="number" /></div>
                <div class="field"><label class="field-label tiny">行距(twips，560≈28磅)</label><input v-model.number="tplForm.layout.lineTwips" class="input input-sm" type="number" /></div>
                <div class="field"><label class="field-label tiny">大标题字体</label><input v-model="tplForm.layout.titleFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">大标题字号(pt)</label><input v-model.number="tplForm.layout.titleSizePt" class="input input-sm" type="number" /></div>
                <div class="field"><label class="field-label tiny">分章标题字体</label><input v-model="tplForm.layout.h1Font" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">段首引导语字体</label><input v-model="tplForm.layout.leadFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">黑体主题句字体</label><input v-model="tplForm.layout.itemTitleFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">楷体小标题字体</label><input v-model="tplForm.layout.kaiFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">红头字体</label><input v-model="tplForm.layout.redheadFont" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">红头字号(pt)</label><input v-model.number="tplForm.layout.redheadSizePt" class="input input-sm" type="number" /></div>
                <div class="field"><label class="field-label tiny">红头颜色(HEX)</label><input v-model="tplForm.layout.redheadColor" class="input input-sm" /></div>
                <div class="field"><label class="field-label tiny">上边距(cm)</label><input v-model.number="tplForm.layout.marginsCm.top" class="input input-sm" type="number" step="0.01" /></div>
                <div class="field"><label class="field-label tiny">下边距(cm)</label><input v-model.number="tplForm.layout.marginsCm.bottom" class="input input-sm" type="number" step="0.01" /></div>
                <div class="field"><label class="field-label tiny">左边距(cm)</label><input v-model.number="tplForm.layout.marginsCm.left" class="input input-sm" type="number" step="0.01" /></div>
                <div class="field"><label class="field-label tiny">右边距(cm)</label><input v-model.number="tplForm.layout.marginsCm.right" class="input input-sm" type="number" step="0.01" /></div>
              </div>
            </details>
          </div>

          <div class="section-title">模板结构规则（决定正文写法与导出样式）</div>
          <div class="form-grid-3">
            <div class="field">
              <label class="field-label tiny">正文分组方式</label>
              <select v-model="tplForm.spec.groupMode" class="input input-sm">
                <option v-for="o in GROUP_MODE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">条目编号样式（系统自动编号）</label>
              <select v-model="tplForm.spec.itemNumber" class="input input-sm">
                <option v-for="o in ITEM_NUMBER_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">条目主题句样式</label>
              <select v-model="tplForm.spec.itemTitleRole" class="input input-sm">
                <option v-for="o in ITEM_TITLE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">版头/标题模式</label>
              <select v-model="tplForm.spec.titleMode" class="input input-sm">
                <option v-for="o in TITLE_MODE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">红头副行模式</label>
              <select v-model="tplForm.spec.redheadMetaMode" class="input input-sm">
                <option v-for="o in REDHEAD_META_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">参会名单段样式</label>
              <select v-model="tplForm.spec.attendeeMode" class="input input-sm">
                <option v-for="o in ATTENDEE_MODE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">印发栏样式</label>
              <select v-model="tplForm.spec.imprintMode" class="input input-sm">
                <option v-for="o in IMPRINT_MODE_OPTIONS" :key="o.value" :value="o.value">{{ o.label }}</option>
              </select>
            </div>
            <div class="field">
              <label class="field-label tiny">名单前缀（顿号分隔，如：出席）</label>
              <input v-model="tplForm.spec.attendeeLabelsText" class="input input-sm" />
            </div>
            <div class="field">
              <label class="field-label tiny">分章标题后缀（如：要求）</label>
              <input v-model="tplForm.spec.leaderHeadSuffix" class="input input-sm" />
            </div>
          </div>
          <div class="field">
            <label class="field-label tiny">特殊收尾板块标题（可留空，如：采油厂主要领导强调，近期要抓好以下重点工作）</label>
            <input v-model="tplForm.spec.closingSectionTitle" class="input input-sm" />
          </div>
          <div class="row wrap mb-2" style="gap: 16px">
            <label class="row small" style="gap: 5px; align-items: center"><input v-model="tplForm.spec.redheadEnabled" type="checkbox" /> 显示红头</label>
            <label class="row small" style="gap: 5px; align-items: center"><input v-model="tplForm.spec.docNoEnabled" type="checkbox" /> 显示文号</label>
            <label class="row small" style="gap: 5px; align-items: center"><input v-model="tplForm.spec.leadEnabled" type="checkbox" /> 含会议导语（讲话稿可取消）</label>
            <label class="row small" style="gap: 5px; align-items: center"><input v-model="tplForm.spec.h1Colon" type="checkbox" /> 分章标题末尾加冒号</label>
            <label class="row small" style="gap: 5px; align-items: center"><input v-model="tplForm.spec.metaGridEnabled" type="checkbox" /> 使用会议信息栏（通用模板）</label>
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="field-label tiny">模板红头文字（未设系列或跨系列使用时生效）</label>
              <input v-model="tplForm.redheadTitle" class="input input-sm" />
            </div>
            <div class="field">
              <label class="field-label tiny">模板印发单位 / 办公室</label>
              <input v-model="tplForm.issueDept" class="input input-sm" />
            </div>
          </div>

          <div class="section-title">模板编写提示词（模板内置，可编辑）</div>
          <div class="field">
            <textarea v-model="tplForm.promptText" class="input" rows="10" placeholder="描述本模板的导语写法、分组标题格式、条目句式、小标题提炼风格、详略标准与禁忌" />
            <div class="hint">生成纪要时按“全局系统提示词 → 模板硬性结构要求（自动生成）→ 本模板编写提示词 → 系列补充提示词 → 输出格式锁定”叠加生效。</div>
          </div>
          <div class="field">
            <label class="field-label tiny">结构骨架摘要（展示用，可留空）</label>
            <textarea v-model="tplForm.structureSummary" class="input" rows="4" />
          </div>
        </div>
        <div class="modal-foot">
          <button class="btn" @click="modalOpen = false">取消</button>
          <button class="btn btn-primary" :disabled="busy === 'save-template'" @click="saveTemplate">
            {{ busy === 'save-template' ? '保存中…' : modalMode === 'new' ? '创建模板' : '保存模板' }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page-title { font-size: 21px; font-weight: 750; letter-spacing: -0.2px; }
.tpl-layout { display: grid; grid-template-columns: 270px minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 980px) {
  .tpl-layout { grid-template-columns: 1fr; }
}
.series-item { padding: 9px 10px; border-radius: 9px; border: 1px solid transparent; cursor: pointer; }
.series-item:hover { background: #f5fbff; }
.series-item.active { background: #eaf7fe; border-color: #bfe4f5; }
.tpl-card { border: 1px solid #e2ecf4; border-radius: 11px; padding: 12px 14px; background: #fff; }
.tpl-card + .tpl-card { margin-top: 10px; }
.skeleton-pre { background: #f8fbfd; border: 1px solid #e6eff6; border-radius: 8px; padding: 10px 12px; font-size: 12.5px; line-height: 1.7; white-space: pre-wrap; word-break: break-word; margin: 0; font-family: "PingFang SC", -apple-system, sans-serif; }
.section-title { font-weight: 700; font-size: 13px; color: #33465c; margin: 14px 0 8px; }
.extract-result { border-top: 1px dashed #d8e6f0; padding-top: 12px; }
</style>
