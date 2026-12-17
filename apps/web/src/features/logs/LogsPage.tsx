import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { ToggleSwitch } from '@/components/ui/ToggleSwitch';
import {
  IconChevronDown,
  IconChevronUp,
  IconCode,
  IconDownload,
  IconEyeOff,
  IconRefreshCw,
  IconSearch,
  IconSlidersHorizontal,
  IconTimer,
  IconTrash2,
  IconX,
} from '@/components/ui/icons';
import { useHeaderRefresh } from '@/hooks/useHeaderRefresh';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { useAuthStore, useConfigStore, useNotificationStore } from '@/stores';
import { logsApi } from '@/services/api/logs';
import {
  supportsSelectiveRequestLogs,
  type LogsQuery,
  type LogsResponse,
  type RequestLogPolicy,
} from '@/services/api/logs';
import { configApi } from '@/services/api/config';
import { copyToClipboard } from '@/utils/clipboard';
import { downloadBlob } from '@/utils/download';
import { MANAGEMENT_API_PREFIX } from '@/utils/constants';
import { formatUnixTimestamp } from '@/utils/format';
import { PaginationControls } from '@/features/monitoring/components/MonitoringShared';
import { HTTP_METHODS, STATUS_GROUPS, resolveStatusGroup, type LogState } from './hooks/logTypes';
import { parseLogLine } from './hooks/logParsing';
import { useLogFilters } from './hooks/useLogFilters';
import { isNearBottom, useLogScroller } from './hooks/useLogScroller';
import { isFileLogsAvailable } from './logFeatureAvailability';
import { NewAPIUserLogs } from './NewAPIUserLogs';
import { AuditLogs } from './AuditLogs';
import {
  DEFAULT_REQUEST_LOG_PAGE_SIZE,
  normalizeRequestLogPageSize,
  REQUEST_LOG_PAGE_SIZE_OPTIONS,
} from './requestLogPagination';
import styles from './LogsPage.module.scss';

interface ErrorLogItem {
  name: string;
  size?: number;
  modified?: number;
}

// 初始只渲染最近 100 行，滚动到顶部再逐步加载更多（避免一次性渲染过多导致卡顿）
const INITIAL_DISPLAY_LINES = 100;
const MAX_BUFFER_LINES = 10000;
const LONG_PRESS_MS = 650;
const LONG_PRESS_MOVE_THRESHOLD = 10;

const getErrorMessage = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (typeof err !== 'object' || err === null) return '';
  if (!('message' in err)) return '';

  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' ? message : '';
};

const getFormattedLogFilename = (name: string): string => {
  if (/\.log$/i.test(name)) return name.replace(/\.log$/i, '.formatted.txt');
  return `${name}.formatted.txt`;
};

const parseLogsTabParam = (value: string | null): TabType =>
  value === 'errors' || value === 'success' || value === 'new-api' || value === 'audit'
    ? value
    : 'logs';

type TabType = 'logs' | 'errors' | 'success' | 'new-api' | 'audit';
type LogPosition = Pick<LogsQuery, 'after' | 'cursor'>;

const buildLogsQuery = (incremental: boolean, position: LogPosition): LogsQuery => {
  if (!incremental) return { limit: MAX_BUFFER_LINES };

  const params: LogsQuery = { limit: MAX_BUFFER_LINES };
  if (position.cursor) {
    params.cursor = position.cursor;
  }
  if (position.after !== undefined && position.after > 0) {
    params.after = position.after;
  }
  return params;
};


interface RequestLogFilterState {
  model: string;
  requestId: string;
  from: string;
  to: string;
}

const emptyRequestLogFilter = (): RequestLogFilterState => ({
  model: '',
  requestId: '',
  from: '',
  to: '',
});

const datetimeLocalToUnixSeconds = (value: string): number | undefined => {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = new Date(trimmed).getTime();
  if (!Number.isFinite(ms)) return undefined;
  return Math.floor(ms / 1000);
};

const buildRequestLogFilterQuery = (filter: RequestLogFilterState) => {
  const query: { model?: string; requestId?: string; from?: number; to?: number } = {};
  const model = filter.model.trim();
  if (model) query.model = model;
  const requestId = filter.requestId.trim();
  if (requestId) query.requestId = requestId;
  const from = datetimeLocalToUnixSeconds(filter.from);
  if (from !== undefined && from > 0) query.from = from;
  const to = datetimeLocalToUnixSeconds(filter.to);
  if (to !== undefined && to > 0) query.to = to;
  return query;
};

export function LogsPage() {
  const connectionScope = useAuthStore((state) =>
    JSON.stringify([state.apiBase, state.managementKey])
  );
  return <LogsPageContent key={connectionScope} />;
}

function LogsPageContent() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showNotification, showConfirmation } = useNotificationStore();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const apiBase = useAuthStore((state) => state.apiBase);
  const managementKey = useAuthStore((state) => state.managementKey);
  const config = useConfigStore((state) => state.config);
  const updateConfigValue = useConfigStore((state) => state.updateConfigValue);
  const clearCache = useConfigStore((state) => state.clearCache);
  const fileLogsAvailable = isFileLogsAvailable(config);

  const [activeTab, setActiveTab] = useState<TabType>(() =>
    parseLogsTabParam(searchParams.get('tab'))
  );
  const requestLogEnabled = config?.requestLog ?? false;
  const successRequestLogEnabled = config?.successRequestLog ?? false;
  const [logState, setLogState] = useState<LogState>({ buffer: [], visibleFrom: 0 });
  const [loading, setLoading] = useState(true);
  const [logsLoaded, setLogsLoaded] = useState(false);
  const [error, setError] = useState('');
  const [autoRefresh, setAutoRefresh] = useLocalStorage('logsPage.autoRefresh', false);
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [hideManagementLogs, setHideManagementLogs] = useLocalStorage(
    'logsPage.hideManagementLogs',
    true
  );
  const [showRawLogs, setShowRawLogs] = useLocalStorage('logsPage.showRawLogs', false);
  const [structuredFiltersExpanded, setStructuredFiltersExpanded] = useLocalStorage(
    'logsPage.structuredFiltersExpanded',
    true
  );
  const [errorLogs, setErrorLogs] = useState<ErrorLogItem[]>([]);
  const [errorLogsPage, setErrorLogsPage] = useState(1);
  const [errorLogsTotal, setErrorLogsTotal] = useState(0);
  const [errorLogsTotalPages, setErrorLogsTotalPages] = useState(0);
  const [loadingErrors, setLoadingErrors] = useState(false);
  const [errorLogsLoaded, setErrorLogsLoaded] = useState(false);
  const [errorLogsError, setErrorLogsError] = useState('');
  const [successLogs, setSuccessLogs] = useState<ErrorLogItem[]>([]);
  const [successLogsPage, setSuccessLogsPage] = useState(1);
  const [successLogsTotal, setSuccessLogsTotal] = useState(0);
  const [successLogsTotalPages, setSuccessLogsTotalPages] = useState(0);
  const [loadingSuccesses, setLoadingSuccesses] = useState(false);
  const [successLogsError, setSuccessLogsError] = useState('');
  const [requestLogEnabledDraft, setRequestLogEnabledDraft] = useState(requestLogEnabled);
  const [requestLogModelsDraft, setRequestLogModelsDraft] = useState('');
  const [requestLogUsernamesDraft, setRequestLogUsernamesDraft] = useState('');
  const [requestLogPolicyLoading, setRequestLogPolicyLoading] = useState(true);
  const [requestLogPolicyLoaded, setRequestLogPolicyLoaded] = useState(false);
  const [requestLogPolicySupported, setRequestLogPolicySupported] = useState(false);
  const [requestLogPolicySaving, setRequestLogPolicySaving] = useState(false);
  const [requestLogPolicyError, setRequestLogPolicyError] = useState(false);
  const [requestLogPolicyReload, setRequestLogPolicyReload] = useState(0);
  const [requestLogPageSizeSetting, setRequestLogPageSize] = useLocalStorage<number>(
    'logsPage.requestLogPageSize',
    DEFAULT_REQUEST_LOG_PAGE_SIZE
  );
  const [contentLogsPage, setContentLogsPage] = useState(1);
  const [contentLogsPageSizeSetting, setContentLogsPageSize] = useLocalStorage<number>(
    'logsPage.contentLogsPageSize',
    100
  );
  const [errorLogFilterDraft, setErrorLogFilterDraft] = useState<RequestLogFilterState>(emptyRequestLogFilter);
  const [errorLogFilter, setErrorLogFilter] = useState<RequestLogFilterState>(emptyRequestLogFilter);
  const [successLogFilterDraft, setSuccessLogFilterDraft] =
    useState<RequestLogFilterState>(emptyRequestLogFilter);
  const [successLogFilter, setSuccessLogFilter] = useState<RequestLogFilterState>(emptyRequestLogFilter);
  const [requestLogId, setRequestLogId] = useState<string | null>(null);
  const [requestLogDownloading, setRequestLogDownloading] = useState(false);

  const logScrollerRef = useRef<ReturnType<typeof useLogScroller> | null>(null);
  const longPressRef = useRef<{
    timer: number | null;
    startX: number;
    startY: number;
    fired: boolean;
  } | null>(null);
  const logRequestInFlightRef = useRef(false);
  const pendingFullReloadRef = useRef(false);
  const logGenerationRef = useRef(0);
  const errorLogRequestRef = useRef(0);
  const scopeActiveRef = useRef(false);
  useLayoutEffect(() => {
    scopeActiveRef.current = true;
    return () => {
      scopeActiveRef.current = false;
    };
  }, []);
  useEffect(
    () => () => {
      logGenerationRef.current += 1;
      logRequestInFlightRef.current = false;
      errorLogRequestRef.current += 1;
      pendingFullReloadRef.current = false;
    },
    []
  );

  // 新版 CPA 优先使用 cursor，旧版接口继续使用 after 时间戳。
  const logPositionRef = useRef<LogPosition>({});

  const resetLogPosition = () => {
    logPositionRef.current = {};
  };

  const updateLogPosition = (data: LogsResponse, incremental: boolean) => {
    const currentPosition = logPositionRef.current;
    const nextPosition: LogPosition = {};
    if (data.nextCursor) {
      nextPosition.cursor = data.nextCursor;
    }
    if (data.latestAfter !== undefined) {
      nextPosition.after = data.latestAfter;
    } else if (incremental && currentPosition.after !== undefined) {
      nextPosition.after = currentPosition.after;
    }
    logPositionRef.current = nextPosition;
  };

  const disableControls = connectionStatus !== 'connected';
  const canLoadFileLogs = activeTab === 'logs' && fileLogsAvailable;
  const requestLogPageSize = normalizeRequestLogPageSize(requestLogPageSizeSetting);
  const contentLogsPageSize = normalizeRequestLogPageSize(contentLogsPageSizeSetting);

  const handleTabChange = (tab: TabType) => {
    setActiveTab(tab);
    if (tab === 'errors') {
      setErrorLogsPage(1);
    } else if (tab === 'success') {
      setSuccessLogsPage(1);
    }
    const nextParams = new URLSearchParams(searchParams);
    if (tab === 'logs') {
      nextParams.delete('tab');
    } else {
      nextParams.set('tab', tab);
    }
    setSearchParams(nextParams, { replace: true });
  };

  useEffect(() => {
    if (connectionStatus !== 'connected') {
      setRequestLogPolicyLoading(false);
      setRequestLogPolicyLoaded(false);
      setRequestLogPolicySupported(false);
      return;
    }

    let cancelled = false;
    setRequestLogPolicyLoading(true);
    setRequestLogPolicyLoaded(false);
    setRequestLogPolicySupported(false);
    setRequestLogPolicyError(false);
    void logsApi
      .getNewAPIRequestLogPolicy({ apiBase, managementKey })
      .then((policy) => {
        if (cancelled) return;
        if (!supportsSelectiveRequestLogs(policy)) {
          setRequestLogPolicySupported(false);
          setRequestLogPolicyLoaded(true);
          return;
        }

        setRequestLogPolicySupported(true);
        setRequestLogPolicyLoaded(true);

        const enabled =
          typeof policy['request-log'] === 'boolean' ? policy['request-log'] : requestLogEnabled;
        setRequestLogEnabledDraft(enabled);
        setRequestLogModelsDraft(policy['request-log-models'].join('\n'));
        setRequestLogUsernamesDraft(policy['request-log-usernames'].join('\n'));
      })
      .catch(() => {
        if (!cancelled) setRequestLogPolicyError(true);
      })
      .finally(() => {
        if (!cancelled) setRequestLogPolicyLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [apiBase, connectionStatus, managementKey, requestLogPolicyReload, requestLogEnabled]);

  const loadLogs = async (incremental = false) => {
    if (!canLoadFileLogs) {
      setLoading(false);
      return;
    }

    if (connectionStatus !== 'connected') {
      setLoading(false);
      return;
    }

    if (logRequestInFlightRef.current) {
      if (!incremental) {
        pendingFullReloadRef.current = true;
      }
      return;
    }

    logRequestInFlightRef.current = true;
    const generation = logGenerationRef.current;

    if (!incremental) {
      setLoading(true);
    }
    setError('');

    try {
      const scrollerInstance = logScrollerRef.current;
      const stickToBottom =
        !logsLoaded || isNearBottom(scrollerInstance?.logViewerRef.current ?? null);
      if (stickToBottom) {
        scrollerInstance?.requestScrollToBottom();
      }

      const params = buildLogsQuery(incremental, logPositionRef.current);
      const data = await logsApi.fetchLogs(params);
      if (generation !== logGenerationRef.current) return;
      updateLogPosition(data, incremental);
      setLogsLoaded(true);

      const newLines = Array.isArray(data.lines) ? data.lines : [];

      if (incremental && data.cursorReset) {
        const buffer = newLines.slice(-MAX_BUFFER_LINES);
        const visibleFrom = Math.max(buffer.length - INITIAL_DISPLAY_LINES, 0);
        setLogState((previous) => ({
          buffer,
          visibleFrom: stickToBottom
            ? visibleFrom
            : Math.max(buffer.length - (previous.buffer.length - previous.visibleFrom), 0),
        }));
      } else if (incremental && newLines.length > 0) {
        // 增量更新：追加新日志并限制缓冲区大小（避免内存与渲染膨胀）
        setLogState((prev) => {
          const prevRenderedCount = prev.buffer.length - prev.visibleFrom;
          const combined = [...prev.buffer, ...newLines];
          const dropCount = Math.max(combined.length - MAX_BUFFER_LINES, 0);
          const buffer = dropCount > 0 ? combined.slice(dropCount) : combined;
          let visibleFrom = Math.max(prev.visibleFrom - dropCount, 0);

          // 若用户停留在底部（跟随最新日志），则保持“渲染窗口”大小不变，避免无限增长
          if (stickToBottom) {
            visibleFrom = Math.max(buffer.length - prevRenderedCount, 0);
          }

          return { buffer, visibleFrom };
        });
      } else if (!incremental) {
        // 全量加载：默认只渲染最后 100 行，向上滚动再展开更多
        const buffer = newLines.slice(-MAX_BUFFER_LINES);
        const visibleFrom = Math.max(buffer.length - INITIAL_DISPLAY_LINES, 0);
        setLogState((previous) => ({
          buffer,
          visibleFrom: stickToBottom ? visibleFrom : Math.min(previous.visibleFrom, buffer.length),
        }));
      }
    } catch (err: unknown) {
      if (generation !== logGenerationRef.current) return;
      console.error('Failed to load logs:', err);
      setError(getErrorMessage(err) || t('logs.load_error'));
    } finally {
      if (generation === logGenerationRef.current) {
        if (!incremental) setLoading(false);
        logRequestInFlightRef.current = false;
        if (pendingFullReloadRef.current) {
          pendingFullReloadRef.current = false;
          void loadLogs(false);
        }
      }
    }
  };

  const clearLogs = async () => {
    showConfirmation({
      title: t('logs.clear_confirm_title', { defaultValue: 'Clear Logs' }),
      message: t('logs.clear_confirm'),
      variant: 'danger',
      confirmText: t('common.confirm'),
      onConfirm: async () => {
        if (!scopeActiveRef.current) return;
        try {
          await logsApi.clearLogs();
          if (!scopeActiveRef.current) return;
          logGenerationRef.current += 1;
          logRequestInFlightRef.current = false;
          pendingFullReloadRef.current = false;
          setLoading(false);
          setLogsLoaded(true);
          setLogState({ buffer: [], visibleFrom: 0 });
          resetLogPosition();
          showNotification(t('logs.clear_success'), 'success');
        } catch (err: unknown) {
          if (!scopeActiveRef.current) return;
          const message = getErrorMessage(err);
          showNotification(
            `${t('notification.delete_failed')}${message ? `: ${message}` : ''}`,
            'error'
          );
        }
      },
    });
  };

  const downloadLogs = () => {
    const text = logState.buffer.join('\n');
    downloadBlob({ filename: 'logs.txt', blob: new Blob([text], { type: 'text/plain' }) });
    showNotification(t('logs.download_success'), 'success');
  };

  const loadErrorLogs = async (
    page = errorLogsPage,
    pageSize = requestLogPageSize,
    filter = errorLogFilter
  ) => {
    const requestId = ++errorLogRequestRef.current;
    if (connectionStatus !== 'connected') {
      setLoadingErrors(false);
      return;
    }

    setLoadingErrors(true);
    setErrorLogsError('');
    try {
      const res = await logsApi.fetchErrorLogs({
        page,
        pageSize,
        ...buildRequestLogFilterQuery(filter),
      });
      if (requestId !== errorLogRequestRef.current) return;
      const files = Array.isArray(res.files) ? res.files : [];
      const total = Number.isFinite(res.total) ? Math.max(res.total ?? 0, 0) : files.length;
      const totalPages = Number.isFinite(res.totalPages)
        ? Math.max(res.totalPages ?? 0, 0)
        : total > 0
          ? Math.ceil(total / pageSize)
          : 0;
      const resolvedPage = res.page ?? (totalPages > 0 ? Math.min(page, totalPages) : 1);
      setErrorLogs(files);
      setErrorLogsTotal(total);
      setErrorLogsTotalPages(totalPages);
      setErrorLogsPage(resolvedPage);
      setErrorLogsLoaded(true);
    } catch (err: unknown) {
      console.error('Failed to load error logs:', err);
      if (requestId !== errorLogRequestRef.current) return;
      const message = getErrorMessage(err);
      setErrorLogsError(
        message ? `${t('logs.error_logs_load_error')}: ${message}` : t('logs.error_logs_load_error')
      );
    } finally {
      if (requestId === errorLogRequestRef.current) setLoadingErrors(false);
    }
  };

  const loadSuccessLogs = async (
    page = successLogsPage,
    pageSize = requestLogPageSize,
    filter = successLogFilter
  ) => {
    if (connectionStatus !== 'connected') {
      setLoadingSuccesses(false);
      return;
    }

    setLoadingSuccesses(true);
    setSuccessLogsError('');
    try {
      const res = await logsApi.fetchSuccessLogs({
        page,
        pageSize,
        ...buildRequestLogFilterQuery(filter),
      });
      const files = Array.isArray(res.files) ? res.files : [];
      const total = Number.isFinite(res.total) ? Math.max(res.total ?? 0, 0) : files.length;
      const totalPages = Number.isFinite(res.totalPages)
        ? Math.max(res.totalPages ?? 0, 0)
        : total > 0
          ? Math.ceil(total / pageSize)
          : 0;
      const resolvedPage = res.page ?? (totalPages > 0 ? Math.min(page, totalPages) : 1);
      setSuccessLogs(files);
      setSuccessLogsTotal(total);
      setSuccessLogsTotalPages(totalPages);
      setSuccessLogsPage(resolvedPage);
    } catch (err: unknown) {
      console.error('Failed to load success logs:', err);
      setSuccessLogs([]);
      const message = getErrorMessage(err);
      setSuccessLogsError(
        message
          ? `${t('logs.success_logs_load_error')}: ${message}`
          : t('logs.success_logs_load_error')
      );
    } finally {
      setLoadingSuccesses(false);
    }
  };

  const handleRequestLogPageSizeChange = (pageSize: number) => {
    const nextPageSize = normalizeRequestLogPageSize(pageSize);
    setRequestLogPageSize(nextPageSize);
    setErrorLogsPage(1);
    setSuccessLogsPage(1);
    if (activeTab === 'errors') {
      void loadErrorLogs(1, nextPageSize, errorLogFilter);
    } else if (activeTab === 'success') {
      void loadSuccessLogs(1, nextPageSize, successLogFilter);
    }
  };

  const handleErrorLogsPageChange = (page: number) => {
    setErrorLogsPage(page);
    void loadErrorLogs(page, requestLogPageSize, errorLogFilter);
  };

  const handleSuccessLogsPageChange = (page: number) => {
    setSuccessLogsPage(page);
    void loadSuccessLogs(page, requestLogPageSize, successLogFilter);
  };

  const applyErrorLogFilter = () => {
    const next = {
      model: errorLogFilterDraft.model.trim(),
      requestId: errorLogFilterDraft.requestId.trim(),
      from: errorLogFilterDraft.from,
      to: errorLogFilterDraft.to,
    };
    setErrorLogFilter(next);
    setErrorLogsPage(1);
    void loadErrorLogs(1, requestLogPageSize, next);
  };

  const resetErrorLogFilter = () => {
    const next = emptyRequestLogFilter();
    setErrorLogFilterDraft(next);
    setErrorLogFilter(next);
    setErrorLogsPage(1);
    void loadErrorLogs(1, requestLogPageSize, next);
  };

  const applySuccessLogFilter = () => {
    const next = {
      model: successLogFilterDraft.model.trim(),
      requestId: successLogFilterDraft.requestId.trim(),
      from: successLogFilterDraft.from,
      to: successLogFilterDraft.to,
    };
    setSuccessLogFilter(next);
    setSuccessLogsPage(1);
    void loadSuccessLogs(1, requestLogPageSize, next);
  };

  const resetSuccessLogFilter = () => {
    const next = emptyRequestLogFilter();
    setSuccessLogFilterDraft(next);
    setSuccessLogFilter(next);
    setSuccessLogsPage(1);
    void loadSuccessLogs(1, requestLogPageSize, next);
  };

  useHeaderRefresh(() => {
    if (activeTab === 'success') {
      return loadSuccessLogs(successLogsPage, requestLogPageSize, successLogFilter);
    }
    if (activeTab === 'errors') {
      return loadErrorLogs(errorLogsPage, requestLogPageSize, errorLogFilter);
    }
    return loadLogs(false);
  }, connectionStatus === 'connected' && activeTab !== 'new-api' && activeTab !== 'audit');

  const downloadErrorLog = async (name: string) => {
    try {
      const response = await logsApi.downloadErrorLog(name);
      downloadBlob({ filename: name, blob: new Blob([response.data], { type: 'text/plain' }) });
      showNotification(t('logs.error_log_download_success'), 'success');
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(
        `${t('notification.download_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
    }
  };

  const downloadFormattedErrorLog = async (name: string) => {
    try {
      const response = await logsApi.downloadFormattedErrorLog(name);
      downloadBlob({
        filename: getFormattedLogFilename(name),
        blob: new Blob([response.data], { type: 'text/plain' }),
      });
      showNotification(t('logs.formatted_log_download_success'), 'success');
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(
        `${t('notification.download_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
    }
  };

  const downloadSuccessLog = async (name: string) => {
    try {
      const response = await logsApi.downloadSuccessLog(name);
      downloadBlob({ filename: name, blob: new Blob([response.data], { type: 'text/plain' }) });
      showNotification(t('logs.success_log_download_success'), 'success');
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(
        `${t('notification.download_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
    }
  };

  const downloadFormattedSuccessLog = async (name: string) => {
    try {
      const response = await logsApi.downloadFormattedSuccessLog(name);
      downloadBlob({
        filename: getFormattedLogFilename(name),
        blob: new Blob([response.data], { type: 'text/plain' }),
      });
      showNotification(t('logs.formatted_log_download_success'), 'success');
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(
        `${t('notification.download_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
    }
  };

  const saveRequestLogPolicy = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!requestLogPolicySupported || !requestLogPolicyLoaded || requestLogPolicySaving) return;

    const policy: RequestLogPolicy = {
      'request-log': requestLogEnabledDraft,
      'request-log-models': requestLogModelsDraft
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean),
      'request-log-usernames': requestLogUsernamesDraft
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean),
    };
    setRequestLogPolicySaving(true);
    try {
      await logsApi.updateNewAPIRequestLogPolicy({ apiBase, managementKey }, policy);
      updateConfigValue('request-log', requestLogEnabledDraft);
      clearCache('request-log');
      showNotification(t('notification.save_success'), 'success');
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(`${t('notification.save_failed')}${message ? `: ${message}` : ''}`, 'error');
    } finally {
      setRequestLogPolicySaving(false);
    }
  };

  const toggleRequestLog = async (value: boolean) => {
    const previous = requestLogEnabled;
    updateConfigValue('request-log', value);
    try {
      await configApi.updateRequestLog(value);
      clearCache('request-log');
      showNotification(t('notification.request_log_updated'), 'success');
    } catch (err: unknown) {
      updateConfigValue('request-log', previous);
      const message = getErrorMessage(err);
      showNotification(`${t('notification.save_failed')}${message ? `: ${message}` : ''}`, 'error');
    }
  };

  const toggleSuccessRequestLog = async (value: boolean) => {
    const previous = successRequestLogEnabled;
    updateConfigValue('success-request-log', value);
    try {
      await configApi.updateSuccessRequestLog(value);
      clearCache('success-request-log');
      showNotification(t('notification.save_success'), 'success');
    } catch (err: unknown) {
      updateConfigValue('success-request-log', previous);
      const message = getErrorMessage(err);
      showNotification(`${t('notification.save_failed')}${message ? `: ${message}` : ''}`, 'error');
    }
  };

  useEffect(() => {
    const tab = parseLogsTabParam(searchParams.get('tab'));
    setActiveTab((current) => (current === tab ? current : tab));
  }, [searchParams]);

  useEffect(() => {
    if (connectionStatus !== 'connected') {
      setLoading(false);
      return;
    }

    if (!canLoadFileLogs) {
      setLoading(false);
      return;
    }

    resetLogPosition();
    loadLogs(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionStatus, canLoadFileLogs]);

  useEffect(() => {
    if (activeTab !== 'errors') return;
    if (connectionStatus !== 'connected') return;
    void loadErrorLogs(1, requestLogPageSize, errorLogFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, connectionStatus, requestLogEnabled]);

  useEffect(() => {
    if (activeTab !== 'success') return;
    if (connectionStatus !== 'connected') return;
    void loadSuccessLogs(1, requestLogPageSize, successLogFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, connectionStatus, requestLogEnabled, successRequestLogEnabled]);

  useEffect(() => {
    if (!autoRefresh || connectionStatus !== 'connected' || !canLoadFileLogs) {
      return;
    }
    const id = window.setInterval(() => {
      loadLogs(true);
    }, 8000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRefresh, connectionStatus, canLoadFileLogs]);

  const trimmedSearchQuery = deferredSearchQuery.trim();
  const isSearching = trimmedSearchQuery.length > 0;
  // Content tab uses explicit pagination, so filter against the full buffer.
  const baseLines = logState.buffer;

  const parsedSearchLines = useMemo(() => {
    let working = baseLines;

    if (hideManagementLogs) {
      working = working.filter((line) => !line.includes(MANAGEMENT_API_PREFIX));
    }

    if (trimmedSearchQuery) {
      const queryLowered = trimmedSearchQuery.toLowerCase();
      working = working.filter((line) => line.toLowerCase().includes(queryLowered));
    }

    return working.map((line) => parseLogLine(line));
  }, [baseLines, hideManagementLogs, trimmedSearchQuery]);

  const filters = useLogFilters({ parsedLines: parsedSearchLines });
  const structuredFiltersPanelId = 'logs-structured-filters';
  const structuredFilterCount =
    filters.methodFilters.length +
    filters.statusFilters.length +
    filters.pathFilters.length +
    (filters.hasLatencyFilter ? 1 : 0);

  const { filteredParsedLines, filteredLines, removedCount } = useMemo(() => {
    const filteredParsed = parsedSearchLines.filter((line) => {
      if (
        filters.methodFilterSet.size > 0 &&
        (!line.method || !filters.methodFilterSet.has(line.method))
      ) {
        return false;
      }

      const statusGroup = resolveStatusGroup(line.statusCode);
      if (
        filters.statusFilterSet.size > 0 &&
        (!statusGroup || !filters.statusFilterSet.has(statusGroup))
      ) {
        return false;
      }

      if (filters.pathFilterSet.size > 0 && (!line.path || !filters.pathFilterSet.has(line.path))) {
        return false;
      }

      if (filters.hasLatencyFilter) {
        const hasMatchingTiming = line.timings.some((timing) => {
          const meetsMin =
            filters.latencyMinValue === undefined || timing.milliseconds >= filters.latencyMinValue;
          const meetsMax =
            filters.latencyMaxValue === undefined || timing.milliseconds <= filters.latencyMaxValue;
          return meetsMin && meetsMax;
        });
        if (!hasMatchingTiming) return false;
      }

      return true;
    });

    return {
      filteredParsedLines: filteredParsed,
      filteredLines: filteredParsed.map((line) => line.raw),
      removedCount: Math.max(baseLines.length - filteredParsed.length, 0),
    };
  }, [
    baseLines,
    filters.hasLatencyFilter,
    filters.latencyMaxValue,
    filters.latencyMinValue,
    filters.methodFilterSet,
    filters.pathFilterSet,
    filters.statusFilterSet,
    parsedSearchLines,
  ]);

  const contentLogsTotal = filteredLines.length;
  const contentLogsTotalPages =
    contentLogsTotal > 0 ? Math.ceil(contentLogsTotal / contentLogsPageSize) : 0;
  const contentLogsSafePage =
    contentLogsTotalPages > 0
      ? Math.min(Math.max(contentLogsPage, 1), contentLogsTotalPages)
      : 1;
  const contentLogsStartIndex =
    contentLogsTotal > 0 ? (contentLogsSafePage - 1) * contentLogsPageSize : 0;
  const contentLogsEndIndex =
    contentLogsTotal > 0
      ? Math.min(contentLogsStartIndex + contentLogsPageSize, contentLogsTotal)
      : 0;
  const pagedFilteredParsedLines = useMemo(
    () => filteredParsedLines.slice(contentLogsStartIndex, contentLogsEndIndex),
    [contentLogsEndIndex, contentLogsStartIndex, filteredParsedLines]
  );
  const pagedFilteredLines = useMemo(
    () => filteredLines.slice(contentLogsStartIndex, contentLogsEndIndex),
    [contentLogsEndIndex, contentLogsStartIndex, filteredLines]
  );

  const parsedVisibleLines = useMemo(
    () => (showRawLogs ? [] : pagedFilteredParsedLines),
    [pagedFilteredParsedLines, showRawLogs]
  );

  const rawVisibleText = useMemo(() => pagedFilteredLines.join('\n'), [pagedFilteredLines]);

  const handleContentLogsPageChange = (page: number) => {
    setContentLogsPage(page);
  };

  const handleContentLogsPageSizeChange = (pageSize: number) => {
    const nextPageSize = normalizeRequestLogPageSize(pageSize);
    setContentLogsPageSize(nextPageSize);
    setContentLogsPage(1);
  };

  const scroller = useLogScroller({
    logState,
    setLogState,
    loading,
    isSearching,
    filteredLineCount: filteredLines.length,
    hasStructuredFilters: filters.hasStructuredFilters,
    showRawLogs,
  });

  logScrollerRef.current = scroller;

  const copyLogLine = async (raw: string) => {
    const ok = await copyToClipboard(raw);
    if (ok) {
      showNotification(t('logs.copy_success', { defaultValue: 'Copied to clipboard' }), 'success');
    } else {
      showNotification(t('logs.copy_failed', { defaultValue: 'Copy failed' }), 'error');
    }
  };

  const clearLongPressTimer = () => {
    if (longPressRef.current?.timer) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current.timer = null;
    }
  };

  const startLongPress = (event: ReactPointerEvent<HTMLDivElement>, id?: string) => {
    if (!requestLogEnabled) return;
    if (!id) return;
    if (requestLogId) return;
    clearLongPressTimer();
    longPressRef.current = {
      timer: window.setTimeout(() => {
        setRequestLogId(id);
        if (longPressRef.current) {
          longPressRef.current.fired = true;
          longPressRef.current.timer = null;
        }
      }, LONG_PRESS_MS),
      startX: event.clientX,
      startY: event.clientY,
      fired: false,
    };
  };

  const cancelLongPress = () => {
    clearLongPressTimer();
    longPressRef.current = null;
  };

  const handleLongPressMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = longPressRef.current;
    if (!current || current.timer === null || current.fired) return;
    const deltaX = Math.abs(event.clientX - current.startX);
    const deltaY = Math.abs(event.clientY - current.startY);
    if (deltaX > LONG_PRESS_MOVE_THRESHOLD || deltaY > LONG_PRESS_MOVE_THRESHOLD) {
      cancelLongPress();
    }
  };

  const closeRequestLogModal = () => {
    if (requestLogDownloading) return;
    setRequestLogId(null);
  };

  const downloadRequestLog = async (id: string) => {
    setRequestLogDownloading(true);
    try {
      const response = await logsApi.downloadRequestLogById(id);
      downloadBlob({
        filename: `request-${id}.log`,
        blob: new Blob([response.data], { type: 'text/plain' }),
      });
      showNotification(t('logs.request_log_download_success'), 'success');
      setRequestLogId(null);
    } catch (err: unknown) {
      const message = getErrorMessage(err);
      showNotification(
        `${t('notification.download_failed')}${message ? `: ${message}` : ''}`,
        'error'
      );
    } finally {
      setRequestLogDownloading(false);
    }
  };

  useEffect(() => {
    return () => {
      if (longPressRef.current?.timer) {
        window.clearTimeout(longPressRef.current.timer);
        longPressRef.current.timer = null;
      }
    };
  }, []);

  useEffect(() => {
    setContentLogsPage(1);
  }, [
    deferredSearchQuery,
    hideManagementLogs,
    filters.methodFilters,
    filters.statusFilters,
    filters.pathFilters,
    filters.latencyMinMs,
    filters.latencyMaxMs,
    showRawLogs,
  ]);

  return (
    <div className={styles.container}>
      <div className={styles.tabBar}>
        <button
          type="button"
          className={`${styles.tabItem} ${activeTab === 'logs' ? styles.tabActive : ''}`}
          onClick={() => handleTabChange('logs')}
        >
          {t('logs.log_content')}
        </button>
        <button
          type="button"
          className={`${styles.tabItem} ${activeTab === 'errors' ? styles.tabActive : ''}`}
          onClick={() => handleTabChange('errors')}
        >
          {t('logs.error_logs_modal_title')}
        </button>
        <button
          type="button"
          className={`${styles.tabItem} ${activeTab === 'success' ? styles.tabActive : ''}`}
          onClick={() => handleTabChange('success')}
        >
          {t('logs.success_logs_modal_title')}
        </button>
        <button
          type="button"
          className={`${styles.tabItem} ${activeTab === 'new-api' ? styles.tabActive : ''}`}
          onClick={() => handleTabChange('new-api')}
        >
          {t('logs.new_api_user_logs')}
        </button>
        <button
          type="button"
          className={`${styles.tabItem} ${activeTab === 'audit' ? styles.tabActive : ''}`}
          onClick={() => handleTabChange('audit')}
        >
          {t('logs.audit.title')}
        </button>
      </div>

      <div
        className={
          activeTab === 'success' || activeTab === 'audit'
            ? `${styles.content} ${styles.successContent}`
            : styles.content
        }
      >
        {activeTab === 'new-api' && <NewAPIUserLogs />}
        {activeTab === 'audit' && <AuditLogs />}
        {activeTab === 'logs' && (
          <Card className={styles.logCard}>
            {error && <div className="error-box">{error}</div>}

            <div className={styles.filters}>
              <div className={styles.searchWrapper}>
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('logs.search_placeholder')}
                  className={styles.searchInput}
                  rightElement={
                    searchQuery ? (
                      <button
                        type="button"
                        className={styles.searchClear}
                        onClick={() => setSearchQuery('')}
                        title="Clear"
                        aria-label="Clear"
                      >
                        <IconX size={16} />
                      </button>
                    ) : (
                      <IconSearch size={16} className={styles.searchIcon} />
                    )
                  }
                />
              </div>

              <div className={styles.filterPanelHeader}>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className={styles.filterPanelToggle}
                  onClick={() => setStructuredFiltersExpanded((prev) => !prev)}
                  aria-expanded={structuredFiltersExpanded}
                  aria-controls={structuredFiltersPanelId}
                  title={
                    structuredFiltersExpanded
                      ? t('logs.filter_panel_collapse')
                      : t('logs.filter_panel_expand')
                  }
                >
                  <span className={styles.filterPanelButtonContent}>
                    <IconSlidersHorizontal size={16} />
                    <span>{t('logs.filter_panel_title')}</span>
                    {structuredFilterCount > 0 && (
                      <span className={styles.filterPanelCount}>
                        {t('logs.filter_panel_active_count', { count: structuredFilterCount })}
                      </span>
                    )}
                    {structuredFiltersExpanded ? (
                      <IconChevronUp size={16} />
                    ) : (
                      <IconChevronDown size={16} />
                    )}
                  </span>
                </Button>
              </div>

              {structuredFiltersExpanded && (
                <div id={structuredFiltersPanelId} className={styles.structuredFilters}>
                  <div className={styles.filterChipGroup}>
                    <span className={styles.filterChipLabel}>{t('logs.filter_method')}</span>
                    <div className={styles.filterChipList}>
                      {HTTP_METHODS.map((method) => {
                        const active = filters.methodFilters.includes(method);
                        const count = filters.methodCounts[method] ?? 0;
                        return (
                          <button
                            key={method}
                            type="button"
                            className={`${styles.filterChip} ${active ? styles.filterChipActive : ''}`}
                            onClick={() => filters.toggleMethodFilter(method)}
                            disabled={count === 0 && !active}
                            aria-pressed={active}
                          >
                            {method} ({count})
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className={styles.filterChipGroup}>
                    <span className={styles.filterChipLabel}>{t('logs.filter_status')}</span>
                    <div className={styles.filterChipList}>
                      {STATUS_GROUPS.map((statusGroup) => {
                        const active = filters.statusFilters.includes(statusGroup);
                        const count = filters.statusCounts[statusGroup] ?? 0;
                        return (
                          <button
                            key={statusGroup}
                            type="button"
                            className={`${styles.filterChip} ${active ? styles.filterChipActive : ''}`}
                            onClick={() => filters.toggleStatusFilter(statusGroup)}
                            disabled={count === 0 && !active}
                            aria-pressed={active}
                          >
                            {t(`logs.filter_status_${statusGroup}`)} ({count})
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className={styles.filterChipGroup}>
                    <span className={styles.filterChipLabel}>{t('logs.filter_path')}</span>
                    <div className={styles.filterChipList}>
                      {filters.pathOptions.length === 0 ? (
                        <span className={styles.filterChipHint}>{t('logs.filter_path_empty')}</span>
                      ) : (
                        filters.pathOptions.map(({ path, count }) => {
                          const active = filters.pathFilters.includes(path);
                          return (
                            <button
                              key={path}
                              type="button"
                              className={`${styles.filterChip} ${active ? styles.filterChipActive : ''}`}
                              onClick={() => filters.togglePathFilter(path)}
                              aria-pressed={active}
                              title={path}
                            >
                              {path} ({count})
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>

                  <div className={styles.filterChipGroup}>
                    <span className={styles.filterChipLabel}>{t('logs.filter_latency')}</span>
                    <div className={styles.latencyFilterInputs}>
                      <Input
                        type="number"
                        min="0"
                        step="1"
                        value={filters.latencyMinMs}
                        onChange={(e) => filters.setLatencyMinMs(e.target.value)}
                        placeholder={t('logs.filter_latency_min')}
                        className={styles.latencyFilterInput}
                      />
                      <span className={styles.latencyFilterSeparator}>-</span>
                      <Input
                        type="number"
                        min="0"
                        step="1"
                        value={filters.latencyMaxMs}
                        onChange={(e) => filters.setLatencyMaxMs(e.target.value)}
                        placeholder={t('logs.filter_latency_max')}
                        className={styles.latencyFilterInput}
                      />
                      <span className={styles.filterChipHint}>
                        {t('logs.filter_latency_unit_ms')}
                      </span>
                      {filters.hasLatencyFilter && (
                        <button
                          type="button"
                          className={styles.filterChip}
                          onClick={filters.clearLatencyFilter}
                        >
                          {t('logs.filter_latency_clear')}
                        </button>
                      )}
                    </div>
                  </div>

                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={filters.clearStructuredFilters}
                    disabled={!filters.hasStructuredFilters}
                  >
                    {t('logs.clear_filters')}
                  </Button>
                </div>
              )}

              <ToggleSwitch
                checked={hideManagementLogs}
                onChange={setHideManagementLogs}
                label={
                  <span className={styles.switchLabel}>
                    <IconEyeOff size={16} />
                    {t('logs.hide_management_logs', { prefix: MANAGEMENT_API_PREFIX })}
                  </span>
                }
              />

              <ToggleSwitch
                checked={showRawLogs}
                onChange={setShowRawLogs}
                label={
                  <span
                    className={styles.switchLabel}
                    title={t('logs.show_raw_logs_hint', {
                      defaultValue: 'Show original log text for easier multi-line copy',
                    })}
                  >
                    <IconCode size={16} />
                    {t('logs.show_raw_logs', { defaultValue: 'Show raw logs' })}
                  </span>
                }
              />

              <div className={styles.toolbar}>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => loadLogs(false)}
                  disabled={disableControls || loading}
                  className={styles.actionButton}
                >
                  <span className={styles.buttonContent}>
                    <IconRefreshCw size={16} />
                    {t('logs.refresh_button')}
                  </span>
                </Button>
                <ToggleSwitch
                  checked={autoRefresh}
                  onChange={(value) => setAutoRefresh(value)}
                  disabled={disableControls}
                  label={
                    <span className={styles.switchLabel}>
                      <IconTimer size={16} />
                      {t('logs.auto_refresh')}
                    </span>
                  }
                />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={downloadLogs}
                  disabled={logState.buffer.length === 0}
                  className={styles.actionButton}
                >
                  <span className={styles.buttonContent}>
                    <IconDownload size={16} />
                    {t('logs.download_button')}
                  </span>
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  onClick={clearLogs}
                  disabled={disableControls}
                  className={styles.actionButton}
                >
                  <span className={styles.buttonContent}>
                    <IconTrash2 size={16} />
                    {t('logs.clear_button')}
                  </span>
                </Button>
              </div>
            </div>

            {loading && !logsLoaded ? (
              <div className="hint">{t('logs.loading')}</div>
            ) : error && !logsLoaded ? null : logState.buffer.length > 0 && filteredLines.length > 0 ? (
              <div
                ref={scroller.logViewerRef}
                className={styles.logPanel}
                onScroll={scroller.handleLogScroll}
              >
                {scroller.canLoadMore && (
                  <div className={styles.loadMoreBanner}>
                    <span>{t('logs.load_more_hint')}</span>
                    <div className={styles.loadMoreStats}>
                      <span>{t('logs.loaded_lines', { count: contentLogsTotal })}</span>
                      {removedCount > 0 && (
                        <span className={styles.loadMoreCount}>
                          {t('logs.filtered_lines', { count: removedCount })}
                        </span>
                      )}
                      <span className={styles.loadMoreCount}>
                        {t('logs.page_range', { start: contentLogsTotal > 0 ? contentLogsStartIndex + 1 : 0, end: contentLogsEndIndex, total: contentLogsTotal, defaultValue: `第 ${contentLogsTotal > 0 ? contentLogsStartIndex + 1 : 0}-${contentLogsEndIndex} / ${contentLogsTotal} 行` })}
                      </span>
                    </div>
                  </div>
                )}
                {showRawLogs ? (
                  <pre className={styles.rawLog} spellCheck={false}>
                    {rawVisibleText}
                  </pre>
                ) : (
                  <div className={styles.logList}>
                    {parsedVisibleLines.map((line, index) => {
                      const rowClassNames = [styles.logRow];
                      if (line.level === 'warn') rowClassNames.push(styles.rowWarn);
                      if (line.level === 'error' || line.level === 'fatal')
                        rowClassNames.push(styles.rowError);
                      return (
                        <div
                          key={`${contentLogsStartIndex + index}-${line.raw}`}
                          className={rowClassNames.join(' ')}
                          onDoubleClick={() => {
                            void copyLogLine(line.raw);
                          }}
                          onPointerDown={(event) => startLongPress(event, line.requestId)}
                          onPointerUp={cancelLongPress}
                          onPointerLeave={cancelLongPress}
                          onPointerCancel={cancelLongPress}
                          onPointerMove={handleLongPressMove}
                          title={t('logs.double_click_copy_hint', {
                            defaultValue: 'Double-click to copy',
                          })}
                        >
                          <div className={styles.timestamp}>{line.timestamp || ''}</div>
                          <div className={styles.rowMain}>
                            {line.level && (
                              <span
                                className={[
                                  styles.badge,
                                  line.level === 'info' ? styles.levelInfo : '',
                                  line.level === 'warn' ? styles.levelWarn : '',
                                  line.level === 'error' || line.level === 'fatal'
                                    ? styles.levelError
                                    : '',
                                  line.level === 'debug' ? styles.levelDebug : '',
                                  line.level === 'trace' ? styles.levelTrace : '',
                                ]
                                  .filter(Boolean)
                                  .join(' ')}
                              >
                                {line.level.toUpperCase()}
                              </span>
                            )}

                            {line.source && (
                              <span className={styles.source} title={line.source}>
                                {line.source}
                              </span>
                            )}

                            {line.requestId && (
                              <span
                                className={[styles.badge, styles.requestIdBadge].join(' ')}
                                title={line.requestId}
                              >
                                {line.requestId}
                              </span>
                            )}

                            {typeof line.statusCode === 'number' && (
                              <span
                                className={[
                                  styles.badge,
                                  styles.statusBadge,
                                  line.statusCode >= 200 && line.statusCode < 300
                                    ? styles.statusSuccess
                                    : line.statusCode >= 300 && line.statusCode < 400
                                      ? styles.statusInfo
                                      : line.statusCode >= 400 && line.statusCode < 500
                                        ? styles.statusWarn
                                        : styles.statusError,
                                ].join(' ')}
                              >
                                {line.statusCode}
                              </span>
                            )}

                            {line.latency && <span className={styles.pill}>{line.latency}</span>}
                            {line.timings
                              .filter((timing) => timing.value !== line.latency)
                              .map((timing) => (
                                <span
                                  key={`${timing.label}-${timing.value}`}
                                  className={styles.pill}
                                >
                                  {timing.label}: {timing.value}
                                </span>
                              ))}
                            {line.ip && <span className={styles.pill}>{line.ip}</span>}

                            {line.method && (
                              <span className={[styles.badge, styles.methodBadge].join(' ')}>
                                {line.method}
                              </span>
                            )}

                            {line.path && (
                              <span className={styles.path} title={line.path}>
                                {line.path}
                              </span>
                            )}

                            {line.message && <span className={styles.message}>{line.message}</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : logState.buffer.length > 0 ? (
              <EmptyState
                title={t('logs.search_empty_title')}
                description={t('logs.search_empty_desc')}
              />
            ) : (
              <EmptyState title={t('logs.empty_title')} description={t('logs.empty_desc')} />
            )}
            {contentLogsTotal > 0 && (
              <div className={styles.paginationFooter}>
                <PaginationControls
                  count={contentLogsTotal}
                  currentPage={contentLogsSafePage}
                  totalPages={contentLogsTotalPages}
                  startItem={contentLogsTotal > 0 ? contentLogsStartIndex + 1 : 0}
                  endItem={contentLogsEndIndex}
                  pageSize={contentLogsPageSize}
                  pageSizeOptions={REQUEST_LOG_PAGE_SIZE_OPTIONS}
                  onPageChange={handleContentLogsPageChange}
                  onPageSizeChange={handleContentLogsPageSizeChange}
                  t={t}
                />
              </div>
            )}
          </Card>
        )}

        {activeTab === 'errors' && (
          <Card
            extra={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadErrorLogs(errorLogsPage, requestLogPageSize, errorLogFilter)}
                loading={loadingErrors}
                disabled={disableControls}
              >
                {t('common.refresh')}
              </Button>
            }
          >
            <div className={`stack ${styles.requestLogLayout}`}>
              <div className="hint">{t('logs.error_logs_description')}</div>

              <div className={styles.requestLogFilterBar}>
                <Input
                  label={t('logs.request_logs_filter_model')}
                  value={errorLogFilterDraft.model}
                  onChange={(e) =>
                    setErrorLogFilterDraft((prev) => ({ ...prev, model: e.target.value }))
                  }
                  placeholder={t('logs.request_logs_filter_model_placeholder')}
                  disabled={disableControls}
                />
                <Input
                  label={t('logs.request_logs_filter_request_id')}
                  value={errorLogFilterDraft.requestId}
                  onChange={(e) =>
                    setErrorLogFilterDraft((prev) => ({ ...prev, requestId: e.target.value }))
                  }
                  placeholder={t('logs.request_logs_filter_request_id_placeholder')}
                  disabled={disableControls}
                />
                <Input
                  type="datetime-local"
                  label={t('logs.request_logs_filter_from')}
                  value={errorLogFilterDraft.from}
                  onChange={(e) =>
                    setErrorLogFilterDraft((prev) => ({ ...prev, from: e.target.value }))
                  }
                  disabled={disableControls}
                />
                <Input
                  type="datetime-local"
                  label={t('logs.request_logs_filter_to')}
                  value={errorLogFilterDraft.to}
                  onChange={(e) =>
                    setErrorLogFilterDraft((prev) => ({ ...prev, to: e.target.value }))
                  }
                  disabled={disableControls}
                />
                <div className={styles.requestLogFilterActions}>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={applyErrorLogFilter}
                    disabled={disableControls || loadingErrors}
                  >
                    {t('logs.request_logs_filter_apply')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={resetErrorLogFilter}
                    disabled={disableControls || loadingErrors}
                  >
                    {t('logs.request_logs_filter_reset')}
                  </Button>
                </div>
              </div>

              {requestLogEnabled && (
                <div>
                  <div className="status-badge warning">
                    {t('logs.error_logs_request_log_enabled')}
                  </div>
                </div>
              )}

              {errorLogsError && <div className="error-box">{errorLogsError}</div>}

              <div className={styles.errorPanel}>
                {loadingErrors && !errorLogsLoaded ? (
                  <div className="hint">{t('common.loading')}</div>
                ) : errorLogsError && !errorLogsLoaded ? null : errorLogs.length === 0 ? (
                  <div className="hint">{t('logs.error_logs_empty')}</div>
                ) : (
                  <div className="item-list">
                    {errorLogs.map((item) => (
                      <div key={item.name} className="item-row">
                        <div className="item-meta">
                          <div className="item-title">{item.name}</div>
                          <div className="item-subtitle">
                            {item.size ? `${(item.size / 1024).toFixed(1)} KB` : ''}{' '}
                            {item.modified ? formatUnixTimestamp(item.modified) : ''}
                          </div>
                        </div>
                        <div className="item-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => downloadErrorLog(item.name)}
                            disabled={disableControls}
                          >
                            {t('logs.error_logs_download')}
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => downloadFormattedErrorLog(item.name)}
                            disabled={disableControls}
                          >
                            {t('logs.error_logs_download_formatted')}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className={styles.paginationFooter}>
                <PaginationControls
                  count={Math.max(errorLogsTotal, errorLogs.length)}
                  currentPage={errorLogsPage}
                  totalPages={Math.max(
                    errorLogsTotalPages,
                    errorLogsTotal > 0 || errorLogs.length > 0
                      ? Math.ceil(Math.max(errorLogsTotal, errorLogs.length) / requestLogPageSize)
                      : 0
                  )}
                  startItem={
                    Math.max(errorLogsTotal, errorLogs.length) > 0
                      ? (errorLogsPage - 1) * requestLogPageSize + 1
                      : 0
                  }
                  endItem={Math.min(
                    errorLogsPage * requestLogPageSize,
                    Math.max(errorLogsTotal, errorLogs.length)
                  )}
                  pageSize={requestLogPageSize}
                  pageSizeOptions={REQUEST_LOG_PAGE_SIZE_OPTIONS}
                  onPageChange={handleErrorLogsPageChange}
                  onPageSizeChange={handleRequestLogPageSizeChange}
                  t={t}
                />
              </div>
            </div>
          </Card>
        )}

        {activeTab === 'success' && (
          <Card
            extra={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void loadSuccessLogs(successLogsPage, requestLogPageSize, successLogFilter)}
                loading={loadingSuccesses}
                disabled={disableControls}
              >
                {t('common.refresh')}
              </Button>
            }
          >
            <div className={`stack ${styles.requestLogLayout}`}>
              <div className="hint">{t('logs.success_logs_description')}</div>

              <div className={styles.requestLogFilterBar}>
                <Input
                  label={t('logs.request_logs_filter_model')}
                  value={successLogFilterDraft.model}
                  onChange={(e) =>
                    setSuccessLogFilterDraft((prev) => ({ ...prev, model: e.target.value }))
                  }
                  placeholder={t('logs.request_logs_filter_model_placeholder')}
                  disabled={disableControls}
                />
                <Input
                  label={t('logs.request_logs_filter_request_id')}
                  value={successLogFilterDraft.requestId}
                  onChange={(e) =>
                    setSuccessLogFilterDraft((prev) => ({ ...prev, requestId: e.target.value }))
                  }
                  placeholder={t('logs.request_logs_filter_request_id_placeholder')}
                  disabled={disableControls}
                />
                <Input
                  type="datetime-local"
                  label={t('logs.request_logs_filter_from')}
                  value={successLogFilterDraft.from}
                  onChange={(e) =>
                    setSuccessLogFilterDraft((prev) => ({ ...prev, from: e.target.value }))
                  }
                  disabled={disableControls}
                />
                <Input
                  type="datetime-local"
                  label={t('logs.request_logs_filter_to')}
                  value={successLogFilterDraft.to}
                  onChange={(e) =>
                    setSuccessLogFilterDraft((prev) => ({ ...prev, to: e.target.value }))
                  }
                  disabled={disableControls}
                />
                <div className={styles.requestLogFilterActions}>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={applySuccessLogFilter}
                    disabled={disableControls || loadingSuccesses}
                  >
                    {t('logs.request_logs_filter_apply')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={resetSuccessLogFilter}
                    disabled={disableControls || loadingSuccesses}
                  >
                    {t('logs.request_logs_filter_reset')}
                  </Button>
                </div>
              </div>

              {requestLogPolicyLoading ? (
                <div className={styles.requestLogPolicy}>
                  <div className="hint">{t('logs.request_log_policy_loading')}</div>
                </div>
              ) : requestLogPolicyError ? (
                <div className={styles.requestLogPolicy}>
                  <div className={styles.requestLogPolicyError} role="alert">
                    <span>{t('logs.request_log_policy_load_failed')}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setRequestLogPolicyReload((value) => value + 1)}
                      disabled={disableControls}
                    >
                      {t('common.retry')}
                    </Button>
                  </div>
                </div>
              ) : requestLogPolicySupported ? (
                <form className={styles.requestLogPolicy} onSubmit={saveRequestLogPolicy}>
                  <div className={styles.requestLogPolicyCopy}>
                    <div className={styles.requestLogPolicyTitle}>
                      {t('logs.request_log_policy_title')}
                    </div>
                    <div className="hint">{t('logs.request_log_policy_description')}</div>
                  </div>
                  <ToggleSwitch
                    label={t('basic_settings.request_log_enable')}
                    checked={requestLogEnabledDraft}
                    disabled={disableControls || requestLogPolicySaving}
                    onChange={setRequestLogEnabledDraft}
                  />
                  <div className={styles.requestLogPolicyFields}>
                    <label className="form-group">
                      <span>{t('logs.request_log_policy_models')}</span>
                      <textarea
                        className="input"
                        rows={3}
                        value={requestLogModelsDraft}
                        onChange={(event) => setRequestLogModelsDraft(event.target.value)}
                        placeholder={t('logs.request_log_policy_models_placeholder')}
                        disabled={disableControls || requestLogPolicySaving}
                      />
                    </label>
                    <label className="form-group">
                      <span>{t('logs.request_log_policy_usernames')}</span>
                      <textarea
                        className="input"
                        rows={3}
                        value={requestLogUsernamesDraft}
                        onChange={(event) => setRequestLogUsernamesDraft(event.target.value)}
                        placeholder={t('logs.request_log_policy_usernames_placeholder')}
                        disabled={disableControls || requestLogPolicySaving}
                      />
                    </label>
                  </div>
                  <div className={styles.requestLogPolicyActions}>
                    <Button
                      type="submit"
                      size="sm"
                      loading={requestLogPolicySaving}
                      disabled={
                        disableControls || !requestLogPolicyLoaded || requestLogPolicySaving
                      }
                    >
                      {t('common.save')}
                    </Button>
                  </div>
                </form>
              ) : (
                <div className={styles.requestLogPolicy}>
                  <div className={styles.requestLogPolicyCopy}>
                    <div className={styles.requestLogPolicyTitle}>
                      {t('logs.request_log_policy_title')}
                    </div>
                    <div className="hint">
                      {t(
                        requestLogPolicyLoaded
                          ? 'logs.request_log_policy_unsupported'
                          : 'logs.request_log_policy_unavailable'
                      )}
                    </div>
                  </div>
                  <ToggleSwitch
                    label={t('basic_settings.request_log_enable')}
                    checked={requestLogEnabled}
                    disabled={disableControls || !requestLogPolicyLoaded}
                    onChange={toggleRequestLog}
                  />
                </div>
              )}

              <div className={styles.toggleRow}>
                <ToggleSwitch
                  label={t('logs.success_logs_enable')}
                  checked={successRequestLogEnabled}
                  disabled={disableControls || !requestLogEnabled}
                  onChange={toggleSuccessRequestLog}
                />
              </div>

              {!requestLogEnabled && (
                <div>
                  <div className="status-badge warning">
                    {t('logs.success_logs_request_log_disabled')}
                  </div>
                </div>
              )}

              {successLogsError && <div className="error-box">{successLogsError}</div>}

              <div>
                {loadingSuccesses ? (
                  <div className="hint">{t('common.loading')}</div>
                ) : successLogs.length === 0 ? (
                  <div className="hint">{t('logs.success_logs_empty')}</div>
                ) : (
                  <div className="item-list">
                    {successLogs.map((item) => (
                      <div key={item.name} className="item-row">
                        <div className="item-meta">
                          <div className="item-title">{item.name}</div>
                          <div className="item-subtitle">
                            {item.size ? `${(item.size / 1024).toFixed(1)} KB` : ''}{' '}
                            {item.modified ? formatUnixTimestamp(item.modified) : ''}
                          </div>
                        </div>
                        <div className="item-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => downloadSuccessLog(item.name)}
                            disabled={disableControls}
                          >
                            {t('logs.success_logs_download')}
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => downloadFormattedSuccessLog(item.name)}
                            disabled={disableControls}
                          >
                            {t('logs.success_logs_download_formatted')}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className={styles.paginationFooter}>
                <PaginationControls
                  count={Math.max(successLogsTotal, successLogs.length)}
                  currentPage={successLogsPage}
                  totalPages={Math.max(
                    successLogsTotalPages,
                    successLogsTotal > 0 || successLogs.length > 0
                      ? Math.ceil(Math.max(successLogsTotal, successLogs.length) / requestLogPageSize)
                      : 0
                  )}
                  startItem={
                    Math.max(successLogsTotal, successLogs.length) > 0
                      ? (successLogsPage - 1) * requestLogPageSize + 1
                      : 0
                  }
                  endItem={Math.min(
                    successLogsPage * requestLogPageSize,
                    Math.max(successLogsTotal, successLogs.length)
                  )}
                  pageSize={requestLogPageSize}
                  pageSizeOptions={REQUEST_LOG_PAGE_SIZE_OPTIONS}
                  onPageChange={handleSuccessLogsPageChange}
                  onPageSizeChange={handleRequestLogPageSizeChange}
                  t={t}
                />
              </div>
            </div>
          </Card>
        )}
      </div>

      <Modal
        open={Boolean(requestLogId)}
        onClose={closeRequestLogModal}
        title={t('logs.request_log_download_title')}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={closeRequestLogModal}
              disabled={requestLogDownloading}
            >
              {t('common.cancel')}
            </Button>
            <Button
              onClick={() => {
                if (requestLogId) {
                  void downloadRequestLog(requestLogId);
                }
              }}
              loading={requestLogDownloading}
              disabled={!requestLogId}
            >
              {t('common.confirm')}
            </Button>
          </>
        }
      >
        {requestLogId ? t('logs.request_log_download_confirm', { id: requestLogId }) : null}
      </Modal>
    </div>
  );
}
