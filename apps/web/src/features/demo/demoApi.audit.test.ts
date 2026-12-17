import { expect, it } from 'vitest';
import { handleDemoApiRequest } from './demoApi';
import { getDemoEvidenceEpochMs } from './demoFixtures';

it('filters demo audit events before pagination and includes both time boundaries', async () => {
  const path = '/observability/logs/audit';
  const now = Math.floor(getDemoEvidenceEpochMs() / 1000);
  const get = (params: Record<string, string | number>) =>
    handleDemoApiRequest('get', path, undefined, { params });

  await expect(get({ q: 'disable' })).resolves.toMatchObject({
    items: [{ button: 'accounts.disable' }],
    total: 1,
  });
  await expect(get({ result: 'failure', page: 2, page_size: 1 })).resolves.toMatchObject({
    items: [{ action: 'plugin', status: 404 }],
    page: 2,
    pageSize: 1,
    total: 2,
    totalPages: 2,
  });
  await expect(
    get({ q: 'CONFIG', method: 'PATCH', result: 'success', from: now - 900, to: now - 900 })
  ).resolves.toMatchObject({ items: [{ action: 'config', timestamp: now - 900 }] });
  await expect(get({ q: '198.51.100', result: 'success' })).resolves.toMatchObject({
    items: [],
    total: 0,
  });
});
