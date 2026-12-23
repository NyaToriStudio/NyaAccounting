import { toEpochSeconds } from './autoMerge';
import { isCategoryId } from './categories';
import {
  findMerchantCategory,
  isPlaceholderMerchantName,
} from './merchantMemory';
import { majorToMinor } from './money';
import { findRecurringExpenseMatch } from './recurring';
import { getTransactionLocalTime } from './transactions';
import type {
  CategoryId,
  DomainDataset,
  FundingInstrument,
  FundingInstrumentType,
  LocalDate,
  LocalTime,
  PaymentChannel,
  Transaction,
  TransactionKind,
} from './types';

export type OfficialBillPlatform = 'alipay' | 'wechat_pay';

export interface OfficialBillRow {
  platform: OfficialBillPlatform;
  orderId: string;
  fingerprint: string;
  date: LocalDate;
  time: LocalTime;
  amountMinor: number;
  currency: 'CNY';
  kind: TransactionKind;
  isSpending: boolean;
  isClosedOrCancelled: boolean;
  merchant: string;
  description?: string;
  platformCategory?: string;
  suggestedCategoryId?: CategoryId;
  paymentChannel: PaymentChannel;
  fundingInstrument?: FundingInstrument;
  statusText: string;
  directionText: string;
}

export interface OfficialBillParseResult {
  platform: OfficialBillPlatform;
  rows: OfficialBillRow[];
  totalDataRows: number;
  skippedMalformedRows: number;
}

export interface OfficialBillReconcileOptions {
  nowIso?: string;
  createId?: () => string;
}

export interface OfficialBillReconcileResult {
  platform: OfficialBillPlatform;
  nextDataset: DomainDataset;
  changed: boolean;
  added: Transaction[];
  enriched: Transaction[];
  removedNonSpending: Transaction[];
  skippedAlreadyImported: number;
  ignoredNonSpendingRows: number;
}

const INVESTMENT_HINT_PATTERN =
  /投资理财|基金|理财|定投|余额宝|余利宝|零钱通|蚂蚁财富|理财通|证券|股票|ETF|QDII|LOF|FOF|联接[A-Za-z]|国债|积存金|存金宝|朝朝宝|活钱\+|帮你投|投顾|易方达|华夏基金|华安基金|广发基金|富国基金|招商基金|南方基金|博时基金|天弘基金|中欧基金|汇添富|嘉实基金|鹏华基金/i;
const REPAYMENT_HINT_PATTERN =
  /信用借还|信用卡还款|花呗还款|还花呗|白条还款|借呗还款|网商贷还款|自动还款|账单还款/;
const TRANSFER_HINT_PATTERN =
  /账户存取|内部转账|提现|充值|转入余额宝|余额宝转出|转入零钱通|零钱通转出|转入余利宝|余利宝转出|本人账户|同名账户/;
const REFUND_HINT_PATTERN = /退款|退货|退回|冲正|已全额退款|已部分退款/;
const CLOSED_STATUS_PATTERN = /交易关闭|已关闭|等待付款|待付款|已撤销|支付失败|付款失败/;
const NON_EXPENSE_MERCHANT_HINT_PATTERN =
  /余额宝|余利宝|零钱通|基金|理财|定投|转账|还款|ETF|QDII|LOF|FOF|蚂蚁财富|理财通/i;

const PLATFORM_CATEGORY_MAP: ReadonlyArray<{
  pattern: RegExp;
  categoryId: CategoryId;
}> = [
  { pattern: /餐饮|美食|外卖|咖啡|饮品|生鲜/, categoryId: 'food' },
  { pattern: /交通|出行|打车|地铁|公交|铁路|加油|停车/, categoryId: 'transport' },
  { pattern: /数码|电器|手机|软件|会员|订阅|云服务|通讯|充值缴费/, categoryId: 'digital' },
  { pattern: /日用|百货|服饰|装扮|美容|美发|母婴|生活服务|购物|超市|商户消费/, categoryId: 'daily' },
  { pattern: /住房|物业|房租|水电|燃气|家居|家装/, categoryId: 'housing' },
  { pattern: /医疗|健康|医药|医院|体检/, categoryId: 'health' },
  { pattern: /教育|培训|书籍|学习|文教/, categoryId: 'learning' },
  { pattern: /娱乐|运动|户外|游戏|影音|电影|演出/, categoryId: 'leisure' },
  { pattern: /旅行|旅游|酒店|住宿|机票|景点/, categoryId: 'travel' },
  { pattern: /人情|往来|亲友|礼物|红包|转账/, categoryId: 'social' },
];

const RECONCILE_TIME_WINDOW_SEC = 10 * 60;
const RECONCILE_SAME_DAY_PLACEHOLDER_WINDOW_SEC = 24 * 60 * 60;

function defaultCreateId(): string {
  return `tx_bill_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function cleanCell(raw: string | undefined): string {
  return (raw ?? '').replace(/^\uFEFF/, '').replace(/^[\t\s]+|[\t\s]+$/g, '');
}

/**
 * RFC-4180 compliant CSV line parser that tolerates Alipay/WeChat trailing tabs and quotes.
 */
function parseCsvRows(raw: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cleanCell(field));
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && raw[i + 1] === '\n') {
        i += 1;
      }
      row.push(cleanCell(field));
      field = '';
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(cleanCell(field));
    if (row.some((cell) => cell.length > 0)) {
      rows.push(row);
    }
  }

  return rows;
}

function parseDateTimeCell(raw: string): { date: LocalDate; time: LocalTime } | null {
  const match =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(
      raw.trim(),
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

function parseAmountMinorCell(raw: string): number | null {
  const cleaned = raw.replace(/[¥￥,\s元]/g, '');
  if (!cleaned) return null;
  const num = Math.abs(Number(cleaned));
  if (!Number.isFinite(num) || num <= 0) return null;
  const minor = majorToMinor(num, 'CNY');
  return minor !== null && minor > 0 ? minor : null;
}

function parseFundingFromPaymentMethod(raw: string | undefined): FundingInstrument | undefined {
  const text = cleanCell(raw);
  if (!text || text === '/' || text === '-') return undefined;

  // Strip parenthesized discount notes like "招商银行信用卡(1234)&红包"
  const primary = text.split(/[&+]/)[0]?.trim() || text;
  const last4Match = /\((\d{4})\)|（(\d{4})）|尾号\s*(\d{4})/.exec(primary);
  const last4 = last4Match?.[1] ?? last4Match?.[2] ?? last4Match?.[3];

  let type: FundingInstrumentType = 'unknown';
  if (/信用卡|贷记卡|visa|mastercard|jcb|amex/i.test(primary)) {
    type = 'credit_card';
  } else if (/花呗|白条|月付|先用后付|信用购/.test(primary)) {
    type = 'credit_line';
  } else if (/零钱|零钱通|余额|余额宝|余利宝|账户余额/.test(primary) && !/储蓄卡|借记卡/.test(primary)) {
    type = 'platform_balance';
  } else if (/储蓄卡|借记卡|银行|一卡通/.test(primary) || last4) {
    type = 'debit_card';
  }

  const bankMatch =
    /(招商银行|工商银行|网商银行|建设银行|农业银行|中国银行|交通银行|邮储银行|平安银行|浦发银行|中信银行|兴业银行|民生银行|光大银行|广发银行|华夏银行|北京银行|上海银行|宁波银行)/.exec(
      primary,
    );
  const issuer = bankMatch?.[1];
  const label = primary.replace(/[(（]\d{4}[)）]/g, '').trim() || undefined;

  if (type === 'unknown' && !issuer && !label && !last4) {
    return undefined;
  }
  return {
    type,
    ...(issuer ? { issuer } : {}),
    ...(label ? { label } : {}),
    ...(last4 ? { last4 } : {}),
  };
}

function mapPlatformCategory(categoryText: string | undefined): CategoryId | undefined {
  if (!categoryText) return undefined;
  for (const entry of PLATFORM_CATEGORY_MAP) {
    if (entry.pattern.test(categoryText)) {
      return entry.categoryId;
    }
  }
  return undefined;
}

function classifyOfficialRow(input: {
  directionText: string;
  statusText: string;
  platformCategory: string;
  merchant: string;
  description: string;
}): { kind: TransactionKind; isSpending: boolean; isClosedOrCancelled: boolean } {
  const { directionText, statusText, platformCategory, merchant, description } = input;
  const combined = `${platformCategory} ${merchant} ${description} ${statusText}`;

  if (CLOSED_STATUS_PATTERN.test(statusText)) {
    return { kind: 'expense', isSpending: false, isClosedOrCancelled: true };
  }

  if (REPAYMENT_HINT_PATTERN.test(combined)) {
    return { kind: 'repayment', isSpending: false, isClosedOrCancelled: false };
  }
  if (INVESTMENT_HINT_PATTERN.test(combined)) {
    return { kind: 'investment', isSpending: false, isClosedOrCancelled: false };
  }
  if (TRANSFER_HINT_PATTERN.test(combined)) {
    return { kind: 'transfer', isSpending: false, isClosedOrCancelled: false };
  }

  if (directionText === '不计收支' || directionText === '/' || directionText === '其他' || directionText === '') {
    // Some refunds in Alipay CSV are labeled "不计收支" with status "退款成功" or description containing "退款".
    if (REFUND_HINT_PATTERN.test(`${statusText} ${description}`)) {
      return { kind: 'refund', isSpending: true, isClosedOrCancelled: false };
    }
    return { kind: 'transfer', isSpending: false, isClosedOrCancelled: false };
  }

  if (directionText === '支出') {
    return { kind: 'expense', isSpending: true, isClosedOrCancelled: false };
  }

  if (directionText === '收入') {
    if (REFUND_HINT_PATTERN.test(`${platformCategory} ${statusText} ${description}`)) {
      return { kind: 'refund', isSpending: true, isClosedOrCancelled: false };
    }
    return { kind: 'income', isSpending: false, isClosedOrCancelled: false };
  }

  return { kind: 'expense', isSpending: false, isClosedOrCancelled: false };
}

function findColumnIndex(headers: readonly string[], candidates: readonly string[]): number {
  for (const candidate of candidates) {
    const idx = headers.findIndex((header) => header === candidate);
    if (idx !== -1) return idx;
  }
  for (const candidate of candidates) {
    const idx = headers.findIndex((header) => header.includes(candidate));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Parses an official Alipay or WeChat Pay CSV bill export into structured rows.
 */
export function parseOfficialBillCsv(rawCsv: string): OfficialBillParseResult {
  const normalized = rawCsv.replace(/^\uFEFF/, '');
  if (!normalized.trim()) {
    throw new Error('所选账单文件为空。');
  }

  const allRows = parseCsvRows(normalized);
  if (allRows.length < 2) {
    throw new Error('未能识别账单内容，请确认选择了微信或支付宝官方导出的 CSV 账单。');
  }

  // Locate header row (both platforms prepend 4–24 metadata lines).
  let headerRowIndex = -1;
  let platform: OfficialBillPlatform | null = null;

  for (let i = 0; i < Math.min(allRows.length, 40); i += 1) {
    const cols = allRows[i];
    const hasTime = cols.some((c) => c === '交易时间' || c === '交易创建时间');
    const hasCounterparty = cols.some((c) => c === '交易对方');
    const hasDirection = cols.some((c) => c === '收/支');
    const hasAmount = cols.some((c) => c.startsWith('金额'));
    if (hasTime && hasCounterparty && hasDirection && hasAmount) {
      headerRowIndex = i;
      const joinedHeader = cols.join(',');
      if (joinedHeader.includes('交易分类') || joinedHeader.includes('商品说明') || joinedHeader.includes('交易订单号') || joinedHeader.includes('收/付款方式')) {
        platform = 'alipay';
      } else if (joinedHeader.includes('交易类型') || joinedHeader.includes('支付方式') || joinedHeader.includes('当前状态')) {
        platform = 'wechat_pay';
      } else {
        // Fallback to preamble text
        const preamble = allRows.slice(0, i).map((r) => r.join(' ')).join('\n');
        platform = /微信/.test(preamble) ? 'wechat_pay' : 'alipay';
      }
      break;
    }
  }

  if (headerRowIndex === -1 || !platform) {
    throw new Error('未找到微信或支付宝账单表头，请确认文件是官方导出的 CSV 账单（如为加密 ZIP 请先解压出 CSV）。');
  }

  const headers = allRows[headerRowIndex];
  const idxTime = findColumnIndex(headers, ['交易时间', '付款时间', '交易创建时间']);
  const idxCategory = findColumnIndex(headers, ['交易分类', '交易类型']);
  const idxMerchant = findColumnIndex(headers, ['交易对方']);
  const idxDescription = findColumnIndex(headers, ['商品说明', '商品名称', '商品']);
  const idxDirection = findColumnIndex(headers, ['收/支']);
  const idxAmount = findColumnIndex(headers, ['金额', '金额(元)', '金额（元）']);
  const idxPaymentMethod = findColumnIndex(headers, ['收/付款方式', '支付方式']);
  const idxStatus = findColumnIndex(headers, ['交易状态', '当前状态']);
  const idxOrderId = findColumnIndex(headers, ['交易订单号', '交易单号', '交易号']);

  const rows: OfficialBillRow[] = [];
  let totalDataRows = 0;
  let skippedMalformedRows = 0;

  for (let i = headerRowIndex + 1; i < allRows.length; i += 1) {
    const cols = allRows[i];
    if (cols.length < 4) continue;
    // Skip Alipay footer separator lines like "----------------"
    if (/^-{4,}/.test(cols[0])) continue;

    const dateTime = parseDateTimeCell(cols[idxTime] ?? '');
    const amountMinor = parseAmountMinorCell(cols[idxAmount] ?? '');
    if (!dateTime || amountMinor === null) {
      skippedMalformedRows += 1;
      continue;
    }

    totalDataRows += 1;
    const rawMerchant = cleanCell(cols[idxMerchant]);
    const rawDescription = cleanCell(cols[idxDescription]);
    const platformCategory = cleanCell(cols[idxCategory]);
    const directionText = cleanCell(cols[idxDirection]);
    const statusText = cleanCell(cols[idxStatus]);
    const rawOrderId = cleanCell(cols[idxOrderId]);
    const paymentMethod = cleanCell(cols[idxPaymentMethod]);

    const merchant =
      rawMerchant && rawMerchant !== '/'
        ? rawMerchant.slice(0, 120)
        : rawDescription && rawDescription !== '/'
          ? rawDescription.slice(0, 120)
          : platform === 'alipay'
            ? '支付宝消费'
            : '微信支付';
    const description =
      rawDescription && rawDescription !== '/' && rawDescription !== merchant
        ? rawDescription.slice(0, 200)
        : undefined;

    const orderId =
      rawOrderId && rawOrderId !== '/'
        ? rawOrderId
        : `${dateTime.date}_${dateTime.time}_${amountMinor}_${merchant.slice(0, 20)}`;
    const fingerprint = `bill:${platform}:${orderId}`;

    const classification = classifyOfficialRow({
      directionText,
      statusText,
      platformCategory,
      merchant,
      description: description ?? '',
    });

    rows.push({
      platform,
      orderId,
      fingerprint,
      date: dateTime.date,
      time: dateTime.time,
      amountMinor,
      currency: 'CNY',
      kind: classification.kind,
      isSpending: classification.isSpending,
      isClosedOrCancelled: classification.isClosedOrCancelled,
      merchant,
      ...(description ? { description } : {}),
      ...(platformCategory ? { platformCategory } : {}),
      ...(classification.isSpending
        ? { suggestedCategoryId: mapPlatformCategory(platformCategory) }
        : {}),
      paymentChannel: platform,
      fundingInstrument: parseFundingFromPaymentMethod(paymentMethod),
      statusText,
      directionText,
    });
  }

  return {
    platform,
    rows,
    totalDataRows,
    skippedMalformedRows,
  };
}

function hasFingerprint(tx: Transaction, fingerprint: string): boolean {
  return (
    tx.sourceFingerprint === fingerprint ||
    (Array.isArray(tx.mergedSourceFingerprints) &&
      tx.mergedSourceFingerprints.includes(fingerprint))
  );
}

function isCompatibleChannel(
  txChannel: PaymentChannel,
  billPlatform: OfficialBillPlatform,
): boolean {
  return (
    txChannel === billPlatform ||
    txChannel === 'bank_app' ||
    txChannel === 'unknown' ||
    txChannel === 'other'
  );
}

function findMatchingTransactionIndex(
  row: OfficialBillRow,
  transactions: readonly Transaction[],
  usedIndices: ReadonlySet<number>,
  options: { onlyAutoCaptured?: boolean } = {},
): number {
  const rowSec = toEpochSeconds(row.date, row.time);
  let bestIdx = -1;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = 0; i < transactions.length; i += 1) {
    if (usedIndices.has(i)) continue;
    const tx = transactions[i];
    if (options.onlyAutoCaptured && !tx.autoCaptured) continue;
    if (tx.currency !== row.currency) continue;
    if (tx.amountMinor !== row.amountMinor) continue;
    if (!isCompatibleChannel(tx.paymentChannel, row.platform)) continue;

    if (options.onlyAutoCaptured) {
      // Only remove misclassified spending entries (placeholder or fund/transfer-like merchant).
      if (tx.kind !== 'expense') continue;
      const isPlaceholderOrFundLike =
        isPlaceholderMerchantName(tx.merchant) ||
        NON_EXPENSE_MERCHANT_HINT_PATTERN.test(tx.merchant) ||
        tx.merchant === row.merchant;
      if (!isPlaceholderOrFundLike) continue;
    } else {
      if (tx.kind !== row.kind) continue;
    }

    const txSec = toEpochSeconds(tx.date, getTransactionLocalTime(tx));
    if (rowSec !== null && txSec !== null) {
      const diff = Math.abs(rowSec - txSec);
      const maxWindow =
        !options.onlyAutoCaptured &&
        tx.date === row.date &&
        isPlaceholderMerchantName(tx.merchant)
          ? RECONCILE_SAME_DAY_PLACEHOLDER_WINDOW_SEC
          : RECONCILE_TIME_WINDOW_SEC;
      if (diff <= maxWindow && diff < bestScore) {
        bestScore = diff;
        bestIdx = i;
      }
    } else if (tx.date === row.date) {
      const fallbackScore = RECONCILE_TIME_WINDOW_SEC + 1;
      if (fallbackScore < bestScore) {
        bestScore = fallbackScore;
        bestIdx = i;
      }
    }
  }

  return bestIdx;
}

/**
 * Reconciles an official WeChat / Alipay CSV bill against the local dataset:
 * 1. Enriches existing transactions (upgrades placeholder merchants, adds description/funding/category, clears needsReview).
 * 2. Backfills missed spending/refund transactions.
 * 3. Removes misclassified auto-captured non-spending entries (funds, YuEBao, transfers, repayments, closed orders).
 */
export function reconcileOfficialBill(
  current: DomainDataset,
  parsedBill: OfficialBillParseResult,
  options: OfficialBillReconcileOptions = {},
): OfficialBillReconcileResult {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const createId = options.createId ?? defaultCreateId;

  const transactions = [...current.transactions];
  const added: Transaction[] = [];
  const enriched: Transaction[] = [];
  const removedNonSpending: Transaction[] = [];
  const removedIndices = new Set<number>();
  const matchedIndices = new Set<number>();
  let skippedAlreadyImported = 0;
  let ignoredNonSpendingRows = 0;

  // Pass 1: handle non-spending rows to clean up misclassified auto-captured fund/transfer/repayment rows.
  for (const row of parsedBill.rows) {
    if (row.isSpending) continue;
    const matchIdx = findMatchingTransactionIndex(row, transactions, removedIndices, {
      onlyAutoCaptured: true,
    });
    if (matchIdx !== -1) {
      removedIndices.add(matchIdx);
      removedNonSpending.push(transactions[matchIdx]);
    } else {
      ignoredNonSpendingRows += 1;
    }
  }

  // Pass 2: reconcile spending & refund rows (enrich existing or backfill missed).
  const activeTransactions = transactions.filter((_, idx) => !removedIndices.has(idx));
  const newlyCreated: Transaction[] = [];

  for (const row of parsedBill.rows) {
    if (!row.isSpending) continue;

    // Idempotency: skip if this exact official order ID is already present.
    if (
      activeTransactions.some((tx) => hasFingerprint(tx, row.fingerprint)) ||
      newlyCreated.some((tx) => hasFingerprint(tx, row.fingerprint))
    ) {
      skippedAlreadyImported += 1;
      continue;
    }

    const matchIdx = findMatchingTransactionIndex(row, activeTransactions, matchedIndices);
    if (matchIdx !== -1) {
      matchedIndices.add(matchIdx);
      const existing = activeTransactions[matchIdx];
      const nextMerchant =
        isPlaceholderMerchantName(existing.merchant) &&
        !isPlaceholderMerchantName(row.merchant)
          ? row.merchant
          : existing.merchant;
      const nextDescription = existing.description || row.description;
      const nextFunding = existing.fundingInstrument
        ? {
            ...row.fundingInstrument,
            ...existing.fundingInstrument,
            last4: existing.fundingInstrument.last4 ?? row.fundingInstrument?.last4,
            issuer: existing.fundingInstrument.issuer ?? row.fundingInstrument?.issuer,
            label: existing.fundingInstrument.label ?? row.fundingInstrument?.label,
          }
        : row.fundingInstrument;

      let nextCategoryId = existing.categoryId;
      let nextSubcategoryId = existing.subcategoryId;
      if (existing.categoryId === current.settings.defaultCategoryId) {
        const memorized = findMerchantCategory(nextMerchant, current.merchantMemory);
        if (memorized) {
          nextCategoryId = memorized.categoryId;
          nextSubcategoryId = memorized.subcategoryId;
        } else if (
          row.suggestedCategoryId &&
          isCategoryId(row.suggestedCategoryId, current.settings.categories)
        ) {
          nextCategoryId = row.suggestedCategoryId;
        }
      }

      const mergedFingerprints = Array.from(
        new Set([...(existing.mergedSourceFingerprints ?? []), row.fingerprint]),
      );

      const { needsReview: _clearedReview, ...baseWithoutReview } = existing;
      const updatedTx: Transaction = {
        ...baseWithoutReview,
        status: 'confirmed',
        merchant: nextMerchant,
        ...(nextDescription ? { description: nextDescription } : {}),
        paymentChannel:
          existing.paymentChannel === 'bank_app' || existing.paymentChannel === 'unknown'
            ? row.paymentChannel
            : existing.paymentChannel,
        ...(nextFunding ? { fundingInstrument: nextFunding } : {}),
        categoryId: nextCategoryId,
        ...(nextSubcategoryId ? { subcategoryId: nextSubcategoryId } : {}),
        mergedSourceFingerprints: mergedFingerprints,
        updatedAt: nowIso,
        confirmedAt: existing.confirmedAt ?? nowIso,
      };
      activeTransactions[matchIdx] = updatedTx;
      enriched.push(updatedTx);
      continue;
    }

    // Missed transaction: create confirmed entry from official bill.
    const recurringMatch =
      row.kind === 'expense'
        ? findRecurringExpenseMatch(
            {
              amountMinor: row.amountMinor,
              currency: row.currency,
              merchant: row.merchant,
              description: row.description,
            },
            current.recurringExpenses,
          )
        : null;
    const memorized = findMerchantCategory(row.merchant, current.merchantMemory);
    const suggested =
      row.suggestedCategoryId &&
      isCategoryId(row.suggestedCategoryId, current.settings.categories)
        ? row.suggestedCategoryId
        : undefined;

    const categoryId =
      recurringMatch?.categoryId ??
      memorized?.categoryId ??
      suggested ??
      current.settings.defaultCategoryId;
    const subcategoryId =
      recurringMatch?.subcategoryId ?? memorized?.subcategoryId;

    const createdTx: Transaction = {
      schemaVersion: 1,
      id: createId(),
      kind: row.kind,
      status: 'confirmed',
      amountMinor: row.amountMinor,
      currency: row.currency,
      date: row.date,
      time: row.time,
      merchant: row.merchant,
      ...(row.description ? { description: row.description } : {}),
      categoryId,
      ...(subcategoryId ? { subcategoryId } : {}),
      paymentChannel: row.paymentChannel,
      ...(row.fundingInstrument ? { fundingInstrument: row.fundingInstrument } : {}),
      ...(recurringMatch ? { recurringExpenseId: recurringMatch.id } : {}),
      tags: [],
      source: 'import',
      sourceFingerprint: row.fingerprint,
      createdAt: nowIso,
      updatedAt: nowIso,
      confirmedAt: nowIso,
    };
    newlyCreated.push(createdTx);
    added.push(createdTx);
  }

  const changed =
    added.length > 0 || enriched.length > 0 || removedNonSpending.length > 0;
  const finalTransactions = changed
    ? [...newlyCreated, ...activeTransactions]
    : current.transactions;

  return {
    platform: parsedBill.platform,
    nextDataset: changed
      ? { ...current, transactions: finalTransactions }
      : current,
    changed,
    added,
    enriched,
    removedNonSpending,
    skippedAlreadyImported,
    ignoredNonSpendingRows,
  };
}
