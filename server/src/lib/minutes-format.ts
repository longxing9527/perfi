import type { DocxBlock, DocxTableSpec } from './docxgen.ts';

export interface MinutesTopic {
  heading: string;
  summary: string;
  keyPoints: string[];
  segmentSeqs: number[];
}

export interface MinutesDecision {
  seq: number;
  title: string;
  requirement: string;
  ownerName: string;
  dueDate: string;
  acceptanceCriteria: string[];
  segmentSeqs: number[];
}

export interface MinutesContent {
  title: string;
  meetingTime: string;
  location: string;
  host: string;
  attendees: string;
  recorder: string;
  overview: string;
  topics: MinutesTopic[];
  decisions: MinutesDecision[];
  otherNotes: string[];
}

export const DEFAULT_MINUTES_TEMPLATE = `{{title}}

会议时间：{{meetingTime}}
会议地点：{{location}}
主 持 人：{{host}}
参会人员：{{attendees}}
记 录 人：{{recorder}}

一、会议概述
{{overview}}

二、讨论要点
{{topics}}

三、议定事项与责任分工
{{decisionsTable}}

四、其他事项
{{otherNotes}}`;

export const TEMPLATE_PLACEHOLDER_HINTS: { key: string; desc: string }[] = [
  { key: 'title', desc: '纪要标题（居中二号字）' },
  { key: 'orgName', desc: '组织名称' },
  { key: 'meetingTime', desc: '会议时间' },
  { key: 'location', desc: '会议地点' },
  { key: 'host', desc: '主持人' },
  { key: 'attendees', desc: '参会人员' },
  { key: 'recorder', desc: '记录人' },
  { key: 'overview', desc: '会议概述（导语段）' },
  { key: 'topics', desc: '讨论要点（按议题自动展开小标题与正文）' },
  { key: 'decisionsTable', desc: '议定事项与责任分工表（五列表格）' },
  { key: 'otherNotes', desc: '其他事项' },
];

const CN_NUMS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function cnNum(n: number): string {
  if (n >= 1 && n <= 10) return CN_NUMS[n - 1];
  if (n > 10 && n < 20) return `十${CN_NUMS[n - 11]}`;
  return String(n);
}

function cnParenNum(n: number): string {
  return `（${cnNum(n)}）`;
}

const DECISION_TABLE_WIDTHS = [620, 3250, 1250, 1425, 2300]; // sum = 8845 twips (A4 content width)

function decisionTableSpec(decisions: MinutesDecision[]): DocxTableSpec {
  const rows = decisions.map((d) => {
    const title = d.title.trim() || '未命名事项';
    const req = d.requirement.trim();
    const col1 = req && req !== title && !req.includes(title) && !title.includes(req) ? `${title}\n${req}` : title;
    return [
      String(d.seq),
      col1,
      d.ownerName.trim() || '待定',
      d.dueDate.trim() || '待定',
      d.acceptanceCriteria.length ? d.acceptanceCriteria.join('、') : '按会议要求执行',
    ];
  });
  return {
    headers: ['序号', '议定事项及要求', '责任人', '完成时限', '验收标准'],
    rows,
    widths: DECISION_TABLE_WIDTHS,
  };
}

function topicBlocks(topics: MinutesTopic[], startIndex = 1): DocxBlock[] {
  const out: DocxBlock[] = [];
  topics.forEach((t, i) => {
    out.push({ type: 'subheading', text: `${cnParenNum(startIndex + i)}${t.heading.trim() || `议题 ${i + 1}`}` });
    if (t.summary.trim()) out.push({ type: 'paragraph', text: t.summary.trim() });
    for (const kp of t.keyPoints) {
      if (kp.trim()) out.push({ type: 'paragraph', text: kp.trim() });
    }
  });
  if (topics.length === 0) out.push({ type: 'paragraph', text: '本次会议转写内容较少，未整理出独立议题段落。' });
  return out;
}

function decisionsBlocks(decisions: MinutesDecision[]): DocxBlock[] {
  if (decisions.length === 0) {
    return [{ type: 'paragraph', text: '本次会议未明确形成需列入督办的任务分工事项。' }];
  }
  return [{ type: 'table', table: decisionTableSpec(decisions) }];
}

function otherNotesBlocks(otherNotes: string[]): DocxBlock[] {
  return otherNotes.filter((x) => x.trim()).map((x) => ({ type: 'paragraph', text: x.trim() }));
}

interface SectionLabels {
  overview: string;
  topics: string;
  decisions: string;
  otherNotes: string;
}

function extractSectionLabels(templateText: string): SectionLabels | null {
  const lines = templateText
    .split(/\r?\n/)
    .map((l) => l.replace(/^#{1,6}\s*/, '').trim())
    .filter((l) => /^[一二三四五六七八九十]+、/.test(l));
  if (!lines.length) return null;
  const labels: Partial<SectionLabels> = {};
  for (const line of lines) {
    if (!labels.overview && /概述|基本情况|会议简介|基本情况说明|会议信息/.test(line)) labels.overview = line;
    if (!labels.topics && /讨论|议题|发言|研究|要点|内容|过程/.test(line)) labels.topics = line;
    if (!labels.decisions && /议定|决议|分工|任务|督办|落实|安排/.test(line)) labels.decisions = line;
    if (!labels.otherNotes && /其他|备注|附注|未尽/.test(line)) labels.otherNotes = line;
  }
  if (!labels.topics && !labels.decisions) return null;
  return {
    overview: labels.overview || '会议概述',
    topics: labels.topics || '讨论要点',
    decisions: labels.decisions || '议定事项与责任分工',
    otherNotes: labels.otherNotes || '其他事项',
  };
}

function stripCnPrefix(s: string): string {
  return s.replace(/^[一二三四五六七八九十]+、\s*/, '').trim();
}

function withInlinePlaceholders(line: string, content: MinutesContent, orgName: string): string {
  const map: Record<string, string> = {
    title: content.title,
    orgName,
    meetingTime: content.meetingTime,
    location: content.location || '—',
    host: content.host || '—',
    attendees: content.attendees || '—',
    recorder: content.recorder || '—',
    overview: content.overview,
  };
  return line.replace(/\{\{\s*([a-zA-Z]+)\s*\}\}/g, (whole, key: string) => (key in map ? map[key] : whole));
}

function classifyTextLine(line: string): DocxBlock {
  const trimmed = line.replace(/^#{1,6}\s*/, '').trim();
  if (/^[一二三四五六七八九十]+、/.test(trimmed)) return { type: 'heading', text: trimmed };
  if (/^[（(][一二三四五六七八九十]+[）)]/.test(trimmed)) return { type: 'subheading', text: trimmed };
  return { type: 'paragraph', text: trimmed };
}

export function hasPlaceholders(templateText: string): boolean {
  return /\{\{\s*(?:title|meetingTime|overview|topics|decisionsTable|otherNotes)\s*\}\}/.test(templateText);
}

export function buildMinutesBlocks(content: MinutesContent, templateText: string, orgName: string): DocxBlock[] {
  if (hasPlaceholders(templateText)) {
    const blocks: DocxBlock[] = [];
    const lines = templateText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      if (content.otherNotes.length === 0 && /^\{\{\s*otherNotes\s*\}\}$/.test(line)) {
        // drop preceding heading if it belongs to otherNotes and is now orphaned
        const last = blocks[blocks.length - 1];
        if (last && last.type === 'heading' && /其他|备注|附注|未尽/.test(last.text)) blocks.pop();
        continue;
      }
      if (/^\{\{\s*title\s*\}\}$/.test(line) || (line.includes('{{') && line.includes('title}}'))) {
        const t = withInlinePlaceholders(line.replace(/^#+\s*/, ''), content, orgName);
        blocks.push({ type: 'title', text: t });
        continue;
      }
      if (/^\{\{\s*topics\s*\}\}$/.test(line)) {
        blocks.push(...topicBlocks(content.topics));
        continue;
      }
      if (/^\{\{\s*(?:decisionsTable|decisions)\s*\}\}$/.test(line)) {
        blocks.push(...decisionsBlocks(content.decisions));
        continue;
      }
      if (/^\{\{\s*otherNotes\s*\}\}$/.test(line)) {
        blocks.push(...otherNotesBlocks(content.otherNotes));
        continue;
      }
      // Section heading lines that immediately precede a placeholder section
      const replaced = withInlinePlaceholders(line, content, orgName);
      // Skip empty other-notes section headers when there are no other notes in placeholder mode
      blocks.push(classifyTextLine(replaced));
    }
    return blocks;
  }

  const custom = extractSectionLabels(templateText);
  let idx = 0;
  const nextHeading = (title: string) => `${cnNum(++idx)}、${stripCnPrefix(title)}`;
  const blocks: DocxBlock[] = [
    { type: 'title', text: content.title },
    {
      type: 'meta',
      items: [
        { label: '会议时间', value: content.meetingTime },
        { label: '会议地点', value: content.location || '—' },
        { label: '主 持 人', value: content.host || '—' },
        { label: '参会人员', value: content.attendees || '—' },
        { label: '记 录 人', value: content.recorder || '—' },
      ],
    },
    { type: 'heading', text: nextHeading(custom?.overview ?? '会议概述') },
    { type: 'paragraph', text: content.overview.trim() || '本次会议纪要由系统根据会议材料整理。' },
    { type: 'heading', text: nextHeading(custom?.topics ?? '讨论要点') },
    ...topicBlocks(content.topics),
    { type: 'heading', text: nextHeading(custom?.decisions ?? '议定事项与责任分工') },
    ...decisionsBlocks(content.decisions),
  ];
  const notes = otherNotesBlocks(content.otherNotes);
  if (notes.length > 0) {
    blocks.push({ type: 'heading', text: nextHeading(custom?.otherNotes ?? '其他事项') });
    blocks.push(...notes);
  }
  return blocks;
}

function escapeMdCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n+/g, '<br>');
}

export function blocksToMarkdown(blocks: DocxBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === 'title') {
      out.push(`# ${b.text}`);
    } else if (b.type === 'meta') {
      out.push(b.items.map((it) => `**${it.label.trim()}**：${it.value || '—'}`).join('  \n'));
    } else if (b.type === 'heading') {
      out.push(`## ${b.text}`);
    } else if (b.type === 'subheading') {
      out.push(`### ${b.text}`);
    } else if (b.type === 'paragraph') {
      out.push(b.text);
    } else if (b.type === 'table') {
      const { headers, rows } = b.table;
      const lines = [
        `| ${headers.join(' | ')} |`,
        `| ${headers.map(() => '---').join(' | ')} |`,
        ...rows.map((r) => `| ${r.map(escapeMdCell).join(' | ')} |`),
      ];
      out.push(lines.join('\n'));
    }
  }
  return out.join('\n\n') + '\n';
}

function toStr(v: unknown, maxLen = 2000): string {
  return typeof v === 'string' ? v.slice(0, maxLen) : '';
}

function toSeqs(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 50);
}

export function sanitizeMinutesContent(input: unknown, base: MinutesContent): MinutesContent {
  const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const topicsRaw = Array.isArray(obj.topics) ? obj.topics : base.topics;
  const decisionsRaw = Array.isArray(obj.decisions) ? obj.decisions : base.decisions;
  return {
    title: toStr(obj.title, 120).trim() || base.title,
    meetingTime: toStr(obj.meetingTime, 80).trim() || base.meetingTime,
    location: toStr(obj.location, 80).trim(),
    host: toStr(obj.host, 80).trim(),
    attendees: toStr(obj.attendees, 500).trim(),
    recorder: toStr(obj.recorder, 80).trim(),
    overview: toStr(obj.overview, 5000).trim(),
    topics: topicsRaw
      .slice(0, 30)
      .map((t) => {
        const r = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
        return {
          heading: toStr(r.heading, 80).trim() || '未命名议题',
          summary: toStr(r.summary, 3000).trim(),
          keyPoints: Array.isArray(r.keyPoints)
            ? r.keyPoints.map((x) => toStr(x, 600).trim()).filter(Boolean).slice(0, 20)
            : [],
          segmentSeqs: toSeqs(r.segmentSeqs),
        };
      }),
    decisions: decisionsRaw
      .slice(0, 60)
      .map((d, i) => {
        const r = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
        return {
          seq: i + 1,
          title: toStr(r.title, 150).trim() || `事项 ${i + 1}`,
          requirement: toStr(r.requirement, 1000).trim(),
          ownerName: toStr(r.ownerName, 60).trim(),
          dueDate: toStr(r.dueDate, 60).trim(),
          acceptanceCriteria: Array.isArray(r.acceptanceCriteria)
            ? r.acceptanceCriteria.map((x) => toStr(x, 200).trim()).filter(Boolean).slice(0, 20)
            : [],
          segmentSeqs: toSeqs(r.segmentSeqs),
        };
      }),
    otherNotes: Array.isArray(obj.otherNotes)
      ? obj.otherNotes.map((x) => toStr(x, 500).trim()).filter(Boolean).slice(0, 20)
      : base.otherNotes,
  };
}
