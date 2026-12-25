import { unzipSync, zipSync } from 'fflate';
import { BadFileError } from './fileerrors.ts';
import { badRequest } from './errors.ts';
import { convertOfficeToDocx } from './office-convert.ts';
import {
  DEFAULT_LAYOUT,
  decorateBlocks,
  stripH1Prefix,
  type MinutesDoc,
  type MinutesLayoutSpec,
  type MinutesTemplateSpec,
} from './minutes-doc.ts';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

export function escXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

interface TopNode {
  tag: string;
  xml: string;
  start: number;
  end: number;
}

/** Split an XML fragment into its immediate child elements using tag-depth tracking (safe for nested w:p inside textboxes). */
export function topLevelElements(xml: string): TopNode[] {
  const out: TopNode[] = [];
  let depth = 0;
  let i = 0;
  let currentStart = -1;
  let currentTag = '';
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) break;
    if (xml.startsWith('<!--', lt)) {
      const endC = xml.indexOf('-->', lt + 4);
      i = endC < 0 ? len : endC + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const endC = xml.indexOf(']]>', lt + 9);
      i = endC < 0 ? len : endC + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const endP = xml.indexOf('?>', lt + 2);
      i = endP < 0 ? len : endP + 2;
      continue;
    }
    // Find closing '>' outside quotes
    let j = lt + 1;
    let quote = '';
    while (j < len) {
      const ch = xml[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      j++;
    }
    if (j >= len) break;
    const rawTag = xml.slice(lt, j + 1);
    const inner = rawTag.slice(1, -1).trim();
    if (inner.startsWith('!')) {
      i = j + 1;
      continue;
    }
    const isClose = inner.startsWith('/');
    const selfClose = inner.endsWith('/');
    const name = (isClose ? inner.slice(1) : inner).split(/\s+/)[0];

    if (isClose) {
      depth = Math.max(0, depth - 1);
      if (depth === 0 && currentStart >= 0) {
        out.push({ tag: currentTag, xml: xml.slice(currentStart, j + 1), start: currentStart, end: j + 1 });
        currentStart = -1;
      }
    } else if (selfClose) {
      if (depth === 0) {
        out.push({ tag: name, xml: rawTag, start: lt, end: j + 1 });
      }
    } else {
      if (depth === 0) {
        currentStart = lt;
        currentTag = name;
      }
      depth += 1;
    }
    i = j + 1;
  }
  return out;
}

/** Remove all complete blocks of a given tag name (handles nesting via depth). */
export function removeTagBlocks(xml: string, tagName: string): string {
  let result = '';
  let pos = 0;
  const openRe = new RegExp(`<${tagName}(\\s[^>]*)?>|<${tagName}(\\s[^>]*)?/>`, 'g');
  const closeTag = `</${tagName}>`;
  while (true) {
    openRe.lastIndex = pos;
    const m = openRe.exec(xml);
    if (!m) {
      result += xml.slice(pos);
      break;
    }
    result += xml.slice(pos, m.index);
    if (m[2] !== undefined || m[0].endsWith('/>')) {
      pos = m.index + m[0].length;
      continue;
    }
    // find matching close with depth
    let depth = 1;
    let scan = m.index + m[0].length;
    const tagRe = new RegExp(`<${tagName}(\\s[^>]*)?\\/?>|</${tagName}>`, 'g');
    tagRe.lastIndex = scan;
    let tm: RegExpExecArray | null;
    let endPos = -1;
    while ((tm = tagRe.exec(xml)) !== null) {
      const tok = tm[0];
      if (tok.startsWith('</')) {
        depth -= 1;
        if (depth === 0) {
          endPos = tm.index + tok.length;
          break;
        }
      } else if (!tok.endsWith('/>')) {
        depth += 1;
      }
      scan = tagRe.lastIndex;
    }
    if (endPos < 0) {
      result += xml.slice(m.index);
      return result;
    }
    pos = endPos;
  }
  return result;
}

function stripFallback(xml: string): string {
  return removeTagBlocks(xml, 'mc:Fallback');
}

export function extractNodeText(xml: string): string {
  const clean = stripFallback(xml).replace(/<w:tab\s*\/>/g, '    ').replace(/<w:(?:br|cr)[^>]*\/>/g, '\n');
  let out = '';
  const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) out += decodeXml(m[1]);
  return out.replace(/\r/g, '').trim();
}

function innerOf(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(xml);
  return m ? m[1] : '';
}

function attrVal(tagXml: string, tagName: string, attr: string): string {
  const re = new RegExp(`<${tagName}\\b[^>]*\\b${attr}="([^"]*)"`);
  const m = re.exec(tagXml);
  return m ? m[1] : '';
}

function hasTag(pPr: string, tag: string): boolean {
  return new RegExp(`<${tag}[\\s/>]`).test(pPr);
}

export interface RunInfo {
  text: string;
  font: string;
  sizePt: number;
  bold: boolean;
  color: string;
}

export interface ParaInfo {
  xml: string;
  text: string;
  pPr: string;
  align: string;
  font: string;
  sizePt: number;
  bold: boolean;
  color: string;
  lineTwips: number;
  indentTwips: number;
  firstLineChars: number;
  hasRedBorder: boolean;
  hasBorder: boolean;
  hasPict: boolean;
  isPageField: boolean;
  runs: RunInfo[];
}

function firstRPr(pXml: string): string {
  const clean = stripFallback(pXml);
  const re = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    if (!extractNodeText(m[1])) continue;
    const rPr = innerOf(m[1], 'w:rPr');
    if (rPr) return rPr;
  }
  return '';
}

function mostCommonLocal(m: Map<number, number>, def: number): number {
  let best = def;
  let bestC = -1;
  for (const [k, c] of m.entries()) {
    if (c > bestC) {
      bestC = c;
      best = k;
    }
  }
  return best;
}

function analyzePara(xml: string): ParaInfo {
  const clean = stripFallback(xml);
  const pPr = innerOf(clean, 'w:pPr');
  const text = extractNodeText(clean);
  const align = attrVal(pPr, 'w:jc', 'w:val');
  const rPr = firstRPr(clean);
  let font = attrVal(rPr, 'w:rFonts', 'w:eastAsia') || attrVal(pPr, 'w:rFonts', 'w:eastAsia');
  if (!font) {
    const rf = /<w:rFonts\b[^>]*\/>/.exec(rPr)?.[0] ?? '';
    font = attrVal(rf, 'w:rFonts', 'w:ascii');
  }
  const sz = Number(attrVal(rPr, 'w:sz', 'w:val') || attrVal(pPr, 'w:sz', 'w:val'));
  const sizePt = sz > 0 ? sz / 2 : 16;
  const bold = /<w:b(?:\s*\/?|\s[^>]*(?<!w:val="0")\/?)>/.test(rPr) && !/w:val="(?:0|false)"/.test(rPr);
  const color = attrVal(rPr, 'w:color', 'w:val').toUpperCase();
  const line = Number(attrVal(pPr, 'w:spacing', 'w:line'));
  const indXml = /<w:ind\b[^>]*>/.exec(pPr)?.[0] ?? '';
  const indentTwips = Number(attrVal(indXml, 'w:ind', 'w:firstLine') || 0);
  const firstLineChars = Number(attrVal(indXml, 'w:ind', 'w:firstLineChars') || 0);
  const pBdr = innerOf(pPr, 'w:pBdr');
  const hasBorder = /<w:(?:top|bottom)\b[^>]*w:val="(?!nil|none)[^"]*"/.test(pBdr);
  const hasRedBorder = hasBorder && /w:color="(?:FF0000|C00000|ff0000|c00000)"/.test(pBdr);
  const isPageField = /<w:instrText[^>]*>[^<]*PAGE/.test(clean) || /^[-－—\s]*\d+\s*[-－—\s]*$/.test(text);

  const runs: RunInfo[] = [];
  const runRe = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g;
  let rm: RegExpExecArray | null;
  while ((rm = runRe.exec(clean)) !== null) {
    const rText = extractNodeText(rm[1]);
    if (!rText) continue;
    const rr = innerOf(rm[1], 'w:rPr');
    let rf = attrVal(rr, 'w:rFonts', 'w:eastAsia');
    if (!rf) rf = font;
    const rsz = Number(attrVal(rr, 'w:sz', 'w:val'));
    runs.push({
      text: rText,
      font: rf || '仿宋_GB2312',
      sizePt: rsz > 0 ? rsz / 2 : sizePt,
      bold: /<w:b(?:\s*\/?|\s[^>]*\/?)>/.test(rr) && !/w:val="(?:0|false)"/.test(rr),
      color: attrVal(rr, 'w:color', 'w:val').toUpperCase(),
    });
    if (runs.length >= 20) break;
  }

  return {
    xml,
    text,
    pPr,
    align,
    font: font || '仿宋_GB2312',
    sizePt,
    bold,
    color,
    lineTwips: line > 0 ? line : 560,
    indentTwips,
    firstLineChars,
    hasRedBorder,
    hasBorder,
    hasPict: hasTag(clean, 'w:pict') || hasTag(clean, 'w:drawing') || /<mc:AlternateContent[\s>]/.test(xml),
    isPageField,
    runs,
  };
}

function findBodyXml(documentXml: string): { inner: string; sectPrXml: string; bodyOpenTag: string; prefix: string; suffix: string } {
  const bodyOpenMatch = /<w:body(?:\s[^>]*)?>/.exec(documentXml);
  if (!bodyOpenMatch) throw new BadFileError('DOCX 缺少 w:body 节点');
  const closeIdx = documentXml.lastIndexOf('</w:body>');
  if (closeIdx < 0) throw new BadFileError('DOCX 正文结构不完整');
  const inner = documentXml.slice(bodyOpenMatch.index + bodyOpenMatch[0].length, closeIdx);
  const sectNodes = topLevelElements(inner).filter((n) => n.tag === 'w:sectPr');
  const sectPrXml = sectNodes.length ? sectNodes[sectNodes.length - 1].xml : '';
  return {
    inner,
    sectPrXml,
    bodyOpenTag: bodyOpenMatch[0],
    prefix: documentXml.slice(0, bodyOpenMatch.index) + bodyOpenMatch[0],
    suffix: '</w:body></w:document>',
  };
}

export interface MasterAnalysis {
  layout: MinutesLayoutSpec;
  paragraphs: string[]; // non-empty clean paragraphs for text extraction
  paraInfos: ParaInfo[];
  hasRedhead: boolean;
  redheadText: string;
  masterBuffer: Buffer;
}

/** Accept .docx / .doc / .wps / .txt; normalize Word formats to .docx and analyze layout & structure. */
export async function readTemplateSource(
  filename: string,
  buffer: Buffer,
): Promise<{ text: string; paragraphs: string[]; layout: MinutesLayoutSpec; hasRedhead: boolean; redheadText: string; masterDocx: Buffer | null }> {
  const ext = (filename.toLowerCase().split('.').pop() ?? '').trim();
  if (ext === 'txt' || ext === 'md' || ext === '') {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const paragraphs = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (!paragraphs.length) throw badRequest('文件内容为空');
    return {
      text: paragraphs.join('\n').slice(0, 40000),
      paragraphs: paragraphs.slice(0, 300),
      layout: { ...DEFAULT_LAYOUT, redheadSizePt: 30 },
      hasRedhead: false,
      redheadText: '',
      masterDocx: null,
    };
  }
  if (!['docx', 'doc', 'wps'].includes(ext)) {
    throw badRequest('纪要模板/样例仅支持 .docx、.doc、.wps、.txt 格式');
  }
  if (buffer.length > 10 * 1024 * 1024) throw badRequest('模板文件不能超过 10MB');
  let docxBuf = buffer;
  if (ext !== 'docx') {
    docxBuf = convertOfficeToDocx(filename, buffer);
  } else {
    if (!(buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b)) throw badRequest('DOCX 文件格式无效');
  }
  const info = analyzeMasterDocx(docxBuf);
  return {
    text: info.paragraphs.join('\n').slice(0, 40000),
    paragraphs: info.paragraphs,
    layout: info.layout,
    hasRedhead: info.hasRedhead,
    redheadText: info.redheadText,
    masterDocx: docxBuf,
  };
}

export function analyzeMasterDocx(buffer: Buffer): MasterAnalysis {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new BadFileError('DOCX 文件损坏或不是有效的 DOCX');
  }
  const entry = files['word/document.xml'];
  if (!entry) throw new BadFileError('DOCX 中缺少正文文档');
  const documentXml = new TextDecoder('utf-8').decode(entry);
  const body = findBodyXml(documentXml);
  const nodes = topLevelElements(body.inner);
  const paraInfos: ParaInfo[] = [];
  for (const n of nodes) {
    if (n.tag !== 'w:p') continue;
    const info = analyzePara(n.xml);
    if (info.isPageField) continue;
    if (!info.text && !info.hasRedBorder && !info.hasPict) continue;
    paraInfos.push(info);
  }
  const textParas = paraInfos.filter((p) => p.text);
  const paragraphs = textParas.map((p) => p.text);

  // Infer layout: weight by character count of non-bold body runs so short kaiti topic-sentence runs don't skew body font
  const bodyFontCounts = new Map<string, number>();
  const sizeCounts = new Map<number, number>();
  const lineCounts = new Map<number, number>();
  let lineTwips = 560;
  for (const p of textParas) {
    if (p.sizePt >= 11 && p.sizePt <= 18) {
      const bodyRuns = p.runs.filter((r) => !r.bold);
      if (bodyRuns.length) {
        for (const r of bodyRuns) {
          bodyFontCounts.set(r.font, (bodyFontCounts.get(r.font) ?? 0) + r.text.length);
          sizeCounts.set(r.sizePt, (sizeCounts.get(r.sizePt) ?? 0) + r.text.length);
        }
      } else {
        bodyFontCounts.set(p.font, (bodyFontCounts.get(p.font) ?? 0) + p.text.length);
        sizeCounts.set(p.sizePt, (sizeCounts.get(p.sizePt) ?? 0) + p.text.length);
      }
      if (p.lineTwips >= 280 && p.lineTwips <= 900) lineCounts.set(p.lineTwips, (lineCounts.get(p.lineTwips) ?? 0) + p.text.length);
    }
  }
  if (lineCounts.size) lineTwips = Number(mostCommonLocal(lineCounts, 560));
  const mostCommon = (m: Map<string, number> | Map<number, number>, def: string | number) => {
    let best: string | number = def;
    let bestC = -1;
    for (const [k, c] of m.entries()) {
      if (c > bestC) {
        bestC = c;
        best = k;
      }
    }
    return best;
  };
  const bodyFont = String(mostCommon(bodyFontCounts, '仿宋_GB2312'));
  const bodySizePt = Number(mostCommon(sizeCounts, 16));

  const h1Para = textParas.find((p) => /^[一二三四五六七八九十]+、/.test(p.text));
  const h1Font = h1Para ? h1Para.font : '黑体';
  const leadPara = textParas.find((p) => p.runs.length >= 2 && p.runs[0].font.includes('黑体') && /[:：]/.test(p.runs[0].text));
  const leadFont = leadPara && leadPara.runs[0] ? leadPara.runs[0].font : '黑体';
  const itemTitlePara = textParas.find((p) => /^\d+[.、．]/.test(p.text) && p.runs.length >= 2 && (p.runs[1].bold || p.runs[1].font !== p.font));
  const kaiFont = itemTitlePara ? itemTitlePara.runs[1].font : '楷体_GB2312';

  const redheadPara =
    textParas.find((p) => (p.color === 'FF0000' || p.color === 'C00000') || (p.sizePt >= 28 && p.font.includes('小标宋')) || (p.text.length <= 40 && p.text.includes('纪要') && p.sizePt >= 22)) ||
    textParas.find((p) => p.hasPict && p.text.includes('纪要') && p.text.length <= 60);
  const hasRedhead = Boolean(redheadPara || textParas.some((p) => p.hasRedBorder) || paraInfos.some((p) => p.hasRedBorder));
  const cleanRhText = (s: string) => {
    let t = s.replace(/\s+/g, '');
    // Textboxes with AlternateContent often yield duplicated adjacent strings
    if (t.length % 2 === 0 && t.slice(0, t.length / 2) === t.slice(t.length / 2)) t = t.slice(0, t.length / 2);
    return t;
  };
  const redheadText = redheadPara ? cleanRhText(redheadPara.text) : '';

  const titlePara = textParas.find((p) => (p.font.includes('小标宋') || p.font.includes('华文中宋') || p.sizePt >= 20) && p.align === 'center' && p !== redheadPara);

  // Margins from sectPr
  const marginsCm = { top: 3.7, bottom: 3.5, left: 2.8, right: 2.6 };
  if (body.sectPrXml) {
    const pgMarTag = /<w:pgMar\b[^>]*\/?>/.exec(body.sectPrXml)?.[0] ?? '';
    const toCm = (attr: string, def: number) => {
      const v = Number(attrVal(pgMarTag, 'w:pgMar', attr));
      return v > 0 ? Math.round((v / 567) * 100) / 100 : def;
    };
    marginsCm.top = toCm('w:top', marginsCm.top);
    marginsCm.bottom = toCm('w:bottom', marginsCm.bottom);
    marginsCm.left = toCm('w:left', marginsCm.left);
    marginsCm.right = toCm('w:right', marginsCm.right);
  }

  return {
    layout: {
      ...DEFAULT_LAYOUT,
      bodyFont,
      bodySizePt,
      lineTwips: lineTwips || 560,
      titleFont: titlePara?.font || DEFAULT_LAYOUT.titleFont,
      titleSizePt: titlePara?.sizePt && titlePara.sizePt >= 16 ? titlePara.sizePt : 22,
      h1Font: h1Font || '黑体',
      leadFont: leadFont || '黑体',
      itemTitleFont: '黑体',
      kaiFont: kaiFont && kaiFont !== bodyFont ? kaiFont : '楷体_GB2312',
      redheadFont: redheadPara?.font || DEFAULT_LAYOUT.redheadFont,
      redheadSizePt: redheadPara && redheadPara.sizePt <= 40 ? redheadPara.sizePt : 30,
      redheadColor: redheadPara?.color === 'C00000' ? 'C00000' : 'FF0000',
      marginsCm,
    },
    paragraphs,
    paraInfos,
    hasRedhead,
    redheadText,
    masterBuffer: buffer,
  };
}

// ---------- Paragraph XML builder (supports multiple font runs in a single paragraph) ----------

interface RunSpec {
  text: string;
  font: string;
  sizePt: number;
  bold?: boolean;
  color?: string;
}

function runXml(r: RunSpec): string {
  const sz = Math.round(r.sizePt * 2);
  const b = r.bold ? '<w:b/><w:bCs/>' : '';
  const c = r.color ? `<w:color w:val="${escXml(r.color)}"/>` : '';
  return (
    `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${escXml(r.font)}"/>` +
    `${b}${c}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${escXml(r.text)}</w:t></w:r>`
  );
}

interface ParaOpts {
  align?: string;
  indentChars?: number; // 200 = 2 chars
  sizePt?: number; // for twips calculation of firstLine
  lineTwips?: number;
  before?: number;
  after?: number;
  keepNext?: boolean;
  borderBottom?: { color: string; sz: number; space?: number };
  borderTop?: { color: string; sz: number; space?: number };
  rightTabTwips?: number;
  basePPr?: string; // inner XML of a template's sample w:pPr to inherit extra spacing/pBdr
}

function cleanBasePPr(inner: string): string {
  if (!inner) return '';
  return inner
    .replace(/<w:(?:jc|spacing|ind|rPr|numPr|tabs|pBdr|keepNext|keepLines)\b[^>]*\/>/g, '')
    .replace(/<w:(?:jc|spacing|ind|rPr|numPr|tabs|pBdr|keepNext|keepLines)\b[^>]*>[\s\S]*?<\/w:(?:jc|spacing|ind|rPr|numPr|tabs|pBdr|keepNext|keepLines)>/g, '');
}

function pXml(runs: RunSpec[] | string, opts: ParaOpts = {}): string {
  const sizePt = opts.sizePt ?? 16;
  const parts: string[] = [];
  if (opts.keepNext) parts.push('<w:keepNext/>');
  parts.push(`<w:spacing w:before="${opts.before ?? 0}" w:after="${opts.after ?? 0}" w:line="${opts.lineTwips ?? 560}" w:lineRule="exact"/>`);
  if (opts.indentChars !== undefined && opts.indentChars > 0) {
    const firstLine = Math.round(sizePt * 20 * (opts.indentChars / 100));
    parts.push(`<w:ind w:firstLine="${firstLine}" w:firstLineChars="${opts.indentChars}"/>`);
  }
  if (opts.rightTabTwips) parts.push(`<w:tabs><w:tab w:val="right" w:pos="${opts.rightTabTwips}"/></w:tabs>`);
  if (opts.borderTop || opts.borderBottom) {
    const t = opts.borderTop
      ? `<w:top w:val="single" w:sz="${opts.borderTop.sz}" w:space="${opts.borderTop.space ?? 4}" w:color="${opts.borderTop.color}"/>`
      : '';
    const b = opts.borderBottom
      ? `<w:bottom w:val="single" w:sz="${opts.borderBottom.sz}" w:space="${opts.borderBottom.space ?? 4}" w:color="${opts.borderBottom.color}"/>`
      : '';
    parts.push(`<w:pBdr>${t}${b}</w:pBdr>`);
  }
  const align = opts.align ?? 'both';
  parts.push(`<w:jc w:val="${align}"/>`);

  let runsContent: string;
  if (typeof runs === 'string') {
    runsContent = runs;
  } else {
    runsContent = runs
      .filter((r) => r.text)
      .map((r) => {
        // Allow literal '\t' inside run to produce a real Word tab character (for imprint left/right alignment)
        const segs = r.text.split('\t');
        return segs.map((s, i) => `${i > 0 ? '<w:r><w:tab/></w:r>' : ''}${s ? runXml({ ...r, text: s }) : ''}`).join('');
      })
      .join('');
  }
  const base = cleanBasePPr(opts.basePPr ?? '');
  return `<w:p><w:pPr>${base}${parts.join('')}</w:pPr>${runsContent}</w:p>`;
}

function pXmlFromSample(runs: RunSpec[], samplePPrInner: string | undefined, opts: ParaOpts): string {
  // Inherit original indentation/spacing details only when present, while keeping explicit run fonts deterministic
  return pXml(runs, { ...opts, basePPr: samplePPrInner });
}

function tableXml(headers: string[], rows: string[][], widths: number[] | undefined, layout: MinutesLayoutSpec): string {
  const nCols = headers.length || 1;
  const w = widths && widths.length === nCols ? widths : Array.from({ length: nCols }, () => Math.floor(8800 / nCols));
  const total = w.reduce((a, b) => a + b, 0);
  const borders =
    '<w:tblBorders>' +
    ['top', 'left', 'bottom', 'right', 'insideH', 'insideV']
      .map((k) => `<w:${k} w:val="single" w:sz="6" w:space="0" w:color="000000"/>`)
      .join('') +
    '</w:tblBorders>';
  const cell = (text: string, width: number, head: boolean) => {
    const lines = (text || '—').split(/\n+/).filter(Boolean);
    const paras = (lines.length ? lines : ['—'])
      .map((ln) =>
        pXml([{ text: ln, font: head ? layout.h1Font : layout.bodyFont, sizePt: 12, bold: head }], {
          align: head ? 'center' : 'left',
          lineTwips: 320,
          sizePt: 12,
          basePPr: '<w:pBdr/>',
        }),
      )
      .join('');
    const shd = head ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : '';
    return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shd}<w:vAlign w:val="center"/></w:tcPr>${paras}</w:tc>`;
  };
  const headRow = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headers.map((h, i) => cell(h, w[i], true)).join('')}</w:tr>`;
  const bodyRows = rows.map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${w.map((ww, i) => cell(r[i] ?? '', ww, false)).join('')}</w:tr>`).join('');
  const grid = w.map((ww) => `<w:gridCol w:w="${ww}"/>`).join('');
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${total}" w:type="dxa"/><w:jc w:val="center"/>${borders}<w:tblLayout w:type="fixed"/></w:tblPr>` +
    `<w:tblGrid>${grid}</w:tblGrid>${headRow}${bodyRows}</w:tbl>` +
    pXml([{ text: '', font: layout.bodyFont, sizePt: 8 }], { lineTwips: 160, sizePt: 8 })
  );
}

export interface RenderContext {
  orgName: string;
  docNoText: string; // e.g. "〔2026〕  号" or ''
  redheadTitle: string; // redhead text (or preset master text)
  meetingDateYmd: string; // e.g. "2026年12月24日"
  issueDept: string; // e.g. "公司综合办公室"
}

function imprintParts(rightKind: MinutesTemplateSpec['imprintMode'], ctx: RenderContext): { left: string; right: string } {
  const left = ctx.issueDept || `${ctx.orgName}综合管理部`;
  const right = ctx.meetingDateYmd ? `${ctx.meetingDateYmd}${rightKind === 'deptDateYinfa' ? '印发' : ''}` : '';
  return { left, right };
}

const HEADER_SKIP = new Set<string>(['redhead', 'redheadMeta', 'docNo', 'title']);

interface ParaSamples {
  lead?: string;
  title?: string;
  item?: string;
  docNo?: string;
  meta?: string;
  imprint?: string;
}

function docNoValue(doc: MinutesDoc, ctx: RenderContext): string {
  const year = (ctx.meetingDateYmd.match(/^(\d{4})年/)?.[1]) || String(new Date().getFullYear());
  return doc.docNo?.trim() || ctx.docNoText || `〔${year}〕  号`;
}

function renderDocNoLine(doc: MinutesDoc, spec: MinutesTemplateSpec, layout: MinutesLayoutSpec, ctx: RenderContext, samples: ParaSamples, withRedLine: boolean): string {
  return pXmlFromSample(
    [{ text: docNoValue(doc, ctx), font: layout.bodyFont, sizePt: layout.bodySizePt }],
    samples.docNo,
    {
      align: 'center',
      lineTwips: layout.lineTwips,
      sizePt: layout.bodySizePt,
      after: withRedLine ? 80 : 120,
      borderBottom: withRedLine ? { color: layout.redheadColor, sz: 24, space: 8 } : undefined,
    },
  );
}

function renderRedheadMetaLine(layout: MinutesLayoutSpec, ctx: RenderContext, mode: MinutesTemplateSpec['redheadMetaMode']): string {
  const bs = layout.bodySizePt;
  const contentWidthTwips = Math.round(11906 - (layout.marginsCm.left + layout.marginsCm.right) * 567);
  const opts: ParaOpts = {
    align: mode === 'leftDeptRightDate' ? 'left' : 'center',
    lineTwips: layout.lineTwips,
    sizePt: bs,
    after: 60,
    borderBottom: { color: layout.redheadColor, sz: 24, space: 8 },
  };
  if (mode === 'leftDeptRightDate') {
    opts.rightTabTwips = contentWidthTwips;
    return pXml([{ text: `${ctx.issueDept || ctx.orgName}\t${ctx.meetingDateYmd}`, font: layout.bodyFont, sizePt: bs }], opts);
  }
  return pXml([{ text: mode === 'centerDate' ? ctx.meetingDateYmd : ctx.docNoText, font: layout.bodyFont, sizePt: bs }], opts);
}

function renderTitleBlockXml(doc: MinutesDoc, spec: MinutesTemplateSpec, layout: MinutesLayoutSpec, samples: ParaSamples): string {
  if (spec.titleMode !== 'titleOnly' && spec.titleMode !== 'docNoTitle') return '';
  const lines = (doc.title || '会议纪要').split(/\n+/).filter(Boolean);
  const out = lines.map((ln, idx) =>
    pXmlFromSample(
      [{ text: ln, font: layout.titleFont, sizePt: layout.titleSizePt }],
      samples.title,
      {
        align: 'center',
        lineTwips: Math.max(layout.lineTwips, Math.round(layout.titleSizePt * 36)),
        sizePt: layout.titleSizePt,
        before: idx === 0 ? 80 : 0,
        after: idx === lines.length - 1 ? 120 : 0,
      },
    ),
  );
  return out.join('');
}

function renderRedheadTitleXml(redheadTitle: string, layout: MinutesLayoutSpec): string {
  // GB/T 9704-2012 7.2.4 / 10.3：标志居中，上边缘至版心上边缘为 35mm（1mm ≈ 56.6929 twips → 35mm ≈ 1984 twips）
  const beforeTwips = Math.round(35 * 56.6929);
  return pXml([{ text: redheadTitle, font: layout.redheadFont, sizePt: layout.redheadSizePt, color: layout.redheadColor }], {
    align: 'center',
    before: beforeTwips,
    lineTwips: Math.round(layout.redheadSizePt * 26),
    sizePt: layout.redheadSizePt,
    after: 160,
  });
}

function buildBodyBlocksXml(
  doc: MinutesDoc,
  spec: MinutesTemplateSpec,
  layout: MinutesLayoutSpec,
  ctx: RenderContext,
  samples: ParaSamples = {},
): string {
  const decorated = decorateBlocks(doc, spec);
  const bs = layout.bodySizePt;
  const contentWidthTwips = Math.round(11906 - (layout.marginsCm.left + layout.marginsCm.right) * 567);
  const out: string[] = [];

  const restBlocks = decorated.filter((b) => !HEADER_SKIP.has(b.kind));

  let lastKind = '';
  for (const b of restBlocks) {
    switch (b.kind) {
      case 'subtitle':
        out.push(
          pXml([{ text: b.text || '', font: layout.kaiFont, sizePt: bs }], { align: 'center', lineTwips: layout.lineTwips, sizePt: bs, after: 120 }),
        );
        break;
      case 'meta': {
        const items = b.metaItems ?? [];
        items.forEach((it, i) => {
          out.push(
            pXmlFromSample(
              [
                { text: `${it.label}：`, font: layout.h1Font, sizePt: bs },
                { text: it.value || '—', font: layout.bodyFont, sizePt: bs },
              ],
              samples.meta,
              {
                align: 'left',
                lineTwips: layout.lineTwips,
                sizePt: bs,
                borderBottom: i === items.length - 1 ? { color: layout.redheadColor, sz: 12, space: 6 } : undefined,
              },
            ),
          );
        });
        break;
      }
      case 'lead':
        if (b.text?.trim()) {
          out.push(
            pXmlFromSample(
              [{ text: b.text.trim(), font: layout.bodyFont, sizePt: bs }],
              samples.lead,
              { align: 'both', indentChars: 200, lineTwips: layout.lineTwips, sizePt: bs },
            ),
          );
        }
        break;
      case 'h1': {
        const headText = stripH1Prefix(b.text ?? '') || '未命名部分';
        const withColon = spec.h1Colon && !/[：:]$/.test(headText) ? `${headText}：` : headText;
        out.push(
          pXmlFromSample(
            [{ text: `${b.numLabel || '一、'}${withColon}`, font: layout.h1Font, sizePt: bs }],
            samples.lead,
            { align: 'both', indentChars: 200, lineTwips: layout.lineTwips, sizePt: bs, keepNext: true, before: 40 },
          ),
        );
        break;
      }
      case 'speakerHead':
        out.push(
          pXml([{ text: b.text || b.plainText, font: layout.h1Font, sizePt: bs }], {
            align: 'both',
            indentChars: b.noIndent ? 0 : 200,
            lineTwips: layout.lineTwips,
            sizePt: bs,
            keepNext: true,
            before: 40,
          }),
        );
        break;
      case 'item': {
        const head = (b.heading ?? '').trim();
        const body = (b.text ?? '').trim();
        const isKaiRole = spec.itemTitleRole === 'kai' || spec.itemTitleRole === 'kaiBold';
        const runs: RunSpec[] = [{ text: b.numLabel || '', font: spec.itemTitleRole === 'kai' ? layout.kaiFont : layout.bodyFont, sizePt: bs }];
        if (head) {
          const headTxt = /[。！？：]$/.test(head) ? head : `${head}。`;
          if (spec.itemTitleRole !== 'none') {
            runs.push({
              text: headTxt,
              font: isKaiRole ? layout.kaiFont : layout.itemTitleFont,
              sizePt: bs,
              // 楷体小标题按国标 7.3.3 不加粗；'kaiBold' 保留原加粗行为供预置模板使用
              bold: spec.itemTitleRole !== 'kai',
            });
          } else {
            runs.push({ text: headTxt, font: layout.bodyFont, sizePt: bs });
          }
        }
        if (body) runs.push({ text: body, font: layout.bodyFont, sizePt: bs });
        if (!runs.some((r) => r.text)) break;
        out.push(
          pXml(runs, {
            align: b.align ?? 'both',
            indentChars: b.noIndent ? 0 : 200,
            lineTwips: layout.lineTwips,
            sizePt: bs,
          }),
        );
        break;
      }
      case 'paragraph': {
        const head = (b.heading ?? '').trim();
        const body = (b.text ?? '').trim();
        if (!head && !body) break;
        const runs: RunSpec[] = [];
        if (head) {
          runs.push({
            text: body && !/[：:。！？]$/.test(head) ? `${head}：` : head,
            font: layout.leadFont,
            sizePt: bs,
          });
        }
        if (body) runs.push({ text: body, font: layout.bodyFont, sizePt: bs });
        out.push(
          pXml(runs, {
            align: b.align ?? 'both',
            indentChars: b.noIndent ? 0 : 200,
            lineTwips: layout.lineTwips,
            sizePt: bs,
          }),
        );
        break;
      }
      case 'attendees':
      case 'closingNote': {
        const label = (b.label ?? '').trim();
        const body = (b.text ?? '').trim();
        const runs: RunSpec[] = [];
        if (label) runs.push({ text: /[：:]$/.test(label) ? label : `${label}：`, font: layout.bodyFont, sizePt: bs });
        if (body) runs.push({ text: body, font: layout.bodyFont, sizePt: bs });
        out.push(
          pXml(runs, {
            align: b.align ?? 'both',
            indentChars: 200,
            lineTwips: layout.lineTwips,
            sizePt: bs,
            before: b.kind === 'closingNote' && lastKind !== 'closingNote' ? 120 : 0,
            borderTop: b.kind === 'closingNote' && lastKind !== 'closingNote' ? { color: '000000', sz: 6, space: 4 } : undefined,
          }),
        );
        break;
      }
      case 'imprint': {
        const parts = b.left || b.right ? { left: b.left ?? '', right: b.right ?? '' } : imprintParts(spec.imprintMode, ctx);
        out.push(
          pXmlFromSample(
            [{ text: `${parts.left}\t${parts.right}`, font: layout.bodyFont, sizePt: bs }],
            samples.imprint,
            {
              align: 'left',
              lineTwips: layout.lineTwips,
              sizePt: bs,
              before: 40,
              rightTabTwips: contentWidthTwips,
              borderTop: { color: '000000', sz: 6, space: 4 },
            },
          ),
        );
        break;
      }
      case 'table':
        out.push(tableXml(b.headers ?? [], b.rows ?? [], b.widths, layout));
        break;
    }
    lastKind = b.kind;
  }
  return out.join('');
}

function footerXml(style: MinutesLayoutSpec['pageNumberStyle'], font: string): string {
  const inner =
    style === 'none'
      ? '<w:p/>'
      : `<w:p><w:pPr><w:jc w:val="center"/></w:pPr>${
          style === 'fullDash'
            ? '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">－</w:t></w:r>'
            : style === 'dash'
              ? '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">- </w:t></w:r>'
              : '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">— </w:t></w:r>'
        }` +
        `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${escXml(font)}"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="begin"/></w:r>` +
        `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="28"/></w:rPr><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>` +
        `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="separate"/></w:r>` +
        `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="28"/></w:rPr><w:t>1</w:t></w:r>` +
        `<w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="28"/></w:rPr><w:fldChar w:fldCharType="end"/></w:r>` +
        (style === 'fullDash'
          ? '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">－</w:t></w:r>'
          : style === 'dash'
            ? '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve"> -</w:t></w:r>'
            : '<w:r><w:rPr><w:rFonts w:eastAsia="宋体"/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve"> —</w:t></w:r>') +
        '</w:p>';
  void font;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr xmlns:w="${W_NS}">${inner}</w:ftr>`;
}

function withFooterReference(sectPr: string, relId: string): string {
  const clean = sectPr.replace(/<w:footerReference\b[^>]*\/>/g, '');
  return clean.replace(/^(<w:sectPr\b[^>]*>)/, `$1<w:footerReference w:type="default" r:id="${relId}"/>`);
}

function cmToTwips(cm: number): number {
  return Math.round(cm * 567);
}

export function renderMinutesDocx(
  doc: MinutesDoc,
  spec: MinutesTemplateSpec,
  layout: MinutesLayoutSpec,
  ctx: RenderContext,
  masterDocx?: Uint8Array | null,
): Buffer {
  if (masterDocx && masterDocx.length > 0) {
    try {
      return renderWithMasterShell(doc, spec, layout, ctx, Buffer.from(masterDocx));
    } catch {
      // Fall back to clean code-generated document if master shell is unexpectedly malformed
    }
  }
  return renderFromScratch(doc, spec, layout, ctx);
}

function renderWithMasterShell(
  doc: MinutesDoc,
  spec: MinutesTemplateSpec,
  layout: MinutesLayoutSpec,
  ctx: RenderContext,
  masterBuf: Buffer,
): Buffer {
  const files = unzipSync(new Uint8Array(masterBuf));
  const docBytes = files['word/document.xml'];
  if (!docBytes) throw new Error('master missing document.xml');
  const documentXml = new TextDecoder('utf-8').decode(docBytes);
  const body = findBodyXml(documentXml);
  const nodes = topLevelElements(body.inner);
  const infos = nodes.map((n) => (n.tag === 'w:p' ? analyzePara(n.xml) : null));

  // Locate first main-lead paragraph in master to separate masthead from body
  let bodyStart = -1;
  for (let i = 0; i < infos.length; i++) {
    const p = infos[i];
    if (!p || !p.text) continue;
    if (p.isPageField) continue;
    if (/主持召开|主持召开了|纪要如下|开展春季调研/.test(p.text) || (/^\d{1,2}月\d{1,2}日/.test(p.text) && p.text.length > 35)) {
      bodyStart = i;
      break;
    }
  }
  if (bodyStart < 0) {
    bodyStart = infos.findIndex((p) => p && p.text && !p.hasRedBorder && p.color !== 'FF0000' && p.color !== 'C00000' && p.sizePt < 28);
  }

  const samples: ParaSamples = {};
  const leadInfo = bodyStart >= 0 ? infos.slice(bodyStart).find((p) => p && p.text) : null;
  if (leadInfo) samples.lead = leadInfo.pPr;
  const titleInfo = infos
    .slice(0, bodyStart >= 0 ? bodyStart : 6)
    .find((p) => p && p.text && !p.hasPict && p.color !== 'FF0000' && p.color !== 'C00000' && (p.font.includes('小标宋') || p.sizePt >= 20) && !p.text.includes('〔') && !/\d{4}年\d{1,2}月\d{1,2}日/.test(p.text));
  if (titleInfo) samples.title = titleInfo.pPr;
  const docNoInfo = infos.slice(0, bodyStart >= 0 ? bodyStart : 8).find((p) => p && p.text && p.text.includes('〔') && p.text.includes('〕') && !p.hasPict);
  if (docNoInfo) samples.docNo = docNoInfo.pPr;
  const imprintInfo = [...infos].reverse().find((p) => p && p.text.includes('印发') && !p.hasPict);
  if (imprintInfo) samples.imprint = imprintInfo.pPr;

  // Preserve masthead art nodes and red lines; replace old docNo / masthead dates in place so layout stays intact
  const preservedHeaderXml: string[] = [];
  let mastheadMetaWritten = false;
  let redLineAfterMeta = false;
  let redLineKept = false;
  const effectiveDocNo = docNoValue(doc, ctx);

  if (spec.redheadEnabled) {
    for (let i = 0; i < (bodyStart >= 0 ? bodyStart : 0); i++) {
      const n = nodes[i];
      const p = infos[i];
      if (!p) {
        if (n.xml.includes('FF0000') || n.xml.includes('drawing') || n.xml.includes('pict')) preservedHeaderXml.push(n.xml);
        continue;
      }
      if (p.isPageField) continue;

      const isOldDocNo = /〔\s*\d{4}\s*〕/.test(p.text) && p.text.length <= 20;
      if (isOldDocNo && !mastheadMetaWritten && spec.redheadMetaMode !== 'none') {
        if (spec.redheadMetaMode === 'leftDeptRightDate') {
          preservedHeaderXml.push(replaceParaTextSimple(p.xml, `${ctx.issueDept || ctx.orgName}\t${ctx.meetingDateYmd}`, true));
        } else {
          preservedHeaderXml.push(replaceParaTextSimple(p.xml, effectiveDocNo, false));
        }
        mastheadMetaWritten = true;
        redLineAfterMeta = p.hasRedBorder;
        continue;
      }
      const isOldMastheadDate = /\d{4}年\d{1,2}月\d{1,2}日/.test(p.text) && p.text.length <= 50 && !p.hasPict;
      if (isOldMastheadDate && !mastheadMetaWritten && spec.redheadMetaMode !== 'none') {
        if (spec.redheadMetaMode === 'docNoCenter') {
          preservedHeaderXml.push(replaceParaTextSimple(p.xml, effectiveDocNo, false));
        } else {
          const newTxt = p.text.replace(/\d{4}年\d{1,2}月\d{1,2}日/g, ctx.meetingDateYmd || '    年  月  日');
          preservedHeaderXml.push(replaceParaTextSimple(p.xml, newTxt, false));
        }
        mastheadMetaWritten = true;
        redLineAfterMeta = p.hasRedBorder;
        continue;
      }

      const isRedText =
        p.color === 'FF0000' ||
        p.color === 'C00000' ||
        (p.sizePt >= 28 && p.font.includes('小标宋') && p.text.includes('纪要')) ||
        (p.hasPict && p.text.includes('纪要') && p.text.length <= 60);
      const isRedLine = (p.hasRedBorder && !p.text) || (p.xml.includes('<v:line') && p.xml.includes('FF0000'));
      if (isRedText) {
        const rhOverride = doc.redheadTitle?.trim() || ctx.redheadTitle;
        if (!p.hasPict && rhOverride && p.text.replace(/\s+/g, '') !== rhOverride.replace(/\s+/g, '')) {
          preservedHeaderXml.push(replaceParaTextSimple(p.xml, rhOverride, false));
        } else {
          preservedHeaderXml.push(p.xml);
        }
      } else if (isRedLine && mastheadMetaWritten && !redLineKept) {
        preservedHeaderXml.push(p.xml);
        redLineKept = true;
        redLineAfterMeta = true;
      }
    }
  }

  let mastheadBlockXml = '';
  if (spec.redheadEnabled) {
    if (!mastheadMetaWritten && spec.redheadMetaMode !== 'none') {
      mastheadBlockXml =
        spec.redheadMetaMode === 'docNoCenter'
          ? renderDocNoLine(doc, spec, layout, ctx, samples, true)
          : renderRedheadMetaLine(layout, ctx, spec.redheadMetaMode);
    } else if (mastheadMetaWritten && !redLineAfterMeta && spec.redheadMetaMode !== 'none') {
      // Original masthead line had no underline: add a crisp red separator line right below it
      mastheadBlockXml = pXml('', {
        lineTwips: 120,
        sizePt: 6,
        borderBottom: { color: layout.redheadColor, sz: 24, space: 1 },
      });
    }
  } else if (spec.docNoEnabled) {
    // Red-header-free document with its own centered docNo line (e.g. 〔2025〕1号)
    mastheadBlockXml = renderDocNoLine(doc, spec, layout, ctx, samples, false);
  }

  const titleBlockXml = renderTitleBlockXml(doc, spec, layout, samples);
  const bodyXmlContent = buildBodyBlocksXml(doc, spec, layout, ctx, samples);
  const titleBlockPlacement = `${mastheadBlockXml}${titleBlockXml}`;

  const newSectPr = body.sectPrXml || defaultSectPr(layout);

  // Ensure a PAGE footer exists so page numbers render nicely (reuse existing default footer if it has PAGE field)
  const relsKey = 'word/_rels/document.xml.rels';
  let relsXml = files[relsKey] ? new TextDecoder('utf-8').decode(files[relsKey]) : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  const existingFooterRels = [...relsXml.matchAll(/<Relationship\b[^>]*Type="[^"]*\/footer"[^>]*\/>/g)].map((m) => m[0]);
  let footerTarget = '';
  let footerRelId = '';
  for (const rel of existingFooterRels) {
    const id = attrVal(rel, 'Relationship', 'Id');
    const target = attrVal(rel, 'Relationship', 'Target');
    const entryPath = target.startsWith('word/') ? target : `word/${target.replace(/^\.\.\//, '')}`;
    const fBytes = files[entryPath];
    if (fBytes) {
      const fXml = new TextDecoder('utf-8').decode(fBytes);
      if (fXml.includes('PAGE')) {
        footerTarget = target;
        footerRelId = id;
        break;
      }
    }
  }

  if (!footerRelId) {
    // Add a new footer part
    const ids = [...relsXml.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
    const nextId = Math.max(100, ...ids) + 1;
    footerRelId = `rId${nextId}`;
    footerTarget = 'footer_perfi.xml';
    files['word/footer_perfi.xml'] = new TextEncoder().encode(footerXml(layout.pageNumberStyle, layout.bodyFont));
    relsXml = relsXml.replace(
      '</Relationships>',
      `<Relationship Id="${footerRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="${footerTarget}"/></Relationships>`,
    );
    files[relsKey] = new TextEncoder().encode(relsXml);
    let ct = files['[Content_Types].xml'] ? new TextDecoder('utf-8').decode(files['[Content_Types].xml']) : '';
    if (ct && !ct.includes('footer_perfi.xml')) {
      ct = ct.replace(
        '</Types>',
        '<Override PartName="/word/footer_perfi.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>',
      );
      files['[Content_Types].xml'] = new TextEncoder().encode(ct);
    }
  }

  const sectWithFooter = withFooterReference(newSectPr, footerRelId);
  const finalInner = `${preservedHeaderXml.join('')}${titleBlockPlacement}${bodyXmlContent}${sectWithFooter}`;
  const docOpenTag = body.prefix.slice(body.prefix.indexOf('<w:document'));
  const finalDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${docOpenTag}${finalInner}${body.suffix}`;

  files['word/document.xml'] = new TextEncoder().encode(finalDocXml);
  return Buffer.from(zipSync(files, { level: 6 }));
}

function replaceParaTextSimple(pXmlStr: string, newText: string, useTabElement = false): string {
  // Replace first non-empty w:t and blank others (keeps rPr of first text run). Handle '\t' via <w:tab/> runs if requested.
  const re = /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g;
  let replaced = false;
  const out = pXmlStr.replace(re, () => {
    if (!replaced) {
      replaced = true;
      return `<w:t xml:space="preserve">${escXml(newText)}</w:t>`;
    }
    return '<w:t xml:space="preserve"></w:t>';
  });
  if (!useTabElement || !newText.includes('\t')) return out;
  // Convert the single w:t containing '\t' into w:t + <w:tab/> + w:t sequence (with right-aligned tab stop in pPr if not present)
  const parts = newText.split('\t');
  const segXml = parts.map((s) => `<w:t xml:space="preserve">${escXml(s)}</w:t>`).join('</w:r><w:r><w:tab/></w:r><w:r>');
  const firstWtRe = /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/;
  let result = out.replace(firstWtRe, segXml);
  if (!/<w:tabs>/.test(result)) {
    result = result.replace('<w:pPr>', '<w:pPr><w:tabs><w:tab w:val="right" w:pos="8500"/></w:tabs>');
  }
  return result;
}

function defaultSectPr(layout: MinutesLayoutSpec): string {
  return (
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    `<w:pgMar w:top="${cmToTwips(layout.marginsCm.top)}" w:right="${cmToTwips(layout.marginsCm.right)}" w:bottom="${cmToTwips(layout.marginsCm.bottom)}" w:left="${cmToTwips(layout.marginsCm.left)}" w:header="851" w:footer="992" w:gutter="0"/>` +
    '</w:sectPr>'
  );
}

function renderFromScratch(doc: MinutesDoc, spec: MinutesTemplateSpec, layout: MinutesLayoutSpec, ctx: RenderContext): Buffer {
  const parts: string[] = [];
  if (spec.redheadEnabled) {
    parts.push(renderRedheadTitleXml(doc.redheadTitle?.trim() || ctx.redheadTitle || `${ctx.orgName}会议纪要`, layout));
    if (spec.redheadMetaMode === 'docNoCenter') {
      parts.push(renderDocNoLine(doc, spec, layout, ctx, {}, true));
    } else if (spec.redheadMetaMode !== 'none') {
      parts.push(renderRedheadMetaLine(layout, ctx, spec.redheadMetaMode));
    } else if (spec.docNoEnabled) {
      parts.push(renderDocNoLine(doc, spec, layout, ctx, {}, true));
    }
  } else if (spec.docNoEnabled) {
    parts.push(renderDocNoLine(doc, spec, layout, ctx, {}, false));
  }
  parts.push(renderTitleBlockXml(doc, spec, layout, {}));
  parts.push(buildBodyBlocksXml(doc, spec, layout, ctx, {}));
  const bodyXml = parts.join('');

  const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;
  const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;
  const DOC_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;
  const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="${escXml(layout.bodyFont)}"/><w:sz w:val="${Math.round(layout.bodySizePt * 2)}"/><w:szCs w:val="${Math.round(layout.bodySizePt * 2)}"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
  const sectPr = withFooterReference(defaultSectPr(layout), 'rId2');
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W_NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${bodyXml}${sectPr}</w:body></w:document>`;
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${escXml(doc.title)}</dc:title><dc:creator>Perfi 会议智能督办</dc:creator></cp:coreProperties>`;

  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': new TextEncoder().encode(CONTENT_TYPES),
    '_rels/.rels': new TextEncoder().encode(ROOT_RELS),
    'docProps/core.xml': new TextEncoder().encode(coreXml),
    'word/document.xml': new TextEncoder().encode(documentXml),
    'word/styles.xml': new TextEncoder().encode(STYLES),
    'word/footer1.xml': new TextEncoder().encode(footerXml(layout.pageNumberStyle, layout.bodyFont)),
    'word/_rels/document.xml.rels': new TextEncoder().encode(DOC_RELS),
  };
  return Buffer.from(zipSync(files, { level: 6 }));
}

export function normalizeRenderedTextForTest(buf: Buffer): string {
  const files = unzipSync(new Uint8Array(buf));
  const xml = new TextDecoder('utf-8').decode(files['word/document.xml']);
  return topLevelElements(xml.slice(xml.indexOf('<w:body>') + 8, xml.lastIndexOf('</w:body>')))
    .filter((n) => n.tag === 'w:p')
    .map((n) => extractNodeText(n.xml))
    .filter(Boolean)
    .join('\n');
}
