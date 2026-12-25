<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { api, errorMessage, uploadFile } from '../api.ts';
import { auth, refreshMe, toast } from '../store.ts';
import { ENROLLMENT_MODE, ENROLLMENT_STATUS, fmtBytes, fmtDateTime, fmtMs } from '../utils.ts';

const vp = ref<any>(null);
const loading = ref(true);
const loadError = ref('');
const busy = ref('');
const agreed = ref(false);
const lastResult = ref<any>(null);
const historySegId = ref('');

const recording = ref(false);
let recorder: MediaRecorder | null = null;
let chunks: Blob[] = [];
let mediaStream: MediaStream | null = null;
let recordEnrollmentId = '';

const tz = computed(() => auth.org?.timezone);
const consent = computed(() => vp.value?.consent ?? null);
const activeTemplate = computed(() => vp.value?.activeTemplate ?? null);
const enrollments = computed<any[]>(() => vp.value?.enrollments ?? []);
const draft = computed<any>(() => enrollments.value.find((e) => e.status === 'draft') ?? null);
const eligible = computed<any[]>(() => vp.value?.eligibleHistorySegments ?? []);
const policy = computed<any>(() => vp.value?.policy ?? {});
const thresholds = computed<any>(() => vp.value?.thresholds ?? {});
const engine = computed<any>(() => vp.value?.engine ?? {});
const draftRequired = computed(() => (draft.value?.mode === 'mic' ? 3 : 1));
const draftSamples = computed<any[]>(() => draft.value?.samples ?? []);
const pastEnrollments = computed(() => enrollments.value.filter((e) => e.status !== 'draft'));

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    vp.value = await api('/me/voiceprint');
    loadError.value = '';
    if (historySegId.value && !eligible.value.some((s) => s.segmentId === historySegId.value)) historySegId.value = '';
  } catch (e) {
    loadError.value = errorMessage(e);
    if (!silent) toast(loadError.value, 'error');
  } finally {
    loading.value = false;
  }
}

async function acceptConsent() {
  busy.value = 'consent';
  try {
    await api('/me/voiceprint/consent', { method: 'POST', body: {} });
    toast('已记录声纹登记同意');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function startEnrollment(mode: 'mic' | 'upload' | 'history') {
  if (!agreed.value) {
    toast('请先勾选同意声纹登记说明，并确认录音为本人声音', 'error');
    return;
  }
  busy.value = 'start';
  try {
    await api('/me/voiceprint/enrollments', { method: 'POST', body: { mode, consent: true } });
    lastResult.value = null;
    historySegId.value = '';
    toast('已创建登记任务，请按提示添加录音');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function submitSampleFile(eid: string, file: File) {
  busy.value = 'sample';
  try {
    await uploadFile(`/me/voiceprint/enrollments/${eid}/samples`, file, 'file');
    toast('录音片段已添加');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

function onSamplePicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file && draft.value) void submitSampleFile(draft.value.id, file);
  input.value = '';
}

function stopTracks() {
  if (mediaStream) {
    for (const t of mediaStream.getTracks()) t.stop();
    mediaStream = null;
  }
  recorder = null;
  recording.value = false;
}

async function startRecord() {
  if (!draft.value) return;
  if (draftSamples.value.length >= 3) {
    toast('最多 3 段短句录音，请先提交或移除已有片段', 'error');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('当前浏览器不支持直接录音，请改用下方「选择音频文件」上传', 'error');
    return;
  }
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const rec = new MediaRecorder(mediaStream);
    recorder = rec;
    recordEnrollmentId = draft.value.id;
    chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = () => {
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      stopTracks();
      if (blob.size > 0 && recordEnrollmentId) {
        const file = new File([blob], `mic-${Date.now()}.webm`, { type: blob.type || 'audio/webm' });
        void submitSampleFile(recordEnrollmentId, file);
      }
    };
    rec.start();
    recording.value = true;
  } catch (e) {
    stopTracks();
    toast('无法使用麦克风：' + (e instanceof Error ? e.message : '请检查浏览器权限'), 'error');
  }
}

function stopRecord() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  recording.value = false;
}

async function removeSample(sampleId: string) {
  if (!draft.value) return;
  busy.value = 'sample';
  try {
    await api(`/me/voiceprint/enrollments/${draft.value.id}/samples/${sampleId}`, { method: 'DELETE' });
    toast('已移除该录音片段');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function addHistorySample() {
  if (!draft.value || !historySegId.value) {
    toast('请先选择一条历史单人片段', 'error');
    return;
  }
  busy.value = 'history';
  try {
    await api(`/me/voiceprint/enrollments/${draft.value.id}/history`, { method: 'POST', body: { segmentId: historySegId.value } });
    historySegId.value = '';
    toast('已添加历史片段作为登记样本');
    await load(true);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function submitEnrollment() {
  if (!draft.value) return;
  busy.value = 'submit';
  try {
    const res = await api(`/me/voiceprint/enrollments/${draft.value.id}/submit`, { method: 'POST', body: {} });
    lastResult.value = res;
    if (res.status === 'completed') {
      toast('声纹登记完成，特征已加密保存，登记专用录音已删除');
    } else {
      toast('登记未通过校验：' + (res.rejectReason || '录音不符合要求'), 'error');
    }
    await load(true);
    await refreshMe().catch(() => undefined);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function revokeVoiceprint() {
  if (!window.confirm('撤销后将删除你的声纹特征并停止后续匹配，历史已发布的转写标注不会被自动修改。确认撤销？')) return;
  busy.value = 'revoke';
  try {
    await api('/me/voiceprint/revoke', { method: 'POST', body: {} });
    lastResult.value = null;
    toast('已撤销并删除声纹模板');
    await load(true);
    await refreshMe().catch(() => undefined);
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

onMounted(() => {
  void load();
});
onUnmounted(() => {
  if (recorder && recorder.state !== 'inactive') {
    try {
      recorder.stop();
    } catch {
      // ignore
    }
  }
  stopTracks();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>我的声纹</h1>
        <div class="sub">用于在会议录音转写中辅助区分发言人并减少人工校对；是否登记完全由你自愿决定，可随时撤销删除。</div>
      </div>
    </div>

    <div v-if="loading" class="loading">正在加载声纹设置…</div>
    <div v-else-if="loadError" class="card">
      <div class="empty">
        <strong>无法加载声纹设置</strong>
        {{ loadError }}
        <div class="mt-2"><button class="btn btn-sm" @click="load()">重试</button></div>
      </div>
    </div>

    <template v-else-if="vp">
      <div class="card">
        <div class="card-head">
          <h2>用途、保存与删除说明</h2>
          <span v-if="consent" class="pill pill-green">已同意（{{ consent.version }} · {{ fmtDateTime(consent.consentedAt, tz) }}）</span>
          <span v-else class="pill pill-amber">尚未同意</span>
        </div>
        <div class="card-body">
          <div class="form-grid">
            <div>
              <div class="section-title">用途</div>
              <p class="small">{{ policy.purpose }}</p>
              <div class="section-title">保存方式</div>
              <p class="small">{{ policy.storage }}</p>
            </div>
            <div>
              <div class="section-title">删除与撤销</div>
              <p class="small">{{ policy.deletion }}</p>
              <div class="section-title">同意与边界</div>
              <p class="small">{{ policy.consent }}</p>
            </div>
          </div>
          <div class="banner banner-info">
            <div>
              当前声纹引擎：<span class="strong">{{ engine.name }}</span>（{{ engine.version }}）。仅在你本人主动同意并完成登记后才会建立声纹模板；邀请、组织者标注姓名或会议改名都不会自动建立跨会议声纹档案。
              <span v-if="!consent"> 开始登记前请阅读以上说明并点击「同意声纹登记说明」。</span>
            </div>
          </div>
          <div v-if="engine.fallbackReason" class="banner banner-warn mt-2">{{ engine.fallbackReason }}</div>
          <div class="row wrap mt-2">
            <button v-if="!consent" class="btn btn-sm btn-primary" :disabled="busy === 'consent'" @click="acceptConsent">同意声纹登记说明</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>当前声纹状态</h2>
          <span v-if="activeTemplate" class="pill pill-green">已登记</span>
          <span v-else class="pill pill-gray">未登记</span>
        </div>
        <div class="card-body">
          <template v-if="activeTemplate">
            <div v-if="activeTemplate.engineCompatible === false" class="banner banner-warn mb-2">
              该声纹模板由旧引擎（{{ activeTemplate.engine }} / {{ activeTemplate.modelVersion }}）生成，与当前引擎不兼容，不会参与会议发言人的自动匹配；请重新登记声纹。
            </div>
            <div class="kv" style="max-width: 560px">
              <div class="k">引擎</div>
              <div>{{ activeTemplate.engine }}（{{ activeTemplate.modelVersion }}）</div>
              <div class="k">登记方式</div>
              <div>{{ ENROLLMENT_MODE[activeTemplate.source] ?? activeTemplate.source }}</div>
              <div class="k">同意版本</div>
              <div>{{ activeTemplate.consentVersion }} · {{ fmtDateTime(activeTemplate.consentAt, tz) }}</div>
              <div class="k">生成时间</div>
              <div>{{ fmtDateTime(activeTemplate.createdAt, tz) }}</div>
              <div class="k">匹配阈值</div>
              <div>匹配 ≥ {{ thresholds.matchThreshold }}，不确定 ≥ {{ thresholds.uncertainThreshold }}（低于不确定阈值不猜测姓名）</div>
            </div>
            <div class="mt-2">
              <button class="btn btn-sm btn-danger" :disabled="busy === 'revoke'" @click="revokeVoiceprint">{{ busy === 'revoke' ? '处理中…' : '撤销并删除我的声纹' }}</button>
              <span class="tiny muted" style="margin-left: 8px">撤销后立即停止后续匹配；已发布事项的发言人标注不会被自动改动。</span>
            </div>
          </template>
          <div v-else class="small muted">
            你还没有可用的声纹模板。完成下方任一方式登记并通过校验后，声纹特征会加密保存在本机数据库，仅用于会议转写中的发言人匹配；不会发送给文本模型或外部转写服务。
            <span v-if="auth.hasVoiceprint">（系统显示你仍有历史声纹，请刷新或撤销后重试）</span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>登记或更新声纹</h2>
          <span class="small muted">重新登记成功后会替换旧模板并撤销旧特征</span>
        </div>
        <div class="card-body">
          <label class="check-row mb-2">
            <input v-model="agreed" type="checkbox" />
            <span>我已阅读并同意上述声纹登记说明，确认用于登记的录音是我本人的声音，且已获得必要授权。</span>
          </label>
          <div class="form-grid-3">
            <div class="sub-card">
              <h3>麦克风 3 段短句</h3>
              <div class="small muted mt-1">按提示录制 3 段短句（每段约 6–20 秒），系统会检查声音一致性与音质。</div>
              <div class="mt-2">
                <button class="btn btn-sm btn-primary" :disabled="!agreed || busy === 'start'" @click="startEnrollment('mic')">开始麦克风登记</button>
              </div>
            </div>
            <div class="sub-card">
              <h3>上传单人录音</h3>
              <div class="small muted mt-1">上传 1 个只有你本人清晰说话的文件（约 3 秒–3 分钟，WAV/MP3 等）。</div>
              <div class="mt-2">
                <button class="btn btn-sm btn-primary" :disabled="!agreed || busy === 'start'" @click="startEnrollment('upload')">上传单人录音登记</button>
              </div>
            </div>
            <div class="sub-card">
              <h3>使用历史单人片段</h3>
              <div class="small muted mt-1">从你已明确归属本人的会议单人片段中选取 1 段；不会自动建档，需要你主动选择并确认。</div>
              <div class="mt-2">
                <button class="btn btn-sm btn-primary" :disabled="!agreed || busy === 'start'" @click="startEnrollment('history')">选择历史片段登记</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-if="draft" class="card">
        <div class="card-head">
          <h2>当前登记：{{ ENROLLMENT_MODE[draft.mode] ?? draft.mode }} <span class="pill pill-blue">待提交</span></h2>
          <span class="small muted">已添加 {{ draftSamples.length }} / {{ draftRequired }} 个样本</span>
        </div>
        <div class="card-body">
          <div class="banner banner-info mb-2">
            登记专用录音仅用于本次特征提取，提交处理完成后会立即删除（无论通过还是未通过）；提交后不可再修改样本。
          </div>

          <template v-if="draft.mode === 'mic'">
            <div class="sub-card mb-2">
              <div class="row wrap">
                <button v-if="!recording" class="btn btn-sm btn-primary" :disabled="draftSamples.length >= 3 || busy === 'sample'" @click="startRecord">开始录制短句</button>
                <button v-else class="btn btn-sm btn-danger" @click="stopRecord">停止录制并添加</button>
                <span v-if="recording" class="small" style="color: var(--danger)">正在录音…请自然朗读一段短句，完成后点击停止</span>
                <span class="small muted">或</span>
                <label class="btn btn-sm" :class="{ dim: draftSamples.length >= 3 }">
                  选择音频文件
                  <input type="file" accept="audio/*" style="display: none" :disabled="draftSamples.length >= 3" @change="onSamplePicked" />
                </label>
              </div>
              <div class="hint">每段建议 6–20 秒；请在安静环境、同一设备下朗读不同短句，避免多人说话或明显背景噪声。需要浏览器允许麦克风权限（不支持录音的浏览器可上传已有音频文件）。</div>
            </div>
          </template>

          <template v-else-if="draft.mode === 'upload'">
            <div class="sub-card mb-2">
              <label class="btn btn-sm btn-primary" :class="{ dim: draftSamples.length >= 1 }">
                {{ draftSamples.length >= 1 ? '已添加 1 个文件' : '选择单人录音文件' }}
                <input type="file" accept="audio/*" style="display: none" :disabled="draftSamples.length >= 1" @change="onSamplePicked" />
              </label>
              <div class="hint">要求只有你本人说话、无音乐或多人重叠，时长约 3 秒–3 分钟；录音过短、静音或削波会被拒绝。</div>
            </div>
          </template>

          <template v-else>
            <div class="sub-card mb-2">
              <div v-if="eligible.length === 0" class="empty" style="padding: 14px">
                <strong>暂无可用的历史单人片段</strong>
                只有在已完成的录音转写中，你被标注为本人（例如转写匹配为已匹配或手动标注为你）且该片段为单人语音时，才能选用。
              </div>
              <template v-else>
                <div style="max-height: 240px; overflow-y: auto">
                  <label v-for="s in eligible" :key="s.segmentId" class="sub-card pointer" :class="{ selected: historySegId === s.segmentId }" style="display: block; margin-bottom: 6px">
                    <div class="row top">
                      <input v-model="historySegId" type="radio" :value="s.segmentId" style="margin-top: 3px" />
                      <div class="grow">
                        <div class="small strong">{{ s.meetingTitle }} <span class="muted">· {{ fmtMs(s.startMs) }}–{{ fmtMs(s.endMs) }}（{{ (Number(s.durationMs) / 1000).toFixed(1) }} 秒）</span></div>
                        <div class="tiny muted">{{ s.materialFilename }} · {{ fmtDateTime(s.createdAt, tz) }}</div>
                        <div class="small mt-1">{{ s.text.slice(0, 120) }}{{ s.text.length > 120 ? '…' : '' }}</div>
                      </div>
                    </div>
                  </label>
                </div>
                <button class="btn btn-sm" :disabled="!historySegId || busy === 'history'" @click="addHistorySample">{{ busy === 'history' ? '处理中…' : '添加所选片段' }}</button>
                <div class="hint">历史片段会从原会议录音中裁剪并复制用于本次登记，提交处理完成后删除登记副本；原会议录音不变。</div>
              </template>
            </div>
          </template>

          <div class="section-title">已添加的样本</div>
          <div v-if="draftSamples.length === 0" class="small muted mb-2">还没有样本，请按上方方式添加 {{ draftRequired }} 个样本。</div>
          <div v-else class="table-wrap mb-2">
            <table class="table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>文件名 / 来源</th>
                  <th>大小</th>
                  <th>时长</th>
                  <th>添加时间</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(sm, i) in draftSamples" :key="sm.id">
                  <td>{{ i + 1 }}</td>
                  <td>
                    {{ sm.filename }}
                    <span v-if="sm.sourceSegmentId" class="tag" style="margin-left: 4px">历史片段</span>
                  </td>
                  <td>{{ fmtBytes(sm.sizeBytes) }}</td>
                  <td>{{ sm.durationMs ? fmtMs(sm.durationMs) : '-' }}</td>
                  <td>{{ fmtDateTime(sm.addedAt, tz) }}</td>
                  <td class="right">
                    <button class="btn btn-sm btn-ghost" :disabled="busy === 'sample'" @click="removeSample(sm.id)">移除</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <button class="btn btn-primary" :disabled="draftSamples.length < draftRequired || busy === 'submit'" @click="submitEnrollment">
            {{ busy === 'submit' ? '正在校验并提取特征…' : '提交并生成声纹' }}
          </button>
          <span v-if="draftSamples.length < draftRequired" class="tiny muted" style="margin-left: 8px">还需 {{ draftRequired - draftSamples.length }} 个样本才能提交</span>
        </div>
      </div>

      <div v-if="lastResult" class="card">
        <div class="card-head">
          <h2>本次提交结果</h2>
          <span class="pill" :class="lastResult.status === 'completed' ? 'pill-green' : 'pill-red'">
            {{ lastResult.status === 'completed' ? '登记完成' : '未通过校验' }}
          </span>
        </div>
        <div class="card-body">
          <div v-if="lastResult.status === 'completed'" class="banner banner-ok mb-2">
            声纹特征已生成并加密保存（引擎 {{ lastResult.template?.engine }} / {{ lastResult.template?.modelVersion }}），之后在你有权限的会议录音转写中会辅助匹配你的姓名。登记专用录音已删除。
          </div>
          <div v-else class="banner banner-danger mb-2">{{ lastResult.rejectReason || '录音不符合登记要求，请重新登记' }}</div>
          <div v-if="(lastResult.checks ?? []).length > 0" class="table-wrap">
            <table class="table">
              <thead>
                <tr><th>样本</th><th>结果</th><th>时长</th><th>一致性</th><th>问题</th></tr>
              </thead>
              <tbody>
                <tr v-for="(ck, i) in lastResult.checks" :key="i">
                  <td>{{ ck.filename }}</td>
                  <td><span class="pill" :class="ck.ok ? 'pill-green' : 'pill-red'">{{ ck.ok ? '通过' : '不合格' }}</span></td>
                  <td>{{ ck.durationMs ? (Number(ck.durationMs) / 1000).toFixed(1) + ' 秒' : '-' }}</td>
                  <td>{{ ck.similarity !== undefined ? Number(ck.similarity).toFixed(2) : '-' }}</td>
                  <td class="small" style="color: var(--danger)">{{ (ck.issues ?? []).join('；') }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>登记历史</h2>
          <span class="small muted">仅显示最近记录</span>
        </div>
        <div class="card-body">
          <div v-if="pastEnrollments.length === 0" class="empty" style="padding: 16px">
            <strong>暂无历史登记记录</strong>
          </div>
          <div v-for="e in pastEnrollments" :key="e.id" class="sub-card">
            <div class="row wrap" style="gap: 6px">
              <span class="strong small">{{ ENROLLMENT_MODE[e.mode] ?? e.mode }}</span>
              <span class="pill" :class="ENROLLMENT_STATUS[e.status]?.cls ?? 'pill-gray'">{{ ENROLLMENT_STATUS[e.status]?.label ?? e.status }}</span>
              <span class="tiny muted">{{ fmtDateTime(e.createdAt, tz) }} · {{ (e.samples ?? []).length }} 个样本</span>
              <span v-if="e.completedAt" class="tiny muted">· 完成于 {{ fmtDateTime(e.completedAt, tz) }}</span>
            </div>
            <div v-if="e.rejectReason" class="small mt-1" style="color: var(--danger)">未通过原因：{{ e.rejectReason }}</div>
            <div v-if="(e.checks ?? []).length > 0" class="tiny muted mt-1">
              <span v-for="(ck, i) in e.checks" :key="i" style="margin-right: 10px">{{ ck.filename }}：{{ ck.ok ? '通过' : '不合格' + ((ck.issues ?? []).length ? '（' + ck.issues.join('；') + '）' : '') }}</span>
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>
