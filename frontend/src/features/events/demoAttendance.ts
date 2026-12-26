/**
 * Demo Mode passes: find one by a scanned code, or create it. Shared by
 * check-in, POS checkout and Claim Receipts, like events/attendance.py.
 */
import { findUserBrands } from '../../lib/booths';
import { createUuid } from '../../services/api/localStore';
import { BUYER, grantRole } from '../identity/roles';
import { generateCryptographicQrCode } from '../sales/ledgerEngine';
import { demoUserQrCode, isUserQr } from './attendance';
import type { DemoSeedDataset, EventParticipant, Stamp, UserRecord } from '../../types/types';

export function findPass(ds: DemoSeedDataset, eventId: string, userId: string): EventParticipant | null {
  return ds.event_participants.find((p) => p.event_id === eventId && p.user_id === userId) ?? null;
}

/**
 * The pass and account behind a scanned code: a pass code, a pass id or a User
 * QR. The account comes along for a User QR only: without a pass it is a
 * visitor who has not joined this event yet.
 */
export function findPassByCode(
  ds: DemoSeedDataset,
  eventId: string,
  rawCode: string
): { pass: EventParticipant | null; user: UserRecord | null } {
  const code = rawCode.trim().toUpperCase();
  if (isUserQr(code)) {
    const user =
      ds.users.find((u) => (u.user_qr_code || demoUserQrCode(u.id)) === code && u.email_verified_at !== null) ?? null;
    return { pass: user && findPass(ds, eventId, user.id), user };
  }
  const pass = ds.event_participants.find(
    (p) => p.event_id === eventId && (p.qr_code.toUpperCase() === code || p.id.toUpperCase() === code)
  );
  return { pass: pass ?? null, user: null };
}

export function newPass(ds: DemoSeedDataset, eventId: string, userId: string, nowIso: string): EventParticipant {
  const existingCodes = new Set(ds.event_participants.filter((p) => p.event_id === eventId).map((p) => p.qr_code));
  return {
    id: createUuid(),
    event_id: eventId,
    user_id: userId,
    qr_code: generateCryptographicQrCode(existingCodes),
    actual_spent_idr: 0,
    leaderboard_idr: 0,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

/** The pass's Stamp #1, created when missing. */
export function checkInStampFor(ds: DemoSeedDataset, participant: EventParticipant, nowIso: string): Stamp {
  return (
    ds.stamps.find(
      (s) => s.event_id === participant.event_id && s.participant_id === participant.id && s.stamp_type === 'checkin'
    ) ?? {
      id: createUuid(),
      event_id: participant.event_id,
      participant_id: participant.id,
      tenant_event_id: null,
      stamp_type: 'checkin',
      unlocked_at: nowIso,
    }
  );
}

export function withStamp(stamps: Stamp[], stamp: Stamp): Stamp[] {
  return stamps.some((s) => s.id === stamp.id) ? stamps : [...stamps, stamp];
}

/** Distinct events the user joined (as a visitor or with a booth), plus this one. */
export function joinedEventsCount(ds: DemoSeedDataset, userId: string, eventId: string): number {
  const brandIds = new Set(findUserBrands(ds, userId).map((b) => b.id));
  return new Set([
    ...ds.event_participants.filter((p) => p.user_id === userId).map((p) => p.event_id),
    ...ds.tenant_events.filter((te) => brandIds.has(te.tenant_id)).map((te) => te.event_id),
    eventId,
  ]).size;
}

/** A pass and Stamp #1 for a visitor who joins an open event by buying. */
export function enrollVisitor(
  ds: DemoSeedDataset,
  eventId: string,
  userId: string,
  nowIso: string
): { next: DemoSeedDataset; participant: EventParticipant } {
  const participant = newPass(ds, eventId, userId, nowIso);
  return {
    participant,
    next: {
      ...ds,
      event_participants: [...ds.event_participants, participant],
      stamps: withStamp(ds.stamps, checkInStampFor(ds, participant, nowIso)),
      users: ds.users.map((u) =>
        u.id === userId ? { ...u, events_count: joinedEventsCount(ds, userId, eventId), updated_at: nowIso } : u
      ),
      user_role_assignments: grantRole(ds.user_role_assignments, {
        userId,
        role: BUYER,
        eventId: null,
        createdAt: nowIso,
        createId: createUuid,
      }),
    },
  };
}
