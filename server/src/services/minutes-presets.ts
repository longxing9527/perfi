import type { Core } from '../core.ts';
import { DEFAULT_LAYOUT, DEFAULT_SPEC, GENERAL_SPEC, sanitizeSpec } from '../lib/minutes-doc.ts';
import { nowIso } from '../lib/time.ts';

export const GENERAL_TEMPLATE_ID = 'tpl-general';

export const DEMO_SERIES_ID = 'ms-demo-manager-office';
export const DEMO_TEMPLATE_ID = 'tpl-demo-manager-office-red';

export const GENERAL_TEMPLATE_DESCRIPTION =
  '依据 GB/T 9704-2012《党政机关公文格式》制定（10.3 纪要标志、7.3.3 层级字体）：含红色纪要标志、会议信息栏、会议概述、讨论要点与议定事项责任分工表。未选系列或系列未设默认模板时使用。';

const GENERAL_STANDARD_NOTE =
  '版式依据：GB/T 9704-2012《党政机关公文格式》（10.3 纪要标志为红色小标宋“×××纪要”，上边缘至版心上边缘 35mm；7.3.3 第一层“一、”黑体、第二层“（一）”楷体）。';

function defaultGeneralPrompt(): string {
  return [
    '【适用文体】标准通用会议纪要（结构清晰、可直接归档与转督办）。',
    '1. 正文由系统自动组织为：红色纪要标志 + 居中大标题 + 会议信息栏（时间/地点/主持人/参会人员/记录人）→ 一、会议概述（导语）→ 二、讨论要点 → 三、议定事项与责任分工表。',
    '2. 你只需要专注写好两个部分的内容：一个 kind="lead" 的会议概述段，以及按议题划分的若干组 h1（议题简称，如“年度预算与成本控制”）+ 其下 item（讨论情况、形成的共识与具体要求）。条目“（一）（二）”序号由系统统一生成，不要在正文里重复写。',
    '3. 讨论要点要忠实反映各方发言的核心结论，有分歧或前置条件的写明“原则上同意……，但需先行落实……”；议定事项的责任部门、责任人、时限严格以原文和系统已核对事项为准，未明确的不要瞎编。',
    GENERAL_STANDARD_NOTE,
  ].join('\n');
}

function demoOfficePrompt(): string {
  return [
    '【适用文体】公司经理办公会红头纪要（带文号、议题分组议定事项、出席名单与印发栏）。',
    '1. 导语（kind="lead"）：写明“X年X月X日，在【地点】，【姓名/职务】主持召开公司经理办公会，【出席范围】。会议研究了近期重点工作，现纪要如下：”（原文明确的议题背景自然融入，不要编造时间与地点）。',
    '2. 议题分组（kind="h1"）：按议题整理为若干组，h1 的 text 只写议题简称（如“年度经营预算安排”“重点项目进度协调”），不要写“一、”序号（系统统一生成），末尾冒号由系统补。',
    '3. 议定事项（kind="item"）：每组下 1~5 条，heading 提炼不超过 14 字的短主题句（如“明确预算编制口径”），text 写清具体决定、牵头责任部门/责任人、配合单位和完成时限（如“由财务部牵头，各部门配合，于3月20日前完成…”）。原文未明确的责任人和时限不得编造，可在 text 中如实写“由牵头部门尽快落实”并提醒人工核对。',
    '4. 出席名单：正文结束后输出一个 kind="attendees" 块，label 填“出席”，text 列原文确认的出席人员姓名（顿号分隔）。印发栏由系统自动输出，无需另行编写。',
  ].join('\n');
}

/**
 * 轻量版预置种子（幂等，不覆盖管理员后续修改）：
 * 1) 国标通用模板 tpl-general（兜底通用模板）
 * 2) 示例会议系列「公司经理办公会」及其红头纪要模板
 * 同时清理 1.0 遗留的旧预置模板/系列（仅清理预置 id，绝不动管理员自建数据）。
 */
export function ensureMinutesPresets(core: Core): void {
  const now = nowIso(core.now());

  const existingGeneral = core.db.get<{ prompt_text: string }>(
    'SELECT prompt_text FROM minutes_templates WHERE id = ?',
    GENERAL_TEMPLATE_ID,
  );
  if (!existingGeneral) {
    core.db.run(
      `INSERT INTO minutes_templates(id, series_id, name, description, is_default, is_builtin, is_general, enabled, group_by,
        spec_json, layout_json, prompt_text, master_filename, master_docx, master_meta_json, created_by, created_at, updated_at)
       VALUES(?, NULL, ?, ?, 0, 1, 1, 1, 'topic', ?, ?, ?, '', NULL, '{}', 'system', ?, ?)`,
      GENERAL_TEMPLATE_ID,
      '通用会议纪要模板',
      GENERAL_TEMPLATE_DESCRIPTION,
      JSON.stringify(GENERAL_SPEC),
      JSON.stringify(DEFAULT_LAYOUT),
      defaultGeneralPrompt(),
      now,
      now,
    );
  }

  core.db.tx(() => {
    // 清理 1.0 旧预置模板与旧特定单位系列（不影响管理员自建模板 mt_* 与系列 s_*）
    core.db.run("UPDATE meeting_series SET default_template_id = '' WHERE default_template_id LIKE 'tpl-preset-%'");
    core.db.run("UPDATE meeting_minutes SET template_id = '' WHERE template_id LIKE 'tpl-preset-%'");
    core.db.run("DELETE FROM minutes_templates WHERE id LIKE 'tpl-preset-%'");
    core.db.run("UPDATE meetings SET series_id = NULL WHERE series_id LIKE 'ms-preset-%'");
    core.db.run("DELETE FROM meeting_series WHERE id LIKE 'ms-preset-%'");

    // 示例会议系列：公司经理办公会
    if (!core.db.get('SELECT id FROM meeting_series WHERE id = ?', DEMO_SERIES_ID)) {
      core.db.run(
        `INSERT INTO meeting_series(id, name, description, redhead_title, issue_dept, doc_no_prefix, default_attendees_note,
          leader_titles, series_prompt, default_template_id, is_preset, created_by, created_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, '', ?, ?, 1, 'system', ?)`,
        DEMO_SERIES_ID,
        '公司经理办公会',
        '示例会议系列：公司经理办公会，已配红头纪要模板；管理员可按需修改或删除，普通成员建会时可直接选用。',
        '公司经理办公会纪要',
        '公司综合办公室',
        '〔2026〕',
        '公司经理班子成员、有关职能部门负责人列席会议',
        '本系列为公司经理办公会，重点核准议定事项的责任部门、责任人与完成时限，区分已决事项与待进一步研究事项，不得编造未提及的决议。',
        DEMO_TEMPLATE_ID,
        now,
      );
    }

    // 示例红头纪要模板（无外部 docx 母版，直接按红头版式参数生成红色纪要标志）
    if (!core.db.get('SELECT id FROM minutes_templates WHERE id = ?', DEMO_TEMPLATE_ID)) {
      const spec = sanitizeSpec({
        ...DEFAULT_SPEC,
        groupMode: 'unit',
        itemNumber: 'parenCn',
        itemTitleRole: 'kai',
        leadEnabled: true,
        metaGridEnabled: false,
        titleMode: 'redheadOnly',
        docNoEnabled: true,
        redheadEnabled: true,
        redheadMetaMode: 'docNoCenter',
        h1Colon: true,
        leaderHeadSuffix: '',
        closingSectionTitle: '',
        attendeeMode: 'labeled',
        attendeeLabels: ['出席'],
        imprintMode: 'deptDateYinfa',
      });
      core.db.run(
        `INSERT INTO minutes_templates(id, series_id, name, description, is_default, is_builtin, is_general, enabled, group_by,
          spec_json, layout_json, prompt_text, master_filename, master_docx, master_meta_json, created_by, created_at, updated_at)
         VALUES(?, ?, ?, ?, 1, 1, 0, 1, 'topic', ?, ?, ?, '', NULL, ?, 'system', ?, ?)`,
        DEMO_TEMPLATE_ID,
        DEMO_SERIES_ID,
        '经理办公会纪要（红头标准版）',
        '公司经理办公会专用红头纪要：红色纪要标志“公司经理办公会纪要”+ 文号红线 + 议题议定事项（楷体小标题句）+ 出席名单 + 印发栏，字体层级参照 GB/T 9704-2012。',
        JSON.stringify(spec),
        JSON.stringify(DEFAULT_LAYOUT),
        demoOfficePrompt(),
        JSON.stringify({ redheadTitle: '公司经理办公会纪要', issueDept: '公司综合办公室', docNoPrefix: '〔2026〕' }),
        now,
        now,
      );
    }

    const s = core.db.get<{ default_template_id: string }>('SELECT default_template_id FROM meeting_series WHERE id = ?', DEMO_SERIES_ID);
    if (s && !s.default_template_id) {
      core.db.run('UPDATE meeting_series SET default_template_id = ? WHERE id = ?', DEMO_TEMPLATE_ID, DEMO_SERIES_ID);
    }
  });
}
