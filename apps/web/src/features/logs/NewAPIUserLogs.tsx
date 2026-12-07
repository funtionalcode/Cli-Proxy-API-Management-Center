import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { PaginationControls } from '@/features/monitoring/components/MonitoringShared';
import { logsApi, type RequestLogFilesResponse } from '@/services/api/logs';
import { useAuthStore } from '@/stores';
import { downloadBlob } from '@/utils/download';
import { formatUnixTimestamp } from '@/utils/format';
import {
  DEFAULT_REQUEST_LOG_PAGE_SIZE,
  REQUEST_LOG_PAGE_SIZE_OPTIONS,
} from './requestLogPagination';
import styles from './LogsPage.module.scss';

export function NewAPIUserLogs() {
  const { t } = useTranslation();
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);
  const connected = useAuthStore((state) => state.connectionStatus === 'connected');
  const scope = { apiBase, managementKey };
  const [draft, setDraft] = useState('');
  const [userId, setUserId] = useState('');
  const [pageSize, setPageSize] = useState(DEFAULT_REQUEST_LOG_PAGE_SIZE);
  const [result, setResult] = useState<RequestLogFilesResponse>();
  const [loading, setLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');

  const load = async (id: string, page: number, size = pageSize) => {
    setLoading(true);
    setError('');
    setResult(undefined);
    setUserId(id);
    setPageSize(size);
    try {
      setResult(await logsApi.fetchNewAPIUserLogs(scope, id, page, size));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('logs.error_logs_load_error'));
    } finally {
      setLoading(false);
    }
  };

  const download = async (name: string) => {
    setDownloading(true);
    setError('');
    try {
      const response = await logsApi.downloadNewAPIUserLog(scope, userId, name);
      downloadBlob({ filename: name, blob: response.data });
    } catch (err) {
      setError(err instanceof Error ? err.message : t('notification.download_failed'));
    } finally {
      setDownloading(false);
    }
  };

  const page = result?.page ?? 1;
  const count = result?.total ?? 0;
  return (
    <Card>
      <div className={`stack ${styles.requestLogLayout}`}>
        <div className="hint">{t('logs.new_api_user_logs_description')}</div>
        <form
          className={styles.requestLogFilterBar}
          onSubmit={(event) => {
            event.preventDefault();
            const id = draft.trim();
            if (connected && !loading && !downloading && /^[1-9]\d*$/.test(id)) void load(id, 1);
          }}
        >
          <Input
            label={t('logs.new_api_user_id')}
            inputMode="numeric"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={!connected || loading}
          />
          <Button
            type="submit"
            loading={loading}
            disabled={!connected || downloading || !/^[1-9]\d*$/.test(draft.trim())}
          >
            {t('logs.new_api_user_logs_search')}
          </Button>
        </form>
        {error && (
          <div className="error-box" role="alert">
            {error}
          </div>
        )}
        {result && count === 0 && <div className="hint">{t('logs.new_api_user_logs_empty')}</div>}
        {result?.files.map((item) => (
          <div className="item-row" key={item.name}>
            <div className="item-meta">
              <div className="item-title">{item.name}</div>
              {!!item.modified && (
                <div className="item-subtitle">{formatUnixTimestamp(item.modified)}</div>
              )}
            </div>
            <Button
              variant="secondary"
              size="sm"
              disabled={!connected || downloading}
              onClick={() => void download(item.name)}
            >
              {t('logs.success_logs_download')}
            </Button>
          </div>
        ))}
        {connected && !downloading && (
          <PaginationControls
            count={count}
            currentPage={page}
            totalPages={result?.totalPages ?? 0}
            startItem={(page - 1) * pageSize + 1}
            endItem={Math.min(page * pageSize, count)}
            pageSize={pageSize}
            pageSizeOptions={REQUEST_LOG_PAGE_SIZE_OPTIONS}
            onPageChange={(next) => void load(userId, next)}
            onPageSizeChange={(next) => void load(userId, 1, next)}
            t={t}
          />
        )}
      </div>
    </Card>
  );
}
