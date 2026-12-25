import type { GenerateMinutesInput, GeneratedMinutesDraft, GeneratedMinutesTopic, SourceSegment } from '../providers/text/types.ts';

const FILLER_ONLY_RE = /^(?:嗯+|啊+|哦+|呃+|好[的嘞吧]?|收到|行|可以|是的?|对|没问题|知道了|再见|拜拜)[。！!,.，\s]*$/;

const TOPIC_MARKER_RE =
  /(?:第[一二三四五六七八九十]+(?:个|项|点)?(?:议题|问题|方面|工作)|下面(?:我们)?(?:来)?(?:讨论|研究|部署|说一下|讲|看|明确)|接下来(?:我们)?(?:讨论|看|说一下)?|另外一个|再一个|还有一件事|议题[一二三四五六七八九十]|第二个议题|第三个议题)/;

const BOILERPLATE_RE = /^(?:各位好|大家好|各位领导好|各位同事好)|(?:下面(?:同步|介绍|明确)).*(?:分工|安排)|召开.*(?:会议|专题会).*分工/;

const CRITERIA_PREFIX_RE = /^(?:验收标准|验收要求|验收条件|验收内容)\s*[：:]/;

const STOP_TERMS = new Set([
  '这个', '那个', '我们', '你们', '大家', '一个', '就是', '然后', '什么', '可以', '因为', '所以', '已经', '还是', '不是',
  '没有', '进行', '相关', '一下', '今天', '现在', '工作', '问题', '情况', '方面', '时候', '如果', '但是', '以及', '通过',
  '同步', '下面', '分工', '各位', '两项', '一项',
]);

function normalizePunct(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/,(?=[\u4e00-\u9fa5])|(?<=[\u4e00-\u9fa5]),/g, '，')
    .replace(/;(?=[\u4e00-\u9fa5])|(?<=[\u4e00-\u9fa5]);/g, '；')
    .replace(/(?<=[\u4e00-\u9fa5]):(?=[\u4e00-\u9fa5])/g, '：');
}

function cleanSentence(raw: string): string {
  let s = normalizePunct(raw).trim();
  s = s.replace(/^(?:各位领导好|各位同事好|各位好|大家好)[，,。\s]+/, '');
  s = s.replace(/^(?:嗯|啊|哦|呃|那个|就是说)[，,、\s]+/, '');
  s = s.replace(/([，、])\s*([，、]+)/g, '，');
  s = s.replace(/[，、]*。+/g, '。').replace(/。{2,}/g, '。');
  s = s.replace(/[，,；;。\s]+$/g, '');
  if (!s) return '';
  return `${s}。`;
}

function isSubstantive(seg: SourceSegment): boolean {
  const t = seg.text.trim();
  if (t.length < 5) return false;
  if (FILLER_ONLY_RE.test(t)) return false;
  return true;
}

function isProseSegment(seg: SourceSegment): boolean {
  const t = seg.text.trim();
  return !CRITERIA_PREFIX_RE.test(t);
}

function speakerName(s: SourceSegment): string {
  return (s.displayName || s.speakerLabel || s.speakerKey || '发言人').trim();
}

interface Turn {
  speaker: string;
  text: string;
  seqs: number[];
}

function mergeTurns(segs: SourceSegment[]): Turn[] {
  const turns: Turn[] = [];
  for (const s of segs) {
    const sp = speakerName(s);
    const piece = cleanSentence(s.text);
    if (!piece) continue;
    const prev = turns[turns.length - 1];
    if (prev && prev.speaker === sp) {
      prev.text += piece;
      prev.seqs.push(s.seq);
    } else {
      turns.push({ speaker: sp, text: piece, seqs: [s.seq] });
    }
  }
  return turns;
}

function cleanTopicCandidate(t: string): string {
  return normalizePunct(t)
    .replace(/^(?:各位好|大家好|今天|下面|接下来)[，,\s]*/, '')
    .replace(/^(?:我们)?(?:来)?(?:讨论|研究|部署|说一下|讲一讲|讲一下|明确一下|看一下|同步一下|同步)?[，,：:\s]*/, '')
    .replace(/[的了]+$/, '')
    .replace(/[，,、。；\s]+$/, '')
    .trim()
    .slice(0, 22);
}

function isGenericHeading(h: string): boolean {
  return h.length < 4 || /^(?:会议|工作|重点|两项|几项|主要)?(?:的)?(?:分工|安排|议程)$/.test(h) || STOP_TERMS.has(h);
}

function extractHeadingFromText(text: string, fallbackIdx: number): string {
  const normText = normalizePunct(text);
  const aboutMatch = /关于([^，。；\n]{2,24}?)(?:的问题|的工作|的事宜|的事项|情况)/.exec(normText);
  if (aboutMatch) {
    const h = cleanTopicCandidate(aboutMatch[1].replace(/^(?:研究|讨论|部署|协调)/, ''));
    if (!isGenericHeading(h)) return h;
  }
  const explicit = /议题\s*[一二三四五六七八九十\d]*\s*[：:是]\s*([^，。\n]{2,24})/.exec(normText);
  if (explicit) {
    const h = cleanTopicCandidate(explicit[1]);
    if (!isGenericHeading(h)) return h;
  }
  // Prefer task object after 负责 (concrete business topic)
  const ownerMatch = /请?[\u4e00-\u9fa5A-Za-z]{2,8}?负责([^，。]{3,26})/.exec(normText);
  if (ownerMatch) {
    const obj = cleanTopicCandidate(ownerMatch[1].replace(/^(?:做好|开展|推进|完成|牵头)/, ''));
    if (!isGenericHeading(obj)) return obj;
  }

  const cleaned = cleanTopicCandidate(normText);
  const comma = cleaned.search(/[，。；]/);
  const firstClause = (comma >= 3 ? cleaned.slice(0, comma) : cleaned).slice(0, 18);
  if (!isGenericHeading(firstClause)) return firstClause;

  // Keyword frequency fallback over meaningful Chinese runs
  const freq = new Map<string, number>();
  const runs = text.match(/[\u4e00-\u9fa5]{3,8}/g) ?? [];
  for (const run of runs) {
    for (let len = 2; len <= 4 && len <= run.length; len++) {
      for (let i = 0; i + len <= run.length; i++) {
        const w = run.slice(i, i + len);
        if (STOP_TERMS.has(w) || /[的了在是有和与及或]/.test(w)) continue;
        freq.set(w, (freq.get(w) ?? 0) + 1);
      }
    }
  }
  let best = '';
  let bestScore = 0;
  for (const [w, c] of freq) {
    const score = c * (w.length - 1);
    if (score > bestScore) {
      bestScore = score;
      best = w;
    }
  }
  return best ? `${best}相关事项` : `议题要点 ${fallbackIdx}`;
}

function pickHeadingText(segs: SourceSegment[]): string {
  for (const s of segs.slice(0, 5)) {
    const t = s.text.trim();
    if (!BOILERPLATE_RE.test(t) && !CRITERIA_PREFIX_RE.test(t) && t.length >= 6) return t;
  }
  return segs[0]?.text ?? '';
}

function buildTopics(input: GenerateMinutesInput): GeneratedMinutesTopic[] {
  const substantive = input.segments.filter(isSubstantive).sort((a, b) => a.seq - b.seq);
  if (!substantive.length) return [];

  const buckets: { titleHint: string; segs: SourceSegment[] }[] = [];

  if (input.agendas.length > 0) {
    for (const a of input.agendas.slice(0, 8)) buckets.push({ titleHint: a.title, segs: [] });
    const extra: SourceSegment[] = [];
    for (const s of substantive) {
      let bestIdx = -1;
      let bestScore = 0;
      buckets.forEach((b, idx) => {
        const hint = b.titleHint;
        let score = 0;
        for (let i = 0; i + 2 <= hint.length; i++) {
          const pair = hint.slice(i, i + 2);
          if (STOP_TERMS.has(pair)) continue;
          if (s.text.includes(pair)) score += 1;
        }
        if (score > bestScore) {
          bestScore = score;
          bestIdx = idx;
        }
      });
      if (bestIdx >= 0 && bestScore >= 2) buckets[bestIdx].segs.push(s);
      else extra.push(s);
    }
    const nonEmpty = buckets.filter((b) => b.segs.length > 0).map((b) => ({ titleHint: b.titleHint, segs: b.segs }));
    if (extra.length >= 2) nonEmpty.push({ titleHint: '其他讨论事项', segs: extra });
    if (nonEmpty.length === 0) nonEmpty.push({ titleHint: '会议讨论', segs: substantive });
    buckets.length = 0;
    buckets.push(...nonEmpty);
  } else {
    let cur: SourceSegment[] = [];
    for (const s of substantive) {
      if (cur.length >= 3 && TOPIC_MARKER_RE.test(s.text)) {
        buckets.push({ titleHint: '', segs: cur });
        cur = [];
      }
      cur.push(s);
      if (cur.length >= 16) {
        buckets.push({ titleHint: '', segs: cur });
        cur = [];
      }
    }
    if (cur.length) {
      const last = buckets[buckets.length - 1];
      if (last && cur.length < 3) last.segs.push(...cur);
      else buckets.push({ titleHint: '', segs: cur });
    }
    if (buckets.length === 1 && buckets[0].segs.length >= 12) {
      const segs = buckets[0].segs;
      const partSize = Math.ceil(segs.length / Math.min(3, Math.ceil(segs.length / 6)));
      const chunks: SourceSegment[][] = [];
      for (let i = 0; i < segs.length; i += partSize) chunks.push(segs.slice(i, i + partSize));
      buckets.length = 0;
      for (const c of chunks) buckets.push({ titleHint: '', segs: c });
    }
  }

  const usedHeadings = new Set<string>();
  return buckets.slice(0, 8).map((b, i) => {
    const fullBucketText = b.segs.map((s) => s.text).join(' ');
    const headingSource = b.titleHint || `${pickHeadingText(b.segs)} ${fullBucketText}`;
    let heading = (b.titleHint || extractHeadingFromText(headingSource, i + 1)).slice(0, 26);
    if (usedHeadings.has(heading)) heading = `${heading}（续）`;
    usedHeadings.add(heading);

    const proseSegs = b.segs.filter(isProseSegment);
    const summarySegs = (proseSegs.length >= 2 ? proseSegs : b.segs).filter((s) => !(i === 0 && BOILERPLATE_RE.test(s.text) && b.segs.length > 2));
    const turns = mergeTurns(summarySegs.length ? summarySegs : b.segs);
    const summaryParts: string[] = [];
    let summaryChars = 0;
    for (const t of turns) {
      const txt = t.text;
      if (txt.length < 8) continue;
      let piece = txt;
      if (piece.length > 100) {
        const cut = piece.slice(0, 100);
        const lastStop = cut.lastIndexOf('。');
        piece = (lastStop >= 40 ? cut.slice(0, lastStop + 1) : cut.replace(/[，、]+$/, '') + '。');
      }
      if (summaryChars + piece.length > 230 && summaryParts.length >= 2) break;
      summaryParts.push(piece);
      summaryChars += piece.length;
      if (summaryParts.length >= 3) break;
    }

    const keyPoints: string[] = [];
    const keySeqs: number[] = [];
    for (const t of turns) {
      const txt = t.text.trim();
      if (txt.length < 10) continue;
      const already = summaryParts.some((sp) => sp.includes(txt.slice(0, Math.min(18, txt.length))));
      if (already && keyPoints.length < 1) continue;
      const short = txt.length > 85 ? txt.slice(0, 85).replace(/[，、]+$/, '') + '。' : txt;
      const point = `${t.speaker}：${short}`;
      if (!keyPoints.includes(point)) {
        keyPoints.push(point);
        keySeqs.push(...t.seqs);
      }
      if (keyPoints.length >= 3) break;
    }

    const seqs = [...new Set([...b.segs.slice(0, 3).map((s) => s.seq), ...keySeqs])].slice(0, 12).sort((a, b2) => a - b2);
    return {
      heading,
      summary: summaryParts.join('') || cleanSentence(b.segs[0].text),
      keyPoints,
      segmentSeqs: seqs,
    };
  });
}

export function buildRuleBasedMinutes(input: GenerateMinutesInput): GeneratedMinutesDraft {
  const headJoined = input.segments.slice(0, 40).map((s) => s.text).join(' ');

  const locMatch =
    /(?:会议地点|地点)\s*[：:]\s*([^\s，。；、]{2,30})/.exec(headJoined) ||
    /(?:今天|今日)?(?:在|于)([\u4e00-\u9fa5]{1,14}(?:会议室|报告厅|办公室|礼堂|会场|培训室|会议厅))(?:召开|举行|开会)/.exec(headJoined);
  const hostMatch = /主持(?:人)?\s*[：:]\s*([\u4e00-\u9fa5]{2,4})|由([\u4e00-\u9fa5]{2,4})(?:同志)?主持/.exec(headJoined);
  const recMatch = /记录(?:人)?\s*[：:]\s*([\u4e00-\u9fa5]{2,4})/.exec(headJoined);

  const location = locMatch ? locMatch[1].trim() : '';
  const host = (hostMatch?.[1] || hostMatch?.[2] || input.organizerName || '').trim();
  const recorder = (recMatch?.[1] || '').trim();

  const baseTitle = input.meetingTitle.trim().replace(/会议纪要$/, '').trim() || input.meetingTitle;
  const title = `${baseTitle}会议纪要`;

  const topics = buildTopics(input);
  const topicNames = topics.map((t) => t.heading).slice(0, 4).join('、');
  const attendeeText = input.participants.length ? input.participants.join('、') : '相关参会人员';
  const orgPrefix = input.orgName && input.orgName !== '我的组织' ? input.orgName : '';
  const overview =
    `${input.meetingDate}，${orgPrefix ? `${orgPrefix}组织` : ''}召开${baseTitle}` +
    `${host ? `，由${host}主持` : ''}，${attendeeText}参加会议。` +
    (topicNames ? `会议围绕${topicNames}${topics.length > 4 ? '等' : ''}议题进行了讨论` : '会议就相关工作进行了讨论') +
    `${input.decisionsHint.length ? '，并对重点事项明确了责任分工与完成时限' : ''}。现将会议主要内容纪要如下：`;

  const otherNotes: string[] = [];
  for (const seg of input.segments) {
    if (/(?:下次会议|下次例会|另行研究|另行确定|再议|暂未明确|时间待定)/.test(seg.text)) {
      const s = cleanSentence(seg.text);
      if (s.length <= 100 && !otherNotes.includes(s)) otherNotes.push(s);
    }
    if (otherNotes.length >= 3) break;
  }

  return {
    title,
    location,
    host,
    recorder,
    overview,
    topics,
    otherNotes,
  };
}
