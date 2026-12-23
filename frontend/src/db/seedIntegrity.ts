import type { DemoSeedDataset } from '../types/types';

function verifyBrandReferences(dataset: DemoSeedDataset, issues: string[]): void {
  const brandById = new Map(dataset.tenants.map((t) => [t.id, t]));
  for (const te of dataset.tenant_events) {
    if (!brandById.has(te.tenant_id)) {
      issues.push(`Booth ${te.id} references missing brand ${te.tenant_id}`);
    }
  }
  for (const item of dataset.tenant_items) {
    if (!brandById.has(item.tenant_id)) {
      issues.push(`Menu item ${item.id} references missing brand ${item.tenant_id}`);
    }
  }
}

function verifyRoleAssignments(dataset: DemoSeedDataset, issues: string[]): void {
  const userTypeCodes = new Set(dataset.user_types.map((t) => t.code));
  const userIds = new Set(dataset.users.map((u) => u.id));
  const seenAssignments = new Set<string>();
  const globalRolesByUser = new Map<string, Set<string>>();

  for (const a of dataset.user_role_assignments) {
    if (!userIds.has(a.user_id)) issues.push(`Role assignment ${a.id} references missing user`);
    if (!userTypeCodes.has(a.user_type_code)) {
      issues.push(`Role assignment ${a.id} references unknown user type ${a.user_type_code}`);
    }
    const key = `${a.user_id}|${a.user_type_code}|${a.event_id ?? ''}`;
    if (seenAssignments.has(key)) issues.push(`Duplicate role assignment ${key}`);
    seenAssignments.add(key);

    if (a.event_id === null) {
      let roles = globalRolesByUser.get(a.user_id);
      if (!roles) {
        roles = new Set<string>();
        globalRolesByUser.set(a.user_id, roles);
      }
      roles.add(a.user_type_code);
    }
  }

  for (const u of dataset.users) {
    const globalRoles = globalRolesByUser.get(u.id);
    if (!globalRoles?.has('buyer')) {
      issues.push(`User ${u.username} has no buyer role`);
    }
    if (u.active_view_mode === 'merchant' && !globalRoles?.has('merchant')) {
      issues.push(`User ${u.username} is in merchant view mode without the merchant role`);
    }
  }

  for (const ticket of dataset.ticket_uids) {
    if (!userTypeCodes.has(ticket.role_type)) {
      issues.push(`Ticket ${ticket.uid_code} has unknown role_type ${ticket.role_type}`);
    }
  }
}

function verifyTransactionsAndRollups(dataset: DemoSeedDataset, issues: string[]): void {
  const participantById = new Map(dataset.event_participants.map((p) => [p.id, p]));
  const boothById = new Map(dataset.tenant_events.map((te) => [te.id, te]));

  const actualByParticipant = new Map<string, number>();
  const lbByParticipant = new Map<string, number>();
  const salesByBooth = new Map<string, number>();
  const boothStampCountByBooth = new Map<string, number>();

  for (const stamp of dataset.stamps) {
    if (stamp.stamp_type === 'booth' && stamp.tenant_event_id !== null) {
      boothStampCountByBooth.set(
        stamp.tenant_event_id,
        (boothStampCountByBooth.get(stamp.tenant_event_id) ?? 0) + 1
      );
    }
  }

  for (const tx of dataset.transactions) {
    if (tx.participant_id === null) {
      if (!tx.claim_expires_at) issues.push(`Walk-up transaction ${tx.id} has no claim window`);
    } else if (!participantById.has(tx.participant_id)) {
      issues.push(`Orphan transaction participant_id: ${tx.participant_id}`);
    }
    if (!boothById.has(tx.tenant_event_id)) {
      issues.push(`Orphan transaction tenant_event_id: ${tx.tenant_event_id}`);
    }

    const itemsTotal = tx.items.reduce((sum, line) => sum + line.subtotal_idr, 0);
    if (tx.items.length === 0 || itemsTotal !== tx.actual_amount_idr) {
      issues.push(`Transaction ${tx.id} line items total ${itemsTotal} !== ${tx.actual_amount_idr}`);
    }

    if (tx.status === 'completed') {
      if (tx.participant_id !== null) {
        actualByParticipant.set(
          tx.participant_id,
          (actualByParticipant.get(tx.participant_id) ?? 0) + tx.actual_amount_idr
        );
        lbByParticipant.set(
          tx.participant_id,
          (lbByParticipant.get(tx.participant_id) ?? 0) + tx.leaderboard_amount_idr
        );
      }
      salesByBooth.set(
        tx.tenant_event_id,
        (salesByBooth.get(tx.tenant_event_id) ?? 0) + tx.actual_amount_idr
      );
    }
  }

  for (const p of dataset.event_participants) {
    const expectedActual = actualByParticipant.get(p.id) ?? 0;
    const expectedLb = lbByParticipant.get(p.id) ?? 0;
    if (p.actual_spent_idr !== expectedActual) {
      issues.push(
        `Participant ${p.id} actual_spent_idr mismatch: ${p.actual_spent_idr} !== ${expectedActual}`
      );
    }
    if (p.leaderboard_idr !== expectedLb) {
      issues.push(
        `Participant ${p.id} leaderboard_idr mismatch: ${p.leaderboard_idr} !== ${expectedLb}`
      );
    }
  }

  for (const te of dataset.tenant_events) {
    const expectedSales = salesByBooth.get(te.id) ?? 0;
    const expectedStamps = boothStampCountByBooth.get(te.id) ?? 0;
    if (te.event_sales_idr !== expectedSales) {
      issues.push(`Booth ${te.id} event_sales_idr mismatch: ${te.event_sales_idr} !== ${expectedSales}`);
    }
    if (te.unique_stamps_count !== expectedStamps) {
      issues.push(
        `Booth ${te.id} unique_stamps_count mismatch: ${te.unique_stamps_count} !== ${expectedStamps}`
      );
    }
  }
}

/** Verifies mathematical consistency across Dual-IDR ledgers, stamps, roles, and rollups. */
export function verifySeedDatasetIntegrity(dataset: DemoSeedDataset): {
  valid: boolean;
  issues: string[];
} {
  const issues: string[] = [];
  verifyBrandReferences(dataset, issues);
  verifyRoleAssignments(dataset, issues);
  verifyTransactionsAndRollups(dataset, issues);
  return { valid: issues.length === 0, issues };
}