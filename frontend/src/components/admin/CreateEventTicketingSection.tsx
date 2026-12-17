import React, { useState } from 'react';
import { ChevronDown, FlaskConical, KeyRound, Loader2, Plug } from 'lucide-react';
import { apiClient } from '../../services/apiClient';
import {
  buildCreateEventTicketingInput,
  chooseCreateEventProvider,
  CREATE_EVENT_PROVIDER_OPTIONS,
  KYUUCON_EXAMPLE_PASS_IDS,
  type CreateEventTicketingDraft,
} from '../../lib/createEventTicketing';
import { KYUUCON_DEFAULT_ENDPOINT, MOCK_SAMPLE_CODES, type TicketingTestResult } from '../../lib/ticketVerification';
import { CustomAdapterFields, TestResultCard } from './TicketingIntegrationPanel';

const LABEL = 'mb-1 block text-xs font-semibold uppercase tracking-wider text-ink-soft';
const INPUT = 'w-full rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink';
const HINT = 'mt-1 text-[11px] text-ink-muted';

/**
 * Phase 15: optional 3rd-party ticketing API, configured while creating the
 * event (saved with it in one transaction; editable later in the Ticket
 * Verification tab). Collapsed and empty by default ("None").
 */
export const CreateEventTicketingSection: React.FC<{
  draft: CreateEventTicketingDraft;
  onChange: (next: CreateEventTicketingDraft) => void;
  disabled?: boolean;
}> = ({ draft, onChange, disabled }) => {
  const [open, setOpen] = useState(false);
  const [testCode, setTestCode] = useState('KYC26-VALID-0001');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TicketingTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const set = <K extends keyof CreateEventTicketingDraft>(key: K, value: CreateEventTicketingDraft[K]) => {
    onChange({ ...draft, [key]: value });
    setTestResult(null);
  };
  const provider = draft.provider;
  const selected = CREATE_EVENT_PROVIDER_OPTIONS.find((o) => o.id === provider);
  const needsKey = provider === 'kyuucon_2026' || provider === 'custom_rest';

  const handleTest = async () => {
    setTestError(null);
    setTestResult(null);
    if (!testCode.trim()) {
      setTestError('Enter a sample ticket code.');
      return;
    }
    let input;
    try {
      input = buildCreateEventTicketingInput(draft);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Check the ticketing fields.');
      return;
    }
    if (!input) return;
    setTesting(true);
    try {
      setTestResult(await apiClient.testDraftTicketingConfig(testCode.trim(), input));
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Test lookup failed.');
    } finally {
      setTesting(false);
    }
  };

  return (
    <section
      className="rounded-xl border border-line bg-recess/60"
      aria-labelledby="create-event-ticketing-heading"
      data-testid="create-event-ticketing"
    >
      <h3 id="create-event-ticketing-heading" className="m-0">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls="create-event-ticketing-body"
          className="flex min-h-[44px] w-full items-center gap-2 px-3 py-2 text-left"
        >
          <Plug className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
          <span className="flex-1 text-xs font-bold uppercase tracking-wider text-ink">
            Third-Party Ticketing API Integration{' '}
            <span className="font-normal normal-case tracking-normal text-ink-muted">(Optional)</span>
          </span>
          {provider !== 'none' && (
            <span className="rounded-full border border-line-strong bg-surface px-2 py-0.5 text-[10px] font-semibold text-ink">
              {selected?.title}
            </span>
          )}
          <ChevronDown
            className={`h-4 w-4 shrink-0 text-ink-muted transition ${open ? 'rotate-180' : ''}`}
            aria-hidden="true"
          />
        </button>
      </h3>

      <div id="create-event-ticketing-body" hidden={!open} className="space-y-3 border-t border-line px-3 pb-3 pt-3">
        <fieldset disabled={disabled}>
          <legend className="sr-only">Ticketing provider</legend>
          <div className="grid grid-cols-2 gap-2">
            {CREATE_EVENT_PROVIDER_OPTIONS.map((option) => {
              const active = provider === option.id;
              return (
                <label
                  key={option.id}
                  className={`flex cursor-pointer flex-col gap-0.5 rounded-xl border p-2.5 text-left transition ${
                    active
                      ? 'border-line-strong bg-raised ring-2 ring-brand-highlight/60'
                      : 'border-line bg-surface hover:bg-raised'
                  }`}
                >
                  <span className="flex items-center gap-2 text-xs font-bold text-ink">
                    <input
                      type="radio"
                      name="create-event-ticketing-provider"
                      value={option.id}
                      checked={active}
                      onChange={() => {
                        onChange(chooseCreateEventProvider(draft, option.id));
                        setTestResult(null);
                        setTestError(null);
                      }}
                    />
                    {option.title}
                  </span>
                  <span className="text-[11px] text-ink-muted">{option.detail}</span>
                </label>
              );
            })}
          </div>
        </fieldset>

        {provider === 'none' && (
          <p className="text-[11px] text-ink-muted">
            No external ticket check. You can connect a ticketing API later in the Ticket Verification tab.
          </p>
        )}

        {provider !== 'none' && provider !== 'mock' && (
          <div>
            <label htmlFor="create-ticketing-endpoint" className={LABEL}>
              Endpoint URL
            </label>
            <input
              id="create-ticketing-endpoint"
              type="url"
              inputMode="url"
              value={draft.endpoint}
              onChange={(e) => set('endpoint', e.target.value)}
              placeholder={
                provider === 'kyuucon_2026' ? KYUUCON_DEFAULT_ENDPOINT : 'https://tickets.example.com/v1/lookup'
              }
              className={`${INPUT} font-mono`}
            />
            <p className={HINT}>HTTPS only. Private, loopback and link-local hosts are refused by the server.</p>
          </div>
        )}

        {needsKey && (
          <div className="space-y-2">
            <div className="tm-seg grid w-full grid-cols-2" role="group" aria-label="API key source">
              {(
                [
                  ['key', 'API Key'],
                  ['env', 'Server Env Var'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={draft.keySource === id}
                  onClick={() => set('keySource', id)}
                  className={`tm-seg-btn min-h-[36px] py-1.5 text-xs ${draft.keySource === id ? 'tm-seg-btn-active' : ''}`}
                >
                  {label}
                </button>
              ))}
            </div>
            {draft.keySource === 'key' ? (
              <div>
                <label htmlFor="create-ticketing-api-key" className={`${LABEL} flex items-center gap-1`}>
                  <KeyRound className="h-3 w-3" aria-hidden="true" /> API Key (write-only)
                </label>
                <input
                  id="create-ticketing-api-key"
                  type="password"
                  autoComplete="new-password"
                  value={draft.apiKey}
                  onChange={(e) => set('apiKey', e.target.value)}
                  placeholder="Paste the Bearer API key"
                  className={`${INPUT} font-mono`}
                />
                <p className={HINT}>Encrypted on the server. It is never shown again.</p>
              </div>
            ) : (
              <div>
                <label htmlFor="create-ticketing-env-key" className={LABEL}>
                  Server Env Var
                </label>
                <input
                  id="create-ticketing-env-key"
                  type="text"
                  value={draft.envKey}
                  onChange={(e) => set('envKey', e.target.value.toUpperCase())}
                  placeholder="KYUUCON_API_KEY"
                  className={`${INPUT} font-mono`}
                />
                <p className={HINT}>Must be named KYUUCON_* or TICKETING_*.</p>
              </div>
            )}
          </div>
        )}

        {provider === 'kyuucon_2026' && (
          <div className="space-y-2 rounded-xl border border-line bg-surface/60 p-2.5">
            <label className="flex items-center gap-2 text-xs font-semibold text-ink">
              <input
                type="checkbox"
                checked={draft.hmacEnabled}
                onChange={(e) => set('hmacEnabled', e.target.checked)}
              />
              HMAC Request Signing (optional)
            </label>
            {draft.hmacEnabled && (
              <div>
                <label htmlFor="create-ticketing-signing" className={LABEL}>
                  Signing Secret (write-only)
                </label>
                <input
                  id="create-ticketing-signing"
                  type="password"
                  autoComplete="new-password"
                  value={draft.signingSecret}
                  onChange={(e) => set('signingSecret', e.target.value)}
                  placeholder="HMAC signing secret"
                  className={`${INPUT} font-mono`}
                />
              </div>
            )}
          </div>
        )}

        {(provider === 'kyuucon_2026' || provider === 'mock') && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="create-ticketing-pass-ids" className={LABEL}>
                Accepted Pass Event IDs
              </label>
              <input
                id="create-ticketing-pass-ids"
                type="text"
                value={draft.passIds}
                onChange={(e) => set('passIds', e.target.value)}
                placeholder={KYUUCON_EXAMPLE_PASS_IDS}
                className={`${INPUT} font-mono`}
              />
              <p className={HINT}>
                Empty = any pass.{' '}
                {!draft.passIds.trim() && (
                  <button
                    type="button"
                    onClick={() => set('passIds', KYUUCON_EXAMPLE_PASS_IDS)}
                    className="font-semibold text-ink underline"
                  >
                    Use KYUUCON presale passes
                  </button>
                )}
              </p>
            </div>
            {provider === 'kyuucon_2026' && (
              <div>
                <label htmlFor="create-ticketing-scopes" className={LABEL}>
                  Requested Scopes{' '}
                  <span className="font-normal normal-case tracking-normal text-ink-muted">(optional)</span>
                </label>
                <input
                  id="create-ticketing-scopes"
                  type="text"
                  value={draft.scopes}
                  onChange={(e) => set('scopes', e.target.value)}
                  placeholder="holder.name, ticket.tier"
                  className={`${INPUT} font-mono`}
                />
              </div>
            )}
          </div>
        )}

        {provider === 'custom_rest' && (
          <CustomAdapterFields
            draft={draft.custom}
            onChange={(next) => set('custom', next)}
            idPrefix="create-custom"
          />
        )}

        {provider !== 'none' && (
          <div className="space-y-2 rounded-xl border border-line bg-surface/60 p-2.5">
            <label htmlFor="create-ticketing-test-code" className={LABEL}>
              Test Connection
            </label>
            <div className="flex gap-2">
              <input
                id="create-ticketing-test-code"
                type="text"
                value={testCode}
                onChange={(e) => setTestCode(e.target.value)}
                placeholder="Sample ticket code"
                className={`${INPUT} min-w-0 flex-1 font-mono`}
              />
              <button
                type="button"
                onClick={() => void handleTest()}
                disabled={testing || disabled}
                className="tm-disabled tm-btn-ghost min-h-[36px] shrink-0 gap-1.5 px-3 py-1.5 text-xs"
              >
                {testing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Test Connection
              </button>
            </div>
            {provider === 'mock' && (
              <p className={HINT}>
                Try {MOCK_SAMPLE_CODES.slice(0, 3).join(', ')}. Nothing is saved until you create the
                event.
              </p>
            )}
            {testError && (
              <p role="alert" className="text-[11px] font-semibold text-danger-300">
                {testError}
              </p>
            )}
            {testResult && <TestResultCard result={testResult} />}
          </div>
        )}
      </div>
    </section>
  );
};
