<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { toast } from '../store.ts';
import { fmtDateTime } from '../utils.ts';

const router = useRouter();
const loading = ref(true);
const refreshing = ref(false);
const board = ref<any>(null);
let timer: number | undefined;

function doPrint() {
  window.print();
}

async function load(initial = false) {
  if (initial) loading.value = true;
  else refreshing.value = true;
  try {
    board.value = await api('/board');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

const segColor: Record<string, string> = {
  ok: '#0f9d7a',
  primary: '#0ea5e9',
  warn: '#e5a100',
  purple: '#6d5bd0',
  danger: '#e04853',
};

const segments = computed(() => board.value?.segments ?? []);
const totals = computed(() => board.value?.totals ?? {});
const statusTotal = computed(() => segments.value.reduce((s: number, x: any) => s + Number(x.count || 0), 0));

const maxTrend = computed(() => {
  const arr = board.value?.trend ?? [];
  return Math.max(1, ...arr.map((x: any) => Math.max(Number(x.created), Number(x.closed))));
});

const maxTeamTotal = computed(() => {
  const arr = board.value?.byTeam ?? [];
  return Math.max(1, ...arr.map((x: any) => Number(x.total)));
});

async function openItem(id: string) {
  try {
    await api(`/items/${id}`);
    router.push(`/items/${id}`);
  } catch {
    toast('该事项详情仅负责人、组织者或复核人可查看', 'error');
  }
}

async function openMeeting(id: string) {
  try {
    await api(`/meetings/${id}`);
    router.push(`/meetings/${id}`);
  } catch {
    toast('该会议详情仅会议组织者或参会人可查看', 'error');
  }
}

function statusLabel(s: string): string {
  const map: Record<string, string> = {
    in_progress: '执行中',
    pending_acceptance: '待验收',
    pending_review: '待复核',
    done: '已办结',
  };
  return map[s] ?? s;
}

function statusPill(s: string): string {
  const map: Record<string, string> = {
    in_progress: 'pill-blue',
    pending_acceptance: 'pill-amber',
    pending_review: 'pill-purple',
    done: 'pill-green',
  };
  return map[s] ?? 'pill-gray';
}

onMounted(() => {
  void load(true);
  timer = window.setInterval(() => void load(false), 60000);
});

onUnmounted(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <div class="board-page">
    <div class="page-head">
      <div>
        <h1 class="page-title">督办一张图</h1>
        <div class="sub">
          {{ board?.orgName ? board.orgName + ' · ' : '' }}组织督办全局总览（全员可见）
          <span v-if="board?.generatedAt"> · 更新于 {{ fmtDateTime(board.generatedAt) }}</span>
        </div>
      </div>
      <div class="btn-group no-print">
        <button class="btn" type="button" :disabled="refreshing" @click="load(false)">{{ refreshing ? '刷新中…' : '刷新数据' }}</button>
        <button class="btn btn-primary" type="button" @click="doPrint">打印 / 导出简报</button>
      </div>
    </div>

    <div v-if="loading" class="loading">正在汇总督办数据…</div>

    <template v-else-if="board">
      <!-- KPI cards -->
      <div class="kpi-grid">
        <div class="kpi">
          <div class="kpi-label">督办事项总数</div>
          <div class="kpi-num">{{ totals.items ?? 0 }}</div>
          <div class="kpi-sub">累计会议 {{ totals.meetings ?? 0 }} 场 · 未结 {{ totals.active ?? 0 }}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">执行中</div>
          <div class="kpi-num c-primary">{{ totals.inProgress ?? 0 }}</div>
          <div class="kpi-sub">正常推进，未超期限</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">待验收 / 待复核</div>
          <div class="kpi-num c-warn">{{ totals.pendingReview ?? 0 }}</div>
          <div class="kpi-sub">负责人已提交，等待核查</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">已办结</div>
          <div class="kpi-num c-ok">{{ totals.done ?? 0 }}</div>
          <div class="kpi-sub">整体办结率 {{ totals.closeRate ?? 0 }}%</div>
        </div>
        <div class="kpi" :class="{ 'kpi-alert': (totals.overdue ?? 0) > 0 }">
          <div class="kpi-label">逾期未完成</div>
          <div class="kpi-num c-danger">{{ totals.overdue ?? 0 }}</div>
          <div class="kpi-sub">超过期限仍在执行</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">按期办结率</div>
          <div class="kpi-num c-ok">{{ totals.onTimeRate ?? 0 }}%</div>
          <div class="kpi-sub">已办结事项按期完成占比</div>
        </div>
      </div>

      <!-- Row 1: status + trend -->
      <div class="grid-2 mt-3">
        <div class="card">
          <div class="card-head"><h2>事项状态分布</h2></div>
          <div class="card-body">
            <div v-if="statusTotal === 0" class="empty">暂无已发布督办事项</div>
            <template v-else>
              <div class="stack-bar">
                <div
                  v-for="s in segments"
                  :key="s.key"
                  class="stack-seg"
                  :style="{ width: (s.count / statusTotal * 100) + '%', background: segColor[s.color] }"
                  :title="s.label + '：' + s.count"
                />
              </div>
              <div class="seg-legend">
                <div v-for="s in segments" :key="s.key" class="seg-item">
                  <span class="dot" :style="{ background: segColor[s.color] }" />
                  <span class="seg-name">{{ s.label }}</span>
                  <span class="seg-count">{{ s.count }}</span>
                  <span class="tiny muted">{{ statusTotal ? Math.round(s.count / statusTotal * 100) : 0 }}%</span>
                </div>
              </div>
            </template>
            <div class="tiny muted mt-2">口径：已撤销事项不计入；逾期按「执行中且超过当前期限」统计。</div>
          </div>
        </div>

        <div class="card">
          <div class="card-head">
            <h2>近 6 个月新增与办结</h2>
            <div class="tiny muted"><span class="dot inline" style="background:#38bdf8" /> 新增　<span class="dot inline" style="background:#0f9d7a" /> 办结</div>
          </div>
          <div class="card-body">
            <div class="trend-chart">
              <div v-for="t in board.trend" :key="t.month" class="trend-col">
                <div class="trend-bars">
                  <div class="bar" :style="{ height: Math.max(3, (t.created / maxTrend) * 110) + 'px', background: '#38bdf8' }" :title="'新增 ' + t.created" />
                  <div class="bar" :style="{ height: Math.max(3, (t.closed / maxTrend) * 110) + 'px', background: '#0f9d7a' }" :title="'办结 ' + t.closed" />
                </div>
                <div class="trend-val tiny">{{ t.created }}/{{ t.closed }}</div>
                <div class="trend-label tiny muted">{{ t.month.slice(5) }}月</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Row 2: team + series -->
      <div class="grid-2 mt-3">
        <div class="card">
          <div class="card-head"><h2>各部门事项办理情况</h2><span class="tiny muted">按会议归属部门统计</span></div>
          <div class="card-body">
            <div v-if="!board.byTeam?.length" class="empty">暂无数据</div>
            <div v-for="t in board.byTeam" :key="t.name" class="team-row">
              <div class="row between mb-1">
                <span class="strong">{{ t.name }}</span>
                <span class="tiny muted">共 {{ t.total }} · 办结 {{ t.done }} · <span :class="t.overdue ? 'c-danger strong' : ''">逾期 {{ t.overdue }}</span></span>
              </div>
              <div class="mini-bar">
                <div class="mini-fill ok" :style="{ width: (t.done / maxTeamTotal * 100) + '%' }" />
                <div class="mini-fill danger" :style="{ width: (t.overdue / maxTeamTotal * 100) + '%' }" />
                <div class="mini-fill rest" :style="{ width: (Math.max(0, t.active - t.overdue) / maxTeamTotal * 100) + '%' }" />
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>会议系列督办情况</h2><span class="tiny muted">前 10 个系列</span></div>
          <div class="card-body tight">
            <table v-if="board.bySeries?.length" class="simple-table">
              <thead>
                <tr><th>会议系列</th><th class="num">事项数</th><th class="num">已办结</th><th class="num">逾期</th></tr>
              </thead>
              <tbody>
                <tr v-for="s in board.bySeries" :key="s.name">
                  <td>{{ s.name }}</td>
                  <td class="num">{{ s.total }}</td>
                  <td class="num c-ok">{{ s.done }}</td>
                  <td class="num" :class="s.overdue ? 'c-danger strong' : ''">{{ s.overdue }}</td>
                </tr>
              </tbody>
            </table>
            <div v-else class="empty">暂无数据</div>
          </div>
        </div>
      </div>

      <!-- Row 3: lists -->
      <div class="grid-3 mt-3">
        <div class="card">
          <div class="card-head"><h2>逾期事项</h2><span class="pill pill-red">{{ board.overdueList?.length ?? 0 }}</span></div>
          <div class="card-body tight list-box">
            <div v-if="!board.overdueList?.length" class="empty">没有逾期事项，继续保持</div>
            <div v-for="it in board.overdueList" :key="it.id" class="mini-item clickable" @click="openItem(it.id)">
              <div class="row between">
                <span class="item-title ellipsis">{{ it.title }}</span>
                <span class="pill pill-red">逾期 {{ it.overdueDays }} 天</span>
              </div>
              <div class="tiny muted mt-1">{{ it.ownerName }} · 期限 {{ it.dueDate }}<span v-if="it.teamName"> · {{ it.teamName }}</span></div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>7 日内到期</h2><span class="pill pill-amber">{{ board.dueSoonList?.length ?? 0 }}</span></div>
          <div class="card-body tight list-box">
            <div v-if="!board.dueSoonList?.length" class="empty">未来 7 天暂无到期事项</div>
            <div v-for="it in board.dueSoonList" :key="it.id" class="mini-item clickable" @click="openItem(it.id)">
              <div class="row between">
                <span class="item-title ellipsis">{{ it.title }}</span>
                <span class="pill" :class="it.daysLeft === 0 ? 'pill-amber' : 'pill-blue'">{{ it.daysLeft === 0 ? '今天到期' : '剩 ' + it.daysLeft + ' 天' }}</span>
              </div>
              <div class="tiny muted mt-1">{{ it.ownerName }} · <span class="pill-mini" :class="statusPill(it.status)">{{ statusLabel(it.status) }}</span></div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>最新办结</h2><span class="pill pill-green">{{ board.recentDoneList?.length ?? 0 }}</span></div>
          <div class="card-body tight list-box">
            <div v-if="!board.recentDoneList?.length" class="empty">暂无办结记录</div>
            <div v-for="it in board.recentDoneList" :key="it.id" class="mini-item clickable" @click="openItem(it.id)">
              <div class="row between">
                <span class="item-title ellipsis">{{ it.title }}</span>
                <span class="pill pill-green">已办结</span>
              </div>
              <div class="tiny muted mt-1">{{ it.ownerName }} · {{ fmtDateTime(it.closedAt) }}</div>
            </div>
          </div>
        </div>
      </div>

      <!-- Row 4: recent meetings -->
      <div class="card mt-3">
        <div class="card-head"><h2>最近会议</h2><router-link class="small" to="/meetings">查看全部会议 →</router-link></div>
        <div class="card-body tight">
          <div v-if="!board.recentMeetings?.length" class="empty">暂无会议，点击右上角「会议」上传纪要或录音开始督办</div>
          <div v-for="m in board.recentMeetings" :key="m.id" class="meet-row clickable" @click="openMeeting(m.id)">
            <div class="strong">{{ m.title }}</div>
            <div class="tiny muted">{{ fmtDateTime(m.startedAt) }}<span v-if="m.teamName"> · {{ m.teamName }}</span><span v-if="m.seriesName"> · {{ m.seriesName }}</span><span v-if="m.organizerName"> · 组织者 {{ m.organizerName }}</span></div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.kpi-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 12px; }
.kpi { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: 14px 16px; box-shadow: var(--shadow-sm); }
.kpi-alert { border-color: #f3cbd0; background: #fffafa; }
.kpi-label { font-size: 12.5px; color: var(--muted); }
.kpi-num { font-size: 30px; font-weight: 800; line-height: 1.25; margin: 4px 0 2px; color: var(--ink); }
.kpi-sub { font-size: 11.5px; color: #8296ad; }
.c-primary { color: var(--primary-dark); }
.c-ok { color: var(--ok); }
.c-warn { color: var(--warn); }
.c-danger { color: var(--danger); }
.mt-3 { margin-top: 14px; }
.grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
.grid-2 .card + .card, .grid-3 .card + .card { margin-top: 0; }
.stack-bar { display: flex; height: 22px; border-radius: 6px; overflow: hidden; background: #f1f5f9; }
.stack-seg { height: 100%; transition: width 0.3s; }
.seg-legend { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 14px; }
.seg-item { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
.dot.inline { width: 8px; height: 8px; margin-right: 3px; }
.seg-count { font-weight: 750; color: var(--ink); }
.trend-chart { display: flex; justify-content: space-around; align-items: flex-end; height: 160px; padding-top: 10px; }
.trend-col { display: flex; flex-direction: column; align-items: center; flex: 1; }
.trend-bars { display: flex; align-items: flex-end; gap: 4px; height: 110px; }
.bar { width: 16px; border-radius: 4px 4px 0 0; }
.trend-val { margin-top: 6px; color: var(--ink); }
.team-row { margin-bottom: 12px; }
.team-row:last-child { margin-bottom: 0; }
.mini-bar { display: flex; height: 10px; border-radius: 5px; overflow: hidden; background: #eef3f8; }
.mini-fill { height: 100%; }
.mini-fill.ok { background: var(--ok); }
.mini-fill.danger { background: var(--danger); }
.mini-fill.rest { background: #7cc7ee; }
.simple-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.simple-table th { text-align: left; font-weight: 600; color: var(--muted); padding: 8px 10px; border-bottom: 1px solid var(--line); }
.simple-table td { padding: 8px 10px; border-bottom: 1px solid #f2f6fa; }
.simple-table .num { text-align: right; }
.list-box { max-height: 340px; overflow-y: auto; }
.mini-item { padding: 10px 12px; border-radius: 8px; }
.mini-item + .mini-item { border-top: 1px solid #f2f6fa; }
.item-title { font-weight: 600; max-width: 68%; display: inline-block; }
.clickable { cursor: pointer; }
.clickable:hover { background: #f5fbff; }
.pill-mini { font-size: 11px; padding: 0 6px; border-radius: 4px; }
.meet-row { padding: 9px 10px; border-radius: 8px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.meet-row + .meet-row { border-top: 1px solid #f2f6fa; }
@media (max-width: 1100px) {
  .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .grid-2, .grid-3 { grid-template-columns: 1fr; }
}
@media print {
  .no-print { display: none !important; }
}
</style>
