import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    get: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    getRaw: vi.fn(),
  },
}));

vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./client')>()),
  apiClient: {
    get: mocks.get,
    patch: mocks.patch,
    delete: mocks.delete,
    getRaw: mocks.getRaw,
  },
}));

import { logsApi, normalizeLogsResponse, supportsSelectiveRequestLogs } from './logs';

beforeEach(() => {
  mocks.get.mockReset();
  mocks.patch.mockReset();
  mocks.delete.mockReset();
  mocks.getRaw.mockReset();
});

describe('logs API', () => {
  it('queries audit events on the selected CPA and distinguishes missing support from failure', async () => {
    const scope = { apiBase: 'https://private-cpa.test', managementKey: 'fixture-key' };
    const query = {
      page: 2, pageSize: 20, q: '  /credentials ', method: 'PATCH', result: 'failure',
      from: 1700000000, to: 1700000300,
    };
    const data = { items: [], page: 1, pageSize: 20, total: 0, totalPages: 0 };
    mocks.get.mockResolvedValueOnce(data);
    await expect(logsApi.fetchAuditLogs(scope, query)).resolves.toEqual(data);
    expect(mocks.get).toHaveBeenCalledWith('/observability/logs/audit', expect.objectContaining({
      baseURL: 'https://private-cpa.test/v8/management',
      cpampScopedRequest: true,
      headers: { Authorization: 'Bearer fixture-key' },
      params: {
        page: 2, page_size: 20, q: '/credentials', method: 'PATCH', result: 'failure',
        from: 1700000000, to: 1700000300,
      },
    }));
    mocks.get.mockRejectedValueOnce({ status: 404 });
    await expect(logsApi.fetchAuditLogs(scope, query)).resolves.toBeNull();
    mocks.get.mockRejectedValueOnce({ status: 500 });
    await expect(logsApi.fetchAuditLogs(scope, query)).rejects.toMatchObject({ status: 500 });
  });

  it('reads and atomically updates request log policy through the scoped v8 config path', async () => {
    const scope = { apiBase: 'https://private-cpa.test', managementKey: 'fixture-key' };
    const expectedScope = {
      baseURL: 'https://private-cpa.test/v8/management',
      headers: { Authorization: 'Bearer fixture-key' },
      cpampScopedRequest: true,
    };
    const policy = {
      'request-log': true,
      'request-log-models': ['gpt-5', 'Claude-3'],
      'request-log-usernames': ['Alice'],
    };
    mocks.get.mockResolvedValue(policy);
    mocks.patch.mockResolvedValue({ ok: true });

    await expect(logsApi.getNewAPIRequestLogPolicy(scope)).resolves.toEqual(policy);
    expect(mocks.get).toHaveBeenCalledWith('/config/observability/logs', expectedScope);

    await logsApi.updateNewAPIRequestLogPolicy(scope, policy);
    expect(mocks.patch).toHaveBeenCalledWith('/config/observability/logs', policy, expectedScope);
  });

  it('treats an explicitly unsupported request-log config path as unavailable', async () => {
    mocks.get.mockRejectedValue({ status: 404 });
    await expect(
      logsApi.getNewAPIRequestLogPolicy({
        apiBase: 'https://private-cpa.test',
        managementKey: 'fixture-key',
      })
    ).resolves.toBeNull();
  });

  it('does not turn request-log config failures other than 404 into legacy fallback', async () => {
    const failure = { status: 503 };
    mocks.get.mockRejectedValue(failure);
    await expect(
      logsApi.getNewAPIRequestLogPolicy({
        apiBase: 'https://private-cpa.test',
        managementKey: 'fixture-key',
      })
    ).rejects.toEqual(failure);
  });

  it('requires both filter arrays before enabling selective request-log controls', () => {
    expect(supportsSelectiveRequestLogs({ 'request-log': true })).toBe(false);
    expect(
      supportsSelectiveRequestLogs({
        'request-log-models': [],
        'request-log-usernames': [],
      })
    ).toBe(true);
  });

  it('uses the selected CPA management origin and exact user ID for list and download', async () => {
    mocks.get.mockResolvedValue({ files: [{ name: 'chat request.log' }], page: 2, total: 31 });
    const scope = { apiBase: 'https://private-cpa.test', managementKey: 'fixture-key' };
    const expectedScope = {
      baseURL: 'https://private-cpa.test/v8/management',
      headers: { Authorization: 'Bearer fixture-key' },
      cpampScopedRequest: true,
    };

    await expect(logsApi.fetchNewAPIUserLogs(scope, '42', 2, 20)).resolves.toEqual({
      files: [{ name: 'chat request.log' }],
      page: 2,
      total: 31,
    });
    expect(mocks.get).toHaveBeenCalledWith('/observability/logs/requests', {
      ...expectedScope,
      params: { new_api_user_id: '42', page: 2, page_size: 20 },
      timeout: expect.any(Number),
    });

    await logsApi.downloadNewAPIUserLog(scope, '42', 'chat request.log');
    expect(mocks.getRaw).toHaveBeenCalledWith(
      '/observability/logs/requests/file/chat%20request.log',
      {
        ...expectedScope,
        params: { new_api_user_id: '42' },
        responseType: 'blob',
        timeout: expect.any(Number),
      }
    );
  });

  it('normalizes legacy timestamp-based log responses', () => {
    expect(
      normalizeLogsResponse({
        lines: ['a', 'b'],
        'line-count': 2,
        'latest-timestamp': 123,
      })
    ).toEqual({
      lines: ['a', 'b'],
      'line-count': 2,
      'latest-timestamp': 123,
      latestAfter: 123,
      nextCursor: undefined,
      cursorReset: false,
    });
  });

  it('normalizes cursor-based log responses', () => {
    expect(
      normalizeLogsResponse({
        lines: ['next'],
        lineCount: '1',
        latestAfter: '456',
        'next-cursor': 'cursor-2',
        'cursor-reset': 'true',
      })
    ).toEqual({
      lines: ['next'],
      'line-count': 1,
      'latest-timestamp': 0,
      latestAfter: 456,
      nextCursor: 'cursor-2',
      cursorReset: true,
    });
  });

  it('passes cursor, after, and limit query params when fetching logs', async () => {
    mocks.get.mockResolvedValue({ lines: [] });

    await logsApi.fetchLogs({ cursor: 'cursor-1', after: 123, limit: 100 });

    expect(mocks.get).toHaveBeenCalledWith('/logs', {
      params: { cursor: 'cursor-1', after: 123, limit: 100 },
      timeout: expect.any(Number),
    });
  });

  it('treats a missing success log list endpoint as an empty list', async () => {
    mocks.get.mockRejectedValue(
      Object.assign(new Error('Request failed with status code 404'), { status: 404 })
    );

    await expect(logsApi.fetchSuccessLogs({ page: 2, pageSize: 50 })).resolves.toEqual({
      files: [],
    });

    expect(mocks.get).toHaveBeenCalledWith('/request-success-logs', {
      params: { page: 2, page_size: 50 },
      timeout: expect.any(Number),
    });
  });

  it('passes model, request id, and time filters when fetching request logs', async () => {
    mocks.get.mockResolvedValue({ files: [] });

    await logsApi.fetchErrorLogs({
      page: 1,
      pageSize: 20,
      model: ' gpt-5 ',
      requestId: ' 202607311301428373439638268d9d6tX6BBjia ',
      from: 1700000000,
      to: 1700003600,
    });

    expect(mocks.get).toHaveBeenCalledWith('/request-error-logs', {
      params: {
        page: 1,
        page_size: 20,
        model: 'gpt-5',
        request_id: '202607311301428373439638268d9d6tX6BBjia',
        from: 1700000000,
        to: 1700003600,
      },
      timeout: expect.any(Number),
    });
  });

  it('keeps non-404 success log list errors visible', async () => {
    const serverError = Object.assign(new Error('server unavailable'), { status: 500 });
    mocks.get.mockRejectedValue(serverError);

    await expect(logsApi.fetchSuccessLogs()).rejects.toBe(serverError);
  });
});
