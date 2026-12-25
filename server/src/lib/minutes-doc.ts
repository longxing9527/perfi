export type MinutesBlockKind =
  | 'redhead'
  | 'redheadMeta'
  | 'docNo'
  | 'title'
  | 'subtitle'
  | 'meta'
  | 'lead'
  | 'h1'
  | 'speakerHead'
  | 'item'
  | 'paragraph'
  | 'attendees'
  | 'closingNote'
  | 'imprint'
  | 'table';

export interface MinutesBlock {
  id: string;
  kind: MinutesBlockKind;
  /** Main text. For h1: heading text without "一、" prefix; for item: requirement body after heading sentence. */
  text?: string;
  /** item: bold/kai topic sentence ending with "。"; paragraph: black-font lead-in like "纪委书记陈立群要求". */
  heading?: string;
  /** attendees prefix label like "出席" / "分送" / "主送". */
  label?: string;
  left?: string;
  right?: string;
  align?: 'left' | 'center' | 'both' | 'right';
  noIndent?: boolean;
  metaItems?: { label: string; value: string }[];
  headers?: string[];
  rows?: string[][];
  widths?: number[];
  refs?: number[];
}

export interface MinutesDoc {
  title: string;
  docNo?: string;
  redheadTitle?: string;
  blocks: MinutesBlock[];
}

export type GroupMode = 'none' | 'leader' | 'leaderInline' | 'unit' | 'decisionThenLeader' | 'taskListThenLeader';
export type ItemNumberStyle = 'dot' | 'dun' | 'parenCn' | 'none';
export type ItemTitleRole = 'black' | 'kaiBold' | 'kai' | 'none';

export interface MinutesTemplateSpec {
  groupMode: GroupMode;
  itemNumber: ItemNumberStyle;
  itemTitleRole: ItemTitleRole;
  leadEnabled: boolean;
  metaGridEnabled: boolean;
  titleMode: 'redheadOnly' | 'titleOnly' | 'docNoTitle' | 'none';
  docNoEnabled: boolean;
  redheadEnabled: boolean;
  redheadMetaMode: 'none' | 'centerDate' | 'leftDeptRightDate' | 'docNoCenter';
  h1Colon: boolean;
  leaderHeadSuffix: string;
  closingSectionTitle: string;
  attendeeMode: 'none' | 'labeled' | 'categorized' | 'single';
  attendeeLabels: string[];
  imprintMode: 'none' | 'deptDateYinfa' | 'deptDatePlain';
}

export interface MinutesLayoutSpec {
  bodyFont: string;
  bodySizePt: number;
  lineTwips: number;
  titleFont: string;
  titleSizePt: number;
  h1Font: string;
  leadFont: string; // paragraph heading run font (black font by default)
  itemTitleFont: string; // when itemTitleRole === 'black'
  kaiFont: string; // when itemTitleRole === 'kaiBold' or 'kai'
  redheadFont: string;
  redheadSizePt: number;
  redheadColor: string;
  marginsCm: { top: number; bottom: number; left: number; right: number };
  pageNumberStyle: 'dash' | 'fullDash' | 'emDash' | 'none';
}

export const DEFAULT_SPEC: MinutesTemplateSpec = {
  groupMode: 'leader',
  itemNumber: 'dot',
  itemTitleRole: 'none',
  leadEnabled: true,
  metaGridEnabled: false,
  titleMode: 'redheadOnly',
  docNoEnabled: false,
  redheadEnabled: true,
  redheadMetaMode: 'docNoCenter',
  h1Colon: false,
  leaderHeadSuffix: '要求',
  closingSectionTitle: '',
  attendeeMode: 'none',
  attendeeLabels: [],
  imprintMode: 'none',
};

export const DEFAULT_LAYOUT: MinutesLayoutSpec = {
  bodyFont: '仿宋_GB2312',
  bodySizePt: 16,
  lineTwips: 560,
  titleFont: '方正小标宋简体',
  titleSizePt: 22,
  h1Font: '黑体',
  leadFont: '黑体',
  itemTitleFont: '黑体',
  kaiFont: '楷体_GB2312',
  redheadFont: '方正小标宋简体',
  redheadSizePt: 36,
  redheadColor: 'FF0000',
  marginsCm: { top: 3.7, bottom: 3.5, left: 2.8, right: 2.6 },
  pageNumberStyle: 'fullDash',
};

// 通用模板参照 GB/T 9704-2012《党政机关公文格式》制定：
// - 10.3 纪要格式：红色小标宋“×××纪要”纪要标志，居中，上边缘至版心上边缘 35mm（版式参数见 DEFAULT_LAYOUT / renderRedheadTitleXml）
// - 7.3.3 正文层次：第一层“一、”用黑体（h1Font），第二层“（一）”用楷体不加粗（itemTitleRole='kai' + kaiFont）
// - 其余要素（会议信息栏、出席名单、页码等）结合本单位纪要实际编排
export const GENERAL_SPEC: MinutesTemplateSpec = {
  groupMode: 'none',
  itemNumber: 'parenCn',
  itemTitleRole: 'kai',
  leadEnabled: true,
  metaGridEnabled: true,
  titleMode: 'titleOnly',
  docNoEnabled: false,
  redheadEnabled: true,
  redheadMetaMode: 'none',
  h1Colon: false,
  leaderHeadSuffix: '',
  closingSectionTitle: '',
  attendeeMode: 'none',
  attendeeLabels: [],
  imprintMode: 'none',
};

const GROUP_MODES: GroupMode[] = ['none', 'leader', 'leaderInline', 'unit', 'decisionThenLeader', 'taskListThenLeader'];
const ITEM_NUMBERS: ItemNumberStyle[] = ['dot', 'dun', 'parenCn', 'none'];
const ITEM_TITLE_ROLES: ItemTitleRole[] = ['black', 'kaiBold', 'kai', 'none'];
const BLOCK_KINDS: MinutesBlockKind[] = [
  'redhead', 'redheadMeta', 'docNo', 'title', 'subtitle', 'meta', 'lead', 'h1', 'speakerHead',
  'item', 'paragraph', 'attendees', 'closingNote', 'imprint', 'table',
];

function pickEnum<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function numIn(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

export function sanitizeSpec(input: unknown): MinutesTemplateSpec {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const titleModes = ['redheadOnly', 'titleOnly', 'docNoTitle', 'none'] as const;
  const metaModes = ['none', 'centerDate', 'leftDeptRightDate', 'docNoCenter'] as const;
  const attModes = ['none', 'labeled', 'categorized', 'single'] as const;
  const impModes = ['none', 'deptDateYinfa', 'deptDatePlain'] as const;
  return {
    groupMode: pickEnum(o.groupMode, GROUP_MODES, DEFAULT_SPEC.groupMode),
    itemNumber: pickEnum(o.itemNumber, ITEM_NUMBERS, DEFAULT_SPEC.itemNumber),
    itemTitleRole: pickEnum(o.itemTitleRole, ITEM_TITLE_ROLES, DEFAULT_SPEC.itemTitleRole),
    leadEnabled: typeof o.leadEnabled === 'boolean' ? o.leadEnabled : DEFAULT_SPEC.leadEnabled,
    metaGridEnabled: typeof o.metaGridEnabled === 'boolean' ? o.metaGridEnabled : DEFAULT_SPEC.metaGridEnabled,
    titleMode: pickEnum(o.titleMode, titleModes, DEFAULT_SPEC.titleMode),
    docNoEnabled: typeof o.docNoEnabled === 'boolean' ? o.docNoEnabled : DEFAULT_SPEC.docNoEnabled,
    redheadEnabled: typeof o.redheadEnabled === 'boolean' ? o.redheadEnabled : DEFAULT_SPEC.redheadEnabled,
    redheadMetaMode: pickEnum(o.redheadMetaMode, metaModes, DEFAULT_SPEC.redheadMetaMode),
    h1Colon: typeof o.h1Colon === 'boolean' ? o.h1Colon : DEFAULT_SPEC.h1Colon,
    leaderHeadSuffix: typeof o.leaderHeadSuffix === 'string' ? o.leaderHeadSuffix.slice(0, 20) : DEFAULT_SPEC.leaderHeadSuffix,
    closingSectionTitle: typeof o.closingSectionTitle === 'string' ? o.closingSectionTitle.slice(0, 80) : DEFAULT_SPEC.closingSectionTitle,
    attendeeMode: pickEnum(o.attendeeMode, attModes, DEFAULT_SPEC.attendeeMode),
    attendeeLabels: Array.isArray(o.attendeeLabels)
      ? o.attendeeLabels.map((x) => String(x).trim().slice(0, 10)).filter(Boolean).slice(0, 6)
      : [],
    imprintMode: pickEnum(o.imprintMode, impModes, DEFAULT_SPEC.imprintMode),
  };
}

export function sanitizeLayout(input: unknown): MinutesLayoutSpec {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const m = (o.marginsCm && typeof o.marginsCm === 'object' ? o.marginsCm : {}) as Record<string, unknown>;
  const str = (v: unknown, def: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : def);
  return {
    bodyFont: str(o.bodyFont, DEFAULT_LAYOUT.bodyFont),
    bodySizePt: numIn(o.bodySizePt, 10, 26, DEFAULT_LAYOUT.bodySizePt),
    lineTwips: Math.round(numIn(o.lineTwips, 240, 1000, DEFAULT_LAYOUT.lineTwips)),
    titleFont: str(o.titleFont, DEFAULT_LAYOUT.titleFont),
    titleSizePt: numIn(o.titleSizePt, 14, 36, DEFAULT_LAYOUT.titleSizePt),
    h1Font: str(o.h1Font, DEFAULT_LAYOUT.h1Font),
    leadFont: str(o.leadFont, DEFAULT_LAYOUT.leadFont),
    itemTitleFont: str(o.itemTitleFont, DEFAULT_LAYOUT.itemTitleFont),
    kaiFont: str(o.kaiFont, DEFAULT_LAYOUT.kaiFont),
    redheadFont: str(o.redheadFont, DEFAULT_LAYOUT.redheadFont),
    redheadSizePt: numIn(o.redheadSizePt, 20, 72, DEFAULT_LAYOUT.redheadSizePt),
    redheadColor: typeof o.redheadColor === 'string' && /^[0-9A-Fa-f]{6}$/.test(o.redheadColor) ? o.redheadColor.toUpperCase() : DEFAULT_LAYOUT.redheadColor,
    marginsCm: {
      top: numIn(m.top, 1.5, 6, DEFAULT_LAYOUT.marginsCm.top),
      bottom: numIn(m.bottom, 1.5, 6, DEFAULT_LAYOUT.marginsCm.bottom),
      left: numIn(m.left, 1.5, 6, DEFAULT_LAYOUT.marginsCm.left),
      right: numIn(m.right, 1.5, 6, DEFAULT_LAYOUT.marginsCm.right),
    },
    pageNumberStyle: pickEnum(o.pageNumberStyle, ['dash', 'fullDash', 'emDash', 'none'] as const, DEFAULT_LAYOUT.pageNumberStyle),
  };
}

export function cnNum(n: number): string {
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
  if (n <= 10) return digits[n] ?? String(n);
  if (n < 20) return `十${digits[n - 10]}`;
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const rest = n % 10;
    return `${digits[tens]}十${rest ? digits[rest] : ''}`;
  }
  return String(n);
}

export function itemPrefix(n: number, style: ItemNumberStyle): string {
  if (style === 'dot') return `${n}.`;
  if (style === 'dun') return `${n}、`;
  if (style === 'parenCn') return `（${cnNum(n)}）`;
  return '';
}

/** Strip leading Chinese or Arabic numbering that AI/user may accidentally include. */
export function stripH1Prefix(s: string): string {
  return s.replace(/^[一二三四五六七八九十百]+\s*[、.．]\s*/, '').trim();
}

export function stripItemPrefix(s: string): string {
  return s.replace(/^\d+\s*[.、．]\s*/, '').replace(/^[（(][一二三四五六七八九十\d]+[）)]\s*/, '').trim();
}

export interface DecoratedBlock extends MinutesBlock {
  numLabel: string;
  plainText: string;
}

export function blockBodyText(b: MinutesBlock): string {
  if (b.kind === 'item') {
    const h = (b.heading ?? '').trim();
    const t = (b.text ?? '').trim();
    if (h && t && !h.endsWith('。')) return `${h}。${t}`;
    return `${h}${t}`;
  }
  if (b.kind === 'paragraph') {
    const h = (b.heading ?? '').trim();
    const t = (b.text ?? '').trim();
    if (h && t) return /[：:。！？]$/.test(h) ? `${h}${t}` : `${h}：${t}`;
    return t || h;
  }
  if (b.kind === 'attendees' || b.kind === 'closingNote') {
    const l = (b.label ?? '').trim();
    const t = (b.text ?? '').trim();
    return l && !t.startsWith(l) ? `${l}：${t}` : t || l;
  }
  if (b.kind === 'imprint' || b.kind === 'redheadMeta') {
    if (b.text?.trim()) return b.text.trim();
    return `${(b.left ?? '').trim()}    ${(b.right ?? '').trim()}`.trim();
  }
  if (b.kind === 'meta' && b.metaItems) {
    return b.metaItems.map((it) => `${it.label}：${it.value}`).join('  ');
  }
  return (b.text ?? '').trim();
}

/** Assign deterministic numbering so 1. and 1、 never mix and group items always restart from 1. */
export function decorateBlocks(doc: MinutesDoc, spec: MinutesTemplateSpec): DecoratedBlock[] {
  let h1Counter = 0;
  let itemCounter = 0;
  return doc.blocks.map((b) => {
    let numLabel = '';
    if (b.kind === 'h1') {
      h1Counter += 1;
      numLabel = `${cnNum(h1Counter)}、`;
      itemCounter = 0;
    } else if (b.kind === 'item') {
      itemCounter += 1;
      numLabel = itemPrefix(itemCounter, spec.itemNumber);
    } else if (['speakerHead', 'lead', 'title', 'docNo', 'redhead', 'closingNote', 'subtitle', 'meta'].includes(b.kind)) {
      itemCounter = 0;
    }

    let plain = blockBodyText(b);
    if (b.kind === 'h1') {
      plain = stripH1Prefix(b.text ?? '') || '未命名部分';
      if (spec.h1Colon && !/[：:]$/.test(plain)) plain += '：';
      plain = `${cnNum(h1Counter)}、${plain}`;
    } else if (b.kind === 'item') {
      plain = `${numLabel}${plain}`;
    }
    return { ...b, numLabel, plainText: plain };
  });
}

function escMd(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n+/g, '<br>');
}

export function docToMarkdown(doc: MinutesDoc, spec: MinutesTemplateSpec): string {
  const lines: string[] = [];
  const wantTitle = spec.titleMode === 'titleOnly' || spec.titleMode === 'docNoTitle';
  const decorated = decorateBlocks({ ...doc, blocks: doc.blocks.filter((b) => !HEADER_KINDS.has(b.kind)) }, spec);
  for (const b of decorated) {
    switch (b.kind) {
      case 'redhead':
        lines.push(`**${b.plainText}**`);
        break;
      case 'redheadMeta':
      case 'imprint':
        lines.push(b.left || b.right ? `${b.left ?? ''}　　${b.right ?? ''}` : b.plainText);
        break;
      case 'title':
        // rendered above via doc.title when applicable
        break;
      case 'docNo':
      case 'subtitle':
        lines.push(b.plainText);
        break;
      case 'meta':
        if (b.metaItems) lines.push(b.metaItems.map((it) => `**${it.label}**：${it.value || '—'}`).join('  \n'));
        break;
      case 'h1':
        lines.push(`## ${b.plainText}`);
        break;
      case 'speakerHead':
        lines.push(`### ${b.plainText}`);
        break;
      case 'item': {
        const head = (b.heading ?? '').trim();
        if (head) lines.push(`**${b.numLabel}${head}**${(b.text ?? '').trim()}`);
        else lines.push(b.plainText);
        break;
      }
      case 'paragraph':
      case 'lead':
      case 'attendees':
      case 'closingNote': {
        const head = (b.heading ?? '').trim();
        if (b.kind === 'paragraph' && head) {
          const sep = /[：:。！？]$/.test(head) ? '' : '：';
          lines.push(`**${head}**${sep}${(b.text ?? '').trim()}`);
        } else {
          lines.push(b.plainText);
        }
        break;
      }
      case 'table': {
        const headers = b.headers ?? [];
        if (!headers.length) break;
        lines.push(
          [`| ${headers.map(escMd).join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...(b.rows ?? []).map((r) => `| ${r.map(escMd).join(' | ')} |`)].join('\n'),
        );
        break;
      }
    }
  }
  const headLines: string[] = [];
  if (spec.redheadEnabled && (doc.redheadTitle || '')) headLines.push(`# ${doc.redheadTitle}`);
  if (doc.docNo && (spec.docNoEnabled || (spec.redheadEnabled && spec.redheadMetaMode === 'docNoCenter'))) headLines.push(doc.docNo);
  if (wantTitle && doc.title) headLines.push(`# ${doc.title}`);
  return [...headLines, ...lines.filter((l) => l !== '')].join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

export function plainTextOfDoc(doc: MinutesDoc, spec: MinutesTemplateSpec): string {
  return decorateBlocks(doc, spec)
    .filter((b) => b.kind !== 'table')
    .map((b) => b.plainText)
    .filter(Boolean)
    .join('\n');
}

function cleanStr(v: unknown, maxLen: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  return v.replace(/\r\n/g, '\n').slice(0, maxLen);
}

const HEADER_KINDS = new Set<MinutesBlockKind>(['redhead', 'redheadMeta', 'docNo', 'title']);

export function sanitizeMinutesDoc(input: unknown, baseTitle = '会议纪要'): MinutesDoc {
  const obj = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const title = (typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : baseTitle).slice(0, 150);
  const docNo = typeof obj.docNo === 'string' ? obj.docNo.slice(0, 40) : undefined;
  const redheadTitle = typeof obj.redheadTitle === 'string' ? obj.redheadTitle.slice(0, 80) : undefined;
  const rawBlocks = Array.isArray(obj.blocks) ? obj.blocks.filter((b) => !(b && typeof b === 'object' && HEADER_KINDS.has((b as MinutesBlock).kind))).slice(0, 600) : [];
  const blocks: MinutesBlock[] = [];
  rawBlocks.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const r = raw as Record<string, unknown>;
    const kind = pickEnum(r.kind, BLOCK_KINDS, 'paragraph');
    const b: MinutesBlock = {
      id: typeof r.id === 'string' && r.id.trim() ? r.id.slice(0, 40) : `b${idx + 1}`,
      kind,
    };
    const text = cleanStr(r.text, kind === 'lead' || kind === 'paragraph' ? 12000 : 8000);
    if (text !== undefined) b.text = text;
    const heading = cleanStr(r.heading, 300);
    if (heading !== undefined) b.heading = heading;
    const label = cleanStr(r.label, 20);
    if (label !== undefined) b.label = label;
    const left = cleanStr(r.left, 200);
    if (left !== undefined) b.left = left;
    const right = cleanStr(r.right, 200);
    if (right !== undefined) b.right = right;
    if (r.align === 'left' || r.align === 'center' || r.align === 'both' || r.align === 'right') b.align = r.align;
    if (r.noIndent === true) b.noIndent = true;
    if (Array.isArray(r.refs)) {
      b.refs = [...new Set(r.refs.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 30);
    }
    if (kind === 'meta' && Array.isArray(r.metaItems)) {
      b.metaItems = r.metaItems.slice(0, 12).map((it) => {
        const m = (it ?? {}) as Record<string, unknown>;
        return { label: String(m.label ?? '').slice(0, 20), value: String(m.value ?? '').slice(0, 200) };
      });
    }
    if (kind === 'table') {
      b.headers = Array.isArray(r.headers) ? r.headers.slice(0, 8).map((x) => String(x).slice(0, 50)) : [];
      b.rows = Array.isArray(r.rows)
        ? r.rows.slice(0, 80).map((row) => (Array.isArray(row) ? row.slice(0, 8).map((x) => String(x ?? '').slice(0, 1000)) : []))
        : [];
      b.widths = Array.isArray(r.widths) ? r.widths.slice(0, 8).map((n) => Math.max(300, Number(n) || 1500)) : undefined;
    }
    blocks.push(b);
  });
  return { title, ...(docNo !== undefined ? { docNo } : {}), ...(redheadTitle !== undefined ? { redheadTitle } : {}), blocks };
}

interface LegacyTopic { heading: string; summary: string; keyPoints: string[]; segmentSeqs?: number[] }
interface LegacyDecision { seq: number; title: string; requirement: string; ownerName: string; dueDate: string; acceptanceCriteria: string[]; segmentSeqs?: number[] }

/** Convert v3 fixed-schema minutes content into the unified paragraph flow so old records stay editable/exportable. */
export function legacyContentToDoc(content: Record<string, unknown>): MinutesDoc {
  const title = String(content.title || '会议纪要');
  const blocks: MinutesBlock[] = [
    { id: 'legacy-title', kind: 'title', text: title, align: 'center' },
    {
      id: 'legacy-meta',
      kind: 'meta',
      metaItems: [
        { label: '会议时间', value: String(content.meetingTime || '—') },
        { label: '会议地点', value: String(content.location || '—') },
        { label: '主 持 人', value: String(content.host || '—') },
        { label: '参会人员', value: String(content.attendees || '—') },
        { label: '记 录 人', value: String(content.recorder || '—') },
      ],
    },
  ];
  const firstTitleIdx = blocks.findIndex((b) => b.kind === 'title');
  if (firstTitleIdx >= 0) blocks.splice(firstTitleIdx, 1); // title rendered from doc.title + spec.titleMode
  if (content.overview) blocks.push({ id: 'legacy-ov', kind: 'lead', text: String(content.overview) });
  const topics = Array.isArray(content.topics) ? (content.topics as LegacyTopic[]) : [];
  if (topics.length) blocks.push({ id: 'legacy-h-topics', kind: 'h1', text: '讨论要点' });
  topics.forEach((t, i) => {
    blocks.push({ id: `legacy-t${i}`, kind: 'item', heading: `${t.heading}。`, text: [t.summary, ...(t.keyPoints ?? [])].filter(Boolean).join(''), refs: t.segmentSeqs ?? [] });
  });
  const decisions = Array.isArray(content.decisions) ? (content.decisions as LegacyDecision[]) : [];
  if (decisions.length) {
    blocks.push({ id: 'legacy-h-dec', kind: 'h1', text: '议定事项与责任分工' });
    blocks.push({
      id: 'legacy-tbl',
      kind: 'table',
      headers: ['序号', '议定事项及要求', '责任人', '完成时限', '验收标准'],
      rows: decisions.map((d, i) => [
        String(i + 1),
        [d.title, d.requirement].filter(Boolean).join('：'),
        d.ownerName || '待定',
        d.dueDate || '待定',
        (d.acceptanceCriteria ?? []).join('、') || '按会议要求执行',
      ]),
      widths: [620, 3250, 1250, 1425, 2300],
    });
  }
  const notes = Array.isArray(content.otherNotes) ? (content.otherNotes as string[]) : [];
  if (notes.length) {
    blocks.push({ id: 'legacy-h-note', kind: 'h1', text: '其他事项' });
    notes.forEach((n, i) => blocks.push({ id: `legacy-n${i}`, kind: 'paragraph', text: String(n) }));
  }
  return { title, blocks };
}
