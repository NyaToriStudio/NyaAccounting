import { isCategoryId } from './categories';
import type {
  CategoryDefinition,
  CategoryId,
  MerchantCategoryRule,
} from './types';

const PLACEHOLDER_MERCHANT_KEYS = new Set([
  '',
  '微信支付',
  '微信消费',
  '微信',
  '支付宝',
  '支付宝消费',
  '财付通',
  '网联',
  '快捷支付',
  '银行卡消费',
  '招商银行',
  '工商银行',
  '网商银行',
  '消费',
  '支出',
  '退款',
]);

const MAX_MERCHANT_MEMORY_RULES = 2_000;

export function normalizeMerchantKey(merchant: string | undefined): string {
  if (!merchant) {
    return '';
  }
  return merchant
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/^(?:支付宝|财付通|微信支付|网联|银联|快捷支付)[-—_:：\s]+/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .replace(/(?:有限责任公司|股份有限公司|有限公司|官方旗舰店|旗舰店)$/u, '');
}

export function isPlaceholderMerchantName(merchant: string | undefined): boolean {
  const key = normalizeMerchantKey(merchant);
  return key.length < 2 || PLACEHOLDER_MERCHANT_KEYS.has(key);
}

export function normalizeMerchantMemory(
  input: unknown,
  categories?: readonly CategoryDefinition[],
): MerchantCategoryRule[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const byKey = new Map<string, MerchantCategoryRule>();
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawKey =
      typeof record.merchantKey === 'string'
        ? normalizeMerchantKey(record.merchantKey)
        : '';
    const categoryId =
      typeof record.categoryId === 'string' ? record.categoryId.trim() : '';
    const updatedAt =
      typeof record.updatedAt === 'string' &&
      record.updatedAt.includes('T') &&
      Number.isFinite(Date.parse(record.updatedAt))
        ? record.updatedAt
        : new Date(0).toISOString();

    if (!rawKey || isPlaceholderMerchantName(rawKey) || !categoryId) {
      continue;
    }
    if (categories && !isCategoryId(categoryId, categories)) {
      continue;
    }

    let subcategoryId: string | undefined;
    if (typeof record.subcategoryId === 'string' && record.subcategoryId.trim()) {
      const candidateSub = record.subcategoryId.trim();
      const validSub =
        !categories ||
        categories
          .find((category) => category.id === categoryId)
          ?.subcategories.some((sub) => sub.id === candidateSub);
      if (validSub) {
        subcategoryId = candidateSub;
      }
    }

    const merchantLabel =
      typeof record.merchantLabel === 'string' && record.merchantLabel.trim()
        ? record.merchantLabel.trim().slice(0, 200)
        : undefined;

    const existing = byKey.get(rawKey);
    if (!existing || updatedAt >= existing.updatedAt) {
      byKey.set(rawKey, {
        merchantKey: rawKey,
        ...(merchantLabel ? { merchantLabel } : {}),
        categoryId: categoryId as CategoryId,
        ...(subcategoryId ? { subcategoryId } : {}),
        updatedAt,
      });
    }
  }

  return Array.from(byKey.values())
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, MAX_MERCHANT_MEMORY_RULES);
}

export function findMerchantCategory(
  merchant: string | undefined,
  rules: readonly MerchantCategoryRule[] | undefined,
): { categoryId: CategoryId; subcategoryId?: string } | null {
  if (!rules || rules.length === 0) {
    return null;
  }
  const key = normalizeMerchantKey(merchant);
  if (isPlaceholderMerchantName(key)) {
    return null;
  }
  const match = rules.find((rule) => rule.merchantKey === key);
  if (!match) {
    return null;
  }
  return {
    categoryId: match.categoryId,
    ...(match.subcategoryId ? { subcategoryId: match.subcategoryId } : {}),
  };
}

export function upsertMerchantCategory(
  rules: readonly MerchantCategoryRule[] | undefined,
  merchant: string | undefined,
  categoryId: CategoryId,
  subcategoryId?: string,
  updatedAt = new Date().toISOString(),
): MerchantCategoryRule[] {
  const current = Array.isArray(rules) ? [...rules] : [];
  const key = normalizeMerchantKey(merchant);
  if (isPlaceholderMerchantName(key) || !categoryId) {
    return current;
  }
  const label = merchant?.trim().slice(0, 200);
  const nextRule: MerchantCategoryRule = {
    merchantKey: key,
    ...(label ? { merchantLabel: label } : {}),
    categoryId,
    ...(subcategoryId ? { subcategoryId } : {}),
    updatedAt,
  };
  const filtered = current.filter((rule) => rule.merchantKey !== key);
  return [nextRule, ...filtered].slice(0, MAX_MERCHANT_MEMORY_RULES);
}
