import { isPlaceholderMerchantName } from './merchantMemory';
import { getCurrencyMinorUnits } from './money';
import { getTransactionLocalTime } from './transactions';
import type {
  FundingInstrument,
  ParsedPaymentEvent,
  Transaction,
} from './types';

const SAME_CURRENCY_EXPENSE_WINDOW_SEC = 5 * 60;
const SAME_CHANNEL_ASSIST_WINDOW_SEC = 2 * 60;
const CROSS_CURRENCY_EXPENSE_WINDOW_SEC = 10 * 60;
const REFUND_MERGE_WINDOW_SEC = 5 * 24 * 60 * 60;
const SETTLEMENT_WINDOW_SEC = 5 * 24 * 60 * 60;

const CROSS_CURRENCY_TOLERANCE = 0.05;
const SETTLEMENT_TOLERANCE = 0.03;

function toEpochSeconds(date: string, time?: string): number | null {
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
): { index: number; updated: Transaction } | null {
  if (parsed.kind !== 'expense' && parsed.kind !== 'refund') {
    return null;
  }

  for (let index = 0; index < transactions.length; index += 1) {
    const existing = transactions[index];
    if (existing.kind !== parsed.kind || existing.status !== 'confirmed') {
      continue;
    }

    const diffSec = secondsApart(parsed, existing);
    if (diffSec === null) {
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

    const channelOverlap = hasThirdPartyOverlap(parsed, existing);

    // 2. Same-currency merge (frontend <-> backend, accessibility <-> notification, or refund cross-day)
    if (sameAmount) {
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
              isPlaceholderMerchantName(existing.merchant))));

      const allowedWindow =
        parsed.kind === 'refund'
          ? REFUND_MERGE_WINDOW_SEC
          : isAssistPair
            ? SAME_CHANNEL_ASSIST_WINDOW_SEC
            : SAME_CURRENCY_EXPENSE_WINDOW_SEC;

      if ((isAssistPair || isCrossChannel) && diffSec <= allowedWindow) {
        const paymentChannel =
          parsed.role === 'frontend' && parsed.paymentChannel !== 'unknown'
            ? parsed.paymentChannel
            : existing.paymentChannel;
        return {
          index,
          updated: {
            ...existing,
            merchant: pickBetterMerchant(
              existing.merchant,
              parsed.merchant,
              parsed.isPlaceholderMerchant,
            ),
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
