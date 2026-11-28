import { isRecord } from '@/utils/helpers';

export function normalizeAppealUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const text = value.trim();
  if (!/^https:\/\//i.test(text)) return;
  try {
    const url = new URL(text);
    if (url.protocol === 'https:' && !url.username && !url.password) return text;
  } catch {
    return;
  }
}

export class AntigravityAppealError extends Error {
  readonly status = 403;
  readonly appealUrl: string;
  constructor(message: string, appealUrl: string) {
    super(message.includes(appealUrl) ? message : `${message}\n${appealUrl}`);
    this.appealUrl = appealUrl;
  }
}

export function getAntigravityAppealError(status: number, body: unknown) {
  if (status !== 403 || !isRecord(body) || !isRecord(body.error)) return;
  const error = body.error;
  if (!Array.isArray(error.details)) return;
  for (const detail of error.details) {
    if (
      !isRecord(detail) ||
      detail['@type'] !== 'type.googleapis.com/google.rpc.ErrorInfo' ||
      detail.reason !== 'TOS_VIOLATION' ||
      !isRecord(detail.metadata)
    )
      continue;
    const url = normalizeAppealUrl(detail.metadata.appeal_url);
    if (url) {
      const message = typeof error.message === 'string' ? error.message : 'TOS_VIOLATION';
      return new AntigravityAppealError(`403 ${message}`, url);
    }
  }
}
