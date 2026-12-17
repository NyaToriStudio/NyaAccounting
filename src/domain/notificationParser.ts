import { formatLocalDate } from './date';
import { isPlaceholderMerchantName } from './merchantMemory';
import { majorToMinor } from './money';
import type {
  CapturedEventRole,
  CapturedPaymentEvent,
  CurrencyCode,
  FundingInstrument,
  FundingInstrumentType,
  LocalDate,
  LocalTime,
  ParsedPaymentEvent,
  PaymentChannel,
  TransactionKind,
} from './types';

export const WECHAT_PACKAGE = 'com.tencent.mm';
export const ALIPAY_PACKAGE = 'com.eg.android.AlipayGphone';
export const CMB_PACKAGES = new Set([
  'cmb.pb',
  'com.cmbchina.ccd.pluto.cmbActivity',
]);
export const ICBC_PACKAGES = new Set(['com.icbc', 'com.icbc.elife']);
export const MYBANK_PACKAGE = 'com.mybank.android.phone';
export const GOOGLE_PLAY_PACKAGE = 'com.android.vending';
export const SMS_PACKAGES = new Set([
  'com.google.android.apps.messaging',
  'com.android.mms',
  'com.samsung.android.messaging',
  'com.miui.sms',
  'com.huawei.message',
  'com.coloros.mms',
  'com.vivo.message',
]);

export const THIRD_PARTY_CHANNEL_HINTS: ReadonlyArray<{
  channel: PaymentChannel;
  pattern: RegExp;
}> = [
  { channel: 'alipay', pattern: /支付宝|alipay/i },
  { channel: 'wechat_pay', pattern: /财付通|微信支付|tenpay|wechat/i },
  { channel: 'other', pattern: /google\s*\*|google\s*play/i },
];

const REPAYMENT_PATTERN =
  /信用卡还款|自动还款|账单还款|还款成功|已还款|还款入账|还花呗|花呗还款|白条还款|借呗还款|网商贷还款|归还/;
const REFUND_PATTERN =
  /退款|退货|退回|撤单|撤销成功|冲正|已退至|原路退回|refund/i;
const INVESTMENT_PATTERN =
  /理财申购|基金申购|基金赎回|理财赎回|买入基金|余额宝收益|股票|证券|国债逆回购/;
const TRANSFER_PATTERN =
  /转入余额宝|余额宝转出|转入零钱通|零钱通转出|转入余利宝|余利宝转出|提现|零钱提现|本人账户|同名账户|内部转账|账户互转|充值成功|已充值|转出至.*银行|转入至.*银行/;
const MYBANK_INTERNAL_PATTERN =
  /支付宝|余利宝|余额宝|提现|转入|转出|本人|同名|自动转存|活期\+/;
const EXPENSE_PATTERN =
  /消费|支出|付款|支付成功|已支付|已付款|扣款|代扣|缴费|实付|网上支付|快捷支付|刷卡|一卡通支出|人民币支出|转出给|charged|paid|payment|purchase/i;
const INCOME_PATTERN =
  /收款成功|已收款|收到转账|工资|代发|收入|到账(?!.*退)/;
const SETTLEMENT_PATTERN = /正式入账|账单入账|已入账|记账日/;
const SMS_BANK_GATE_PATTERN =
  /银行|尾号|消费|支出|扣款|代扣|退款|退货|还款|人民币|美元|港币|日元|欧元|英镑|CNY|USD|HKD|JPY|EUR|GBP/i;
const SMS_OTP_PATTERN = /验证码|校验码|动态码|动态密码|OTP|请勿泄露|切勿告知他人/i;

const CURRENCY_TOKEN_MAP: Record<string, CurrencyCode> = {
  '¥': 'CNY',
  '￥': 'CNY',
  rmb: 'CNY',
  cny: 'CNY',
  人民币: 'CNY',
  元: 'CNY',
  '$': 'USD',
  us$: 'USD',
  usd: 'USD',
  美元: 'USD',
  美金: 'USD',
  hk$: 'HKD',
  hkd: 'HKD',
  港币: 'HKD',
  港元: 'HKD',
  'jp¥': 'JPY',
  jpy: 'JPY',
  日元: 'JPY',
  日圆: 'JPY',
  '€': 'EUR',
  eur: 'EUR',
  欧元: 'EUR',
  '£': 'GBP',
  gbp: 'GBP',
  英镑: 'GBP',
  sgd: 'SGD',
  新币: 'SGD',
  新加坡元: 'SGD',
  nt$: 'TWD',
  twd: 'TWD',
  新台币: 'TWD',
  krw: 'KRW',
  韩元: 'KRW',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatDateTimeFromMs(timestampMs: number): {
  date: LocalDate;
  time: LocalTime;
} {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  const dateObj = new Date(safeMs);
  return {
    date: formatLocalDate(dateObj),
    time: `${pad2(dateObj.getHours())}:${pad2(dateObj.getMinutes())}:${pad2(dateObj.getSeconds())}`,
  };
}

function simpleStableHash(input: string): string {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeEventFingerprint(event: CapturedPaymentEvent): string {
  if (event.fingerprint && event.fingerprint.trim()) {
    return event.fingerprint.trim();
  }
  const key = event.notificationKey ?? event.id;
  const payload = `${event.source}|${event.packageName}|${key}|${event.postTimeMs}|${event.title.trim()}|${event.text.trim()}`;
  return `evt_${simpleStableHash(payload)}_${event.postTimeMs}`;
}

export function maskSensitivePaymentText(raw: string): string {
  return raw
    .replace(/\b\d{12,19}\b/g, (match) => `****${match.slice(-4)}`)
    .replace(/\b1[3-9]\d{9}\b/g, (match) => `${match.slice(0, 3)}****${match.slice(-4)}`)
    .replace(/\b\d{17}[\dXx]\b/g, '[ID]')
    .replace(/(?:余额|可用额度|剩余额度)[：:\s]*(?:人民币|CNY|¥|￥)?\s*[\d,]+(?:\.\d{1,2})?\s*元?/g, '余额[已脱敏]')
    .replace(/([（(]?\*?[\u4e00-\u9fa5]{0,2})(先生|女士)/g, '用户$2')
    .trim();
}

function mapCurrencyToken(token: string | undefined, defaultCurrency: CurrencyCode): CurrencyCode {
  if (!token) {
    return defaultCurrency;
  }
  const normalized = token.trim().toLowerCase().replace(/\s+/g, '');
  return CURRENCY_TOKEN_MAP[normalized] ?? defaultCurrency;
}

interface ExtractedAmount {
  amountMinor: number;
  currency: CurrencyCode;
}

function stripBalanceClauses(text: string): string {
  return text.replace(
    /(?:余额|可用额度|剩余额度|当前余额|账户余额|活期余额)[为是：:\s]*(?:人民币|美元|港币|日元|欧元|英镑|CNY|RMB|USD|HKD|JPY|EUR|GBP|¥|￥)?\s*[\d,]+(?:\.\d{1,2})?\s*(?:元|美元|港币|日元|欧元|英镑)?/gi,
    ' ',
  );
}

export function extractAmountAndCurrency(
  rawText: string,
  defaultCurrency: CurrencyCode = 'CNY',
): ExtractedAmount | null {
  const cleaned = stripBalanceClauses(rawText);

  // Prefix currency symbol/code/name: e.g. "人民币50.00元", "USD 9.99", "US$9.99", "¥32.5", "HK$78.00"
  const prefixPattern =
    /(US\$|HK\$|NT\$|JP¥|CNY|RMB|USD|HKD|JPY|EUR|GBP|SGD|TWD|KRW|人民币|美元|美金|港币|港元|日元|日圆|欧元|英镑|新加坡元|新币|新台币|韩元|[¥￥$€£])\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]{1,2}))?/i;
  const prefixMatch = prefixPattern.exec(cleaned);
  if (prefixMatch) {
    const currency = mapCurrencyToken(prefixMatch[1], defaultCurrency);
    const numeric = Number(`${prefixMatch[2].replace(/,/g, '')}${prefixMatch[3] ? `.${prefixMatch[3]}` : ''}`);
    const amountMinor = majorToMinor(numeric, currency);
    if (amountMinor !== null && amountMinor > 0) {
      return { amountMinor, currency };
    }
  }

  // Suffix currency name/code: e.g. "消费50.00元", "9.99 USD", "1200日元"
  const suffixPattern =
    /([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.([0-9]{1,2}))?\s*(元|人民币|美元|美金|港币|港元|日元|日圆|欧元|英镑|CNY|USD|HKD|JPY|EUR|GBP|SGD|TWD|KRW)(?!\w)/i;
  const suffixMatch = suffixPattern.exec(cleaned);
  if (suffixMatch) {
    const currency = mapCurrencyToken(suffixMatch[3], defaultCurrency);
    const numeric = Number(`${suffixMatch[1].replace(/,/g, '')}${suffixMatch[2] ? `.${suffixMatch[2]}` : ''}`);
    const amountMinor = majorToMinor(numeric, currency);
    if (amountMinor !== null && amountMinor > 0) {
      return { amountMinor, currency };
    }
  }

  return null;
}

function extractLast4(text: string): string | undefined {
  const match =
    /(?:尾号|卡号|账户|信用卡|储蓄卡|借记卡|一卡通|[*•·]{2,})\s*[为(（]?\s*(\d{4})\s*[)）]?/.exec(
      text,
    );
  return match?.[1];
}

function detectFundingType(text: string, issuer?: string): FundingInstrumentType {
  if (/信用卡|掌上生活|贷记卡|visa|mastercard|jcb|amex/i.test(text)) {
    return 'credit_card';
  }
  if (/花呗|白条|信用购|月付/.test(text)) {
    return 'credit_line';
  }
  if (/零钱|零钱通|余额|余额宝|余利宝/.test(text) && !/储蓄卡|借记卡|尾号/.test(text)) {
    return 'platform_balance';
  }
  if (/储蓄卡|借记卡|一卡通|e卡通|银行卡|尾号/.test(text) || issuer) {
    return 'debit_card';
  }
  return 'unknown';
}

function detectThirdPartyHint(text: string): PaymentChannel | undefined {
  for (const entry of THIRD_PARTY_CHANNEL_HINTS) {
    if (entry.pattern.test(text)) {
      return entry.channel;
    }
  }
  return undefined;
}

function detectBankIssuer(
  packageName: string,
  text: string,
): string | undefined {
  if (CMB_PACKAGES.has(packageName) || /招商银行|招行|掌上生活/.test(text)) {
    return '招商银行';
  }
  if (ICBC_PACKAGES.has(packageName) || /工商银行|工行|工银/.test(text)) {
    return '工商银行';
  }
  if (packageName === MYBANK_PACKAGE || /网商银行/.test(text)) {
    return '网商银行';
  }
  const genericBank = /(建设银行|农业银行|中国银行|交通银行|邮储银行|平安银行|浦发银行|中信银行|兴业银行|民生银行|光大银行|广发银行|华夏银行|北京银行|上海银行|宁波银行)/.exec(
    text,
  );
  return genericBank?.[1];
}

function cleanMerchant(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  return raw
    .replace(/^[：:\-—\s【\[「『]+/, '')
    .replace(/[，。,.；;！!】\]」』\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function extractMerchantFromText(
  text: string,
  fallback: string,
): { merchant: string; isPlaceholder: boolean } {
  const patterns = [
    /(?:收款方|商户名称|交易商户|对方户名|商户|商家|付款给|支付给|向)[：:\s]+([^\n，。,；;（()）]{2,60})/,
    /在\s*([^\s，。,；;]{2,40}?)\s*(?:消费|支付|付款|成功支付|刷卡)/,
    /(?:支付宝|财付通|微信支付|银联|网联)[-—]([^\n，。,；;（()）]{2,40})/,
    /(GOOGLE\s*\*[^\n，。,；;（()）]{1,40})/i,
    /(?:Google Play)\s*[：:\-—]\s*([^\n，。,；;]{2,50})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const candidate = cleanMerchant(match?.[1]);
    if (candidate && !/^\d+(?:\.\d+)?$/.test(candidate)) {
      return {
        merchant: candidate,
        isPlaceholder: isPlaceholderMerchantName(candidate),
      };
    }
  }
  return {
    merchant: fallback,
    isPlaceholder: true,
  };
}

function classifyKind(
  combined: string,
  options: { isMybank?: boolean; isWechatOrAlipay?: boolean } = {},
): TransactionKind | null {
  if (REPAYMENT_PATTERN.test(combined)) {
    return 'repayment';
  }
  if (REFUND_PATTERN.test(combined)) {
    return 'refund';
  }
  if (INVESTMENT_PATTERN.test(combined)) {
    return 'investment';
  }
  if (options.isMybank && MYBANK_INTERNAL_PATTERN.test(combined) && !/消费|商户|付款给/.test(combined)) {
    return 'transfer';
  }
  if (TRANSFER_PATTERN.test(combined)) {
    return 'transfer';
  }
  if (EXPENSE_PATTERN.test(combined)) {
    return 'expense';
  }
  if (INCOME_PATTERN.test(combined)) {
    return 'income';
  }
  return null;
}

/**
 * Mirrors the fine-grained native filter so non-payment chats and OTP SMS
 * messages never turn into ledger entries or reach AI fallback.
 */
export function isLikelyPaymentNotification(
  event: Pick<CapturedPaymentEvent, 'source' | 'packageName' | 'title' | 'text'>,
): boolean {
  if (event.source === 'shortcut') {
    return Boolean(`${event.title} ${event.text}`.trim());
  }
  const combined = `${event.title} ${event.text}`.trim();
  if (!combined) {
    return false;
  }
  if (SMS_OTP_PATTERN.test(combined)) {
    return false;
  }
  if (event.packageName === WECHAT_PACKAGE) {
    if (event.source === 'accessibility') {
      return /支付成功|已支付|付款成功/.test(combined);
    }
    return /微信支付|微信收款|收付款|服务通知|银行|支付凭证|扣费|扣款|退款/.test(
      combined,
    );
  }
  if (SMS_PACKAGES.has(event.packageName)) {
    return SMS_BANK_GATE_PATTERN.test(combined);
  }
  return true;
}

function buildFundingInstrument(
  text: string,
  issuer?: string,
): FundingInstrument | undefined {
  const last4 = extractLast4(text);
  const type = detectFundingType(text, issuer);
  if (!issuer && !last4 && type === 'unknown') {
    return undefined;
  }
  const label = [issuer, last4 ? `尾号${last4}` : undefined]
    .filter(Boolean)
    .join(' ');
  return {
    type,
    ...(issuer ? { issuer } : {}),
    ...(label ? { label } : {}),
    ...(last4 ? { last4 } : {}),
  };
}

function resolveRole(
  packageName: string,
  issuer: string | undefined,
  paymentChannel: PaymentChannel,
): CapturedEventRole {
  if (
    packageName === WECHAT_PACKAGE ||
    packageName === ALIPAY_PACKAGE ||
    packageName === GOOGLE_PLAY_PACKAGE
  ) {
    // WeChat service account notification from a bank acts as backend.
    if (
      packageName === WECHAT_PACKAGE &&
      issuer &&
      paymentChannel === 'bank_app'
    ) {
      return 'backend';
    }
    return 'frontend';
  }
  if (
    CMB_PACKAGES.has(packageName) ||
    ICBC_PACKAGES.has(packageName) ||
    packageName === MYBANK_PACKAGE ||
    SMS_PACKAGES.has(packageName) ||
    issuer
  ) {
    return 'backend';
  }
  return 'unknown';
}

export function parsePaymentEvent(
  event: CapturedPaymentEvent,
  defaultCurrency: CurrencyCode = 'CNY',
): ParsedPaymentEvent | null {
  if (!isLikelyPaymentNotification(event)) {
    return null;
  }

  const title = event.title.trim();
  const text = event.text.trim();
  const combined = `${title}\n${text}`.trim();
  const { date, time } = formatDateTimeFromMs(event.postTimeMs);
  const fingerprint = computeEventFingerprint(event);
  const pkg = event.packageName.trim();

  // 1. WeChat (notification + accessibility payment success page)
  if (pkg === WECHAT_PACKAGE || (event.source === 'shortcut' && /微信支付/.test(combined) && !/尾号\d{4}/.test(combined))) {
    const wechatBankIssuer =
      !/微信支付凭证|微信支付已/.test(combined) && /招商银行|工商银行|网商银行/.test(title)
        ? detectBankIssuer(pkg, combined)
        : undefined;
    if (!wechatBankIssuer) {
      const amount = extractAmountAndCurrency(combined, defaultCurrency);
      if (!amount) return null;
      const kind =
        event.source === 'accessibility'
          ? 'expense'
          : classifyKind(combined, { isWechatOrAlipay: true }) ??
            (/微信支付凭证|支付成功|已支付|付款/.test(combined) ? 'expense' : null);
      if (!kind) return null;
      const { merchant, isPlaceholder } = extractMerchantFromText(
        combined,
        kind === 'refund' ? '微信退款' : '微信消费',
      );
      const bankInText = detectBankIssuer('', combined);
      return {
        eventId: event.id,
        source: event.source,
        role: 'frontend',
        kind,
        amountMinor: amount.amountMinor,
        currency: amount.currency,
        date,
        time,
        merchant,
        isPlaceholderMerchant: isPlaceholder,
        paymentChannel: 'wechat_pay',
        fundingInstrument: buildFundingInstrument(combined, bankInText),
        confidence: isPlaceholder ? 0.8 : 0.94,
        fingerprint,
        parserId: event.source === 'accessibility' ? 'wechat_accessibility' : 'wechat_notification',
      };
    }
  }

  // 2. Alipay (notification + accessibility payment success page)
  if (pkg === ALIPAY_PACKAGE) {
    const amount = extractAmountAndCurrency(combined, defaultCurrency);
    if (!amount) return null;
    const kind =
      event.source === 'accessibility'
        ? 'expense'
        : classifyKind(combined, { isWechatOrAlipay: true }) ??
          (/支出|付款成功|支付成功|已支付|扣款/.test(combined) ? 'expense' : null);
    if (!kind) return null;
    const { merchant, isPlaceholder } = extractMerchantFromText(
      combined,
      kind === 'refund' ? '支付宝退款' : '支付宝消费',
    );
    const bankInText = detectBankIssuer('', combined);
    return {
      eventId: event.id,
      source: event.source,
      role: 'frontend',
      kind,
      amountMinor: amount.amountMinor,
      currency: amount.currency,
      date,
      time,
      merchant,
      isPlaceholderMerchant: isPlaceholder,
      paymentChannel: 'alipay',
      fundingInstrument: buildFundingInstrument(combined, bankInText),
      confidence: isPlaceholder ? 0.8 : 0.94,
      fingerprint,
      parserId: event.source === 'accessibility' ? 'alipay_accessibility' : 'alipay_notification',
    };
  }

  // 3. Google Play
  if (pkg === GOOGLE_PLAY_PACKAGE) {
    const amount = extractAmountAndCurrency(combined, 'USD');
    if (!amount) return null;
    const kind = classifyKind(combined) ?? 'expense';
    const { merchant, isPlaceholder } = extractMerchantFromText(
      combined,
      'Google Play',
    );
    return {
      eventId: event.id,
      source: event.source,
      role: 'frontend',
      kind,
      amountMinor: amount.amountMinor,
      currency: amount.currency,
      date,
      time,
      merchant: isPlaceholder ? 'Google Play' : merchant,
      isPlaceholderMerchant: isPlaceholder,
      description: title && title !== 'Google Play' ? title : undefined,
      paymentChannel: 'other',
      thirdPartyChannelHint: 'other',
      confidence: 0.92,
      fingerprint,
      parserId: 'google_play_notification',
    };
  }

  // 4. Banks (CMB, ICBC, MYbank) + SMS notifications + iOS shortcuts
  const issuer = detectBankIssuer(pkg, combined);
  const isMybank = pkg === MYBANK_PACKAGE || issuer === '网商银行';
  const amount = extractAmountAndCurrency(combined, defaultCurrency);
  if (!amount) return null;

  const kind = classifyKind(combined, { isMybank });
  if (!kind) return null;

  const thirdPartyHint = detectThirdPartyHint(combined);
  const fallbackMerchant =
    thirdPartyHint === 'alipay'
      ? '支付宝消费'
      : thirdPartyHint === 'wechat_pay'
        ? '微信消费'
        : /google\s*\*/i.test(combined)
          ? 'Google Play'
          : issuer
            ? `${issuer}消费`
            : '银行卡消费';
  const { merchant, isPlaceholder } = extractMerchantFromText(
    combined,
    kind === 'refund' ? `${issuer ?? '银行'}退款` : fallbackMerchant,
  );
  const paymentChannel: PaymentChannel =
    thirdPartyHint === 'alipay' || thirdPartyHint === 'wechat_pay'
      ? thirdPartyHint
      : 'bank_app';
  const role = resolveRole(pkg, issuer, 'bank_app');
  const parserId =
    issuer === '招商银行'
      ? 'cmb_bank'
      : issuer === '工商银行'
        ? 'icbc_bank'
        : issuer === '网商银行'
          ? 'mybank'
          : SMS_PACKAGES.has(pkg)
            ? 'sms_bank'
            : event.source === 'shortcut'
              ? 'shortcut_text'
              : 'generic_bank';

  return {
    eventId: event.id,
    source: event.source,
    role,
    kind,
    amountMinor: amount.amountMinor,
    currency: amount.currency,
    date,
    time,
    merchant,
    isPlaceholderMerchant: isPlaceholder,
    paymentChannel,
    fundingInstrument: buildFundingInstrument(combined, issuer),
    ...(thirdPartyHint ? { thirdPartyChannelHint: thirdPartyHint } : {}),
    ...(SETTLEMENT_PATTERN.test(combined) ? { isSettlementNotice: true } : {}),
    confidence: isPlaceholder ? 0.78 : 0.9,
    fingerprint,
    parserId,
  };
}
