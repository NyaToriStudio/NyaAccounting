import { findAndMergeParsedEvent } from '../domain/autoMerge';
import { getCategoryDefinition } from '../domain/categories';
import { findMerchantCategory } from '../domain/merchantMemory';
import { formatMoneyMinor } from '../domain/money';
import { paymentChannelLabel } from '../domain/paymentChannels';
import { findRecurringExpenseMatch } from '../domain/recurring';
import { getAutoCaptureSettings } from '../domain/settings';
import type {
  DomainDataset,
  ParsedPaymentEvent,
  Transaction,
} from '../domain/types';

export interface AutoCaptureBatchOptions {
  nowIso?: string;
  createId?: () => string;
  /** Optional converter used to estimate foreign currency amounts. */
  convertForeignMinor?: (
    amountMinor: number,
    fromCurrency: string,
    toCurrency: string,
  ) => { convertedAmountMinor: number; exchangeRate: number } | null;
}

export interface AutoCaptureBatchResult {
  nextDataset: DomainDataset;
  changed: boolean;
  undoneIds: string[];
  created: Transaction[];
  updated: Transaction[];
  skippedEventIds: string[];
}

function defaultCreateId(): string {
  return `tx_auto_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function hasFingerprint(
  transactions: readonly Transaction[],
  fingerprint: string,
): boolean {
  return transactions.some(
    (tx) =>
      tx.sourceFingerprint === fingerprint ||
      (Array.isArray(tx.mergedSourceFingerprints) &&
        tx.mergedSourceFingerprints.includes(fingerprint)),
  );
}

export function applyAutoCaptureBatch(
  current: DomainDataset,
  parsedEvents: readonly ParsedPaymentEvent[],
  pendingUndoIds: readonly string[],
  options: AutoCaptureBatchOptions = {},
): AutoCaptureBatchResult {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const createId = options.createId ?? defaultCreateId;
  const autoSettings = getAutoCaptureSettings(current.settings);
  const defaultCurrency = current.settings.currency;

  const undoSet = new Set(pendingUndoIds.filter(Boolean));
  let transactions = [...current.transactions];
  const undoneIds: string[] = [];
  let changed = false;

  if (undoSet.size > 0) {
    transactions = transactions.filter((tx) => {
      if (undoSet.has(tx.id)) {
        undoneIds.push(tx.id);
        changed = true;
        return false;
      }
      return true;
    });
  }

  const created: Transaction[] = [];
  const updated: Transaction[] = [];
  const skippedEventIds: string[] = [];

  for (const parsed of parsedEvents) {
    // Only track real spending & refunds; skip internal transfers/repayments/investments.
    if (parsed.kind !== 'expense' && parsed.kind !== 'refund') {
      skippedEventIds.push(parsed.eventId);
      continue;
    }

    if (hasFingerprint(transactions, parsed.fingerprint)) {
      skippedEventIds.push(parsed.eventId);
      continue;
    }

    const merged = findAndMergeParsedEvent(parsed, transactions, nowIso, {
      estimateConvertedMinor: options.convertForeignMinor
        ? (amountMinor, fromCurrency, toCurrency) =>
            options.convertForeignMinor?.(amountMinor, fromCurrency, toCurrency)
              ?.convertedAmountMinor ?? null
        : undefined,
    });
    if (merged) {
      let mergedTx = merged.updated;
      if (!mergedTx.recurringExpenseId && mergedTx.kind === 'expense') {
        const recurring = findRecurringExpenseMatch(
          {
            amountMinor: mergedTx.amountMinor,
            currency: mergedTx.currency,
            convertedAmountMinor: mergedTx.convertedAmountMinor,
            convertedCurrency: mergedTx.convertedCurrency,
            merchant: mergedTx.merchant,
            description: mergedTx.description,
          },
          current.recurringExpenses,
        );
        if (recurring) {
          mergedTx = {
            ...mergedTx,
            recurringExpenseId: recurring.id,
            categoryId: recurring.categoryId,
            ...(recurring.subcategoryId
              ? { subcategoryId: recurring.subcategoryId }
              : {}),
          };
        }
      }
      transactions[merged.index] = mergedTx;
      updated.push(mergedTx);
      changed = true;
      continue;
    }

    const estimatedConversion =
      autoSettings.autoEstimateForeignCurrency &&
      parsed.currency !== defaultCurrency &&
      options.convertForeignMinor
        ? options.convertForeignMinor(
            parsed.amountMinor,
            parsed.currency,
            defaultCurrency,
          )
        : null;

    const recurringMatch =
      parsed.kind === 'expense'
        ? findRecurringExpenseMatch(
            {
              amountMinor: parsed.amountMinor,
              currency: parsed.currency,
              convertedAmountMinor: estimatedConversion?.convertedAmountMinor,
              convertedCurrency: estimatedConversion ? defaultCurrency : undefined,
              merchant: parsed.merchant,
              description: parsed.description,
            },
            current.recurringExpenses,
          )
        : null;

    const memorizedCategory = findMerchantCategory(
      parsed.merchant,
      current.merchantMemory,
    );

    const categoryId =
      recurringMatch?.categoryId ??
      memorizedCategory?.categoryId ??
      current.settings.defaultCategoryId;
    const subcategoryId =
      recurringMatch?.subcategoryId ?? memorizedCategory?.subcategoryId;

    let tx: Transaction = {
      schemaVersion: 1,
      id: createId(),
      kind: parsed.kind,
      status: 'confirmed',
      amountMinor: parsed.amountMinor,
      currency: parsed.currency,
      date: parsed.date,
      time: parsed.time,
      merchant: parsed.merchant,
      ...(parsed.description ? { description: parsed.description } : {}),
      categoryId,
      ...(subcategoryId ? { subcategoryId } : {}),
      paymentChannel: parsed.paymentChannel,
      ...(parsed.fundingInstrument
        ? { fundingInstrument: parsed.fundingInstrument }
        : {}),
      ...(recurringMatch ? { recurringExpenseId: recurringMatch.id } : {}),
      tags: [],
      source: parsed.source,
      sourceFingerprint: parsed.fingerprint,
      autoCaptured: true,
      createdAt: nowIso,
      updatedAt: nowIso,
      confirmedAt: nowIso,
    };

    if (estimatedConversion) {
      tx = {
        ...tx,
        convertedCurrency: defaultCurrency,
        convertedAmountMinor: estimatedConversion.convertedAmountMinor,
        exchangeRate: estimatedConversion.exchangeRate,
        conversionSource: 'estimated',
        conversionUpdatedAt: nowIso,
      };
    }

    const effectiveDefaultMinor =
      tx.currency === defaultCurrency
        ? tx.amountMinor
        : tx.convertedCurrency === defaultCurrency
          ? tx.convertedAmountMinor
          : undefined;
    const exceedsThreshold =
      typeof autoSettings.largeExpenseReviewThresholdMinor === 'number' &&
      effectiveDefaultMinor !== undefined &&
      effectiveDefaultMinor >= autoSettings.largeExpenseReviewThresholdMinor;

    if (
      autoSettings.autoPostMode === 'review_all' ||
      exceedsThreshold ||
      parsed.confidence < 0.7
    ) {
      tx = { ...tx, needsReview: true };
    }

    transactions = [tx, ...transactions];
    created.push(tx);
    changed = true;
  }

  return {
    nextDataset: changed ? { ...current, transactions } : current,
    changed,
    undoneIds,
    created,
    updated,
    skippedEventIds,
  };
}

export function formatAutoCapturedNotification(
  transaction: Transaction,
  dataset: DomainDataset,
): { title: string; body: string } {
  const category = getCategoryDefinition(
    transaction.categoryId,
    dataset.settings.categories,
  );
  const amount = formatMoneyMinor(transaction.amountMinor, transaction.currency);
  const prefix = transaction.kind === 'refund' ? '已记退款' : '已记';
  const title = `${prefix} ${category?.shortLabel ?? '支出'} ${amount}`;
  const channel = paymentChannelLabel(
    transaction.paymentChannel,
    dataset.settings.paymentChannels,
  );
  const instrument = transaction.fundingInstrument?.last4
    ? `${transaction.fundingInstrument.issuer ?? ''}(${transaction.fundingInstrument.last4})`
    : transaction.fundingInstrument?.issuer;
  const converted =
    transaction.convertedCurrency &&
    typeof transaction.convertedAmountMinor === 'number'
      ? `≈${formatMoneyMinor(transaction.convertedAmountMinor, transaction.convertedCurrency)}${transaction.conversionSource === 'estimated' ? ' 估' : ''}`
      : null;
  const body = [
    transaction.merchant,
    instrument ? `${channel} · ${instrument}` : channel,
    converted,
  ]
    .filter(Boolean)
    .join(' · ');
  return { title, body };
}
