import { describe, expect, it } from 'vitest';
import type { ProjectTransaction, Transaction, TransactionSplit } from '../../types';
import { projectIdsWithTransactions } from '../../utils/projectAccountVisibility';

describe('project account transaction visibility', () => {
  it('includes bank, tracker and split projects only for the selected transaction year', () => {
    const bank = [
      { id: 'a', date: '2026-03-01', projectId: 'bank', amount: 0 },
      { id: 'b', date: '2025-05-01', projectId: 'old' },
      { id: 'c', date: '2026-08-01' },
    ] as Transaction[];
    const splits = [
      { parentTransactionId: 'c', projectId: 'split' },
      { parentTransactionId: 'b', projectId: 'old-split' },
      { parentTransactionId: 'missing', projectId: 'orphan' },
    ] as TransactionSplit[];
    const tracker = [
      { date: '2026-01-01', projectId: 'tracker', amount: 0 },
      { date: '2025-01-01', projectId: 'old-tracker' },
    ] as ProjectTransaction[];
    expect(projectIdsWithTransactions(2026, bank, splits, tracker).sort()).toEqual(['bank', 'split', 'tracker']);
    expect(projectIdsWithTransactions(2025, bank, splits, tracker).sort()).toEqual(['old', 'old-split', 'old-tracker']);
  });

  it('does not cap tracker records at 500 and deduplicates projects', () => {
    const tracker = Array.from({ length: 501 }, (_, i) => ({ date: '2026-06-01', projectId: i === 500 ? 'last' : 'first' })) as ProjectTransaction[];
    expect(projectIdsWithTransactions(2026, [], [], tracker)).toEqual(['first', 'last']);
  });
});
