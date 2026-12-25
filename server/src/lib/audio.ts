import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BadFileError } from './fileerrors.ts';
import { ProviderError } from './errors.ts';

export const TARGET_RATE = 16000;

export interface DecodedAudio {
  samples: Float32Array; // mono, at sampleRate
  sampleRate: number;
  durationMs: number;
}

export function parseWav(buffer: Buffer, targetRate = TARGET_RATE): DecodedAudio {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new BadFileError('音频不是有效的 WAV 文件');
  }
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let blockAlign = 0;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      audioFormat = buffer.readUInt16LE(body);
      channels = buffer.readUInt16LE(body + 2);
      sampleRate = buffer.readUInt32LE(body + 4);
      blockAlign = buffer.readUInt16LE(body + 12);
      bitsPerSample = buffer.readUInt16LE(body + 14);
      if (audioFormat === 0xfffe && size >= 26) {
        audioFormat = buffer.readUInt16LE(body + 24);
      }
    } else if (id === 'data') {
      dataStart = body;
      dataSize = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (dataStart < 0 || !channels || !sampleRate || !bitsPerSample) throw new BadFileError('WAV 文件缺少音频数据或格式信息');
  if (![1, 3].includes(audioFormat)) throw new BadFileError('仅支持 PCM 或浮点 WAV 音频');
  const bytesPerSample = bitsPerSample / 8;
  if (![1, 2, 3, 4].includes(bytesPerSample)) throw new BadFileError('不支持的 WAV 位深');
  const frameSize = blockAlign || bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    const frameOffset = dataStart + i * frameSize;
    for (let c = 0; c < channels; c++) {
      const off = frameOffset + c * bytesPerSample;
      let v = 0;
      if (audioFormat === 3 && bitsPerSample === 32) v = buffer.readFloatLE(off);
      else if (bitsPerSample === 8) v = (buffer.readUInt8(off) - 128) / 128;
      else if (bitsPerSample === 16) v = buffer.readInt16LE(off) / 32768;
      else if (bitsPerSample === 24) {
        const raw = buffer.readIntLE(off, 3);
        v = raw / 8388608;
      } else if (bitsPerSample === 32) v = buffer.readInt32LE(off) / 2147483648;
      sum += v;
    }
    mono[i] = sum / channels;
  }
  const durationMs = Math.round((frames / sampleRate) * 1000);
  if (sampleRate === targetRate) return { samples: mono, sampleRate, durationMs };
  const ratio = sampleRate / targetRate;
  const outLen = Math.max(1, Math.floor(frames / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(frames - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = (mono[i0] ?? 0) * (1 - frac) + (mono[i1] ?? 0) * frac;
  }
  return { samples: out, sampleRate: targetRate, durationMs };
}

export function encodeWav(samples: Float32Array, sampleRate = TARGET_RATE): Buffer {
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

function runFfmpeg(ffmpegPath: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      reject(new ProviderError('config', `无法启动 ffmpeg：${e instanceof Error ? e.message : '未知错误'}`));
      return;
    }
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on('error', (e) => {
      reject(new ProviderError('config', `未找到 ffmpeg，无法解码非 WAV 音频：${e.message}`));
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new ProviderError('audio_decode', `音频解码失败：${stderr.split('\n').slice(-2).join(' ').trim() || `退出码 ${code}`}`));
    });
  });
}

export async function decodeAudioBuffer(buffer: Buffer, filename: string, opts: { ffmpegPath?: string } = {}): Promise<DecodedAudio> {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.wav' || (buffer.length > 12 && buffer.toString('ascii', 8, 12) === 'WAVE' && buffer.toString('ascii', 0, 4) === 'RIFF')) {
    try {
      return parseWav(buffer);
    } catch {
      // 非 PCM/浮点的压缩 WAV（如 ADPCM/GSM）回退到 ffmpeg 解码
    }
  }
  const dir = fs.mkdtempSync(path.join((process.env.PERFI_TMP_DIR || os.tmpdir()), 'perfi-audio-'));
  const input = path.join(dir, 'input' + (ext || '.bin'));
  const output = path.join(dir, 'output.wav');
  try {
    fs.writeFileSync(input, buffer);
    await runFfmpeg(opts.ffmpegPath || 'ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-ar', String(TARGET_RATE), '-f', 'wav', output]);
    const wav = parseWav(fs.readFileSync(output));
    return wav;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function decodeAudioFile(filePath: string, filenameHint?: string, opts: { ffmpegPath?: string } = {}): Promise<DecodedAudio> {
  const buffer = fs.readFileSync(filePath);
  return decodeAudioBuffer(buffer, filenameHint || filePath, opts);
}

export async function ensureWav16kMono(filePath: string, filenameHint: string, opts: { ffmpegPath?: string; outPath?: string } = {}): Promise<string> {
  const ext = path.extname(filenameHint || filePath).toLowerCase();
  const buffer = fs.readFileSync(filePath);
  const isWav = ext === '.wav' && buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE';
  if (isWav) {
    try {
      const decoded = parseWav(buffer);
      if (opts.outPath) {
        fs.writeFileSync(opts.outPath, encodeWav(decoded.samples, decoded.sampleRate));
        return opts.outPath;
      }
      return filePath;
    } catch {
      // 压缩 WAV 回退到下方 ffmpeg 转码
    }
  }
  const outPath = opts.outPath || path.join(fs.mkdtempSync(path.join((process.env.PERFI_TMP_DIR || os.tmpdir()), 'perfi-wav-')), 'audio.wav');
  await runFfmpeg(opts.ffmpegPath || 'ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', filePath, '-vn', '-ac', '1', '-ar', String(TARGET_RATE), '-f', 'wav', outPath]);
  return outPath;
}

export async function cropAudioToWav(
  inputPath: string,
  filenameHint: string,
  startMs: number,
  endMs: number,
  outPath: string,
  opts: { ffmpegPath?: string } = {},
): Promise<void> {
  const ext = path.extname(filenameHint || inputPath).toLowerCase();
  const buffer = fs.readFileSync(inputPath);
  const isWav = ext === '.wav' && buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF';
  if (isWav) {
    try {
      const decoded = parseWav(buffer);
      const startSample = Math.max(0, Math.floor((startMs / 1000) * decoded.sampleRate));
      const endSample = Math.min(decoded.samples.length, Math.floor((endMs / 1000) * decoded.sampleRate));
      const slice = decoded.samples.subarray(startSample, Math.max(startSample, endSample));
      fs.writeFileSync(outPath, encodeWav(slice, decoded.sampleRate));
      return;
    } catch {
      // 压缩 WAV 回退到下方 ffmpeg 裁剪转码
    }
  }
  await runFfmpeg(opts.ffmpegPath || 'ffmpeg', [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    (startMs / 1000).toString(),
    '-to',
    (endMs / 1000).toString(),
    '-i',
    inputPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(TARGET_RATE),
    '-f',
    'wav',
    outPath,
  ]);
}
