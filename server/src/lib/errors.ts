export class AppError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(status: number, message: string, code = 'bad_request', details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, code = 'bad_request', details?: unknown): AppError {
  return new AppError(400, message, code, details);
}

export function unauthorized(message = '请先登录'): AppError {
  return new AppError(401, message, 'unauthorized');
}

export function forbidden(message = '没有权限执行该操作'): AppError {
  return new AppError(403, message, 'forbidden');
}

export function notFound(message = '资源不存在'): AppError {
  return new AppError(404, message, 'not_found');
}

export function conflict(message: string, code = 'conflict'): AppError {
  return new AppError(409, message, code);
}

export class ProviderError extends Error {
  kind: string;
  retryable: boolean;
  status: number | null;

  constructor(kind: string, message: string, status: number | null = null) {
    super(message);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = status;
    this.retryable = !['auth', 'config'].includes(kind);
  }
}
