// Phase 12/15: the Custom REST adapter form draft <-> CustomAdapterConfig.
// Shared by the Ticket Verification tab and the Create New Event form.
import type { CustomAdapterConfig } from '../features/events/ticketVerification';

export interface CustomDraft {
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

export const DEFAULT_CUSTOM: CustomDraft = {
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

export function listOf(raw: string): string[] {
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function customFromConfig(config: CustomAdapterConfig | null): CustomDraft {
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

export function customToConfig(d: CustomDraft): CustomAdapterConfig {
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
