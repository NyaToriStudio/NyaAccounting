import { formatLocalDate } from '../domain/date';
import { isPlaceholderMerchantName } from '../domain/merchantMemory';
import {
  computeEventFingerprint,
  inferEventRole,
  maskSensitivePaymentText,
  shouldTryAiFallback,
} from '../domain/notificationParser';
import type {
  AppSettings,
  CapturedPaymentEvent,
  ParsedPaymentEvent,
} from '../domain/types';
import { createCapabilityAwareAiService } from './aiCapabilities';
import { getApiKey } from './secureKey';

const FALLBACK_TIMEOUT_MS = 15_000;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export async function parsePaymentEventWithAiFallback(
  event: CapturedPaymentEvent,
  settings: AppSettings,
): Promise<ParsedPaymentEvent | null> {
  if (!settings.ai.enabled || !shouldTryAiFallback(event, settings.currency)) {
    return null;
  }
  const apiKey = await getApiKey().catch(() => null);
  if (!apiKey) {
    return null;
  }

  const maskedTitle = maskSensitivePaymentText(event.title);
  const maskedText = maskSensitivePaymentText(event.text);
  const combined = [maskedTitle, maskedText].filter(Boolean).join('\n');
  if (!combined) {
    return null;
  }

  const dateObj = new Date(
    Number.isFinite(event.postTimeMs) ? event.postTimeMs : Date.now(),
  );
  const todayLocal = formatLocalDate(dateObj);
  const fallbackTime = `${pad2(dateObj.getHours())}:${pad2(dateObj.getMinutes())}:${pad2(dateObj.getSeconds())}`;

  try {
    const service = await createCapabilityAwareAiService({
      baseUrl: settings.ai.endpoint,
      model: settings.ai.model,
      reasoningEffort:
        settings.ai.reasoningEffort === 'auto' ? 'auto' : 'none',
      apiKey,
      timeoutMs: Math.min(settings.ai.requestTimeoutMs, FALLBACK_TIMEOUT_MS),
    });

    const draft = await service.extractTransaction({
      text: `支付通知（已脱敏）：\n${combined}`,
      categories: settings.categories,
      todayLocal,
      locale: settings.locale,
      defaultCurrency: settings.currency,
      paymentChannels: settings.paymentChannels,
    });

    if (
      !draft.kind ||
      draft.amountMinor === null ||
      draft.amountMinor <= 0 ||
      !draft.currency
    ) {
      return null;
    }

    const merchant = draft.merchant.trim() || '未知商户';
    const isBillDetail =
      event.source === 'accessibility' &&
      /账单详情|交易详情|消费详情|刷卡详情/.test(event.title);
    return {
      eventId: event.id,
      source: event.source,
      role: inferEventRole(event),
      kind: draft.kind,
      amountMinor: draft.amountMinor,
      currency: draft.currency,
      date: draft.date ?? todayLocal,
      time: draft.time ?? fallbackTime,
      ...(draft.date && draft.time ? { hasExplicitOccurredTime: true } : {}),
      merchant,
      isPlaceholderMerchant: isPlaceholderMerchantName(merchant),
      ...(draft.description ? { description: draft.description } : {}),
      ...(draft.categoryId ? { suggestedCategoryId: draft.categoryId } : {}),
      ...(isBillDetail ? { isEnrichmentOnly: true } : {}),
      paymentChannel: draft.paymentChannel,
      ...(draft.fundingInstrument
        ? { fundingInstrument: draft.fundingInstrument }
        : {}),
      confidence: draft.review.required ? Math.min(draft.confidence, 0.65) : Math.max(draft.confidence, 0.8),
      fingerprint: computeEventFingerprint(event),
      parserId: 'ai_text_fallback',
    };
  } catch {
    return null;
  }
}
