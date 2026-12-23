import {
  findAndMergeParsedEvent,
  findSplitOrderMatch,
  toEpochSeconds,
} from '../domain/autoMerge';
import { getCategoryDefinition, isCategoryId } from '../domain/categories';
import {
  findMerchantCategory,
  isPlaceholderMerchantName,
} from '../domain/merchantMemory';
import { formatMoneyMinor } from '../domain/money';
import { paymentChannelLabel } from '../domain/paymentChannels';
import {
  findRecurringExpenseMatch,
  findRecurringExpenseMatchByMerchant,
} from '../domain/recurring';
import { getAutoCaptureSettings } from '../domain/settings';
import { getTransactionLocalTime } from '../domain/transactions';
import type {
  CurrencyCode,
  DomainDataset,
  ParsedPaymentEvent,
  PaymentChannel,
  Transaction,
  TransactionKind,
} from '../domain/types';

export interface PaymentSuppression {
  kind: TransactionKind;
  amountMinor: number;
  currency: CurrencyCode;
  paymentChannel: PaymentChannel;
  epochSec: number;
  consumedBackend?: boolean;
  consumedFrontend?: boolean;
}

const SUPPRESSION_TTL_SEC = 15 * 60;
const SUPPRESSION_MATCH_WINDOW_SEC = 10 * 60;
const RETRO_ROLLBACK_WINDOW_SEC = 10 * 60;
const RETRO_EXPLICIT_TIME_ROLLBACK_WINDOW_SEC = 15 * 60;
const NON_EXPENSE_MERCHANT_HINT_PATTERN =
  /余额宝|余利宝|零钱通|基金|理财|定投|转账|还款|ETF|QDII|LOF|FOF|蚂蚁财富|理财通/i;

export interface AutoCaptureBatchOptions {
  nowIso?: string;
  createId?: () => string;
  /** Short-lived suppression tokens from recent non-expense events (e.g. fund DCA). */
  suppressions?: readonly PaymentSuppression[];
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
  /** Auto-captured placeholder expenses retroactively removed (e.g. matched to a fund DCA notice). */
  revertedIds: string[];
  created: Transaction[];
  updated: Transaction[];
  skippedEventIds: string[];
  /** Updated active suppression tokens to carry across consecutive batches. */
  suppressions: PaymentSuppression[];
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

function isCompatibleSuppressionChannel(
  a: PaymentChannel,
  b: PaymentChannel,
): boolean {
  if (a === b) return true;
  return (
    (a === 'bank_app' && (b === 'alipay' || b === 'wechat_pay')) ||
    (b === 'bank_app' && (a === 'alipay' || a === 'wechat_pay'))
  );
}

export function applyAutoCaptureBatch(
  current: DomainDataset,
  parsedEvents: readonly ParsedPaymentEvent[],
  pendingUndoIds: readonly string[],
  options: AutoCaptureBatchOptions = {},
): AutoCaptureBatchResult {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const nowSec = Math.floor(Date.parse(nowIso) / 1000);
  const createId = options.createId ?? defaultCreateId;
  const autoSettings = getAutoCaptureSettings(current.settings);
  const defaultCurrency = current.settings.currency;

  const undoSet = new Set(pendingUndoIds.filter(Boolean));
  let transactions = [...current.transactions];
  const undoneIds: string[] = [];
  const revertedIds: string[] = [];
  let changed = false;

  const activeSuppressions: PaymentSuppression[] = (options.suppressions ?? [])
    .filter((item) => Number.isFinite(item.epochSec) && nowSec - item.epochSec <= SUPPRESSION_TTL_SEC)
    .map((item) => ({ ...item }));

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

  let created: Transaction[] = [];
  const updated: Transaction[] = [];
  const skippedEventIds: string[] = [];

  for (const parsed of parsedEvents) {
    const parsedSec = toEpochSeconds(parsed.date, parsed.time);

    // Only track real spending & refunds; skip internal transfers/repayments/investments,
    // and retroactively revert / forward-suppress matching companion placeholder deductions.
    if (parsed.kind !== 'expense' && parsed.kind !== 'refund') {
      if (
        parsed.kind === 'investment' ||
        parsed.kind === 'transfer' ||
        parsed.kind === 'repayment'
      ) {
        if (
          parsed.isFundConfirmation &&
          parsed.originalPurchaseDate &&
          parsed.confirmedTotalMinor
        ) {
          // T+1/T+2 fund confirmation: revert a redacted same-day placeholder expense
          // matching (confirmedAmount + fee).
          const targetIdx = transactions.findIndex(
            (tx) =>
              tx.kind === 'expense' &&
              tx.status === 'confirmed' &&
              tx.autoCaptured &&
              (tx.paymentChannel === 'alipay' ||
                tx.paymentChannel === 'wechat_pay' ||
                tx.paymentChannel === 'bank_app') &&
              tx.date === parsed.originalPurchaseDate &&
              tx.amountMinor === parsed.confirmedTotalMinor &&
              tx.currency === parsed.currency &&
              (isPlaceholderMerchantName(tx.merchant) ||
                NON_EXPENSE_MERCHANT_HINT_PATTERN.test(tx.merchant)),
          );
          if (targetIdx !== -1) {
            const [removed] = transactions.splice(targetIdx, 1);
            revertedIds.push(removed.id);
            created = created.filter((tx) => tx.id !== removed.id);
            changed = true;
          }
        } else if (parsedSec !== null) {
          // Backward rollback:
          // 1) Live companion notice: e.g. Alipay "交易提醒" arrived 2-3s before "基金定投扣款成功".
          // 2) Late-arrival bill detail with explicit creation time: e.g. 09:38 MYbank "支付宝支付30元"
          //    automatically reverted when the user opens the 余额宝 bill detail hours later showing
          //    "创建时间：09:37:41" + "账单分类：投资理财".
          const rollbackWindow = parsed.hasExplicitOccurredTime
            ? RETRO_EXPLICIT_TIME_ROLLBACK_WINDOW_SEC
            : RETRO_ROLLBACK_WINDOW_SEC;
          let bestIdx = -1;
          let bestDiff = Number.POSITIVE_INFINITY;
          for (let i = 0; i < transactions.length; i += 1) {
            const tx = transactions[i];
            const eligibleMerchant =
              isPlaceholderMerchantName(tx.merchant) ||
              (parsed.hasExplicitOccurredTime &&
                NON_EXPENSE_MERCHANT_HINT_PATTERN.test(tx.merchant));
            if (
              tx.kind !== 'expense' ||
              tx.status !== 'confirmed' ||
              !tx.autoCaptured ||
              tx.amountMinor !== parsed.amountMinor ||
              tx.currency !== parsed.currency ||
              !eligibleMerchant ||
              !isCompatibleSuppressionChannel(tx.paymentChannel, parsed.paymentChannel)
            ) {
              continue;
            }
            const txSec = toEpochSeconds(tx.date, getTransactionLocalTime(tx));
            if (txSec === null) continue;
            const diff = Math.abs(parsedSec - txSec);
            if (diff <= rollbackWindow && diff < bestDiff) {
              bestDiff = diff;
              bestIdx = i;
            }
          }
          if (bestIdx !== -1) {
            const [removed] = transactions.splice(bestIdx, 1);
            revertedIds.push(removed.id);
            created = created.filter((tx) => tx.id !== removed.id);
            changed = true;
          }

          // Forward suppression: block delayed companion notices (e.g. MYbank notice 30s later).
          if (!parsed.isEnrichmentOnly || Math.abs(nowSec - parsedSec) <= SUPPRESSION_TTL_SEC) {
            activeSuppressions.push({
              kind: parsed.kind,
              amountMinor: parsed.amountMinor,
              currency: parsed.currency,
              paymentChannel: parsed.paymentChannel,
              epochSec: parsedSec,
            });
          }
        }
      }
      skippedEventIds.push(parsed.eventId);
      continue;
    }

    if (hasFingerprint(transactions, parsed.fingerprint)) {
      skippedEventIds.push(parsed.eventId);
      continue;
    }

    // Check forward suppression tokens for companion placeholder/backend deductions.
    if (
      parsed.kind === 'expense' &&
      !parsed.isEnrichmentOnly &&
      parsedSec !== null &&
      (parsed.role === 'backend' || isPlaceholderMerchantName(parsed.merchant))
    ) {
      const suppression = activeSuppressions.find((item) => {
        if (
          item.amountMinor !== parsed.amountMinor ||
          item.currency !== parsed.currency ||
          !isCompatibleSuppressionChannel(item.paymentChannel, parsed.paymentChannel) ||
          Math.abs(parsedSec - item.epochSec) > SUPPRESSION_MATCH_WINDOW_SEC
        ) {
          return false;
        }
        if (parsed.role === 'backend') return !item.consumedBackend;
        return !item.consumedFrontend;
      });
      if (suppression) {
        if (parsed.role === 'backend') {
          suppression.consumedBackend = true;
        } else {
          suppression.consumedFrontend = true;
        }
        skippedEventIds.push(parsed.eventId);
        continue;
      }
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
      // Apply foreign currency estimation when a pending missing-amount record just gained a foreign amount.
      if (
        merged.upgradedFromPending &&
        autoSettings.autoEstimateForeignCurrency &&
        mergedTx.currency !== defaultCurrency &&
        typeof mergedTx.convertedAmountMinor !== 'number' &&
        options.convertForeignMinor
      ) {
        const estimated = options.convertForeignMinor(
          mergedTx.amountMinor,
          mergedTx.currency,
          defaultCurrency,
        );
        if (estimated) {
          mergedTx = {
            ...mergedTx,
            convertedCurrency: defaultCurrency,
            convertedAmountMinor: estimated.convertedAmountMinor,
            exchangeRate: estimated.exchangeRate,
            conversionSource: 'estimated',
            conversionUpdatedAt: nowIso,
          };
        }
      }
      if (!mergedTx.recurringExpenseId && mergedTx.kind === 'expense' && mergedTx.amountMinor > 0) {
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
      // Re-classify using merchant memory or platform bill category when upgraded from default/placeholder.
      if (
        mergedTx.categoryId === current.settings.defaultCategoryId &&
        !mergedTx.recurringExpenseId
      ) {
        const memorized = findMerchantCategory(
          mergedTx.merchant,
          current.merchantMemory,
        );
        if (memorized) {
          mergedTx = {
            ...mergedTx,
            categoryId: memorized.categoryId,
            ...(memorized.subcategoryId
              ? { subcategoryId: memorized.subcategoryId }
              : {}),
          };
        } else if (
          parsed.suggestedCategoryId &&
          isCategoryId(parsed.suggestedCategoryId, current.settings.categories)
        ) {
          mergedTx = {
            ...mergedTx,
            categoryId: parsed.suggestedCategoryId,
          };
        }
      }
      // Clear needsReview automatically once enrichment resolves a placeholder or pending record cleanly.
      if (
        mergedTx.needsReview &&
        (merged.upgradedFromPending || merged.upgradedFromPlaceholder) &&
        autoSettings.autoPostMode !== 'review_all' &&
        mergedTx.status === 'confirmed' &&
        mergedTx.amountMinor > 0 &&
        !isPlaceholderMerchantName(mergedTx.merchant) &&
        parsed.confidence >= 0.7
      ) {
        const effectiveMinor =
          mergedTx.currency === defaultCurrency
            ? mergedTx.amountMinor
            : mergedTx.convertedCurrency === defaultCurrency
              ? mergedTx.convertedAmountMinor
              : undefined;
        const exceedsThreshold =
          typeof autoSettings.largeExpenseReviewThresholdMinor === 'number' &&
          effectiveMinor !== undefined &&
          effectiveMinor >= autoSettings.largeExpenseReviewThresholdMinor;
        if (!exceedsThreshold) {
          const { needsReview: _cleared, ...withoutReview } = mergedTx;
          mergedTx = withoutReview;
        }
      }
      transactions[merged.index] = mergedTx;
      updated.push(mergedTx);
      changed = true;
      continue;
    }

    // Bill detail captures only enrich existing records; never create a new transaction.
    if (parsed.isEnrichmentOnly) {
      skippedEventIds.push(parsed.eventId);
      continue;
    }

    // Handle truncated/missing-amount notifications (e.g. 掌上生活 "您在GOOGLE *GOOGLE*ONE ...有一笔...").
    // Never silently drop them: either backfill from a uniquely matching recurring expense (for review)
    // or create a pending 0-amount review entry that won't skew budget totals until completed.
    if (parsed.isAmountMissing) {
      const recurringByMerchant =
        parsed.kind === 'expense'
          ? findRecurringExpenseMatchByMerchant(
              { merchant: parsed.merchant, description: parsed.description },
              current.recurringExpenses,
            )
          : null;
      const memorized = findMerchantCategory(
        parsed.merchant,
        current.merchantMemory,
      );
      const amountMinor = recurringByMerchant ? recurringByMerchant.amountMinor : 0;
      const currency = recurringByMerchant ? recurringByMerchant.currency : parsed.currency;
      const estimatedConversion =
        recurringByMerchant &&
        autoSettings.autoEstimateForeignCurrency &&
        currency !== defaultCurrency &&
        options.convertForeignMinor
          ? options.convertForeignMinor(amountMinor, currency, defaultCurrency)
          : null;
      let tx: Transaction = {
        schemaVersion: 1,
        id: createId(),
        kind: parsed.kind,
        status: recurringByMerchant ? 'confirmed' : 'pending',
        amountMinor,
        currency,
        date: parsed.date,
        time: parsed.time,
        merchant: parsed.merchant,
        ...(parsed.description ? { description: parsed.description } : {}),
        categoryId:
          recurringByMerchant?.categoryId ??
          memorized?.categoryId ??
          current.settings.defaultCategoryId,
        ...(recurringByMerchant?.subcategoryId ?? memorized?.subcategoryId
          ? {
              subcategoryId:
                recurringByMerchant?.subcategoryId ?? memorized?.subcategoryId,
            }
          : {}),
        paymentChannel: parsed.paymentChannel,
        ...(parsed.fundingInstrument
          ? { fundingInstrument: parsed.fundingInstrument }
          : {}),
        ...(recurringByMerchant
          ? { recurringExpenseId: recurringByMerchant.id }
          : {}),
        note: recurringByMerchant
          ? '原通知金额被截断，已按固定支出预设金额暂记，请核对。'
          : '原通知金额被截断，请补充金额（或打开原账单详情自动补全）。',
        tags: [],
        source: parsed.source,
        sourceFingerprint: parsed.fingerprint,
        autoCaptured: true,
        needsReview: true,
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(recurringByMerchant ? { confirmedAt: nowIso } : {}),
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
      transactions = [tx, ...transactions];
      created.push(tx);
      changed = true;
      continue;
    }

    // Check N:1 split-order match (e.g. 0.10 + 57.44 sub-orders vs 57.54 combined total).
    const splitMatch = findSplitOrderMatch(parsed, transactions, nowIso);
    if (splitMatch?.type === 'absorb_total_into_subs') {
      for (const entry of splitMatch.updatedSubs) {
        transactions[entry.index] = entry.updated;
        updated.push(entry.updated);
      }
      skippedEventIds.push(parsed.eventId);
      changed = true;
      continue;
    }
    let inheritedFunding = parsed.fundingInstrument;
    let inheritedFingerprint: string | undefined;
    if (splitMatch?.type === 'replace_total_with_subs') {
      for (const entry of splitMatch.updatedSubs) {
        transactions[entry.index] = entry.updated;
        updated.push(entry.updated);
      }
      const [removedTotal] = transactions.splice(splitMatch.totalIndex, 1);
      if (removedTotal) {
        revertedIds.push(removedTotal.id);
        created = created.filter((tx) => tx.id !== removedTotal.id);
      }
      inheritedFunding = parsed.fundingInstrument ?? splitMatch.totalFunding;
      inheritedFingerprint = splitMatch.totalFingerprint;
      changed = true;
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

    const suggestedCategoryId =
      parsed.suggestedCategoryId &&
      isCategoryId(parsed.suggestedCategoryId, current.settings.categories)
        ? parsed.suggestedCategoryId
        : undefined;

    const categoryId =
      recurringMatch?.categoryId ??
      memorizedCategory?.categoryId ??
      suggestedCategoryId ??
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
      ...(inheritedFunding ? { fundingInstrument: inheritedFunding } : {}),
      ...(recurringMatch ? { recurringExpenseId: recurringMatch.id } : {}),
      tags: [],
      source: parsed.source,
      sourceFingerprint: parsed.fingerprint,
      ...(inheritedFingerprint
        ? { mergedSourceFingerprints: [inheritedFingerprint] }
        : {}),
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

    const missingMerchantInfo =
      parsed.kind === 'expense' &&
      !recurringMatch &&
      (parsed.isPlaceholderMerchant || isPlaceholderMerchantName(parsed.merchant));

    if (
      autoSettings.autoPostMode === 'review_all' ||
      exceedsThreshold ||
      parsed.confidence < 0.7 ||
      missingMerchantInfo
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
    revertedIds,
    created,
    updated,
    skippedEventIds,
    suppressions: activeSuppressions.filter(
      (item) => nowSec - item.epochSec <= SUPPRESSION_TTL_SEC && (!item.consumedBackend || !item.consumedFrontend),
    ),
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
  const channel = paymentChannelLabel(
    transaction.paymentChannel,
    dataset.settings.paymentChannels,
  );
  const instrument = transaction.fundingInstrument?.last4
    ? `${transaction.fundingInstrument.issuer ?? ''}(${transaction.fundingInstrument.last4})`
    : transaction.fundingInstrument?.issuer;

  if (transaction.status === 'pending' && transaction.amountMinor === 0) {
    return {
      title: `待补金额 · ${transaction.merchant}`,
      body: [
        '原通知金额被截断',
        instrument ? `${channel} · ${instrument}` : channel,
        '点此补充',
      ].join(' · '),
    };
  }

  const amount = formatMoneyMinor(transaction.amountMinor, transaction.currency);
  const prefix = transaction.kind === 'refund' ? '已记退款' : '已记';
  const title = `${prefix} ${category?.shortLabel ?? '支出'} ${amount}`;
  const converted =
    transaction.convertedCurrency &&
    typeof transaction.convertedAmountMinor === 'number'
      ? `≈${formatMoneyMinor(transaction.convertedAmountMinor, transaction.convertedCurrency)}${transaction.conversionSource === 'estimated' ? ' 估' : ''}`
      : null;
  const body = [
    transaction.merchant,
    instrument ? `${channel} · ${instrument}` : channel,
    converted,
    transaction.needsReview ? '待补全' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return { title, body };
}
