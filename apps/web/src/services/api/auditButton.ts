import type { ScopedApiRequestConfig } from './client';

// 同一接口有多个入口时，优先使用触发操作时随请求传递的标识，不读取全局的最近一次点击。
export function resolveAuditButton(config: ScopedApiRequestConfig): string | undefined {
  const path = config.url?.split('?')[0] ?? '';
  const method = config.method?.toUpperCase();
  const data = config.data;
  if (method === 'GET') {
    if (path === '/auth-files/download') return config.cpampAuditButton;
    if (path.endsWith('-auth-url')) return 'oauth.login';
    if (path === '/usage/export') return 'usage_analytics.export';
    if (path.startsWith('/observability/logs/requests/file/')) return 'logs.download_user';
    if (path.startsWith('/request-log-by-id/')) return 'logs.download_request';
    if (/^\/request-(error|success)-logs\//.test(path)) {
      if (path.endsWith('/formatted')) return 'logs.download_formatted';
      return path.startsWith('/request-error-') ? 'logs.download_error' : 'logs.download_success';
    }
    return;
  }
  if (!method) return;
  if (config.cpampAuditButton) return config.cpampAuditButton;
  const deleting = method === 'DELETE';
  switch (path) {
    case '/auth-files/status':
      return data.disabled ? 'accounts.disable' : 'accounts.enable';
    case '/auth-files/fields': {
      const fields = Object.keys(data).filter((key) => key !== 'name');
      if (fields.length === 2 && 'expired' in data && 'last_refresh' in data)
        return 'accounts.refresh_token';
      if (fields.length === 1) {
        if (fields[0] === 'priority') return 'accounts.priority';
        if (fields[0] === 'weight') return 'accounts.weight';
        if (fields[0] === 'note') return 'accounts.note';
        if (fields[0] === 'websockets')
          return data.websockets ? 'accounts.websocket_on' : 'accounts.websocket_off';
      }
      return 'accounts.save_config';
    }
    case '/auth-files':
      if (deleting) return 'accounts.delete';
      return config.headers?.['X-CPAMP-Auth-File-Write-Content-SHA256']
        ? 'accounts.save_config'
        : 'accounts.upload';
    case '../../v8/management/credentials/rename':
      return 'accounts.rename';
    case '/reset-quota':
      return 'accounts.clear_cooldown';
    case '/oauth-model-alias':
      return deleting || data?.aliases?.length === 0
        ? 'accounts.delete_alias'
        : 'accounts.save_alias';
    case '/oauth-excluded-models':
      return deleting ? 'accounts.delete_excluded' : 'accounts.save_excluded';
    case '/oauth-session':
      return 'oauth.cancel_login';
    case '/vertex/import':
      return 'oauth.import';
    case '/logs':
      return 'logs.clear';
    case '/config/observability/logs':
      return 'logs.save_policy';
    case '/request-log':
      return data.value ? 'logs.request_log_on' : 'logs.request_log_off';
    case '/success-request-log':
      return data.value ? 'logs.success_log_on' : 'logs.success_log_off';
    case '/logging-to-file':
      return data.value ? 'logs.file_log_on' : 'logs.file_log_off';
    case '/api-keys':
      return deleting ? 'config_management.delete_key' : 'config_management.save_key';
    case '/config.yaml':
      return 'config_management.save_config';
    case '/proxy-url':
      return deleting ? 'proxy_configs.delete' : 'proxy_configs.save';
    case '/proxy-gateway':
      return 'proxy_gateway.save_config';
    case '/codex/turn-state/probe-config':
      return 'proxy_gateway.save_probe';
    case '/proxy-gateway/test':
      if (data.gateway) return 'proxy_gateway.test_gateway';
      return 'proxy_url_source' in data ? 'proxy_gateway.test_source' : 'proxy_gateway.test_static';
    case '/codex/turn-state/probe':
      return 'proxy_gateway.probe';
  }
  if (path.startsWith('/codex/turn-state/external-')) return 'proxy_gateway.login';
  if (path.startsWith('/plugin-store/')) return 'plugins.install';
  if (path.startsWith('/plugins/')) {
    if (path.endsWith('/enabled')) return data.enabled ? 'plugins.enable' : 'plugins.disable';
    if (path.endsWith('/config')) return 'plugins.save_config';
    if (path.endsWith('/quota/reset')) return 'plugins.reset_quota';
    if (deleting) return 'plugins.delete';
  }
  if (path.endsWith('-api-key') || path === '/openai-compatibility') {
    return deleting ? 'ai_providers.delete' : 'ai_providers.save';
  }
}
