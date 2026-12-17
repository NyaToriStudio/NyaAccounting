import AsyncStorage from '@react-native-async-storage/async-storage';

import { getCurrencyMinorUnits, majorToMinor } from '../domain/money';
import type { CurrencyCode } from '../domain/types';

const EXCHANGE_RATE_CACHE_KEY = '@nya-accounting/exchange-rates/v1';
const EXCHANGE_RATE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;

/**
 * Rates express how many units of the target currency equal 1 CNY.
 * Example: USD: 0.138 means 1 CNY ≈ 0.138 USD (so 1 USD ≈ 7.25 CNY).
 */
export interface ExchangeRateSnapshot {
  base: 'CNY';
  rates: Record<string, number>;
  fetchedAt: number;
  source: 'remote' | 'fallback';
}

export const FALLBACK_CNY_RATES: Readonly<Record<string, number>> = {
  CNY: 1,
  USD: 1 / 7.25,
  HKD: 1 / 0.93,
  JPY: 1 / 0.048,
  EUR: 1 / 7.85,
  GBP: 1 / 9.15,
  SGD: 1 / 5.4,
  TWD: 1 / 0.225,
  KRW: 1 / 0.0052,
  MOP: 1 / 0.9,
  CAD: 1 / 5.2,
  AUD: 1 / 4.7,
};

const FALLBACK_SNAPSHOT: ExchangeRateSnapshot = {
  base: 'CNY',
  rates: { ...FALLBACK_CNY_RATES },
  fetchedAt: 0,
  source: 'fallback',
};

function parseSnapshot(raw: string | null): ExchangeRateSnapshot | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      parsed.base !== 'CNY' ||
      typeof parsed.fetchedAt !== 'number' ||
      !parsed.rates ||
      typeof parsed.rates !== 'object'
    ) {
      return null;
    }
    const rates: Record<string, number> = { ...FALLBACK_CNY_RATES };
    for (const [code, value] of Object.entries(
      parsed.rates as Record<string, unknown>,
    )) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        rates[code.toUpperCase()] = value;
      }
    }
    rates.CNY = 1;
    return {
      base: 'CNY',
      rates,
      fetchedAt: parsed.fetchedAt,
      source: parsed.source === 'remote' ? 'remote' : 'fallback',
    };
  } catch {
    return null;
  }
}

export async function getCachedExchangeRates(): Promise<ExchangeRateSnapshot> {
  try {
    const raw = await AsyncStorage.getItem(EXCHANGE_RATE_CACHE_KEY);
    return parseSnapshot(raw) ?? FALLBACK_SNAPSHOT;
  } catch {
    return FALLBACK_SNAPSHOT;
  }
}

export async function refreshExchangeRatesIfStale(
  now = Date.now(),
): Promise<ExchangeRateSnapshot> {
  const cached = await getCachedExchangeRates();
  if (
    cached.source === 'remote' &&
    now - cached.fetchedAt < EXCHANGE_RATE_TTL_MS
  ) {
    return cached;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch('https://api.frankfurter.app/latest?from=CNY', {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      return cached;
    }
    const payload = (await response.json()) as {
      rates?: Record<string, unknown>;
    };
    if (!payload.rates || typeof payload.rates !== 'object') {
      return cached;
    }
    const mergedRates: Record<string, number> = { ...FALLBACK_CNY_RATES };
    for (const [code, value] of Object.entries(payload.rates)) {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        mergedRates[code.toUpperCase()] = value;
      }
    }
    mergedRates.CNY = 1;
    const next: ExchangeRateSnapshot = {
      base: 'CNY',
      rates: mergedRates,
      fetchedAt: now,
      source: 'remote',
    };
    await AsyncStorage.setItem(
      EXCHANGE_RATE_CACHE_KEY,
      JSON.stringify(next),
    ).catch(() => undefined);
    return next;
  } catch {
    return cached;
  } finally {
    clearTimeout(timer);
  }
}

export function getExchangeRate(
  fromCurrency: CurrencyCode,
  toCurrency: CurrencyCode,
  snapshot: ExchangeRateSnapshot,
): number | null {
  const from = fromCurrency.toUpperCase();
  const to = toCurrency.toUpperCase();
  if (from === to) return 1;
  const fromPerCny = snapshot.rates[from];
  const toPerCny = snapshot.rates[to];
  if (!fromPerCny || !toPerCny || fromPerCny <= 0 || toPerCny <= 0) {
    return null;
  }
  return toPerCny / fromPerCny;
}

export function convertAmountMinor(
  amountMinor: number,
  fromCurrency: CurrencyCode,
  toCurrency: CurrencyCode,
  snapshot: ExchangeRateSnapshot,
): { convertedAmountMinor: number; exchangeRate: number } | null {
  const rate = getExchangeRate(fromCurrency, toCurrency, snapshot);
  if (rate === null) return null;
  const fromMajor = amountMinor / 10 ** getCurrencyMinorUnits(fromCurrency);
  const toMajor = fromMajor * rate;
  const convertedAmountMinor = majorToMinor(toMajor, toCurrency);
  if (convertedAmountMinor === null || convertedAmountMinor <= 0) {
    return null;
  }
  return {
    convertedAmountMinor,
    exchangeRate: Number(rate.toFixed(6)),
  };
}
