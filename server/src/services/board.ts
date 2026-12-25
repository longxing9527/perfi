import type { Core } from '../core.ts';
import { addDays, dateInTz, diffDays, nowIso } from '../lib/time.ts';

interface BoardItemRow {
  id: string;
  title: string;
  status: string;
  due_date: string;
  original_due_date: string;
  closed_at: string | null;
  blocked: number;
  created_at: string;
  owner_name: string | null;
  organizer_name: string | null;
  team_name: string | null;
  meeting_title: string | null;
  series_name: string | null;
}

const ITEM_SELECT = `
  SELECT i.id, i.title, i.status, i.due_date, i.original_due_date, i.closed_at, i.blocked, i.created_at,
         u.display_name AS owner_name, ou.display_name AS organizer_name,
         tm.name AS team_name, m.title AS meeting_title, ms.name AS series_name
  FROM items i
  LEFT JOIN users u ON u.id = i.owner_id
  LEFT JOIN users ou ON ou.id = i.organizer_id
  LEFT JOIN meetings m ON m.id = i.source_meeting_id
  LEFT JOIN teams tm ON tm.id = m.team_id
  LEFT JOIN meeting_series ms ON ms.id = m.series_id
`;

function brief(r: BoardItemRow, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    dueDate: r.due_date,
    ownerName: r.owner_name ?? '',
    organizerName: r.organizer_name ?? '',
    teamName: r.team_name ?? '',
    meetingTitle: r.meeting_title ?? '',
    ...extra,
  };
}

/**
 * 督办“一张图”：面向所有登录用户开放（不要求管理员）。
 * 返回组织级聚合视图，用于同屏总览会议督办全局进展。
 */
export function buildBoardOverview(core: Core): Record<string, unknown> {
  const org = core.settings.getOrg();
  const today = dateInTz(core.now(), org.timezone);
  const soonEnd = addDays(today, 7);

  const rows = core.db.all<BoardItemRow>(`${ITEM_SELECT} WHERE i.status <> 'revoked' ORDER BY i.due_date ASC`);

  const isOverdue = (r: BoardItemRow) => r.status === 'in_progress' && diffDays(r.due_date, today) < 0;
  const isDone = (r: BoardItemRow) => r.status === 'done';

  let inProgress = 0;
  let pendingAcceptance = 0;
  let pendingReview = 0;
  let done = 0;
  let overdue = 0;
  let blocked = 0;
  let onTimeDone = 0;

  for (const r of rows) {
    if (r.blocked && r.status !== 'done') blocked++;
    if (isDone(r)) {
      done++;
      if (r.closed_at && r.closed_at.slice(0, 10) <= r.due_date) onTimeDone++;
      continue;
    }
    if (isOverdue(r)) {
      overdue++;
      continue;
    }
    if (r.status === 'in_progress') inProgress++;
    else if (r.status === 'pending_acceptance') pendingAcceptance++;
    else if (r.status === 'pending_review') pendingReview++;
  }

  const activeTotal = rows.length - done;
  const meetingsTotal = core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM meetings')?.c ?? 0;

  // 按部门（来源会议归属团队）分布
  const teamMap = new Map<string, { name: string; total: number; done: number; active: number; overdue: number; pendingReview: number }>();
  for (const r of rows) {
    const name = r.team_name || '未指定部门';
    const entry = teamMap.get(name) ?? { name, total: 0, done: 0, active: 0, overdue: 0, pendingReview: 0 };
    entry.total++;
    if (isDone(r)) entry.done++;
    else {
      entry.active++;
      if (isOverdue(r)) entry.overdue++;
      if (r.status === 'pending_review' || r.status === 'pending_acceptance') entry.pendingReview++;
    }
    teamMap.set(name, entry);
  }
  const byTeam = [...teamMap.values()]
    .map((t) => ({ ...t, closeRate: t.total ? Math.round((t.done / t.total) * 100) : 0 }))
    .sort((a, b) => b.total - a.total || b.overdue - a.overdue);

  // 按会议系列分布
  const seriesMap = new Map<string, { name: string; total: number; done: number; overdue: number }>();
  for (const r of rows) {
    const name = r.series_name || '未关联系列';
    const entry = seriesMap.get(name) ?? { name, total: 0, done: 0, overdue: 0 };
    entry.total++;
    if (isDone(r)) entry.done++;
    else if (isOverdue(r)) entry.overdue++;
    seriesMap.set(name, entry);
  }
  const bySeries = [...seriesMap.values()].sort((a, b) => b.total - a.total).slice(0, 10);

  // 近 6 个月新增与办结趋势
  const monthKeys: string[] = [];
  const [yy, mm] = today.split('-').map(Number);
  for (let k = 5; k >= 0; k--) {
    const d = new Date(Date.UTC(yy, (mm ?? 1) - 1 - k, 1));
    monthKeys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const trend = monthKeys.map((m) => {
    const created = rows.filter((r) => r.created_at.slice(0, 7) === m).length;
    const closed = rows.filter((r) => isDone(r) && (r.closed_at ?? '').slice(0, 7) === m).length;
    return { month: m, created, closed };
  });

  const overdueList = rows
    .filter((r) => isOverdue(r))
    .sort((a, b) => a.due_date.localeCompare(b.due_date))
    .slice(0, 20)
    .map((r) => brief(r, { overdueDays: -diffDays(r.due_date, today) }));

  const dueSoonList = rows
    .filter((r) => r.status !== 'done' && r.due_date >= today && r.due_date <= soonEnd)
    .slice(0, 20)
    .map((r) => brief(r, { daysLeft: diffDays(r.due_date, today) }));

  const recentDoneList = rows
    .filter((r) => isDone(r) && r.closed_at)
    .sort((a, b) => (b.closed_at ?? '').localeCompare(a.closed_at ?? ''))
    .slice(0, 10)
    .map((r) => ({ ...brief(r), closedAt: r.closed_at }));

  const recentMeetings = core.db.all<{
    id: string;
    title: string;
    started_at: string;
    organizer_name: string | null;
    series_name: string | null;
    team_name: string | null;
  }>(
    `SELECT m.id, m.title, m.started_at, u.display_name AS organizer_name, ms.name AS series_name, tm.name AS team_name
     FROM meetings m
     LEFT JOIN users u ON u.id = m.organizer_id
     LEFT JOIN meeting_series ms ON ms.id = m.series_id
     LEFT JOIN teams tm ON tm.id = m.team_id
     ORDER BY m.started_at DESC LIMIT 8`,
  ).map((m) => ({
    id: m.id,
    title: m.title,
    startedAt: m.started_at,
    organizerName: m.organizer_name ?? '',
    seriesName: m.series_name ?? '',
    teamName: m.team_name ?? '',
  }));

  return {
    generatedAt: nowIso(core.now()),
    today,
    orgName: org.name,
    totals: {
      meetings: meetingsTotal,
      items: rows.length,
      active: activeTotal,
      done,
      overdue,
      blocked,
      pendingReview: pendingReview + pendingAcceptance,
      inProgress,
      onTimeRate: done > 0 ? Math.round((onTimeDone / done) * 100) : 0,
      closeRate: rows.length > 0 ? Math.round((done / rows.length) * 100) : 0,
    },
    segments: [
      { key: 'done', label: '已办结', count: done, color: 'ok' },
      { key: 'in_progress', label: '执行中', count: inProgress, color: 'primary' },
      { key: 'pending_acceptance', label: '待验收', count: pendingAcceptance, color: 'warn' },
      { key: 'pending_review', label: '待复核', count: pendingReview, color: 'purple' },
      { key: 'overdue', label: '已逾期', count: overdue, color: 'danger' },
    ],
    byTeam,
    bySeries,
    trend,
    overdueList,
    dueSoonList,
    recentDoneList,
    recentMeetings,
  };
}
