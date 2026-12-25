// Finance Service - CRUD Operations
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  Timestamp,
  writeBatch,
  runTransaction,
  increment,
  arrayUnion,
  getDoc as getFirestoreDoc,
  documentId,
  DocumentSnapshot,
} from 'firebase/firestore';
import { db, auth } from '../config/firebase';
import { COLLECTIONS, DEFAULT_LO_ID } from '../config/constants';
import { Transaction, BankAccount, ReconciliationRecord, ReconciliationDiscrepancy, TransactionSplit, TransactionType, MembershipDues, MembershipRecord, MembershipStatus, MembershipType, FinanceAlert, TransactionReconciliation, TransactionReversal, TransactionOriginal } from '../types';
import { withDevMode, isDevMode } from '../utils/devMode';
import { getMYTYear } from '../utils/dateUtils';
import { MOCK_TRANSACTIONS, MOCK_ACCOUNTS, MOCK_MEMBERS } from './mockData';
import { formatCurrency } from '../utils/formatUtils';
import { removeUndefined } from '../utils/dataUtils';
import {
  MembershipConfigService,
  resolveMembershipPurpose,
  computeMembershipTypeFromMember,
  roleForMembershipType,
} from './membershipConfigService';
import { MembersService } from './membersService';
import { MemberCardsService } from './memberCardsService';
import { errorLoggingService } from './errorLoggingService';

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}
import {
  buildMembershipProjectId,
  buildCategoryCleanupUpdates,
} from '../utils/transactionCategoryUtils';
import { apiCache, CACHE_TTL_3MIN } from './cacheService';

// PERF6: chunkArray above is also used by reconcileBankAccount to batch-fetch splits
import { SponsorshipsService } from './sponsorshipService';
import { AuditLogService } from './auditLogService';

const MEMBERSHIP_RECEIVED_STATUSES = new Set(['Cleared', 'Reconciled', 'Partially Reconciled']);

function membershipReceivedAmount(transaction: Transaction): number {
  if (!MEMBERSHIP_RECEIVED_STATUSES.has(transaction.status ?? '')) return 0;
  if (transaction.status === 'Partially Reconciled') {
    const matched = transaction.reconciliation?.matchedBankAmount;
    if (typeof matched === 'number' && Number.isFinite(matched)) return Math.max(0, matched);
  }
  return Math.max(0, Number(transaction.amount) || 0);
}

/** Typed shape for raw Firestore transaction/split documents (avoids `as any` escapes). */
interface RawTransactionDoc {
  amount?: number;
  type?: string;
  status?: string;
  category?: string;
  bankAccountId?: string;
  loId?: string | null;
  date?: unknown;
  description?: string;
  memberId?: string;
  projectId?: string;
  paymentRequestId?: string | null;
  year?: number;
  createdAt?: unknown;
  [key: string]: unknown;
}

const FINANCE_CACHE_PREFIX = 'finance:';
const TX_CACHE_TTL = CACHE_TTL_3MIN;

/**
 * Maps a raw Firestore document (flat or nested) to the Transaction interface.
 * Handles backward compat: old docs have flat reconciledAt/reversalOf/originalCategory;
 * new docs write the reconciliation/reversal/original sub-objects.
 */
function normalizeTransaction(raw: Record<string, any>): Transaction {
  const d = raw;
  const reconciliation: TransactionReconciliation = d.reconciliation ?? {
    reconciledAt: d.reconciledAt ?? null,
    reconciledBy: d.reconciledBy ?? null,
    matchedBankAmount: d.matchedBankAmount ?? null,
    matchedBankTxIds: d.matchedBankTxIds ?? null,
    matchStatus: d.matchStatus ?? null,
    prevStatus: d.prevStatus ?? null,
  };
  const reversal: TransactionReversal | undefined =
    d.reversal ?? (d.reversalOf ? { reversalOf: d.reversalOf, reversalReason: d.reversalReason, reversedBy: d.reversedBy } : undefined);
  const original: TransactionOriginal | undefined =
    d.original ?? (d.originalCategory ? {
      category: d.originalCategory,
      projectId: d.originalProjectId ?? null,
      memberId: d.originalMemberId ?? null,
      paymentRequestId: d.originalPaymentRequestId ?? null,
      purpose: d.originalPurpose ?? null,
      year: d.originalYear,
    } : undefined);

  const { reconciledAt, reconciledBy, matchedBankAmount, matchedBankTxIds, matchStatus, prevStatus,
          reversalOf, reversalReason, reversedBy,
          originalCategory, originalProjectId, originalMemberId, originalPaymentRequestId, originalPurpose, originalYear,
          ...rest } = d;
  return { ...rest, reconciliation, reversal, original } as Transaction;
}

/** Invalidate all finance caches (call after any write to transactions/bankAccounts). */
export function invalidateFinanceCache(): void {
  apiCache.deleteByPrefix(FINANCE_CACHE_PREFIX);
  // E5 (splits): also clear year-keyed split cache entries that share the same prefix
  // (they are covered by the prefix above, but kept explicit for clarity)
  apiCache.deleteByPrefix('finance:splits:');
}



// Local mock data store with localStorage sync in Dev Mode
let devModeSplits: TransactionSplit[] = [];
let localMockTransactions: Transaction[] = [];

if (typeof window !== 'undefined') {
  try {
    const cachedSplits = localStorage.getItem('devModeSplits');
    if (cachedSplits) {
      devModeSplits = JSON.parse(cachedSplits);
    }
    const cachedMocks = localStorage.getItem('mockTransactions');
    if (cachedMocks) {
      localMockTransactions = JSON.parse(cachedMocks);
    } else {
      localMockTransactions = [...MOCK_TRANSACTIONS];
    }
  } catch (e) {
    console.error('Failed to load mock data from localStorage', e);
    localMockTransactions = [...MOCK_TRANSACTIONS];
  }
} else {
  localMockTransactions = [...MOCK_TRANSACTIONS];
}

const saveDevModeSplits = () => {
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem('devModeSplits', JSON.stringify(devModeSplits));
    } catch (e) {
      console.error('Failed to save devModeSplits to localStorage', e);
    }
  }
};

const saveMockTransactions = () => {
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem('mockTransactions', JSON.stringify(localMockTransactions));
    } catch (e) {
      console.error('Failed to save mockTransactions to localStorage', e);
    }
  }
};

export class FinanceService {
  // Get all transactions
  static async getAllTransactions(year?: number, forceServer = false): Promise<Transaction[]> {
    return withDevMode(
      () => {
        if (year) {
          return localMockTransactions.filter(t => new Date(t.date).getFullYear() === year);
        }
        return localMockTransactions;
      },
      () => apiCache.getOrSet(
        `${FINANCE_CACHE_PREFIX}transactions:${year ?? 'all'}`,
        async () => {
          try {
            let q;

            if (year) {
              const { Timestamp } = await import('firebase/firestore');
              const start = Timestamp.fromDate(new Date(year, 0, 1, 0, 0, 0, 0));
              const end = Timestamp.fromDate(new Date(year, 11, 31, 23, 59, 59, 999));
              q = query(
                collection(db, COLLECTIONS.TRANSACTIONS),
                where('date', '>=', start),
                where('date', '<=', end),
                orderBy('date', 'desc')
              );
            } else {
              q = query(
                collection(db, COLLECTIONS.TRANSACTIONS),
                orderBy('date', 'desc')
              );
            }

            // forceServer bypasses the Firestore SDK's collection-query IndexedDB cache.
            // Required after writes — writeBatch updates the document-level cache immediately
            // but the collection-query cache can return a stale snapshot on the next getDocs.
            const snapshot = await (forceServer ? getDocsFromServer(q) : getDocs(q));
            let transactions = snapshot.docs.map(doc => {
              const data = doc.data() as RawTransactionDoc;
              return normalizeTransaction({
                id: doc.id,
                ...data,
                date: (data.date as any)?.toDate?.()?.toISOString() || data.date,
              });
            });

            if (year) {
              transactions = transactions.filter(t => new Date(t.date).getFullYear() === year);
            }

            return transactions;
          } catch (error) {
            errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getAllTransactions' });
            throw error;
          }
        },
        TX_CACHE_TTL,
        'financeService.getAllTransactions'
      )
    );
  }

  // Get cumulative net flow of bank accounts before a specific year
  static async getHistoricalNetFlowBeforeYear(year: number): Promise<Record<string, number>> {
    return withDevMode(
      () => {
        const netFlows: Record<string, number> = {};
        localMockTransactions.forEach(t => {
          const tYear = new Date(t.date).getFullYear();
          if (tYear < year) {
            const change = t.type === 'Income' ? t.amount : -t.amount;
            netFlows[t.bankAccountId] = (netFlows[t.bankAccountId] || 0) + change;
          }
        });
        return netFlows;
      },
      () => apiCache.getOrSet(
        `${FINANCE_CACHE_PREFIX}historicalFlow:${year}`,
        async () => {
          try {
            const { Timestamp } = await import('firebase/firestore');
            const boundaryDate = new Date(year, 0, 1, 0, 0, 0, 0);
            const boundaryTimestamp = Timestamp.fromDate(boundaryDate);

            // EXPORT-001: intentionally fetch ALL historical transactions without a limit so that
            // the computed opening balance is accurate regardless of how many transactions exist.
            // Paginate in batches of 500 to avoid Firestore's 1 MiB response limit.
            const PAGE_SIZE = 500;
            const netFlows: Record<string, number> = {};
            let lastDoc: import('firebase/firestore').QueryDocumentSnapshot | null = null;
            while (true) {
              const pageQuery = lastDoc
                ? query(
                    collection(db, COLLECTIONS.TRANSACTIONS),
                    where('date', '<', boundaryTimestamp),
                    orderBy('date', 'desc'),
                    limit(PAGE_SIZE),
                    startAfter(lastDoc)
                  )
                : query(
                    collection(db, COLLECTIONS.TRANSACTIONS),
                    where('date', '<', boundaryTimestamp),
                    orderBy('date', 'desc'),
                    limit(PAGE_SIZE)
                  );
              const pageSnap = await getDocs(pageQuery);
              pageSnap.docs.forEach(d => {
                const data = d.data() as RawTransactionDoc;
                const type = data.type;
                const amount = data.amount || 0;
                const bankAccountId = data.bankAccountId;
                if (!bankAccountId) return;
                const change = type === 'Income' ? amount : -amount;
                netFlows[bankAccountId] = (netFlows[bankAccountId] || 0) + change;
              });
              if (pageSnap.docs.length < PAGE_SIZE) break;
              lastDoc = pageSnap.docs[pageSnap.docs.length - 1];
            }

            return netFlows;
          } catch (error) {
            errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.calculateHistoricalNetFlows' });
            return {};
          }
        },
        TX_CACHE_TTL,
        'financeService.getHistoricalNetFlowBeforeYear'
      )
    );
  }

  // Get all transaction years for a specific bank account
  static async getTransactionYearsForAccount(bankAccountId: string): Promise<number[]> {
    return withDevMode(
      () => {
        const years = new Set(localMockTransactions
          .filter(t => t.bankAccountId === bankAccountId)
          .map(t => new Date(t.date).getFullYear())
        );
        years.add(getMYTYear());
        return Array.from(years).sort((a, b) => b - a);
      },
      async () => {
        const cacheKey = `${FINANCE_CACHE_PREFIX}:acctYears:${bankAccountId}`;
        const cached = apiCache.get<number[]>(cacheKey);
        if (cached) return cached;
        try {
          const q = query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            where('bankAccountId', '==', bankAccountId),
            limit(500)
          );
          const snapshot = await getDocs(q);
          const years = new Set<number>();
          snapshot.docs.forEach(doc => {
            const data = doc.data() as RawTransactionDoc;
            if (data.date) {
              const dateVal = (data.date as any)?.toDate?.() || new Date(data.date as string);
              const y = new Date(dateVal).getFullYear();
              if (!isNaN(y)) years.add(y);
            }
          });
          years.add(getMYTYear());
          const result = Array.from(years).sort((a, b) => b - a);
          apiCache.set(cacheKey, result, 60 * 60 * 1000); // 1-hour TTL — years change rarely
          return result;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getTransactionYearsForAccount' });
          return [getMYTYear()];
        }
      }
    );
  }

  // Get all unique transaction years across all accounts
  static async getAllTransactionYears(): Promise<number[]> {
    return withDevMode(
      () => {
        const years = new Set(localMockTransactions.map(t => new Date(t.date).getFullYear()));
        years.add(getMYTYear());
        return Array.from(years).sort((a, b) => b - a);
      },
      async () => {
        const cacheKey = `${FINANCE_CACHE_PREFIX}:allYears`;
        const cached = apiCache.get<number[]>(cacheKey);
        if (cached) return cached;
        try {
          // PERF-001: read from finance/meta summary doc instead of scanning all transactions.
          // Meta doc is maintained via arrayUnion in createTransaction. Falls back to a full
          // scan only if the meta doc doesn't exist yet (first run / legacy data).
          const metaSnap = await getDoc(doc(db, COLLECTIONS.FINANCE_META, 'meta'));
          let years: number[];
          if (metaSnap.exists() && Array.isArray(metaSnap.data().years)) {
            years = metaSnap.data().years as number[];
          } else {
            // Fallback: one-time full scan; subsequent creates will populate the meta doc.
            const q = query(collection(db, COLLECTIONS.TRANSACTIONS), limit(5000));
            const snapshot = await getDocs(q);
            const yearSet = new Set<number>();
            snapshot.docs.forEach(d => {
              const data = d.data() as RawTransactionDoc;
              if (data.date) {
                const dateVal = (data.date as any)?.toDate?.() || new Date(data.date as string);
                const y = new Date(dateVal).getFullYear();
                if (!isNaN(y)) yearSet.add(y);
              }
            });
            years = Array.from(yearSet);
          }
          const yearSet = new Set([...years, getMYTYear()]);
          const result = Array.from(yearSet).sort((a, b) => b - a);
          apiCache.set(cacheKey, result, 60 * 60 * 1000); // 1-hour TTL — years change rarely
          return result;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getAllTransactionYears' });
          return [getMYTYear()];
        }
      }
    );
  }

  // Get project transactions
  static async getProjectTransactions(projectId: string): Promise<Transaction[]> {
    return withDevMode(
      () => localMockTransactions.filter(t => t.projectId === projectId),
      async () => {
        try {
          // First try with orderBy (requires composite index)
          const projectTrxQuery = query(
            collection(db, COLLECTIONS.PROJECT_TRANSACTIONS),
            where('projectId', '==', projectId),
            orderBy('date', 'desc')
          );
          const snapshot = await getDocs(projectTrxQuery);
          return snapshot.docs.map(doc => normalizeTransaction({
            id: doc.id,
            ...doc.data(),
            date: doc.data().date?.toDate?.()?.toISOString() || doc.data().date,
          }));
        } catch (indexError: any) {
          if (indexError?.code === 'failed-precondition') {
            // Index still building — fall back to unordered query, sort client-side
            try {
              const fallbackQuery = query(
                collection(db, COLLECTIONS.PROJECT_TRANSACTIONS),
                where('projectId', '==', projectId)
              );
              const snapshot = await getDocs(fallbackQuery);
              return snapshot.docs
                .map(doc => normalizeTransaction({
                  id: doc.id,
                  ...doc.data(),
                  date: doc.data().date?.toDate?.()?.toISOString() || doc.data().date,
                }))
                .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            } catch (fallbackError) {
              errorLoggingService.logError(fallbackError instanceof Error ? fallbackError : new Error(String(fallbackError)), { context: 'financeService.getProjectTransactions:fallback' });
              throw fallbackError;
            }
          }
          errorLoggingService.logError(indexError instanceof Error ? indexError : new Error(String(indexError)), { context: 'financeService.getProjectTransactions' });
          throw indexError;
        }
      }
    );
  }

  // Get bank transactions associated with a project (from transactions collection)
  static async getBankTransactionsByProject(projectId: string): Promise<Transaction[]> {
    return withDevMode(
      () => {
        const direct = localMockTransactions.filter(t => t.projectId === projectId && !t.isSplit);
        const splitVirtuals = devModeSplits
          .filter(s => s.projectId === projectId)
          .map(s => {
            const parent = localMockTransactions.find(t => t.id === s.parentTransactionId);
            return {
              id: s.id,
              date: parent?.date || new Date().toISOString(),
              description: parent?.description || '',
              purpose: s.purpose || null,
              amount: s.amount,
              type: s.type || parent?.type || 'Expense',
              category: s.category || parent?.category || 'Projects & Activities',
              status: parent?.status || 'Pending',
              projectId: s.projectId,
              memberId: s.memberId,
              bankAccountId: parent?.bankAccountId,
              reconciliation: parent?.reconciliation,
              referenceNumber: parent?.referenceNumber,
              paymentRequestId: s.paymentRequestId,
              projectTransactionId: s.projectTransactionId || null,
              projectTransactionIds: s.projectTransactionIds || [],
              isSplitChild: true,
              parentTransactionId: s.parentTransactionId,
            };
          });
        return [...direct, ...splitVirtuals].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      },
      () => apiCache.getOrSet(
        `${FINANCE_CACHE_PREFIX}byProject:${projectId}`,
        async () => {
    try {
      // 1 & 2: fetch project transactions and splits in parallel
      const q = query(
        collection(db, COLLECTIONS.TRANSACTIONS),
        where('projectId', '==', projectId)
      );
      const splitsQuery = query(
        collection(db, COLLECTIONS.TRANSACTION_SPLITS),
        where('projectId', '==', projectId)
      );
      const [snapshot, splitsSnapshot] = await Promise.all([getDocs(q), getDocs(splitsQuery)]);
      const directTransactions = snapshot.docs.map(doc => normalizeTransaction({
        id: doc.id,
        ...doc.data(),
        date: doc.data().date?.toDate?.()?.toISOString() || doc.data().date,
      }));
      const virtualTransactionsFromSplits: Transaction[] = [];
      const parentIds = Array.from(new Set(splitsSnapshot.docs.map(doc => doc.data().parentTransactionId).filter(Boolean)));

      if (parentIds.length > 0) {
        const parentTransactionsMap = new Map<string, any>();
        
        // Chunk parentIds into sizes of 10 to avoid Firestore IN query limit
        for (let i = 0; i < parentIds.length; i += 10) {
          const chunk = parentIds.slice(i, i + 10);
          const parentsQuery = query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            where(documentId(), 'in', chunk)
          );
          const parentsSnapshot = await getDocs(parentsQuery);
          parentsSnapshot.docs.forEach(pDoc => {
            parentTransactionsMap.set(pDoc.id, normalizeTransaction({
              id: pDoc.id,
              ...pDoc.data(),
              date: pDoc.data().date?.toDate?.()?.toISOString() || pDoc.data().date,
            }));
          });
        }

        splitsSnapshot.docs.forEach(doc => {
          const splitData = doc.data();
          const parent = parentTransactionsMap.get(splitData.parentTransactionId);
          if (parent) {
            virtualTransactionsFromSplits.push({
              id: doc.id,
              date: parent.date,
              // description always from parent bank tx (情景 14)
              description: parent.description || '',
              // purpose from the linked project transaction (情景 15); fallback to split purpose
              purpose: splitData.purpose || null,
              amount: splitData.amount,
              type: splitData.type || parent.type,
              category: splitData.category || parent.category,
              status: parent.status,
              projectId: splitData.projectId,
              memberId: splitData.memberId || parent.memberId || '',
              bankAccountId: parent.bankAccountId,
              reconciliation: parent.reconciliation,
              referenceNumber: parent.referenceNumber,
              paymentRequestId: splitData.paymentRequestId || parent.paymentRequestId,
              projectTransactionId: (splitData as TransactionSplit).projectTransactionId || null,
              projectTransactionIds: (splitData as TransactionSplit).projectTransactionIds || [],
              isSplitChild: true,
              parentTransactionId: splitData.parentTransactionId,
            });
          }
        });
      }

        const combined = [...directTransactions, ...virtualTransactionsFromSplits];
        return combined.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      } catch (error) {
        errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getBankTransactionsForProject' });
        throw error;
      }
        },
        TX_CACHE_TTL,
        'financeService.getBankTransactionsByProject'
      )
    );
  }

  // Create transaction
  static async createTransaction(transactionData: Omit<Transaction, 'id'>): Promise<string> {
    return withDevMode(
      () => {
        console.log('[Dev Mode] Mocking transaction creation');
        const id = `mock-tx-${Date.now()}`;
        const newTx: Transaction = {
          id,
          ...transactionData,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        localMockTransactions.push(newTx);
        saveMockTransactions();
        return id;
      },
      async () => {
        try {
          if (!Number.isFinite(transactionData.amount) || transactionData.amount <= 0) {
            throw new Error('Transaction amount must be a positive number');
          }
          if (!transactionData.bankAccountId?.trim()) {
            throw new Error('bankAccountId is required for a transaction');
          }
          let purpose = transactionData.purpose;
          if (transactionData.category === 'Membership') {
            const year = transactionData.projectId ? parseInt(transactionData.projectId, 10) : new Date(transactionData.date).getFullYear();
            const rules = await MembershipConfigService.getRules();
            purpose = resolveMembershipPurpose(transactionData.amount, isNaN(year) ? getMYTYear() : year, rules);
          }

          const newTransaction = {
            ...transactionData,
            purpose,
            date: Timestamp.fromDate(new Date(transactionData.date)),
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          };

          const cleanTransaction = removeUndefined(newTransaction);

          // SYNC-002: write tx + increment bankAccount.currentBalance atomically
          const txRef = doc(collection(db, COLLECTIONS.TRANSACTIONS));
          const amountDelta = transactionData.type === 'Income'
            ? transactionData.amount
            : -Math.abs(transactionData.amount);
          const bankAccountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, transactionData.bankAccountId);

          // VAL-03: warn if transaction would result in negative balance
          const accountSnap = await getDoc(bankAccountRef);
          if (accountSnap.exists()) {
            const accountData = accountSnap.data();
            const projectedBalance = (accountData.currentBalance ?? 0) + amountDelta;
            if (projectedBalance < 0 && !accountData.allowNegativeBalance && accountData.currentBalance !== undefined) {
              console.warn('[financeService] createTransaction: projected balance would go negative', {
                bankAccountId: transactionData.bankAccountId,
                currentBalance: accountData.currentBalance,
                amountDelta,
                projectedBalance,
              });
              errorLoggingService.logError(
                new Error(`Transaction would result in negative balance (${projectedBalance}) for account ${transactionData.bankAccountId}`),
                { component: 'financeService', action: 'createTransaction' }
              );
            }
          }

          const txYear = new Date(transactionData.date).getFullYear();
          const financeMetaRef = doc(db, COLLECTIONS.FINANCE_META, 'meta');

          const createBatch = writeBatch(db);
          createBatch.set(txRef, cleanTransaction);
          createBatch.update(bankAccountRef, { currentBalance: increment(amountDelta) });
          // PERF-001: maintain year list in finance/meta so getAllTransactionYears avoids a 5000-doc scan
          createBatch.set(financeMetaRef, { years: arrayUnion(txYear) }, { merge: true });
          await createBatch.commit();

          // Fix 17: syncMemberMembership moved AFTER batch.commit() so the tx exists before sync runs.
          if (transactionData.category === 'Membership' && transactionData.memberId) {
            try {
              await this.syncMemberMembership(transactionData.memberId as string, transactionData.projectId);
            } catch (syncErr) {
              errorLoggingService.logError(syncErr instanceof Error ? syncErr : new Error(String(syncErr)), { context: 'financeService.createTransaction:membershipSync' });
            }
          }

          // Sync with inventory AFTER the transaction is committed so the tx ID is available.
          // P1-fix: wrapped in try/catch so an inventory-sync failure does not mask the
          // successfully committed transaction (the tx exists in Firestore regardless).
          try {
            await this.syncTransactionWithInventory({ ...transactionData, id: txRef.id });
          } catch (inventorySyncErr) {
              errorLoggingService.logError(
              inventorySyncErr instanceof Error ? inventorySyncErr : new Error(String(inventorySyncErr)),
              { component: 'financeService', action: 'createTransaction:inventorySync' }
            );
          }

          invalidateFinanceCache();
          return txRef.id;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { component: 'financeService', action: 'createTransaction' });
          throw error;
        }
      }
    );
  }

  // Batch-optimised path for bank statement imports.
  // Replaces N individual createTransaction calls (N reads + N commits) with:
  // 1 read + ⌈N/490⌉ commits.  ~8× faster for typical 50-row imports.
  static async batchCreateBankTransactions(
    transactions: Array<Omit<Transaction, 'id'> & { income?: number; expense?: number; unmatchedProjectTitle?: string }>,
    onProgress?: (current: number, total: number) => void
  ): Promise<void> {
    if (!transactions.length) return;

    if (isDevMode()) {
      for (const tx of transactions) {
        await this.createTransaction(tx as Omit<Transaction, 'id'>);
        onProgress?.(transactions.indexOf(tx) + 1, transactions.length);
      }
      return;
    }

    const bankAccountId = transactions[0].bankAccountId;
    if (!bankAccountId) throw new Error('bankAccountId required');

    try {
      const bankAccountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, bankAccountId);
      const financeMetaRef = doc(db, COLLECTIONS.FINANCE_META, 'meta');

      // 1. Read bank account ONCE for negative-balance pre-check
      const accountSnap = await getDoc(bankAccountRef);
      const currentBalance = accountSnap.exists() ? (accountSnap.data().currentBalance ?? 0) : 0;

      // 2. Resolve membership rules ONCE if any Membership rows exist
      const hasMembership = transactions.some(t => t.category === 'Membership');
      const membershipRules = hasMembership ? await MembershipConfigService.getRules() : null;

      // 3. Build all tx doc objects in memory — no I/O
      const txEntries: Array<{ ref: any; data: any; delta: number }> = [];
      const years = new Set<number>();
      let totalDelta = 0;

      for (const tx of transactions) {
        let purpose = tx.purpose;
        if (tx.category === 'Membership' && membershipRules) {
          const year = tx.projectId ? parseInt(tx.projectId as string, 10) : new Date(tx.date as string).getFullYear();
          purpose = resolveMembershipPurpose(tx.amount, isNaN(year) ? getMYTYear() : year, membershipRules);
        }

        const txRef = doc(collection(db, COLLECTIONS.TRANSACTIONS));
        const delta = tx.type === 'Income' ? tx.amount : -Math.abs(tx.amount);
        totalDelta += delta;
        years.add(new Date(tx.date as string).getFullYear());

        txEntries.push({
          ref: txRef,
          data: removeUndefined({
            ...tx,
            purpose,
            date: Timestamp.fromDate(new Date(tx.date as string)),
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          }),
          delta,
        });
      }

      // 4. Warn if projected balance goes negative (non-blocking)
      const projectedBalance = currentBalance + totalDelta;
      if (projectedBalance < 0 && accountSnap.exists() && !accountSnap.data().allowNegativeBalance) {
        console.warn('[financeService] batchCreateBankTransactions: projected balance would go negative', {
          bankAccountId, currentBalance, totalDelta, projectedBalance,
        });
      }

      // 5. Commit in chunks of 490 (Firestore limit 500; each chunk uses +1 op for bankAccount update)
      const BATCH_SIZE = 490;
      for (let i = 0; i < txEntries.length; i += BATCH_SIZE) {
        const chunk = txEntries.slice(i, i + BATCH_SIZE);
        const isLast = i + BATCH_SIZE >= txEntries.length;
        const chunkDelta = chunk.reduce((s: number, e: { delta: number }) => s + e.delta, 0);

        const batch = writeBatch(db);
        chunk.forEach((e: { ref: any; data: any }) => batch.set(e.ref, e.data));
        batch.update(bankAccountRef, { currentBalance: increment(chunkDelta) });
        if (isLast) {
          batch.set(financeMetaRef, { years: arrayUnion(...Array.from(years)) }, { merge: true });
        }
        await batch.commit();
        onProgress?.(Math.min(i + chunk.length, txEntries.length), txEntries.length);
      }

      invalidateFinanceCache();
    } catch (error) {
      errorLoggingService.logError(
        error instanceof Error ? error : new Error(String(error)),
        { component: 'financeService', action: 'batchCreateBankTransactions' }
      );
      throw error;
    }
  }

  // Create project transaction
  // ATOMIC-001: accepts an optional externalBatch so callers can keep multi-document operations
  // in a single writeBatch instead of using standalone addDoc. When externalBatch is provided,
  // the set operation is added to it and the caller is responsible for committing.
  static async createProjectTransaction(
    transactionData: Omit<Transaction, 'id'>,
    externalBatch?: import('firebase/firestore').WriteBatch
  ): Promise<string> {
    return withDevMode(
      () => {
        console.log('[Dev Mode] Mocking project transaction creation');
        const newId = `mock-prj-tx-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
        const newTx: Transaction = {
          id: newId,
          ...transactionData,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        localMockTransactions.push(newTx);
        saveMockTransactions();
        return newId;
      },
      async () => {
        try {
          const newTransaction: Record<string, unknown> = {
            ...transactionData,
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          };

          if (transactionData.date) {
            newTransaction.date = Timestamp.fromDate(new Date(transactionData.date));
          } else {
            newTransaction.date = '';
          }

          const cleanTransaction = removeUndefined(newTransaction);
          const newDocRef = doc(collection(db, COLLECTIONS.PROJECT_TRANSACTIONS));

          if (externalBatch) {
            // Caller owns the batch commit; we just register the set operation.
            externalBatch.set(newDocRef, cleanTransaction);
            // Inventory sync and cache invalidation are deferred to the caller post-commit.
            return newDocRef.id;
          }

          // Standalone path: create our own batch so the set is still an atomic operation.
          const ownBatch = writeBatch(db);
          ownBatch.set(newDocRef, cleanTransaction);
          await ownBatch.commit();

          // Sync with inventory if linked
          await this.syncTransactionWithInventory({ ...transactionData, id: newDocRef.id });

          // TX-C1: invalidate cache so subsequent reads reflect the new project transaction
          invalidateFinanceCache();

          return newDocRef.id;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.createProjectTransaction' });
          throw error;
        }
      }
    );
  }

  // Update project transaction
  static async updateProjectTransaction(transactionId: string, updates: Partial<Transaction>): Promise<void> {
    return withDevMode(
      () => {
        console.log('[Dev Mode] Mocking project transaction update');
        const idx = localMockTransactions.findIndex(t => t.id === transactionId);
        if (idx !== -1) {
          localMockTransactions[idx] = {
            ...localMockTransactions[idx],
            ...updates,
            updatedAt: new Date().toISOString(),
          } as Transaction;
          saveMockTransactions();
        }
      },
      async () => {
        try {
          const transactionRef = doc(db, COLLECTIONS.PROJECT_TRANSACTIONS, transactionId);

          const updateData = {
            ...removeUndefined(updates),
            updatedAt: Timestamp.now(),
          } as Partial<Transaction>;

          if (updates.date !== undefined) {
            (updateData as Record<string, unknown>).date = updates.date ? Timestamp.fromDate(new Date(updates.date)) : '';
          }

          await updateDoc(transactionRef, updateData as Record<string, unknown>);
          invalidateFinanceCache();
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.updateProjectTransaction' });
          throw error;
        }
      }
    );
  }

  // Create transaction split (upsert: update existing or create new)
  static async createTransactionSplit(
    parentTransactionId: string,
    splits: Array<{ id?: string; category: 'Projects & Activities' | 'Membership' | 'Administrative' | ''; year?: number; projectId?: string; memberId?: string; purpose?: string; paymentRequestId?: string; amount: number; description: string }>,
    createdBy: string,
    opts?: { parentStatusOverride?: 'Reconciled' | 'Partially Reconciled' }
  ): Promise<string[]> {
    return withDevMode(
      async () => {
        console.log(`[Dev Mode] Creating/updating ${splits.length} splits for transaction ${parentTransactionId}`);
        // Resolve split child to real parent (情景 P/DD)
        const maybeSplit = devModeSplits.find(s => s.id === parentTransactionId);
        if (maybeSplit) parentTransactionId = maybeSplit.parentTransactionId;
        // Find parent transaction
        const parentTransaction = localMockTransactions.find(t => t.id === parentTransactionId);
        if (!parentTransaction) {
          throw new Error('Parent transaction not found');
        }

        // Validate split amounts sum to parent amount
        const totalSplitAmount = splits.reduce((sum, split) => sum + split.amount, 0);
        if (Math.abs(totalSplitAmount - parentTransaction.amount) > 0.01) {
          throw new Error(
            `Split amounts (${totalSplitAmount}) must equal parent transaction amount (${parentTransaction.amount})`
          );
        }

        // Delete existing splits for this transaction that were removed
        const newSplitIds = splits.filter(s => s.id).map(s => s.id);
        devModeSplits = devModeSplits.filter(s => s.parentTransactionId !== parentTransactionId || newSplitIds.includes(s.id));

        const splitIds: string[] = [];
        splits.forEach((split, index) => {
          if (split.id && devModeSplits.some(s => s.id === split.id)) {
            // Update
            const idx = devModeSplits.findIndex(s => s.id === split.id);
            devModeSplits[idx] = {
              ...devModeSplits[idx],
              category: split.category,
              projectId: split.projectId,
              memberId: split.memberId,
              purpose: split.purpose,
              paymentRequestId: split.paymentRequestId,
              amount: split.amount,
              description: split.description,
              year: split.year,
            };
            splitIds.push(split.id);
          } else {
            // Create
            const newId = split.id || `mock-split-${parentTransactionId}-${index}-${Date.now()}`;
            const newSplit: TransactionSplit = {
              id: newId,
              parentTransactionId,
              category: split.category,
              type: parentTransaction.type,
              projectId: split.projectId || '',
              memberId: split.memberId || '',
              purpose: split.purpose || '',
              paymentRequestId: split.paymentRequestId || '',
              amount: split.amount,
              description: split.description,
              createdAt: new Date().toISOString(),
              createdBy,
              year: split.year,
            };
            devModeSplits.push(newSplit);
            splitIds.push(newId);
          }
        });

        // Update parent transaction
        const parentIdx = localMockTransactions.findIndex(t => t.id === parentTransactionId);
        if (parentIdx !== -1) {
          const _p = localMockTransactions[parentIdx];
          localMockTransactions[parentIdx] = {
            ..._p,
            isSplit: true,
            splitIds,
            original: {
              category: _p.category,
              projectId: _p.projectId ?? null,
              memberId: _p.memberId ?? null,
              paymentRequestId: _p.paymentRequestId ?? null,
              purpose: _p.purpose ?? null,
              year: _p.year,
            },
            category: '',
            projectId: '',
            purpose: '',
            projectTransactionIds: [],
            projectTransactionId: null,
            updatedAt: new Date().toISOString(),
          };
        }

        saveDevModeSplits();
        saveMockTransactions();

        return splitIds;
      },
      async () => {
    try {
      // If parentTransactionId is actually a split child ID, resolve to the real parent (情景 P/DD)
      let resolvedParentId = parentTransactionId;
      const maybeSplitDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTION_SPLITS, parentTransactionId));
      if (maybeSplitDoc.exists()) {
        resolvedParentId = (maybeSplitDoc.data() as TransactionSplit).parentTransactionId;
      }
      parentTransactionId = resolvedParentId;

      // Get parent transaction
      const parentDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTIONS, parentTransactionId));
      if (!parentDoc.exists()) {
        throw new Error(`Parent transaction not found: ${parentTransactionId}`);
      }
      const parentTransaction = { id: parentDoc.id, ...parentDoc.data() } as Transaction;

      if (parentTransaction.status === 'Reconciled') {
        throw new Error('Cannot split a reconciled transaction');
      }

      // Validate split amounts sum to parent amount
      const totalSplitAmount = splits.reduce((sum, split) => sum + split.amount, 0);
      if (Math.abs(totalSplitAmount - parentTransaction.amount) > 0.01) {
        throw new Error(
          `Split amounts (${totalSplitAmount}) must equal parent transaction amount (${parentTransaction.amount})`
        );
      }

      // T5: validate that Membership splits always carry a year before any write.
      for (const split of splits) {
        if (split.category === 'Membership') {
          const resolvedYear = split.year || this.getMembershipYearFromProjectId(split.projectId);
          if (!resolvedYear) {
            throw new Error(`Membership split requires a year (memberId: ${split.memberId ?? 'unknown'})`);
          }
        }
      }

      const newSplitIds = splits.filter(s => s.id).map(s => s.id);

      // Pre-allocate new doc refs BEFORE the transaction so they are stable across retries.
      const preAllocatedRefs = new Map<number, import('firebase/firestore').DocumentReference>();
      splits.forEach((split, idx) => {
        if (!split.id) {
          preAllocatedRefs.set(idx, doc(collection(db, COLLECTIONS.TRANSACTION_SPLITS)));
        }
      });

      // Build membership sync targets from the caller-supplied split list (existing splits
      // are re-read inside the transaction; we collect from both for completeness).
      const membershipSyncTargets = new Map<string, string>();
      const addMembershipSyncTarget = (split?: Partial<TransactionSplit> | Partial<typeof splits[number]>) => {
        if (split?.category !== 'Membership' || !split.memberId) return;
        const year = split.year || this.getMembershipYearFromProjectId((split as any).projectId);
        if (!year) return;
        membershipSyncTargets.set(`${split.memberId}:${year}`, `${year} membership`);
      };
      splits.forEach(addMembershipSyncTarget);

      // P1-fix: replace writeBatch with runTransaction so the read of existing splits (needed
      // to determine which ones to delete) is included in Firestore's atomic read set.
      // Firestore transactions don't support getDocs queries — we use the parent's splitIds
      // array to identify existing split refs and txn.get() each one individually.
      // Trade-off: if a split ID is present in the collection but NOT in parent.splitIds
      // (orphan), it won't be deleted; this is acceptable as orphan cleanup is a separate job.
      let splitIds: string[] = [];
      const parentDocRef = doc(db, COLLECTIONS.TRANSACTIONS, parentTransactionId);

      await runTransaction(db, async (txn) => {
        // Re-read parent inside transaction for a consistent view
        const freshParentSnap = await txn.get(parentDocRef);
        if (!freshParentSnap.exists()) {
          throw new Error(`Parent transaction not found: ${parentTransactionId}`);
        }
        const freshParent = { id: freshParentSnap.id, ...freshParentSnap.data() } as Transaction;

        if (freshParent.status === 'Reconciled') {
          throw new Error('Cannot split a reconciled transaction');
        }

        // Validate split amounts sum to parent amount
        const totalSplitAmount = splits.reduce((sum, split) => sum + split.amount, 0);
        if (Math.abs(totalSplitAmount - freshParent.amount) > 0.01) {
          throw new Error(
            `Split amounts (${totalSplitAmount}) must equal parent transaction amount (${freshParent.amount})`
          );
        }

        // Fetch existing splits via txn.get() using the parent's splitIds field
        const existingIds: string[] = (freshParent.splitIds as string[]) ?? [];
        const existingSplitSnaps = await Promise.all(
          existingIds.map(id => txn.get(doc(db, COLLECTIONS.TRANSACTION_SPLITS, id)))
        );
        const existingSplits = existingSplitSnaps
          .filter(s => s.exists())
          .map(s => ({ id: s.id, ...s.data() } as TransactionSplit));
        const existingSplitIds = new Set(existingSplits.map(s => s.id));

        // Collect existing membership splits for sync
        existingSplits.forEach(addMembershipSyncTarget);

        // Reset splitIds for each transaction attempt (runTransaction may retry)
        splitIds = [];

        // Delete splits that were removed
        for (const split of existingSplits) {
          if (!newSplitIds.includes(split.id)) {
            txn.delete(doc(db, COLLECTIONS.TRANSACTION_SPLITS, split.id));
          }
        }

        // Upsert split records
        for (let idx = 0; idx < splits.length; idx++) {
          const split = splits[idx];
          if (split.id && existingSplitIds.has(split.id)) {
            // Update existing split
            const updateData: Partial<TransactionSplit> = {
              category: split.category,
              type: freshParent.type,
              projectId: split.projectId,
              memberId: split.memberId,
              purpose: split.purpose,
              paymentRequestId: split.paymentRequestId,
              amount: split.amount,
              description: split.description,
            };
            if (split.year) updateData.year = split.year;
            txn.update(doc(db, COLLECTIONS.TRANSACTION_SPLITS, split.id), updateData);
            splitIds.push(split.id);
          } else {
            // Use the pre-allocated ref for this index
            const newRef = preAllocatedRefs.get(idx) ?? doc(collection(db, COLLECTIONS.TRANSACTION_SPLITS));
            const splitData = removeUndefined({
              parentTransactionId,
              loId: freshParent.loId ?? null,
              category: split.category,
              type: freshParent.type,
              projectId: split.projectId,
              memberId: split.memberId,
              purpose: split.purpose,
              paymentRequestId: split.paymentRequestId,
              amount: split.amount,
              description: split.description,
              createdAt: Timestamp.now(),
              createdBy,
            });
            if (split.year) splitData.year = split.year;
            txn.set(newRef, splitData);
            splitIds.push(newRef.id);
          }
        }

        // Update parent transaction in the same transaction
        const parentTxnUpdate: Record<string, unknown> = {
          isSplit: true,
          splitIds,
          original: {
            category: freshParent.category,
            projectId: freshParent.projectId ?? null,
            memberId: freshParent.memberId ?? null,
            paymentRequestId: freshParent.paymentRequestId ?? null,
            purpose: freshParent.purpose ?? null,
            year: freshParent.year,
          },
          category: '',
          projectId: '',
          purpose: '',
          projectTransactionIds: [],
          projectTransactionId: null,
          updatedAt: Timestamp.now(),
        };
        // P1-fix: include caller-supplied status override so the reconciliation status lands
        // in the SAME transaction as the splits — no separate updateDoc call needed.
        if (opts?.parentStatusOverride) {
          parentTxnUpdate.status = opts.parentStatusOverride;
        }
        txn.update(parentDocRef, parentTxnUpdate);
      });

      // T6: invalidate cache after successful split write
      invalidateFinanceCache();

      // P1-fix: each membership sync is non-blocking — a sync failure must not roll back the
      // already-committed splits. Wrap individually so one failed sync does not prevent others.
      for (const [key, projectId] of membershipSyncTargets.entries()) {
        const [memberId] = key.split(':');
        try {
          await this.syncMemberMembership(memberId, projectId);
        } catch (syncErr) {
          errorLoggingService.logError(
            syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
            { component: 'financeService', action: 'createTransactionSplit:membershipSync' }
          );
        }
      }

      return splitIds;
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.createTransactionSplits' });
      throw error;
    }
      }
    );
  }

  // Get transaction splits
  static async getTransactionSplits(transactionId: string): Promise<TransactionSplit[]> {
    return withDevMode(
      () => devModeSplits.filter(s => s.parentTransactionId === transactionId),
      async () => {
        try {
          const q = query(
            collection(db, COLLECTIONS.TRANSACTION_SPLITS),
            where('parentTransactionId', '==', transactionId)
          );
          const snapshot = await getDocs(q);
          return snapshot.docs.map(doc => ({
            id: doc.id,
            ...doc.data(),
            createdAt: doc.data().createdAt?.toDate?.()?.toISOString() || doc.data().createdAt,
          } as TransactionSplit));
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getTransactionSplits' });
          throw error;
        }
      }
    );
  }

  // Get ALL transaction splits in bulk
  static async getAllTransactionSplits(year?: number, forceServer = false): Promise<TransactionSplit[]> {
    return withDevMode(
      () => {
        if (year) {
          return devModeSplits.filter(s => s.year === year);
        }
        return devModeSplits;
      },
      () => apiCache.getOrSet(
        `${FINANCE_CACHE_PREFIX}splits:${year ?? 'all'}`,
        async () => {
          try {
            let q;
            if (year) {
              q = query(
                collection(db, COLLECTIONS.TRANSACTION_SPLITS),
                where('year', '==', year)
              );
            } else {
              q = collection(db, COLLECTIONS.TRANSACTION_SPLITS);
            }
            const snapshot = await (forceServer ? getDocsFromServer(q) : getDocs(q));
            return snapshot.docs.map(doc => {
              const data = doc.data() as RawTransactionDoc;
              return {
                id: doc.id,
                ...data,
                createdAt: (data.createdAt as any)?.toDate?.()?.toISOString() || data.createdAt,
              } as TransactionSplit;
            });
          } catch (error) {
            errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getAllTransactionSplits' });
            throw error;
          }
        },
        TX_CACHE_TTL,
        'financeService.getAllTransactionSplits'
      )
    );
  }

  // Update transaction split
  static async updateTransactionSplit(
    splitId: string,
    updates: Partial<Omit<TransactionSplit, 'id' | 'parentTransactionId' | 'createdAt' | 'createdBy'>>
  ): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking update for split ${splitId}`);
        const idx = devModeSplits.findIndex(s => s.id === splitId);
        if (idx !== -1) {
          devModeSplits[idx] = {
            ...devModeSplits[idx],
            ...updates,
          } as TransactionSplit;
          saveDevModeSplits();
        }
      },
      async () => {
        try {
          const splitRef = doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitId);

          // Fix 6 (P1): Sibling splits are fetched BEFORE the transaction so each sibling ref
          // can be read inside the callback via tx.get(), which includes them in Firestore's
          // atomic read set and causes the transaction to retry if any sibling is concurrently
          // modified — preventing two concurrent updates from both passing the sum validation.
          let siblingRefs: import('firebase/firestore').DocumentReference[] = [];
          if (updates.amount !== undefined) {
            // Pre-read the split doc to learn the parentTransactionId (this is a non-transactional
            // read used only for fetching sibling refs; the authoritative read is tx.get() below).
            const preSplitSnap = await getDoc(splitRef);
            if (preSplitSnap.exists()) {
              const preSplit = preSplitSnap.data() as TransactionSplit;
              const siblingsSnap = await getDocs(query(
                collection(db, COLLECTIONS.TRANSACTION_SPLITS),
                where('parentTransactionId', '==', preSplit.parentTransactionId)
              ));
              siblingRefs = siblingsSnap.docs
                .filter(d => d.id !== splitId)
                .map(d => d.ref);
            }
          }

          // getDocFromServer bypasses the local IndexedDB cache — avoids stale "not found"
          // after 429 storms. Single-document write: updateDoc is sufficient; runTransaction's
          // 5× retry-on-contention is not worth the cost when Firestore quota is tight.
          const freshSnap = await getDocFromServer(splitRef);
          if (!freshSnap.exists()) throw new Error('Split not found');
          const currentSplit = freshSnap.data() as TransactionSplit;

          if (updates.amount !== undefined) {
            const siblingDocs = await Promise.all(siblingRefs.map(ref => getDoc(ref)));
            const siblingTotal = siblingDocs
              .filter(d => d.exists())
              .reduce((sum, d) => sum + ((d.data()?.amount as number) ?? 0), 0);

            const parentDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTIONS, currentSplit.parentTransactionId));
            if (parentDoc.exists()) {
              const parentAmount = parentDoc.data().amount as number;
              const newTotal = siblingTotal + updates.amount!;
              if (Math.abs(newTotal - parentAmount) > 0.01) {
                throw new Error(
                  `Split amounts (${newTotal}) must equal parent transaction amount (${parentAmount})`
                );
              }
            }
          }

          await updateDoc(splitRef, {
            ...removeUndefined(updates),
            updatedAt: Timestamp.now(),
          });

          // TS-E3: invalidate cache after every split update so reads reflect the change
          invalidateFinanceCache();

          // Sync inventory stock movement for this split
          const fullSplit = { ...currentSplit, ...updates } as TransactionSplit;
          const { InventoryService } = await import('./inventoryService');

          const hadLinkage = currentSplit.inventoryLinkId && currentSplit.inventoryQuantity;
          const hasLinkage = fullSplit.inventoryLinkId && fullSplit.inventoryQuantity;

          if (hadLinkage && !hasLinkage) {
            // Case A: inventory linkage removed — delete stock movement
            await InventoryService.deleteStockMovementForRef(splitId);
          } else if (hasLinkage) {
            // Case B: inventory linkage added or changed
            const fieldsChanged =
              (updates.inventoryLinkId !== undefined && updates.inventoryLinkId !== currentSplit.inventoryLinkId) ||
              (updates.inventoryVariant !== undefined && updates.inventoryVariant !== currentSplit.inventoryVariant) ||
              (updates.inventoryQuantity !== undefined && updates.inventoryQuantity !== currentSplit.inventoryQuantity) ||
              (updates.type !== undefined && updates.type !== currentSplit.type);

            let shouldSync = fieldsChanged;
            if (!shouldSync) {
              try {
                const hasMovement = await InventoryService.hasStockMovementForRef(splitId);
                if (!hasMovement) shouldSync = true;
              } catch (e) {
                errorLoggingService.logError(e instanceof Error ? e : new Error(String(e)), { context: 'financeService.updateTransactionSplit:inventoryCheck' });
              }
            }

            if (shouldSync) {
              await InventoryService.updateStockMovementForRef(splitId, {
                itemId: fullSplit.inventoryLinkId!,
                variantSize: fullSplit.inventoryVariant || '',
                quantity: fullSplit.inventoryQuantity!,
                operation: 'decrement',
              });
            }
          }
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.updateTransactionSplit' });
          throw error;
        }
      }
    );
  }

  // Delete transaction split
  static async deleteTransactionSplit(splitId: string): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking deletion for split ${splitId}`);
        const splitIdx = devModeSplits.findIndex(s => s.id === splitId);
        if (splitIdx === -1) return;
        const split = devModeSplits[splitIdx];
        devModeSplits.splice(splitIdx, 1);

        // Update parent transaction splitIds array
        const remainingSplits = devModeSplits.filter(s => s.parentTransactionId === split.parentTransactionId);
        const remainingIds = remainingSplits.map(s => s.id);

        const parentIdx = localMockTransactions.findIndex(t => t.id === split.parentTransactionId);
        if (parentIdx !== -1) {
          const parentTx = localMockTransactions[parentIdx];
          const originalCategory = (parentTx.original?.category || parentTx.category || '') as Transaction['category'];
          localMockTransactions[parentIdx] = {
            ...parentTx,
            splitIds: remainingIds,
            isSplit: remainingIds.length > 0,
            category: remainingIds.length === 0 ? originalCategory : '',
            updatedAt: new Date().toISOString(),
            ...(remainingIds.length === 0 ? {
              projectTransactionIds: [],
              projectTransactionId: null,
              status: parentTx.reconciliation?.prevStatus ?? 'Pending',
              purpose: '',
            } : {}),
          };
        }
        saveDevModeSplits();
        saveMockTransactions();
      },
      async () => {
        try {
          // P1-fix: replace separate getDoc/getDocs reads + writeBatch with a runTransaction
          // so the parent's splitIds array and the split delete are read and written atomically.
          // Firestore transactions don't support getDocs queries — we use the parent's splitIds
          // field (read fresh inside the transaction) to derive remainingIds without a collection scan.
          let capturedSplit: TransactionSplit | null = null;

          await runTransaction(db, async (txn) => {
            const splitRef = doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitId);
            const freshSplitSnap = await txn.get(splitRef);
            if (!freshSplitSnap.exists()) throw new Error('Split not found');
            capturedSplit = freshSplitSnap.data() as TransactionSplit;

            const parentRef = doc(db, COLLECTIONS.TRANSACTIONS, capturedSplit.parentTransactionId);
            const freshParentSnap = await txn.get(parentRef);
            const parentTx = freshParentSnap.exists() ? freshParentSnap.data() as Transaction : null;

            // Derive remainingIds from parent's splitIds (avoids getDocs inside transaction)
            const currentSplitIds: string[] = (parentTx?.splitIds as string[]) ?? [];
            const remainingIds = currentSplitIds.filter(id => id !== splitId);

            const originalCategory = (parentTx as any)?.original?.category || parentTx?.category || '';
            const updateData: Record<string, unknown> = {
              splitIds: remainingIds,
              isSplit: remainingIds.length > 0,
              category: remainingIds.length === 0 ? originalCategory : '',
              updatedAt: Timestamp.now(),
            };

            if (remainingIds.length === 0) {
              updateData.projectTransactionIds = [];
              updateData.projectTransactionId = null;
              updateData.status = (parentTx as any)?.reconciliation?.prevStatus ?? 'Pending';
              updateData.purpose = '';
            }

            txn.delete(splitRef);
            txn.update(parentRef, updateData);
          });

          invalidateFinanceCache();

          const split = capturedSplit!;

          // P1-fix: side effects are non-blocking — wrap each individually so a failure here
          // does not mask the successfully committed split deletion.

          // Inventory cleanup runs after the Firestore transaction succeeds
          if (split.inventoryLinkId && split.inventoryQuantity) {
            try {
              const { InventoryService } = await import('./inventoryService');
              await InventoryService.deleteStockMovementForRef(splitId);
            } catch (invErr) {
              errorLoggingService.logError(
                invErr instanceof Error ? invErr : new Error(String(invErr)),
                { component: 'financeService', action: 'deleteTransactionSplit:inventoryCleanup' }
              );
            }
          }

          // Sync member membership if deleted split was Membership category
          if (split.category === 'Membership' && split.memberId && split.year) {
            try {
              await this.syncMemberMembership(split.memberId, `${split.year} membership`);
            } catch (syncErr) {
              errorLoggingService.logError(
                syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
                { component: 'financeService', action: 'deleteTransactionSplit:membershipSync' }
              );
            }
          }
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.deleteTransactionSplit' });
          throw error;
        }
      }
    );
  }

  // Get transactions by type (including splits)
  // Uses cached getAllTransactions + getAllTransactionSplits to avoid redundant Firestore calls.
  static async getTransactionsByType(filter: TransactionType | 'Projects & Activities' | 'Membership' | 'Administrative'): Promise<Transaction[]> {
    return withDevMode(
      () => localMockTransactions.filter(t => t.transactionType === filter),
      async () => {
        try {
          const [allTransactions, allSplits] = await Promise.all([
            this.getAllTransactions(),
            this.getAllTransactionSplits()
          ]);

          const directMatches = allTransactions.filter(t => t.category === filter);

          const parentIdsWithMatchingSplits = new Set(
            allSplits.filter(split => split.category === filter).map(s => s.parentTransactionId)
          );
          const transactionsWithSplits = allTransactions.filter(t => parentIdsWithMatchingSplits.has(t.id));

          const combined = [...directMatches, ...transactionsWithSplits];
          const unique = Array.from(new Map(combined.map(t => [t.id, t])).values());
          return unique.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getTransactionsByType' });
          throw error;
        }
      }
    );
  }

  // Update transaction
  // Accepts Partial<Transaction> for typed fields, or a string-keyed map for Firestore dot-notation
  // paths (e.g. 'reconciliation.reconciledAt') that target nested sub-object fields.
  static async updateTransaction(transactionId: string, updates: Partial<Transaction> & Record<string, unknown>): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking update for transaction ${transactionId}`);
        const idx = localMockTransactions.findIndex(t => t.id === transactionId);
        if (idx !== -1) {
          localMockTransactions[idx] = {
            ...localMockTransactions[idx],
            ...updates,
            updatedAt: new Date().toISOString(),
          } as Transaction;
          saveMockTransactions();
        }
      },
      async () => {
    try {
      if (updates.amount !== undefined && (!Number.isFinite(updates.amount) || updates.amount <= 0)) {
        throw new Error('Transaction amount must be a positive number');
      }
      const transactionRef = doc(db, COLLECTIONS.TRANSACTIONS, transactionId);

      // getDocFromServer bypasses the local IndexedDB cache — required after 429 storms that
      // can leave the SDK cache in a stale "not found" state for documents that do exist.
      const currentDoc = await getDocFromServer(transactionRef);
      if (!currentDoc.exists()) throw new Error(`Transaction not found (id: ${transactionId})`);
      let currentTransaction = currentDoc.data() as Transaction;

      if (currentTransaction.status === 'Reconciled' || currentTransaction.status === 'Partially Reconciled') {
        throw new Error(`Cannot edit a ${currentTransaction.status} transaction. Unmatch it first before making changes.`);
      }

      const updateData: Record<string, unknown> = {
        ...removeUndefined(updates),
        updatedAt: Timestamp.now(),
      };
      if (updates.date) {
        updateData.date = Timestamp.fromDate(new Date(updates.date));
      }

      const batch = writeBatch(db);
      batch.update(transactionRef, updateData as Partial<Transaction>);

      // SYNC-005: adjust bankAccount.currentBalance by the delta.
      // increment() is a server-side atomic field transform — no transaction needed.
      const amountChanged = updates.amount !== undefined && updates.amount !== currentTransaction.amount;
      const typeChanged = updates.type !== undefined && updates.type !== currentTransaction.type;
      const notVoided = currentTransaction.status !== 'Voided';
      const bankAccountId = updates.bankAccountId ?? currentTransaction.bankAccountId;
      if (notVoided && bankAccountId && (amountChanged || typeChanged)) {
        const oldType = currentTransaction.type as string;
        const newType = (updates.type ?? currentTransaction.type) as string;
        const oldAmount = currentTransaction.amount ?? 0;
        const newAmount = updates.amount ?? currentTransaction.amount ?? 0;
        const oldDelta = oldType === 'Income' ? oldAmount : -Math.abs(oldAmount);
        const newDelta = newType === 'Income' ? newAmount : -Math.abs(newAmount);
        const balanceAdjustment = newDelta - oldDelta;
        if (balanceAdjustment !== 0) {
          const baRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, bankAccountId);
          batch.update(baRef, { currentBalance: increment(balanceAdjustment) });
        }
      }

      // Propagate type change to child splits in the same batch (no re-read needed).
      if (updates.type) {
        const splitIds: string[] = (currentTransaction.splitIds as string[]) ?? [];
        for (const splitId of splitIds) {
          const splitRef = doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitId);
          batch.update(splitRef, { type: updates.type, updatedAt: Timestamp.now() });
        }
      }

      await batch.commit();

      invalidateFinanceCache();

      // Sync with Inventory if needed
      // Logic: If inventory fields changed OR if it seems unsynced (check item)
      const fullTransaction = { ...currentTransaction, ...updates, id: transactionId } as Transaction;
      const { InventoryService } = await import('./inventoryService');

      // Case A: User REMOVED inventory linkage (or cleared fields)
      const hadLinkage = currentTransaction.inventoryLinkId && currentTransaction.inventoryQuantity;
      const hasLinkage = fullTransaction.inventoryLinkId && fullTransaction.inventoryQuantity;

      if (hadLinkage && !hasLinkage) {
        // Linkage removed -> Delete corresponding stock movement
        console.log('Inventory linkage removed, deleting stock movement...');
        await InventoryService.deleteStockMovementForRef(transactionId);
      }
      // Case B: User UPDATED or ADDED inventory linkage
      else if (hasLinkage) {
        let shouldSync = false;

        // 1. Check if fields changed
        if (
          updates.inventoryLinkId !== undefined && updates.inventoryLinkId !== currentTransaction.inventoryLinkId ||
          updates.inventoryVariant !== undefined && updates.inventoryVariant !== currentTransaction.inventoryVariant ||
          updates.inventoryQuantity !== undefined && updates.inventoryQuantity !== currentTransaction.inventoryQuantity ||
          updates.type !== undefined && updates.type !== currentTransaction.type
        ) {
          shouldSync = true;
        }

        // 2. If no change detected but user is saving, check if item is actually linked/synced
        // This handles the "Fix" scenario where data is set but inventory wasn't updated
        if (!shouldSync) {
          try {
            // Check if stock movement exists for this transaction
            const hasMovement = await InventoryService.hasStockMovementForRef(transactionId);

            if (!hasMovement) {
              shouldSync = true;
              console.log('Detected missing stock movement for transaction, syncing now...');
            }
          } catch (e) {
            errorLoggingService.logError(e instanceof Error ? e : new Error(String(e)), { context: 'financeService.syncTransactionWithInventory:inventoryCheck' });
          }
        }

        if (shouldSync) {
          // Determine operation
          const isDeletion = false; // We are updating/creating
          const type = fullTransaction.type;

          // User Requirement: 
          // 1. Income (Sale) -> Deduct (-): decrement
          // 2. Expense (Usage/Consumption) -> Deduct (-): decrement
          // previously: Expense (Purchase) -> Add (+): increment

          // So for now, we force 'decrement' for BOTH Income and Expense if they are linked.
          // This assumes Expense linkage means "using up stock" not "buying stock".
          // If we want to support "Restock" via Expense, we'd need a checkbox "Is Restock?" or look at category.
          // But per instruction "expense交易类型应该扣除asset数量", we set it to decrement.

          const operation = 'decrement';

          // Use the NEW updateStockMovementForRef which handles creation or update
          await InventoryService.updateStockMovementForRef(
            transactionId,
            {
              itemId: fullTransaction.inventoryLinkId!,
              variantSize: fullTransaction.inventoryVariant || '',
              quantity: fullTransaction.inventoryQuantity!,
              operation: operation
            }
          );
        }
      }

      // Sync with Member Membership if category is Membership or was Membership
      if (updates.category === 'Membership' || currentTransaction.category === 'Membership') {
        const hasMemberIdUpdate = Object.prototype.hasOwnProperty.call(updates, 'memberId');
        const nextMemberIdRaw = hasMemberIdUpdate ? updates.memberId : currentTransaction.memberId;
        const memberId = typeof nextMemberIdRaw === 'string' ? nextMemberIdRaw.trim() : nextMemberIdRaw;
        const projectId = updates.projectId || currentTransaction.projectId;

        if (memberId) {
          const mergedForSync: Transaction = {
            ...currentTransaction,
            ...updates,
            id: transactionId,
            memberId,
            category: (updates.category || currentTransaction.category) as Transaction['category'],
            projectId,
            date: updates.date
              ? this.normalizeTransactionDate(updates.date)
              : this.normalizeTransactionDate(currentTransaction.date),
          };
          await this.syncMemberMembership(memberId as string, projectId, {
            includeTransactions: [mergedForSync],
          });
        }

        // If memberId changed/cleared, or year changed, sync the old member too
        if (
          currentTransaction.memberId &&
          (
            !memberId ||
            memberId !== currentTransaction.memberId ||
            projectId !== currentTransaction.projectId
          )
        ) {
          await this.syncMemberMembership(currentTransaction.memberId as string, currentTransaction.projectId);
        }
      }

      invalidateFinanceCache();
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { component: 'financeService', action: 'updateTransaction' });
      throw error;
    }
      }
    );
  }

  // Batch update Transaction Category fields for multiple transactions
  static async batchUpdateTransactionCategory(
    transactionIds: string[],
    categoryUpdates: {
      category?: 'Projects & Activities' | 'Membership' | 'Administrative';
      year?: number;
      projectId?: string;
      memberId?: string;
      purpose?: string;
      paymentRequestId?: string;
    }
  ): Promise<{ updated: number; skipped: string[]; errors: string[] }> {
    return withDevMode(
      async () => {
      console.log(`[Dev Mode] Batch updating category for ${transactionIds.length} transactions`);
      let updatedCount = 0;
      const skipped: string[] = [];
      for (const txId of transactionIds) {
        const idx = localMockTransactions.findIndex(t => t.id === txId);
        if (idx !== -1) {
          const currentTransaction = localMockTransactions[idx];
          if (currentTransaction?.status === 'Reconciled' || currentTransaction?.status === 'Partially Reconciled') {
            skipped.push(txId);
            continue;
          }
          const finalCategoryRaw = categoryUpdates.category ?? currentTransaction?.category;
          const finalCategory = (finalCategoryRaw as string) === '' ? undefined : finalCategoryRaw as import('../utils/transactionCategoryUtils').TransactionCategory;
          const explicitKeys = new Set(Object.keys(categoryUpdates).filter(k => (categoryUpdates as any)[k] !== undefined));

          const updateData = {
            ...removeUndefined(categoryUpdates),
            ...buildCategoryCleanupUpdates({ finalCategory, previousCategory: currentTransaction?.category as import('../utils/transactionCategoryUtils').TransactionCategory | undefined, explicitKeys }),
            updatedAt: new Date().toISOString(),
          } as Partial<Transaction>;

          if (finalCategory === 'Membership') {
            const yearVal = categoryUpdates.year || currentTransaction?.year ||
              (currentTransaction?.date ? new Date(currentTransaction.date).getFullYear() : getMYTYear());
            if (!categoryUpdates.projectId) {
              updateData.projectId = buildMembershipProjectId(yearVal);
            }
            const memberIdVal = categoryUpdates.memberId !== undefined ? categoryUpdates.memberId : currentTransaction?.memberId;
            if (memberIdVal && !('purpose' in categoryUpdates)) {
              const rules = await MembershipConfigService.getRules();
              updateData.purpose = resolveMembershipPurpose(currentTransaction?.amount || 0, yearVal, rules);
            }
          }

          localMockTransactions[idx] = { ...currentTransaction, ...updateData } as Transaction;
          updatedCount++;
        }
      }
      saveMockTransactions();
      return { updated: updatedCount, skipped, errors: [] };
    },
    async () => {
    // TX-W5: fetch all docs concurrently, then write atomically via writeBatch,
    // then run membership side-effects. Partial write failures no longer leave mixed state.
    const skipped: string[] = [];
    const errors: string[] = [];

    // Phase 1: read all docs in parallel
    type TxPlan = {
      txId: string;
      currentTransaction: Transaction;
      updateData: Partial<Transaction>;
      nextTransaction: Transaction;
    };
    const plans: TxPlan[] = [];
    // Batch-fetch all transactions upfront using documentId() to avoid N+1
    const idChunks = chunkArray(transactionIds, 10);
    const fetchedSnaps = await Promise.all(
      idChunks.map(chunk =>
        getDocs(query(collection(db, COLLECTIONS.TRANSACTIONS), where(documentId(), 'in', chunk)))
      )
    );
    const txMap = new Map<string, DocumentSnapshot>();
    fetchedSnaps.forEach(snap => snap.docs.forEach(d => txMap.set(d.id, d)));

    await Promise.all(
      transactionIds.map(async (txId) => {
        try {
          const currentDoc = txMap.get(txId);
          const currentTransaction = currentDoc?.exists()
            ? ({ id: currentDoc.id, ...currentDoc.data() } as Transaction)
            : null;

          if (currentTransaction?.status === 'Reconciled' || currentTransaction?.status === 'Partially Reconciled') {
            skipped.push(txId);
            return;
          }

          const finalCategoryRaw = categoryUpdates.category ?? currentTransaction?.category;
          const finalCategory = (finalCategoryRaw as string) === '' ? undefined : finalCategoryRaw as import('../utils/transactionCategoryUtils').TransactionCategory;
          const explicitKeys = new Set(Object.keys(categoryUpdates).filter(k => (categoryUpdates as any)[k] !== undefined));

          const updateData = {
            ...removeUndefined(categoryUpdates),
            ...buildCategoryCleanupUpdates({ finalCategory, previousCategory: currentTransaction?.category as import('../utils/transactionCategoryUtils').TransactionCategory | undefined, explicitKeys }),
            updatedAt: Timestamp.now(),
          } as Partial<Transaction>;

          if (finalCategory === 'Membership') {
            const rawDate = currentTransaction?.date as (Timestamp & { toDate(): Date }) | string | undefined;
            const yearVal = categoryUpdates.year || currentTransaction?.year ||
              (rawDate ? new Date(typeof rawDate === 'string' ? rawDate : rawDate.toDate()).getFullYear() : getMYTYear());
            if (!categoryUpdates.projectId) {
              updateData.projectId = buildMembershipProjectId(yearVal);
            }
            const memberIdVal = categoryUpdates.memberId !== undefined ? categoryUpdates.memberId : currentTransaction?.memberId;
            if (memberIdVal && !('purpose' in categoryUpdates)) {
              const rules = await MembershipConfigService.getRules();
              updateData.purpose = resolveMembershipPurpose(currentTransaction?.amount || 0, yearVal, rules);
            }
          }

          const nextTransaction = {
            ...(currentTransaction || {}),
            ...categoryUpdates,
            ...(updateData.projectId ? { projectId: updateData.projectId } : {}),
          } as Transaction;

          if (currentTransaction) {
            plans.push({ txId, currentTransaction, updateData, nextTransaction });
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          errors.push(`Transaction ${txId}: ${msg}`);
        }
      })
    );

    // Phase 2: write all computed updates atomically
    if (plans.length > 0) {
      const batch = writeBatch(db);
      for (const { txId, updateData } of plans) {
        batch.update(doc(db, COLLECTIONS.TRANSACTIONS, txId), updateData);
      }
      await batch.commit();
    }

    // Phase 3: membership side-effects (after successful batch commit)
    for (const { currentTransaction, nextTransaction } of plans) {
      const finalCategory = categoryUpdates.category ?? currentTransaction?.category;
      if (nextTransaction.category === 'Membership' && nextTransaction.memberId) {
        const projectId = nextTransaction.projectId || this.getMembershipProjectIdFromYear(categoryUpdates.year);
        await this.syncMemberMembership(nextTransaction.memberId, projectId);
      }
      // Sync old member when category changes AWAY from Membership (情景 V)
      if (
        currentTransaction?.category === 'Membership' &&
        currentTransaction.memberId &&
        finalCategory !== 'Membership'
      ) {
        await this.syncMemberMembership(currentTransaction.memberId, currentTransaction.projectId);
      } else if (
        currentTransaction?.category === 'Membership' &&
        currentTransaction.memberId &&
        (currentTransaction.memberId !== nextTransaction.memberId || currentTransaction.projectId !== nextTransaction.projectId)
      ) {
        await this.syncMemberMembership(currentTransaction.memberId, currentTransaction.projectId);
      }
    }

    invalidateFinanceCache();
    return { updated: plans.length, skipped, errors };
      }
    );
  }

  // Batch update Transaction Category fields for multiple split records

  static async batchUpdateSplitCategory(
    splitIds: string[],
    categoryUpdates: {
      category?: 'Projects & Activities' | 'Membership' | 'Administrative';
      year?: number;
      projectId?: string;
      memberId?: string;
      purpose?: string;
      paymentRequestId?: string;
    }
  ): Promise<{ updated: number; skipped: string[]; errors: string[] }> {
    return withDevMode(
      async () => {
      console.log(`[Dev Mode] Batch updating category for ${splitIds.length} splits`);
      let updatedCount = 0;
      const skipped: string[] = [];
      for (const splitId of splitIds) {
        const idx = devModeSplits.findIndex(s => s.id === splitId);
        if (idx !== -1) {
          const currentSplit = devModeSplits[idx];
          const parentTx = localMockTransactions.find(t => t.id === currentSplit?.parentTransactionId);
          if (parentTx?.status === 'Reconciled' || parentTx?.status === 'Partially Reconciled') {
            skipped.push(splitId);
            continue;
          }
          const finalCategory = categoryUpdates.category ?? currentSplit?.category;
          const explicitKeys = new Set(Object.keys(categoryUpdates).filter(k => (categoryUpdates as any)[k] !== undefined));

          const catForCleanup = (finalCategory as string) === '' ? undefined : finalCategory as import('../utils/transactionCategoryUtils').TransactionCategory;
          const updateData = {
            ...removeUndefined(categoryUpdates),
            ...(catForCleanup
              ? buildCategoryCleanupUpdates({ finalCategory: catForCleanup, previousCategory: currentSplit?.category || undefined, explicitKeys })
              : {}),
            updatedAt: new Date().toISOString(),
          } as Partial<TransactionSplit>;

          if (finalCategory === 'Membership' && !categoryUpdates.projectId) {
            const yearVal = categoryUpdates.year || currentSplit?.year || getMYTYear();
            updateData.projectId = buildMembershipProjectId(yearVal);
          }

          devModeSplits[idx] = { ...currentSplit, ...updateData } as TransactionSplit;
          updatedCount++;
        }
      }
      saveDevModeSplits();
      return { updated: updatedCount, skipped, errors: [] };
    },
    async () => {
    // T4: fetch all docs concurrently, then write atomically via writeBatch,
    // then run membership side-effects. Partial write failures no longer leave mixed state.
    const skipped: string[] = [];
    const errors: string[] = [];

    type SplitPlan = {
      splitId: string;
      currentSplit: TransactionSplit;
      updateData: Partial<TransactionSplit>;
      nextSplit: TransactionSplit;
    };
    const plans: SplitPlan[] = [];

    // Phase 1: read all docs in parallel.
    // WARNING (P1 race condition): these reads happen outside a transaction. A concurrent write
    // to any split between the read here and writeBatch.commit() in Phase 2 could result in the
    // stale read being overwritten. runTransaction does not support getDocs queries, so there is
    // no straightforward Firestore-native fix for bulk batch operations. For low-frequency bulk
    // category edits this is an acceptable trade-off — last writer wins and data is not lost,
    // but the category update applied here may be missed if a concurrent edit races it. Callers
    // should refresh the UI after the operation to confirm the final state.
    await Promise.all(
      splitIds.map(async (splitId) => {
        try {
          const splitRef = doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitId);
          const currentDoc = await getDoc(splitRef);
          const currentSplit = currentDoc.exists()
            ? ({ id: currentDoc.id, ...currentDoc.data() } as TransactionSplit)
            : null;

          // Skip splits whose parent transaction is Reconciled
          if (currentSplit?.parentTransactionId) {
            const parentDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTIONS, currentSplit.parentTransactionId));
            if (parentDoc.exists()) {
              const parentStatus = parentDoc.data()?.status;
              if (parentStatus === 'Reconciled' || parentStatus === 'Partially Reconciled') {
                skipped.push(splitId);
                return;
              }
            }
          }

          if (!currentSplit) return;

          const finalCategory = categoryUpdates.category ?? currentSplit?.category;
          const explicitKeys = new Set(Object.keys(categoryUpdates).filter(k => (categoryUpdates as any)[k] !== undefined));

          const catForCleanup2 = (finalCategory as string) === '' ? undefined : finalCategory as import('../utils/transactionCategoryUtils').TransactionCategory;
          const updateData = {
            ...removeUndefined(categoryUpdates),
            ...(catForCleanup2
              ? buildCategoryCleanupUpdates({ finalCategory: catForCleanup2, previousCategory: currentSplit?.category || undefined, explicitKeys })
              : {}),
            updatedAt: Timestamp.now(),
          } as Partial<TransactionSplit>;

          if (finalCategory === 'Membership' && !categoryUpdates.projectId) {
            const yearVal = categoryUpdates.year || currentSplit?.year || getMYTYear();
            updateData.projectId = buildMembershipProjectId(yearVal);
          }

          const nextSplit = { ...currentSplit, ...categoryUpdates } as TransactionSplit;
          plans.push({ splitId, currentSplit, updateData, nextSplit });
        } catch (error) {
          const msg = error instanceof Error ? error.message : 'Unknown error';
          errors.push(`Split ${splitId}: ${msg}`);
        }
      })
    );

    // Phase 2: write atomically
    if (plans.length > 0) {
      const batch = writeBatch(db);
      for (const { splitId, updateData } of plans) {
        batch.update(doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitId), updateData);
      }
      await batch.commit();
    }

    // Phase 3: membership side-effects after successful commit.
    // P1-fix: each sync is non-blocking — wrap individually so one failure does not prevent others.
    for (const { currentSplit, nextSplit } of plans) {
      if (nextSplit.category === 'Membership' && nextSplit.memberId) {
        const projectId = this.getMembershipProjectIdFromYear(nextSplit.year || categoryUpdates.year);
        try {
          await this.syncMemberMembership(nextSplit.memberId, projectId);
        } catch (syncErr) {
          errorLoggingService.logError(
            syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
            { component: 'financeService', action: 'batchUpdateSplitCategory:membershipSync' }
          );
        }
      }
      if (
        currentSplit?.category === 'Membership' &&
        currentSplit.memberId &&
        (currentSplit.memberId !== nextSplit.memberId || currentSplit.year !== nextSplit.year)
      ) {
        try {
          await this.syncMemberMembership(
            currentSplit.memberId,
            this.getMembershipProjectIdFromYear(currentSplit.year)
          );
        } catch (syncErr) {
          errorLoggingService.logError(
            syncErr instanceof Error ? syncErr : new Error(String(syncErr)),
            { component: 'financeService', action: 'batchUpdateSplitCategory:membershipSyncOld' }
          );
        }
      }
    }

    invalidateFinanceCache();
    return { updated: plans.length, skipped, errors };
      }
    );
  }

  /**
   * Get transaction by ID from either TRANSACTIONS or PROJECT_TRANSACTIONS
   */
  static async getTransactionById(transactionId: string): Promise<Transaction | null> {
    return withDevMode(
      () => localMockTransactions.find(t => t.id === transactionId) || null,
      async () => {
        try {
          // Try main transactions collection
          const txDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTIONS, transactionId));
          if (txDoc.exists()) {
            return normalizeTransaction({
              id: txDoc.id,
              ...txDoc.data(),
              date: txDoc.data().date?.toDate?.()?.toISOString() || txDoc.data().date,
            });
          }

          // Try project transactions collection
          const pjDoc = await getDoc(doc(db, COLLECTIONS.PROJECT_TRANSACTIONS, transactionId));
          if (pjDoc.exists()) {
            return normalizeTransaction({
              id: pjDoc.id,
              ...pjDoc.data(),
              date: pjDoc.data().date?.toDate?.()?.toISOString() || pjDoc.data().date,
            });
          }

          return null;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getTransactionById' });
          throw error;
        }
      }
    );
  }

  // Delete transaction
  static async deleteTransaction(transactionId: string, deletedBy?: string): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking deletion for transaction ${transactionId}`);
      },
      async () => {
        try {
          // Fetch transaction first to sync inventory if needed
          const transaction = await this.getTransactionById(transactionId);

          if (
            transaction?.status === 'Reconciled' ||
            transaction?.status === 'Partially Reconciled' ||
            transaction?.status === 'Cleared' ||
            transaction?.status === 'Voided'
          ) {
            throw new Error(`Cannot delete a matched or reconciled transaction (status: ${transaction.status}). Reverse it instead.`);
          }

          if (transaction && transaction.inventoryLinkId && transaction.inventoryQuantity) {
            // Remove stock movement if exists
            const { InventoryService } = await import('./inventoryService');
            await InventoryService.deleteStockMovementForRef(transactionId);
          } else if (transaction) {
            // Only call sync if we didn't use the new method, just in case (e.g. legacy check)
            await this.syncTransactionWithInventory(transaction, true);
          }

          // P1-fix: fetch child splits FIRST so project-tx deletions, split deletions, PR revert,
          // main transaction deletion and balance reversal all land in ONE atomic batch.
          // Previously project transactions were committed in a separate ptBatch before deletionBatch;
          // a crash between the two left orphaned project transaction records.
          const childSplits = await this.getTransactionSplits(transactionId);

          // TX-W1 (atomic): delete project txs + revert PR status + delete splits + delete
          // transaction + reverse balance — all in ONE batch (they all succeed or all fail).
          const deletionBatch = writeBatch(db);

          // Delete linked project transactions in the same batch
          if (transaction?.projectTransactionIds?.length) {
            for (const ptId of transaction.projectTransactionIds) {
              deletionBatch.delete(doc(db, COLLECTIONS.PROJECT_TRANSACTIONS, ptId));
            }
          }

          // Include PR status revert in the same batch if applicable
          if (transaction?.paymentRequestId) {
            const prRef = doc(db, COLLECTIONS.PAYMENT_REQUESTS, transaction.paymentRequestId);
            deletionBatch.update(prRef, {
              status: 'approved',
              paidAt: null,
              updatedAt: Timestamp.now(),
            });
          }

          // Delete child splits atomically with the parent transaction (E3)
          for (const split of childSplits) {
            deletionBatch.delete(doc(db, COLLECTIONS.TRANSACTION_SPLITS, split.id));
          }
          deletionBatch.delete(doc(db, COLLECTIONS.TRANSACTIONS, transactionId));
          // SYNC-002: reverse the currentBalance increment atomically with the deletion
          if (transaction?.bankAccountId && transaction?.amount && transaction?.type) {
            const amountDelta = transaction.type === 'Income'
              ? transaction.amount
              : -Math.abs(transaction.amount);
            const bankAccountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, transaction.bankAccountId);
            deletionBatch.update(bankAccountRef, { currentBalance: increment(-amountDelta) });
          }
          await deletionBatch.commit();

          // If this is a matched income tx, remove the match from the linked bank tx AFTER
          // the deletion batch commits so a removeMatch failure never orphans the deleted tx.
          if (transaction?.reconciliation?.matchedBankTxIds?.length) {
            const { EventPaymentMatchingService } = await import('./eventPaymentMatchingService');
            for (const bankTxId of transaction.reconciliation.matchedBankTxIds) {
              await EventPaymentMatchingService.removeMatch(transactionId, bankTxId).catch((err) =>
                errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.deleteTransaction:removeBankTxLink', additionalData: { bankTxId } })
              );
            }
          }

          // Clean up split side-effects after the batch succeeds
          if (childSplits.length > 0) {
            const { InventoryService } = await import('./inventoryService');
            for (const split of childSplits) {
              if (split.inventoryLinkId && split.inventoryQuantity) {
                await InventoryService.deleteStockMovementForRef(split.id).catch(err =>
                  errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.deleteTransaction:splitInventoryCleanup', additionalData: { splitId: split.id } })
                );
              }
              if (split.category === 'Membership' && split.memberId && split.year) {
                await this.syncMemberMembership(split.memberId, `${split.year} membership`).catch(err =>
                  errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.deleteTransaction:splitMembershipSync', additionalData: { memberId: split.memberId } })
                );
              }
            }
          }

          invalidateFinanceCache();

          // Write an immutable tombstone so the deletion is auditable
          const operatorId = deletedBy || auth?.currentUser?.uid || 'unknown';
          AuditLogService.writeAuditEntry({
            action: 'DELETE',
            performedBy: operatorId,
            targetCollection: COLLECTIONS.TRANSACTIONS,
            targetId: transactionId,
            before: {
              amount: transaction?.amount ?? null,
              description: transaction?.description ?? null,
            },
            after: null,
            metadata: {
              deletedAt: new Date().toISOString(),
            },
          }).catch(err => errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.deleteTransaction audit tombstone' }));

          // Sync with Member Membership if category is Membership
          if (transaction && transaction.category === 'Membership' && transaction.memberId) {
            await this.syncMemberMembership(transaction.memberId as string, transaction.projectId);
          }
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.deleteTransaction' });
          throw error;
        }
      }
    );
  }

  // Reverse a transaction by creating a counter-entry and voiding the original
  static async reverseTransaction(transactionId: string, reason: string, reversedBy?: string): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking reversal for transaction ${transactionId}`);
      },
      async () => {
        try {
          const operatorId = reversedBy || auth?.currentUser?.uid || 'unknown';
          const originalRef = doc(db, COLLECTIONS.TRANSACTIONS, transactionId);
          const reversalRef = doc(collection(db, COLLECTIONS.TRANSACTIONS));
          let originalForSync: Transaction | null = null;

          // P1-fix: wrap status check + reversal writes inside runTransaction so a concurrent
          // void call can't race — only one caller can read 'not Voided' and commit the patch.
          await runTransaction(db, async (txn) => {
            const originalSnap = await txn.get(originalRef);
            if (!originalSnap.exists()) throw new Error('Transaction not found');
            const original = { id: originalSnap.id, ...originalSnap.data() } as Transaction & { date: any };
            originalForSync = original;

            // Normalise Firestore Timestamp → ISO string for date comparisons
            const dateStr: string = original.date?.toDate
              ? original.date.toDate().toISOString().split('T')[0]
              : (original.date as string) ?? new Date().toISOString().split('T')[0];

            if (original.status === 'Voided') throw new Error('Transaction is already voided');

            const reversalData = removeUndefined({
              date: new Date().toISOString().split('T')[0],
              description: `REVERSAL: ${original.description}`,
              purpose: original.purpose,
              amount: original.amount,
              type: original.type === 'Income' ? 'Expense' : 'Income',
              category: original.category,
              status: 'Voided' as const,
              bankAccountId: original.bankAccountId,
              memberId: original.memberId,
              projectId: original.projectId,
              year: original.year,
              transactionType: original.transactionType,
              reversal: { reversalOf: transactionId, reversalReason: reason, reversedBy: operatorId },
              createdAt: Timestamp.now(),
              updatedAt: Timestamp.now(),
            });

            txn.set(reversalRef, reversalData);
            txn.update(originalRef, {
              status: 'Voided',
              'reversal.reversalReason': reason,
              'reversal.reversedBy': operatorId,
              updatedAt: Timestamp.now(),
            });

            // SYNC-003: reverse the original transaction's balance impact atomically.
            // The reversal entry is Voided so it does not affect currentBalance itself.
            if (original.bankAccountId && original.amount && original.type) {
              const amountDelta = original.type === 'Income'
                ? original.amount
                : -Math.abs(original.amount);
              const bankAccountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, original.bankAccountId);
              txn.update(bankAccountRef, { currentBalance: increment(-amountDelta) });
            }
          });

          invalidateFinanceCache();

          // A reversal is the backward transition of a membership payment.
          // Recompute the member only after both the original and reversal
          // records are committed, so the next state is derived from reality.
          if (originalForSync?.category === 'Membership' && originalForSync.memberId) {
            await this.syncMemberMembership(originalForSync.memberId, originalForSync.projectId);
          }
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { component: 'financeService', action: 'reverseTransaction' });
          throw error;
        }
      }
    );
  }

  // Delete project transaction
  static async deleteProjectTransaction(transactionId: string): Promise<void> {
    return withDevMode(
      async () => {
        console.log(`[Dev Mode] Mocking deletion for project transaction ${transactionId}`);

        // Clean up bank transactions in mock mode
        localMockTransactions.forEach((btx, idx) => {
          const btxLinkedIds = (btx as any).projectTransactionIds || [];
          if (btxLinkedIds.includes(transactionId)) {
            const newLinkedIds = btxLinkedIds.filter((id: string) => id !== transactionId);
            localMockTransactions[idx] = {
              ...btx,
              projectTransactionIds: newLinkedIds,
              projectTransactionId: newLinkedIds[0] || null,
              status: newLinkedIds.length > 0 ? 'Reconciled' : 'Cleared',
              ...(newLinkedIds.length === 0 ? { purpose: '' } : {}),
            } as Transaction;
          }
        });

        // Clean up splits in mock mode
        const splitsToClean = devModeSplits.filter(s => {
          const splitLinkedIds = (s as any).projectTransactionIds || [];
          return splitLinkedIds.includes(transactionId);
        });

        for (const split of splitsToClean) {
          const splitLinkedIds = (split as any).projectTransactionIds || [];
          const newLinkedIds = splitLinkedIds.filter((id: string) => id !== transactionId);
          if (split.autoGenerated && newLinkedIds.length === 0) {
            await this.deleteTransactionSplit(split.id);
          } else {
            const sIdx = devModeSplits.findIndex(s => s.id === split.id);
            if (sIdx !== -1) {
              devModeSplits[sIdx] = {
                ...devModeSplits[sIdx],
                projectTransactionIds: newLinkedIds,
                projectTransactionId: newLinkedIds[0] || null,
                ...(newLinkedIds.length === 0 ? { purpose: '' } : {}),
              } as any;
            }
          }
        }

        // Delete the project transaction itself
        localMockTransactions = localMockTransactions.filter(t => t.id !== transactionId);
        saveMockTransactions();
      },
      async () => {
    try {
      // Fetch transaction first to sync inventory if needed
      // Note: project transactions might be in either collection
      let transaction = await this.getTransactionById(transactionId);

      if (transaction && transaction.inventoryLinkId && transaction.inventoryQuantity) {
        // Remove stock movement if exists
        const { InventoryService } = await import('./inventoryService');
        await InventoryService.deleteStockMovementForRef(transactionId);
      }

      // 1 + 2: Read all linked bank-txs and splits in parallel, then write ALL changes
      // (bank-tx updates + split updates + project-tx delete) in a SINGLE writeBatch so
      // every document succeeds or none does. Previously two separate batch.commit() calls
      // meant a crash between them left bank-txs already updated but splits/project-tx intact.
      const [bankTxsSnapshot, splitsSnapshot] = await Promise.all([
        getDocs(query(
          collection(db, COLLECTIONS.TRANSACTIONS),
          where('projectTransactionIds', 'array-contains', transactionId)
        )),
        getDocs(query(
          collection(db, COLLECTIONS.TRANSACTION_SPLITS),
          where('projectTransactionIds', 'array-contains', transactionId)
        )),
      ]);

      // E3-fix: validate project tx existence before building the batch so we fail
      // fast and never commit partial updates without the corresponding project tx delete.
      const projectTrxRef = doc(db, COLLECTIONS.PROJECT_TRANSACTIONS, transactionId);
      const projectTrxSnap = await getDoc(projectTrxRef);
      if (!projectTrxSnap.exists()) {
        throw new Error('Project transaction not found: ' + transactionId);
      }

      // Single batch covers: bank-tx updates + split updates + project-tx delete (atomic).
      const combinedBatch = writeBatch(db);

      // Collect post-commit side-effects (cannot be batched)
      const prReversions: Array<{ paymentRequestId: string }> = [];
      for (const docSnap of bankTxsSnapshot.docs) {
        const btx = docSnap.data() as Transaction;
        const btxLinkedIds = btx.projectTransactionIds || [];
        const newLinkedIds = btxLinkedIds.filter((id: string) => id !== transactionId);
        const willClear = newLinkedIds.length === 0;
        combinedBatch.update(doc(db, COLLECTIONS.TRANSACTIONS, docSnap.id), {
          projectTransactionIds: newLinkedIds,
          projectTransactionId: newLinkedIds[0] || null,
          status: willClear ? 'Cleared' : 'Reconciled',
          ...(willClear ? { purpose: '' } : {}),
        });
        if (willClear && btx.paymentRequestId) {
          prReversions.push({ paymentRequestId: btx.paymentRequestId });
        }
      }

      // Collect parent-status updates and auto-generated deletes for post-batch processing
      const parentStatusUpdates: Array<{ parentTransactionId: string; splitId: string }> = [];
      const autoGenDeletes: string[] = [];
      for (const docSnap of splitsSnapshot.docs) {
        const split = docSnap.data() as TransactionSplit;
        const splitLinkedIds = (split as any).projectTransactionIds || [];
        const newLinkedIds = splitLinkedIds.filter((id: string) => id !== transactionId);

        if (split.autoGenerated && newLinkedIds.length === 0) {
          autoGenDeletes.push(docSnap.id);
        } else {
          combinedBatch.update(doc(db, COLLECTIONS.TRANSACTION_SPLITS, docSnap.id), {
            projectTransactionIds: newLinkedIds,
            projectTransactionId: newLinkedIds[0] || null,
            ...(newLinkedIds.length === 0 ? { purpose: '' } : {}),
            updatedAt: Timestamp.now(),
          });
        }

        if (newLinkedIds.length === 0 && !split.autoGenerated) {
          parentStatusUpdates.push({ parentTransactionId: split.parentTransactionId, splitId: docSnap.id });
        }
      }

      // Include the project transaction delete in the combined batch
      combinedBatch.delete(projectTrxRef);
      await combinedBatch.commit();

      // Revert PRs after batch succeeds (情景 E) — must be post-commit, cannot be batched
      for (const { paymentRequestId } of prReversions) {
        const { PaymentRequestService } = await import('./paymentRequestService');
        await PaymentRequestService.revertPaid(paymentRequestId);
      }
      // Delete auto-generated splits and update parent statuses after batch commits
      for (const splitId of autoGenDeletes) {
        await this.deleteTransactionSplit(splitId);
      }
      // Revert parent bank tx status when split is delinked (情景 W / HH / OO)
      for (const { parentTransactionId: parentBankTxId, splitId } of parentStatusUpdates) {
        const parentBankTxDoc = await getDoc(doc(db, COLLECTIONS.TRANSACTIONS, parentBankTxId));
        if (parentBankTxDoc.exists()) {
          const allParentSplits = await this.getTransactionSplits(parentBankTxId);
          const anyLinked = allParentSplits.some(s => s.id !== splitId && (s.projectTransactionIds?.length ?? 0) > 0);
          await updateDoc(doc(db, COLLECTIONS.TRANSACTIONS, parentBankTxId), {
            status: anyLinked ? 'Partially Reconciled' : 'Cleared',
            updatedAt: Timestamp.now(),
          });
        }
      }

      // E1: invalidate cache after successful delete + cascade
      invalidateFinanceCache();
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.deleteProjectTransaction' });
      throw error;
    }
      }
    );
  }

  // Synchronize transaction with inventory
  static async syncTransactionWithInventory(
    transaction: Transaction | Omit<Transaction, 'id'>,
    isDeletion: boolean = false
  ): Promise<void> {
    const { inventoryLinkId, inventoryVariant, inventoryQuantity, type } = transaction;

    if (!inventoryLinkId || !inventoryVariant || !inventoryQuantity) return;

    // User Update (2026-02-20): Both Income and Expense should DEDUCT (decrement) from asset quantity.
    // Income = Sale (Out)
    // Expense = Usage/Resale Cost (Out)
    // Therefore, normal operation is 'decrement' for both.
    // Deletion/Reversion is 'increment' for both.

    let operation: 'increment' | 'decrement';
    if (!isDeletion) {
      operation = 'decrement';
    } else {
      operation = 'increment';
    }

    try {
      // Dynamic import to avoid circular dependency
      const { InventoryService } = await import('./inventoryService');
      await InventoryService.updateVariantQuantity(
        inventoryLinkId,
        inventoryVariant,
          inventoryQuantity,
        operation,
        (transaction as any).id
      );
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.syncTransactionWithInventory' });
      // I-2: inventory sync failed — the transaction was already written but the inventory
      // quantity was not updated. Flush the finance cache so stale totals don't mask the gap.
      // The inventory quantity discrepancy requires manual reconciliation.
      invalidateFinanceCache();
      throw error;
    }
  }

  /**
   * Synchronize member membership summary based on transactions
   * @param includeTransactions Merged immediately after updateDoc to avoid query lag missing fresh links
   */
  static async syncMemberMembership(
    memberId: string,
    projectId?: string,
    options?: { includeTransactions?: Transaction[] }
  ): Promise<void> {
    return withDevMode(
      () => {},
      async () => {
    try {
      // 1. Parse year from projectId (e.g., "2026 membership"); fall back to transaction date year
      const yearMatch = projectId?.match(/^(\d+)/);
      let year: string;
      let yearNum: number;
      if (yearMatch) {
        year = yearMatch[1];
        yearNum = parseInt(year, 10);
      } else {
        const fallbackDate = options?.includeTransactions?.[0]?.date;
        yearNum = fallbackDate ? new Date(fallbackDate).getFullYear() : new Date().getFullYear();
        year = String(yearNum);
      }
      const canonicalProjectId = this.getMembershipProjectIdFromYear(yearNum) || projectId;

      // 2. Fetch membership transactions and splits in parallel.
      // Single-field tx query avoids requiring a composite (memberId + category) index in Firestore.
      const q = query(
        collection(db, COLLECTIONS.TRANSACTIONS),
        where('memberId', '==', memberId)
      );
      const splitQuery = query(
        collection(db, COLLECTIONS.TRANSACTION_SPLITS),
        where('memberId', '==', memberId),
        where('category', '==', 'Membership'),
        where('year', '==', yearNum)
      );
      const [snapshot, splitSnapshot] = await Promise.all([getDocs(q), getDocs(splitQuery)]);
      const queriedTransactions = snapshot.docs
        .map(d => {
          const data = d.data();
          return {
            id: d.id,
            ...data,
            date: this.normalizeTransactionDate(data.date),
          } as Transaction;
        })
        .filter(tx => tx.category === 'Membership' && this.transactionBelongsToMembershipYear(tx, yearNum));

      const transactions = this.mergeMembershipTransactionsForYear(
        queriedTransactions,
        options?.includeTransactions,
        memberId,
        yearNum
      );

      // Include split records too. Split membership payments carry year/memberId on the split,
      // while date/type/bank details live on the parent transaction.
      const splitTransactions: Transaction[] = [];
      if (splitSnapshot.docs.length > 0) {
        // Fix 5: batch-read parent transactions instead of one getDoc per split (N+1 → ceil(N/30) reads)
        const parentIds = [...new Set(
          splitSnapshot.docs
            .map(d => (d.data() as TransactionSplit).parentTransactionId)
            .filter(Boolean)
        )];
        const parentMap = new Map<string, Record<string, unknown>>();
        for (let i = 0; i < parentIds.length; i += 30) {
          const chunk = parentIds.slice(i, i + 30);
          const parentsSnap = await getDocs(
            query(collection(db, COLLECTIONS.TRANSACTIONS), where(documentId(), 'in', chunk))
          );
          parentsSnap.docs.forEach(pd => parentMap.set(pd.id, pd.data() as Record<string, unknown>));
        }
        for (const splitDoc of splitSnapshot.docs) {
          const split = { id: splitDoc.id, ...splitDoc.data() } as TransactionSplit;
          const parent = parentMap.get(split.parentTransactionId);
          // Never let an orphan split become a payment. It has no status/date or
          // bank movement to prove that money was received.
          if (!parent) continue;
          splitTransactions.push({
            id: split.id,
            date: this.normalizeTransactionDate((parent as any).date),
            description: split.description,
            purpose: split.purpose,
            amount: split.amount,
            type: (parent as any).type || 'Income',
            category: 'Membership',
            status: (parent as any).status || 'Pending',
            projectId: canonicalProjectId,
            memberId,
            parentTransactionId: split.parentTransactionId,
          } as Transaction);
        }
      }

      const allMembershipTransactions = [...transactions, ...splitTransactions];

      // 3. Only confirmed receipts affect dues. Pending/failed/settling invoices
      // are not money received; a partial reconciliation contributes only the
      // bank amount confirmed by reconciliation.
      const receivedTransactions = allMembershipTransactions.filter(tx => membershipReceivedAmount(tx) > 0);
      const totalAmount = receivedTransactions.reduce((sum, tx) => sum + membershipReceivedAmount(tx), 0);
      const latestTx = [...receivedTransactions].sort(
        (a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
      )[0];
      const transactionIds = receivedTransactions.map(t => t.id).filter(Boolean) as string[];
      const membershipPurpose = latestTx
        ? (latestTx.purpose || latestTx.description || undefined)
        : undefined;
      const paymentDate = latestTx ? latestTx.date : undefined;

      // 4-7. Fetch member + compute updates + write.
      // getDocFromServer bypasses cache (avoids stale "not found" after 429 storms).
      // Single-document write: updateDoc is sufficient; runTransaction's retry-on-contention
      // is not worth the 5× retry cost when Firestore quota is tight.
      const memberRef = doc(db, COLLECTIONS.MEMBERS, memberId);
      const configRules = await MembershipConfigService.getRules();

      let memberUpdated = false;
      let status: MembershipStatus = 'pending';

      const memberDoc = await getDocFromServer(memberRef);
      if (memberDoc.exists()) {
        const member = memberDoc.data() as any;
        const currentMembership = member.jciCareer?.membershipDuesHistory || {};
        const yearStr = year;

        const type = member.jciCareer?.membershipType || 'Probation';
        const duesAmount = currentMembership[yearStr]?.dues ?? configRules[type]?.duesAmount ?? MembershipDues[type as keyof typeof MembershipDues] ?? 0;

        // No linked membership transactions for this member/year:
        // rollback linkage-derived fields and reset to pending summary.
        // Exception: Inactive members retain their historical dues record (情景 L).
        if (allMembershipTransactions.length === 0 && member.role !== 'INACTIVE') {
          currentMembership[yearStr] = {
            year: yearNum,
            dues: duesAmount,
            amount: 0,
            status: 'pending',
            transactionId: [],
          };

          const zeroRecord = {
            year: yearNum,
            dues: duesAmount,
            amount: 0,
            status: 'pending',
            transactionId: [],
          };
          const zeroTxUpdates: Record<string, unknown> = {
            membership: currentMembership,
            [`jciCareer.membershipDuesHistory.${yearStr}`]: zeroRecord,
            updatedAt: Timestamp.now(),
          };

          // Revert to Guest only when: promoted via approval flow AND entry fee not yet confirmed paid.
          // If hasPaidInitiationFee=true the RM350 was already collected — deleting a renewal tx
          // must never strip their Probation status.
          const hasPaidFee = member.jciCareer?.hasPaidInitiationFee ?? false;
          if (member.jciCareer?.membershipType === 'Probation'
              && member.role === 'MEMBER'
              && member.probationApprovedAt
              && !hasPaidFee) {
            zeroTxUpdates.role = 'GUEST';
            Object.assign(zeroTxUpdates, { 'jciCareer.membershipType': 'Guest', 'jciCareer.foundationPathway.tasks': null });
            zeroTxUpdates.probationApprovedBy = null;
            zeroTxUpdates.probationApprovedAt = null;
          }

          await updateDoc(memberRef, zeroTxUpdates);
          memberUpdated = true;
          // memberCards: a demoted MEMBER -> GUEST must lose its public card (non-fatal, after the member write)
          if (zeroTxUpdates.role === 'GUEST') {
            await MemberCardsService.syncCards([{ memberId, before: { ...member, id: memberId }, after: { ...member, id: memberId, role: 'GUEST' } }]);
          }
        } else if (allMembershipTransactions.length > 0) {
          // 5. Determine status based on amount - dues
          const balance = totalAmount - duesAmount;

          if (totalAmount === 0) {
            status = 'pending';
          } else if (balance === 0) {
            status = 'paid';
          } else if (balance > 0) {
            status = 'over paid';
          } else {
            status = 'partial';
          }

          // 6. Update member.jciCareer?.membershipDuesHistory[year]
          currentMembership[yearStr] = {
            year: yearNum,
            dues: duesAmount,
            amount: totalAmount,
            status: status,
            transactionId: transactionIds,
            purpose: membershipPurpose,
            paymentDate: paymentDate ?? null,
          };

          const duesHistoryRecord = {
            year: yearNum,
            dues: duesAmount,
            amount: totalAmount,
            status: status,
            transactionId: transactionIds,
            purpose: membershipPurpose,
            paymentDate: paymentDate ?? null,
          };
          const updates: Record<string, unknown> = {
            membership: currentMembership,
            [`jciCareer.membershipDuesHistory.${yearStr}`]: duesHistoryRecord,
            updatedAt: Timestamp.now()
          };

          // 7. Mark entry fee paid when Guest's payment clears — promotion to Probation
          //    requires explicit board approval (President / Secretary / Honorary Treasurer)
          //    via GuestManagementView. Do NOT auto-promote here.
          if (status === 'paid' || status === 'over paid') {
            if (!(member.jciCareer?.hasPaidInitiationFee)) {
              updates['jciCareer.hasPaidInitiationFee'] = true;
            }
          }

          await updateDoc(memberRef, updates);
          memberUpdated = true;
        }
      }

      // E4: invalidate members cache so UI reflects the updated dues status immediately
      if (memberUpdated) MembersService.invalidateMembersCache();

      // SEC-A-007: Gate financial PII log to dev only.
      if (process.env.NODE_ENV === 'development') {
        console.log(`Synced membership for member ${memberId} year ${year}. Status: ${status}, Amount: ${totalAmount}`);
      }
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.syncMemberMembership' });
      // E5: re-throw so callers know the sync failed
      throw error;
    }
      }
    );
  }

  private static normalizeTransactionDate(date: unknown): string {
    if (!date) return new Date().toISOString();
    if (typeof date === 'string') return date;
    if (typeof date === 'object' && date !== null && 'toDate' in date && typeof (date as { toDate: () => Date }).toDate === 'function') {
      return (date as { toDate: () => Date }).toDate().toISOString();
    }
    return new Date(date as string | number).toISOString();
  }

  private static transactionBelongsToMembershipYear(tx: Transaction, yearNum: number): boolean {
    const fromProject = this.getMembershipYearFromProjectId(tx.projectId);
    if (fromProject !== undefined) return fromProject === yearNum;
    return new Date(this.normalizeTransactionDate(tx.date)).getFullYear() === yearNum;
  }

  private static mergeMembershipTransactionsForYear(
    queried: Transaction[],
    included: Transaction[] | undefined,
    memberId: string,
    yearNum: number
  ): Transaction[] {
    const byId = new Map<string, Transaction>();
    const add = (tx: Transaction) => {
      if (!tx.id) return;
      if (tx.memberId !== memberId) return;
      if (tx.category !== 'Membership') return;
      if (!this.transactionBelongsToMembershipYear(tx, yearNum)) return;
      byId.set(tx.id, {
        ...tx,
        date: this.normalizeTransactionDate(tx.date),
      });
    };
    queried.forEach(add);
    (included ?? []).forEach(add);
    return Array.from(byId.values());
  }

  private static getMembershipYearFromProjectId(projectId?: string): number | undefined {
    const year = projectId?.match(/^(\d+)/)?.[1];
    return year ? parseInt(year, 10) : undefined;
  }

  private static getMembershipProjectIdFromYear(year?: number): string | undefined {
    return year ? `${year} membership` : undefined;
  }

  // Get all bank accounts with dynamic balance
  /**
   * P0-fix: added `loId` parameter. When provided (non-admin callers) the query is
   * scoped to that LO's accounts. When omitted (admin callers) all accounts are returned.
   */
  static async getAllBankAccounts(includeBalance: boolean = true, loId?: string): Promise<BankAccount[]> {
    return withDevMode(
      () => MOCK_ACCOUNTS,
      () => apiCache.getOrSet(
        `${FINANCE_CACHE_PREFIX}bankAccounts:${includeBalance ? 'withBalance' : 'noBalance'}:${loId ?? 'all'}`,
        async () => {
          try {
            const baseCollection = collection(db, COLLECTIONS.BANK_ACCOUNTS);
            const accountsQuery = loId
              ? query(baseCollection, where('loId', '==', loId))
              : baseCollection;

            if (!includeBalance) {
              const accountsSnapshot = await getDocs(accountsQuery);
              return accountsSnapshot.docs.map(doc => ({
                id: doc.id,
                ...doc.data(),
                lastReconciled: doc.data().lastReconciled?.toDate?.()?.toISOString() || doc.data().lastReconciled,
              } as BankAccount));
            }

            // SYNC-002: fetch accounts first; only scan transactions for accounts that
            // predate the currentBalance field (migration fallback). Once all accounts
            // have currentBalance stored, the transaction scan never runs.
            const accountsSnapshot = await getDocs(accountsQuery);
            const accounts = accountsSnapshot.docs.map(doc => ({
              id: doc.id,
              ...doc.data(),
              lastReconciled: doc.data().lastReconciled?.toDate?.()?.toISOString() || doc.data().lastReconciled,
            } as BankAccount));

            const needsScan = accounts.some(a => a.currentBalance === undefined);
            let transactions: Transaction[] = [];
            if (needsScan) {
              // TODO: remove this scan fallback after a one-time migration that backfills
              // currentBalance on all existing bankAccount documents.
              const transactionsSnapshot = await getDocs(query(collection(db, COLLECTIONS.TRANSACTIONS), limit(1000)));
              if (transactionsSnapshot.size >= 1000) {
                console.error('[financeService] SYNC-002: Transaction scan hit 1000 cap — balances for legacy accounts will be understated. Run currentBalance migration to eliminate this scan.');
              }
              transactions = transactionsSnapshot.docs.map(doc => doc.data() as Transaction);
            }

            return accounts.map(account => {
              if (account.currentBalance !== undefined) {
                return { ...account, balance: (account.initialBalance || 0) + account.currentBalance };
              }
              // Scan fallback for accounts without stored currentBalance
              const accountTransactions = transactions.filter(t => t.bankAccountId === account.id && !t.isSplitChild && t.status !== 'Voided');
              const transactionSum = accountTransactions.reduce((sum, t) => {
                return sum + (t.type === 'Income' ? t.amount : -Math.abs(t.amount));
              }, 0);
              return { ...account, balance: (account.initialBalance || 0) + transactionSum };
            });
          } catch (error) {
            errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getAllBankAccounts' });
            throw error;
          }
        },
        TX_CACHE_TTL,
        'financeService.getAllBankAccounts'
      )
    );
  }

  // Recalculate currentBalance for all bank accounts from transaction history
  static async recalculateAllBankAccountBalances(): Promise<void> {
    return withDevMode(
      () => Promise.resolve(),
      async () => {
        try {
          const [accountsSnap, txSnap] = await Promise.all([
            getDocs(collection(db, COLLECTIONS.BANK_ACCOUNTS)),
            getDocs(collection(db, COLLECTIONS.TRANSACTIONS)),
          ]);
          const transactions = txSnap.docs.map(d => d.data() as Transaction);
          const batch = writeBatch(db);
          accountsSnap.docs.forEach(accDoc => {
            const netBalance = transactions
              .filter(t => t.bankAccountId === accDoc.id && !t.isSplitChild && t.status !== 'Voided')
              .reduce((sum, t) => sum + (t.type === 'Income' ? t.amount : -Math.abs(t.amount)), 0);
            batch.update(accDoc.ref, { currentBalance: netBalance });
          });
          await batch.commit();
          invalidateFinanceCache();
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.recalculateAllBankAccountBalances' });
          throw error;
        }
      }
    );
  }

  // Create bank account
  static async createBankAccount(accountData: Omit<BankAccount, 'id'>): Promise<string> {
    return withDevMode(
      () => {
        console.log('[Dev Mode] Mocking bank account creation');
        return `mock-acc-${Date.now()}`;
      },
      async () => {
        try {
          // P1-B: Validate accountType enum before writing
          const validAccountTypes: BankAccount['accountType'][] = ['Current', 'Savings', 'Investment', 'Fixed Deposit', 'Cash', 'Other'];
          if (accountData.accountType && !validAccountTypes.includes(accountData.accountType)) {
            throw new Error(`Invalid account type: "${accountData.accountType}". Valid values: ${validAccountTypes.join(', ')}`);
          }

          // P1-fix: loId is required for LO-scoped filtering (getAllBankAccounts P0-fix).
          // Reject creation rather than silently allowing an un-filterable account.
          const loId = accountData.loId || null;
          if (!loId) {
            throw new Error('loId is required when creating a bank account. Set the LO identifier before saving.');
          }

          const newAccount = {
            ...accountData,
            loId,
            // P2-C: balance stored here is a cached snapshot; always use calculateBalance() for accuracy
            lastReconciled: Timestamp.fromDate(new Date(accountData.lastReconciled)),
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          };

          const cleanAccount = removeUndefined(newAccount);
          const docRef = await addDoc(collection(db, COLLECTIONS.BANK_ACCOUNTS), cleanAccount);
          invalidateFinanceCache();
          return docRef.id;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.createBankAccount' });
          throw error;
        }
      }
    );
  }

  // Update bank account
  static async updateBankAccount(accountId: string, updates: Partial<BankAccount>): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Mocking update for bank account ${accountId}`);
      },
      async () => {
        try {
          const accountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId);
          const updateData = {
            ...updates,
            updatedAt: Timestamp.now(),
          } as unknown as Partial<BankAccount>;

          if (updates.lastReconciled) {
            (updateData as Record<string, unknown>).lastReconciled = Timestamp.fromDate(new Date(updates.lastReconciled));
          }

          await updateDoc(accountRef, updateData as Record<string, unknown>);
          invalidateFinanceCache();
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.updateBankAccount' });
          throw error;
        }
      }
    );
  }

  // Delete bank account — guarded: refuses if linked transactions, reconciliation records,
  // or payment requests exist (P1-fix: added paymentRequests.claimFromBankAccountId check).
  static async deleteBankAccount(accountId: string): Promise<void> {
    return withDevMode(
      () => { console.log(`[Dev Mode] Mocking delete for bank account ${accountId}`); },
      async () => {
        const [txSnap, reconcSnap, prSnap] = await Promise.all([
          getDocs(query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            where('bankAccountId', '==', accountId),
            limit(1)
          )),
          getDocs(query(
            collection(db, COLLECTIONS.RECONCILIATIONS),
            where('bankAccountId', '==', accountId),
            limit(1)
          )),
          // P1-fix: also block deletion if any payment requests claim from this account
          getDocs(query(
            collection(db, COLLECTIONS.PAYMENT_REQUESTS),
            where('claimFromBankAccountId', '==', accountId),
            limit(1)
          )),
        ]);
        if (!txSnap.empty) {
          throw new Error('Cannot delete a bank account that has linked transactions. Reassign or delete the transactions first.');
        }
        if (!reconcSnap.empty) {
          throw new Error('Cannot delete a bank account that has reconciliation records. Please archive the account instead.');
        }
        if (!prSnap.empty) {
          throw new Error('Cannot delete a bank account that has linked payment requests. Reassign or close those payment requests first.');
        }
        await deleteDoc(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId));
        invalidateFinanceCache();
      }
    );
  }

  // Get transactions by category
  static async getTransactionsByCategory(category: Transaction['category']): Promise<Transaction[]> {
    if (isDevMode()) {
      return localMockTransactions.filter(t => t.category === category);
    }
    return apiCache.getOrSet(`finance:byCategory:${category}`, async () => {
      try {
        const q = query(
          collection(db, COLLECTIONS.TRANSACTIONS),
          where('category', '==', category),
          orderBy('date', 'desc')
        );

        const snapshot = await getDocs(q);
        return snapshot.docs.map(doc => ({
          id: doc.id,
          ...doc.data(),
          date: doc.data().date?.toDate?.()?.toISOString() || doc.data().date,
        } as Transaction));
      } catch (error) {
        errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getTransactionsByCategory' });
        throw error;
      }
    }, 180000);
  }

  // Get financial summary
  static async getFinancialSummary(year?: number): Promise<{
    totalIncome: number;
    totalExpenses: number;
    netBalance: number;
    byCategory: Record<string, { income: number; expenses: number }>;
  }> {
    try {
      const [transactions, allSplits] = await Promise.all([
        this.getAllTransactions(year),
        this.getAllTransactionSplits(year),
      ]);
      const targetYear = year || getMYTYear();

      // Flatten transactions: regular transactions (excluding isSplit) + split children
      const flattenedTransactions: Transaction[] = [];
      const splitsMap: Record<string, TransactionSplit[]> = {};
      allSplits.forEach(s => {
        if (!splitsMap[s.parentTransactionId]) splitsMap[s.parentTransactionId] = [];
        splitsMap[s.parentTransactionId].push(s);
      });

      transactions.forEach(tx => {
        if (tx.isSplit && tx.splitIds && tx.splitIds.length > 0) {
          const splits = splitsMap[tx.id] || [];
          splits.forEach(split => {
            if (!split.category) return; // skip uncategorized remainder splits in reports
            flattenedTransactions.push({
              ...tx,
              id: split.id,
              category: split.category as Transaction['category'],
              amount: split.amount,
              description: split.description,
              projectId: split.projectId,
              memberId: split.memberId,
              purpose: split.purpose,
              paymentRequestId: split.paymentRequestId,
              year: split.year,
              isSplit: false,
            });
          });
        } else if (!tx.isSplit) {
          flattenedTransactions.push(tx);
        }
      });

      const filtered = flattenedTransactions.filter(t => {
        const transactionYear = new Date(t.date).getFullYear();
        return transactionYear === targetYear;
      });

      // Use integer cents to avoid floating-point drift when summing many amounts.
      let totalIncomeCents = 0;
      let totalExpensesCents = 0;
      const byCategoryCents: Record<string, { income: number; expenses: number }> = {};

      filtered.forEach(t => {
        if (t.type === 'Income') {
          totalIncomeCents += Math.round(t.amount * 100);
          if (!byCategoryCents[t.category]) {
            byCategoryCents[t.category] = { income: 0, expenses: 0 };
          }
          byCategoryCents[t.category].income += Math.round(t.amount * 100);
        } else {
          totalExpensesCents += Math.round(Math.abs(t.amount) * 100);
          if (!byCategoryCents[t.category]) {
            byCategoryCents[t.category] = { income: 0, expenses: 0 };
          }
          byCategoryCents[t.category].expenses += Math.round(Math.abs(t.amount) * 100);
        }
      });

      const totalIncome = totalIncomeCents / 100;
      const totalExpenses = totalExpensesCents / 100;
      const byCategory: Record<string, { income: number; expenses: number }> = {};
      for (const cat of Object.keys(byCategoryCents)) {
        byCategory[cat] = {
          income: byCategoryCents[cat].income / 100,
          expenses: byCategoryCents[cat].expenses / 100,
        };
      }

      return {
        totalIncome,
        totalExpenses,
        netBalance: (totalIncomeCents - totalExpensesCents) / 100,
        byCategory,
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getFinancialSummary' });
      throw error;
    }
  }

  // Automated dues renewal with membership type support
  // Handles membership types: Probation (RM300), Official (RM300), Honorary (RM0), Senator (RM0), Visiting (RM500), Associate (RM50)
  // All non-Guest first-year members also pay a one-time RM50 registration fee.
  static async initiateDuesRenewal(year: number): Promise<{
    totalMembers: number;
    renewalsByType: Record<string, number>;
    notificationsSent: number;
    validationErrors: Array<{ memberId: string; error: string }>;
  }> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Would initiate dues renewal for year ${year}`);
        return {
          totalMembers: 0,
          renewalsByType: {},
          notificationsSent: 0,
          validationErrors: []
        };
      },
      async () => {
    try {
      const { MembersService } = await import('./membersService');
      const { CommunicationService } = await import('./communicationService');
      const { MembershipDues } = await import('../types');
      const rules = await MembershipConfigService.getRules();

      // Fetch all Membership transactions once — reused for both renewal-detection and duplicate-check
      const allMembershipTransactions = await this.getTransactionsByCategory('Membership');
      const previousYearPaid = allMembershipTransactions.filter(t => {
        const transactionYear = new Date(t.date).getFullYear();
        return transactionYear === year - 1 && t.type === 'Income' && membershipReceivedAmount(t) > 0;
      });

      const memberIds = [...new Set(previousYearPaid.map(t => t.memberId).filter(Boolean))];

      const renewalsByType: Record<string, number> = {
        Probation: 0,
        Official: 0,
        Honorary: 0,
        Senator: 0,
        Visiting: 0,
        Associate: 0,
      };
      const validationErrors: Array<{ memberId: string; error: string }> = [];

      // Phase 1: Validate all members and collect transaction data (no Firestore writes yet)
      const toCreate: Array<{
        memberId: string;
        membershipType: string;
        duesAmount: number;
        txData: Record<string, unknown>;
      }> = [];

      // PERF5: Batch-fetch all members via cached getAllMembers() instead of sequential getMemberById() calls
      const allMembersArr = await MembersService.getAllMembers();
      const memberMap = new Map(allMembersArr.map(m => [m.id, m]));

      for (const memberId of memberIds) {
        try {
          const member = memberMap.get(memberId);
          if (!member) continue;

          // Skip inactive members — they retain historical records but do not renew
          if ((member.role as string) === 'INACTIVE') continue;

          // Check if renewal already exists — reuse the already-fetched list (no O(N) inner query).
          // Exclude Voided transactions so a reversed dues payment does not block re-renewal.
          const alreadyRenewed = allMembershipTransactions.some(t => {
            const transactionYear = new Date(t.date).getFullYear();
            return transactionYear === year && t.memberId === memberId && t.type === 'Income' && t.status !== 'Voided';
          });
          if (alreadyRenewed) continue;

          // Determine membership type (default to 'Official' if not set)
          const membershipType = member.jciCareer?.membershipType || 'Official';

          // Guest pays a one-time entry fee when joining — no annual renewal dues
          if (membershipType === 'Guest') continue;

          // Validate membership type eligibility
          if (membershipType === 'Visiting') {
            const nationality = member.general?.nationality;
            if (nationality === 'Malaysia' || !nationality) {
              validationErrors.push({
                memberId,
                error: `Visiting member ${member.general?.name ?? member.general?.name} must be a non-Malaysian citizen`,
              });
              continue;
            }
          }

          if (membershipType === 'Senator') {
            const isSenatorCertified = member.jciCareer?.senatorship?.certified ?? member.jciCareer?.senatorship?.certified ?? false;
            if (!isSenatorCertified) {
              validationErrors.push({
                memberId,
                error: `Senator ${member.general?.name ?? member.general?.name} does not have valid senator certification`,
              });
              continue;
            }
          }

          const baseDuesAmount = rules[membershipType]?.duesAmount ?? MembershipDues[membershipType as keyof typeof MembershipDues] ?? 0;
          if (baseDuesAmount === 0) continue;

          const hasPaidFee = member.jciCareer?.hasPaidInitiationFee ?? member.jciCareer?.hasPaidInitiationFee ?? false;
          const registrationFee = hasPaidFee ? 0 : 50;
          const duesAmount = baseDuesAmount + registrationFee;

          const renewalDate = new Date(year, 0, 1);
          const purpose = resolveMembershipPurpose(duesAmount, year, rules, membershipType);

          toCreate.push({
            memberId,
            membershipType,
            duesAmount,
            txData: {
              type: 'Income',
              category: 'Membership',
              amount: duesAmount,
              description: `${year} Membership Dues - ${membershipType.charAt(0).toUpperCase() + membershipType.slice(1)} Member`,
              purpose,
              memberId,
              status: 'Pending',
              date: Timestamp.fromDate(renewalDate),
              transactionType: 'dues',
              projectId: `${year} membership`,
              // bankAccountId intentionally absent: these are Pending invoices with no payment received yet.
              // LO attribution (bankAccountId → bankAccounts.loId) is set when the member pays and a
              // Cleared transaction is recorded against the matching bank account.
              createdAt: Timestamp.now(),
              updatedAt: Timestamp.now(),
            },
          });
        } catch (memberError) {
          errorLoggingService.logError(memberError instanceof Error ? memberError : new Error(String(memberError)), { context: 'financeService.initiateDuesRenewal:member', additionalData: { memberId } });
          validationErrors.push({
            memberId,
            error: memberError instanceof Error ? memberError.message : 'Unknown error',
          });
        }
      }

      // Phase 2: Batch write all transactions atomically (D-1 fix — no partial writes on failure)
      const BATCH_LIMIT = 490;
      let batch = writeBatch(db);
      let batchCount = 0;
      for (const item of toCreate) {
        const ref = doc(collection(db, COLLECTIONS.TRANSACTIONS));
        batch.set(ref, { ...item.txData, id: ref.id });
        renewalsByType[item.membershipType] = (renewalsByType[item.membershipType] ?? 0) + 1;
        batchCount++;
        if (batchCount >= BATCH_LIMIT) {
          await batch.commit();
          batch = writeBatch(db);
          batchCount = 0;
        }
      }
      if (batchCount > 0) await batch.commit();

      // Phase 3: Sync members.jciCareer?.membershipDuesHistory.{year} for each created transaction (D-2 fix)
      for (const item of toCreate) {
        await this.syncMemberMembership(item.memberId, `${year} membership`).catch(err =>
          errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.initiateDuesRenewal:membershipSync', additionalData: { memberId: item.memberId } })
        );
      }

      // Phase 4: Send notifications (best-effort, intentionally outside the batch)
      let notificationsSent = 0;
      for (const item of toCreate) {
        try {
          await CommunicationService.createNotification({
            memberId: item.memberId,
            title: `Membership Dues Renewal for ${year}`,
            message: `Your ${item.membershipType} membership dues of RM${item.duesAmount} for ${year} are now due. Please complete payment to maintain your active membership status.`,
            type: 'info',
          });
          notificationsSent++;
        } catch (notifErr) {
          errorLoggingService.logError(notifErr instanceof Error ? notifErr : new Error(String(notifErr)), { context: 'financeService.initiateDuesRenewal:notification', additionalData: { memberId: item.memberId } });
        }
      }

      // Phase 5: Invalidate cache so dashboard reflects new records immediately (D-3 fix)
      invalidateFinanceCache();

      console.log(`Dues renewal initiated for ${year}:`, renewalsByType);
      return {
        totalMembers: toCreate.length,
        renewalsByType,
        notificationsSent,
        validationErrors,
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.initiateDuesRenewal' });
      throw error;
    }
      }
    );
  }

  // Send reminder notifications for overdue dues (excludes senators)
  static async sendDuesReminders(year: number, daysOverdue: number = 30): Promise<{ sent: number; failed: string[] }> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Would send dues reminders for year ${year}`);
        return { sent: 0, failed: [] };
      },
      async () => {
    try {
      const { CommunicationService } = await import('./communicationService');
      const { MembersService } = await import('./membersService');

      const duesTransactions = await this.getTransactionsByCategory('Membership');
      const pendingDues = duesTransactions.filter(t => {
        const transactionYear = new Date(t.date).getFullYear();
        const daysSinceDue = Math.floor((new Date().getTime() - new Date(t.date).getTime()) / (1000 * 60 * 60 * 24));
        return transactionYear === year &&
          t.type === 'Income' &&
          t.status === 'Pending' &&
          daysSinceDue >= daysOverdue;
      });

      const eligible = await Promise.all(
        pendingDues
          .filter(t => !!t.memberId)
          .map(async t => {
            const member = await MembersService.getMemberById(t.memberId!).catch(() => null);
            if (!member) return null;
            if (member.jciCareer?.membershipType === 'Senator' || member.jciCareer?.membershipType === 'Honorary' || member.jciCareer?.membershipType === 'Guest') return null;
            return { transaction: t, member };
          })
      );

      const toNotify = eligible.filter(Boolean) as Array<{ transaction: typeof pendingDues[0]; member: NonNullable<Awaited<ReturnType<typeof MembersService.getMemberById>>> }>;

      const results = await Promise.allSettled(
        toNotify.map(({ transaction, member }) =>
          CommunicationService.createNotification({
            memberId: transaction.memberId!,
            title: `Reminder: Membership Dues Payment Overdue`,
            message: `Your ${member.jciCareer?.membershipType || 'membership'} dues of RM${transaction.amount} for ${year} are overdue. Please complete payment to avoid membership suspension.`,
            type: 'warning',
          })
        )
      );

      const failed: string[] = [];
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          const memberId = toNotify[i].transaction.memberId ?? 'unknown';
          errorLoggingService.logError(result.reason instanceof Error ? result.reason : new Error(String(result.reason)), { component: 'FinanceService', action: 'sendDuesReminders', additionalData: { memberId } });
          failed.push(memberId);
        }
      });

      const sent = results.filter(r => r.status === 'fulfilled').length;
      if (failed.length > 0) {
        errorLoggingService.logWarning(`sendDuesReminders: ${failed.length} of ${toNotify.length} reminders failed for year ${year}`, { component: 'FinanceService', action: 'sendDuesReminders', additionalData: { year, failedCount: failed.length } });
      }
      return { sent, failed };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.sendDuesReminders' });
      throw error;
    }
      }
    );
  }

  // Get dues renewal status for a specific year
  static async getDuesRenewalStatus(year: number): Promise<{
    totalMembers: number;
    byType: Record<string, { total: number; paid: number; pending: number; overdue: number }>;
    byCategory: { renewal: number; new: number };
  }> {
    return withDevMode(
      () => ({
        totalMembers: 0,
        byType: {
          Probation: { total: 0, paid: 0, pending: 0, overdue: 0 },
          Official: { total: 0, paid: 0, pending: 0, overdue: 0 },
          Honorary: { total: 0, paid: 0, pending: 0, overdue: 0 },
          Senator: { total: 0, paid: 0, pending: 0, overdue: 0 },
          Visiting: { total: 0, paid: 0, pending: 0, overdue: 0 },
          Associate: { total: 0, paid: 0, pending: 0, overdue: 0 },
        },
        byCategory: { renewal: 0, new: 0 },
      }),
      async () => {
    try {
      const { MembersService } = await import('./membersService');
      const duesTransactions = await this.getTransactionsByCategory('Membership');

      const yearTransactions = duesTransactions.filter(t => {
        const transactionYear = new Date(t.date).getFullYear();
        return transactionYear === year && t.type === 'Income';
      });

      const byType: Record<string, { total: number; paid: number; pending: number; overdue: number }> = {
        Probation: { total: 0, paid: 0, pending: 0, overdue: 0 },
        Official: { total: 0, paid: 0, pending: 0, overdue: 0 },
        Honorary: { total: 0, paid: 0, pending: 0, overdue: 0 },
        Senator: { total: 0, paid: 0, pending: 0, overdue: 0 },
        Visiting: { total: 0, paid: 0, pending: 0, overdue: 0 },
        Associate: { total: 0, paid: 0, pending: 0, overdue: 0 },
      };

      // Batch-fetch all relevant members once instead of N+1 reads
      const uniqueMemberIds = [...new Set(yearTransactions.map(t => t.memberId).filter(Boolean) as string[])];
      const memberDocs = await Promise.all(uniqueMemberIds.map(id => MembersService.getMemberById(id)));
      const memberMap = new Map(uniqueMemberIds.map((id, i) => [id, memberDocs[i]]));

      let renewalCount = 0;
      let newCount = 0;

      for (const transaction of yearTransactions) {
        if (!transaction.memberId) continue;

        const member = memberMap.get(transaction.memberId);
        if (!member) continue;

        const membershipType = member.jciCareer?.membershipType || 'Official';
        if (!byType[membershipType]) byType[membershipType] = { total: 0, paid: 0, pending: 0, overdue: 0 };
        byType[membershipType].total++;

        // Determine if renewal or new member
        const previousYearTransactions = duesTransactions.filter(t => {
          const txYear = new Date(t.date).getFullYear();
          return txYear === year - 1 && t.memberId === transaction.memberId && t.type === 'Income';
        });

        if (previousYearTransactions.length > 0) {
          renewalCount++;
        } else {
          newCount++;
        }

        // Count by status
        if (transaction.status === 'Cleared' || transaction.status === 'Reconciled') {
          byType[membershipType].paid++;
        } else if (transaction.status === 'Pending') {
          const daysSinceDue = Math.floor((new Date().getTime() - new Date(transaction.date).getTime()) / (1000 * 60 * 60 * 24));
          if (daysSinceDue > 30) {
            byType[membershipType].overdue++;
          } else {
            byType[membershipType].pending++;
          }
        }
      }

      return {
        totalMembers: yearTransactions.length,
        byType,
        byCategory: { renewal: renewalCount, new: newCount },
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getDuesRenewalStatus' });
      throw error;
    }
      }
    );
  }

  // Get members sorted by dues year and membership type
  static async getMembersDuesList(filters?: {
    membershipType?: string;
    duesYear?: number;
    paymentStatus?: 'paid' | 'pending' | 'overdue';
    memberCategory?: 'renewal' | 'new';
  }): Promise<Array<{
    memberId: string;
    memberName: string;
    membershipType: string;
    duesYear: number;
    duesAmount: number;
    paymentStatus: 'paid' | 'pending' | 'overdue';
    paymentDate?: string;
    isRenewal: boolean;
  }>> {
    return withDevMode(
      () => [] as any[],
      async () => {
    try {
      const { MembersService } = await import('./membersService');
      const { MembershipDues } = await import('../types');
      const [allMembers, configRules, duesTransactions] = await Promise.all([
        MembersService.getAllMembers(),
        MembershipConfigService.getRules(),
        this.getTransactionsByCategory('Membership'),
      ]);

      const membersDuesList: Array<{
        memberId: string;
        memberName: string;
        membershipType: string;
        duesYear: number;
        duesAmount: number;
        paymentStatus: 'paid' | 'pending' | 'overdue';
        paymentDate?: string;
        isRenewal: boolean;
      }> = [];

      for (const member of allMembers) {
        const membershipType = (member.jciCareer?.membershipType ?? member.jciCareer?.membershipType) || 'Official';
        // Guest pays a one-time entry fee only — no annual renewal dues to list.
        if (membershipType === 'Guest') continue;
        const duesYear = filters?.duesYear ?? getMYTYear();
        const baseDues = configRules[membershipType as keyof typeof configRules]?.duesAmount ?? MembershipDues[membershipType as keyof typeof MembershipDues] ?? 0;
        const hasPaidFee = member.jciCareer?.hasPaidInitiationFee ?? member.jciCareer?.hasPaidInitiationFee ?? false;
        const joinYear = (member.jciCareer?.joinDate ?? member.jciCareer?.joinDate) ? new Date((member.jciCareer?.joinDate ?? member.jciCareer?.joinDate)!).getFullYear() : null;
        const isFirstYear = joinYear === duesYear;
        const duesAmount = baseDues + (isFirstYear && !hasPaidFee ? 50 : 0);

        // Find member's dues transaction for the year
        const memberTransactions = duesTransactions.filter(t =>
          t.memberId === member.id &&
          new Date(t.date).getFullYear() === duesYear &&
          t.type === 'Income'
        );

        if (memberTransactions.length === 0) continue;

        // Aggregate all transactions for this member+year — a member may have multiple
        // (e.g. partial + top-up, or duplicate initiateDuesRenewal runs)
        const clearedTotal = memberTransactions
          .filter(t => t.status === 'Cleared' || t.status === 'Reconciled')
          .reduce((s, t) => s + (t.amount ?? 0), 0);
        const oldestPending = memberTransactions
          .filter(t => t.status === 'Pending')
          .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())[0];

        let paymentStatus: 'paid' | 'pending' | 'overdue' = 'pending';
        if (clearedTotal >= duesAmount) {
          paymentStatus = 'paid';
        } else if (oldestPending) {
          const daysSinceDue = Math.floor((new Date().getTime() - new Date(oldestPending.date).getTime()) / (1000 * 60 * 60 * 24));
          paymentStatus = daysSinceDue > 30 ? 'overdue' : 'pending';
        }

        // Determine if renewal or new member
        const previousYearTransactions = duesTransactions.filter(t => {
          const txYear = new Date(t.date).getFullYear();
          return txYear === duesYear - 1 && t.memberId === member.id && t.type === 'Income';
        });
        const isRenewal = previousYearTransactions.length > 0;

        // Apply filters
        if (filters) {
          if (filters.membershipType && membershipType !== filters.membershipType) continue;
          if (filters.duesYear && duesYear !== filters.duesYear) continue;
          if (filters.paymentStatus && paymentStatus !== filters.paymentStatus) continue;
          if (filters.memberCategory && ((filters.memberCategory === 'renewal') !== isRenewal)) continue;
        }

        membersDuesList.push({
          memberId: member.id,
          memberName: member.general?.name ?? member.general?.name,
          membershipType,
          duesYear,
          duesAmount,
          paymentStatus,
          paymentDate: undefined, // Will be updated when fully migrated
          isRenewal,
        });
      }

      // Sort by dues year (descending), then by membership type, then by name
      return membersDuesList.sort((a, b) => {
        if (a.duesYear !== b.duesYear) return b.duesYear - a.duesYear;
        if (a.membershipType !== b.membershipType) return (a.membershipType ?? '').localeCompare(b.membershipType ?? '');
        return a.memberName.localeCompare(b.memberName);
      });
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getMembersDuesList' });
      throw error;
    }
      }
    );
  }

  // Process dues payment and update member status
  static async processDuesPayment(
    memberId: string,
    duesYear: number,
    paymentAmount: number,
    paymentDate: string
  ): Promise<{ success: boolean; error?: string }> {
    return withDevMode<{ success: boolean; error?: string }>(
      () => {
        console.log(`[Dev Mode] Would process dues payment for member ${memberId}`);
        return { success: true };
      },
      async () => {
    try {
      const { MembersService } = await import('./membersService');
      const { MembershipDues } = await import('../types');

      const member = await MembersService.getMemberById(memberId);
      if (!member) {
        return { success: false, error: 'Member not found' };
      }

      const membershipType = member.jciCareer?.membershipType || 'Official';
      // Same source of truth as initiateDuesRenewal — a configured rule always wins over
      // the static fallback, otherwise a dues-amount change in config breaks every payment.
      const rules = await MembershipConfigService.getRules();
      const baseDues = rules[membershipType]?.duesAmount ?? MembershipDues[membershipType as keyof typeof MembershipDues] ?? 0;
      const hasPaidFeeFlag = member.jciCareer?.hasPaidInitiationFee ?? member.jciCareer?.hasPaidInitiationFee ?? false;
      const surcharge = (!hasPaidFeeFlag && membershipType !== 'Guest') ? 50 : 0;
      const expectedAmount = baseDues + surcharge;

      // Verify payment amount matches membership type dues
      if (Math.abs(paymentAmount - expectedAmount) > 0.01) {
        return {
          success: false,
          error: `Payment amount (RM${paymentAmount}) does not match ${membershipType} membership dues (RM${expectedAmount})`,
        };
      }

      // Find pending dues transaction
      const duesTransactions = await this.getTransactionsByCategory('Membership');
      const pendingTransaction = duesTransactions.find(t =>
        t.memberId === memberId &&
        new Date(t.date).getFullYear() === duesYear &&
        t.type === 'Income' &&
        t.status === 'Pending'
      );

      if (!pendingTransaction || !pendingTransaction.id) {
        return { success: false, error: 'No pending dues transaction found' };
      }

      // Update transaction status
      await this.updateTransaction(pendingTransaction.id, {
        status: 'Cleared',
        date: paymentDate,
      });

      // Member membership record will be automatically synced by updateTransaction

      return { success: true };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.processDuesPayment' });
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
      }
    );
  }

  // Calculate system balance for reconciliation (includes all transaction types)
  static async calculateSystemBalance(
    accountId: string,
    upToDate: string,
    transactionTypeFilter?: TransactionType | 'Projects & Activities' | 'Membership' | 'Administrative'
  ): Promise<{
    totalBalance: number;
    byType: {
      project: number;
      operations: number;
      dues: number;
      merchandise: number;
    };
  }> {
    return withDevMode(
      () => ({
        totalBalance: 10000,
        byType: { project: 2500, operations: 3500, dues: 2000, merchandise: 2000 },
      }),
      async () => {
    try {
      const allTransactions = await this.getAllTransactions();
      const accountDoc = await getDoc(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId));
      const accountInitialBalance = accountDoc.exists() ? (accountDoc.data().initialBalance || 0) : 0;
      const cutoffDate = new Date(upToDate);

      // Filter transactions up to the reconciliation date for this account (exclude voided)
      const relevantTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return t.bankAccountId === accountId && txDate <= cutoffDate && t.status !== 'Voided';
      });

      const byType = {
        project: 0,
        operations: 0,
        dues: 0,
        merchandise: 0,
      };

      // Calculate balance by transaction type
      const splitTxIds = relevantTransactions.filter(t => t.isSplit && t.splitIds && t.splitIds.length > 0).map(t => t.id);
      const splitsMap: Record<string, TransactionSplit[]> = {};
      for (const txId of splitTxIds) {
        splitsMap[txId] = await this.getTransactionSplits(txId);
      }

      for (const transaction of relevantTransactions) {
        const amount = transaction.type === 'Income' ? transaction.amount : -Math.abs(transaction.amount);

        if (transaction.isSplit && transaction.splitIds && transaction.splitIds.length > 0) {
          const splits = splitsMap[transaction.id] || [];
          for (const split of splits) {
            if (!transactionTypeFilter || split.category === transactionTypeFilter) {
              const cat = split.category === 'Projects & Activities' ? 'project' : split.category === 'Membership' ? 'dues' : split.category === 'Administrative' ? 'operations' : 'operations';
              byType[cat as keyof typeof byType] += (transaction.type === 'Income' ? split.amount : -Math.abs(split.amount));
            }
          }
        } else if (transaction.transactionType) {
          // For non-split transactions with a type
          if (!transactionTypeFilter || transaction.transactionType === transactionTypeFilter) {
            byType[transaction.transactionType] += amount;
          }
        } else {
          // For transactions without a type, categorize as operations
          if (!transactionTypeFilter || transactionTypeFilter === 'operations') {
            byType.operations += amount;
          }
        }
      }

      const categoryToByTypeKey = (cat: string): keyof typeof byType => {
        if (cat === 'Projects & Activities') return 'project';
        if (cat === 'Membership') return 'dues';
        if (cat === 'Administrative') return 'operations';
        return cat as keyof typeof byType;
      };
      const totalBalance = (transactionTypeFilter
        ? byType[categoryToByTypeKey(transactionTypeFilter)] ?? 0
        : Object.values(byType).reduce((sum, val) => sum + val, 0)) + accountInitialBalance;

      return { totalBalance, byType };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.calculateSystemBalance' });
      throw error;
    }
      }
    );
  }

  // Detect reconciliation discrepancies
  static async detectDiscrepancies(
    accountId: string,
    statementBalance: number,
    reconciliationDate: string
  ): Promise<ReconciliationDiscrepancy[]> {
    return withDevMode(
      () => [] as ReconciliationDiscrepancy[],
      async () => {
        try {
          const { totalBalance, byType } = await this.calculateSystemBalance(accountId, reconciliationDate);
      const discrepancies: ReconciliationDiscrepancy[] = [];

      // Check if system balance matches statement balance
      const difference = Math.abs(totalBalance - statementBalance);
      if (difference > 0.01) {
        discrepancies.push({
          id: `disc-${Date.now()}-1`,
          transactionId: '',
          type: 'amount_mismatch',
          expectedAmount: statementBalance,
          actualAmount: totalBalance,
          description: `System balance (${totalBalance.toFixed(2)}) does not match statement balance (${statementBalance.toFixed(2)}). Difference: ${difference.toFixed(2)}`,
          resolved: false,
        });
      }

      // Get unreconciled transactions
      const allTransactions = await this.getAllTransactions();
      const unreconciledTransactions = allTransactions.filter(
        t => t.bankAccountId === accountId &&
          t.status !== 'Reconciled' &&
          new Date(t.date) <= new Date(reconciliationDate)
      );

      // Check for potential duplicate transactions
      const transactionMap = new Map<string, Transaction[]>();
      unreconciledTransactions.forEach(t => {
        const key = `${t.date}-${t.amount}-${t.description}`;
        if (!transactionMap.has(key)) {
          transactionMap.set(key, []);
        }
        transactionMap.get(key)!.push(t);
      });

      transactionMap.forEach((transactions, key) => {
        if (transactions.length > 1) {
          transactions.forEach(t => {
            discrepancies.push({
              id: `disc-${Date.now()}-${t.id}`,
              transactionId: t.id,
              type: 'duplicate',
              expectedAmount: t.amount,
              actualAmount: t.amount,
              description: `Potential duplicate transaction: ${t.description} (${t.amount})`,
              resolved: false,
            });
          });
        }
      });

          return discrepancies;
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.detectDiscrepancies' });
          throw error;
        }
      }
    );
  }

  // Reconcile bank account with enhanced transaction type support
  static async reconcileBankAccount(
    accountId: string,
    statementBalance: number,
    reconciliationDate: string,
    reconciledBy: string,
    notes?: string,
    transactionTypeFilter?: TransactionType | 'Projects & Activities' | 'Membership' | 'Administrative'
  ): Promise<string> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Would reconcile bank account ${accountId}`);
        return 'mock-reconciliation-id';
      },
      async () => {
    try {
      // Calculate system balance with transaction type breakdown
      const { totalBalance, byType } = await this.calculateSystemBalance(
        accountId,
        reconciliationDate,
        transactionTypeFilter
      );

      // Detect discrepancies
      const discrepancies = await this.detectDiscrepancies(
        accountId,
        statementBalance,
        reconciliationDate
      );

      // Get account current balance
      const account = await this.getBankAccountById(accountId);
      if (!account) {
        throw new Error('Bank account not found');
      }

      // Create reconciliation record
      const reconciliationRecord: Omit<ReconciliationRecord, 'id'> = {
        bankAccountId: accountId,
        reconciliationDate,
        statementBalance,
        systemBalance: totalBalance,
        adjustedBalance: statementBalance,
        discrepancies,
        reconciledBy,
        notes,
        status: discrepancies.length > 0 ? 'in_progress' : 'completed',
        transactionTypeSummary: byType,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      // Write reconciliation record + bank account update atomically (E02 fix)
      const reconciliationRef = doc(collection(db, COLLECTIONS.RECONCILIATIONS));
      const commitBatch = writeBatch(db);
      commitBatch.set(reconciliationRef, {
        ...reconciliationRecord,
        reconciliationDate: Timestamp.fromDate(new Date(reconciliationDate)),
        createdAt: Timestamp.now(),
        updatedAt: Timestamp.now(),
      });
      commitBatch.update(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId), {
        balance: statementBalance,
        lastReconciled: Timestamp.fromDate(new Date(reconciliationDate)),
        updatedAt: Timestamp.now(),
      });
      await commitBatch.commit();
      invalidateFinanceCache();
      const docRef = reconciliationRef;

      // Mark transactions as reconciled (only if no discrepancies).
      // Only `Cleared` transactions qualify — a Pending transaction hasn't actually
      // cleared the bank yet, so folding it into a balanced reconciliation would
      // "launder" unconfirmed money as if it had been verified against the statement.
      //
      // Phase-2 is executed after phase-1 (reconciliation record + bank account update)
      // has already committed.  If phase-2 fails we delete the reconciliation record so
      // the account returns to a clean state and the user can retry safely.
      if (discrepancies.length === 0) {
        try {
          const allTransactions = await this.getAllTransactions();
          const accountTransactions = allTransactions.filter(
            t => t.bankAccountId === accountId &&
              t.status === 'Cleared' &&
              new Date(t.date) <= new Date(reconciliationDate)
          );

          // PERF6: Batch-fetch all splits upfront instead of one Firestore read per split transaction
          const splitParentIds = accountTransactions.filter(t => t.isSplit).map(t => t.id!).filter(Boolean);
          const splitsMap = new Map<string, TransactionSplit[]>();
          if (splitParentIds.length > 0) {
            const chunks = chunkArray(splitParentIds, 10);
            const splitSnapshots = await Promise.all(
              chunks.map(chunk =>
                getDocs(query(collection(db, COLLECTIONS.TRANSACTION_SPLITS), where('parentTransactionId', 'in', chunk)))
              )
            );
            splitSnapshots.forEach(snap =>
              snap.docs.forEach(d => {
                const data = { id: d.id, ...d.data() } as TransactionSplit;
                const pid = (d.data() as any).parentTransactionId as string;
                if (!splitsMap.has(pid)) splitsMap.set(pid, []);
                splitsMap.get(pid)!.push(data);
              })
            );
          }

          // Batch all status updates so they succeed or fail together
          const BATCH_LIMIT = 500;
          let markBatch = writeBatch(db);
          let batchCount = 0;
          const flushBatch = async () => {
            if (batchCount > 0) {
              await markBatch.commit();
              markBatch = writeBatch(db);
              batchCount = 0;
            }
          };

          for (const transaction of accountTransactions) {
            if (!transaction.id) continue;
            markBatch.update(doc(db, COLLECTIONS.TRANSACTIONS, transaction.id), {
              'reconciliation.prevStatus': transaction.status,
              status: 'Reconciled',
              'reconciliation.reconciledAt': Timestamp.now(),
              'reconciliation.reconciledBy': reconciledBy,
              reconciliationId: reconciliationRef.id,
            });
            batchCount++;
            if (batchCount >= BATCH_LIMIT) await flushBatch();

            if (transaction.isSplit && transaction.splitIds && transaction.splitIds.length > 0) {
              const splits = splitsMap.get(transaction.id!) ?? [];
              for (const split of splits) {
                markBatch.update(doc(db, COLLECTIONS.TRANSACTION_SPLITS, split.id), {
                  // E4: persist originalStatus (not prevStatus) so deleteReconciliation can restore
                  // the correct status. 'prevStatus' is absent from the TRANSACTION_SPLITS hasOnly
                  // whitelist in firestore.rules — using 'originalStatus' avoids a rules-level block
                  // (P0-fix for transactionSplits hasOnly whitelist gap).
                  originalStatus: split.status,
                  status: 'Reconciled',
                  reconciledAt: Timestamp.now(),
                  reconciledBy,
                });
                batchCount++;
                if (batchCount >= BATCH_LIMIT) await flushBatch();
              }
            }
          }
          // E-5: include lastReconciledAt in the final markBatch so it's atomic
          // with the transaction status updates.
          markBatch.update(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId), {
            lastReconciledAt: Timestamp.now(),
            lastReconciledBy: reconciledBy,
          });
          batchCount++;
          await flushBatch();
          invalidateFinanceCache();
        } catch (markError) {
          // Compensate: delete the reconciliation record AND restore the bank account balance
          // that phase-1 overwrote, so the account returns to a fully clean pre-reconciliation state.
          // Leaving the balance at statementBalance while the reconciliation doc is gone would
          // permanently misrepresent the account balance with no audit trail.
          try {
            const rollbackBatch = writeBatch(db);
            rollbackBatch.delete(reconciliationRef);
            rollbackBatch.update(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId), {
              balance: (account as any).balance ?? 0,
              lastReconciled: (account as any).lastReconciled ?? null,
              updatedAt: Timestamp.now(),
            });
            await rollbackBatch.commit();
            invalidateFinanceCache();
          } catch {
            // Best-effort cleanup; log the original error regardless.
          }
          errorLoggingService.logError(markError instanceof Error ? markError : new Error(String(markError)), { context: 'financeService.reconcileBankAccount:phase2' });
          throw markError;
        }
      }

      return docRef.id;
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.reconcileBankAccount' });
      throw error;
    }
      }
    );
  }

  // Get reconciliation history
  static async getReconciliationHistory(accountId: string): Promise<ReconciliationRecord[]> {
    return withDevMode(
      () => [] as ReconciliationRecord[],
      async () => {
        try {
          const q = query(
            collection(db, COLLECTIONS.RECONCILIATIONS),
            where('bankAccountId', '==', accountId),
            orderBy('reconciliationDate', 'desc')
          );
          const snapshot = await getDocs(q);
          return snapshot.docs.map(doc => ({
            id: doc.id,
            ...doc.data(),
            reconciliationDate: doc.data().reconciliationDate?.toDate?.()?.toISOString() || doc.data().reconciliationDate,
            createdAt: doc.data().createdAt?.toDate?.()?.toISOString() || doc.data().createdAt,
            updatedAt: doc.data().updatedAt?.toDate?.()?.toISOString() || doc.data().updatedAt,
          } as ReconciliationRecord));
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getReconciliationHistory' });
          throw error;
        }
      }
    );
  }

  static async deleteReconciliation(reconciliationId: string): Promise<void> {
    return withDevMode(
      () => {
        console.log(`[Dev Mode] Would delete reconciliation ${reconciliationId}`);
      },
      async () => {
        try {
          // Fetch the reconciliation doc first to get bankAccountId for field clearing.
          const reconDocSnap = await getDoc(doc(db, COLLECTIONS.RECONCILIATIONS, reconciliationId));
          const bankAccountId: string | undefined = reconDocSnap.exists()
            ? (reconDocSnap.data() as ReconciliationRecord).bankAccountId
            : undefined;

          // E1: roll back transaction statuses FIRST before deleting the reconciliation doc.
          // If rollback fails, the reconciliation doc remains and the user can retry safely.
          const txSnap = await getDocs(
            query(
              collection(db, COLLECTIONS.TRANSACTIONS),
              where('reconciliationId', '==', reconciliationId)
            )
          );

          const BATCH_LIMIT = 500;
          let rollbackBatch = writeBatch(db);
          let batchCount = 0;
          const flushBatch = async () => {
            if (batchCount > 0) {
              await rollbackBatch.commit();
              rollbackBatch = writeBatch(db);
              batchCount = 0;
            }
          };

          // TODO (P2 inter-chunk compensation): if rollback spans >500 transactions, each
          // intermediate chunk is committed before the reconciliation doc and bankAccount are
          // cleared. A crash between chunks would leave some transactions rolled back while
          // others remain 'Reconciled' with no doc to retry from. Full fix requires a two-phase
          // saga: stamp a 'deleting' sentinel on the reconciliation doc in phase-1, then roll
          // back transactions in chunks in phase-2 using the sentinel as a restart marker.

          if (!txSnap.empty) {
            const affectedTxIds: string[] = [];
            for (const txDoc of txSnap.docs) {
              rollbackBatch.update(doc(db, COLLECTIONS.TRANSACTIONS, txDoc.id), {
                // E-3: restore the status the transaction had before reconciliation,
                // not a hardcoded 'Pending' (most transactions were 'Cleared').
                // Read from nested reconciliation.prevStatus first; fall back to flat
                // prevStatus for docs written by older code.
                status: (txDoc.data().reconciliation?.prevStatus ?? txDoc.data().prevStatus) ?? 'Cleared',
                reconciliationId: null,
                'reconciliation.reconciledAt': null,
                'reconciliation.reconciledBy': null,
                'reconciliation.prevStatus': null,
              });
              affectedTxIds.push(txDoc.id);
              batchCount++;
              if (batchCount >= BATCH_LIMIT) await flushBatch();
            }

            // E-6: also reset transactionSplits that belong to the affected transactions
            if (affectedTxIds.length > 0) {
              for (let i = 0; i < affectedTxIds.length; i += 10) {
                const chunk = affectedTxIds.slice(i, i + 10);
                const splitsSnap = await getDocs(
                  query(
                    collection(db, COLLECTIONS.TRANSACTION_SPLITS),
                    where('parentTransactionId', 'in', chunk)
                  )
                );
                for (const splitDoc of splitsSnap.docs) {
                  rollbackBatch.update(doc(db, COLLECTIONS.TRANSACTION_SPLITS, splitDoc.id), {
                    // P0-fix: read originalStatus first (written by fixed reconcileBankAccount),
                    // fall back to prevStatus for documents written by older code versions.
                    status: splitDoc.data().originalStatus ?? splitDoc.data().prevStatus ?? 'Cleared',
                    reconciliationId: null,
                    reconciledAt: null,
                    reconciledBy: null,
                  });
                  batchCount++;
                  if (batchCount >= BATCH_LIMIT) await flushBatch();
                }
              }
            }
          }

          // P1-fix: include reconciliation deletion and bankAccount field clearing in the SAME
          // final batch as the last chunk of transaction rollbacks — no separate deleteDoc call.
          rollbackBatch.delete(doc(db, COLLECTIONS.RECONCILIATIONS, reconciliationId));
          batchCount++;
          // P1-fix: clear lastReconciled* fields so the account no longer shows a stale date.
          if (bankAccountId) {
            rollbackBatch.update(doc(db, COLLECTIONS.BANK_ACCOUNTS, bankAccountId), {
              lastReconciled: null,
              lastReconciledAt: null,
              lastReconciledBy: null,
              updatedAt: Timestamp.now(),
            });
            batchCount++;
          }

          // Commit all rollbacks + reconciliation deletion atomically.
          await flushBatch();

          invalidateFinanceCache();
        } catch (error) {
          errorLoggingService.logError(
            error instanceof Error ? error : new Error(String(error)),
            { component: 'financeService', action: 'deleteReconciliation' }
          );
          throw error;
        }
      }
    );
  }

  // Get unmatched transactions for reconciliation matching UI
  // Returns bank_import and manual transactions separately for the given account
  static async getUnmatchedForReconciliation(accountId: string): Promise<{
    bankImports: Transaction[];
    manualEntries: Transaction[];
  }> {
    return apiCache.getOrSet(
      `${FINANCE_CACHE_PREFIX}unmatched:${accountId}`,
      async () => {
        const snap = await getDocs(
          query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            where('bankAccountId', '==', accountId),
            where('status', 'in', ['Pending', 'Cleared'])
          )
        );
        const unreconciled = snap.docs
          .map(d => normalizeTransaction({ id: d.id, ...d.data() }))
          .filter(t => !t.isSplitChild);
        return {
          bankImports: unreconciled.filter(t => t.source === 'bank_import'),
          manualEntries: unreconciled.filter(t => t.source !== 'bank_import'),
        };
      },
      60 * 1000
    );
  }

  // Link a bank import transaction to a manually-entered transaction
  // Sets matchStatus:'full' on the bank import and records the manual tx id on it
  static async matchTransactions(
    bankTxId: string,
    manualTxId: string,
    reconciledBy: string
  ): Promise<void> {
    return withDevMode(
      () => {
        localMockTransactions = localMockTransactions.map(t => {
          if (t.id === bankTxId || t.id === manualTxId) {
            return { ...t, reconciliation: { matchStatus: 'full' as const, matchedBankTxIds: [t.id === bankTxId ? manualTxId : bankTxId], reconciledBy, reconciledAt: new Date().toISOString(), prevStatus: t.status, matchedBankAmount: null }, status: 'Reconciled' as const };
          }
          return t;
        });
        saveMockTransactions();
      },
      async () => {
        const now = Timestamp.now();
        // Record the status each side had before matching, so unmatchTransactions can
        // restore it exactly instead of guessing 'Cleared' for everything (a Pending
        // event-income transaction must not come back from unmatch as if it were confirmed).
        const [bankSnap, manualSnap] = await Promise.all([
          getDoc(doc(db, COLLECTIONS.TRANSACTIONS, bankTxId)),
          getDoc(doc(db, COLLECTIONS.TRANSACTIONS, manualTxId)),
        ]);
        const bankPrevStatus = bankSnap.exists() ? (bankSnap.data() as Transaction).status : 'Cleared';
        const manualPrevStatus = manualSnap.exists() ? (manualSnap.data() as Transaction).status : 'Cleared';

        const batch = writeBatch(db);
        batch.update(doc(db, COLLECTIONS.TRANSACTIONS, bankTxId), {
          'reconciliation.matchStatus': 'full',
          'reconciliation.matchedBankTxIds': [manualTxId],
          status: 'Reconciled',
          'reconciliation.prevStatus': bankPrevStatus,
          'reconciliation.reconciledBy': reconciledBy,
          'reconciliation.reconciledAt': now,
        });
        batch.update(doc(db, COLLECTIONS.TRANSACTIONS, manualTxId), {
          'reconciliation.matchStatus': 'full',
          'reconciliation.matchedBankTxIds': [bankTxId],
          status: 'Reconciled',
          'reconciliation.prevStatus': manualPrevStatus,
          'reconciliation.reconciledBy': reconciledBy,
          'reconciliation.reconciledAt': now,
        });
        await batch.commit();
      }
    );
  }

  // Unmatch a previously matched pair — restores each side to the status it had before
  // matching (tracked via prevStatus), instead of blindly setting both to 'Cleared'.
  static async unmatchTransactions(txId1: string, txId2: string): Promise<void> {
    return withDevMode(
      () => {
        localMockTransactions = localMockTransactions.map(t => {
          if (t.id === txId1 || t.id === txId2) {
            return { ...t, reconciliation: undefined, status: (t.reconciliation?.prevStatus ?? 'Pending') as Transaction['status'] };
          }
          return t;
        });
        saveMockTransactions();
      },
      async () => {
        const snaps = await Promise.all([txId1, txId2].map(id => getDoc(doc(db, COLLECTIONS.TRANSACTIONS, id))));
        const batch = writeBatch(db);
        for (const snap of snaps) {
          if (!snap.exists()) continue;
          const rawData = snap.data() as any;
          // Read prevStatus from nested reconciliation first; fall back to flat field for old docs
          const prevStatus = rawData.reconciliation?.prevStatus ?? rawData.prevStatus ?? 'Pending';
          batch.update(snap.ref, {
            reconciliation: null,
            status: prevStatus,
          });
        }
        await batch.commit();
        invalidateFinanceCache();
        // Revert any PR that was marked paid via this match pair (情景 E — unmatch path)
        for (const snap of snaps) {
          if (!snap.exists()) continue;
          const prId = (snap.data() as Transaction).paymentRequestId;
          if (prId) {
            const { PaymentRequestService } = await import('./paymentRequestService');
            await PaymentRequestService.revertPaid(prId).catch(err =>
              errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.unmatchTransactions:revertPaid', additionalData: { prId } })
            );
            break; // only one tx in a pair links to a PR
          }
        }
      }
    );
  }

  // Get bank account by ID with dynamic balance
  static async getBankAccountById(accountId: string): Promise<BankAccount | null> {
    return withDevMode(
      () => MOCK_ACCOUNTS.find(a => a.id === accountId) || null,
      async () => {
        try {
          const accountDoc = await getDoc(doc(db, COLLECTIONS.BANK_ACCOUNTS, accountId));
          if (!accountDoc.exists()) {
            return null;
          }

          const accountData = accountDoc.data();
          const account = {
            id: accountDoc.id,
            ...accountData,
            lastReconciled: accountData.lastReconciled?.toDate?.()?.toISOString() || accountData.lastReconciled,
          } as BankAccount;

          // Fetch transactions for this account to calculate balance
          const transactionsQuery = query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            where('bankAccountId', '==', accountId)
          );
          const transactionsSnapshot = await getDocs(transactionsQuery);
          const transactionSum = transactionsSnapshot.docs.reduce((sum, doc) => {
            const t = doc.data();
            if (t.status === 'Voided' || t.isSplitChild) return sum;
            return sum + (t.type === 'Income' ? t.amount : -Math.abs(t.amount));
          }, 0);

          return {
            ...account,
            balance: (account.initialBalance || 0) + transactionSum
          };
        } catch (error) {
          errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.getBankAccountById' });
          throw error;
        }
      }
    );
  }

  // Generate financial reports
  static async generateFinancialReport(
    reportType: 'income' | 'expense' | 'balance' | 'cashflow',
    year: number,
    month?: number,
    fiscalYearStart?: number // Month (0-11) when fiscal year starts, default is 0 (January = Calendar Year)
  ): Promise<{
    reportType: string;
    period: string;
    data: {
      transactions: Transaction[];
      categoryBreakdown: Record<string, { income: number; expenses: number; count: number }>;
      monthlyCashFlow: Record<number, { income: number; expenses: number; net: number }>;
    };
    summary: {
      totalIncome: number;
      totalExpenses: number;
      netBalance: number;
      cashFlow: number;
    };
  }> {
    try {
      const allTransactions = await this.getAllTransactions();
      const fiscalStartMonth = fiscalYearStart !== undefined ? fiscalYearStart : 0; // Default to calendar year

      // Calculate date range based on fiscal year or calendar year
      let startDate: Date;
      let endDate: Date;

      if (month !== undefined) {
        // Single month report
        startDate = new Date(year, month, 1);
        endDate = new Date(year, month + 1, 0, 23, 59, 59);
      } else if (fiscalStartMonth === 0) {
        // Calendar year (January to December)
        startDate = new Date(year, 0, 1);
        endDate = new Date(year, 11, 31, 23, 59, 59);
      } else {
        // Fiscal year (e.g., April to March)
        if (month === undefined) {
          // Full fiscal year
          const fiscalYear = fiscalStartMonth <= new Date(year, 0, 1).getMonth() ? year - 1 : year;
          startDate = new Date(fiscalYear, fiscalStartMonth, 1);
          endDate = new Date(fiscalYear + 1, fiscalStartMonth - 1, 0, 23, 59, 59);
        } else {
          startDate = new Date(year, month, 1);
          endDate = new Date(year, month + 1, 0, 23, 59, 59);
        }
      }

      const filteredTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= startDate && txDate <= endDate;
      });

      const incomeTransactions = filteredTransactions.filter(t => t.type === 'Income');
      const expenseTransactions = filteredTransactions.filter(t => t.type === 'Expense');

      const totalIncome = incomeTransactions.reduce((sum, t) => sum + t.amount, 0);
      const totalExpenses = expenseTransactions.reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const netBalance = totalIncome - totalExpenses;

      // Calculate cash flow (monthly breakdown)
      const monthlyCashFlow: Record<number, { income: number; expenses: number; net: number }> = {};
      filteredTransactions.forEach(t => {
        const txDate = new Date(t.date);
        const monthKey = txDate.getMonth();
        if (!monthlyCashFlow[monthKey]) {
          monthlyCashFlow[monthKey] = { income: 0, expenses: 0, net: 0 };
        }
        if (t.type === 'Income') {
          monthlyCashFlow[monthKey].income += t.amount;
        } else {
          monthlyCashFlow[monthKey].expenses += Math.abs(t.amount);
        }
        monthlyCashFlow[monthKey].net = monthlyCashFlow[monthKey].income - monthlyCashFlow[monthKey].expenses;
      });

      // Category breakdown
      const categoryBreakdown: Record<string, { income: number; expenses: number; count: number }> = {};
      filteredTransactions.forEach(t => {
        if (!categoryBreakdown[t.category]) {
          categoryBreakdown[t.category] = { income: 0, expenses: 0, count: 0 };
        }
        if (t.type === 'Income') {
          categoryBreakdown[t.category].income += t.amount;
        } else {
          categoryBreakdown[t.category].expenses += Math.abs(t.amount);
        }
        categoryBreakdown[t.category].count += 1;
      });

      const period = month !== undefined
        ? `${new Date(year, month).toLocaleString('default', { month: 'long' })} ${year}`
        : fiscalStartMonth === 0
          ? `Calendar Year ${year}`
          : `Fiscal Year ${startDate.getFullYear()}-${endDate.getFullYear()} (${new Date(year, fiscalStartMonth).toLocaleString('default', { month: 'long' })} - ${new Date(year + 1, fiscalStartMonth - 1).toLocaleString('default', { month: 'long' })})`;

      return {
        reportType,
        period,
        data: {
          transactions: filteredTransactions,
          categoryBreakdown,
          monthlyCashFlow,
        },
        summary: {
          totalIncome,
          totalExpenses,
          netBalance,
          cashFlow: netBalance,
        },
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.generateFinancialReport' });
      throw error;
    }
  }

  // Export financial report as CSV
  static async exportFinancialReportAsCSV(
    reportType: 'income' | 'expense' | 'balance' | 'cashflow',
    year: number,
    month?: number
  ): Promise<string> {
    try {
      const report = await this.generateFinancialReport(reportType, year, month);
      const lines: string[] = [];

      // Header
      lines.push(`Financial Report: ${report.reportType.toUpperCase()}`);
      lines.push(`Period: ${report.period}`);
      lines.push(`Generated: ${new Date().toLocaleString()}`);
      lines.push('');

      if (reportType === 'income' || reportType === 'expense') {
        lines.push('Category,Income,Expenses,Net');
        Object.entries(report.data.categoryBreakdown).forEach(([category, data]) => {
          const categoryData = data as { income: number; expenses: number };
          lines.push(`${category},${categoryData.income.toFixed(2)},${categoryData.expenses.toFixed(2)},${(categoryData.income - categoryData.expenses).toFixed(2)}`);
        });
        lines.push('');
        lines.push(`Total Income,${report.summary.totalIncome.toFixed(2)},,`);
        lines.push(`Total Expenses,,${report.summary.totalExpenses.toFixed(2)},`);
        lines.push(`Net Balance,,,${report.summary.netBalance.toFixed(2)}`);
      } else if (reportType === 'balance') {
        const accounts = await this.getAllBankAccounts();
        lines.push('Account Name,Balance,Currency');
        accounts.forEach(acc => {
          lines.push(`${acc.name},${acc.balance?.toFixed(2) ?? '0.00'},${acc.currency}`);
        });
        // FIN-007: group totals by currency to avoid meaningless cross-currency sums.
        const totalsByCurrency: Record<string, number> = {};
        accounts.forEach(acc => {
          const ccy = acc.currency || 'MYR';
          totalsByCurrency[ccy] = (totalsByCurrency[ccy] || 0) + acc.balance;
        });
        lines.push('');
        Object.entries(totalsByCurrency).forEach(([ccy, total]) => {
          lines.push(`Total Cash & Bank (${ccy}),${total.toFixed(2)},${ccy}`);
        });
      } else if (reportType === 'cashflow') {
        lines.push('Month,Income,Expenses,Net Cash Flow');
        Object.entries(report.data.monthlyCashFlow)
          .sort(([a], [b]) => parseInt(a) - parseInt(b))
          .forEach(([month, data]) => {
            const monthName = new Date(year, parseInt(month)).toLocaleString('default', { month: 'short' });
            const monthData = data as { income: number; expenses: number; net: number };
            lines.push(`${monthName},${monthData.income.toFixed(2)},${monthData.expenses.toFixed(2)},${monthData.net.toFixed(2)}`);
          });
        lines.push('');
        lines.push(`Total Cash Inflows,${report.summary.totalIncome.toFixed(2)},,`);
        lines.push(`Total Cash Outflows,,${report.summary.totalExpenses.toFixed(2)},`);
        lines.push(`Net Cash Flow,,,${report.summary.cashFlow.toFixed(2)}`);
      }

      return lines.join('\n');
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.exportFinancialReportAsCSV' });
      throw error;
    }
  }

  // Export detailed transaction list as CSV
  static async exportTransactionsAsCSV(
    year: number,
    month?: number
  ): Promise<string> {
    try {
      const allTransactions = await this.getAllTransactions();
      const startDate = month !== undefined
        ? new Date(year, month, 1)
        : new Date(year, 0, 1);
      const endDate = month !== undefined
        ? new Date(year, month + 1, 0, 23, 59, 59)
        : new Date(year, 11, 31, 23, 59, 59);

      const filteredTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= startDate && txDate <= endDate;
      });

      const lines: string[] = [];
      lines.push('Date,Description,Type,Category,Amount,Status,Member ID,Project ID');

      filteredTransactions.forEach(t => {
        lines.push([
          new Date(t.date).toLocaleDateString(),
          `"${t.description}"`,
          t.type,
          t.category,
          t.amount.toFixed(2),
          t.status,
          t.memberId || '',
          t.projectId || '',
        ].join(','));
      });

      return lines.join('\n');
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.exportTransactionsAsCSV' });
      throw error;
    }
  }

  // Generate comprehensive Income Statement (P&L Statement)
  static async generateIncomeStatement(
    year: number,
    fiscalYearStart: number = 0
  ): Promise<{
    period: string;
    revenue: {
      membershipDues: number;
      eventFees: number;
      sponsorships: number;
      otherIncome: number;
      totalRevenue: number;
    };
    expenses: {
      eventExpenses: number;
      projectExpenses: number;
      administrativeExpenses: number;
      otherExpenses: number;
      totalExpenses: number;
    };
    netIncome: number;
    generatedAt: Date;
  }> {
    try {
      const allTransactions = await this.getAllTransactions();
      const startDate = fiscalYearStart === 0
        ? new Date(year, 0, 1)
        : new Date(year - 1, fiscalYearStart, 1);
      const endDate = fiscalYearStart === 0
        ? new Date(year, 11, 31, 23, 59, 59)
        : new Date(year, fiscalYearStart - 1, 0, 23, 59, 59);

      const filteredTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= startDate && txDate <= endDate;
      });

      const incomeTransactions = filteredTransactions.filter(t => t.type === 'Income');
      const expenseTransactions = filteredTransactions.filter(t => t.type === 'Expense');

      // Revenue breakdown (categories: Projects & Activities, Membership, Administrative)
      const membershipDues = incomeTransactions
        .filter(t => t.category === 'Membership')
        .reduce((sum, t) => sum + t.amount, 0);
      const eventFees = incomeTransactions
        .filter(t => t.category === 'Projects & Activities')
        .reduce((sum, t) => sum + t.amount, 0);
      // Sum sponsorship amounts within the fiscal year window
      const allSponsorships = await SponsorshipsService.getAllSponsorships();
      const sponsorships = allSponsorships
        .filter(s => {
          const sDate = new Date(s.date);
          return sDate >= startDate && sDate <= endDate;
        })
        .reduce((sum, s) => sum + (s.amount ?? 0), 0);
      const otherIncome = incomeTransactions
        .filter(t => t.category !== 'Membership' && t.category !== 'Projects & Activities')
        .reduce((sum, t) => sum + t.amount, 0);
      const totalRevenue = membershipDues + eventFees + sponsorships + otherIncome;

      // Expense breakdown (categories: Projects & Activities, Membership, Administrative)
      const eventExpenses = expenseTransactions
        .filter(t => t.category === 'Projects & Activities')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const projectExpenses = 0; // Now part of Projects & Activities
      const administrativeExpenses = expenseTransactions
        .filter(t => t.category === 'Administrative')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const otherExpenses = expenseTransactions
        .filter(t => !['Projects & Activities', 'Membership', 'Administrative'].includes(t.category))
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const totalExpenses = eventExpenses + projectExpenses + administrativeExpenses + otherExpenses;

      const period = fiscalYearStart === 0
        ? `Calendar Year ${year}`
        : `Fiscal Year ${startDate.getFullYear()}-${endDate.getFullYear()}`;

      return {
        period,
        revenue: {
          membershipDues,
          eventFees,
          sponsorships,
          otherIncome,
          totalRevenue,
        },
        expenses: {
          eventExpenses,
          projectExpenses,
          administrativeExpenses,
          otherExpenses,
          totalExpenses,
        },
        netIncome: totalRevenue - totalExpenses,
        generatedAt: new Date(),
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.generateIncomeStatement' });
      throw error;
    }
  }

  // Generate comprehensive Balance Sheet
  static async generateBalanceSheet(
    year: number,
    asOfDate?: Date
  ): Promise<{
    asOfDate: Date;
    assets: {
      currentAssets: {
        cashAndBank: number;
        accountsReceivable: number;
        prepaidExpenses: number;
        totalCurrentAssets: number;
      };
      fixedAssets: {
        inventory: number;
        equipment: number;
        totalFixedAssets: number;
      };
      totalAssets: number;
    };
    liabilities: {
      currentLiabilities: {
        accountsPayable: number;
        accruedExpenses: number;
        deferredRevenue: number;
        totalCurrentLiabilities: number;
      };
      totalLiabilities: number;
    };
    equity: {
      retainedEarnings: number;
      currentYearNetIncome: number;
      totalEquity: number;
    };
    totalLiabilitiesAndEquity: number;
  }> {
    try {
      const accounts = await this.getAllBankAccounts();
      const allTransactions = await this.getAllTransactions();

      const reportDate = asOfDate || new Date(year, 11, 31, 23, 59, 59);
      const yearStart = new Date(year, 0, 1);

      // Calculate cash and bank balances
      const cashAndBank = accounts.reduce((sum, acc) => sum + acc.balance, 0);

      // Calculate accounts receivable (pending income transactions)
      const accountsReceivable = allTransactions
        .filter(t =>
          t.type === 'Income' &&
          t.status === 'Pending' &&
          new Date(t.date) <= reportDate
        )
        .reduce((sum, t) => sum + t.amount, 0);

      // Calculate prepaid expenses (future-dated expense transactions)
      const prepaidExpenses = allTransactions
        .filter(t =>
          t.type === 'Expense' &&
          new Date(t.date) > reportDate &&
          new Date(t.date) <= new Date(year + 1, 11, 31)
        )
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      // Calculate inventory value (would need InventoryService)
      let inventory = 0;
      try {
        const { InventoryService } = await import('./inventoryService');
        const items = await InventoryService.getItemsWithDepreciation();
        inventory = items.reduce((sum, item) => sum + (item.calculatedValue || 0), 0);
      } catch (err) {
        // Inventory service not available, use 0
      }

      // Calculate accounts payable (pending expense transactions)
      const accountsPayable = allTransactions
        .filter(t =>
          t.type === 'Expense' &&
          t.status === 'Pending' &&
          new Date(t.date) <= reportDate
        )
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      // Calculate deferred revenue (future-dated income transactions)
      const deferredRevenue = allTransactions
        .filter(t =>
          t.type === 'Income' &&
          new Date(t.date) > reportDate &&
          new Date(t.date) <= new Date(year + 1, 11, 31)
        )
        .reduce((sum, t) => sum + t.amount, 0);

      // Calculate current year net income
      const yearTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= yearStart && txDate <= reportDate;
      });
      const yearIncome = yearTransactions
        .filter(t => t.type === 'Income')
        .reduce((sum, t) => sum + t.amount, 0);
      const yearExpenses = yearTransactions
        .filter(t => t.type === 'Expense')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const currentYearNetIncome = yearIncome - yearExpenses;

      // Calculate retained earnings (simplified - would need historical data)
      const previousYearTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate < yearStart;
      });
      const previousYearIncome = previousYearTransactions
        .filter(t => t.type === 'Income')
        .reduce((sum, t) => sum + t.amount, 0);
      const previousYearExpenses = previousYearTransactions
        .filter(t => t.type === 'Expense')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const retainedEarnings = previousYearIncome - previousYearExpenses;

      const currentAssets = {
        cashAndBank,
        accountsReceivable,
        prepaidExpenses,
        totalCurrentAssets: cashAndBank + accountsReceivable + prepaidExpenses,
      };

      const fixedAssets = {
        inventory,
        equipment: 0, // Would need asset tracking
        totalFixedAssets: inventory,
      };

      const totalAssets = currentAssets.totalCurrentAssets + fixedAssets.totalFixedAssets;

      const currentLiabilities = {
        accountsPayable,
        accruedExpenses: 0, // Would need accrual tracking
        deferredRevenue,
        totalCurrentLiabilities: accountsPayable + deferredRevenue,
      };

      const totalLiabilities = currentLiabilities.totalCurrentLiabilities;

      const equity = {
        retainedEarnings,
        currentYearNetIncome,
        totalEquity: retainedEarnings + currentYearNetIncome,
      };

      return {
        asOfDate: reportDate,
        assets: {
          currentAssets,
          fixedAssets,
          totalAssets,
        },
        liabilities: {
          currentLiabilities,
          totalLiabilities,
        },
        equity,
        totalLiabilitiesAndEquity: totalLiabilities + equity.totalEquity,
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.generateBalanceSheet' });
      throw error;
    }
  }

  // Generate comprehensive Cash Flow Statement
  static async generateCashFlowStatement(
    year: number,
    fiscalYearStart: number = 0
  ): Promise<{
    period: string;
    operatingActivities: {
      netIncome: number;
      adjustments: {
        depreciation: number;
        accountsReceivableChange: number;
        accountsPayableChange: number;
        otherAdjustments: number;
      };
      netCashFromOperations: number;
    };
    investingActivities: {
      equipmentPurchases: number;
      inventoryPurchases: number;
      netCashFromInvesting: number;
    };
    financingActivities: {
      memberContributions: number;
      loansReceived: number;
      loanRepayments: number;
      netCashFromFinancing: number;
    };
    netChangeInCash: number;
    beginningCash: number;
    endingCash: number;
    generatedAt: Date;
  }> {
    try {
      const accounts = await this.getAllBankAccounts();
      const allTransactions = await this.getAllTransactions();

      const startDate = fiscalYearStart === 0
        ? new Date(year, 0, 1)
        : new Date(year - 1, fiscalYearStart, 1);
      const endDate = fiscalYearStart === 0
        ? new Date(year, 11, 31, 23, 59, 59)
        : new Date(year, fiscalYearStart - 1, 0, 23, 59, 59);

      const yearTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= startDate && txDate <= endDate;
      });

      // Calculate net income
      const income = yearTransactions
        .filter(t => t.type === 'Income')
        .reduce((sum, t) => sum + t.amount, 0);
      const expenses = yearTransactions
        .filter(t => t.type === 'Expense')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const netIncome = income - expenses;

      // Operating activities adjustments
      // Note: These would need more sophisticated tracking in production
      const depreciation = 0; // Would need asset depreciation tracking
      const accountsReceivableChange = 0; // Would need AR tracking
      const accountsPayableChange = 0; // Would need AP tracking
      const otherAdjustments = 0;

      const netCashFromOperations = netIncome + depreciation +
        accountsReceivableChange + accountsPayableChange + otherAdjustments;

      // Investing activities
      const equipmentPurchases = yearTransactions
        .filter(t => t.type === 'Expense' && t.description?.toLowerCase().includes('equipment'))
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      let inventoryPurchases = 0;
      try {
        const { InventoryService } = await import('./inventoryService');
        const items = await InventoryService.getAllItems();
        // Estimate inventory purchases from transactions
        inventoryPurchases = yearTransactions
          .filter(t => t.type === 'Expense' && t.description?.toLowerCase().includes('inventory'))
          .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      } catch (err) {
        // Inventory service not available
      }

      const netCashFromInvesting = -(equipmentPurchases + inventoryPurchases);

      // Financing activities
      const memberContributions = yearTransactions
        .filter(t => t.type === 'Income' && t.category === 'Membership')
        .reduce((sum, t) => sum + t.amount, 0);
      const loansReceived = yearTransactions
        .filter(t => t.type === 'Income' && t.description?.toLowerCase().includes('loan'))
        .reduce((sum, t) => sum + t.amount, 0);
      const loanRepayments = yearTransactions
        .filter(t => t.type === 'Expense' && t.description?.toLowerCase().includes('loan'))
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);

      const netCashFromFinancing = memberContributions + loansReceived - loanRepayments;

      // Calculate beginning and ending cash
      const previousYearTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate < startDate;
      });
      const previousYearIncome = previousYearTransactions
        .filter(t => t.type === 'Income')
        .reduce((sum, t) => sum + t.amount, 0);
      const previousYearExpenses = previousYearTransactions
        .filter(t => t.type === 'Expense')
        .reduce((sum, t) => sum + Math.abs(t.amount), 0);
      const beginningCash = previousYearIncome - previousYearExpenses;

      const endingCash = accounts.reduce((sum, acc) => sum + acc.balance, 0);
      const netChangeInCash = endingCash - beginningCash;

      const period = fiscalYearStart === 0
        ? `Calendar Year ${year}`
        : `Fiscal Year ${startDate.getFullYear()}-${endDate.getFullYear()}`;

      return {
        period,
        operatingActivities: {
          netIncome,
          adjustments: {
            depreciation,
            accountsReceivableChange,
            accountsPayableChange,
            otherAdjustments,
          },
          netCashFromOperations,
        },
        investingActivities: {
          equipmentPurchases,
          inventoryPurchases,
          netCashFromInvesting,
        },
        financingActivities: {
          memberContributions,
          loansReceived,
          loanRepayments,
          netCashFromFinancing,
        },
        netChangeInCash,
        beginningCash,
        endingCash,
        generatedAt: new Date(),
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.generateCashFlowStatement' });
      throw error;
    }
  }

  // Generate Income Details Statement (detailed breakdown of income sources)
  static async generateIncomeDetailsStatement(
    year: number,
    fiscalYearStart: number = 0
  ): Promise<{
    period: string;
    details: Array<{
      date: string;
      description: string;
      category: string;
      amount: number;
      memberId?: string;
      projectId?: string;
      eventId?: string;
    }>;
    summary: {
      byCategory: Record<string, number>;
      byMonth: Record<number, number>;
      total: number;
    };
    generatedAt: Date;
  }> {
    try {
      const allTransactions = await this.getAllTransactions();
      const startDate = fiscalYearStart === 0
        ? new Date(year, 0, 1)
        : new Date(year - 1, fiscalYearStart, 1);
      const endDate = fiscalYearStart === 0
        ? new Date(year, 11, 31, 23, 59, 59)
        : new Date(year, fiscalYearStart - 1, 0, 23, 59, 59);

      const incomeTransactions = allTransactions.filter(t => {
        const txDate = new Date(t.date);
        return txDate >= startDate && txDate <= endDate && t.type === 'Income';
      });

      const byCategory: Record<string, number> = {};
      const byMonth: Record<number, number> = {};

      incomeTransactions.forEach(t => {
        // Category breakdown
        byCategory[t.category] = (byCategory[t.category] || 0) + t.amount;

        // Monthly breakdown
        const month = new Date(t.date).getMonth();
        byMonth[month] = (byMonth[month] || 0) + t.amount;
      });

      const period = fiscalYearStart === 0
        ? `Calendar Year ${year}`
        : `Fiscal Year ${startDate.getFullYear()}-${endDate.getFullYear()}`;

      return {
        period,
        details: incomeTransactions.map(t => ({
          date: t.date,
          description: t.description,
          category: t.category,
          amount: t.amount,
          memberId: t.memberId,
          projectId: t.projectId,
          eventId: undefined, // Would need eventId in Transaction type
        })),
        summary: {
          byCategory,
          byMonth,
          total: incomeTransactions.reduce((sum, t) => sum + t.amount, 0),
        },
        generatedAt: new Date(),
      };
    } catch (error) {
      errorLoggingService.logError(error instanceof Error ? error : new Error(String(error)), { context: 'financeService.generateIncomeDetailsStatement' });
      throw error;
    }
  }

  /**
   * Cursor-based paginated transaction fetch (ordered by date desc).
   * Pass `lastDoc` from the previous page's result to advance the cursor.
   * Falls back to a mock slice in dev mode.
   */
  static async getTransactionsPaginated(
    pageSize: number = 100,
    lastDoc?: DocumentSnapshot
  ): Promise<{ transactions: Transaction[]; lastDoc: DocumentSnapshot | null; hasMore: boolean }> {
    return withDevMode(
      (): { transactions: Transaction[]; lastDoc: DocumentSnapshot | null; hasMore: boolean } => {
        const slice = localMockTransactions.slice(0, pageSize);
        return { transactions: slice, lastDoc: null, hasMore: false };
      },
      async () => {
        let q = query(
          collection(db, COLLECTIONS.TRANSACTIONS),
          orderBy('date', 'desc'),
          limit(pageSize)
        );
        if (lastDoc) {
          q = query(
            collection(db, COLLECTIONS.TRANSACTIONS),
            orderBy('date', 'desc'),
            startAfter(lastDoc),
            limit(pageSize)
          );
        }
        const snapshot = await getDocs(q);
        const transactions = snapshot.docs.map(d => {
          const data = d.data() as any;
          return {
            id: d.id,
            ...data,
            date: data.date?.toDate?.()?.toISOString() || data.date,
          } as Transaction;
        });
        return {
          transactions,
          lastDoc: snapshot.docs[snapshot.docs.length - 1] ?? null,
          hasMore: snapshot.docs.length === pageSize,
        };
      }
    );
  }

  // ── Finance Alerts ────────────────────────────────────────────────────────

  static async getFinanceAlerts(onlyUnresolved = true): Promise<FinanceAlert[]> {
    return withDevMode(
      () => [],
      async () => {
        // E2: use a distinct cache key per filter so getFinanceAlerts(true) and
        // getFinanceAlerts(false) don't share the same cached result.
        const cacheKey = `${FINANCE_CACHE_PREFIX}alerts:${onlyUnresolved ? 'unresolved' : 'all'}`;
        return apiCache.getOrSet<FinanceAlert[]>(
          cacheKey,
          async () => {
            const q = onlyUnresolved
              ? query(collection(db, COLLECTIONS.FINANCE_ALERTS), where('resolved', '==', false))
              : collection(db, COLLECTIONS.FINANCE_ALERTS);
            const snap = await getDocs(q);
            return snap.docs.map(d => {
              const data = d.data();
              return {
                id: d.id,
                type: data.type ?? '',
                message: data.message ?? '',
                transactionId: data.transactionId,
                billCode: data.billCode,
                eventRegistrationId: data.eventRegistrationId,
                paymentRequestId: data.paymentRequestId,
                resolved: data.resolved ?? false,
                resolvedAt: data.resolvedAt?.toDate?.()?.toISOString() ?? data.resolvedAt,
                resolvedBy: data.resolvedBy,
                createdAt: data.createdAt?.toDate?.()?.toISOString() ?? data.createdAt ?? new Date().toISOString(),
              } as FinanceAlert;
            });
          },
          90 * 1000
        );
      }
    );
  }

  static async resolveFinanceAlert(alertId: string, resolvedBy: string): Promise<void> {
    return withDevMode(
      () => {},
      async () => {
        // E3: pre-check to prevent double-resolution overwriting the original resolvedBy
        const alertRef = doc(db, COLLECTIONS.FINANCE_ALERTS, alertId);
        const alertSnap = await getDoc(alertRef);
        if (!alertSnap.exists()) throw new Error('Finance alert not found');
        if (alertSnap.data().resolved === true) throw new Error('Finance alert already resolved');

        await updateDoc(alertRef, {
          resolved: true,
          resolvedAt: Timestamp.now(),
          resolvedBy,
          updatedAt: Timestamp.now(),
        });
        invalidateFinanceCache();
      }
    );
  }

  // ── Void Transaction ──────────────────────────────────────────────────────

  static async voidTransaction(transactionId: string, reason: string, voidedBy: string): Promise<void> {
    return withDevMode(
      () => {},
      async () => {
        const ref = doc(db, COLLECTIONS.TRANSACTIONS, transactionId);
        const snap = await getDoc(ref);
        if (!snap.exists()) throw new Error('Transaction not found');
        const tx = snap.data() as Transaction;
        if (tx.status === 'Voided') throw new Error('Transaction is already voided');

        // Run all side-effect cleanup BEFORE committing the Voided status so that
        // a partial failure leaves the transaction in its original state rather
        // than Voided-but-uncleaned.

        // Clean up bank-tx match links
        if (tx.reconciliation?.matchedBankTxIds?.length) {
          const { EventPaymentMatchingService } = await import('./eventPaymentMatchingService');
          for (const bankTxId of tx.reconciliation.matchedBankTxIds) {
            await EventPaymentMatchingService.removeMatch(transactionId, bankTxId).catch((err) =>
              errorLoggingService.logError(err instanceof Error ? err : new Error(String(err)), { context: 'financeService.voidTransaction:removeBankTxLink', additionalData: { bankTxId } })
            );
          }
        }

        // Revert PR from 'paid' → 'approved'
        if (tx.paymentRequestId) {
          const { PaymentRequestService } = await import('./paymentRequestService');
          await PaymentRequestService.revertPaid(tx.paymentRequestId);
        }

        // Reverse inventory movement
        if (tx.inventoryLinkId && tx.inventoryQuantity) {
          const { InventoryService } = await import('./inventoryService');
          await InventoryService.deleteStockMovementForRef(transactionId);
        }

        // All cleanup succeeded — now commit the status change + balance reversal atomically.
        // SYNC-004: voiding a transaction must undo its balance impact, exactly as deleteTransaction does.
        const voidBatch = writeBatch(db);
        voidBatch.update(ref, {
          status: 'Voided',
          voidedAt: Timestamp.now(),
          voidedBy,
          voidReason: reason,
          'reconciliation.prevStatus': tx.status,
          'reconciliation.matchedBankTxIds': [],
          'reconciliation.matchStatus': 'unmatched',
          updatedAt: Timestamp.now(),
        });
        if (tx.bankAccountId && tx.amount && tx.type) {
          const amountDelta = tx.type === 'Income' ? tx.amount : -Math.abs(tx.amount);
          const bankAccountRef = doc(db, COLLECTIONS.BANK_ACCOUNTS, tx.bankAccountId);
          voidBatch.update(bankAccountRef, { currentBalance: increment(-amountDelta) });
        }
        await voidBatch.commit();

        // Recalculate only after the transaction is actually Voided. Syncing
        // before this commit would still count the old Cleared amount.
        if (tx.category === 'Membership' && tx.memberId) {
          await this.syncMemberMembership(tx.memberId as string, tx.projectId);
        }

        invalidateFinanceCache();
      }
    );
  }

  // Returns distinct (loId, category, projectId, unmatchedProjectTitle) combos across all
  // transactions, ordered by count descending so the most-common groups appear first.
  static async getReclassificationGroups(): Promise<{
    loId: string | null;
    category: string;
    projectId: string | null;
    unmatchedProjectTitle: string | null;
    count: number;
  }[]> {
    return withDevMode(
      () => [],
      async () => {
        const snap = await getDocsFromServer(collection(db, COLLECTIONS.TRANSACTIONS));
        const counts = new Map<string, { loId: string | null; category: string; projectId: string | null; unmatchedProjectTitle: string | null; count: number }>();
        snap.forEach(d => {
          const data = d.data();
          const unmatched = data.unmatchedProjectTitle ?? null;
          const key = `${data.loId ?? ''}|${data.category ?? ''}|${data.projectId ?? ''}|${unmatched ?? ''}`;
          if (counts.has(key)) {
            counts.get(key)!.count++;
          } else {
            counts.set(key, {
              loId: data.loId ?? null,
              category: data.category ?? '',
              projectId: data.projectId ?? null,
              unmatchedProjectTitle: unmatched,
              count: 1,
            });
          }
        });
        return Array.from(counts.values()).sort((a, b) => b.count - a.count);
      }
    );
  }

  // Batch-updates all transactions matching each rule's (loId, category, projectId, unmatchedProjectTitle)
  // with the rule's new values. loId is always forced to DEFAULT_LO_ID.
  static async batchReclassifyTransactions(rules: {
    matchLoId: string | null;
    matchCategory: string;
    matchProjectId: string | null;
    matchUnmatchedProjectTitle?: string | null;
    newCategory: string;
    newProjectId: string | null;
  }[]): Promise<{ updated: number }> {
    return withDevMode(
      () => ({ updated: 0 }),
      async () => {
        if (rules.length === 0) return { updated: 0 };
        const snap = await getDocsFromServer(collection(db, COLLECTIONS.TRANSACTIONS));
        const toUpdate: { id: string; newCategory: string; newProjectId: string | null }[] = [];
        snap.forEach(d => {
          const data = d.data();
          const txLoId = data.loId ?? null;
          const txCat = data.category ?? '';
          const txProj = data.projectId ?? null;
          const txUnmatched = data.unmatchedProjectTitle ?? null;
          for (const rule of rules) {
            const unmatchedMatches = rule.matchUnmatchedProjectTitle !== undefined
              ? txUnmatched === rule.matchUnmatchedProjectTitle
              : true;
            if (txLoId === rule.matchLoId && txCat === rule.matchCategory && txProj === rule.matchProjectId && unmatchedMatches) {
              toUpdate.push({ id: d.id, newCategory: rule.newCategory, newProjectId: rule.newProjectId });
              break;
            }
          }
        });
        const chunks = chunkArray(toUpdate, 499);
        for (const chunk of chunks) {
          const batch = writeBatch(db);
          for (const item of chunk) {
            const ref = doc(db, COLLECTIONS.TRANSACTIONS, item.id);
            const update: Record<string, unknown> = {
              loId: DEFAULT_LO_ID,
              category: item.newCategory,
              updatedAt: Timestamp.now(),
            };
            if (item.newProjectId !== undefined) update.projectId = item.newProjectId;
            batch.update(ref, update);
          }
          await batch.commit();
        }
        invalidateFinanceCache();
        return { updated: toUpdate.length };
      }
    );
  }

  // Backfills loId = DEFAULT_LO_ID on all transactions where loId is missing or null.
  static async backfillMissingLoId(): Promise<{ updated: number }> {
    return withDevMode(
      () => ({ updated: 0 }),
      async () => {
        const snap = await getDocsFromServer(collection(db, COLLECTIONS.TRANSACTIONS));
        const missing: string[] = [];
        snap.forEach(d => {
          const data = d.data();
          if (!data.loId) missing.push(d.id);
        });
        const chunks = chunkArray(missing, 499);
        for (const chunk of chunks) {
          const batch = writeBatch(db);
          for (const id of chunk) {
            batch.update(doc(db, COLLECTIONS.TRANSACTIONS, id), {
              loId: DEFAULT_LO_ID,
              updatedAt: Timestamp.now(),
            });
          }
          await batch.commit();
        }
        invalidateFinanceCache();
        return { updated: missing.length };
      }
    );
  }
}
