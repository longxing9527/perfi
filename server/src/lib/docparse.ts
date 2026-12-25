import path from 'node:path';
import { unzipSync } from 'fflate';
import { BadFileError } from './fileerrors.ts';

export type FileCategory = 'minutes' | 'evidence' | 'audio' | 'voice-sample';

const EXT = (name: string) => path.extname(name).toLowerCase();

export function isSupportedMinutes(filename: string): boolean {
  return ['.txt', '.docx'].includes(EXT(filename));
}

/** Meeting recording extensions: all non-WAV formats are decoded to 16k mono WAV via ffmpeg during transcription. */
export const AUDIO_EXTS = [
  '.wav', '.mp3', '.m4a', '.mp4', '.aac', '.ogg', '.oga', '.opus', '.flac', '.wma', '.webm', '.amr', '.3gp', '.aiff', '.aif',
] as const;

export function isSupportedAudio(filename: string): boolean {
  return (AUDIO_EXTS as readonly string[]).includes(EXT(filename));
}

export function isSupportedEvidenceText(filename: string): boolean {
  return ['.txt', '.docx', '.pdf'].includes(EXT(filename));
}

export function isSupportedVoiceSample(filename: string): boolean {
  return ['.wav', '.mp3', '.webm', '.ogg', '.m4a', '.aac', '.flac'].includes(EXT(filename));
}

export function mimeFor(filename: string): string {
  const map: Record<string, string> = {
    '.txt': 'text/plain',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.pdf': 'application/pdf',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.webm': 'audio/webm',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/opus',
    '.m4a': 'audio/mp4',
    '.mp4': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.wma': 'audio/x-ms-wma',
    '.amr': 'audio/amr',
    '.3gp': 'audio/3gpp',
    '.aiff': 'audio/aiff',
    '.aif': 'audio/aiff',
  };
  return map[EXT(filename)] ?? 'application/octet-stream';
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

export function extractDocxText(buffer: Buffer): { text: string; paragraphs: string[] } {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    throw new BadFileError('DOCX 文件损坏或不是有效的 DOCX');
  }
  const entry = files['word/document.xml'];
  if (!entry) throw new BadFileError('DOCX 中缺少正文文档');
  let xml = new TextDecoder('utf-8').decode(entry);
  xml = xml.replace(/<w:tab\/>/g, '\t').replace(/<w:(br|cr)[^>]*\/>/g, '\n');
  const paragraphs: string[] = [];
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
  let pm: RegExpExecArray | null;
  while ((pm = paraRe.exec(xml)) !== null) {
    const inner = pm[1];
    let line = '';
    const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|\n|\t/g;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(inner)) !== null) {
      if (tm[1] !== undefined) line += decodeXmlEntities(tm[1]);
      else line += tm[0];
    }
    const cleaned = line.replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim();
    if (cleaned) paragraphs.push(cleaned);
  }
  const text = paragraphs.join('\n');
  return { text, paragraphs };
}

export async function extractPdfText(buffer: Buffer): Promise<{ text: string; paragraphs: string[] }> {
  try {
    const { extractText } = await import('unpdf');
    const res = await extractText(new Uint8Array(buffer), { mergePages: true });
    const raw = String(res.text ?? '');
    const paragraphs = raw
      .split(/\n{2,}/)
      .flatMap((block: string) => block.split('\n').map((l: string) => l.trim()).filter(Boolean));
    const text = paragraphs.join('\n');
    return { text, paragraphs };
  } catch (e) {
    throw new BadFileError(`PDF 解析失败：${e instanceof Error ? e.message : '未知错误'}`);
  }
}

export async function extractTextFile(filename: string, buffer: Buffer): Promise<{ text: string; paragraphs: string[] }> {
  const ext = EXT(filename);
  if (ext === '.txt') {
    const raw = new TextDecoder('utf-8', { fatal: false }).decode(buffer).replace(/^\uFEFF/, '');
    if (raw.includes('\u0000')) throw new BadFileError('TXT 文件包含无法识别的内容');
    const text = raw.replace(/\r\n?/g, '\n').trim();
    const paragraphs = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (paragraphs.length === 0) throw new BadFileError('文本文件内容为空');
    return { text, paragraphs };
  }
  if (ext === '.docx') {
    const res = extractDocxText(buffer);
    if (!res.text.trim()) throw new BadFileError('DOCX 文件未提取到文本');
    return res;
  }
  if (ext === '.pdf') {
    const res = await extractPdfText(buffer);
    if (!res.text.trim()) throw new BadFileError('PDF 未提取到可读文本（可能是扫描件）');
    return res;
  }
  throw new BadFileError('不支持的文件类型，仅支持 TXT、DOCX（成果另支持可提取文本的 PDF）');
}

export function extractMinutesSync(filename: string, buffer: Buffer): { text: string; paragraphs: string[] } {
  const ext = EXT(filename);
  if (ext === '.txt') {
    const raw = new TextDecoder('utf-8', { fatal: false }).decode(buffer).replace(/^\uFEFF/, '');
    if (raw.includes('\u0000')) throw new BadFileError('TXT 文件包含无法识别的内容');
    const text = raw.replace(/\r\n?/g, '\n').trim();
    const paragraphs = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    if (paragraphs.length === 0) throw new BadFileError('文本文件内容为空');
    return { text, paragraphs };
  }
  if (ext === '.docx') {
    const res = extractDocxText(buffer);
    if (!res.text.trim()) throw new BadFileError('DOCX 文件未提取到文本');
    return res;
  }
  throw new BadFileError('纪要仅支持 TXT 或 DOCX 文件');
}

export function validateMinutesFile(filename: string, buffer: Buffer): void {
  if (!isSupportedMinutes(filename)) throw new BadFileError('纪要仅支持 TXT 或 DOCX 文件');
  const ext = EXT(filename);
  if (ext === '.docx') {
    if (!(buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b)) throw new BadFileError('DOCX 文件格式无效');
  }
}

export function validateAudioFile(filename: string, buffer: Buffer): void {
  if (!isSupportedAudio(filename)) {
    throw new BadFileError('录音支持 WAV、MP3、M4A、AAC、OGG/OPUS、FLAC、WMA、AMR、WebM、3GP、AIFF（及 MP4 音轨）格式');
  }
  if (buffer.length < 16) throw new BadFileError('音频文件过小或内容为空，不是有效的音频');
  const ext = EXT(filename);
  const ascii = (start: number, end: number) => buffer.toString('ascii', start, end);
  let ok = false;
  let label = ext.slice(1).toUpperCase();
  switch (ext) {
    case '.wav':
      ok = ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE';
      label = 'WAV';
      break;
    case '.mp3':
      ok = ascii(0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0);
      label = 'MP3';
      break;
    case '.m4a':
    case '.mp4':
    case '.3gp':
      ok = ascii(4, 8) === 'ftyp';
      label = ext === '.m4a' ? 'M4A' : 'MP4/3GP';
      break;
    case '.aac':
      ok = ascii(0, 4) === 'ADIF' || ascii(0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0);
      label = 'AAC';
      break;
    case '.ogg':
    case '.oga':
    case '.opus':
      ok = ascii(0, 4) === 'OggS';
      label = ext === '.opus' ? 'OPUS' : 'OGG';
      break;
    case '.flac':
      ok = ascii(0, 4) === 'fLaC';
      break;
    case '.wma':
      ok = buffer[0] === 0x30 && buffer[1] === 0x26 && buffer[2] === 0xb2 && buffer[3] === 0x75;
      label = 'WMA';
      break;
    case '.webm':
      ok = buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
      label = 'WebM';
      break;
    case '.amr':
      ok = ascii(0, 5) === '#!AMR';
      label = 'AMR';
      break;
    case '.aiff':
    case '.aif':
      ok = ascii(0, 4) === 'FORM';
      label = 'AIFF';
      break;
    default:
      ok = false;
  }
  if (!ok) throw new BadFileError(`${label} 文件格式无效，或文件内容与扩展名不符`);
}
