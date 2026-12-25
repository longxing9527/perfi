const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function nowIso(now: Date = new Date()): string {
  return now.toISOString();
}

export function dateInTz(instant: Date | string, tz: string): string {
  const d = typeof instant === 'string' ? new Date(instant) : instant;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'UTC',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${day}`;
}

export function timeInTz(instant: Date | string, tz: string): string {
  const d = typeof instant === 'string' ? new Date(instant) : instant;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz || 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const min = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${h}:${min}`;
}

export function formatDateTimeInTz(instant: Date | string, tz: string): string {
  return `${dateInTz(instant, tz)} ${timeInTz(instant, tz)}`;
}

export function isValidDateStr(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** a - b in whole days */
export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(ay, am - 1, ad) - Date.UTC(by, bm - 1, bd)) / 86400000);
}

export function weekdayMon1(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7 };

function lastDayOfMonth(year: number, month: number): string {
  const dt = new Date(Date.UTC(year, month, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

export interface DueMatch {
  date: string;
  raw: string;
  relative: boolean;
}

/** Extract a due-date mention from Chinese text relative to baseDate (YYYY-MM-DD, org timezone). */
export function extractDueDate(text: string, baseDate: string): DueMatch | null {
  const [by, bm, bd] = baseDate.split('-').map(Number);
  const suffix = '(?:之前|以前|前|之内|以内|内)?';
  const helpers = (from: number, to: number): DueMatch => {
    const raw = text.slice(from, to).trim();
    return { date: '', raw, relative: true };
  };
  void helpers;

  let m = text.match(new RegExp(`(\\d{4})[-/](\\d{1,2})[-/](\\d{1,2})${suffix}`));
  if (m) {
    const date = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
    if (isValidDateStr(date)) return { date, raw: m[0].trim(), relative: false };
  }

  m = text.match(new RegExp(`(\\d{4})\\s*年\\s*(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]?${suffix}`));
  if (m) {
    const date = `${m[1]}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
    if (isValidDateStr(date)) return { date, raw: m[0].trim(), relative: false };
  }

  m = text.match(new RegExp(`(?<!\\d)(\\d{1,2})\\s*月\\s*(\\d{1,2})\\s*[日号]${suffix}`));
  if (m) {
    let year = by;
    let date = `${year}-${String(Number(m[1])).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
    if (isValidDateStr(date) && diffDays(date, baseDate) < -180) {
      year += 1;
      date = `${year}-${String(Number(m[1])).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
    }
    if (isValidDateStr(date)) return { date, raw: m[0].trim(), relative: true };
  }

  m = text.match(new RegExp(`(下个月|下月|本月|这个月|这月)?\\s*(月底|月末|最后一天)${suffix}`));
  if (m) {
    let y = by;
    let mo = bm;
    if (m[1] === '下个月' || m[1] === '下月') {
      mo += 1;
      if (mo > 12) {
        mo = 1;
        y += 1;
      }
    }
    return { date: lastDayOfMonth(y, mo), raw: m[0].trim(), relative: true };
  }

  m = text.match(new RegExp(`(下个月|下月|本月|这个月|这月)\\s*(?:初|上旬)`));
  if (m) {
    let y = by;
    let mo = bm;
    if (m[1] === '下个月' || m[1] === '下月') {
      mo += 1;
      if (mo > 12) {
        mo = 1;
        y += 1;
      }
    }
    return { date: `${y}-${String(mo).padStart(2, '0')}-01`, raw: m[0].trim(), relative: true };
  }

  m = text.match(new RegExp(`(大后天|后天|明天|明日|今天|今日|今晚)${suffix}`));
  if (m) {
    const map: Record<string, number> = { 大后天: 3, 后天: 2, 明天: 1, 明日: 1, 今天: 0, 今日: 0, 今晚: 0 };
    return { date: addDays(baseDate, map[m[1]]), raw: m[0].trim(), relative: true };
  }

  m = text.match(/(\d{1,2})\s*(?:天|日)(?:内|之内)/);
  if (m) return { date: addDays(baseDate, Number(m[1])), raw: m[0].trim(), relative: true };

  m = text.match(/(?<![一二三四五六七八九十\d])三日内/);
  if (m) return { date: addDays(baseDate, 3), raw: m[0], relative: true };

  m = text.match(new RegExp(`(下下|下|本|这)?(?:周|星期|礼拜)([一二三四五六日天1-7])${suffix}`));
  if (m) {
    const target = CN_NUM[m[2]];
    const prefix = m[1] ?? '';
    const dow = weekdayMon1(baseDate);
    const monday = addDays(baseDate, -(dow - 1));
    let date: string;
    if (prefix === '本' || prefix === '这') date = addDays(monday, target - 1);
    else if (prefix === '下') date = addDays(monday, 7 + target - 1);
    else if (prefix === '下下') date = addDays(monday, 14 + target - 1);
    else {
      let delta = (target - dow + 7) % 7;
      if (delta === 0) delta = 0;
      date = addDays(baseDate, delta);
    }
    return { date, raw: m[0].trim(), relative: true };
  }

  m = text.match(new RegExp(`(本|这|下)周(?:内|之内|期间)?${suffix}`));
  if (m) {
    const dow = weekdayMon1(baseDate);
    const monday = addDays(baseDate, -(dow - 1));
    const date = m[1] === '下' ? addDays(monday, 13) : addDays(monday, 6);
    return { date, raw: m[0].trim(), relative: true };
  }

  return null;
}

export function extractAllDueDates(text: string, baseDate: string): DueMatch[] {
  const out: DueMatch[] = [];
  const re = /(?:\d{4}\s*年\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]|(?:下个月|下月|本月|这个月|这月)?\s*(?:月底|月末|初|上旬)|大后天|后天|明天|明日|今天|今日|今晚|(?:下下|下|本|这)?(?:周|星期|礼拜)[一二三四五六日天1-7]|\d{1,2}\s*(?:天|日)(?:内|之内)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const dm = extractDueDate(m[0], baseDate);
    if (dm) out.push(dm);
  }
  return out;
}
