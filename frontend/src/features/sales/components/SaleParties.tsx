import React from 'react';

/** Who sells and who pays, above the QRIS code. */
export const SaleParties: React.FC<{ boothName: string; buyerName: string; buyerCode?: string }> = ({
  boothName,
  buyerName,
  buyerCode,
}) => (
  <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-xl border border-line bg-recess px-3 py-2 text-xs">
    <dt className="text-ink-muted">Booth:</dt>
    <dd className="font-semibold text-ink [overflow-wrap:anywhere]">{boothName}</dd>
    <dt className="text-ink-muted">Buyer:</dt>
    <dd className="font-semibold text-ink [overflow-wrap:anywhere]">
      {buyerName}
      {buyerCode && <span className="font-mono font-medium text-ink-muted"> ({buyerCode})</span>}
    </dd>
  </dl>
);
