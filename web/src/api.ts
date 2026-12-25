export class ApiError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, message: string, code = 'error', details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiOptions {
  method?: string;
  body?: unknown;
  formData?: FormData;
}

export async function api<T = any>(path: string, opts: ApiOptions = {}): Promise<T> {
  const method = opts.method ?? (opts.body !== undefined || opts.formData ? 'POST' : 'GET');
  const headers: Record<string, string> = {};
  let payload: BodyInit | undefined;
  if (opts.formData) {
    payload = opts.formData;
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, '无法连接服务，请检查网络或服务是否运行', 'network_error');
  }
  const text = await res.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: { message: text.slice(0, 200) } };
    }
  }
  if (!res.ok) {
    const err = data?.error ?? {};
    throw new ApiError(res.status, err.message || `请求失败（${res.status}）`, err.code || 'error', err.details);
  }
  return data as T;
}

export function uploadFile<T = any>(path: string, file: File, field = 'file', extra: Record<string, string> = {}): Promise<T> {
  const fd = new FormData();
  fd.append(field, file, file.name);
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return api<T>(path, { method: 'POST', formData: fd });
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return '操作失败，请稍后重试';
}
