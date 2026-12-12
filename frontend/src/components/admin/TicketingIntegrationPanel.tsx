import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BadgeCheck,
  CheckCircle2,
  FlaskConical,
  KeyRound,
  Loader2,
  Lock,
  Plug,
  RefreshCw,
  ShieldCheck,
  X,
  XCircle,
} from 'lucide-react';
import { apiClient } from '../../services/apiClient';
import {
  DEFAULT_TIMEOUT_MS,
  KYUUCON_DEFAULT_ENDPOINT,
  KYUUCON_SAMPLE_PASS_IDS,
  MOCK_SAMPLE_CODES,
  parsePassIds,
  PROVIDER_LABELS,
  type CustomAdapterConfig,
  type TicketingConfigInput,
  type TicketingConfigView,
  type TicketingFailurePolicy,
  type TicketingLogEntry,
  type TicketingProvider,
  type TicketingTestResult,
} from '../../lib/ticketVerification';
import type { Event } from '../../types/types';

const LABEL = 'mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft';
const INPUT = 'w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-sm text-ink';
const HINT = 'mt-1 text-[11px] text-ink-muted';

const PROVIDERS: Array<{ id: TicketingProvider; title: string; detail: string }> = [
  { id: 'kyuucon_2026', title: 'KYUUCON 2026 (Built-in)', detail: 'External Ticket Lookup API, Bearer + optional HMAC.' },
  { id: 'custom_rest', title: 'Custom REST API', detail: 'Any HTTPS ticketing API, mapped with safe dot-paths.' },
  { id: 'mock', title: 'Mock / Demo', detail: 'Built-in KYUUCON look-alike. No network, no key.' },
];

interface CustomDraft {
  method: 'GET' | 'POST';
  urlTemplate: string;
  keyHeader: string;
  bodyTemplate: string;
  valid: string;
  ticketStatus: string;
  holderName: string;
  eventId: string;
  eventTitle: string;
  ticketTier: string;
  paidValues: string;
  unpaidValues: string;
  inactiveValues: string;
}

const DEFAULT_CUSTOM: CustomDraft = {
  method: 'POST',
  urlTemplate: '',
  keyHeader: 'Authorization: Bearer {api_key}',
  bodyTemplate: '{"ticketCode": "{ticket_code}"}',
  valid: 'data.valid',
  ticketStatus: 'data.status',
  holderName: 'data.holder.name',
  eventId: 'data.event.id',
  eventTitle: 'data.event.title',
  ticketTier: '',
  paidValues: 'PAID, VALID',
  unpaidValues: 'UNPAID, PENDING',
  inactiveValues: 'INACTIVE, CANCELLED, REFUNDED',
};

function listOf(raw: string): string[] {
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

function customFromConfig(config: CustomAdapterConfig | null): CustomDraft {
  if (!config) return DEFAULT_CUSTOM;
  const [headerName, headerValue] = Object.entries(config.headers ?? {})[0] ?? [];
  const m = config.response_mapping ?? {};
  const r = config.status_rules ?? {};
  return {
    method: config.method ?? 'POST',
    urlTemplate: config.url_template ?? '',
    keyHeader: headerName ? `${headerName}: ${headerValue}` : '',
    bodyTemplate: config.body_template ? JSON.stringify(config.body_template) : DEFAULT_CUSTOM.bodyTemplate,
    valid: m.valid ?? '',
    ticketStatus: m.ticket_status ?? '',
    holderName: m.holder_name ?? '',
    eventId: m.event_id ?? '',
    eventTitle: m.event_title ?? '',
    ticketTier: m.ticket_tier ?? '',
    paidValues: (r.paid_values ?? []).join(', ') || DEFAULT_CUSTOM.paidValues,
    unpaidValues: (r.unpaid_values ?? []).join(', ') || DEFAULT_CUSTOM.unpaidValues,
    inactiveValues: (r.inactive_values ?? []).join(', ') || DEFAULT_CUSTOM.inactiveValues,
  };
}

function customToConfig(d: CustomDraft): CustomAdapterConfig {
  const headers: Record<string, string> = {};
  const sep = d.keyHeader.indexOf(':');
  if (sep > 0) headers[d.keyHeader.slice(0, sep).trim()] = d.keyHeader.slice(sep + 1).trim();
  let body: Record<string, unknown> | undefined;
  if (d.method === 'POST' && d.bodyTemplate.trim()) {
    const parsed: unknown = JSON.parse(d.bodyTemplate);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Body template must be a JSON object.');
    }
    body = parsed as Record<string, unknown>;
  }
  const mapping = Object.fromEntries(
    Object.entries({
      valid: d.valid,
      ticket_status: d.ticketStatus,
      holder_name: d.holderName,
      event_id: d.eventId,
      event_title: d.eventTitle,
      ticket_tier: d.ticketTier,
    }).filter(([, v]) => v.trim())
  ) as CustomAdapterConfig['response_mapping'];
  return {
    method: d.method,
    ...(d.urlTemplate.trim() ? { url_template: d.urlTemplate.trim() } : {}),
    headers,
    ...(body ? { body_template: body } : {}),
    response_mapping: mapping,
    status_rules: {
      paid_values: listOf(d.paidValues),
      unpaid_values: listOf(d.unpaidValues),
      inactive_values: listOf(d.inactiveValues),
    },
  };
}

function formatWhen(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export const TicketingIntegrationPanel: React.FC<{ event: Event }> = ({ event }) => {
  const [saved, setSaved] = useState<TicketingConfigView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState<TicketingProvider>('kyuucon_2026');
  const [endpoint, setEndpoint] = useState(KYUUCON_DEFAULT_ENDPOINT);
  const [apiKey, setApiKey] = useState('');
  const [clearApiKey, setClearApiKey] = useState(false);
  const [envKey, setEnvKey] = useState('');
  const [hmacEnabled, setHmacEnabled] = useState(false);
  const [signingSecret, setSigningSecret] = useState('');
  const [clearSigning, setClearSigning] = useState(false);
  const [passIds, setPassIds] = useState<string[]>([]);
  const [passInput, setPassInput] = useState('');
  const [scopes, setScopes] = useState('');
  const [timeoutMs, setTimeoutMs] = useState(String(DEFAULT_TIMEOUT_MS));
  const [policy, setPolicy] = useState<TicketingFailurePolicy>('strict');
  const [custom, setCustom] = useState<CustomDraft>(DEFAULT_CUSTOM);

  const [testCode, setTestCode] = useState('KYC26-VALID-0001');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TicketingTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [logs, setLogs] = useState<TicketingLogEntry[]>([]);

  const applySaved = useCallback((config: TicketingConfigView) => {
    setSaved(config);
    setEnabled(config.enabled);
    setProvider(config.provider_type);
    setEndpoint(config.endpoint_url);
    setApiKey('');
    setClearApiKey(false);
    setEnvKey(config.secret_env_key ?? '');
    setHmacEnabled(config.hmac_enabled);
    setSigningSecret('');
    setClearSigning(false);
    setPassIds(config.accepted_event_ids);
    setScopes((config.requested_fields ?? []).join(', '));
    setTimeoutMs(String(config.timeout_ms));
    setPolicy(config.failure_policy);
    setCustom(customFromConfig(config.custom_adapter_config));
  }, []);

  const refreshLogs = useCallback(async () => {
    try {
      const res = await apiClient.getTicketingLogs(event.id);
      setLogs(res.logs);
    } catch {
      // Logs are best-effort troubleshooting info.
    }
  }, [event.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotice(null);
    setTestResult(null);
    apiClient
      .getTicketingConfig(event.id)
      .then((config) => {
        if (!cancelled) applySaved(config);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the ticketing config.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    void refreshLogs();
    return () => {
      cancelled = true;
    };
  }, [event.id, applySaved, refreshLogs]);

  const chooseProvider = (next: TicketingProvider) => {
    setProvider(next);
    if (next === 'kyuucon_2026' && (!endpoint.trim() || provider !== 'kyuucon_2026')) {
      setEndpoint(KYUUCON_DEFAULT_ENDPOINT);
    }
    if (next === 'custom_rest' && endpoint === KYUUCON_DEFAULT_ENDPOINT) setEndpoint('');
    if (next === 'mock') setTestCode('KYC26-VALID-0001');
  };

  const addPassIds = (raw: string) => {
    const ids = parsePassIds(raw);
    if (ids.length) setPassIds((prev) => [...prev, ...ids.filter((id) => !prev.includes(id))].slice(0, 20));
    setPassInput('');
  };

  const buildInput = (): TicketingConfigInput => {
    const timeout = Number.parseInt(timeoutMs, 10);
    if (!Number.isFinite(timeout) || timeout < 500 || timeout > 10000) {
      throw new Error('Timeout must be between 500 and 10000 ms.');
    }
    const pendingPassIds = parsePassIds(passInput);
    const requested = listOf(scopes);
    if (requested.length > 12) throw new Error('Request at most 12 scopes.');
    return {
      enabled,
      provider_type: provider,
      endpoint_url: endpoint.trim(),
      api_key: apiKey.trim() || null,
      clear_api_key: clearApiKey,
      secret_env_key: envKey.trim() || null,
      signing_secret: signingSecret.trim() || null,
      clear_signing_secret: clearSigning,
      hmac_enabled: hmacEnabled,
      accepted_event_ids: [...passIds, ...pendingPassIds.filter((id) => !passIds.includes(id))],
      requested_fields: requested.length ? requested : null,
      custom_adapter_config: provider === 'custom_rest' ? customToConfig(custom) : null,
      timeout_ms: timeout,
      failure_policy: policy,
    };
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    let input: TicketingConfigInput;
    try {
      input = buildInput();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check the form values.');
      return;
    }
    setSaving(true);
    try {
      const next = await apiClient.saveTicketingConfig(event.id, input);
      applySaved(next);
      setPassInput('');
      setNotice(
        next.enabled
          ? `Live ticket verification is ON for ${event.name} (${PROVIDER_LABELS[next.provider_type]}).`
          : `Ticketing settings saved. Verification is OFF for ${event.name}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the ticketing config.');
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTestError(null);
    setTestResult(null);
    if (!testCode.trim()) {
      setTestError('Enter a sample ticket code.');
      return;
    }
    let draft: TicketingConfigInput;
    try {
      draft = buildInput();
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Check the form values.');
      return;
    }
    setTesting(true);
    try {
      setTestResult(await apiClient.testTicketingConfig(event.id, testCode.trim(), draft));
      void refreshLogs();
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Test lookup failed.');
    } finally {
      setTesting(false);
    }
  };

  const lockedUntil = saved?.locked_until && Date.parse(saved.locked_until) > Date.now() ? saved.locked_until : null;
  const needsKey = provider !== 'mock';
  const keyBadge = useMemo(() => {
    if (!saved || clearApiKey) return null;
    if (saved.api_key_source === 'stored') return `Saved ${saved.api_key_hint ?? '••••'}`;
    if (saved.api_key_source === 'env') return `From env ${saved.secret_env_key}`;
    return null;
  }, [saved, clearApiKey]);

  if (loading) {
    return (
      <p role="status" className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-6 text-sm text-ink-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        Loading ticketing settings…
      </p>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-12">
      <form
        onSubmit={handleSave}
        className="space-y-5 rounded-2xl border border-line bg-surface/95 p-6 lg:col-span-7"
        aria-labelledby="ticketing-heading"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="ticketing-heading" className="flex items-center gap-2 text-lg font-bold text-ink">
              <ShieldCheck className="h-5 w-5 text-brand-highlight" aria-hidden="true" />
              Ticket Holder Verification
            </h2>
            <p className="mt-1 text-xs text-ink-muted">
              Check every Visitor Pass of <strong className="text-ink">{event.name}</strong> against the ticketing
              provider on each POS scan, Claim Receipt and ticket check-in. Lookups are always live (never cached).
            </p>
          </div>
          <label className="inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-line bg-recess px-3 py-2 text-sm font-semibold text-ink">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="h-4 w-4"
            />
            Enable Live Ticket Verification
          </label>
        </div>

        {lockedUntil && (
          <p role="alert" className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
            The provider paused lookups (429) until {new Date(lockedUntil).toLocaleTimeString()}. Scans fall back to
            the failure policy until then.
          </p>
        )}
        {saved && !saved.secret_store_configured && needsKey && (
          <p className="flex items-start gap-2 rounded-xl border border-line-strong bg-raised px-3 py-2 text-xs text-ink">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
            The server has no TICKETING_MASTER_KEY, so API keys cannot be stored. Set it, or name a KYUUCON_* env var
            below.
          </p>
        )}

        <fieldset>
          <legend className={LABEL}>Provider</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {PROVIDERS.map((p) => (
              <label
                key={p.id}
                className={`flex cursor-pointer flex-col gap-1 rounded-xl border p-3 text-left transition ${
                  provider === p.id ? 'border-line-strong bg-raised ring-2 ring-brand-highlight/60' : 'border-line bg-recess hover:bg-raised'
                }`}
              >
                <span className="flex items-center gap-2 text-sm font-bold text-ink">
                  <input
                    type="radio"
                    name="ticketing-provider"
                    value={p.id}
                    checked={provider === p.id}
                    onChange={() => chooseProvider(p.id)}
                  />
                  {p.title}
                </span>
                <span className="text-[11px] text-ink-muted">{p.detail}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {provider !== 'mock' && (
          <div>
            <label htmlFor="ticketing-endpoint" className={LABEL}>
              Endpoint URL
            </label>
            <input
              id="ticketing-endpoint"
              type="url"
              inputMode="url"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={provider === 'kyuucon_2026' ? KYUUCON_DEFAULT_ENDPOINT : 'https://tickets.example.com/v1/lookup'}
              className={`${INPUT} font-mono text-xs`}
            />
            <p className={HINT}>HTTPS only. Private, loopback and link-local hosts are refused by the server.</p>
          </div>
        )}

        {needsKey && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="ticketing-api-key" className={`${LABEL} flex items-center gap-1`}>
                <KeyRound className="h-3 w-3" aria-hidden="true" /> API Key (write-only)
              </label>
              <input
                id="ticketing-api-key"
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setClearApiKey(false);
                }}
                placeholder={keyBadge ? 'Leave blank to keep the saved key' : 'Paste the Bearer API key'}
                className={`${INPUT} font-mono text-xs`}
              />
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {keyBadge && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-line bg-raised px-2 py-0.5 text-[11px] font-semibold text-ink">
                    <Lock className="h-3 w-3" aria-hidden="true" />
                    {keyBadge}
                  </span>
                )}
                {saved?.api_key_source === 'stored' && !clearApiKey && (
                  <button
                    type="button"
                    onClick={() => {
                      setClearApiKey(true);
                      setApiKey('');
                    }}
                    className="text-[11px] font-semibold text-ink-muted underline hover:text-ink"
                  >
                    Remove saved key
                  </button>
                )}
                {clearApiKey && <span className="text-[11px] font-semibold text-danger">Key will be removed on save.</span>}
              </div>
            </div>
            <div>
              <label htmlFor="ticketing-env-key" className={LABEL}>
                Or server env var
              </label>
              <input
                id="ticketing-env-key"
                type="text"
                value={envKey}
                onChange={(e) => setEnvKey(e.target.value.toUpperCase())}
                placeholder="KYUUCON_API_KEY"
                className={`${INPUT} font-mono text-xs`}
              />
              <p className={HINT}>Used when no key is saved. Must be named KYUUCON_* or TICKETING_*.</p>
            </div>
          </div>
        )}

        {provider !== 'custom_rest' && (
          <div className="space-y-2 rounded-xl border border-line bg-recess/60 p-3">
            <label className="flex items-center gap-2 text-sm font-semibold text-ink">
              <input type="checkbox" checked={hmacEnabled} onChange={(e) => setHmacEnabled(e.target.checked)} />
              HMAC request signing (X-Kyuu-Signature, for raw scopes)
            </label>
            {hmacEnabled && (
              <div>
                <label htmlFor="ticketing-signing-secret" className={LABEL}>
                  Signing Secret (write-only)
                </label>
                <input
                  id="ticketing-signing-secret"
                  type="password"
                  autoComplete="new-password"
                  value={signingSecret}
                  onChange={(e) => {
                    setSigningSecret(e.target.value);
                    setClearSigning(false);
                  }}
                  placeholder={saved?.has_signing_secret && !clearSigning ? 'Leave blank to keep the saved secret' : 'HMAC signing secret'}
                  className={`${INPUT} font-mono text-xs`}
                />
                {saved?.has_signing_secret && !clearSigning && (
                  <span className="mt-1 inline-flex items-center gap-1 rounded-full border border-line bg-raised px-2 py-0.5 text-[11px] font-semibold text-ink">
                    <Lock className="h-3 w-3" aria-hidden="true" /> Signing secret saved
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        <div>
          <label htmlFor="ticketing-pass-input" className={LABEL}>
            Accepted Pass Event IDs
          </label>
          <div className="flex flex-wrap gap-1.5 rounded-xl border border-line-strong bg-recess p-2">
            {passIds.map((id) => (
              <span
                key={id}
                className="inline-flex items-center gap-1 rounded-full border border-line bg-raised px-2 py-0.5 font-mono text-[11px] font-semibold text-ink"
              >
                {id}
                <button
                  type="button"
                  onClick={() => setPassIds((prev) => prev.filter((x) => x !== id))}
                  className="rounded-full p-0.5 text-ink-muted hover:text-ink"
                  aria-label={`Remove ${id}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <input
              id="ticketing-pass-input"
              type="text"
              value={passInput}
              onChange={(e) => setPassInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault();
                  addPassIds(passInput);
                }
              }}
              onBlur={() => passInput.trim() && addPassIds(passInput)}
              placeholder={passIds.length ? 'Add another…' : 'kyuucon-presale-day1, …'}
              className="min-w-[10rem] flex-1 bg-transparent px-1 py-0.5 font-mono text-xs text-ink focus:outline-none"
            />
          </div>
          <p className={HINT}>
            Empty = any pass. One id = single-event lock (sent as eventId). Several = multi-pass, checked locally.{' '}
            {passIds.length === 0 && (
              <button
                type="button"
                onClick={() => setPassIds([...KYUUCON_SAMPLE_PASS_IDS])}
                className="font-semibold text-ink underline"
              >
                Use KYUUCON presale passes
              </button>
            )}
          </p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          {provider === 'kyuucon_2026' && (
            <div className="sm:col-span-3">
              <label htmlFor="ticketing-scopes" className={LABEL}>
                Requested Scopes <span className="font-normal normal-case tracking-normal text-ink-muted">(optional, 1–12)</span>
              </label>
              <input
                id="ticketing-scopes"
                type="text"
                value={scopes}
                onChange={(e) => setScopes(e.target.value)}
                placeholder="Leave empty to use the key's default scopes"
                className={`${INPUT} font-mono text-xs`}
              />
            </div>
          )}
          <div>
            <label htmlFor="ticketing-timeout" className={LABEL}>
              Timeout (ms)
            </label>
            <input
              id="ticketing-timeout"
              type="number"
              min={500}
              max={10000}
              step={100}
              value={timeoutMs}
              onChange={(e) => setTimeoutMs(e.target.value)}
              className={INPUT}
            />
          </div>
          <div className="sm:col-span-2">
            <label htmlFor="ticketing-policy" className={LABEL}>
              Failure Policy
            </label>
            <select
              id="ticketing-policy"
              value={policy}
              onChange={(e) => setPolicy(e.target.value as TicketingFailurePolicy)}
              className={INPUT}
            >
              <option value="strict">Strict: block when the provider is down (503, retry later)</option>
              <option value="fail_open_if_checked_in">Fail open for passes already verified at check-in</option>
            </select>
          </div>
        </div>

        {provider === 'custom_rest' && <CustomAdapterFields draft={custom} onChange={setCustom} />}

        {error && (
          <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs font-semibold text-ink">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="flex items-center gap-2 rounded-xl border border-line-strong bg-raised px-3 py-2 text-xs font-semibold text-ink">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-money" aria-hidden="true" />
            {notice}
          </p>
        )}

        <div className="flex flex-wrap gap-2">
          <button type="submit" disabled={saving} className="tm-btn-primary min-h-[44px] px-5 text-sm">
            {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Plug className="h-4 w-4" aria-hidden="true" />}
            Save Integration
          </button>
          {saved && (
            <button type="button" onClick={() => applySaved(saved)} className="tm-btn-secondary min-h-[44px] px-4 text-sm">
              Discard changes
            </button>
          )}
        </div>
      </form>

      <div className="space-y-6 lg:col-span-5">
        <section className="space-y-3 rounded-2xl border border-line bg-surface/95 p-6" aria-labelledby="ticketing-test-heading">
          <h3 id="ticketing-test-heading" className="flex items-center gap-2 text-base font-bold text-ink">
            <FlaskConical className="h-4 w-4 text-brand-highlight" aria-hidden="true" />
            Test Ticket Lookup
          </h3>
          <p className="text-xs text-ink-muted">
            Runs one live, server-side lookup with the settings in the form (saved or not). Logged as an admin test.
          </p>
          <div className="flex gap-2">
            <label htmlFor="ticketing-test-code" className="sr-only">
              Sample ticket code
            </label>
            <input
              id="ticketing-test-code"
              type="text"
              value={testCode}
              onChange={(e) => setTestCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleTest();
                }
              }}
              placeholder="KYC26-…"
              className={`${INPUT} font-mono text-xs`}
            />
            <button
              type="button"
              onClick={() => void handleTest()}
              disabled={testing}
              className="tm-btn-primary min-h-[44px] shrink-0 px-4 text-sm"
            >
              {testing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              Test Connection
            </button>
          </div>
          {provider === 'mock' && (
            <div className="flex flex-wrap gap-1.5" aria-label="Mock sample codes">
              {MOCK_SAMPLE_CODES.map((code) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setTestCode(code)}
                  className="rounded-full border border-line bg-recess px-2 py-0.5 font-mono text-[11px] text-ink hover:bg-raised"
                >
                  {code}
                </button>
              ))}
            </div>
          )}
          {testError && (
            <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs font-semibold text-ink">
              {testError}
            </p>
          )}
          {testResult && <TestResultCard result={testResult} />}
        </section>

        <section className="space-y-3 rounded-2xl border border-line bg-surface/95 p-6" aria-labelledby="ticketing-logs-heading">
          <div className="flex items-center justify-between gap-2">
            <h3 id="ticketing-logs-heading" className="text-base font-bold text-ink">
              Recent Verifications
            </h3>
            <button
              type="button"
              onClick={() => void refreshLogs()}
              className="tm-btn-secondary min-h-[36px] px-3 text-xs"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> Refresh
            </button>
          </div>
          {logs.length === 0 ? (
            <p className="text-xs text-ink-muted">No lookups yet for this event.</p>
          ) : (
            <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
              {logs.map((log) => (
                <li key={log.id} className="flex items-center justify-between gap-3 bg-recess/60 px-3 py-2 text-xs">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 font-semibold text-ink">
                      {log.allowed ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-money" aria-hidden="true" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                      )}
                      {log.result_status}
                      <span className="font-mono font-normal text-ink-muted">{log.ticket_code_masked}</span>
                    </p>
                    <p className="truncate text-[11px] text-ink-muted">
                      {log.trigger_source.replace(/_/g, ' ')} · {log.latency_ms} ms
                      {log.http_status ? ` · HTTP ${log.http_status}` : ''}
                      {log.upstream_request_id ? ` · ${log.upstream_request_id}` : ''}
                    </p>
                  </div>
                  <span className="shrink-0 text-[11px] tabular-nums text-ink-muted">{formatWhen(log.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};

const TestResultCard: React.FC<{ result: TicketingTestResult }> = ({ result }) => {
  const rows: Array<[string, string | null]> = [
    ['Holder', result.holder_assigned ? result.holder_name : result.valid ? 'Not assigned yet' : null],
    ['Pass', [result.external_event_title, result.external_event_id && `(${result.external_event_id})`].filter(Boolean).join(' ') || null],
    ['Ticket', result.ticket_code_masked],
    ['Latency', `${result.latency_ms} ms${result.http_status ? ` · HTTP ${result.http_status}` : ''}`],
    ['X-Request-Id', result.upstream_request_id],
    [
      'Quota left',
      result.rate_limit_remaining !== null || result.daily_quota_remaining !== null
        ? `${result.rate_limit_remaining ?? '–'} / min · ${result.daily_quota_remaining ?? '–'} today`
        : null,
    ],
  ];
  return (
    <div role="status" aria-live="polite" className="space-y-2 rounded-xl border border-line-strong bg-recess p-3">
      <p
        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${
          result.valid ? 'bg-accent-soft text-accent-strong' : 'border border-danger/50 bg-danger/10 text-ink'
        }`}
      >
        {result.valid ? (
          <BadgeCheck className="h-4 w-4" aria-hidden="true" />
        ) : (
          <XCircle className="h-4 w-4 text-danger" aria-hidden="true" />
        )}
        {result.valid ? 'Verified' : 'Rejected'} · {result.status}
      </p>
      <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-xs">
        {rows
          .filter(([, value]) => value)
          .map(([label, value]) => (
            <React.Fragment key={label}>
              <dt className="text-ink-muted">{label}</dt>
              <dd className="break-all font-semibold text-ink">{value}</dd>
            </React.Fragment>
          ))}
      </dl>
      {result.warning_message && <p className="text-[11px] text-ink-muted">{result.warning_message}</p>}
    </div>
  );
};

const CustomAdapterFields: React.FC<{ draft: CustomDraft; onChange: (next: CustomDraft) => void }> = ({
  draft,
  onChange,
}) => {
  const set = <K extends keyof CustomDraft>(key: K, value: CustomDraft[K]) => onChange({ ...draft, [key]: value });
  const mapping: Array<[keyof CustomDraft, string, string]> = [
    ['valid', 'valid', 'data.valid'],
    ['ticketStatus', 'ticket status', 'data.status'],
    ['holderName', 'holder name', 'data.holder.name'],
    ['eventId', 'pass id', 'data.event.id'],
    ['eventTitle', 'pass title', 'data.event.title'],
    ['ticketTier', 'ticket tier', 'data.tier'],
  ];
  return (
    <fieldset className="space-y-3 rounded-xl border border-line bg-recess/60 p-3">
      <legend className="px-1 text-xs font-bold uppercase tracking-wider text-ink">Custom REST adapter</legend>
      <div className="grid gap-3 sm:grid-cols-4">
        <div>
          <label htmlFor="custom-method" className={LABEL}>
            Method
          </label>
          <select
            id="custom-method"
            value={draft.method}
            onChange={(e) => set('method', e.target.value as 'GET' | 'POST')}
            className={INPUT}
          >
            <option value="POST">POST</option>
            <option value="GET">GET</option>
          </select>
        </div>
        <div className="sm:col-span-3">
          <label htmlFor="custom-url" className={LABEL}>
            URL template <span className="font-normal normal-case tracking-normal text-ink-muted">(optional)</span>
          </label>
          <input
            id="custom-url"
            type="text"
            value={draft.urlTemplate}
            onChange={(e) => set('urlTemplate', e.target.value)}
            placeholder="https://tickets.example.com/v2/check?code={ticket_code}"
            className={`${INPUT} font-mono text-xs`}
          />
        </div>
      </div>
      <div>
        <label htmlFor="custom-key-header" className={LABEL}>
          API key header
        </label>
        <input
          id="custom-key-header"
          type="text"
          value={draft.keyHeader}
          onChange={(e) => set('keyHeader', e.target.value)}
          placeholder="X-Api-Key: {api_key}"
          className={`${INPUT} font-mono text-xs`}
        />
      </div>
      {draft.method === 'POST' && (
        <div>
          <label htmlFor="custom-body" className={LABEL}>
            Body template (JSON)
          </label>
          <textarea
            id="custom-body"
            rows={2}
            value={draft.bodyTemplate}
            onChange={(e) => set('bodyTemplate', e.target.value)}
            className={`${INPUT} font-mono text-xs`}
          />
        </div>
      )}
      <p className="text-[11px] text-ink-muted">
        Placeholders: <code>{'{ticket_code}'}</code>, <code>{'{event_id}'}</code>, and <code>{'{api_key}'}</code> (headers
        only). Response paths are plain dot-paths such as <code>data.holder.name</code> or <code>items.0.id</code>.
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        {mapping.map(([key, label, placeholder]) => (
          <div key={key}>
            <label htmlFor={`custom-map-${key}`} className={LABEL}>
              {label}
            </label>
            <input
              id={`custom-map-${key}`}
              type="text"
              value={draft[key]}
              onChange={(e) => set(key, e.target.value)}
              placeholder={placeholder}
              className={`${INPUT} font-mono text-xs`}
            />
          </div>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {(
          [
            ['paidValues', 'Paid values'],
            ['unpaidValues', 'Unpaid values'],
            ['inactiveValues', 'Inactive values'],
          ] as const
        ).map(([key, label]) => (
          <div key={key}>
            <label htmlFor={`custom-rule-${key}`} className={LABEL}>
              {label}
            </label>
            <input
              id={`custom-rule-${key}`}
              type="text"
              value={draft[key]}
              onChange={(e) => set(key, e.target.value)}
              className={`${INPUT} text-xs`}
            />
          </div>
        ))}
      </div>
    </fieldset>
  );
};
