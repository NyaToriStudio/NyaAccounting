import { formatLocalDate } from './date';
import { computeEventFingerprint } from './notificationParser';
import type { CapturedPaymentEvent } from './types';

export type ParsedAppDeepLink =
  | {
      type: 'capture-text';
      event: CapturedPaymentEvent;
    }
  | {
      type: 'transaction';
      transactionId: string;
    };

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

export function parseAppDeepLink(
  rawUrl: string | null | undefined,
  nowMs = Date.now(),
): ParsedAppDeepLink | null {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith('nyaaccounting://')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const pathSegments = parsed.pathname
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (host === 'transaction' && pathSegments.length >= 1) {
    const transactionId = safeDecode(pathSegments[0]).trim();
    if (!transactionId) return null;
    return { type: 'transaction', transactionId };
  }

  if (host === 'capture-text') {
    const text = parsed.searchParams.get('text')?.trim() ?? '';
    const title = parsed.searchParams.get('title')?.trim() ?? '快捷指令';
    const sourceLabel = parsed.searchParams.get('source')?.trim() ?? 'shortcut';
    if (!text) {
      return null;
    }
    const event: CapturedPaymentEvent = {
      id: `evt_link_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
      source: 'shortcut',
      packageName: `shortcut:${sourceLabel.slice(0, 60)}`,
      title: title.slice(0, 200),
      text: text.slice(0, 1_500),
      postTimeMs: nowMs,
    };
    event.fingerprint = computeEventFingerprint({
      ...event,
      notificationKey: `shortcut:${formatLocalDate(new Date(nowMs))}`,
    });
    return { type: 'capture-text', event };
  }

  return null;
}
