<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import { ApiError, api, errorMessage } from '../api.ts';
import { toast } from '../store.ts';
import { fieldOriginLabel, fmtMs } from '../utils.ts';

const props = defineProps<{
  candidate: any;
  meeting: any;
  participants: { id: string; displayName: string }[];
  members: { id: string; displayName: string; username: string }[];
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'published', payload: { itemId: string; idempotent: boolean }): void;
  (e: 'updated', candidate: any): void;
}>();

const c = props.candidate;
const fs = (c.fieldSources ?? {}) as Record<string, { origin?: string; note?: string }>;

const title = ref<string>(c.title ?? '');
const requirement = ref<string>(c.requirement ?? '');
const ownerUserId = ref<string>(c.ownerUserId ?? '');
const dueDate = ref<string>(c.dueDate ?? '');
const criteria = ref<string[]>(Array.isArray(c.acceptanceCriteria) ? [...c.acceptanceCriteria] : []);
const reviewerId = ref<string>('');
// A placeholder default ("待确认") is not kept as manual text; it is regenerated from the confirmed fields below.
const initialSummary = typeof c.publicSummary === 'string' ? c.publicSummary : '';
const publicSummary = ref<string>(initialSummary && c.ownerUserId && !initialSummary.includes('待确认') ? initialSummary : '');
const quotes = reactive<{ quote: string; segmentId?: string; segmentSeq?: number; startMs?: number; endMs?: number; checked: boolean }[]>(
  (Array.isArray(c.sourceQuotes) ? c.sourceQuotes : []).map((q: any) => ({ ...q, checked: true })),
);

const busy = ref(false);
const serverErrors = ref<string[]>([]);
const saveError = ref('');

const participantIds = computed(() => new Set(props.participants.map((p) => p.id)));
const participantMembers = computed(() => props.members.filter((m) => participantIds.value.has(m.id)));
const otherMembers = computed(() => props.members.filter((m) => !participantIds.value.has(m.id)));

const ownerName = computed(() => {
  const p = props.members.find((m) => m.id === ownerUserId.value) ?? props.participants.find((m) => m.id === ownerUserId.value);
  return p?.displayName ?? '';
});
const reviewerName = computed(() => {
  if (!reviewerId.value) return props.meeting?.organizer?.displayName ?? '组织者';
  return props.members.find((m) => m.id === reviewerId.value)?.displayName ?? '组织者';
});

const localErrors = computed(() => {
  const errs: string[] = [];
  if (!title.value.trim()) errs.push('缺少事项标题');
  if (!requirement.value.trim()) errs.push('缺少事项要求');
  if (!ownerUserId.value) errs.push('缺少负责人，请手动指定');
  if (!dueDate.value) errs.push('缺少截止日期');
  if (criteria.value.map((x) => x.trim()).filter(Boolean).length === 0) errs.push('至少需要一条验收标准');
  return errs;
});

const effectiveSummary = computed(() => {
  const s = publicSummary.value.trim();
  if (s) return s;
  return `【AI整理】${title.value.trim() || '（事项标题）'}。负责人：${ownerName.value || '（待指定）'}；截止：${dueDate.value || '（待定）'}。`;
});

function cleanCriteria(): string[] {
  const out: string[] = [];
  for (const x of criteria.value) {
    const t = x.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

function sourceTag(origin: string | undefined) {
  if (origin === 'original') return 'tag-ok';
  if (origin === 'manual') return 'tag-manual';
  return 'tag-ai';
}

function buildPatch(): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (title.value.trim() !== c.title) patch.title = title.value.trim();
  if (requirement.value.trim() !== c.requirement) patch.requirement = requirement.value.trim();
  if ((ownerUserId.value || null) !== (c.ownerUserId || null)) patch.ownerUserId = ownerUserId.value || null;
  if ((dueDate.value || null) !== (c.dueDate || null)) patch.dueDate = dueDate.value || null;
  const crits = cleanCriteria();
  if (JSON.stringify(crits) !== JSON.stringify(c.acceptanceCriteria ?? [])) patch.acceptanceCriteria = crits;
  if (publicSummary.value.trim() && publicSummary.value.trim() !== (c.publicSummary ?? '')) patch.publicSummary = publicSummary.value.trim();
  return patch;
}

async function saveDraft() {
  saveError.value = '';
  const patch = buildPatch();
  if (Object.keys(patch).length === 0) {
    toast('没有需要保存的修改', 'info');
    return;
  }
  busy.value = true;
  try {
    const res = await api(`/candidates/${c.id}`, { method: 'PATCH', body: patch });
    emit('updated', res.candidate);
    toast('修改已保存为草稿');
  } catch (e) {
    saveError.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}

async function publish() {
  serverErrors.value = [];
  saveError.value = '';
  if (localErrors.value.length > 0) {
    serverErrors.value = localErrors.value;
    return;
  }
  busy.value = true;
  try {
    const patch = buildPatch();
    if (Object.keys(patch).length > 0) {
      const saved = await api(`/candidates/${c.id}`, { method: 'PATCH', body: patch });
      emit('updated', saved.candidate);
    }
    const body: Record<string, unknown> = {
      reviewerId: reviewerId.value || null,
      publicSummary: effectiveSummary.value,
    };
    if (quotes.length > 0) {
      body.originExcerpt = quotes.filter((q) => q.checked).map((q) => q.quote);
    }
    const res = await api(`/candidates/${c.id}/publish`, { method: 'POST', body });
    emit('published', res);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'publish_incomplete') {
      const errs = (e.details as { errors?: { message?: string }[] } | null)?.errors ?? [];
      serverErrors.value = errs.map((x) => x.message ?? '').filter(Boolean);
      if (serverErrors.value.length === 0) serverErrors.value = [e.message];
    } else {
      saveError.value = errorMessage(e);
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="modal-backdrop" @click.self="emit('close')">
    <div class="modal modal-xl">
      <div class="modal-head">
        <div>
          <h2>发布前核对</h2>
          <div class="small muted">{{ meeting?.title }} · 左文右改，确认负责人、期限与验收标准后再发布</div>
        </div>
        <button class="btn btn-sm btn-ghost" @click="emit('close')">关闭</button>
      </div>
      <div class="modal-body">
        <div class="split">
          <div class="split-left">
            <div class="section-title">会议原文出处</div>
            <div v-if="quotes.length === 0" class="empty" style="padding: 18px">
              <strong>该候选事项没有逐字原文片段</strong>
              可能由组织者手工补项；请在右侧填写完整信息。
            </div>
            <template v-else>
              <div v-for="(q, i) in quotes" :key="i" class="quote">
                <label class="check-row" style="align-items: flex-start">
                  <input v-model="q.checked" type="checkbox" />
                  <div class="grow">
                    <div class="pre-wrap">“{{ q.quote }}”</div>
                    <div class="tiny muted mt-1">
                      <span v-if="q.segmentSeq">片段 #{{ q.segmentSeq }}</span>
                      <span v-if="q.startMs !== undefined && q.startMs !== null"> · {{ fmtMs(q.startMs) }} – {{ fmtMs(q.endMs) }}</span>
                      <span v-if="q.checked"> · 发布后作为事项原文摘要保留</span>
                    </div>
                  </div>
                </label>
              </div>
              <div class="hint mt-1">取消勾选的片段不会写入事项原文摘要；发布后仍可在会议详情查看完整纪要。</div>
            </template>

            <div class="divider"></div>
            <div class="section-title">AI 提取说明</div>
            <div class="small muted">
              <div v-if="c.ownerNote" class="mb-1">负责人：{{ c.ownerNote }}</div>
              <div v-if="c.ownerWarning" class="banner banner-warn mb-1">{{ c.ownerWarning }}</div>
              <div v-if="fs.owner?.note && fs.owner?.origin === 'ai'" class="mb-1">负责人来源：{{ fs.owner.note }}</div>
              <div v-if="fs.due_date?.note && fs.due_date?.origin === 'ai'" class="mb-1">期限来源：{{ fs.due_date.note }}</div>
              <div v-if="fs.acceptance_criteria?.note" class="mb-1">验收标准：{{ fs.acceptance_criteria.note }}</div>
              <div v-if="c.ownerRaw">原文中的负责人称呼：{{ c.ownerRaw }}</div>
              <div v-if="c.dueRaw">原文中的期限表述：{{ c.dueRaw }}</div>
            </div>
          </div>

          <div>
            <div class="field">
              <label class="field-label">
                事项标题
                <span class="tag" :class="sourceTag(fs.title?.origin)" style="margin-left: 4px">{{ fieldOriginLabel(fs.title?.origin) }}</span>
              </label>
              <input v-model="title" class="input" maxlength="200" />
            </div>
            <div class="field">
              <label class="field-label">
                事项要求
                <span class="tag" :class="sourceTag(fs.requirement?.origin)" style="margin-left: 4px">{{ fieldOriginLabel(fs.requirement?.origin) }}</span>
              </label>
              <textarea v-model="requirement" class="input" rows="3" />
            </div>
            <div class="form-grid">
              <div class="field">
                <label class="field-label">
                  负责人
                  <span class="tag" :class="sourceTag(fs.owner?.origin)" style="margin-left: 4px">{{ fieldOriginLabel(fs.owner?.origin) }}</span>
                  <span v-if="c.ownerAmbiguous" class="tag tag-warn" style="margin-left: 4px">重名/多名候选</span>
                </label>
                <select v-model="ownerUserId" class="input">
                  <option value="">— 请选择负责人 —</option>
                  <optgroup v-if="participantMembers.length > 0" label="参会人">
                    <option v-for="m in participantMembers" :key="m.id" :value="m.id">{{ m.displayName }} (@{{ m.username }})</option>
                  </optgroup>
                  <optgroup v-if="otherMembers.length > 0" label="其他成员">
                    <option v-for="m in otherMembers" :key="m.id" :value="m.id">{{ m.displayName }} (@{{ m.username }})</option>
                  </optgroup>
                </select>
                <div v-if="!ownerUserId" class="error-text">必须明确到具体负责人后才能发布</div>
                <div v-else-if="c.ownerUserId && ownerUserId === c.ownerUserId && c.ownerAmbiguous" class="hint">AI 无法确认具体是谁，请人工确认后选择</div>
              </div>
              <div class="field">
                <label class="field-label">
                  截止日期
                  <span class="tag" :class="sourceTag(fs.due_date?.origin)" style="margin-left: 4px">{{ fieldOriginLabel(fs.due_date?.origin) }}</span>
                  <span v-if="c.dueRelative && dueDate === c.dueDate" class="tag tag-warn" style="margin-left: 4px">相对日期换算</span>
                </label>
                <input v-model="dueDate" class="input" type="date" />
                <div v-if="c.dueRelative && dueDate === c.dueDate && c.dueRaw" class="hint">原文“{{ c.dueRaw }}”，已按会议日期换算，请确认</div>
                <div v-else-if="dueDate && dueDate !== c.dueDate" class="hint">已手动调整期限</div>
              </div>
            </div>

            <div class="field">
              <label class="field-label">
                验收标准
                <span class="tag" :class="sourceTag(fs.acceptance_criteria?.origin)" style="margin-left: 4px">{{ fieldOriginLabel(fs.acceptance_criteria?.origin) }}</span>
              </label>
              <div v-if="criteria.length === 0" class="banner banner-warn">至少需要一条可核验的验收标准</div>
              <div v-for="(cr, idx) in criteria" :key="idx" class="row" style="margin-bottom: 6px; align-items: flex-start">
                <span class="crit-num">{{ idx + 1 }}</span>
                <input v-model="criteria[idx]" class="input" placeholder="例如：提交报价方案文档" />
                <button class="btn btn-sm btn-ghost" type="button" @click="criteria.splice(idx, 1)">移除</button>
              </div>
              <button class="btn btn-sm" type="button" @click="criteria.push('')">添加验收标准</button>
              <div class="hint">验收标准会随提交生成快照；AI 验收只依据这些标准核查提交材料，并在转人工时由复核人逐条查看。</div>
            </div>

            <div class="field">
              <label class="field-label">复核人（AI 无法确认时由谁人工复核）</label>
              <select v-model="reviewerId" class="input">
                <option value="">默认：组织者 {{ meeting?.organizer?.displayName }} 复核</option>
                <option v-for="p in participants" :key="p.id" :value="p.id">{{ p.displayName }}</option>
              </select>
            </div>

            <div class="field">
              <label class="field-label">公开摘要（参会人与引用会议可见，不含内部细节）</label>
              <textarea v-model="publicSummary" class="input" rows="3" :placeholder="'留空则按已确认字段生成：' + effectiveSummary" />
            </div>

            <div class="preview-box">
              <div class="section-title" style="margin-bottom: 6px">接收人可见内容预览</div>
              <div class="small mb-2">
                <div><span class="strong">负责人 {{ ownerName || '（待选择）' }}</span> 将收到派发通知，可见完整要求、验收标准与原文摘要，并可更新进展、提交附件。</div>
                <div><span class="strong">复核人 {{ reviewerName }}</span> 在 AI 转人工时收到通知，可查看验收标准、提交材料与 AI 疑点。</div>
              </div>
              <div class="sub-card">
                <div class="row wrap" style="gap: 6px">
                  <span class="strong">{{ title || '（事项标题）' }}</span>
                  <span class="pill pill-blue">执行中</span>
                </div>
                <div class="small mt-1 pre-wrap">{{ effectiveSummary }}</div>
                <div class="tiny muted mt-1">进度确认时间：发布时（{{ meeting?.localDate ? '发布后自动记录' : '发布后自动记录' }}）</div>
              </div>
              <div class="tiny muted mt-1">参会人及其他可见成员只能看到标题、状态、公开摘要与进度确认时间；完整纪要、录音、附件、验收证据与执行记录仅负责人、组织者、复核人可见。</div>
            </div>

            <div v-if="serverErrors.length > 0" class="banner banner-danger mt-2">
              <div>
                <div class="strong">还不能发布，请修正：</div>
                <ul>
                  <li v-for="(er, i) in serverErrors" :key="i">{{ er }}</li>
                </ul>
              </div>
            </div>
            <div v-if="saveError" class="banner banner-danger mt-2">{{ saveError }}</div>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" style="margin-right: auto" @click="emit('close')">取消</button>
        <button class="btn" :disabled="busy" @click="saveDraft">仅保存草稿</button>
        <button class="btn btn-primary" :disabled="busy" @click="publish">{{ busy ? '处理中…' : '确认发布并派发' }}</button>
      </div>
    </div>
  </div>
</template>
