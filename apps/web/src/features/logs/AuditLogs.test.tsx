import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { logsApi } from '@/services/api/logs';
import { AuditLogs } from './AuditLogs';

vi.mock('@/stores', () => ({
  useAuthStore: (select: (state: object) => unknown) =>
    select({ apiBase: 'https://cpa.test', connectionStatus: 'connected' }),
}));
vi.mock('@/services/api/logs', () => ({ logsApi: { fetchAuditLogs: vi.fn() } }));

it.each(['zh-CN', 'en'])('shows only resolved credential status targets in %s', async (lang) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await i18n.changeLanguage(lang);
  const base = {
    timestamp: 1700000000,
    action: 'credential',
    method: 'PATCH',
    route: '/v0/management/auth-files/status',
    button: 'accounts.disable',
    clientIp: '192.0.2.1',
    durationMs: 8,
    status: 200,
  };
  const items = [
    { ...base, id: 1, authFile: '团队.json', authIndex: 'idx-b' },
    { ...base, id: 2, button: 'accounts.batch_enable', authFile: 'shared.json', authCount: 3 },
    { ...base, id: 3, route: '/v8/management/credentials/status', button: '', authIndex: 'idx-c' },
    { ...base, id: 4 },
    {
      ...base,
      id: 5,
      authFile: 'sk-private-value.json',
      authIndex: 'Bearer abc',
      token: 'private',
    },
    { ...base, id: 6, action: 'auth_denied', status: 401, authFile: 'denied.json' },
  ];
  vi.mocked(logsApi.fetchAuditLogs).mockResolvedValue({
    items,
    page: 1,
    pageSize: 10,
    total: items.length,
    totalPages: 1,
  });
  let view: ReactTestRenderer;
  await act(async () => {
    view = create(<AuditLogs />);
  });
  try {
    const rows = view!.root
      .findByType('tbody')
      .findAllByType('tr')
      .map((row) =>
        row
          .findAllByType('td')[1]
          .findAllByType('div')
          .map((el) => el.children.join(''))
          .join('')
      );
    expect(rows[0]).toContain('团队.json');
    expect(rows[0]).toContain('idx-b');
    expect(rows[1]).toContain('shared.json');
    expect(rows[1]).toContain(lang === 'en' ? '3 credentials affected' : '涉及 3 个凭证');
    expect(rows[2]).toContain('idx-c');
    expect(rows.slice(3)).toEqual(['', '', '']);
    const text = JSON.stringify(view!.toJSON());
    expect(text).toContain(lang === 'en' ? 'Enable selected' : '批量启用');
    expect(text).toContain(base.route);
    expect(text).not.toMatch(/private|Bearer|denied\.json/);
  } finally {
    act(() => view!.unmount());
    vi.unstubAllGlobals();
  }
});
