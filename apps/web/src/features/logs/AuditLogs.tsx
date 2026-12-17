import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { IconRefreshCw } from '@/components/ui/icons';
import { PaginationControls } from '@/features/monitoring/components/MonitoringShared';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import {
  logsApi,
  type AuditLogItem,
  type AuditLogsQuery,
  type AuditLogsResponse,
} from '@/services/api/logs';
import { useAuthStore } from '@/stores';
import { formatUnixTimestamp } from '@/utils/format';
import {
  DEFAULT_REQUEST_LOG_PAGE_SIZE,
  REQUEST_LOG_PAGE_SIZE_OPTIONS,
} from './requestLogPagination';
import styles from './LogsPage.module.scss';

const emptyFilters = { q: '', method: '', result: '', from: '', to: '' };

const secretPattern =
  /sk-|sess-|ghp_|github_pat_|AIza|hf_|pk_|rk_|eyJ|bearer|token|secret|api[-_ ]?key|[a-z0-9]{40,}/i;

function CredentialTarget({ item }: { item: AuditLogItem }) {
  const { t } = useTranslation();
  if (
    item.action !== 'credential' ||
    item.method !== 'PATCH' ||
    (item.route !== '/v0/management/auth-files/status' &&
      item.route !== '/v8/management/credentials/status')
  )
    return null;

  const { authFile, authIndex, authCount } = item;
  const parts = [];
  if (
    typeof authFile === 'string' &&
    authFile.length <= 255 &&
    /^[\p{L}\p{N}_@+.-][\p{L}\p{N}_@+.() -]*\.json$/iu.test(authFile) &&
    !secretPattern.test(authFile)
  ) {
    parts.push(t('logs.audit.credential', { name: authFile }));
  }
  if (typeof authCount === 'number' && Number.isSafeInteger(authCount) && authCount > 0) {
    parts.push(t('logs.audit.credential_count', { count: authCount }));
  } else if (
    typeof authIndex === 'string' &&
    /^[a-z0-9_-]{1,32}$/i.test(authIndex) &&
    !secretPattern.test(authIndex)
  ) {
    parts.push(`${t('monitoring.auth_index')}: ${authIndex}`);
  }
  return parts.length ? <div className={styles.auditTarget}>{parts.join(' · ')}</div> : null;
}

export function AuditLogs() {
  const { t } = useTranslation();
  const buttons = t('logs.audit.buttons', { returnObjects: true }) as Record<string, string>;
  const apiBase = useAuthStore((s) => s.apiBase);
  const managementKey = useAuthStore((s) => s.managementKey);
  const connected = useAuthStore((s) => s.connectionStatus === 'connected');
  const [draft, setDraft] = useState(emptyFilters);
  const [query, setQuery] = useState<AuditLogsQuery>({
    page: 1,
    pageSize: DEFAULT_REQUEST_LOG_PAGE_SIZE,
  });
  const [response, setResponse] = useState<AuditLogsResponse | null>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const data = await logsApi.fetchAuditLogs({ apiBase, managementKey }, query, signal);
        if (!signal.aborted) setResponse(data);
      } catch (err) {
        if (!signal.aborted) {
          setResponse(undefined);
          setError(err instanceof Error ? err.message : t('logs.load_error'));
        }
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [apiBase, managementKey, connected, query, t]);

  const refresh = () => setQuery({ ...query });
  useHeaderRefresh(refresh, connected);
  const { pageSize } = query;
  return (
    <Card
      title={t('logs.audit.title')}
      extra={
        <Button
          variant="secondary"
          size="sm"
          onClick={refresh}
          disabled={!connected}
          loading={loading}
        >
          <IconRefreshCw size={15} /> {t('common.refresh')}
        </Button>
      }
    >
      <div className={styles.requestLogLayout}>
        <div className="hint">{t('logs.audit.description')}</div>
        <form
          className={styles.auditFilters}
          onSubmit={(event) => {
            event.preventDefault();
            const keyword = draft.q.trim();
            const button = Object.keys(buttons).find(
              (key) => buttons[key].toLowerCase() === keyword.toLowerCase()
            );
            setQuery({
              ...draft,
              q: button ?? keyword,
              page: 1,
              pageSize,
              from: draft.from ? Date.parse(draft.from) / 1000 : undefined,
              to: draft.to ? Date.parse(draft.to) / 1000 + 59 : undefined,
            });
          }}
        >
          <Input
            label={t('logs.audit.search')}
            placeholder={t('logs.audit.placeholder')}
            type="search"
            value={draft.q}
            onChange={(e) => setDraft({ ...draft, q: e.target.value })}
          />
          <div className="form-group">
            <label htmlFor="audit-method">{t('logs.filter_method')}</label>
            <Select
              id="audit-method"
              value={draft.method}
              options={['', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((value) => ({
                value,
                label: value || t('logs.audit.all'),
              }))}
              onChange={(method) => setDraft({ ...draft, method })}
            />
          </div>
          <div className="form-group">
            <label htmlFor="audit-result">{t('logs.audit.result')}</label>
            <Select
              id="audit-result"
              value={draft.result}
              options={[
                { value: '', label: t('logs.audit.all') },
                { value: 'success', label: t('common.success') },
                { value: 'failure', label: t('common.failure') },
              ]}
              onChange={(result) => setDraft({ ...draft, result })}
            />
          </div>
          <Input
            label={t('logs.request_logs_filter_from')}
            type="datetime-local"
            max={draft.to || undefined}
            value={draft.from}
            onChange={(e) => setDraft({ ...draft, from: e.target.value })}
          />
          <Input
            label={t('logs.request_logs_filter_to')}
            type="datetime-local"
            min={draft.from || undefined}
            value={draft.to}
            onChange={(e) => setDraft({ ...draft, to: e.target.value })}
          />
          <div className={styles.requestLogFilterActions}>
            <Button type="submit" disabled={!connected || loading}>
              {t('logs.request_logs_filter_apply')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setDraft(emptyFilters);
                setQuery({ page: 1, pageSize });
              }}
            >
              {t('logs.request_logs_filter_reset')}
            </Button>
          </div>
        </form>
        {!connected && <div className="hint">{t('common.disconnected')}</div>}
        {error && (
          <div role="alert" className="error-box">
            {error}
          </div>
        )}
        {response === null && <EmptyState title={t('logs.audit.unsupported')} />}
        {response?.total === 0 && <EmptyState title={t('logs.audit.empty')} />}
        {response && response.total > 0 && (
          <>
            <div className={styles.auditTable} aria-busy={loading}>
              <table>
                <thead>
                  <tr>
                    <th>{t('logs.audit.time')}</th>
                    <th>{t('logs.audit.button')}</th>
                    <th>{t('logs.audit.source')}</th>
                    <th>{t('logs.audit.result')}</th>
                    <th>{t('logs.audit.duration')}</th>
                  </tr>
                </thead>
                <tbody>
                  {response.items.map((item) => {
                    const success = item.status >= 200 && item.status < 400;
                    const [section, control] = item.button?.split('.') ?? [];
                    const sectionName =
                      section === 'monitoring_center'
                        ? t('monitoring.codex_inspection_title')
                        : section && t(`nav.${section}`);
                    return (
                      <tr key={item.id}>
                        <td>{formatUnixTimestamp(item.timestamp)}</td>
                        <td>
                          <strong>
                            {sectionName && Object.prototype.hasOwnProperty.call(buttons, control)
                              ? `${sectionName} → ${buttons[control]}`
                              : `${t('logs.audit.api')} · ${t(`logs.audit.actions.${item.action}`, { defaultValue: item.action })}`}
                          </strong>
                          <CredentialTarget item={item} />
                          <code>
                            {item.method} {item.route}
                          </code>
                        </td>
                        <td>{item.clientIp}</td>
                        <td>
                          <span className={`status-badge ${success ? 'success' : 'error'}`}>
                            {t(success ? 'common.success' : 'common.failure')} · {item.status}
                          </span>
                        </td>
                        <td>{item.durationMs} ms</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationControls
              count={response.total}
              currentPage={response.page}
              totalPages={response.totalPages}
              startItem={(response.page - 1) * response.pageSize + 1}
              endItem={Math.min(response.page * response.pageSize, response.total)}
              pageSize={response.pageSize}
              pageSizeOptions={REQUEST_LOG_PAGE_SIZE_OPTIONS}
              onPageChange={(page) => setQuery({ ...query, page })}
              onPageSizeChange={(size) => setQuery({ ...query, page: 1, pageSize: size })}
              t={t}
            />
          </>
        )}
      </div>
    </Card>
  );
}
