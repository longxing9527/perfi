import type { Core } from '../core.ts';
import { badRequest, forbidden, notFound } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { DEFAULT_LAYOUT, GENERAL_SPEC, sanitizeLayout, sanitizeSpec } from '../lib/minutes-doc.ts';
import type { MinutesLayoutSpec, MinutesTemplateSpec } from '../lib/minutes-doc.ts';
import { analyzeMasterDocx, readTemplateSource } from '../lib/minutes-docx.ts';
import { nowIso } from '../lib/time.ts';
import { createActiveTextProvider } from '../providers/text/index.ts';
import type { SessionUser } from './directory.ts';
import { GENERAL_TEMPLATE_ID } from './minutes-presets.ts';
import { getCompleteJsonFn } from './minutes-engine.ts';
import type { CompleteJsonFn } from './minutes-engine.ts';
import { extractTemplateDraft } from './minutes-template-extract.ts';
import type { ExtractedTemplateDraft } from './minutes-template-extract.ts';
import type { MeetingRow, MinutesTemplateRow } from './rows.ts';
import type { SeriesRow } from './directory.ts';

export interface MasterMeta {
  redheadTitle?: string;
  issueDept?: string;
  docNoPrefix?: string;
  structureSummary?: string;
  defaultAttendeesNote?: string;
  sourceFilename?: string;
}

export function readMasterMeta(row: MinutesTemplateRow | undefined | null): MasterMeta {
  if (!row?.master_meta_json) return {};
  try {
    const v = JSON.parse(row.master_meta_json);
    return v && typeof v === 'object' ? (v as MasterMeta) : {};
  } catch {
    return {};
  }
}

export function templateSpec(row: MinutesTemplateRow | undefined | null): MinutesTemplateSpec {
  if (!row) return sanitizeSpec(GENERAL_SPEC);
  try {
    return sanitizeSpec(JSON.parse(row.spec_json || '{}'));
  } catch {
    return sanitizeSpec(GENERAL_SPEC);
  }
}

export function templateLayout(row: MinutesTemplateRow | undefined | null): MinutesLayoutSpec {
  if (!row) return { ...DEFAULT_LAYOUT };
  try {
    return sanitizeLayout(JSON.parse(row.layout_json || '{}'));
  } catch {
    return { ...DEFAULT_LAYOUT };
  }
}

export interface TemplateView {
  id: string;
  seriesId: string | null;
  seriesName?: string;
  canManage?: boolean;
  name: string;
  description: string;
  isDefault: boolean;
  isBuiltin: boolean;
  isGeneral: boolean;
  enabled: boolean;
  spec: MinutesTemplateSpec;
  layout: MinutesLayoutSpec;
  promptText: string;
  masterFilename: string;
  hasMaster: boolean;
  masterMeta: MasterMeta;
  structureSummary: string;
  createdAt: string;
  updatedAt: string;
}

export function templateToView(row: MinutesTemplateRow): TemplateView {
  const meta = readMasterMeta(row);
  return {
    id: row.id,
    seriesId: row.series_id,
    name: row.name,
    description: row.description,
    isDefault: Boolean(row.is_default),
    isBuiltin: Boolean(row.is_builtin),
    isGeneral: Boolean(row.is_general),
    enabled: Boolean(row.enabled),
    spec: templateSpec(row),
    layout: templateLayout(row),
    promptText: row.prompt_text,
    masterFilename: row.master_filename,
    hasMaster: Boolean(row.master_docx && row.master_docx.length > 0),
    masterMeta: meta,
    structureSummary: meta.structureSummary || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function canViewTemplate(core: Core, user: SessionUser, row: MinutesTemplateRow): boolean {
  if (user.isAdmin || row.created_by === user.id || row.is_general || row.series_id === null) return true;
  const s = core.directory.getSeriesRow(row.series_id);
  return s ? core.directory.canViewSeries(user, s) : true;
}

export function canManageTemplate(_core: Core, user: SessionUser, _row: MinutesTemplateRow): boolean {
  // 轻量版：模板定义权限仅归管理员
  return user.isAdmin;
}

export function requireTemplateAccess(core: Core, user: SessionUser, id: string, opts: { manage?: boolean } = {}): MinutesTemplateRow {
  const row = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', id);
  if (!row) throw notFound('纪要模板不存在');
  const okFlag = opts.manage ? canManageTemplate(core, user, row) : canViewTemplate(core, user, row);
  if (!okFlag) throw forbidden(opts.manage ? '仅管理员可修改该纪要模板' : '没有权限使用该模板');
  return row;
}

export function listTemplatesForUser(core: Core, user: SessionUser, seriesId?: string | null): MinutesTemplateRow[] {
  const all = core.db.all<MinutesTemplateRow>('SELECT * FROM minutes_templates ORDER BY is_general DESC, is_default DESC, created_at ASC');
  return all.filter((r) => {
    if (seriesId === '') {
      // unbound + general pool
      if (r.series_id !== null) return false;
    } else if (seriesId !== undefined) {
      if (r.series_id !== seriesId && !r.is_general) return false;
    }
    if (!canViewTemplate(core, user, r)) return false;
    if (!r.enabled && !canManageTemplate(core, user, r)) return false;
    return true;
  });
}

function syncSeriesDefaultFlag(core: Core, seriesId: string | null, defaultId: string): void {
  if (!seriesId) return;
  core.db.run('UPDATE minutes_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE series_id = ?', defaultId, seriesId);
  if (defaultId) {
    core.db.run('UPDATE meeting_series SET default_template_id = ? WHERE id = ?', defaultId, seriesId);
  }
}

export interface TemplateUpsertInput {
  seriesId?: string | null;
  name?: string;
  description?: string;
  spec?: unknown;
  layout?: unknown;
  promptText?: string;
  isDefault?: boolean;
  isGeneral?: boolean;
  enabled?: boolean;
  masterFilename?: string;
  masterBase64?: string;
  removeMaster?: boolean;
  structureSummary?: string;
  redheadTitle?: string;
  issueDept?: string;
  docNoPrefix?: string;
}

function masterFromInput(input: TemplateUpsertInput): { masterDocx: Buffer | null; masterFilename: string } {
  if (input.removeMaster) return { masterDocx: null, masterFilename: '' };
  if (input.masterBase64 && input.masterBase64.trim()) {
    const clean = input.masterBase64.replace(/^data:.*?;base64,/, '').replace(/\s+/g, '');
    const buf = Buffer.from(clean, 'base64');
    if (!buf.length || buf.length > 10 * 1024 * 1024) throw badRequest('母版文件为空或超过 10MB');
    const fname = input.masterFilename || 'template-master.docx';
    const lower = fname.toLowerCase();
    if (lower.endsWith('.docx')) {
      try {
        analyzeMasterDocx(buf);
        return { masterDocx: buf, masterFilename: fname };
      } catch {
        throw badRequest('上传的 .docx 母版文件结构无效，请使用有效的 Word 文档');
      }
    }
    // .doc / .wps / .txt uploaded via base64: convert via readTemplateSource
    return { masterDocx: buf, masterFilename: fname };
  }
  return { masterDocx: null, masterFilename: '' };
}

async function buildMasterBuffer(input: TemplateUpsertInput): Promise<{ masterDocx: Buffer | null; masterFilename: string; layout: MinutesLayoutSpec | null }> {
  const raw = masterFromInput(input);
  if (!raw.masterDocx) return { ...raw, layout: null };
  const fname = raw.masterFilename || 'template-master.docx';
  const ext = fname.toLowerCase().split('.').pop();
  if (ext === 'docx') {
    const a = analyzeMasterDocx(raw.masterDocx);
    return { masterDocx: raw.masterDocx, masterFilename: fname, layout: a.layout };
  }
  // Convert non-docx via LibreOffice using full reader
  const src = await readTemplateSource(fname, raw.masterDocx);
  return { masterDocx: src.masterDocx, masterFilename: src.masterDocx ? fname.replace(/\.(doc|wps)$/i, '.docx') : fname, layout: src.layout };
}

export async function createTemplateRecord(core: Core, user: SessionUser, input: TemplateUpsertInput): Promise<MinutesTemplateRow> {
  const name = String(input.name ?? '').trim();
  if (!name) throw badRequest('请填写模板名称');
  if (name.length > 60) throw badRequest('模板名称过长（最多 60 字）');
  const seriesId = input.seriesId ? String(input.seriesId) : null;
  if (seriesId) core.directory.requireSeriesAccess(user, seriesId, { manage: true });
  else if (!user.isAdmin && input.isGeneral) throw forbidden('仅管理员可创建全局通用模板');

  const { masterDocx, masterFilename, layout } = await buildMasterBuffer(input);
  const spec = sanitizeSpec(input.spec ?? GENERAL_SPEC);
  const lay = input.layout !== undefined ? sanitizeLayout(input.layout) : (layout ?? { ...DEFAULT_LAYOUT });
  const id = newId('mt');
  const now = nowIso(core.now());
  const isDefault = input.isDefault === true || Boolean(seriesId && !core.db.get('SELECT id FROM minutes_templates WHERE series_id = ? LIMIT 1', seriesId));

  const meta: MasterMeta = {
    structureSummary: input.structureSummary ? String(input.structureSummary).slice(0, 3000) : '',
    redheadTitle: String(input.redheadTitle ?? '').slice(0, 80),
    issueDept: String(input.issueDept ?? '').slice(0, 80),
    docNoPrefix: String(input.docNoPrefix ?? '').slice(0, 20),
  };

  core.db.tx(() => {
    core.db.run(
      `INSERT INTO minutes_templates(id, series_id, name, description, is_default, is_builtin, is_general, enabled, group_by,
        spec_json, layout_json, prompt_text, master_filename, master_docx, master_meta_json, created_by, created_at, updated_at)
       VALUES(?, ?, ?, ?, ?, 0, ?, ?, 'topic', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      seriesId,
      name,
      String(input.description ?? '').trim().slice(0, 200),
      isDefault ? 1 : 0,
      !seriesId && user.isAdmin && input.isGeneral ? 1 : 0,
      input.enabled === false ? 0 : 1,
      JSON.stringify(spec),
      JSON.stringify(lay),
      String(input.promptText ?? '').slice(0, 12000),
      masterFilename,
      masterDocx ? new Uint8Array(masterDocx) : null,
      JSON.stringify(meta),
      user.id,
      now,
      now,
    );
    if (seriesId && isDefault) syncSeriesDefaultFlag(core, seriesId, id);
  });
  core.audit(user.id, 'minutes_template.create', 'minutes_template', id, { name, seriesId });
  return core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', id)!;
}

export async function updateTemplateRecord(core: Core, user: SessionUser, id: string, input: TemplateUpsertInput): Promise<MinutesTemplateRow> {
  const row = requireTemplateAccess(core, user, id, { manage: true });
  const seriesId = input.seriesId !== undefined ? (input.seriesId ? String(input.seriesId) : null) : row.series_id;
  if (id === GENERAL_TEMPLATE_ID && seriesId !== null) throw badRequest('内置通用兜底模板不可绑定到单个系列');
  if (seriesId && seriesId !== row.series_id) core.directory.requireSeriesAccess(user, seriesId, { manage: true });

  let masterDocx: Uint8Array | null = row.master_docx;
  let masterFilename = row.master_filename;
  let detectedLayout: MinutesLayoutSpec | null = null;
  if (input.masterBase64 || input.removeMaster !== undefined) {
    const built = await buildMasterBuffer(input);
    masterDocx = built.masterDocx ? new Uint8Array(built.masterDocx) : null;
    masterFilename = built.masterFilename;
    detectedLayout = built.layout;
  }

  const name = input.name !== undefined ? String(input.name).trim() : row.name;
  if (!name) throw badRequest('模板名称不能为空');
  if (name.length > 60) throw badRequest('模板名称过长（最多 60 字）');

  const spec = input.spec !== undefined ? sanitizeSpec(input.spec) : templateSpec(row);
  const lay = input.layout !== undefined ? sanitizeLayout(input.layout) : detectedLayout ? sanitizeLayout({ ...detectedLayout }) : templateLayout(row);
  const promptText = input.promptText !== undefined ? String(input.promptText).slice(0, 12000) : row.prompt_text;
  const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : row.enabled;
  const isDefault = input.isDefault !== undefined ? (input.isDefault ? 1 : 0) : row.is_default;

  const oldMeta = readMasterMeta(row);
  const meta: MasterMeta = {
    ...oldMeta,
    ...(input.structureSummary !== undefined ? { structureSummary: String(input.structureSummary).slice(0, 3000) } : {}),
    ...(input.redheadTitle !== undefined ? { redheadTitle: String(input.redheadTitle).slice(0, 80) } : {}),
    ...(input.issueDept !== undefined ? { issueDept: String(input.issueDept).slice(0, 80) } : {}),
    ...(input.docNoPrefix !== undefined ? { docNoPrefix: String(input.docNoPrefix).slice(0, 20) } : {}),
  };

  core.db.tx(() => {
    core.db.run(
      `UPDATE minutes_templates SET series_id = ?, name = ?, description = ?, is_default = ?, enabled = ?, spec_json = ?, layout_json = ?,
       prompt_text = ?, master_filename = ?, master_docx = ?, master_meta_json = ?, updated_at = ? WHERE id = ?`,
      seriesId,
      name,
      input.description !== undefined ? String(input.description).trim().slice(0, 200) : row.description,
      isDefault,
      enabled,
      JSON.stringify(spec),
      JSON.stringify(lay),
      promptText,
      masterFilename,
      masterDocx,
      JSON.stringify(meta),
      nowIso(core.now()),
      id,
    );
    if (seriesId && isDefault) {
      syncSeriesDefaultFlag(core, seriesId, id);
    } else if (seriesId && !isDefault && row.is_default) {
      const fallback = core.db.get<{ id: string }>('SELECT id FROM minutes_templates WHERE series_id = ? AND enabled = 1 AND id <> ? ORDER BY created_at ASC LIMIT 1', seriesId, id);
      core.db.run('UPDATE meeting_series SET default_template_id = ? WHERE id = ?', fallback?.id ?? '', seriesId);
    }
  });
  core.audit(user.id, 'minutes_template.update', 'minutes_template', id, { fields: Object.keys(input) });
  return core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', id)!;
}

export function deleteTemplateRecord(core: Core, user: SessionUser, id: string): void {
  const row = requireTemplateAccess(core, user, id, { manage: true });
  if (row.is_general || id === GENERAL_TEMPLATE_ID) throw badRequest('内置通用模板不可删除');
  core.db.tx(() => {
    core.db.run('UPDATE meeting_series SET default_template_id = ? WHERE default_template_id = ?', '', id);
    core.db.run('UPDATE minutes_templates SET is_default = 0 WHERE series_id = ?', row.series_id ?? '');
    core.db.run('UPDATE meeting_minutes SET template_id = ? WHERE template_id = ?', '', id);
    core.db.run('DELETE FROM minutes_templates WHERE id = ?', id);
    if (row.series_id) {
      const next = core.db.get<{ id: string }>("SELECT id FROM minutes_templates WHERE series_id = ? AND enabled = 1 ORDER BY is_default DESC, created_at ASC LIMIT 1", row.series_id);
      if (next) syncSeriesDefaultFlag(core, row.series_id, next.id);
    }
  });
  core.audit(user.id, 'minutes_template.delete', 'minutes_template', id, { name: row.name });
}

/** Resolve template priority: explicit templateId > series default template > general template. */
export function resolveTemplateForMeeting(core: Core, meeting: MeetingRow, templateId?: string | null): MinutesTemplateRow {
  if (templateId && templateId.trim()) {
    const t = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', templateId.trim());
    if (!t) throw badRequest('所选纪要模板不存在');
    if (!t.enabled) throw badRequest(`纪要模板“${t.name}”已停用，请选择其他模板`);
    return t;
  }
  if (meeting.series_id) {
    const s = core.db.get<SeriesRow>('SELECT * FROM meeting_series WHERE id = ?', meeting.series_id);
    if (s?.default_template_id) {
      const t = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', s.default_template_id);
      if (t && t.enabled) return t;
    }
    const first = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE series_id = ? AND enabled = 1 ORDER BY is_default DESC, created_at ASC LIMIT 1', s?.id ?? '');
    if (first) return first;
  }
  const gen = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE id = ?', GENERAL_TEMPLATE_ID);
  if (gen) return gen;
  const anyGeneral = core.db.get<MinutesTemplateRow>('SELECT * FROM minutes_templates WHERE is_general = 1 AND enabled = 1 LIMIT 1');
  if (anyGeneral) return anyGeneral;
  throw badRequest('系统缺少可用的纪要模板，请联系管理员');
}

export async function extractDraftForUser(
  core: Core,
  user: SessionUser,
  opts: { filename?: string; buffer?: Buffer | null; pastedText?: string; hintName?: string },
): Promise<ExtractedTemplateDraft> {
  void user;
  let completeJson: CompleteJsonFn | null = null;
  if (core.settings.getText().mode === 'openai') {
    try {
      const active = createActiveTextProvider(core);
      completeJson = getCompleteJsonFn(active.provider);
    } catch {
      completeJson = null;
    }
  }
  return extractTemplateDraft(opts.filename ?? '', opts.buffer ?? null, {
    pastedText: opts.pastedText,
    hintName: opts.hintName,
    completeJson,
  });
}
