/**
 * 日志相关 API
 */

import { apiClient, createScopedApiRequestConfig, type ApiClientRequestScope } from './client';
import { MANAGEMENT_API_PREFIX } from '@/utils/constants';
import { LOGS_DOWNLOAD_TIMEOUT_MS, LOGS_TIMEOUT_MS } from '@/utils/constants';

export interface LogsQuery {
  after?: number;
  cursor?: string;
  limit?: number;
}

export interface AuditLogItem {
  id: number;
  timestamp: number;
  action: string;
  button?: string;
  authFile?: string;
  authIndex?: string;
  authCount?: number;
  method: string;
  route: string;
  clientIp: string;
  status: number;
  durationMs: number;
}

export interface AuditLogsResponse {
  items: AuditLogItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface AuditLogsQuery {
  page: number;
  pageSize: number;
  q?: string;
  method?: string;
  result?: string;
  from?: number;
  to?: number;
}

export interface LogsResponse {
  lines: string[];
  'line-count': number;
  'latest-timestamp': number;
  latestAfter?: number;
  nextCursor?: string;
  cursorReset?: boolean;
}

export interface ErrorLogFile {
  name: string;
  size?: number;
  modified?: number;
}

export interface RequestLogFilesQuery {
  page?: number;
  pageSize?: number;
  /** Case-insensitive model substring filter. */
  model?: string;
  /**
   * Request id filter (new-api / gateway id). Matched against the log file
   * name suffix; partial paste is accepted by the backend.
   */
  requestId?: string;
  /** Inclusive lower bound as unix seconds. */
  from?: number;
  /** Inclusive upper bound as unix seconds. */
  to?: number;
}

export interface RequestLogPolicy {
  'request-log'?: boolean;
  'request-log-models'?: string[];
  'request-log-usernames'?: string[];
}

export interface SuccessLogFile {
  name: string;
  size?: number;
  modified?: number;
}

export interface RequestLogFilesResponse {
  files: Array<ErrorLogFile | SuccessLogFile>;
  page?: number;
  pageSize?: number;
  total?: number;
  totalPages?: number;
}

export type ErrorLogsResponse = RequestLogFilesResponse;
export type SuccessLogsResponse = RequestLogFilesResponse;

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const numberValue = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const stringValue = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

const booleanValue = (value: unknown): boolean =>
  value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');

const normalizeRequestLogFile = (value: unknown): ErrorLogFile => {
  const source = asRecord(value);
  const file: ErrorLogFile = { name: String(source.name ?? '') };
  const size = numberValue(source.size);
  const modified = numberValue(source.modified);
  if (size !== undefined) file.size = size;
  if (modified !== undefined) file.modified = modified;
  return file;
};

export const normalizeRequestLogFilesResponse = (value: unknown): RequestLogFilesResponse => {
  const source = asRecord(value);
  const files = Array.isArray(source.files)
    ? source.files.map(normalizeRequestLogFile).filter((file) => file.name.length > 0)
    : [];
  const page = numberValue(source.page);
  const pageSize = numberValue(source.pageSize ?? source.page_size);
  const total = numberValue(source.total);
  const totalPages = numberValue(source.totalPages ?? source.total_pages);
  const response: RequestLogFilesResponse = { files };
  if (page !== undefined) response.page = page;
  if (pageSize !== undefined) response.pageSize = pageSize;
  if (total !== undefined) response.total = total;
  if (totalPages !== undefined) response.totalPages = totalPages;
  return response;
};

const requestLogParams = (query: RequestLogFilesQuery = {}) => {
  const params: Record<string, string | number> = {};
  if (query.page !== undefined) params.page = query.page;
  if (query.pageSize !== undefined) params.page_size = query.pageSize;
  const model = query.model?.trim();
  if (model) params.model = model;
  const requestId = query.requestId?.trim();
  if (requestId) params.request_id = requestId;
  if (query.from !== undefined && Number.isFinite(query.from) && query.from > 0) {
    params.from = Math.floor(query.from);
  }
  if (query.to !== undefined && Number.isFinite(query.to) && query.to > 0) {
    params.to = Math.floor(query.to);
  }
  return params;
};

const newAPIRequestLogsPath = '/observability/logs/requests';
const v8LogConfig = (scope: ApiClientRequestScope) => {
  const config = createScopedApiRequestConfig(scope);
  return {
    ...config,
    baseURL: `${config.baseURL?.slice(0, -MANAGEMENT_API_PREFIX.length) ?? ''}/v8/management`,
  };
};
const newAPIRequestLogPolicyPath = '/config/observability/logs';

const hasHttpStatus = (error: unknown, status: number): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'status' in error &&
  (error as { status?: unknown }).status === status;

export const supportsSelectiveRequestLogs = (
  policy: unknown
): policy is RequestLogPolicy & {
  'request-log-models': string[];
  'request-log-usernames': string[];
} => {
  if (typeof policy !== 'object' || policy === null) return false;
  const config = policy as RequestLogPolicy;
  return (
    Array.isArray(config['request-log-models']) &&
    config['request-log-models'].every((name) => typeof name === 'string') &&
    Array.isArray(config['request-log-usernames']) &&
    config['request-log-usernames'].every((name) => typeof name === 'string')
  );
};

export const normalizeLogsResponse = (value: unknown): LogsResponse => {
  const source = asRecord(value);
  const lines = Array.isArray(source.lines) ? source.lines.map((line) => String(line ?? '')) : [];
  const lineCount = numberValue(source['line-count'] ?? source.lineCount) ?? lines.length;
  const latestTimestamp = numberValue(source['latest-timestamp'] ?? source.latestTimestamp) ?? 0;
  const rawLatestAfter =
    numberValue(source.latestAfter ?? source.latest_after ?? source['latest-after']) ??
    latestTimestamp;
  const latestAfter = rawLatestAfter > 0 ? rawLatestAfter : undefined;
  const nextCursor = stringValue(source['next-cursor'] ?? source.nextCursor ?? source.next_cursor);

  return {
    lines,
    'line-count': lineCount,
    'latest-timestamp': latestTimestamp,
    latestAfter,
    nextCursor,
    cursorReset: booleanValue(source['cursor-reset'] ?? source.cursorReset ?? source.cursor_reset),
  };
};

export const logsApi = {
  async fetchAuditLogs(
    scope: ApiClientRequestScope,
    query: AuditLogsQuery,
    signal?: AbortSignal
  ): Promise<AuditLogsResponse | null> {
    const { q, method, result, ...pagination } = query;
    try {
      const data = await apiClient.get<AuditLogsResponse>('/observability/logs/audit', {
        ...v8LogConfig(scope),
        params: {
          ...requestLogParams(pagination),
          q: q?.trim() || undefined,
          method: method || undefined,
          result: result || undefined,
        },
        timeout: LOGS_TIMEOUT_MS,
        signal,
      });
      if (!Array.isArray(data?.items)) throw new Error('Invalid audit log response');
      return data;
    } catch (error) {
      if (hasHttpStatus(error, 404)) return null;
      throw error;
    }
  },

  async getNewAPIRequestLogPolicy(
    scope: ApiClientRequestScope
  ): Promise<RequestLogPolicy | null> {
    try {
      return await apiClient.get<RequestLogPolicy>(
        newAPIRequestLogPolicyPath,
        v8LogConfig(scope)
      );
    } catch (error: unknown) {
      if (hasHttpStatus(error, 404)) return null;
      throw error;
    }
  },

  updateNewAPIRequestLogPolicy: (scope: ApiClientRequestScope, policy: RequestLogPolicy) =>
    apiClient.patch(newAPIRequestLogPolicyPath, policy, v8LogConfig(scope)),

  async fetchNewAPIUserLogs(
    scope: ApiClientRequestScope,
    userId: string,
    page: number,
    pageSize: number
  ): Promise<RequestLogFilesResponse> {
    const data = await apiClient.get(newAPIRequestLogsPath, {
      ...v8LogConfig(scope),
      params: { new_api_user_id: userId, ...requestLogParams({ page, pageSize }) },
      timeout: LOGS_TIMEOUT_MS,
    });
    return normalizeRequestLogFilesResponse(data);
  },

  downloadNewAPIUserLog: (scope: ApiClientRequestScope, userId: string, name: string) =>
    apiClient.getRaw(`${newAPIRequestLogsPath}/file/${encodeURIComponent(name)}`, {
      ...v8LogConfig(scope),
      params: { new_api_user_id: userId },
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),

  async fetchLogs(params: LogsQuery = {}): Promise<LogsResponse> {
    const data = await apiClient.get('/logs', { params, timeout: LOGS_TIMEOUT_MS });
    return normalizeLogsResponse(data);
  },

  clearLogs: () => apiClient.delete('/logs'),

  fetchErrorLogs: async (query: RequestLogFilesQuery = {}): Promise<ErrorLogsResponse> => {
    const params = requestLogParams(query);
    const data = await apiClient.get('/request-error-logs', {
      ...(Object.keys(params).length > 0 ? { params } : {}),
      timeout: LOGS_TIMEOUT_MS,
    });
    return normalizeRequestLogFilesResponse(data);
  },

  downloadErrorLog: (filename: string) =>
    apiClient.getRaw(`/request-error-logs/${encodeURIComponent(filename)}`, {
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),

  downloadFormattedErrorLog: (filename: string) =>
    apiClient.getRaw(`/request-error-logs/${encodeURIComponent(filename)}/formatted`, {
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),

  fetchSuccessLogs: async (query: RequestLogFilesQuery = {}): Promise<SuccessLogsResponse> => {
    const params = requestLogParams(query);
    try {
      const data = await apiClient.get('/request-success-logs', {
        ...(Object.keys(params).length > 0 ? { params } : {}),
        timeout: LOGS_TIMEOUT_MS,
      });
      return normalizeRequestLogFilesResponse(data);
    } catch (error: unknown) {
      if (hasHttpStatus(error, 404)) {
        return { files: [] };
      }
      throw error;
    }
  },

  downloadSuccessLog: (filename: string) =>
    apiClient.getRaw(`/request-success-logs/${encodeURIComponent(filename)}`, {
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),

  downloadFormattedSuccessLog: (filename: string) =>
    apiClient.getRaw(`/request-success-logs/${encodeURIComponent(filename)}/formatted`, {
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),

  downloadRequestLogById: (id: string) =>
    apiClient.getRaw(`/request-log-by-id/${encodeURIComponent(id)}`, {
      responseType: 'blob',
      timeout: LOGS_DOWNLOAD_TIMEOUT_MS,
    }),
};
