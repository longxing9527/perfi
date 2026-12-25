import type {
  CriterionResult,
  ExtractedCandidate,
  ExtractInput,
  FieldSource,
  GenerateMinutesInput,
  GeneratedMinutesDraft,
  SummarizeInput,
  TextProvider,
  VerifyInput,
  VerifyResult,
} from './types.ts';
import { addDays, extractDueDate } from '../../lib/time.ts';
import { buildRuleBasedMinutes } from '../../services/minutes-rules.ts';

const ACTION_RE =
  /负责|完成|提交|交付|推进|落实|对接|准备|整理|上线|发布|输出|制定|更新|核对|核过|确认|联系|安排|处理|解决|提供|发送|通知|收集|检查|评审|汇报|答复|补齐|修改|优化|测试|培训|验收|编写|撰写|梳理|申请|采购|跟进|交纳|缴纳|上交|(?<![交])交(?=[^流互易])|发(?:布|送|给|到)|报(?:送|给)|组织/;

const NEGATED_DECISION_RE = /暂不|无需|不需要|不安排|不做|不采购|不购买|不组织|取消|不作要求|不用/;

const SPEAKER_PREFIX_RE = /^(?:请)?[^，。；：:]{1,12}(?:说|表示|提出|强调|指出|补充|称)[：:，,\s]*/;

const SPEAKER_SUFFIX_RE = /^(?:说|表示|提出|强调|指出|补充|介绍|汇报|主持|总结|要求)/;

function stripBullet(line: string): string {
  return line
    .replace(/^\s*(?:[-*•·●○▪]|\d+\s*[.、)）]|[一二三四五六七八九十]+\s*[、.]|（\s*\d+\s*）|\(\s*\d+\s*\))\s*/, '')
    .trim();
}

interface Unit {
  text: string;
  quote: string;
  segmentSeq: number;
  segmentId: string;
  criteriaText?: string;
  criteriaQuote?: string;
  criteriaSegmentSeq?: number;
}

const CRITERIA_LINE_RE = /^(?:验收标准|验收要求|验收条件|验收内容|验收)\s*(?:[:：]|为|是)/;

function splitSentencePieces(segmentText: string): { cleaned: string; raw: string }[] {
  const out: { cleaned: string; raw: string }[] = [];
  const lines = segmentText.split(/\n+/);
  for (const rawLine of lines) {
    const sentenceRe = /[^。]+(?:。+|$)/g;
    let m: RegExpExecArray | null;
    while ((m = sentenceRe.exec(rawLine)) !== null) {
      const piece = m[0];
      const cleaned = stripBullet(piece).replace(/^[，,、\s]+|[，,、\s。；;！!？?]+$/g, '').trim();
      if (cleaned.length < 4) continue;
      out.push({ cleaned, raw: piece });
    }
  }
  return out;
}

function findMentions(text: string, input: ExtractInput): { name: string; ids: string[]; index: number; strong: boolean; speaker: boolean }[] {
  const names = [...new Set(input.members.map((m) => m.displayName))].filter(Boolean).sort((a, b) => b.length - a.length);
  const mentions: { name: string; ids: string[]; index: number; strong: boolean; speaker: boolean }[] = [];
  const taken: { start: number; end: number }[] = [];
  for (const name of names) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(name, from);
      if (idx < 0) break;
      from = idx + name.length;
      if (taken.some((t) => idx < t.end && idx + name.length > t.start)) continue;
      taken.push({ start: idx, end: idx + name.length });
      const after = text.slice(idx + name.length);
      const before = text.slice(Math.max(0, idx - 3), idx);
      const speaker = SPEAKER_SUFFIX_RE.test(after);
      const strong =
        /(?:请|由|让|叫|安排|交给|指定)\s*$/.test(before) ||
        /^\s*(?:负责|牵头|主办|跟进|来处理|来完成|来负责|去完成|去落实)/.test(after) ||
        /(?:负责|牵头)/.test(after.slice(0, 8));
      mentions.push({
        name,
        ids: input.members.filter((m) => m.displayName === name).map((m) => m.id),
        index: idx,
        strong,
        speaker,
      });
    }
  }
  return mentions.sort((a, b) => a.index - b.index);
}

function deriveTitle(unitText: string, ownerName: string | null, dueRaw: string | null): string {
  let t = unitText;
  t = t.replace(SPEAKER_PREFIX_RE, '').trim();
  if (dueRaw) t = t.replace(dueRaw, '').trim();
  if (ownerName) {
    t = t.replace(new RegExp(`^(?:请|由|让|叫)?\\s*${escapeRegExp(ownerName)}\\s*(?:来|去)?(?:负责|牵头|主办|跟进)?[：:，,\\s]*`), '').trim();
  }
  t = t.replace(/^(?:务必|需要|需|须|应当|应该|要|请|由)\s*/, '');
  t = t.replace(/^交(?=付|？|$|[^流互])/, '提交');
  t = t.replace(/[，,、\s]+$/, '').trim();
  t = t.replace(/^(?:尽快|马上|及时|抓紧)\s*/, '');
  if (t.length > 40) t = t.slice(0, 40);
  return t || unitText.slice(0, 30);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveCriteriaSuggestion(unitText: string, title: string, ownerName: string | null, dueRaw: string | null): string[] {
  let base = unitText.replace(SPEAKER_PREFIX_RE, '');
  if (ownerName) base = base.replace(new RegExp(`(?:请|由|让|叫)?\\s*${escapeRegExp(ownerName)}\\s*(?:负责|牵头|跟进)?`), ' ');
  if (dueRaw) base = base.replace(dueRaw, ' ');
  const clauses = base
    .split(/[，,；;、]/)
    .map((c) => c.replace(/^(?:请|由|务必|需要|需|须|要|并且|并)\s*/, '').trim())
    .filter((c) => c.length >= 3);
  const out: string[] = [];
  for (const c of clauses) {
    let norm = c;
    if (/^交[^流互]/.test(norm)) norm = norm.replace(/^交/, '提交');
    norm = norm.replace(/核过/g, '核对').replace(/确认过/g, '确认').replace(/过(?=成本|质量)/g, '');
    if (!/^(?:提交|提供|完成|核对|确认|整理|制定|输出|更新|准备|联系|安排|处理|发送|通知|收集|检查|测试|培训|验收|跟进|落实|推进|编写|梳理|交付|确保|达到)/.test(norm)) {
      norm = `完成${norm}`;
    }
    if (norm.length >= 3 && norm.length <= 80 && /[:：]|提交|提供|完成|核对|确认|整理|制定|输出|更新|准备|联系|安排|处理|发送|通知|收集|检查|测试|培训|验收|跟进|落实|推进|编写|梳理|交付|确保|达到/.test(norm)) {
      if (!out.includes(norm)) out.push(norm);
    }
  }
  // Avoid suggesting a criterion identical to the requirement without action words.
  if (out.length === 0) out.push(`完成「${title}」并提交可核验的材料`);
  return out.slice(0, 5);
}

export class MockTextProvider implements TextProvider {
  name = 'mock';
  version = 'mock-rules-v1';

  async testConnection(): Promise<{ ok: boolean; message: string }> {
    return { ok: true, message: '当前使用内置规则引擎，无需外部模型连接' };
  }

  async extract(input: ExtractInput): Promise<ExtractedCandidate[]> {
    const candidates: ExtractedCandidate[] = [];
    const seen = new Set<string>();
    const units: Unit[] = [];
    for (const seg of input.segments) {
      const pieces = splitSentencePieces(seg.text);
      // Merge consecutive pieces of the same segment into one sentence when it has no ending punctuation.
      for (const piece of pieces) {
        const cleaned = piece.cleaned;
        const quote = cleaned.slice(0, 300);
        if (CRITERIA_LINE_RE.test(cleaned)) {
          const prev = units[units.length - 1];
          if (prev) {
            prev.criteriaText = cleaned;
            prev.criteriaQuote = quote;
            prev.criteriaSegmentSeq = seg.seq;
          }
          continue;
        }
        units.push({ text: cleaned, quote, segmentSeq: seg.seq, segmentId: seg.id });
      }
    }
    for (const unit of units) {
      {
        const rawText = unit.text;
        if (NEGATED_DECISION_RE.test(rawText)) continue;
        if (!ACTION_RE.test(rawText)) continue;
        // Skip meeting header lines and pure status/agenda lines.
        if (/^(?:会议主题|会议时间|参会人员|参会人|会议记录|记录人|议题[一二三四五六七八九十\d]*|议程)[:：]/.test(rawText)) continue;
        let working = rawText;
        const spMatch = working.match(SPEAKER_PREFIX_RE);
        let speakerName: string | null = null;
        if (spMatch) {
          const clause = spMatch[0].replace(/^(?:请)?/, '').replace(/(?:说|表示|提出|强调|指出|补充|称)[：:，,\s]*$/, '');
          const spMentions = findMentions(clause, input);
          if (spMentions.length) speakerName = spMentions[0].name;
          working = working.slice(spMatch[0].length).trim();
        }
        const mentions = findMentions(working, input).filter((m) => !m.speaker && m.name !== speakerName);
        const strong = mentions.filter((m) => m.strong);
        const pool = strong.length ? strong : mentions;
        const distinctIds = [...new Set(pool.flatMap((m) => m.ids))];

        let ownerName: string | null = null;
        let ownerAmbiguous = false;
        let ownerNote: string | undefined;
        if (distinctIds.length > 1) {
          ownerAmbiguous = true;
          ownerNote = `原文匹配到多名成员（${[...new Set(pool.map((m) => m.name))].join('、')}），需手动确认负责人`;
        } else if (distinctIds.length === 1) {
          const namesForId = [...new Set(pool.map((m) => m.name))];
          if (namesForId.length === 1 && pool[0].ids.length > 1) {
            ownerAmbiguous = true;
            ownerNote = `存在重名成员「${namesForId[0]}」，需手动选择负责人`;
          } else {
            ownerName = namesForId[0];
          }
        } else {
          ownerNote = '原文未明确具体负责人，AI 未做推断，请手动指定';
        }

        const due = extractDueDate(rawText, input.meetingDate);
        let dueDate: string | null = null;
        let dueRaw: string | null = null;
        let dueRelative = false;
        if (due) {
          dueDate = due.date;
          dueRaw = due.raw;
          dueRelative = due.relative;
        } else {
          dueDate = addDays(input.meetingDate, 3);
          dueRaw = null;
          dueRelative = false;
        }

        const fieldSources: Record<string, FieldSource> = {};
        const quoteForSource = unit.quote;
        fieldSources.title = { origin: 'original', quote: quoteForSource, segmentSeq: unit.segmentSeq };
        fieldSources.requirement = { origin: 'original', quote: quoteForSource, segmentSeq: unit.segmentSeq };
        if (ownerName) {
          fieldSources.owner = { origin: 'original', quote: quoteForSource, segmentSeq: unit.segmentSeq };
        } else if (ownerAmbiguous) {
          fieldSources.owner = { origin: 'ai', note: ownerNote, segmentSeq: unit.segmentSeq };
        } else {
          fieldSources.owner = { origin: 'ai', note: ownerNote, segmentSeq: unit.segmentSeq };
        }
        if (due) {
          fieldSources.due_date = {
            origin: due.relative ? 'original' : 'original',
            quote: quoteForSource,
            segmentSeq: unit.segmentSeq,
            note: due.relative ? `相对日期“${due.raw}”已按会议日期 ${input.meetingDate} 换算为 ${due.date}` : undefined,
          };
        } else {
          fieldSources.due_date = { origin: 'ai', note: `原文未明确截止时间，AI 建议为会议后 3 天（${dueDate}）`, segmentSeq: unit.segmentSeq };
        }

        // Acceptance criteria: explicit (merged criteria paragraph or inline) first, otherwise AI suggestion.
        let criteria: string[] = [];
        const inlineCrit = rawText.match(/(?:验收标准|验收要求|验收条件)\s*(?:[:：,，]|为|是)\s*(.+)$/);
        const critText = unit.criteriaText ?? inlineCrit?.[0] ?? null;
        const critSource = unit.criteriaText ?? unit.text;
        if (critText) {
          const critBody = critText
            .replace(/^(?:验收标准|验收要求|验收条件|验收内容|验收)\s*(?:[:：,，]|为|是)\s*/, '');
          const splitRe = critBody.includes('、') ? /[；;、]|\n/ : /[；;、,，]|\n/;
          const parts = critBody
            .split(splitRe)
            .map((p) => p.replace(/^[\s\d.、)）]+/, '').trim())
            .filter((p) => p.length >= 2 && !/^(?:验收标准|验收要求|验收条件|验收内容)$/.test(p));
          if (parts.length) {
            criteria = parts;
            fieldSources.acceptance_criteria = {
              origin: 'original',
              quote: critSource.slice(0, 300),
              segmentSeq: unit.criteriaSegmentSeq ?? unit.segmentSeq,
            };
          }
        }
        if (criteria.length === 0) {
          criteria = deriveCriteriaSuggestion(rawText, deriveTitle(rawText, ownerName, dueRaw), ownerName, dueRaw);
          fieldSources.acceptance_criteria = {
            origin: 'ai',
            note: '原文未明确验收标准，AI 根据会议要求推断，请核对或补齐',
            segmentSeq: unit.segmentSeq,
          };
        }

        // Strip trailing inline criteria clause from task title/requirement (quote still keeps full original wording).
        const taskBody =
          inlineCrit && inlineCrit.index !== undefined
            ? rawText.slice(0, inlineCrit.index).replace(/[，,、\s]+$/, '')
            : rawText;
        const title = deriveTitle(taskBody, ownerName, dueRaw);
        const dedupeKey = `${title.replace(/\s+/g, '')}|${rawText.replace(/\s+/g, '').slice(0, 80)}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const publicSummary = `【AI整理】${title}。负责人：${ownerName ?? '待确认'}；截止：${dueDate}${due ? '' : '（AI建议）'}。`;
        candidates.push({
          title,
          requirement: taskBody.slice(0, 2000),
          ownerName,
          ownerAmbiguous,
          ownerNote,
          dueDate,
          dueRaw,
          dueRelative,
          acceptanceCriteria: criteria,
          publicSummary,
          sourceQuotes: [{ quote: unit.quote, segmentSeq: unit.segmentSeq }],
          fieldSources,
        });
      }
    }
    return candidates;
  }

  async verify(input: VerifyInput): Promise<VerifyResult> {
    const sentences: { source: string; text: string }[] = [];
    const unreadable: string[] = [];
    for (const doc of input.evidenceDocs) {
      if (!doc.readable) {
        unreadable.push(doc.name);
        continue;
      }
      const parts = doc.text
        .split(/[。；;！!？?\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length === 0 && doc.text.trim()) parts.push(doc.text.trim());
      for (const p of parts.slice(0, 400)) sentences.push({ source: doc.name, text: p.slice(0, 500) });
    }
    const negationRe = /未找到|未提供|未提交|未完成|未包含|未包含|未通过|不通过|不满足|不符合|尚未|尚无|缺失|缺少|无相关|没有|并未|没能|不完整|失败|无法提供|无法确认|未核对|未确认/;
    const criteriaResults: CriterionResult[] = [];
    const allDoubts: string[] = [];
    if (unreadable.length) {
      allDoubts.push(`附件无法读取：${unreadable.join('、')}`);
    }
    for (const criterion of input.criteria) {
      const concepts = splitConcepts(criterion);
      const evidence: { source: string; quote: string }[] = [];
      const doubts: string[] = [];
      let allMet = true;
      for (const concept of concepts) {
        const hits = sentences.filter((s) => s.text.includes(concept));
        const positive = hits.filter((s) => !negationRe.test(s.text));
        const negative = hits.filter((s) => negationRe.test(s.text));
        if (positive.length > 0 && negative.length === 0) {
          evidence.push({ source: positive[0].source, quote: positive[0].text });
        } else if (negative.length > 0) {
          allMet = false;
          doubts.push(`证据与标准「${concept}」矛盾或显示尚未完成：${negative[0].source}「${negative[0].text.slice(0, 80)}」`);
        } else {
          allMet = false;
          doubts.push(`未找到「${concept}」的可定位证据`);
        }
      }
      if (concepts.length === 0) {
        allMet = false;
        doubts.push('验收标准过于笼统，无法定位证据');
      }
      const uniqEvidence = evidence.filter((e, i, arr) => arr.findIndex((x) => x.source === e.source && x.quote === e.quote) === i);
      criteriaResults.push({ criterion, met: allMet, evidence: uniqEvidence, ...(doubts.length ? { doubts } : {}) });
      allDoubts.push(...doubts);
    }
    const uniqueDoubts = [...new Set(allDoubts)];
    const decision: 'pass' | 'review' = criteriaResults.every((c) => c.met) && uniqueDoubts.length === 0 ? 'pass' : 'review';
    const metCount = criteriaResults.filter((c) => c.met).length;
    const summary =
      decision === 'pass'
        ? `全部 ${criteriaResults.length} 条验收标准均有可定位证据支持，建议自动办结。`
        : `${criteriaResults.length} 条验收标准中满足 ${metCount} 条，存在 ${uniqueDoubts.length} 个疑点，转人工复核。`;
    return { criteria: criteriaResults, decision, doubts: uniqueDoubts, summary };
  }

  async summarize(input: SummarizeInput): Promise<string> {
    const statusLabel: Record<string, string> = {
      in_progress: '执行中',
      pending_acceptance: '待验收',
      pending_review: '待复核',
      done: '已办结',
      revoked: '已撤销',
    };
    const last = input.events[input.events.length - 1];
    return `【AI整理】${input.itemTitle}：当前${statusLabel[input.status] ?? input.status}，截止 ${input.dueDate}。${last ? `最新进展：${last.text.slice(0, 120)}（${last.at.slice(0, 10)}）` : '暂无进展更新'}。`;
  }

  async generateMinutes(input: GenerateMinutesInput): Promise<GeneratedMinutesDraft> {
    return buildRuleBasedMinutes(input);
  }
}

export function splitConcepts(criterion: string): string[] {
  let s = criterion.trim().replace(/^[：:\s]+|[。．.!！]+$/g, '');
  s = s.replace(/^(?:需|须|应|应当|要|必须|请|务必|并|且|同时|能够|可以|完成|提交|提供|附上|上传|给出|包含|包括|具有|具备|达到|确保|保证|做到|通过)\s*/, '');
  const rawParts = s.split(/以及|并且|和|与|及|、|,|，|；|;|\s{2,}/);
  const concepts: string[] = [];
  for (const part of rawParts) {
    const cleaned = part
      .trim()
      .replace(/^(?:需|须|应|要|必须|请|务必|提交|提供|附上|上传|完成|给出)\s*/, '')
      .replace(/^(?:一份|相关的|相关|有效的|有效|完整的|完整|可核验的|可核验)\s*/, '')
      .replace(/[。．.!！]+$/g, '')
      .trim();
    if (cleaned.length >= 2 && !['材料', '资料', '内容'].includes(cleaned)) concepts.push(cleaned);
  }
  return [...new Set(concepts)];
}
