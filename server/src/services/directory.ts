import type { Core } from '../core.ts';
import { badRequest, conflict, forbidden, notFound, unauthorized } from '../lib/errors.ts';
import { hashPassword, verifyPassword } from '../lib/crypto.ts';
import { newId, newToken, sha256Hex } from '../lib/ids.ts';
import { nowIso } from '../lib/time.ts';

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  email: string;
  password_hash: string;
  is_admin: number;
  active: number;
  created_at: string;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  email?: string;
  isAdmin: boolean;
  active: boolean;
  teamIds: string[];
  createdAt: string;
}

export interface TeamRow {
  id: string;
  name: string;
  description: string;
  created_at: string;
}

export interface SeriesRow {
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
  created_by: string;
  created_at: string;
}

export interface SessionUser {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export class DirectoryService {
  core: Core;

  constructor(core: Core) {
    this.core = core;
  }

  isInitialized(): boolean {
    const row = this.core.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM users');
    return (row?.c ?? 0) > 0;
  }

  getUserRow(id: string): UserRow | undefined {
    return this.core.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
  }

  requireUserRow(id: string): UserRow {
    const u = this.getUserRow(id);
    if (!u) throw notFound('成员不存在');
    return u;
  }

  teamIdsForUser(userId: string): string[] {
    return this.core.db.all<{ team_id: string }>('SELECT team_id FROM team_members WHERE user_id = ?', userId).map((r) => r.team_id);
  }

  toPublicUser(u: UserRow, includeEmail: boolean): PublicUser {
    return {
      id: u.id,
      username: u.username,
      displayName: u.display_name,
      ...(includeEmail ? { email: u.email } : {}),
      isAdmin: Boolean(u.is_admin),
      active: Boolean(u.active),
      teamIds: this.teamIdsForUser(u.id),
      createdAt: u.created_at,
    };
  }

  listUsers(opts: { includeEmail?: boolean; includeInactive?: boolean } = {}): PublicUser[] {
    const rows = this.core.db.all<UserRow>(
      `SELECT * FROM users ${opts.includeInactive === false ? 'WHERE active = 1' : ''} ORDER BY created_at ASC, username ASC`,
    );
    return rows.map((u) => this.toPublicUser(u, Boolean(opts.includeEmail)));
  }

  listActiveMembersBasic(): { id: string; displayName: string; username: string }[] {
    return this.core.db
      .all<UserRow>('SELECT * FROM users WHERE active = 1 ORDER BY display_name ASC, username ASC')
      .map((u) => ({ id: u.id, displayName: u.display_name, username: u.username }));
  }

  setup(input: { orgName?: string; timezone?: string; username: string; password: string; displayName?: string }): UserRow {
    if (this.isInitialized()) throw conflict('系统已初始化，不能重复设置', 'already_initialized');
    const username = String(input.username ?? '').trim();
    const password = String(input.password ?? '');
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) throw badRequest('管理员账号需为 2-32 位字母、数字、点、下划线或短横线');
    if (password.length < 8) throw badRequest('密码至少 8 位');
    const displayName = (input.displayName ?? '').trim() || username;
    const id = newId('u');
    this.core.db.tx(() => {
      this.core.db.run(
        'INSERT INTO users(id, username, display_name, email, password_hash, is_admin, active, created_at) VALUES(?, ?, ?, ?, ?, 1, 1, ?)',
        id,
        username,
        displayName,
        '',
        hashPassword(password),
        nowIso(),
      );
      if (input.orgName || input.timezone) {
        this.core.settings.updateOrg({ name: input.orgName ?? '我的组织', timezone: input.timezone ?? 'Asia/Shanghai' }, id);
      }
    });
    return this.requireUserRow(id);
  }

  authenticate(username: string, password: string): UserRow | null {
    const u = this.core.db.get<UserRow>('SELECT * FROM users WHERE username = ?', String(username ?? '').trim());
    if (!u || !u.active) return null;
    if (!verifyPassword(String(password ?? ''), u.password_hash)) return null;
    return u;
  }

  createSession(userId: string): { token: string; expiresAt: string } {
    const token = newToken();
    const now = new Date(this.core.now());
    const expires = new Date(now.getTime() + this.core.config.sessionTtlDays * 86400000);
    this.core.db.run(
      'INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)',
      sha256Hex(token),
      userId,
      now.toISOString(),
      expires.toISOString(),
    );
    return { token, expiresAt: expires.toISOString() };
  }

  getSessionUser(token: string): SessionUser | null {
    if (!token) return null;
    const row = this.core.db.get<{ user_id: string; expires_at: string }>('SELECT * FROM sessions WHERE token_hash = ?', sha256Hex(token));
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= this.core.now().getTime()) {
      this.core.db.run('DELETE FROM sessions WHERE token_hash = ?', sha256Hex(token));
      return null;
    }
    const u = this.getUserRow(row.user_id);
    if (!u || !u.active) return null;
    return { id: u.id, username: u.username, displayName: u.display_name, isAdmin: Boolean(u.is_admin) };
  }

  deleteSession(token: string): void {
    if (token) this.core.db.run('DELETE FROM sessions WHERE token_hash = ?', sha256Hex(token));
  }

  createUser(input: {
    username: string;
    password: string;
    displayName?: string;
    email?: string;
    isAdmin?: boolean;
    active?: boolean;
    teamIds?: string[];
    actorId?: string | null;
  }): PublicUser {
    const username = String(input.username ?? '').trim();
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) throw badRequest('账号需为 2-32 位字母、数字、点、下划线或短横线');
    const password = String(input.password ?? '');
    if (password.length < 8) throw badRequest('密码至少 8 位');
    const displayName = String(input.displayName ?? '').trim();
    if (!displayName) throw badRequest('请填写成员姓名');
    if (displayName.length > 40) throw badRequest('姓名过长');
    const email = String(input.email ?? '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('邮箱格式无效');
    const existing = this.core.db.get('SELECT id FROM users WHERE username = ?', username);
    if (existing) throw conflict('账号已存在', 'username_exists');
    const id = newId('u');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run(
        'INSERT INTO users(id, username, display_name, email, password_hash, is_admin, active, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
        id,
        username,
        displayName,
        email,
        hashPassword(password),
        input.isAdmin ? 1 : 0,
        input.active === false ? 0 : 1,
        now,
      );
      this.setUserTeams(id, input.teamIds ?? []);
    });
    this.core.audit(input.actorId ?? null, 'user.create', 'user', id, { username });
    return this.toPublicUser(this.requireUserRow(id), true);
  }

  updateUser(
    id: string,
    patch: { displayName?: string; email?: string; isAdmin?: boolean; active?: boolean; password?: string; teamIds?: string[] },
    actorId?: string | null,
  ): PublicUser {
    const u = this.requireUserRow(id);
    const adminCount = this.core.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM users WHERE is_admin = 1 AND active = 1")?.c ?? 0;
    if (patch.isAdmin === false && u.is_admin && u.active && adminCount <= 1) throw badRequest('至少保留一名启用的管理员');
    if (patch.active === false && u.is_admin && u.active && adminCount <= 1) throw badRequest('至少保留一名启用的管理员');
    let displayName = u.display_name;
    if (patch.displayName !== undefined) {
      displayName = patch.displayName.trim();
      if (!displayName) throw badRequest('请填写成员姓名');
      if (displayName.length > 40) throw badRequest('姓名过长');
    }
    let email = u.email;
    if (patch.email !== undefined) {
      email = patch.email.trim();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw badRequest('邮箱格式无效');
    }
    let passwordHash = u.password_hash;
    if (patch.password !== undefined && patch.password !== '') {
      if (patch.password.length < 8) throw badRequest('密码至少 8 位');
      passwordHash = hashPassword(patch.password);
    }
    const isAdmin = patch.isAdmin !== undefined ? (patch.isAdmin ? 1 : 0) : u.is_admin;
    const active = patch.active !== undefined ? (patch.active ? 1 : 0) : u.active;
    this.core.db.tx(() => {
      this.core.db.run(
        'UPDATE users SET display_name = ?, email = ?, password_hash = ?, is_admin = ?, active = ? WHERE id = ?',
        displayName,
        email,
        passwordHash,
        isAdmin,
        active,
        id,
      );
      if (patch.teamIds !== undefined) this.setUserTeams(id, patch.teamIds);
      if (!active) this.core.db.run('DELETE FROM sessions WHERE user_id = ?', id);
    });
    this.core.audit(actorId ?? null, 'user.update', 'user', id, { fields: Object.keys(patch) });
    return this.toPublicUser(this.requireUserRow(id), true);
  }

  setUserTeams(userId: string, teamIds: string[]): void {
    this.requireUserRow(userId);
    const unique = [...new Set(teamIds)];
    this.core.db.run('DELETE FROM team_members WHERE user_id = ?', userId);
    for (const tid of unique) {
      const team = this.core.db.get('SELECT id FROM teams WHERE id = ?', tid);
      if (!team) throw badRequest(`团队不存在: ${tid}`);
      this.core.db.run('INSERT OR IGNORE INTO team_members(team_id, user_id) VALUES(?, ?)', tid, userId);
    }
  }

  listTeams(): (TeamRow & { memberIds: string[] })[] {
    const teams = this.core.db.all<TeamRow>('SELECT * FROM teams ORDER BY created_at ASC, name ASC');
    return teams.map((t) => ({
      ...t,
      memberIds: this.core.db.all<{ user_id: string }>('SELECT user_id FROM team_members WHERE team_id = ?', t.id).map((r) => r.user_id),
    }));
  }

  createTeam(input: { name: string; description?: string; memberIds?: string[] }, actorId?: string | null): TeamRow {
    const name = String(input.name ?? '').trim();
    if (!name) throw badRequest('请填写团队名称');
    if (name.length > 60) throw badRequest('团队名称过长');
    if (this.core.db.get('SELECT id FROM teams WHERE name = ?', name)) throw conflict('团队名称已存在');
    const id = newId('t');
    const now = nowIso(this.core.now());
    this.core.db.tx(() => {
      this.core.db.run('INSERT INTO teams(id, name, description, created_at) VALUES(?, ?, ?, ?)', id, name, String(input.description ?? '').trim(), now);
      for (const uid of input.memberIds ?? []) {
        this.requireUserRow(uid);
        this.core.db.run('INSERT OR IGNORE INTO team_members(team_id, user_id) VALUES(?, ?)', id, uid);
      }
    });
    this.core.audit(actorId ?? null, 'team.create', 'team', id, { name });
    return this.core.db.get<TeamRow>('SELECT * FROM teams WHERE id = ?', id)!;
  }

  updateTeam(id: string, patch: { name?: string; description?: string; memberIds?: string[] }, actorId?: string | null): TeamRow {
    const team = this.core.db.get<TeamRow>('SELECT * FROM teams WHERE id = ?', id);
    if (!team) throw notFound('团队不存在');
    let name = team.name;
    if (patch.name !== undefined) {
      name = patch.name.trim();
      if (!name) throw badRequest('请填写团队名称');
      const dup = this.core.db.get<{ id: string }>('SELECT id FROM teams WHERE name = ? AND id <> ?', name, id);
      if (dup) throw conflict('团队名称已存在');
    }
    const description = patch.description !== undefined ? patch.description.trim() : team.description;
    this.core.db.tx(() => {
      this.core.db.run('UPDATE teams SET name = ?, description = ? WHERE id = ?', name, description, id);
      if (patch.memberIds !== undefined) {
        this.core.db.run('DELETE FROM team_members WHERE team_id = ?', id);
        for (const uid of [...new Set(patch.memberIds)]) {
          this.requireUserRow(uid);
          this.core.db.run('INSERT OR IGNORE INTO team_members(team_id, user_id) VALUES(?, ?)', id, uid);
        }
      }
    });
    this.core.audit(actorId ?? null, 'team.update', 'team', id, { fields: Object.keys(patch) });
    return this.core.db.get<TeamRow>('SELECT * FROM teams WHERE id = ?', id)!;
  }

  deleteTeam(id: string, actorId?: string | null): void {
    const team = this.core.db.get<TeamRow>('SELECT * FROM teams WHERE id = ?', id);
    if (!team) throw notFound('团队不存在');
    this.core.db.tx(() => {
      this.core.db.run('UPDATE meetings SET team_id = NULL WHERE team_id = ?', id);
      this.core.db.run('DELETE FROM teams WHERE id = ?', id);
    });
    this.core.audit(actorId ?? null, 'team.delete', 'team', id, { name: team.name });
  }

  listSeriesAccessible(userId: string, isAdmin: boolean): SeriesRow[] {
    if (isAdmin) return this.core.db.all<SeriesRow>('SELECT * FROM meeting_series ORDER BY created_at DESC');
    return this.core.db.all<SeriesRow>(
      `SELECT DISTINCT s.* FROM meeting_series s
       WHERE s.created_by = ? OR s.is_preset = 1
          OR s.id IN (
            SELECT m.series_id FROM meetings m
            LEFT JOIN meeting_participants p ON p.meeting_id = m.id AND p.user_id = ?
            WHERE m.series_id IS NOT NULL AND (m.organizer_id = ? OR p.user_id IS NOT NULL)
          )
       ORDER BY s.created_at DESC`,
      userId,
      userId,
      userId,
    );
  }

  createSeries(input: { name: string; description?: string }, userId: string): SeriesRow {
    const name = String(input.name ?? '').trim();
    if (!name) throw badRequest('请填写会议系列名称');
    if (name.length > 80) throw badRequest('会议系列名称过长');
    const id = newId('s');
    const now = nowIso(this.core.now());
    this.core.db.run(
      'INSERT INTO meeting_series(id, name, description, created_by, is_preset, created_at) VALUES(?, ?, ?, ?, ?, ?)',
      id,
      name,
      String(input.description ?? '').trim().slice(0, 500),
      userId,
      this.core.db.get<{ is_admin: number }>('SELECT is_admin FROM users WHERE id = ?', userId)?.is_admin ? 1 : 0,
      now,
    );
    return this.core.db.get<SeriesRow>('SELECT * FROM meeting_series WHERE id = ?', id)!;
  }

  getSeriesRow(id: string): SeriesRow | undefined {
    return this.core.db.get<SeriesRow>('SELECT * FROM meeting_series WHERE id = ?', id);
  }

  canViewSeries(user: SessionUser, row: SeriesRow): boolean {
    if (user.isAdmin || row.is_preset === 1 || row.created_by === user.id) return true;
    if (this.core.db.get('SELECT id FROM meetings WHERE series_id = ? AND organizer_id = ? LIMIT 1', row.id, user.id)) return true;
    return Boolean(
      this.core.db.get(
        `SELECT p.user_id FROM meeting_participants p
         JOIN meetings m ON m.id = p.meeting_id
         WHERE m.series_id = ? AND p.user_id = ? LIMIT 1`,
        row.id,
        user.id,
      ),
    );
  }

  canManageSeries(user: SessionUser, _row: SeriesRow): boolean {
    // 只有管理员可定义、修改会议系列
    return user.isAdmin;
  }

  requireSeriesAccess(user: SessionUser, id: string, opts: { manage?: boolean } = {}): SeriesRow {
    const row = this.getSeriesRow(id);
    if (!row) throw notFound('会议系列不存在');
    if (opts.manage ? !this.canManageSeries(user, row) : !this.canViewSeries(user, row)) {
      throw forbidden(opts.manage ? '仅系列创建者或管理员可修改该会议系列及其模板' : '没有权限查看该会议系列');
    }
    return row;
  }

  updateSeries(user: SessionUser, id: string, patch: Record<string, unknown>): SeriesRow {
    const row = this.requireSeriesAccess(user, id, { manage: true });
    const name = patch.name !== undefined ? String(patch.name).trim() : row.name;
    if (!name) throw badRequest('请填写会议系列名称');
    if (name.length > 80) throw badRequest('会议系列名称过长');
    const str = (key: string, cur: string, max: number): string => {
      if (patch[key] === undefined) return cur;
      const v = String(patch[key] ?? '').trim();
      if (v.length > max) throw badRequest(`字段 ${key} 内容过长（最多 ${max} 字）`);
      return v;
    };
    const defaultTemplateId = patch.defaultTemplateId !== undefined ? String(patch.defaultTemplateId ?? '').trim() : row.default_template_id;
    if (defaultTemplateId) {
      const tpl = this.core.db.get<{ id: string; series_id: string | null; enabled: number }>(
        'SELECT id, series_id, enabled FROM minutes_templates WHERE id = ?',
        defaultTemplateId,
      );
      if (!tpl) throw badRequest('所选默认模板不存在');
      if (!tpl.enabled) throw badRequest('所选默认模板已停用');
      if (tpl.series_id !== null && tpl.series_id !== id) throw badRequest('默认模板必须属于本系列或为通用模板');
    }
    this.core.db.run(
      `UPDATE meeting_series SET name = ?, description = ?, redhead_title = ?, issue_dept = ?, doc_no_prefix = ?,
       default_attendees_note = ?, leader_titles = ?, series_prompt = ?, default_template_id = ? WHERE id = ?`,
      name,
      str('description', row.description, 500),
      str('redheadTitle', row.redhead_title, 80),
      str('issueDept', row.issue_dept, 80),
      str('docNoPrefix', row.doc_no_prefix, 20),
      str('defaultAttendeesNote', row.default_attendees_note, 120),
      str('leaderTitles', row.leader_titles, 4000),
      str('seriesPrompt', row.series_prompt, 8000),
      defaultTemplateId,
      id,
    );
    if (defaultTemplateId) {
      this.core.db.run('UPDATE minutes_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE series_id = ?', defaultTemplateId, id);
    }
    this.core.audit(user.id, 'series.update', 'meeting_series', id, { fields: Object.keys(patch) });
    return this.getSeriesRow(id)!;
  }

  deleteSeries(user: SessionUser, id: string): void {
    const row = this.requireSeriesAccess(user, id, { manage: true });
    if (!user.isAdmin) throw forbidden('仅管理员可删除会议系列');
    this.core.db.tx(() => {
      this.core.db.run('UPDATE meetings SET series_id = NULL WHERE series_id = ?', id);
      this.core.db.run('UPDATE minutes_templates SET series_id = NULL WHERE series_id = ?', id);
      this.core.db.run('DELETE FROM meeting_series WHERE id = ?', id);
    });
    this.core.audit(user.id, 'series.delete', 'meeting_series', id, { name: row.name });
  }
}
