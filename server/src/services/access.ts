import type { Core } from '../core.ts';
import type { SessionUser } from './directory.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import type { ItemRow, MeetingRow } from './rows.ts';

export function getMeetingRow(core: Core, meetingId: string): MeetingRow {
  const m = core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', meetingId);
  if (!m) throw notFound('会议不存在');
  return m;
}

export function isMeetingParticipant(core: Core, meetingId: string, userId: string): boolean {
  return Boolean(core.db.get('SELECT 1 AS x FROM meeting_participants WHERE meeting_id = ? AND user_id = ?', meetingId, userId));
}

export function canAccessMeeting(core: Core, meetingId: string, userId: string): boolean {
  const m = core.db.get<MeetingRow>('SELECT * FROM meetings WHERE id = ?', meetingId);
  if (!m) return false;
  if (m.organizer_id === userId) return true;
  return isMeetingParticipant(core, meetingId, userId);
}

export function requireMeetingAccess(core: Core, user: SessionUser, meetingId: string, opts: { organizerOnly?: boolean } = {}): MeetingRow {
  const m = getMeetingRow(core, meetingId);
  if (opts.organizerOnly) {
    if (m.organizer_id !== user.id) throw forbidden('仅会议组织者可执行该操作');
    return m;
  }
  if (m.organizer_id !== user.id && !isMeetingParticipant(core, meetingId, user.id)) {
    throw forbidden('没有权限访问该会议');
  }
  return m;
}

export function getItemRow(core: Core, itemId: string): ItemRow {
  const item = core.db.get<ItemRow>('SELECT * FROM items WHERE id = ?', itemId);
  if (!item) throw notFound('事项不存在');
  return item;
}

export function effectiveReviewerId(item: ItemRow): string {
  return item.reviewer_id || item.organizer_id;
}

export function canViewItemFull(core: Core, userId: string, item: ItemRow): boolean {
  return userId === item.owner_id || userId === item.organizer_id || userId === effectiveReviewerId(item);
}

export function requireItemFull(core: Core, user: SessionUser, itemId: string): ItemRow {
  const item = getItemRow(core, itemId);
  if (!canViewItemFull(core, user.id, item)) throw forbidden('没有权限访问该事项');
  return item;
}

/** Public summary visibility: users with access to the source meeting or a meeting referencing the item. */
export function canViewItemPublic(core: Core, userId: string, item: ItemRow): boolean {
  if (canViewItemFull(core, userId, item)) return true;
  if (item.source_meeting_id && canAccessMeeting(core, item.source_meeting_id, userId)) return true;
  const ref = core.db.get<{ id: string }>(
    `SELECT r.id FROM meeting_item_refs r
     JOIN meetings m ON m.id = r.meeting_id
     LEFT JOIN meeting_participants p ON p.meeting_id = m.id AND p.user_id = ?
     WHERE r.item_id = ? AND (m.organizer_id = ? OR p.user_id IS NOT NULL) LIMIT 1`,
    userId,
    item.id,
    userId,
  );
  return Boolean(ref);
}

export function itemAccessLevel(core: Core, userId: string, item: ItemRow): 'full' | 'public' | 'none' {
  if (canViewItemFull(core, userId, item)) return 'full';
  if (canViewItemPublic(core, userId, item)) return 'public';
  return 'none';
}

export function publicItemView(item: ItemRow): Record<string, unknown> {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    publicSummary: item.public_summary,
    progressConfirmedAt: item.progress_confirmed_at,
    publicSummaryUpdatedAt: item.public_summary_updated_at,
  };
}
