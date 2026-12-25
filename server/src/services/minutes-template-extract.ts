import type { MinutesLayoutSpec, MinutesTemplateSpec, GroupMode, ItemNumberStyle } from '../lib/minutes-doc.ts';
import { DEFAULT_SPEC } from '../lib/minutes-doc.ts';
import { analyzeMasterDocx, readTemplateSource, type ParaInfo } from '../lib/minutes-docx.ts';
import { getCompleteJsonFn, type CompleteJsonFn } from './minutes-engine.ts';

export interface ExtractedTemplateDraft {
  name: string;
  description: string;
  spec: MinutesTemplateSpec;
  layout: MinutesLayoutSpec;
  promptText: string;
  structureSummary: string;
  redheadTitle: string;
  issueDept: string;
  docNoPrefix: string;
  defaultAttendeesNote: string;
  masterDocx: Buffer | null;
  masterFilename: string;
}

function countMatch(lines: string[], re: RegExp): number {
  return lines.reduce((n, l) => n + (re.test(l) ? 1 : 0), 0);
}

function detectItemTitleRole(paraInfos: ParaInfo[] | undefined): MinutesTemplateSpec['itemTitleRole'] {
  if (!paraInfos || !paraInfos.length) return 'none';
  let black = 0;
  let kai = 0;
  for (const p of paraInfos) {
    if (!/^\d+[.、．]/.test(p.text) || p.text.length < 25 || p.runs.length < 2) continue;
    const stopIdx = p.text.indexOf('。');
    if (stopIdx <= 2 || stopIdx > 35) continue;
    let acc = '';
    let titleFont = '';
    let titleBold = false;
    let bodyFont = '';
    for (const r of p.runs) {
      if (acc.length < stopIdx) {
        acc += r.text;
        if (r.text.replace(/^[\d.、．\s]+$/, '')) {
          titleFont = titleFont || r.font;
          titleBold = titleBold || r.bold;
        }
      } else {
        bodyFont = bodyFont || r.font;
      }
    }
    const after = p.text.slice(stopIdx + 1);
    if (!after || after.length < 10) continue;
    if (titleFont.includes('楷体')) kai += 1;
    else if (titleFont.includes('黑体') || (titleBold && bodyFont && bodyFont !== titleFont)) black += 1;
  }
  if (kai > black && kai >= 1) return 'kaiBold';
  if (black >= 1) return 'black';
  return 'none';
}

export function ruleAnalyzeTemplateStructure(
  paragraphs: string[],
  layout: MinutesLayoutSpec,
  paraInfos: ParaInfo[] | undefined,
  hasRedhead: boolean,
  redheadText: string,
  sourceName: string,
): { spec: MinutesTemplateSpec; issueDept: string; docNoPrefix: string; defaultAttendeesNote: string; groupLabel: string } {
  const cleanLines = paragraphs.map((l) => l.trim()).filter(Boolean);
  const isDocNoLine = (l: string) => /^〔\s*\d{4}\s*〕\s*\d*\s*号?$/.test(l) || (l.includes('〔') && l.length < 20 && l.includes('号'));
  const isImprintLine = (l: string) => l.includes('印发') && /\d{4}年/.test(l);
  const docNoLine = cleanLines.find(isDocNoLine) || '';
  const docNoPrefix = docNoLine.match(/〔\s*\d{4}\s*〕/)?.[0]?.replace(/\s+/g, '') || '';
  const imprintLine = [...cleanLines].reverse().find(isImprintLine) || '';
  const issueDeptMatch = imprintLine.match(/^(.+?)\s*\d{4}年\d{1,2}月\d{1,2}日\s*印发/);
  const issueDept = issueDeptMatch ? issueDeptMatch[1].trim() : '';

  // Body lines: exclude masthead & colophon lines
  const bodyLines = cleanLines.filter(
    (l) => !isDocNoLine(l) && !isImprintLine(l) && !/^(出席|分送|主送|参会人员)[:：]/.test(l) && l !== '参加会议的有：' && !/^PAGE\b|MERGEFORMAT/.test(l) && l !== redheadText,
  );

  const h1Lines = bodyLines.filter((l) => /^[一二三四五六七八九十]+、/.test(l) && l.length <= 40);
  const dotCount = countMatch(bodyLines, /^\d+[.．]/);
  const dunCount = countMatch(bodyLines, /^\d+、/);
  const parenCnCount = countMatch(bodyLines, /^[（(][一二三四五六七八九十]+[）)]/);
  let itemNumber: ItemNumberStyle = 'dot';
  if (dunCount > dotCount && dunCount >= parenCnCount) itemNumber = 'dun';
  else if (parenCnCount > dotCount && parenCnCount > dunCount) itemNumber = 'parenCn';

  // Standalone leader speech headers like "厂长 周明远要求："
  const standaloneReqHeads = bodyLines.filter((l) => l.length <= 24 && /要求[:：]?$/.test(l) && /[:：]$/.test(l) && /[一-龥]{2,3}/.test(l));
  const inlineLeaderLines = bodyLines.filter((l) => /^.{2,22}?要求[:：]/.test(l) && l.length > 35);

  let groupMode: GroupMode = 'leader';
  let groupLabel = '按领导分组';
  let leaderHeadSuffix = '';

  const isSpeech = /讲话/.test(sourceName) || (/讲话（根据录音整理）/.test(cleanLines[0] ?? '')) || (countMatch(bodyLines, /我提出|我希望|我认为/) >= 3 && dotCount < 3);

  if (isSpeech) {
    groupMode = 'none';
    groupLabel = '讲话整理稿（自然论述段，保留第一人称）';
  } else if (h1Lines.some((l) => /^一、.*决策事项/.test(l)) && h1Lines.some((l) => /要求/.test(l) && /^二、/.test(l))) {
    groupMode = 'decisionThenLeader';
    groupLabel = '会议决策事项 + 厂领导要求 双栏';
  } else if (dunCount >= 5 && standaloneReqHeads.length >= 1) {
    groupMode = 'taskListThenLeader';
    groupLabel = '任务清单 + 主要领导讲话混合';
  } else if (h1Lines.length === 0 && inlineLeaderLines.length >= 2) {
    groupMode = 'leaderInline';
    groupLabel = '按发言领导段首引导（XX要求：）';
  } else if (h1Lines.length >= 2 && h1Lines.filter((l) => /(管理区|分公司|项目部|单位|区块)$/.test(l.replace(/^[一二三四五六七八九十]+、/, '').trim())).length >= Math.max(2, h1Lines.length * 0.6)) {
    groupMode = 'unit';
    groupLabel = '按被调研单位/考察对象分章';
  } else if (h1Lines.length === 0 && /会议认为/.test(bodyLines.join('')) && /会议要求/.test(bodyLines.join(''))) {
    groupMode = 'none';
    groupLabel = '“会议认为 / 会议要求”成段连排';
  } else if (h1Lines.length >= 1) {
    groupMode = 'leader';
    groupLabel = '按领导分组列任务';
    if (h1Lines.some((l) => /组织抓好以下重点工作/.test(l))) leaderHeadSuffix = '__ORGBY__'; // special sentence handled by prompt
    else if (h1Lines.filter((l) => l.endsWith('要求')).length >= Math.ceil(h1Lines.length / 2)) leaderHeadSuffix = '要求';
    else leaderHeadSuffix = '';
  }

  // Title mode detection: only inspect lines strictly BEFORE the lead paragraph
  const isLeadLike = (l: string) =>
    /主持召开|主持召开了|召开了|纪要如下|开展春季调研/.test(l) || /^\d{1,2}月\d{1,2}日/.test(l) || /^\d{4}年\d{1,2}月\d{1,2}日/.test(l);
  const leadIdx = cleanLines.findIndex(isLeadLike);
  const mastheadRegion = (leadIdx >= 0 ? cleanLines.slice(0, leadIdx) : cleanLines.slice(0, 5)).filter(
    (l) => !isDocNoLine(l) && !(redheadText && l.replace(/\s+/g, '').startsWith(redheadText.replace(/\s+/g, ''))) && !(/\d{4}年\d{1,2}月\d{1,2}日/.test(l) && l.length <= 60),
  );
  let titleMode: MinutesTemplateSpec['titleMode'] = hasRedhead ? 'redheadOnly' : 'none';
  if (hasRedhead) {
    titleMode = mastheadRegion.some((l) => l.length <= 45) ? 'titleOnly' : 'redheadOnly';
  } else {
    const first = cleanLines[0] || '';
    if (mastheadRegion.length > 0 && mastheadRegion[0].length <= 40) {
      titleMode = isDocNoLine(first) ? 'docNoTitle' : 'titleOnly';
    }
  }

  let redheadMetaMode: MinutesTemplateSpec['redheadMetaMode'] = 'none';
  if (hasRedhead) {
    if (docNoLine) redheadMetaMode = 'docNoCenter';
    else if (cleanLines.some((l) => /\d{4}年\d{1,2}月\d{1,2}日/.test(l) && l.length <= 55 && !l.includes('主持召开') && !l.includes('印发'))) redheadMetaMode = 'leftDeptRightDate';
  }

  let attendeeMode: MinutesTemplateSpec['attendeeMode'] = 'none';
  const attendeeLabels: string[] = [];
  if (cleanLines.some((l) => /^出席会议|^出席[:：]/.test(l))) {
    attendeeMode = 'labeled';
    attendeeLabels.push('出席');
  } else if (cleanLines.some((l) => l.startsWith('参加会议的有'))) {
    attendeeMode = 'categorized';
  } else if (cleanLines.some((l) => l.startsWith('参会人员'))) {
    attendeeMode = 'single';
  }

  // Detect attendance scope phrase inside lead
  const leadLine = bodyLines.find((l) => l.includes('召开') && (l.includes('出席') || l.includes('参加'))) || '';
  const attNoteMatch = leadLine.match(/((?:采油厂|公司|单位|机关|各)?[^。]{2,60}?(?:出席会议|参加会议|列席会议))/);
  const defaultAttendeesNote = attNoteMatch ? attNoteMatch[1].trim() : '';

  const itemTitleRole = detectItemTitleRole(paraInfos);
  const h1Colon = h1Lines.length > 0 && h1Lines.filter((l) => l.endsWith('：') || l.endsWith(':')).length >= Math.ceil(h1Lines.length / 2);
  const imprintMode: MinutesTemplateSpec['imprintMode'] = imprintLine ? 'deptDateYinfa' : 'none';

  const effectiveSuffix = leaderHeadSuffix === '__ORGBY__' ? '' : leaderHeadSuffix;
  const isReviewMeeting = groupMode === 'none' && !isSpeech && /会议认为/.test(bodyLines.join('')) && /会议要求/.test(bodyLines.join(''));
  const spec: MinutesTemplateSpec = {
    ...DEFAULT_SPEC,
    groupMode,
    itemNumber: isSpeech || isReviewMeeting ? 'none' : itemNumber,
    itemTitleRole: isReviewMeeting ? 'none' : itemTitleRole,
    leadEnabled: !isSpeech,
    metaGridEnabled: false,
    titleMode: isSpeech ? 'titleOnly' : titleMode,
    docNoEnabled: !hasRedhead && Boolean(docNoLine),
    redheadEnabled: hasRedhead,
    redheadMetaMode,
    h1Colon: isSpeech ? false : h1Colon,
    leaderHeadSuffix: effectiveSuffix,
    closingSectionTitle: groupMode === 'leader' && cleanLines.some((l) => /主要领导强调/.test(l)) ? '单位主要领导强调，近期要抓好以下重点工作' : '',
    attendeeMode: isSpeech ? 'none' : attendeeMode,
    attendeeLabels: isSpeech ? [] : attendeeLabels,
    imprintMode: isSpeech ? 'none' : imprintMode,
  };
  void paraInfos;
  return { spec, issueDept, docNoPrefix, defaultAttendeesNote, groupLabel };
}

function rulePromptText(
  spec: MinutesTemplateSpec,
  groupLabel: string,
  leadLine: string,
  sampleItems: string[],
  isSpeech: boolean,
  specialClosing: boolean,
): string {
  const parts: string[] = [];
  if (isSpeech) {
    parts.push(
      '【文体：领导讲话整理稿】本文体是“根据录音整理”的领导讲话稿，不是任务清单式纪要。',
      '1. 标题：写“XX会议领导讲话（根据录音整理）”（由系统按会议名生成，可人工修改），标题下有一行楷体居中署名“职务 姓名”（使用 subtitle 块）。',
      '2. 正文：保留讲话人的第一人称“我”（如“我提出”“我希望”），不要改写成第三人称“会议要求”。用“关于XX，……”“对于XX，……”或自然论述段展开，不使用 h1 大序号和任务编号。',
      '3. 详略：篇幅充实（正文一般 1200~3000 字），保留讲话人的核心思想、理念转变、数字目标、形象比喻（如“紧日子”“向0.1要效益”）、排比逻辑与横向/纵向部署关系；删除重复啰嗦、口头禅与自我打断的碎句。',
      '4. 结尾：保留讲话中明确提出的责任分工（如“XX工程由XX厂长牵头”）和会后时间节点要求。',
    );
    return parts.join('\n');
  }

  parts.push(`【正文结构：${groupLabel}】`);
  if (spec.groupMode === 'leader') {
    parts.push('导语结束后，按每位提出要求或部署工作的领导分一节（h1）。h1 的 text 写该领导的规范职务与姓名，格式参照：' + (spec.leaderHeadSuffix === '要求' ? '“职务+姓名+要求”（如“党委常委、副厂长张某某要求”）' : '“职务+姓名”（不带“要求”二字，如“党委常委、工会主席方文远”）') + '。');
    parts.push('若原文采用“由XX组织抓好以下重点工作”的句式，h1 的 text 也可写成“由何志远副厂长组织抓好以下重点工作”（系统会自动加“一、”编号）。');
  } else if (spec.groupMode === 'leaderInline') {
    parts.push('每位发言领导一段，不编“一、二、”大序号，用 paragraph 块：heading 写“职务+姓名+要求”（系统黑体显示并补冒号），text 写具体要求。同一位领导讲了多个方面的，在 text 里用“一是关于……。……二是关于……。”或“一是……二是……”组织，不要把不同领导的讲话混进同一段。');
  } else if (spec.groupMode === 'unit') {
    parts.push('按被调研单位（如各采油管理区）分章（h1 为单位名称），章内通常先写书记/党委领导点评（paragraph，heading 为“职务+姓名”），再写厂长/经理及其他领导点评（书记通常排在厂长前）；分点建议用 item 呈现，heading 提炼成对仗或动宾小标题（如“摸清家底定目标”“抓主要矛盾定工作重点”）。');
  } else if (spec.groupMode === 'decisionThenLeader') {
    parts.push('第一部分“会议决策事项”写会议集体拍板的重点事项，每条 heading 是名词性/动宾短语主题（如“强化投资成本一体化项目编制”），text 写“由XX部门牵头……”的目标和机制；第二部分“厂领导要求”先按领导列出姓名行（speakerHead），下面每条 heading 提炼成三字格（如“抓标准”“抓规范”“抓规划”）或四字短语（如“树立问题导向”），text 展开具体内涵。');
  } else if (spec.groupMode === 'taskListThenLeader') {
    parts.push('前半部分把会议明确的具体事项按条列出（编号为 1、2、），每条聚焦具体责任部门与动作；后半部分单独整理主要厂领导（党委书记、厂长，通常书记排在厂长前）的讲话要求，每人在 speakerHead 写“职务 姓名要求：”，下面用“第一，……。”“第二，……。”的 paragraph 块展开宏观判断、工作思路和关键指标。');
  } else if (spec.groupMode === 'none') {
    parts.push('按“会议认为，……”“会议要求，（一）……；（二）……”的公文惯用结构撰写：先写一段 paragraph（heading 为空，text 以“会议认为，”开头）给出总体评价与结论；再写一段 paragraph（heading 为空，text 以“会议要求，（一）……；（二）……”格式把各条具体要求用中文分号串联在同一个自然段内，不要在条目间换行）。');
  }

  parts.push(
    spec.itemNumber === 'dot'
      ? '条目编号使用阿拉伯数字加半角点（如 1.），编号与正文间不额外加空格。'
      : spec.itemNumber === 'dun'
        ? '条目编号使用阿拉伯数字加顿号（如 1、）。'
        : spec.itemNumber === 'parenCn'
          ? '分点序号使用中文括号（如（一）（二））。'
          : '正文不使用数字序号。',
  );
  parts.push(
    spec.itemTitleRole === 'black'
      ? '每条采用“主题句 + 句号 + 具体展开”两段式写法：先提炼一句言简意赅的主题句写入 heading，再在 text 写责任部门（牵头/配合）、具体动作、工作标准和完成时限。'
      : spec.itemTitleRole === 'kaiBold'
        ? '每条提炼一个凝练的小标题句写入 heading（后接楷体加粗显示），text 写详细落实内容或论述。'
        : spec.itemTitleRole === 'kai'
          ? '每条提炼一个凝练的小标题句写入 heading（后接楷体显示、不加粗），text 写详细落实内容或论述。'
          : '条目直接以动宾短语或“XX部门牵头”开头写正文，不另加粗小标题句。',
  );
  if (specialClosing) {
    parts.push('注意：在所有分管领导条目之后，单独保留一段“单位主要领导强调，近期要抓好以下重点工作”（用 speakerHead 块），下面列主要领导强调的综合性重点工作条目（不要把这些内容混进某位副职领导的条目里）。');
  }
  if (sampleItems.length) {
    parts.push('样例条目句式参考（学习其句式和节奏，不要照抄具体事项内容）：\n' + sampleItems.map((s) => `- ${s}`).join('\n'));
  }
  void leadLine;
  parts.push('文风：使用规范公文语言，少用修饰性废话；每条任务明确“谁来干、干什么、干到什么程度/什么时候完成”；同一事项有牵头和配合部门的写全“XX牵头，XX配合”。');
  return parts.join('\n');
}

export async function extractTemplateDraft(
  filename: string,
  buffer: Buffer | null,
  opts: { pastedText?: string; hintName?: string; completeJson?: CompleteJsonFn | null },
): Promise<ExtractedTemplateDraft> {
  let source: Awaited<ReturnType<typeof readTemplateSource>>;
  if (buffer) {
    source = await readTemplateSource(filename, buffer);
  } else {
    const text = (opts.pastedText ?? '').replace(/\r\n?/g, '\n').trim();
    if (text.length < 30) throw new Error('样例文字过短（至少 30 字），请粘贴一篇完整的会议纪要');
    const paragraphs = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    const { DEFAULT_LAYOUT } = await import('../lib/minutes-doc.ts');
    source = {
      text: text.slice(0, 40000),
      paragraphs: paragraphs.slice(0, 400),
      layout: { ...DEFAULT_LAYOUT, redheadSizePt: 30 },
      hasRedhead: false,
      redheadText: '',
      masterDocx: null,
    };
  }

  const master = source.masterDocx ? analyzeMasterDocx(source.masterDocx) : null;
  const rule = ruleAnalyzeTemplateStructure(
    source.paragraphs,
    source.layout,
    master?.paraInfos,
    source.hasRedhead,
    source.redheadText,
    filename || (opts.hintName ?? '会议纪要'),
  );

  // Pick representative item lines for few-shot style reference (truncate, limit count)
  const sampleItems = source.paragraphs
    .filter((l) => /^\d+[.、．]/.test(l) && l.length >= 20)
    .slice(0, 3)
    .map((s) => s.slice(0, 140));
  const leadLine = source.paragraphs.find((l) => l.includes('召开') && l.includes('纪要如下')) || source.paragraphs[0] || '';
  const specialClosing = rule.spec.closingSectionTitle !== '';
  const isSpeech = /讲话/.test(filename || '') || /讲话（根据录音整理）/.test(source.paragraphs[0] || '');

  const defaultName =
    (opts.hintName ?? '').trim() ||
    (filename ? filename.replace(/\.(docx?|wps|txt|md)$/i, '') : '') ||
    (rule.spec.groupMode === 'unit' ? '调研会议纪要模板' : '新提炼纪要模板');

  let name = defaultName;
  let description = '';
  let structureSummary = '';
  let promptText = rulePromptText(rule.spec, rule.groupLabel, leadLine, sampleItems, isSpeech, specialClosing);

  const completeJson = opts.completeJson !== undefined ? opts.completeJson : null;
  if (completeJson) {
    try {
      const ai = await completeJson(
        [
          '你是机关公文纪要模板分析专家。用户提供一篇真实会议纪要样例，请你抽象出它的【格式骨架】与【内容编写方法】，用于以后同类会议的自动写作。',
          '注意：忽略样例里具体的年月日、人名、具体项目和数字指标，提炼成通用的写作规则与句式框架。',
          '只输出一个 JSON 对象，不要输出其他文字，结构为：',
          '{"templateName":"简洁贴切的模板名称（不超过20字）","description":"一句话说明适用什么场景与结构特点（不超过60字）","groupMode":"one of: leader | leaderInline | unit | decisionThenLeader | taskListThenLeader | none（若样例确属这几类之一则选最匹配的，不确定填空字符串）","structureSummary":"用【时间】【领导职务姓名】等中文方括号占位符写出该模板的骨架示意（5-18行纯文本，含导语、分组标题、条目句式、名单和印发栏位置）","promptText":"一段详尽、可直接作为系统提示词的【模板内容编写要求】（150~500字），具体说明导语写法、分组标题格式、条目句式与主语习惯、小标题提炼风格、详略程度、保留什么与删减什么、特殊板块位置与禁忌"}',
        ].join('\n'),
        JSON.stringify({
          filename,
          hintName: opts.hintName ?? '',
          ruleDetectedStructure: rule.groupLabel,
          sampleText: source.text.slice(0, 14000),
        }),
        { maxTokens: 2600, temperature: 0 },
      );
      if (typeof ai.templateName === 'string' && ai.templateName.trim() && !opts.hintName?.trim()) {
        name = ai.templateName.trim().slice(0, 40);
      }
      if (typeof ai.description === 'string') description = ai.description.trim().slice(0, 120);
      if (typeof ai.structureSummary === 'string' && ai.structureSummary.trim()) structureSummary = ai.structureSummary.trim().slice(0, 2500);
      if (typeof ai.promptText === 'string' && ai.promptText.trim().length >= 50) {
        promptText = `${ai.promptText.trim()}\n\n补充硬性格式要求：\n` + rulePromptText({ ...rule.spec }, rule.groupLabel, '', [], isSpeech, specialClosing).split('\n').filter((l) => /编号|序号|小标题|主题句/.test(l)).join('\n');
      }
      const allowedGroup: GroupMode[] = ['leader', 'leaderInline', 'unit', 'decisionThenLeader', 'taskListThenLeader', 'none'];
      if (!isSpeech && typeof ai.groupMode === 'string' && (allowedGroup as string[]).includes(ai.groupMode)) {
        // Only accept AI groupMode when it doesn't conflict violently with strong signals (e.g. leaderInline sample must not have h1 groups)
        if (!(rule.spec.groupMode === 'leaderInline' && ai.groupMode === 'leader') && !(rule.spec.groupMode === 'decisionThenLeader' && ai.groupMode !== 'decisionThenLeader')) {
          rule.spec.groupMode = ai.groupMode as GroupMode;
        }
      }
    } catch {
      // AI extraction failed -> keep high-quality deterministic rule extraction
    }
  }

  if (!structureSummary) {
    structureSummary = buildRuleStructureSummary(rule.spec, isSpeech, specialClosing);
  }
  if (!description) {
    description = `自动提炼自样例：${rule.groupLabel}${source.hasRedhead ? '，含红头' : '，无红头'}，正文仿宋 ${rule.spec && source.layout.bodySizePt}pt`;
  }

  // Extract leader titles from sample lead / speaker headers to prefill series leader_titles optionally
  void leadLine;

  return {
    name,
    description,
    spec: rule.spec,
    layout: source.layout,
    promptText,
    structureSummary,
    redheadTitle: source.redheadText || '',
    issueDept: rule.issueDept || '',
    docNoPrefix: rule.docNoPrefix || '',
    defaultAttendeesNote: rule.defaultAttendeesNote || '',
    masterDocx: source.masterDocx,
    masterFilename: source.masterDocx ? (filename.toLowerCase().endsWith('.docx') ? filename : filename.replace(/\.(doc|wps)$/i, '.docx')) : '',
  };
}

function buildRuleStructureSummary(spec: MinutesTemplateSpec, isSpeech: boolean, specialClosing: boolean): string {
  const lines: string[] = [];
  if (spec.redheadEnabled) {
    lines.push('【红头：单位名称+纪要类型（母版原样保留）】');
    if (spec.redheadMetaMode === 'docNoCenter') lines.push('〔【年份】〕  号（居中，下压红线）');
    else if (spec.redheadMetaMode === 'leftDeptRightDate') lines.push('【办公室/综合管理部】　　【成文年月日】（下压红线）');
  } else if (spec.docNoEnabled) {
    lines.push('〔【年份】〕  号（居中文号）');
  }
  if (spec.titleMode === 'titleOnly' || spec.titleMode === 'docNoTitle') lines.push('【居中标题】');
  if (isSpeech) {
    lines.push('【职务 姓名】（楷体居中署名）');
    lines.push('关于【主题一】，……（保留第一人称“我”与自然论述段）');
    lines.push('对于【主题二】，……（保留比喻、数字目标与部署逻辑）');
    return lines.join('\n');
  }
  lines.push('导语：【月日时间】，在【地点】，【职务姓名】主持召开【会议名】，【出席范围】……纪要如下：');
  switch (spec.groupMode) {
    case 'leader':
      lines.push(`一、【职务+姓名${spec.leaderHeadSuffix || ''}】`);
      lines.push(`  ${spec.itemNumber === 'dot' ? '1.' : spec.itemNumber === 'dun' ? '1、' : '（一）'}${spec.itemTitleRole !== 'none' ? '【主题短句】。' : ''}【牵头部门】牵头，……（具体任务/时限/要求）`);
      lines.push(`二、【职务+姓名${spec.leaderHeadSuffix || ''}】 ……`);
      if (specialClosing) {
        lines.push('【主要领导强调，近期要抓好以下重点工作：】');
        lines.push('  1. 【综合性重点工作】……');
      }
      break;
    case 'leaderInline':
      lines.push('【职务+姓名】要求：一是关于【工作一】。……二是关于【工作二】。……');
      lines.push('【职务+姓名】要求：……');
      break;
    case 'unit':
      lines.push('一、【被调研单位名称】');
      lines.push('  【职务+姓名】：【总体评价与感受】……抓好以下方面：');
      lines.push('  1.【小标题句】。……（保留判断、案例与具体要求）');
      break;
    case 'decisionThenLeader':
      lines.push('一、会议决策事项：');
      lines.push('  1.【主题句】。由【牵头部门】牵头，……');
      lines.push('二、厂领导要求：');
      lines.push('  【职务 姓名】： → 1.【三字小标题】。……');
      break;
    case 'taskListThenLeader':
      lines.push('1、【部门牵头】……（具体任务清单）');
      lines.push('2、……');
      lines.push('【厂长 职务 姓名要求：】第一，……。第二，……。');
      break;
    default:
      lines.push('会议认为，……（总体评价）');
      lines.push('会议要求，（一）……；（二）……；（三）……。');
  }
  if (spec.attendeeMode === 'labeled') lines.push(`${spec.attendeeLabels[0] || '出席'}：【姓名1、姓名2……】。`);
  else if (spec.attendeeMode === 'categorized') lines.push('参加会议的有：\n  厂领导：……\n  部  门：……');
  else if (spec.attendeeMode === 'single') lines.push('参会人员：【按单位分组列名单】。');
  if (spec.imprintMode !== 'none') lines.push('【印发单位】　　　　　　　　【成文日期】印发');
  return lines.join('\n');
}
