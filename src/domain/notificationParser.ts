import { formatLocalDate } from './date';
import { isPlaceholderMerchantName } from './merchantMemory';
import { majorToMinor } from './money';
import type {
  CapturedEventRole,
  CapturedPaymentEvent,
  CategoryId,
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
  /理财申购|基金申购|基金赎回|理财赎回|买入基金|基金买入|基金定投|银行卡定投|定投扣款|定投成功|定投金额|定投受理|定投计划|定投确认|自动申购|申购成功|申购确认|份额确认|基金转换|认购成功|余额宝收益|余额宝[^。\n]{0,24}(?:定时转入|自动转入|定投)|余利宝[^。\n]{0,24}(?:定时转入|自动转入|定投)|零钱通[^。\n]{0,24}(?:定时转入|自动转入|定投)|蚂蚁基金|蚂蚁财富|天天基金|腾讯理财通|微信理财通|理财通|基金销售|基金管理|理财产品|定期理财|活期理财|稳健理财|固收\+|货币基金|债券基金|指数基金|混合基金|ETF|QDII|LOF|FOF|联接[A-Za-z]|股票|证券|国债逆回购|存金宝|积存金|黄金积存|养老金|个人养老金|朝朝宝|朝朝盈|月月宝|周周宝|日日宝|活钱\+|帮你投|投顾|易方达|华夏基金|华安基金|广发基金|富国基金|招商基金|南方基金|博时基金|天弘基金|中欧基金|景顺长城|汇添富|工银瑞信|嘉实基金|鹏华基金|兴全基金|交银施罗德|国泰基金|银华基金|诺安基金|买入[^。，\n]{1,40}(?:基金|理财)|(?:基金|理财)[^。，\n]{0,40}(?:买入|申购|定投|扣款|确认成功)/i;
const TRANSFER_PATTERN =
  /转入余额宝|余额宝转出|转入零钱通|零钱通转出|转入余利宝|余利宝转出|余额宝[^。\n]{0,24}(?:转入|转出)|余利宝[^。\n]{0,24}(?:转入|转出)|零钱通[^。\n]{0,24}(?:转入|转出)|定时转入|自动转入|提现|零钱提现|本人账户|同名账户|内部转账|账户互转|充值成功|已充值|转出至.*银行|转入至.*银行/;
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
const REDACTED_NOTIFICATION_PATTERN = /已隐藏敏感通知内容|敏感通知内容已隐藏/;
const ALIPAY_SPAM_PATTERN =
  /能量快成熟|绿色能量|蚂蚁庄园|小鸡|芝麻粒|炼金|自选股|自选资金流向|农场|浇水|施肥|快来收我|总资产收益更新提醒|总资产理财收益已更新/;
const ALIPAY_PAYMENT_GATE_PATTERN =
  /交易提醒|网商银行|支出|支付|付款|扣款|消费|退款|退货|还款|基金|定投|申购|赎回|买入|理财|余额宝|余利宝|转账|转入|转出|花呗|借呗|账单|收款/;
const A11Y_HOME_EXCLUSION_PATTERN = /松开刷新|扫一扫|收付款|我的小程序/;
const A11Y_NOISE_TOKEN_PATTERN =
  /^(?:支付成功|付款成功|交易成功|账单详情|交易详情|回首页|返回首页|完成|翻译本页|付款方式|支付方式|收款方|商户全称|商户名称|交易商户|商品说明|交易时间|创建时间|支付时间|消费时间|记账时间|记账日|交易单号|商户单号|订单号|当前状态|交易状态|账单分类|账单管理|我的消费图鉴|开通记账本|自动生成标签统计报告|计入收支|开关|标签|请选择|标签和备注|备注|添加|查看往来记录|查看详情|详情|返回|关闭|优惠|立减|红包|更多|安全保障|有疑问|对此订单有疑问|对订单有疑惑|全部账单|全部|¥|￥)$/;
const A11Y_FUNDING_TOKEN_PATTERN =
  /储蓄卡|信用卡|借记卡|花呗|余额宝|余利宝|零钱通|零钱|网商银行|银行.*\(\d{4}\)|尾号\d{4}/;
const A11Y_PURE_AMOUNT_PATTERN =
  /^[¥￥$€£+-]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?\s*(?:元|美元|港币|日元|欧元|英镑|USD|HKD|JPY|EUR|GBP|CNY)?$/i;
const A11Y_TECHNICAL_NOISE_PATTERN = /_icon_|_img_|^ic_|^btn_|^iv_|drawable/i;
const A11Y_OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9*+/=_-]{18,}$/;

/**
 * Declarative mapping from official platform bill categories (Alipay / WeChat / bank detail pages)
 * to non-spending transaction kinds so financial products and transfers are excluded globally.
 */
const PLATFORM_CATEGORY_TO_KIND: ReadonlyArray<{
  pattern: RegExp;
  kind: TransactionKind;
}> = [
  { pattern: /投资理财|基金|理财|股票|证券|金融理财|保险理财/, kind: 'investment' },
  { pattern: /信用借还|信用卡还款|还款|借还/, kind: 'repayment' },
  { pattern: /账户存取|内部转账|资金转入|资金转出|余额宝转|零钱通转/, kind: 'transfer' },
];

/**
 * Declarative mapping from official platform spending categories to built-in Nya categories.
 */
const PLATFORM_CATEGORY_TO_CATEGORY_ID: ReadonlyArray<{
  pattern: RegExp;
  categoryId: CategoryId;
}> = [
  { pattern: /餐饮|美食|外卖|咖啡|饮品|生鲜/, categoryId: 'food' },
  { pattern: /交通|出行|打车|地铁|公交|铁路|加油|停车/, categoryId: 'transport' },
  { pattern: /数码|电器|手机|软件|会员|订阅|云服务|通讯/, categoryId: 'digital' },
  { pattern: /日用|百货|服饰|装扮|美容|美发|母婴|生活服务|购物|超市/, categoryId: 'daily' },
  { pattern: /住房|物业|房租|水电|燃气|家居|家装/, categoryId: 'housing' },
  { pattern: /医疗|健康|医药|医院|体检/, categoryId: 'health' },
  { pattern: /教育|培训|书籍|学习|文教/, categoryId: 'learning' },
  { pattern: /娱乐|运动|户外|游戏|影音|电影|演出/, categoryId: 'leisure' },
  { pattern: /旅行|旅游|酒店|住宿|机票|景点/, categoryId: 'travel' },
  { pattern: /人情|往来|亲友|礼物|红包/, categoryId: 'social' },
];

const TRUNCATED_PAYMENT_HINT_PATTERN =
  /(?:您在|您尾号|尾号\d{4}|刷卡|消费|支出|扣款|快捷支付|网上支付|交易提醒|支付).*(?:有一笔|\.\.\.|…)|(?:\.\.\.|…)$/;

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
  // Normalize split currency symbol nodes like "¥，24.00" or "￥, 24.00" from accessibility trees.
  const normalizedSplitCurrency = rawText.replace(/([¥￥])\s*[，,]\s*(\d)/g, '$1$2');
  const cleaned = stripBalanceClauses(normalizedSplitCurrency);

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

  // Signed decimal amount commonly shown on bill detail pages (e.g. "-13.00", "，-57.44，")
  const signedMatch = /(?:^|[\s，,\n])[+-]([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\.([0-9]{2})(?=$|[\s，,\n。])/.exec(
    cleaned,
  );
  if (signedMatch) {
    const numeric = Number(`${signedMatch[1].replace(/,/g, '')}.${signedMatch[2]}`);
    const amountMinor = majorToMinor(numeric, defaultCurrency);
    if (amountMinor !== null && amountMinor > 0) {
      return { amountMinor, currency: defaultCurrency };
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
    .replace(/(?:有一笔.*|消费.*|支付.*|刷卡.*)$/u, (match, offset) =>
      offset >= 3 ? '' : match,
    )
    .replace(/\s+\S+\.[a-z]{2,}\/\S*(?:\s+[A-Z]{2})*$/i, '')
    .replace(/[，。,.；;！!】\]」』…\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function isTechnicalNoiseToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return true;
  if (A11Y_TECHNICAL_NOISE_PATTERN.test(trimmed)) return true;
  if (A11Y_OPAQUE_TOKEN_PATTERN.test(trimmed) && !/[\u4e00-\u9fa5\s]/.test(trimmed)) {
    return true;
  }
  return false;
}

function extractMerchantFromText(
  text: string,
  fallback: string,
): { merchant: string; isPlaceholder: boolean } {
  const patterns = [
    /(?:收款方|商户全称|商户名称|交易商户|对方户名|交易对方|商户|商家|付款给|支付给|向)[：:\s]+([^\n，。,；;（()）]{2,60})/,
    /您在\s*([^\n，。,；;]{2,60}?)\s*(?:有一笔|消费|支付|付款|成功支付|刷卡)/,
    /在\s*([^\s，。,；;]{2,40}?)\s*(?:消费|支付|付款|成功支付|刷卡)/,
    /(?:支付宝|财付通|微信支付|银联|网联)[-—]([^\n，。,；;（()）]{2,40})/,
    /(GOOGLE\s*\*[^\n，。,；;（()）]{1,60})/i,
    /(?:Google Play)\s*[：:\-—]\s*([^\n，。,；;]{2,50})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const candidate = cleanMerchant(match?.[1]);
    if (
      candidate &&
      !/^\d+(?:\.\d+)?$/.test(candidate) &&
      !isTechnicalNoiseToken(candidate) &&
      !A11Y_NOISE_TOKEN_PATTERN.test(candidate)
    ) {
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

function classifyPlatformCategory(platformCategory: string | undefined): {
  kind?: TransactionKind;
  suggestedCategoryId?: CategoryId;
} {
  if (!platformCategory) return {};
  for (const entry of PLATFORM_CATEGORY_TO_KIND) {
    if (entry.pattern.test(platformCategory)) {
      return { kind: entry.kind };
    }
  }
  for (const entry of PLATFORM_CATEGORY_TO_CATEGORY_ID) {
    if (entry.pattern.test(platformCategory)) {
      return { suggestedCategoryId: entry.categoryId };
    }
  }
  return {};
}

function classifyKind(
  combined: string,
  options: {
    isMybank?: boolean;
    isWechatOrAlipay?: boolean;
    platformCategory?: string;
  } = {},
): TransactionKind | null {
  const platformMapped = classifyPlatformCategory(options.platformCategory);
  if (platformMapped.kind) {
    return platformMapped.kind;
  }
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

function parseExplicitDateTime(raw: string | undefined): {
  date: LocalDate;
  time: LocalTime;
} | null {
  if (!raw) return null;
  const match = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(
    raw,
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  return {
    date: `${year}-${pad2(month)}-${pad2(day)}` as LocalDate,
    time: `${pad2(hour)}:${pad2(minute)}:${pad2(second)}` as LocalTime,
  };
}

interface StructuredAccessibilityFields {
  merchant: string;
  isPlaceholder: boolean;
  description?: string;
  occurredDate?: LocalDate;
  occurredTime?: LocalTime;
  platformCategory?: string;
  suggestedCategoryId?: CategoryId;
}

/**
 * Extracts structured fields from accessibility captures in both:
 * 1) structured KV lines ("账单分类：投资理财\n创建时间：2026-12-19 09:37:41"), and
 * 2) legacy comma-delimited accessibility node dumps.
 */
function extractAccessibilityFields(
  text: string,
  fallback: string,
): StructuredAccessibilityFields {
  const kv = new Map<string, string>();
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const kvMatch = /^([\u4e00-\u9fa5A-Za-z]{2,12})[：:]\s*(.+)$/.exec(line);
    if (kvMatch) {
      const key = kvMatch[1].trim();
      const val = kvMatch[2].trim();
      if (val && !isTechnicalNoiseToken(val) && !A11Y_NOISE_TOKEN_PATTERN.test(val)) {
        kv.set(key, val);
      }
    }
  }

  const tokens = text
    .split(/[，,\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  for (let i = 0; i < tokens.length - 1; i += 1) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (
      /^(?:收款方|商户全称|商户名称|交易商户|对方户名|交易对方|商品说明|商品|订单信息|创建时间|交易时间|支付时间|消费时间|记账时间|账单分类|交易类型|付款方式|支付方式)$/.test(
        token,
      ) &&
      next &&
      !kv.has(token) &&
      !isTechnicalNoiseToken(next) &&
      !A11Y_NOISE_TOKEN_PATTERN.test(next) &&
      !A11Y_PURE_AMOUNT_PATTERN.test(next)
    ) {
      kv.set(token, next);
    }
  }

  const occurred =
    parseExplicitDateTime(
      kv.get('创建时间') ??
        kv.get('交易时间') ??
        kv.get('支付时间') ??
        kv.get('消费时间') ??
        kv.get('记账时间'),
    ) ??
    parseExplicitDateTime(
      /(?:创建时间|交易时间|支付时间|消费时间|记账时间)[：:，,\s]+(\d{4}[-/]\d{1,2}[-/]\d{1,2}[\sT]+\d{1,2}:\d{2}(?::\d{2})?)/.exec(
        text,
      )?.[1],
    );

  const platformCategory = kv.get('账单分类') ?? kv.get('交易类型');
  const { suggestedCategoryId } = classifyPlatformCategory(platformCategory);

  const explicitMerchant = cleanMerchant(
    kv.get('收款方') ??
      kv.get('商户全称') ??
      kv.get('商户名称') ??
      kv.get('交易商户') ??
      kv.get('对方户名') ??
      kv.get('交易对方'),
  );
  const explicitDescription = cleanMerchant(
    kv.get('商品说明') ?? kv.get('商品') ?? kv.get('订单信息') ?? kv.get('交易详情'),
  );

  const commonExtra = {
    ...(explicitDescription && !isTechnicalNoiseToken(explicitDescription)
      ? { description: explicitDescription }
      : {}),
    ...(occurred
      ? { occurredDate: occurred.date, occurredTime: occurred.time }
      : {}),
    ...(platformCategory ? { platformCategory } : {}),
    ...(suggestedCategoryId ? { suggestedCategoryId } : {}),
  };

  if (explicitMerchant && !isTechnicalNoiseToken(explicitMerchant)) {
    return {
      merchant: explicitMerchant,
      isPlaceholder: isPlaceholderMerchantName(explicitMerchant),
      ...commonExtra,
    };
  }

  // Try inline label syntax (e.g. "收款方：星巴克")
  const inline = extractMerchantFromText(text, '');
  if (inline.merchant && !inline.isPlaceholder) {
    return {
      merchant: inline.merchant,
      isPlaceholder: false,
      ...commonExtra,
    };
  }

  // Pick a concrete non-noise token adjacent to an amount token, or the first non-noise token.
  const isCandidate = (token: string): boolean => {
    if (isTechnicalNoiseToken(token)) return false;
    if (/^[\u4e00-\u9fa5A-Za-z]{2,12}[：:]/.test(token)) return false;
    const cleaned = cleanMerchant(token);
    if (cleaned.length < 2 || cleaned.length > 48) return false;
    if (A11Y_NOISE_TOKEN_PATTERN.test(cleaned)) return false;
    if (A11Y_FUNDING_TOKEN_PATTERN.test(cleaned)) return false;
    if (A11Y_PURE_AMOUNT_PATTERN.test(cleaned)) return false;
    if (/^\d{4}[-/]\d{2}[-/]\d{2}/.test(cleaned) || /^\d{10,}$/.test(cleaned)) return false;
    if (/^(?:已支付|支付方式|已扣款|交易关闭|投资理财|餐饮美食|交通出行|信用借还)$/.test(cleaned)) {
      return false;
    }
    if (isPlaceholderMerchantName(cleaned)) return false;
    return true;
  };

  for (let i = 1; i < tokens.length; i += 1) {
    if (A11Y_PURE_AMOUNT_PATTERN.test(tokens[i]) && isCandidate(tokens[i - 1])) {
      return {
        merchant: cleanMerchant(tokens[i - 1]),
        isPlaceholder: false,
        ...commonExtra,
      };
    }
  }

  const firstCandidate = tokens.find(isCandidate);
  if (firstCandidate) {
    return {
      merchant: cleanMerchant(firstCandidate),
      isPlaceholder: false,
      ...commonExtra,
    };
  }

  return {
    merchant: fallback,
    isPlaceholder: true,
    ...commonExtra,
  };
}

function parseFundConfirmationDetails(
  combined: string,
  defaultCurrency: CurrencyCode,
): { originalPurchaseDate?: LocalDate; confirmedTotalMinor?: number } | null {
  if (!/基金申购确认成功|基金已确认成功|定投确认成功|申购确认成功|份额确认成功/.test(combined)) {
    return null;
  }
  const dateMatch = /(?:你于|于)(\d{4}-\d{2}-\d{2})(?:买入|申购|定投)/.exec(combined);
  const confirmedMatch = /确认金额[：:\s]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*元/.exec(combined);
  const feeMatch = /手续费[：:\s]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*元/.exec(combined);
  const confirmedMinor = confirmedMatch
    ? majorToMinor(Number(confirmedMatch[1].replace(/,/g, '')), defaultCurrency)
    : null;
  const feeMinor = feeMatch
    ? majorToMinor(Number(feeMatch[1].replace(/,/g, '')), defaultCurrency)
    : 0;
  const confirmedTotalMinor =
    confirmedMinor !== null && confirmedMinor > 0
      ? confirmedMinor + (feeMinor ?? 0)
      : undefined;
  return {
    ...(dateMatch ? { originalPurchaseDate: dateMatch[1] as LocalDate } : {}),
    ...(confirmedTotalMinor ? { confirmedTotalMinor } : {}),
  };
}

function extractDescriptionFromText(text: string): string | undefined {
  const match = /(?:商品说明|商品名称|商品|订单信息|交易说明)[：:\s]+([^\n，。,；;]{2,80})/.exec(text);
  const cleaned = cleanMerchant(match?.[1]);
  return cleaned || undefined;
}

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
  if (REDACTED_NOTIFICATION_PATTERN.test(combined)) {
    return false;
  }
  if (event.source === 'accessibility' && A11Y_HOME_EXCLUSION_PATTERN.test(combined)) {
    return false;
  }
  if (event.packageName === WECHAT_PACKAGE) {
    if (event.source === 'accessibility') {
      return /支付成功|已支付|付款成功|账单详情|交易详情/.test(combined);
    }
    return /微信支付|微信收款|收付款|服务通知|银行|招商|工银|信用卡|支付凭证|扣费|扣款|退款|交易提醒|动账/.test(
      combined,
    );
  }
  if (event.packageName === ALIPAY_PACKAGE) {
    if (event.source === 'accessibility') {
      return /支付成功|已支付|付款成功|账单详情|交易详情/.test(combined);
    }
    if (ALIPAY_SPAM_PATTERN.test(combined)) {
      return false;
    }
    if (!/\d/.test(combined)) {
      return false;
    }
    return ALIPAY_PAYMENT_GATE_PATTERN.test(combined);
  }
  if (SMS_PACKAGES.has(event.packageName)) {
    return SMS_BANK_GATE_PATTERN.test(combined);
  }
  return true;
}

/**
 * Returns true only when an unparsed event looks like a real payment/transaction
 * notice containing a monetary amount, preventing spam or redacted notifications
 * from consuming AI fallback quota.
 */
export function shouldTryAiFallback(
  event: Pick<CapturedPaymentEvent, 'source' | 'packageName' | 'title' | 'text'>,
  defaultCurrency: CurrencyCode = 'CNY',
): boolean {
  if (!isLikelyPaymentNotification(event)) {
    return false;
  }
  const combined = `${event.title}\n${event.text}`.trim();
  return extractAmountAndCurrency(combined, defaultCurrency) !== null;
}

/**
 * Returns true when a rule-parsed event is still structurally ambiguous or complex
 * enough to benefit from optional masked AI semantic refinement (e.g. a rich bill
 * detail page whose merchant/category could not be resolved by deterministic KV rules,
 * or a non-standard bank notice with placeholder merchant).
 */
export function shouldRefineWithAi(
  event: Pick<CapturedPaymentEvent, 'source' | 'packageName' | 'title' | 'text'>,
  parsed: ParsedPaymentEvent,
): boolean {
  if (parsed.isAmountMissing || parsed.isGenericDeduction) {
    return false;
  }
  if (parsed.kind !== 'expense' && parsed.kind !== 'refund') {
    return false;
  }
  // Never waste AI quota on tiny generic 1-line notices that literally lack a merchant.
  if (event.source === 'notification' && event.text.trim().length < 24) {
    return false;
  }
  // Rich accessibility pages that still ended up with a placeholder merchant or unknown category.
  if (event.source === 'accessibility' && parsed.isPlaceholderMerchant) {
    return true;
  }
  // Non-standard long bank/SMS notices that still fell back to a placeholder merchant.
  if (
    event.source === 'notification' &&
    parsed.isPlaceholderMerchant &&
    parsed.role === 'backend' &&
    event.text.trim().length >= 30
  ) {
    return true;
  }
  return false;
}

export function inferEventRole(
  event: Pick<CapturedPaymentEvent, 'packageName' | 'title' | 'text'>,
): CapturedEventRole {
  const combined = `${event.title}\n${event.text}`;
  if (event.packageName === ALIPAY_PACKAGE && /网商银行/.test(event.title)) {
    return 'backend';
  }
  const issuer = detectBankIssuer(event.packageName, combined);
  return resolveRole(event.packageName, issuer, issuer ? 'bank_app' : 'unknown');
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
      const isBillDetail =
        event.source === 'accessibility' && /账单详情|交易详情/.test(title);
      const preliminaryKind =
        classifyKind(combined, { isWechatOrAlipay: true }) ??
        (event.source === 'accessibility'
          ? 'expense'
          : /微信支付凭证|支付成功|已支付|付款/.test(combined)
            ? 'expense'
            : null);
      const fallback = preliminaryKind === 'refund' ? '微信退款' : '微信消费';
      const extracted =
        event.source === 'accessibility'
          ? extractAccessibilityFields(text, fallback)
          : {
              ...extractMerchantFromText(combined, fallback),
              description: extractDescriptionFromText(combined),
              occurredDate: undefined,
              occurredTime: undefined,
              platformCategory: undefined,
              suggestedCategoryId: undefined,
            };
      const kind =
        classifyKind(combined, {
          isWechatOrAlipay: true,
          platformCategory: extracted.platformCategory,
        }) ??
        (event.source === 'accessibility'
          ? 'expense'
          : /微信支付凭证|支付成功|已支付|付款/.test(combined)
            ? 'expense'
            : null);
      if (!kind) return null;
      const {
        merchant,
        isPlaceholder,
        description,
        occurredDate,
        occurredTime,
        platformCategory,
        suggestedCategoryId,
      } = extracted;
      const effectiveDate = occurredDate ?? date;
      const effectiveTime = occurredTime ?? time;
      const bankInText = detectBankIssuer('', combined);
      return {
        eventId: event.id,
        source: event.source,
        role: 'frontend',
        kind,
        amountMinor: amount.amountMinor,
        currency: amount.currency,
        date: effectiveDate,
        time: effectiveTime,
        ...(occurredDate ? { hasExplicitOccurredTime: true } : {}),
        merchant,
        isPlaceholderMerchant: isPlaceholder,
        ...(description ? { description } : {}),
        ...(platformCategory ? { platformCategory } : {}),
        ...(suggestedCategoryId ? { suggestedCategoryId } : {}),
        ...(isBillDetail ? { isEnrichmentOnly: true } : {}),
        paymentChannel: 'wechat_pay',
        fundingInstrument: buildFundingInstrument(combined, bankInText),
        confidence: isPlaceholder ? 0.8 : 0.94,
        fingerprint,
        parserId: isBillDetail
          ? 'wechat_bill_detail'
          : event.source === 'accessibility'
            ? 'wechat_accessibility'
            : 'wechat_notification',
      };
    }
  }

  // 2. Alipay (notification + accessibility payment success page + embedded MYbank notice)
  if (pkg === ALIPAY_PACKAGE) {
    // 2a. Embedded MYbank service notice inside Alipay (e.g. "网商银行交易提醒 / 支付宝支付57.54元")
    if (event.source === 'notification' && /网商银行/.test(title)) {
      const amount = extractAmountAndCurrency(combined, defaultCurrency);
      if (!amount) return null;
      const kind =
        classifyKind(combined, { isMybank: false }) ??
        (/支付宝支付|快捷支付|支付|扣款|支出/.test(text) ? 'expense' : null);
      if (!kind) return null;
      const fallback = kind === 'refund' ? '网商银行退款' : '支付宝消费';
      const { merchant, isPlaceholder } = extractMerchantFromText(combined, fallback);
      return {
        eventId: event.id,
        source: event.source,
        role: 'backend',
        kind,
        amountMinor: amount.amountMinor,
        currency: amount.currency,
        date,
        time,
        merchant,
        isPlaceholderMerchant: isPlaceholder,
        paymentChannel: 'alipay',
        thirdPartyChannelHint: 'alipay',
        fundingInstrument: buildFundingInstrument(combined, '网商银行'),
        confidence: 0.92,
        fingerprint,
        parserId: 'alipay_mybank_notice',
      };
    }

    const amount = extractAmountAndCurrency(combined, defaultCurrency);
    if (!amount) return null;
    const isBillDetail =
      event.source === 'accessibility' && /账单详情|交易详情/.test(title);
    const preliminaryKind =
      classifyKind(combined, { isWechatOrAlipay: true }) ??
      (event.source === 'accessibility'
        ? 'expense'
        : /支出|付款成功|支付成功|已支付|扣款/.test(combined)
          ? 'expense'
          : null);
    const fallback = preliminaryKind === 'refund' ? '支付宝退款' : '支付宝消费';
    const extracted =
      event.source === 'accessibility'
        ? extractAccessibilityFields(text, fallback)
        : {
            ...extractMerchantFromText(combined, fallback),
            description: extractDescriptionFromText(combined),
            occurredDate: undefined,
            occurredTime: undefined,
            platformCategory: undefined,
            suggestedCategoryId: undefined,
          };
    const kind =
      classifyKind(combined, {
        isWechatOrAlipay: true,
        platformCategory: extracted.platformCategory,
      }) ??
      (event.source === 'accessibility'
        ? 'expense'
        : /支出|付款成功|支付成功|已支付|扣款/.test(combined)
          ? 'expense'
          : null);
    if (!kind) return null;
    const {
      merchant,
      isPlaceholder,
      description,
      occurredDate,
      occurredTime,
      platformCategory,
      suggestedCategoryId,
    } = extracted;
    const effectiveDate = occurredDate ?? date;
    const effectiveTime = occurredTime ?? time;
    const bankInText = detectBankIssuer('', combined);
    const fundConfirm =
      kind === 'investment' ? parseFundConfirmationDetails(combined, defaultCurrency) : null;
    const isGenericDeduction =
      event.source === 'notification' &&
      title === '交易提醒' &&
      isPlaceholder &&
      /你有一笔.*支出/.test(text);
    return {
      eventId: event.id,
      source: event.source,
      role: 'frontend',
      kind,
      amountMinor: amount.amountMinor,
      currency: amount.currency,
      date: effectiveDate,
      time: effectiveTime,
      ...(occurredDate ? { hasExplicitOccurredTime: true } : {}),
      merchant,
      isPlaceholderMerchant: isPlaceholder,
      ...(description ? { description } : {}),
      ...(platformCategory ? { platformCategory } : {}),
      ...(suggestedCategoryId ? { suggestedCategoryId } : {}),
      ...(isBillDetail ? { isEnrichmentOnly: true } : {}),
      ...(isGenericDeduction ? { isGenericDeduction: true } : {}),
      ...(fundConfirm
        ? {
            isFundConfirmation: true,
            ...(fundConfirm.originalPurchaseDate
              ? { originalPurchaseDate: fundConfirm.originalPurchaseDate }
              : {}),
            ...(fundConfirm.confirmedTotalMinor
              ? { confirmedTotalMinor: fundConfirm.confirmedTotalMinor }
              : {}),
          }
        : {}),
      paymentChannel: 'alipay',
      fundingInstrument: buildFundingInstrument(combined, bankInText),
      confidence: isPlaceholder ? 0.8 : 0.94,
      fingerprint,
      parserId: isBillDetail
        ? 'alipay_bill_detail'
        : event.source === 'accessibility'
          ? 'alipay_accessibility'
          : 'alipay_notification',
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

  // 4. Banks (CMB, ICBC, MYbank) + SMS notifications + bank accessibility details + iOS shortcuts
  const issuer = detectBankIssuer(pkg, combined);
  const isMybank = pkg === MYBANK_PACKAGE || issuer === '网商银行';
  const isBankBillDetail =
    event.source === 'accessibility' &&
    /账单详情|交易详情|消费详情|刷卡详情/.test(title);
  const amount = extractAmountAndCurrency(combined, defaultCurrency);
  if (!amount) {
    // Handle truncated bank payment pushes that lost their amount (e.g. 掌上生活:
    // "您在GOOGLE *GOOGLE*ONE 04Mg.co/helppay#CA US有一笔...").
    if (
      event.source === 'notification' &&
      (issuer || CMB_PACKAGES.has(pkg) || ICBC_PACKAGES.has(pkg) || pkg === MYBANK_PACKAGE) &&
      TRUNCATED_PAYMENT_HINT_PATTERN.test(text)
    ) {
      const truncatedKind = classifyKind(combined, { isMybank }) ?? 'expense';
      if (truncatedKind === 'expense' || truncatedKind === 'refund') {
        const thirdPartyHint = detectThirdPartyHint(combined);
        const extracted = extractMerchantFromText(combined, '');
        if (extracted.merchant && !extracted.isPlaceholder) {
          const paymentChannel: PaymentChannel =
            thirdPartyHint === 'alipay' || thirdPartyHint === 'wechat_pay'
              ? thirdPartyHint
              : 'bank_app';
          return {
            eventId: event.id,
            source: event.source,
            role: resolveRole(pkg, issuer, 'bank_app'),
            kind: truncatedKind,
            amountMinor: 0,
            currency: defaultCurrency,
            date,
            time,
            merchant: extracted.merchant,
            isPlaceholderMerchant: false,
            isAmountMissing: true,
            paymentChannel,
            fundingInstrument: buildFundingInstrument(combined, issuer),
            ...(thirdPartyHint ? { thirdPartyChannelHint: thirdPartyHint } : {}),
            confidence: 0.45,
            fingerprint,
            parserId: 'truncated_bank_notice',
          };
        }
      }
    }
    return null;
  }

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

  const bankExtracted = isBankBillDetail
    ? extractAccessibilityFields(text, fallbackMerchant)
    : {
        ...extractMerchantFromText(combined, fallbackMerchant),
        description: extractDescriptionFromText(combined),
        occurredDate: undefined,
        occurredTime: undefined,
        platformCategory: undefined,
        suggestedCategoryId: undefined,
      };

  const kind =
    classifyKind(combined, {
      isMybank,
      platformCategory: bankExtracted.platformCategory,
    }) ?? (isBankBillDetail ? 'expense' : null);
  if (!kind) return null;

  const merchant =
    kind === 'refund' && bankExtracted.isPlaceholder
      ? `${issuer ?? '银行'}退款`
      : bankExtracted.merchant;
  const isPlaceholder = bankExtracted.isPlaceholder;
  const paymentChannel: PaymentChannel =
    thirdPartyHint === 'alipay' || thirdPartyHint === 'wechat_pay'
      ? thirdPartyHint
      : 'bank_app';
  const role = resolveRole(pkg, issuer, 'bank_app');
  const parserId = isBankBillDetail
    ? 'bank_bill_detail'
    : issuer === '招商银行'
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
    date: bankExtracted.occurredDate ?? date,
    time: bankExtracted.occurredTime ?? time,
    ...(bankExtracted.occurredDate ? { hasExplicitOccurredTime: true } : {}),
    merchant,
    isPlaceholderMerchant: isPlaceholder,
    ...(bankExtracted.description ? { description: bankExtracted.description } : {}),
    ...(bankExtracted.platformCategory
      ? { platformCategory: bankExtracted.platformCategory }
      : {}),
    ...(bankExtracted.suggestedCategoryId
      ? { suggestedCategoryId: bankExtracted.suggestedCategoryId }
      : {}),
    ...(isBankBillDetail ? { isEnrichmentOnly: true } : {}),
    paymentChannel,
    fundingInstrument: buildFundingInstrument(combined, issuer),
    ...(thirdPartyHint ? { thirdPartyChannelHint: thirdPartyHint } : {}),
    ...(SETTLEMENT_PATTERN.test(combined) ? { isSettlementNotice: true } : {}),
    confidence: isPlaceholder ? 0.78 : 0.9,
    fingerprint,
    parserId,
  };
}
