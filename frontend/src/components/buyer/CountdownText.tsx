import React from 'react';
import { useNow } from '../../lib/useNow';
import { formatCountdownMmSs } from './buyerUtils';

/** "12:34", ticking on its own so that nothing around it re-renders. */
export const CountdownText: React.FC<{ endsAtMs: number }> = ({ endsAtMs }) => (
  <>{formatCountdownMmSs(endsAtMs - useNow())}</>
);
