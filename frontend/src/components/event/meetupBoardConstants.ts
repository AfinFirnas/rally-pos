import type { ChatSenderRole } from '../../types/types';

export const POPULAR_CHARACTER_CHIPS = [
  'Naruto',
  'Luffy',
  'Ahri',
  'Leon',
  'Gojo Satoru',
  'Hatsune Miku',
] as const;

export const ACTIVITY_TAGS = [
  'Photoshoot',
  'Group Meetup',
  'Merch Trade',
  'Reels / TikTok Collab',
  'Hangout',
] as const;

export const ROLE_META: Record<ChatSenderRole, { label: string; pill: string }> = {
  buyer: { label: 'Visitor', pill: 'border-line bg-raised text-ink-muted' },
  merchant: { label: 'Tenant', pill: 'border-brand/40 bg-brand/10 text-brand-highlight' },
  organizer: { label: 'Organizer', pill: 'border-gold/40 bg-gold/10 text-gold-ink' },
};

export const PILL_BASE = 'rounded-lg border text-xs font-semibold transition';
export const PILL_IDLE = 'border-line bg-raised text-ink-muted hover:border-line-strong hover:text-ink';
export const PILL_ACTIVE = 'border-brand bg-brand/15 text-ink';

export const formatClock = (iso: string): string =>
  new Date(iso).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });

export const formatPresetLabel = (minutes: number): string =>
  minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;