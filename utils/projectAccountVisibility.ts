import type { ProjectTransaction, Transaction, TransactionSplit } from '../types';

/** A split belongs to the year of its parent bank transaction. */
export function projectIdsWithTransactions(
  year: number,
  bankTransactions: Transaction[],
  splits: TransactionSplit[],
  trackerTransactions: ProjectTransaction[],
): string[] {
  const inYear = (date: string) => !year || (Boolean(date) && new Date(date).getFullYear() === year);
  const bankInYear = bankTransactions.filter(tx => inYear(tx.date));
  const parentIds = new Set(bankInYear.map(tx => tx.id));
  const projectIds = new Set<string>();
  const add = (id?: string | null) => { if (id) projectIds.add(id); };
  bankInYear.forEach(tx => add(tx.projectId));
  splits.forEach(split => { if (parentIds.has(split.parentTransactionId)) add(split.projectId); });
  trackerTransactions.forEach(tx => { if (inYear(tx.date)) add(tx.projectId); });
  return Array.from(projectIds);
}
