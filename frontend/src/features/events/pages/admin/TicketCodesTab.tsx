import React from 'react';
import { Check, CheckCircle2, Copy, Info, Plus, Ticket, Upload } from 'lucide-react';
import { ticketCodesExternalBanner } from '../../../../lib/externalTicketingUi';
import { useCopyFeedback } from '../../../../lib/useCopyFeedback';
import type { Event, TicketRoleType } from '../../../../types/types';
import type { TicketCodeTools } from './useTicketCodes';

/** Event Ticket Codes: generate, bulk-import from CSV and search the registry. */
export const TicketCodesTab: React.FC<{ selectedEvent: Event; tickets: TicketCodeTools }> = ({ selectedEvent, tickets }) => {
  const {
    ticketRole, setTicketRole, ticketBatchCount, setTicketBatchCount, ticketSearch, setTicketSearch,
    csvBulkText, setCsvBulkText,
    userMap, eventTickets, selectedExternalProvider,
    handleGenerateTickets, processCsvTicketLines, handleCsvFileUpload,
  } = tickets;
  const { copiedKey: copiedTicketId, copy } = useCopyFeedback(1200);
  return (
    <div className="grid gap-6 lg:grid-cols-12">
      {selectedExternalProvider && (
        <div
          role="note"
          data-testid="ticket-codes-external-banner"
          className="flex items-start gap-2 rounded-xl border border-info-500/30 bg-info-500/10 px-4 py-2.5 text-xs text-info-200 lg:col-span-12"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{ticketCodesExternalBanner(selectedExternalProvider)}</span>
        </div>
      )}
      <div className="space-y-4 lg:col-span-5">
        <div className="rounded-2xl border border-line bg-surface/95 p-5">
          <h2 className="flex items-center gap-2 text-base font-bold text-ink">
            <Ticket className="h-5 w-5 text-brand-highlight" />
            Generate Event Ticket Codes
          </h2>
          <p className="mt-1 text-xs text-ink-muted">
            Create Visitor or Booth Event Ticket Codes for <strong>{selectedEvent.name}</strong>.
          </p>

          <div className="mt-4 grid grid-cols-2 gap-2">
            <select
              value={ticketRole}
              onChange={(e) => setTicketRole(e.target.value as TicketRoleType)}
              className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs font-semibold text-ink"
            >
              {selectedExternalProvider ? (
                <>
                  <option value="merchant">Tenant Booth (SLR)</option>
                  <option value="buyer">Visitor Comp Pass (BYR)</option>
                </>
              ) : (
                <>
                  <option value="buyer">Visitor Ticket (BYR)</option>
                  <option value="merchant">Tenant Booth (SLR)</option>
                </>
              )}
            </select>
            <input
              type="number"
              min={1}
              max={50}
              value={ticketBatchCount}
              onChange={(e) => setTicketBatchCount(Number(e.target.value) || 1)}
              className="rounded-xl border border-line-strong bg-recess px-3 py-2 text-xs text-ink"
            />
          </div>

          <button
            type="button"
            onClick={() => void handleGenerateTickets()}
            className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-brand px-4 py-2.5 text-xs font-bold text-on-brand hover:bg-brand-hover"
          >
            <Plus className="h-4 w-4" />
            Generate {ticketBatchCount} Ticket(s)
          </button>
        </div>

        <div className="rounded-2xl border border-line bg-surface/95 p-5">
          <h3 className="flex items-center gap-2 text-sm font-bold text-ink">
            <Upload className="h-4 w-4 text-success-400" />
            Bulk CSV Import
          </h3>
          <p className="mt-1 text-xs text-ink-muted">
            Format: <code>TKT-9001-BYR,buyer</code> or <code>TKT-9002-SLR,merchant</code>
          </p>

          <textarea
            rows={4}
            value={csvBulkText}
            onChange={(e) => setCsvBulkText(e.target.value)}
            placeholder={'TKT-9001-BYR,buyer\nTKT-9002-SLR,merchant'}
            className="mt-3 w-full rounded-xl border border-line-strong bg-recess p-3 font-mono text-xs text-ink"
          />

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <label className="cursor-pointer rounded-xl border border-line-strong bg-raised px-3 py-2 text-xs font-semibold text-ink hover:bg-line-strong">
              Upload .CSV File
              <input
                type="file"
                accept=".csv,.txt"
                onChange={handleCsvFileUpload}
                className="hidden"
              />
            </label>
            <button
              type="button"
              disabled={!csvBulkText.trim()}
              onClick={() => void processCsvTicketLines(csvBulkText)}
              className="tm-disabled rounded-xl bg-success-600 px-4 py-2 text-xs font-bold text-on-brand hover:bg-success-500"
            >
              Import Pasted Lines
            </button>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-line bg-surface/95 p-5 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-bold text-ink">
            Ticket Registry ({eventTickets.length})
          </h3>
          <input
            type="text"
            value={ticketSearch}
            onChange={(e) => setTicketSearch(e.target.value)}
            placeholder="Search Event Ticket Code or claimer..."
            className="rounded-xl border border-line-strong bg-recess px-3 py-1.5 text-xs text-ink"
          />
        </div>

        <div className="mt-4 max-h-[460px] space-y-2 overflow-y-auto pr-1">
          {eventTickets.map((t) => {
            const claimer = t.claimed_by_user_id
              ? userMap.get(t.claimed_by_user_id)
              : undefined;
            return (
              <div
                key={t.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-line bg-recess/75 px-3.5 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2.5">
                  <span className="font-mono font-bold text-ink">{t.uid_code}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      t.role_type === 'merchant'
                        ? 'bg-success-500/20 text-success-300'
                        : 'bg-accent-500/20 text-brand-highlight'
                    }`}
                  >
                    {t.role_type}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  {claimer ? (
                    <span className="inline-flex items-center gap-1 text-success-300">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Claimed by {claimer.username}
                    </span>
                  ) : (
                    <span className="text-ink-muted">Unclaimed</span>
                  )}
                  <button
                    type="button"
                    onClick={() => void copy(t.uid_code, t.id)}
                    className="rounded-lg bg-raised p-1.5 text-ink-soft hover:text-ink"
                    title="Copy Event Ticket Code"
                  >
                    {copiedTicketId === t.id ? (
                      <Check className="h-3.5 w-3.5 text-success-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                  {copiedTicketId === t.id && (
                    <span className="text-[10px] text-success-300">Copied</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
