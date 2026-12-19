import { useEffect, useMemo, useState } from 'react';
import { Alert, Platform, StyleSheet, Text, View } from 'react-native';

import { CheckboxRow } from '../components/CheckboxRow';
import {
  TRANSACTION_KIND_LABELS,
  TRANSACTION_STATUS_LABELS,
} from '../domain/categories';
import {
  isLocalDate,
  normalizeLocalTime,
} from '../domain/date';
import {
  formatMoneyMinor,
  getCurrencyMinorUnits,
  majorToMinor,
  minorToMajor,
} from '../domain/money';
import { getTransactionLocalTime } from '../domain/transactions';
import {
  CategoryDefinition,
  CategoryId,
  FUNDING_INSTRUMENT_TYPES,
  FundingInstrumentType,
  PaymentChannelDefinition,
  PaymentChannel,
  RecurringExpense,
  TRANSACTION_KINDS,
  TRANSACTION_STATUSES,
  Transaction,
  TransactionKind,
  TransactionStatus,
} from '../domain/types';
import { paymentChannelOptions } from '../domain/paymentChannels';
import { AppTheme, spacing, typography } from '../theme';
import { useHardwareBack } from '../hooks/useHardwareBack';
import { AppButton } from '../components/AppButton';
import { AmountHero } from '../components/AmountHero';
import { ChoiceChips, ChoiceOption } from '../components/ChoiceChips';
import { DuplicateWarning } from '../components/DuplicateWarning';
import { FormField } from '../components/FormField';
import { InlineNotice } from '../components/InlineNotice';
import { PageHeader } from '../components/PageHeader';
import { Screen } from '../components/Screen';
import { SectionHeader } from '../components/SectionHeader';
import {
  findDuplicateCandidates,
  type DuplicateCandidate,
} from '../domain';

type TransactionEditScreenProps = {
  theme: AppTheme;
  transaction: Transaction;
  transactions: readonly Transaction[];
  locale: string;
  defaultCurrency: string;
  categories: readonly CategoryDefinition[];
  recurringExpenses: readonly RecurringExpense[];
  paymentChannels: readonly PaymentChannelDefinition[];
  onSave: (transaction: Transaction) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onCancel: () => void;
};

const kindOptions: Array<ChoiceOption<TransactionKind>> = TRANSACTION_KINDS.map(
  (value) => ({ value, label: TRANSACTION_KIND_LABELS[value] }),
);

const statusOptions: Array<ChoiceOption<TransactionStatus>> =
  TRANSACTION_STATUSES.map((value) => ({
    value,
    label: TRANSACTION_STATUS_LABELS[value],
  }));

const fundingTypeLabels: Record<FundingInstrumentType, string> = {
  credit_card: '信用卡',
  debit_card: '储蓄卡',
  platform_balance: '平台余额',
  credit_line: '花呗/白条',
  cash: '现金',
  other: '其他',
  unknown: '未识别',
};

const fundingTypeOptions: Array<ChoiceOption<FundingInstrumentType>> =
  FUNDING_INSTRUMENT_TYPES.map((value) => ({
    value,
    label: fundingTypeLabels[value],
  }));

const NO_RECURRING_EXPENSE = '__none__';
const NO_SUBCATEGORY = '__none__';

export function TransactionEditScreen({
  theme,
  transaction,
  transactions,
  locale,
  defaultCurrency,
  categories,
  recurringExpenses,
  paymentChannels,
  onSave,
  onDelete,
  onCancel,
}: TransactionEditScreenProps) {
  const isPendingMissingAmount =
    transaction.status === 'pending' && transaction.amountMinor === 0;
  const [amount, setAmount] = useState(() =>
    isPendingMissingAmount
      ? ''
      : String(minorToMajor(transaction.amountMinor, transaction.currency)),
  );
  const [currency, setCurrency] = useState(transaction.currency.toUpperCase());
  const [convertedAmount, setConvertedAmount] = useState(() =>
    transaction.convertedCurrency === defaultCurrency &&
    typeof transaction.convertedAmountMinor === 'number' &&
    Number.isSafeInteger(transaction.convertedAmountMinor)
      ? String(minorToMajor(transaction.convertedAmountMinor, defaultCurrency))
      : '',
  );
  const [merchant, setMerchant] = useState(transaction.merchant);
  const [description, setDescription] = useState(transaction.description ?? '');
  const [date, setDate] = useState(transaction.date);
  const [time, setTime] = useState(
    () => getTransactionLocalTime(transaction) ?? '',
  );
  const [kind, setKind] = useState(transaction.kind);
  const [isUnexpected, setIsUnexpected] = useState(
    transaction.kind === 'expense' && transaction.isUnexpected === true,
  );
  const [status, setStatus] = useState(
    isPendingMissingAmount ? 'confirmed' : transaction.status,
  );
  const [categoryId, setCategoryId] = useState(transaction.categoryId);
  const [subcategoryId, setSubcategoryId] = useState(
    transaction.subcategoryId ?? NO_SUBCATEGORY,
  );
  const [paymentChannel, setPaymentChannel] = useState(transaction.paymentChannel);
  const [fundingType, setFundingType] = useState<FundingInstrumentType>(
    transaction.fundingInstrument?.type ?? 'unknown',
  );
  const [issuer, setIssuer] = useState(transaction.fundingInstrument?.issuer ?? '');
  const [fundingLabel, setFundingLabel] = useState(
    transaction.fundingInstrument?.label ?? '',
  );
  const [last4, setLast4] = useState(transaction.fundingInstrument?.last4 ?? '');
  const [recurringExpenseId, setRecurringExpenseId] = useState(
    transaction.recurringExpenseId ?? NO_RECURRING_EXPENSE,
  );
  const [note, setNote] = useState(transaction.note ?? '');
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicateCandidates, setDuplicateCandidates] = useState<
    DuplicateCandidate[]
  >([]);
  const channelOptions = useMemo(
    () => paymentChannelOptions(paymentChannels),
    [paymentChannels],
  );

  const recurringOptions = useMemo<Array<ChoiceOption<string>>>(
    () => [
      { value: NO_RECURRING_EXPENSE, label: '不关联' },
      ...recurringExpenses
        .filter(
          (expense) =>
            expense.currency === currency &&
            (expense.active || expense.id === transaction.recurringExpenseId),
        )
        .map((expense) => ({
          value: expense.id,
          label: expense.name,
        })),
    ],
    [currency, recurringExpenses, transaction.recurringExpenseId],
  );
  const categoryOptions = useMemo<Array<ChoiceOption<CategoryId>>>(
    () =>
      categories.map((category) => ({
        value: category.id,
        label: category.shortLabel,
      })),
    [categories],
  );
  const subcategoryOptions = useMemo<Array<ChoiceOption<string>>>(
    () => {
      const category = categories.find(
        (definition) => definition.id === categoryId,
      );
      return [
        { value: NO_SUBCATEGORY, label: '不细分' },
        ...(category?.subcategories.map((subcategory) => ({
          value: subcategory.id,
          label: subcategory.label,
        })) ?? []),
      ];
    },
    [categories, categoryId],
  );

  useEffect(() => {
    if (
      recurringExpenseId !== NO_RECURRING_EXPENSE &&
      !recurringOptions.some((option) => option.value === recurringExpenseId)
    ) {
      setRecurringExpenseId(NO_RECURRING_EXPENSE);
    }
  }, [recurringExpenseId, recurringOptions]);

  useEffect(() => {
    setDuplicateCandidates([]);
  }, [
    amount,
    currency,
    merchant,
    description,
    date,
    time,
    kind,
    isUnexpected,
    status,
    categoryId,
    subcategoryId,
    paymentChannel,
    fundingType,
    issuer,
    fundingLabel,
    last4,
    recurringExpenseId,
    note,
  ]);

  const hasChanges =
    amount !== String(minorToMajor(transaction.amountMinor, transaction.currency)) ||
    currency !== transaction.currency ||
    convertedAmount !==
      (transaction.convertedCurrency === defaultCurrency &&
      typeof transaction.convertedAmountMinor === 'number' &&
      Number.isSafeInteger(transaction.convertedAmountMinor)
        ? String(minorToMajor(transaction.convertedAmountMinor, defaultCurrency))
        : '') ||
    merchant !== transaction.merchant ||
    description !== (transaction.description ?? '') ||
    date !== transaction.date ||
    time !== (getTransactionLocalTime(transaction) ?? '') ||
    kind !== transaction.kind ||
    isUnexpected !==
      (transaction.kind === 'expense' && transaction.isUnexpected === true) ||
    status !== transaction.status ||
    categoryId !== transaction.categoryId ||
    (subcategoryId === NO_SUBCATEGORY ? undefined : subcategoryId) !==
      transaction.subcategoryId ||
    paymentChannel !== transaction.paymentChannel ||
    fundingType !== (transaction.fundingInstrument?.type ?? 'unknown') ||
    issuer !== (transaction.fundingInstrument?.issuer ?? '') ||
    fundingLabel !== (transaction.fundingInstrument?.label ?? '') ||
    last4 !== (transaction.fundingInstrument?.last4 ?? '') ||
    (recurringExpenseId === NO_RECURRING_EXPENSE
      ? undefined
      : recurringExpenseId) !== transaction.recurringExpenseId ||
    note !== (transaction.note ?? '');

  const amountMinor = useMemo(
    () => majorToMinor(Number(amount), currency),
    [amount, currency],
  );
  const isForeignCurrency = currency !== defaultCurrency;
  const convertedAmountMinor = useMemo(
    () =>
      convertedAmount.trim()
        ? majorToMinor(Number(convertedAmount), defaultCurrency)
        : null,
    [convertedAmount, defaultCurrency],
  );
  const conversionError =
    !isForeignCurrency || !convertedAmount.trim()
      ? undefined
      : convertedAmountMinor !== null && convertedAmountMinor > 0
        ? undefined
        : `请输入大于 0 的${defaultCurrency}金额，或清空以移除换算。`;
  const conversionRate =
    isForeignCurrency &&
    amountMinor !== null &&
    convertedAmountMinor !== null &&
    amountMinor > 0
      ? convertedAmountMinor /
        10 ** getCurrencyMinorUnits(defaultCurrency) /
        (amountMinor / 10 ** getCurrencyMinorUnits(currency))
      : null;
  const amountError =
    amount.trim() && amountMinor !== null && amountMinor > 0
      ? undefined
      : '请输入大于 0 的金额。';
  const dateError = isLocalDate(date) ? undefined : '请输入 YYYY-MM-DD 格式的有效日期。';
  const normalizedTime = time.trim() ? normalizeLocalTime(time) : null;
  const timeError =
    time.trim() && !normalizedTime
      ? '时间格式应为 HH:mm 或 HH:mm:ss。'
      : undefined;
  const currencyError = /^[A-Z]{3}$/.test(currency)
    ? undefined
    : '币种需使用 3 位代码，例如 CNY。';
  const amountHint =
    !amountError && !currencyError && amountMinor !== null
      ? `按 ${currency} 保存：${formatMoneyMinor(amountMinor, currency)}`
      : undefined;
  const merchantError = merchant.trim() ? undefined : '请填写商户。';
  const last4Error =
    !last4.trim() || /^\d{4}$/.test(last4.trim())
      ? undefined
      : '卡号尾号应为 4 位数字。';

  const save = async (allowDuplicate = false) => {
    if (
      amountError ||
      currencyError ||
      conversionError ||
      dateError ||
      timeError ||
      merchantError ||
      last4Error ||
      amountMinor === null
    ) {
      setNotice('请先修正标红的字段。');
      return;
    }

    const now = new Date().toISOString();
    const {
      confirmedAt: _confirmedAt,
      description: _description,
      time: _time,
      fundingInstrument: _fundingInstrument,
      recurringExpenseId: _recurringExpenseId,
      subcategoryId: _subcategoryId,
      note: _note,
      isUnexpected: _isUnexpected,
      convertedAmountMinor: _convertedAmountMinor,
      convertedCurrency: _convertedCurrency,
      exchangeRate: _exchangeRate,
      conversionUpdatedAt: _conversionUpdatedAt,
      conversionSource: _conversionSource,
      needsReview: _needsReview,
      ...base
    } = transaction;
    const hasConversion =
      currency !== defaultCurrency &&
      convertedAmount.trim() &&
      convertedAmountMinor !== null &&
      convertedAmountMinor > 0 &&
      amountMinor > 0;
    const conversionChanged =
      hasConversion &&
      (convertedAmountMinor !== transaction.convertedAmountMinor ||
        defaultCurrency !== transaction.convertedCurrency);
    const hasFundingDetails =
      fundingType !== 'unknown' ||
      Boolean(issuer.trim() || fundingLabel.trim() || last4.trim());

    const nextTransaction: Transaction = {
      ...base,
      amountMinor,
      currency,
      ...(hasConversion
        ? {
            convertedAmountMinor,
            convertedCurrency: defaultCurrency,
            exchangeRate: conversionRate ?? undefined,
            conversionUpdatedAt: conversionChanged
              ? now
              : transaction.conversionUpdatedAt ?? now,
            conversionSource: conversionChanged
              ? 'manual'
              : transaction.conversionSource ?? 'manual',
          }
        : {}),
      merchant: merchant.trim(),
      ...(description.trim() ? { description: description.trim() } : {}),
      date,
      ...(normalizedTime ? { time: normalizedTime } : {}),
      tags: transaction.tags.filter(
        (tag) => !/^time:\d{2}:\d{2}(?::\d{2})?$/.test(tag),
      ),
      kind,
      ...(kind === 'expense' && isUnexpected
        ? { isUnexpected: true }
        : {}),
      status,
      categoryId,
      ...(subcategoryId !== NO_SUBCATEGORY ? { subcategoryId } : {}),
      paymentChannel,
      ...(hasFundingDetails
        ? {
            fundingInstrument: {
              type: fundingType,
              ...(issuer.trim() ? { issuer: issuer.trim() } : {}),
              ...(fundingLabel.trim() ? { label: fundingLabel.trim() } : {}),
              ...(last4.trim() ? { last4: last4.trim() } : {}),
            },
          }
        : {}),
      ...(recurringExpenseId !== NO_RECURRING_EXPENSE
        ? { recurringExpenseId }
        : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
      updatedAt: now,
      ...(status === 'confirmed'
        ? { confirmedAt: transaction.confirmedAt ?? now }
        : {}),
    };

    const duplicates = findDuplicateCandidates(
      nextTransaction,
      transactions,
    );
    if (duplicates.length > 0 && !allowDuplicate) {
      setDuplicateCandidates(duplicates);
      setNotice(null);
      return;
    }

    setSaving(true);
    setDuplicateCandidates([]);
    setNotice(null);
    try {
      await onSave(nextTransaction);
    } catch (error) {
      setNotice(
        error instanceof Error
          ? `修改尚未写入本地存储：${error.message}`
          : '修改尚未写入本地存储，请重试。',
      );
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = () => {
    const run = async () => {
      setDeleting(true);
      setNotice(null);
      try {
        await onDelete(transaction.id);
      } catch (error) {
        setNotice(
          error instanceof Error
            ? `删除尚未写入本地存储：${error.message}`
            : '删除尚未写入本地存储，请重试。',
        );
      } finally {
        setDeleting(false);
      }
    };
    if (Platform.OS === 'web') {
      if (globalThis.confirm?.('确定删除这笔账目吗？此操作不可撤销。')) {
        void run();
      }
      return;
    }
    Alert.alert('删除账目', '这笔账目会从本机永久删除。', [
      { text: '取消', style: 'cancel' },
      { text: '删除', style: 'destructive', onPress: () => void run() },
    ]);
  };

  const requestCancel = () => {
    if (!hasChanges) {
      onCancel();
      return;
    }
    const message = '尚未保存的修改会被丢弃。';
    if (Platform.OS === 'web') {
      if (globalThis.confirm?.(`放弃修改？\n\n${message}`)) {
        onCancel();
      }
      return;
    }
    Alert.alert('放弃修改？', message, [
      { text: '继续编辑', style: 'cancel' },
      { text: '放弃', style: 'destructive', onPress: onCancel },
    ]);
  };

  useHardwareBack(() => {
    requestCancel();
    return true;
  });

  return (
    <Screen
      theme={theme}
      keyboard
      bottomNavigation={false}
      header={
        <PageHeader
          theme={theme}
          title="编辑账目"
          subtitle={`来源：${transaction.source} · 创建后可随时修正`}
          onBack={requestCancel}
          backLabel="返回账目"
          backDisabled={saving || deleting}
        />
      }
      footer={
        <View style={styles.footerRow}>
          <View style={styles.footerDelete}>
            <AppButton
              label="删除"
              icon="trash-outline"
              onPress={confirmDelete}
              theme={theme}
              variant="secondary"
              loading={deleting}
              disabled={saving}
              testID="edit-delete"
            />
          </View>
          {duplicateCandidates.length === 0 ? (
            <View style={styles.footerSave}>
              <AppButton
                label="保存修改"
                icon="checkmark"
                onPress={() => void save(false)}
                theme={theme}
                loading={saving}
                disabled={deleting}
                testID="edit-save"
              />
            </View>
          ) : null}
        </View>
      }
      testID="transaction-edit-screen"
    >
      {notice ? (
        <View style={styles.notice}>
          <InlineNotice theme={theme} tone="danger" message={notice} />
        </View>
      ) : null}

      <View style={styles.section}>
        <AmountHero
          theme={theme}
          header={
            <ChoiceChips
              theme={theme}
              value={kind}
              options={kindOptions}
              onChange={(value) => {
                setKind(value);
                if (value !== 'expense') {
                  setIsUnexpected(false);
                }
              }}
              onContainer
              testID="edit-kind"
            />
          }
          amount={amount}
          onChangeAmount={setAmount}
          amountError={amountError}
          hint={amountHint}
          currency={currency}
          onChangeCurrency={(value) => setCurrency(value.trim().toUpperCase())}
          currencyError={currencyError}
          date={date}
          onChangeDate={setDate}
          dateError={dateError}
          time={time}
          onChangeTime={setTime}
          timeError={timeError}
          testIDPrefix="edit"
        />
      {isForeignCurrency ? (
        <View style={styles.conversionBox}>
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>默认币种补录（{defaultCurrency}）</Text>
          <FormField
            theme={theme}
            label={`折合金额（${defaultCurrency}）`}
            value={convertedAmount}
            onChangeText={setConvertedAmount}
            keyboardType="decimal-pad"
            placeholder="例如：52.80"
            error={conversionError}
            hint={conversionRate ? `记录汇率：1 ${currency} ≈ ${conversionRate.toFixed(6)} ${defaultCurrency}` : '补录后会计入默认币种统计和预算'}
            testID="edit-converted-amount"
          />
        </View>
      ) : null}
      </View>

      <View style={styles.section}>
        <SectionHeader title="消费内容" theme={theme} />
        <FormField
          theme={theme}
          label="商户"
          value={merchant}
          onChangeText={setMerchant}
          placeholder="例如：盒马、Apple"
          error={merchantError}
          testID="edit-merchant"
        />
        <FormField
          theme={theme}
          label="消费内容"
          value={description}
          onChangeText={setDescription}
          placeholder="例如：午餐、云服务续费"
          testID="edit-description"
        />
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>分类</Text>
        <ChoiceChips
          theme={theme}
          value={categoryId}
          options={categoryOptions}
          onChange={(value) => {
            setCategoryId(value);
            setSubcategoryId(NO_SUBCATEGORY);
          }}
          testID="edit-category"
        />
        {subcategoryOptions.length > 1 ? (
          <>
            <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
              子分类
            </Text>
            <ChoiceChips
              theme={theme}
              value={subcategoryId}
              options={subcategoryOptions}
              onChange={setSubcategoryId}
              testID="edit-subcategory"
            />
          </>
        ) : null}
      </View>

      <View style={styles.section}>
        <SectionHeader title="支付信息" theme={theme} />
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>支付渠道</Text>
        <ChoiceChips
          theme={theme}
          value={paymentChannel}
          options={channelOptions}
          onChange={setPaymentChannel}
          testID="edit-payment-channel"
        />
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>资金工具</Text>
        <ChoiceChips
          theme={theme}
          value={fundingType}
          options={fundingTypeOptions}
          onChange={setFundingType}
          testID="edit-funding-type"
        />
        <View style={styles.twoColumns}>
          <View style={styles.flexField}>
            <FormField
              theme={theme}
              label="发卡机构（可选）"
              value={issuer}
              onChangeText={setIssuer}
              placeholder="仅填写银行或金融机构，例如：招商银行"
              hint="机构只填银行/金融机构；卡类型写在卡/账户名称"
            />
          </View>
          <View style={styles.flexField}>
            <FormField
              theme={theme}
              label="卡/账户名称（可选）"
              value={fundingLabel}
              onChangeText={setFundingLabel}
              placeholder="例如：网商银行储蓄卡、Visa"
            />
          </View>
        </View>
        <FormField
          theme={theme}
          label="卡号尾号（可选）"
          value={last4}
          onChangeText={(value) =>
            setLast4(value.replace(/\D/g, '').slice(0, 4))
          }
          keyboardType="number-pad"
          maxLength={4}
          error={last4Error}
          placeholder="1234"
        />
      </View>

      <View style={styles.section}>
        <SectionHeader title="记账规则" theme={theme} />
        {kind === 'expense' ? (
          <CheckboxRow
            theme={theme}
            title="预期外款项"
            detail="勾选后仍会计入预算，并在统计中单独汇总和按分类细分。"
            value={isUnexpected}
            onChange={setIsUnexpected}
            testID="edit-unexpected"
          />
        ) : null}
        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>交易状态</Text>
        <ChoiceChips
          theme={theme}
          value={status}
          options={statusOptions}
          onChange={setStatus}
          scrollable={false}
          testID="edit-status"
        />
        <Text style={[styles.help, { color: theme.colors.textMuted }]}>
          只有“已确认”的支出与退款会影响预算；转账、还款和投资不会计入消费。
        </Text>
        {recurringOptions.length > 1 ? (
          <>
            <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
              固定支出关联
            </Text>
            <ChoiceChips
              theme={theme}
              value={recurringExpenseId}
              options={recurringOptions}
              onChange={setRecurringExpenseId}
              testID="edit-recurring-expense"
            />
            <Text style={[styles.help, { color: theme.colors.textMuted }]}>
              关联后，这次实际扣款会抵扣对应的预算预留，避免重复计算。
            </Text>
          </>
        ) : null}
        <FormField
          theme={theme}
          label="备注（仅手动，可选）"
          value={note}
          onChangeText={setNote}
          multiline
          placeholder="仅供自己补充，不由 AI 生成"
          testID="edit-note"
        />
      </View>

      <DuplicateWarning
        theme={theme}
        candidates={duplicateCandidates}
        locale={locale}
        saving={saving}
        onSaveAnyway={() => void save(true)}
        onReview={() => setDuplicateCandidates([])}
      />

    </Screen>
  );
}

const styles = StyleSheet.create({
  footerRow: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  footerDelete: {
    flex: 1,
    minWidth: 0,
  },
  footerSave: {
    flex: 2,
    minWidth: 0,
  },
  notice: {
    marginBottom: spacing.lg,
  },
  section: {
    marginBottom: spacing.xxl,
    gap: spacing.md,
  },
  conversionBox: {
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: 12,
    borderColor: '#CBD5E1',
  },
  fieldLabel: {
    fontSize: typography.label,
    fontWeight: '600',
  },
  help: {
    fontSize: typography.caption,
    lineHeight: 18,
  },
  twoColumns: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.md,
  },
  flexField: {
    flex: 1,
    minWidth: 0,
  },
  last4Field: {
    width: 124,
  },
  actions: {
    gap: spacing.md,
    marginBottom: spacing.lg,
  },
});
