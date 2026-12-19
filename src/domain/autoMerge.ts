import { isPlaceholderMerchantName } from './merchantMemory';
import { getCurrencyMinorUnits } from './money';
import { getTransactionLocalTime } from './transactions';
import type {
  FundingInstrument,
  ParsedPaymentEvent,
  Transaction,
} from './types';

const SAME_CURRENCY_EXPENSE_WINDOW_SEC = 5 * 60;
const SAME_CHANNEL_ASSIST_WINDOW_SEC = 10 * 60;
const GENERIC_BANK_CROSS_CHANNEL_WINDOW_SEC = 3 * 60;
const SPLIT_ORDER_WINDOW_SEC = 3 * 60;
const ENRICHMENT_PLACEHOLDER_WINDOW_SEC = 24 * 60 * 60;
const ENRICHMENT_CONCRETE_WINDOW_SEC = 10 * 60;
const ENRICHMENT_EXPLICIT_TIME_WINDOW_SEC = 10 * 60;
const CROSS_CURRENCY_EXPENSE_WINDOW_SEC = 10 * 60;
const REFUND_MERGE_WINDOW_SEC = 5 * 24 * 60 * 60;
const SETTLEMENT_WINDOW_SEC = 5 * 24 * 60 * 60;

const CROSS_CURRENCY_TOLERANCE = 0.05;
const SETTLEMENT_TOLERANCE = 0.03;

export function toEpochSeconds(date: string, time?: string): number | null {
  const safeTime = time && /^\d{2}:\d{2}(:\d{2})?$/.test(time)
    ? time.length === 5
      ? `${time}:00`
      : time
    : '12:00:00';
  const ms = Date.parse(`${date}T${safeTime}`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function secondsApart(
  parsed: ParsedPaymentEvent,
  existing: Transaction,
): number | null {
  const left = toEpochSeconds(parsed.date, parsed.time);
  const right = toEpochSeconds(existing.date, getTransactionLocalTime(existing));
  if (left === null || right === null) {
    return null;
  }
  return Math.abs(left - right);
}

function relativeDiff(a: number, b: number): number {
  const max = Math.max(Math.abs(a), Math.abs(b));
  if (max === 0) return 0;
  return Math.abs(a - b) / max;
}

function isGoogleRelated(text: string | undefined): boolean {
  return Boolean(text && /google\s*\*|google\s*play/i.test(text));
}

function hasThirdPartyOverlap(
  parsed: ParsedPaymentEvent,
  existing: Transaction,
): boolean {
  if (parsed.thirdPartyChannelHint) {
    if (
      parsed.thirdPartyChannelHint === existing.paymentChannel &&
      existing.paymentChannel !== 'unknown'
    ) {
      return true;
    }
    if (
      parsed.thirdPartyChannelHint === 'other' &&
      (isGoogleRelated(parsed.merchant) || isGoogleRelated(parsed.description)) &&
      (isGoogleRelated(existing.merchant) || isGoogleRelated(existing.description))
    ) {
      return true;
    }
  }
  if (
    parsed.paymentChannel !== 'unknown' &&
    parsed.paymentChannel !== 'bank_app' &&
    parsed.paymentChannel === existing.paymentChannel
  ) {
    return true;
  }
  if (
    (isGoogleRelated(parsed.merchant) || isGoogleRelated(parsed.description)) &&
    (isGoogleRelated(existing.merchant) || isGoogleRelated(existing.description))
  ) {
    return true;
  }
  return false;
}

function hasConflictingCard(
  existing: FundingInstrument | undefined,
  incoming: FundingInstrument | undefined,
): boolean {
  return Boolean(
    existing?.last4 &&
      incoming?.last4 &&
      existing.last4 !== incoming.last4,
  );
}

function mergeFundingInstruments(
  existing: FundingInstrument | undefined,
  incoming: FundingInstrument | undefined,
): FundingInstrument | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const preferIncoming =
    (!existing.last4 && Boolean(incoming.last4)) ||
    (existing.type === 'unknown' && incoming.type !== 'unknown');
  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;
  return {
    type: primary.type !== 'unknown' ? primary.type : secondary.type,
    ...(primary.issuer || secondary.issuer
      ? { issuer: primary.issuer || secondary.issuer }
      : {}),
    ...(primary.last4 || secondary.last4
      ? { last4: primary.last4 || secondary.last4 }
      : {}),
    ...(primary.label || secondary.label
      ? { label: primary.label || secondary.label }
      : {}),
  };
}

const CHANNEL_PREFIX_PATTERN = /^(?:支付宝|财付通|微信支付|网联|银联|快捷支付)[-—_:：]/u;

function pickBetterMerchant(
  existing: string,
  incoming: string,
  incomingIsPlaceholder?: boolean,
): string {
  const existingPlaceholder = isPlaceholderMerchantName(existing);
  const nextPlaceholder =
    incomingIsPlaceholder ?? isPlaceholderMerchantName(incoming);
  if (existingPlaceholder && !nextPlaceholder) {
    return incoming;
  }
  if (!existingPlaceholder && nextPlaceholder) {
    return existing;
  }
  const existingPrefixed = CHANNEL_PREFIX_PATTERN.test(existing);
  const incomingPrefixed = CHANNEL_PREFIX_PATTERN.test(incoming);
  if (existingPrefixed && !incomingPrefixed) {
    return incoming;
  }
  if (!existingPrefixed && incomingPrefixed) {
    return existing;
  }
  // Prefer the longer descriptive merchant when both are concrete.
  return incoming.length > existing.length ? incoming : existing;
}

function appendFingerprint(
  existing: Transaction,
  fingerprint: string,
): string[] {
  const list = Array.isArray(existing.mergedSourceFingerprints)
    ? [...existing.mergedSourceFingerprints]
    : [];
  if (existing.sourceFingerprint !== fingerprint && !list.includes(fingerprint)) {
    list.push(fingerprint);
  }
  return list;
}

function computeRate(
  originalMinor: number,
  originalCurrency: string,
  convertedMinor: number,
  convertedCurrency: string,
): number | undefined {
  if (originalMinor <= 0 || convertedMinor <= 0) return undefined;
  const origMajor = originalMinor / 10 ** getCurrencyMinorUnits(originalCurrency);
  const convMajor = convertedMinor / 10 ** getCurrencyMinorUnits(convertedCurrency);
  if (!Number.isFinite(origMajor) || !Number.isFinite(convMajor) || origMajor <= 0) {
    return undefined;
  }
  return Number((convMajor / origMajor).toFixed(6));
}

function hasMerchantOverlap(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  if (isGoogleRelated(left) && isGoogleRelated(right)) return true;
  const a = left.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const b = right.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  if (a.length < 3 || b.length < 3) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function sameIssuer(
  a: FundingInstrument | undefined,
  b: FundingInstrument | undefined,
): boolean {
  return Boolean(a?.issuer && b?.issuer && a.issuer === b.issuer);
}

function stripAutoTruncatedNote(note: string | undefined): string | undefined {
  if (!note) return undefined;
  const cleaned = note
    .replace(/原通知金额被截断[^。\n]*。?/g, '')
    .trim();
  return cleaned || undefined;
}

export interface AutoMergeOptions {
  /** Optional converter to estimate convertedMinor for an incoming foreign event before matching. */
  estimateConvertedMinor?: (
    amountMinor: number,
    fromCurrency: string,
    toCurrency: string,
  ) => number | null;
}

export function findAndMergeParsedEvent(
  parsed: ParsedPaymentEvent,
  transactions: readonly Transaction[],
  nowIso: string,
  options: AutoMergeOptions = {},
): { index: number; updated: Transaction; upgradedFromPending?: boolean; upgradedFromPlaceholder?: boolean } | null {
  if (parsed.kind !== 'expense' && parsed.kind !== 'refund') {
    return null;
  }

  for (let index = 0; index < transactions.length; index += 1) {
    const existing = transactions[index];
    if (existing.kind !== parsed.kind) {
      continue;
    }

    const diffSec = secondsApart(parsed, existing);
    if (diffSec === null) {
      continue;
    }

    const channelOverlap = hasThirdPartyOverlap(parsed, existing);
    const merchantOverlap =
      hasMerchantOverlap(parsed.merchant, existing.merchant) ||
      hasMerchantOverlap(parsed.merchant, existing.description);

    // -1. Complete event arriving to fulfill an earlier pending truncated/missing-amount record.
    if (
      existing.status === 'pending' &&
      existing.amountMinor === 0 &&
      !parsed.isAmountMissing &&
      parsed.amountMinor > 0 &&
      !hasConflictingCard(existing.fundingInstrument, parsed.fundingInstrument)
    ) {
      const withinWindow = parsed.hasExplicitOccurredTime
        ? diffSec <= ENRICHMENT_EXPLICIT_TIME_WINDOW_SEC
        : diffSec <= ENRICHMENT_PLACEHOLDER_WINDOW_SEC;
      const sameSourceHint =
        merchantOverlap ||
        channelOverlap ||
        (sameIssuer(existing.fundingInstrument, parsed.fundingInstrument) &&
          diffSec <= 15 * 60);
      if (withinWindow && sameSourceHint) {
        const nextNote = stripAutoTruncatedNote(existing.note);
        const { note: _oldNote, ...restExisting } = existing;
        const nextMerchant = pickBetterMerchant(
          existing.merchant,
          parsed.merchant,
          parsed.isPlaceholderMerchant,
        );
        return {
          index,
          upgradedFromPending: true,
          updated: {
            ...restExisting,
            status: 'confirmed',
            amountMinor: parsed.amountMinor,
            currency: parsed.currency,
            merchant: nextMerchant,
            ...(parsed.description
              ? { description: parsed.description }
              : existing.description
                ? { description: existing.description }
                : {}),
            ...(nextNote ? { note: nextNote } : {}),
            paymentChannel:
              parsed.role === 'frontend' && parsed.paymentChannel !== 'unknown'
                ? parsed.paymentChannel
                : existing.paymentChannel,
            fundingInstrument: mergeFundingInstruments(
              existing.fundingInstrument,
              parsed.fundingInstrument,
            ),
            mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
            confirmedAt: nowIso,
            updatedAt: nowIso,
          },
        };
      }
      continue;
    }

    if (existing.status !== 'confirmed') {
      continue;
    }

    // -0.5. Incoming truncated/missing-amount notification: absorb into an already-captured
    // complete transaction for the same merchant/channel within ±10 min instead of duplicating.
    if (parsed.isAmountMissing) {
      if (
        diffSec <= CROSS_CURRENCY_EXPENSE_WINDOW_SEC &&
        !hasConflictingCard(existing.fundingInstrument, parsed.fundingInstrument) &&
        (merchantOverlap || channelOverlap)
      ) {
        return {
          index,
          updated: {
            ...existing,
            merchant: pickBetterMerchant(
              existing.merchant,
              parsed.merchant,
              parsed.isPlaceholderMerchant,
            ),
            fundingInstrument: mergeFundingInstruments(
              existing.fundingInstrument,
              parsed.fundingInstrument,
            ),
            mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
            updatedAt: nowIso,
          },
        };
      }
      continue;
    }

    const sameCurrency = existing.currency === parsed.currency;
    const sameAmount = sameCurrency && existing.amountMinor === parsed.amountMinor;

    // 1. Settlement notice calibration (e.g. credit card posting 1-5 days later)
    if (parsed.isSettlementNotice && diffSec <= SETTLEMENT_WINDOW_SEC) {
      const sameCard =
        Boolean(parsed.fundingInstrument?.last4) &&
        parsed.fundingInstrument?.last4 === existing.fundingInstrument?.last4;
      if (sameCard) {
        if (sameAmount) {
          return {
            index,
            updated: {
              ...existing,
              fundingInstrument: mergeFundingInstruments(
                existing.fundingInstrument,
                parsed.fundingInstrument,
              ),
              mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
              ...(existing.conversionSource === 'estimated'
                ? { conversionSource: 'actual', conversionUpdatedAt: nowIso }
                : {}),
              updatedAt: nowIso,
            },
          };
        }
        if (
          !sameCurrency &&
          existing.convertedCurrency === parsed.currency &&
          typeof existing.convertedAmountMinor === 'number' &&
          relativeDiff(existing.convertedAmountMinor, parsed.amountMinor) <=
            SETTLEMENT_TOLERANCE
        ) {
          return {
            index,
            updated: {
              ...existing,
              convertedAmountMinor: parsed.amountMinor,
              convertedCurrency: parsed.currency,
              exchangeRate: computeRate(
                existing.amountMinor,
                existing.currency,
                parsed.amountMinor,
                parsed.currency,
              ),
              conversionSource: 'actual',
              conversionUpdatedAt: nowIso,
              fundingInstrument: mergeFundingInstruments(
                existing.fundingInstrument,
                parsed.fundingInstrument,
              ),
              mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
              updatedAt: nowIso,
            },
          };
        }
      }
    }

    // 0. Enrichment-only capture (e.g. bill detail page): only update existing record.
    if (parsed.isEnrichmentOnly) {
      if (
        sameAmount &&
        (channelOverlap ||
          existing.paymentChannel === parsed.paymentChannel ||
          sameIssuer(existing.fundingInstrument, parsed.fundingInstrument)) &&
        !hasConflictingCard(existing.fundingInstrument, parsed.fundingInstrument)
      ) {
        const windowSec = parsed.hasExplicitOccurredTime
          ? ENRICHMENT_EXPLICIT_TIME_WINDOW_SEC
          : isPlaceholderMerchantName(existing.merchant)
            ? ENRICHMENT_PLACEHOLDER_WINDOW_SEC
            : ENRICHMENT_CONCRETE_WINDOW_SEC;
        if (diffSec <= windowSec) {
          const wasPlaceholder = isPlaceholderMerchantName(existing.merchant);
          const nextMerchant = pickBetterMerchant(
            existing.merchant,
            parsed.merchant,
            parsed.isPlaceholderMerchant,
          );
          return {
            index,
            upgradedFromPlaceholder:
              wasPlaceholder && !isPlaceholderMerchantName(nextMerchant),
            updated: {
              ...existing,
              merchant: nextMerchant,
              ...(parsed.description
                ? { description: parsed.description }
                : existing.description
                  ? { description: existing.description }
                  : {}),
              fundingInstrument: mergeFundingInstruments(
                existing.fundingInstrument,
                parsed.fundingInstrument,
              ),
              mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
              updatedAt: nowIso,
            },
          };
        }
      }
      continue;
    }

    // 2. Same-currency merge (frontend <-> backend, accessibility <-> notification, or refund cross-day)
    if (sameAmount && !hasConflictingCard(existing.fundingInstrument, parsed.fundingInstrument)) {
      const isAssistPair =
        existing.paymentChannel === parsed.paymentChannel &&
        existing.source !== parsed.source &&
        (existing.source === 'accessibility' || parsed.source === 'accessibility');
      const isCrossChannel =
        channelOverlap &&
        ((parsed.role === 'backend' && existing.source !== 'manual') ||
          (parsed.role === 'frontend' &&
            (existing.paymentChannel === 'bank_app' ||
              existing.paymentChannel === parsed.paymentChannel ||
              isPlaceholderMerchantName(existing.merchant))) ||
          (parsed.role === 'unknown' &&
            existing.source !== 'manual' &&
            (existing.paymentChannel === parsed.paymentChannel ||
              existing.paymentChannel === 'bank_app' ||
              isPlaceholderMerchantName(existing.merchant))));
      // Also merge a generic bank deduction (no explicit "支付宝/微信" keyword in text)
      // with a very recent frontend wallet expense of the exact same amount.
      const isGenericBankPair =
        parsed.kind === 'expense' &&
        existing.source !== 'manual' &&
        ((parsed.role === 'backend' &&
          parsed.paymentChannel === 'bank_app' &&
          (existing.paymentChannel === 'alipay' || existing.paymentChannel === 'wechat_pay')) ||
          (parsed.role === 'frontend' &&
            (parsed.paymentChannel === 'alipay' || parsed.paymentChannel === 'wechat_pay') &&
            existing.paymentChannel === 'bank_app'));

      const allowedWindow =
        parsed.kind === 'refund'
          ? REFUND_MERGE_WINDOW_SEC
          : isAssistPair && isCrossChannel
            ? Math.max(SAME_CHANNEL_ASSIST_WINDOW_SEC, SAME_CURRENCY_EXPENSE_WINDOW_SEC)
            : isAssistPair
              ? SAME_CHANNEL_ASSIST_WINDOW_SEC
              : isCrossChannel
                ? SAME_CURRENCY_EXPENSE_WINDOW_SEC
                : GENERIC_BANK_CROSS_CHANNEL_WINDOW_SEC;

      if ((isAssistPair || isCrossChannel || isGenericBankPair) && diffSec <= allowedWindow) {
        const wasPlaceholder = isPlaceholderMerchantName(existing.merchant);
        const nextMerchant = pickBetterMerchant(
          existing.merchant,
          parsed.merchant,
          parsed.isPlaceholderMerchant,
        );
        const paymentChannel =
          parsed.role === 'frontend' && parsed.paymentChannel !== 'unknown'
            ? parsed.paymentChannel
            : existing.paymentChannel;
        return {
          index,
          upgradedFromPlaceholder:
            wasPlaceholder && !isPlaceholderMerchantName(nextMerchant),
          updated: {
            ...existing,
            merchant: nextMerchant,
            ...(existing.description || parsed.description
              ? { description: existing.description || parsed.description }
              : {}),
            paymentChannel,
            fundingInstrument: mergeFundingInstruments(
              existing.fundingInstrument,
              parsed.fundingInstrument,
            ),
            mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
            updatedAt: nowIso,
          },
        };
      }
    }

    // 3. Cross-currency approximate merge (e.g. Google Play USD + bank CNY auto-conversion)
    if (!sameCurrency && channelOverlap) {
      const allowedWindow =
        parsed.kind === 'refund'
          ? REFUND_MERGE_WINDOW_SEC
          : CROSS_CURRENCY_EXPENSE_WINDOW_SEC;
      if (diffSec > allowedWindow) {
        continue;
      }

      // Case A: existing is foreign frontend (with estimated convertedAmountMinor), incoming is local backend
      if (
        existing.convertedCurrency === parsed.currency &&
        typeof existing.convertedAmountMinor === 'number' &&
        relativeDiff(existing.convertedAmountMinor, parsed.amountMinor) <=
          CROSS_CURRENCY_TOLERANCE
      ) {
        return {
          index,
          updated: {
            ...existing,
            merchant: pickBetterMerchant(
              existing.merchant,
              parsed.merchant,
              parsed.isPlaceholderMerchant,
            ),
            convertedAmountMinor: parsed.amountMinor,
            convertedCurrency: parsed.currency,
            exchangeRate: computeRate(
              existing.amountMinor,
              existing.currency,
              parsed.amountMinor,
              parsed.currency,
            ),
            conversionSource: 'actual',
            conversionUpdatedAt: nowIso,
            fundingInstrument: mergeFundingInstruments(
              existing.fundingInstrument,
              parsed.fundingInstrument,
            ),
            mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
            updatedAt: nowIso,
          },
        };
      }

      // Case B: existing is local backend (arrived first), incoming is foreign frontend
      if (options.estimateConvertedMinor && parsed.role === 'frontend') {
        const estimated = options.estimateConvertedMinor(
          parsed.amountMinor,
          parsed.currency,
          existing.currency,
        );
        if (
          estimated !== null &&
          relativeDiff(estimated, existing.amountMinor) <= CROSS_CURRENCY_TOLERANCE
        ) {
          return {
            index,
            updated: {
              ...existing,
              amountMinor: parsed.amountMinor,
              currency: parsed.currency,
              convertedAmountMinor: existing.amountMinor,
              convertedCurrency: existing.currency,
              exchangeRate: computeRate(
                parsed.amountMinor,
                parsed.currency,
                existing.amountMinor,
                existing.currency,
              ),
              conversionSource: 'actual',
              conversionUpdatedAt: nowIso,
              merchant: pickBetterMerchant(
                existing.merchant,
                parsed.merchant,
                parsed.isPlaceholderMerchant,
              ),
              ...(parsed.description ? { description: parsed.description } : {}),
              paymentChannel:
                parsed.paymentChannel !== 'unknown'
                  ? parsed.paymentChannel
                  : existing.paymentChannel,
              fundingInstrument: mergeFundingInstruments(
                existing.fundingInstrument,
                parsed.fundingInstrument,
              ),
              mergedSourceFingerprints: appendFingerprint(existing, parsed.fingerprint),
              updatedAt: nowIso,
            },
          };
        }
      }
    }
  }

  return null;
}

export type SplitOrderMatch =
  | {
      type: 'absorb_total_into_subs';
      updatedSubs: Array<{ index: number; updated: Transaction }>;
    }
  | {
      type: 'replace_total_with_subs';
      totalIndex: number;
      updatedSubs: Array<{ index: number; updated: Transaction }>;
      totalFunding?: FundingInstrument;
      totalFingerprint: string;
    };

function findSubsetSummingTo(
  candidates: Array<{ index: number; amountMinor: number }>,
  targetMinor: number,
  minSize: number,
  maxSize: number,
): number[] | null {
  const chosen: number[] = [];
  function dfs(start: number, remaining: number): boolean {
    if (remaining === 0 && chosen.length >= minSize) {
      return true;
    }
    if (remaining <= 0 || chosen.length >= maxSize) {
      return false;
    }
    for (let i = start; i < candidates.length; i += 1) {
      const item = candidates[i];
      if (item.amountMinor > remaining) continue;
      chosen.push(item.index);
      if (dfs(i + 1, remaining - item.amountMinor)) {
        return true;
      }
      chosen.pop();
    }
    return false;
  }
  return dfs(0, targetMinor) ? [...chosen] : null;
}

/**
 * Matches N:1 split-order / combined-checkout payments (e.g. Alipay sends two sub-orders
 * 0.10 + 57.44, and 30s later MYbank sends one combined 57.54 notice) so the ledger
 * does not double-count all 3 entries.
 */
export function findSplitOrderMatch(
  parsed: ParsedPaymentEvent,
  transactions: readonly Transaction[],
  nowIso: string,
): SplitOrderMatch | null {
  if (parsed.kind !== 'expense' || parsed.isEnrichmentOnly) {
    return null;
  }
  const parsedSec = toEpochSeconds(parsed.date, parsed.time);
  if (parsedSec === null) {
    return null;
  }

  // Case 1: Backend combined total arrives after 2..5 sub-orders.
  if (parsed.role === 'backend' || parsed.parserId === 'alipay_mybank_notice') {
    const candidates: Array<{ index: number; amountMinor: number }> = [];
    for (let i = 0; i < transactions.length && candidates.length < 8; i += 1) {
      const tx = transactions[i];
      if (
        tx.kind !== 'expense' ||
        tx.status !== 'confirmed' ||
        !tx.autoCaptured ||
        tx.currency !== parsed.currency ||
        tx.amountMinor >= parsed.amountMinor ||
        tx.amountMinor <= 0
      ) {
        continue;
      }
      const txSec = toEpochSeconds(tx.date, getTransactionLocalTime(tx));
      if (txSec === null || Math.abs(parsedSec - txSec) > SPLIT_ORDER_WINDOW_SEC) {
        continue;
      }
      const compatible =
        hasThirdPartyOverlap(parsed, tx) ||
        tx.paymentChannel === 'alipay' ||
        tx.paymentChannel === 'wechat_pay';
      if (!compatible || hasConflictingCard(tx.fundingInstrument, parsed.fundingInstrument)) {
        continue;
      }
      candidates.push({ index: i, amountMinor: tx.amountMinor });
    }
    const matchedIndices = findSubsetSummingTo(candidates, parsed.amountMinor, 2, 5);
    if (matchedIndices) {
      return {
        type: 'absorb_total_into_subs',
        updatedSubs: matchedIndices.map((idx) => {
          const tx = transactions[idx];
          return {
            index: idx,
            updated: {
              ...tx,
              fundingInstrument: mergeFundingInstruments(
                tx.fundingInstrument,
                parsed.fundingInstrument,
              ),
              mergedSourceFingerprints: appendFingerprint(tx, parsed.fingerprint),
              updatedAt: nowIso,
            },
          };
        }),
      };
    }
  }

  // Case 2: Frontend sub-order arrives and completes a sum matching an earlier placeholder total.
  if (parsed.role === 'frontend') {
    for (let totalIdx = 0; totalIdx < transactions.length; totalIdx += 1) {
      const totalTx = transactions[totalIdx];
      if (
        totalTx.kind !== 'expense' ||
        totalTx.status !== 'confirmed' ||
        !totalTx.autoCaptured ||
        totalTx.currency !== parsed.currency ||
        totalTx.amountMinor <= parsed.amountMinor ||
        !isPlaceholderMerchantName(totalTx.merchant)
      ) {
        continue;
      }
      const totalSec = toEpochSeconds(totalTx.date, getTransactionLocalTime(totalTx));
      if (totalSec === null || Math.abs(parsedSec - totalSec) > SPLIT_ORDER_WINDOW_SEC) {
        continue;
      }
      const remaining = totalTx.amountMinor - parsed.amountMinor;
      const otherSubs: Array<{ index: number; amountMinor: number }> = [];
      for (let i = 0; i < transactions.length && otherSubs.length < 8; i += 1) {
        if (i === totalIdx) continue;
        const tx = transactions[i];
        if (
          tx.kind !== 'expense' ||
          tx.status !== 'confirmed' ||
          !tx.autoCaptured ||
          tx.currency !== parsed.currency ||
          tx.paymentChannel !== parsed.paymentChannel ||
          tx.amountMinor <= 0 ||
          tx.amountMinor > remaining
        ) {
          continue;
        }
        const txSec = toEpochSeconds(tx.date, getTransactionLocalTime(tx));
        if (txSec === null || Math.abs(totalSec - txSec) > SPLIT_ORDER_WINDOW_SEC) {
          continue;
        }
        otherSubs.push({ index: i, amountMinor: tx.amountMinor });
      }
      const matchedOthers = findSubsetSummingTo(otherSubs, remaining, 1, 4);
      if (matchedOthers) {
        const totalFingerprint = totalTx.sourceFingerprint ?? `split_${totalTx.id}`;
        return {
          type: 'replace_total_with_subs',
          totalIndex: totalIdx,
          totalFunding: totalTx.fundingInstrument,
          totalFingerprint,
          updatedSubs: matchedOthers.map((idx) => {
            const tx = transactions[idx];
            return {
              index: idx,
              updated: {
                ...tx,
                fundingInstrument: mergeFundingInstruments(
                  tx.fundingInstrument,
                  totalTx.fundingInstrument,
                ),
                mergedSourceFingerprints: appendFingerprint(tx, totalFingerprint),
                updatedAt: nowIso,
              },
            };
          }),
        };
      }
    }
  }

  return null;
}
