import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppState,
  PermissionsAndroid,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import { AppButton } from '../components/AppButton';
import { ChoiceChips, type ChoiceOption } from '../components/ChoiceChips';
import { FormField } from '../components/FormField';
import { InlineNotice } from '../components/InlineNotice';
import { PageHeader } from '../components/PageHeader';
import { Screen } from '../components/Screen';
import { SectionHeader } from '../components/SectionHeader';
import { reconcileOfficialBill } from '../domain/billImport';
import { formatMoneyMinor, majorToMinor, minorToMajor } from '../domain/money';
import { parsePaymentEvent } from '../domain/notificationParser';
import { getAutoCaptureSettings } from '../domain/settings';
import type { AutoPostMode } from '../domain/types';
import {
  clearNotificationDebugLogs,
  getAndroidSdkInt,
  getCurrentScreenCaptureState,
  getNotificationDebugLogs,
  getNotificationListenerState,
  nativeNotificationCaptureAvailable,
  openAppDetailsSettings,
  openCurrentScreenCaptureSettings,
  openNotificationListenerSettings,
  pickOfficialBillCsv,
  type NotificationDebugLogEntry,
  type NotificationListenerState,
  type ScreenCaptureServiceState,
} from '../services';
import { useAppStore } from '../store/AppStore';
import { AppTheme, radii, spacing, typography } from '../theme';

type AutoCaptureSettingsScreenProps = {
  theme: AppTheme;
  onBack: () => void;
};

type ChannelGroup = {
  id: string;
  label: string;
  packages: string[];
};

const CHANNEL_GROUPS: ChannelGroup[] = [
  { id: 'wechat', label: '微信', packages: ['com.tencent.mm'] },
  { id: 'alipay', label: '支付宝', packages: ['com.eg.android.AlipayGphone'] },
  {
    id: 'cmb',
    label: '招商银行',
    packages: ['cmb.pb', 'com.cmbchina.ccd.pluto.cmbActivity'],
  },
  {
    id: 'icbc',
    label: '工商银行',
    packages: ['com.icbc', 'com.icbc.elife'],
  },
  { id: 'mybank', label: '网商银行', packages: ['com.mybank.android.phone'] },
  { id: 'google_play', label: 'Google Play', packages: ['com.android.vending'] },
  {
    id: 'sms',
    label: '系统短信（银行动账）',
    packages: [
      'com.google.android.apps.messaging',
      'com.android.mms',
      'com.samsung.android.messaging',
      'com.miui.sms',
      'com.huawei.message',
      'com.coloros.mms',
      'com.vivo.message',
    ],
  },
];

const autoPostOptions: Array<ChoiceOption<AutoPostMode>> = [
  { value: 'auto_post', label: '自动直接入账' },
  { value: 'review_all', label: '全部先待复核' },
];

export function AutoCaptureSettingsScreen({
  theme,
  onBack,
}: AutoCaptureSettingsScreenProps) {
  const { dataset, updateSettings, mutateDataset } = useAppStore();
  const auto = useMemo(
    () => getAutoCaptureSettings(dataset.settings),
    [dataset.settings],
  );
  const currency = dataset.settings.currency;

  const [listenerState, setListenerState] =
    useState<NotificationListenerState>('disabled');
  const [accessibilityState, setAccessibilityState] =
    useState<ScreenCaptureServiceState>('disabled');
  const [sdkInt, setSdkInt] = useState(0);
  const [logs, setLogs] = useState<NotificationDebugLogEntry[]>([]);
  const [thresholdInput, setThresholdInput] = useState(() =>
    auto.largeExpenseReviewThresholdMinor
      ? String(minorToMajor(auto.largeExpenseReviewThresholdMinor, currency))
      : '',
  );
  const [importingBill, setImportingBill] = useState(false);
  const [notice, setNotice] = useState<{
    tone: 'info' | 'success' | 'warning' | 'danger';
    message: string;
  } | null>(null);

  const refreshStatus = useCallback(async () => {
    if (!nativeNotificationCaptureAvailable) return;
    const [nextListener, nextA11y, nextSdk, nextLogs] = await Promise.all([
      getNotificationListenerState().catch(() => 'disabled' as const),
      getCurrentScreenCaptureState().catch(() => 'disabled' as const),
      getAndroidSdkInt().catch(() => 0),
      getNotificationDebugLogs().catch(() => []),
    ]);
    setListenerState(nextListener);
    setAccessibilityState(nextA11y);
    setSdkInt(nextSdk);
    setLogs(nextLogs);
  }, []);

  useEffect(() => {
    void refreshStatus();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void refreshStatus();
      }
    });
    return () => sub.remove();
  }, [refreshStatus]);

  const handleToggleEnabled = async (next: boolean) => {
    setNotice(null);
    if (next && Platform.OS === 'android' && Platform.Version >= 33) {
      await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      ).catch(() => undefined);
    }
    await updateSettings({ autoCapture: { enabled: next } });
    if (next && nativeNotificationCaptureAvailable && listenerState !== 'running') {
      setNotice({
        tone: 'warning',
        message: '已打开总开关，但尚未授予系统“通知使用权”。请点击下方按钮开启。',
      });
    }
  };

  const toggleGroup = async (group: ChannelGroup) => {
    const current = new Set(auto.allowedPackages);
    const allEnabled = group.packages.every((pkg) => current.has(pkg));
    if (allEnabled) {
      group.packages.forEach((pkg) => current.delete(pkg));
    } else {
      group.packages.forEach((pkg) => current.add(pkg));
    }
    await updateSettings({
      autoCapture: { allowedPackages: Array.from(current) },
    });
  };

  const saveThreshold = async () => {
    const trimmed = thresholdInput.trim();
    if (!trimmed) {
      await updateSettings({
        autoCapture: { largeExpenseReviewThresholdMinor: undefined },
      });
      setNotice({ tone: 'success', message: '已关闭大额复核阈值。' });
      return;
    }
    const minor = majorToMinor(Number(trimmed), currency);
    if (minor === null || minor <= 0) {
      setNotice({ tone: 'danger', message: '请输入大于 0 的金额，或留空关闭。' });
      return;
    }
    await updateSettings({
      autoCapture: { largeExpenseReviewThresholdMinor: minor },
    });
    setNotice({
      tone: 'success',
      message: `单笔达到 ${formatMoneyMinor(minor, currency)} 时将标记为待复核。`,
    });
  };

  const handleClearLogs = async () => {
    await clearNotificationDebugLogs();
    setLogs([]);
    setNotice({ tone: 'success', message: '本机调试日志已清空。' });
  };

  const handleImportOfficialBill = async () => {
    if (importingBill) return;
    setImportingBill(true);
    setNotice(null);
    try {
      const picked = await pickOfficialBillCsv();
      if (!picked) {
        return;
      }
      let summary = '';
      await mutateDataset((current) => {
        const result = reconcileOfficialBill(current, picked.parsed);
        const platformLabel =
          result.platform === 'alipay' ? '支付宝' : '微信支付';
        const parts: string[] = [];
        if (result.added.length > 0) {
          parts.push(`补漏新增 ${result.added.length} 笔`);
        }
        if (result.enriched.length > 0) {
          parts.push(`补全商户/信息 ${result.enriched.length} 笔`);
        }
        if (result.removedNonSpending.length > 0) {
          parts.push(`清理基金/非支出误记 ${result.removedNonSpending.length} 笔`);
        }
        if (parts.length === 0) {
          summary = `${platformLabel}账单（${picked.fileName}）已完成对账：账本已是最新，跳过重复 ${result.skippedAlreadyImported} 笔、忽略非支出 ${result.ignoredNonSpendingRows} 笔。`;
        } else {
          summary = `${platformLabel}账单（${picked.fileName}）对账完成：${parts.join('，')}（跳过重复 ${result.skippedAlreadyImported} 笔）。`;
        }
        return result.nextDataset;
      });
      setNotice({ tone: 'success', message: summary });
    } catch (error) {
      setNotice({
        tone: 'danger',
        message:
          error instanceof Error ? error.message : '导入官方账单失败，请重试。',
      });
    } finally {
      setImportingBill(false);
    }
  };

  const listenerStatusMessage =
    listenerState === 'running'
      ? '通知监听运行中：已开启白名单硬过滤，非支付通知直接丢弃。'
      : listenerState === 'enabled_not_running'
        ? '通知使用权已开启但服务未运行（可能被系统休眠或回收）。请先关闭再重新开启，并将电池设为“无限制”。'
        : '通知使用权未开启。开启后即可无感捕获微信、支付宝、银行及 Google Play 扣款通知。';
  const listenerStatusTone =
    listenerState === 'running'
      ? 'success'
      : listenerState === 'enabled_not_running'
        ? 'warning'
        : 'info';

  return (
    <Screen
      theme={theme}
      keyboard
      header={
        <PageHeader
          theme={theme}
          title="自动记账"
          subtitle="通知监听与无障碍文本互补 · 只管支出不管余额"
          onBack={onBack}
          backLabel="返回设置"
        />
      }
      testID="auto-capture-settings-screen"
    >
      {notice ? (
        <View style={styles.block}>
          <InlineNotice theme={theme} tone={notice.tone} message={notice.message} />
        </View>
      ) : null}

      {!nativeNotificationCaptureAvailable ? (
        <View style={styles.block}>
          <InlineNotice
            theme={theme}
            tone="info"
            message="Android 通知自动记账仅在 Android 安装包中可用。iOS 可通过快捷指令自动化调用 nyaaccounting://capture-text?text=... 实现银行短信与 Apple Pay 自动入账。"
          />
        </View>
      ) : (
        <View style={styles.section}>
          <SectionHeader title="权限与状态" theme={theme} />
          <InlineNotice
            theme={theme}
            tone={listenerStatusTone}
            message={listenerStatusMessage}
          />
          <View style={styles.buttonRow}>
            <AppButton
              theme={theme}
              label="通知使用权设置"
              onPress={() => void openNotificationListenerSettings()}
              variant="secondary"
              compact
            />
            <AppButton
              theme={theme}
              label="刷新状态"
              onPress={() => void refreshStatus()}
              variant="quiet"
              compact
            />
          </View>

          {sdkInt >= 33 && listenerState !== 'running' ? (
            <View
              style={[
                styles.card,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>
                Android 13+ 受限设置提示
              </Text>
              <Text style={[styles.cardBody, { color: theme.colors.textMuted }]}>
                如果通过 APK 安装且开关呈灰色，请先打开「应用详情 → 右上角菜单 → 允许受限设置」，再返回开启通知使用权和电池“无限制”。
              </Text>
              <AppButton
                theme={theme}
                label="打开应用详情"
                onPress={() => void openAppDetailsSettings()}
                variant="secondary"
                compact
              />
            </View>
          ) : null}
        </View>
      )}

      <View style={styles.section}>
        <SectionHeader title="行为设置" theme={theme} />
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <ToggleRow
            theme={theme}
            title="启用自动记账"
            detail="消费后自动解析并写入月度支出，不修改账户余额。"
            value={auto.enabled}
            onChange={(value) => void handleToggleEnabled(value)}
          />
          <ToggleRow
            theme={theme}
            title="支付页文本互补 + 离线 OCR 兜底"
            detail={`复用无障碍服务优先读取微信/支付宝/银行支付页文字节点；若页面屏蔽节点或缺少商户/金额，自动调用本地离线中文 OCR 兜底识别（不落盘截图）。当前：${
              accessibilityState === 'running' ? '运行中' : '未运行'
            }`}
            value={auto.accessibilityAssistEnabled}
            onChange={(value) =>
              void updateSettings({
                autoCapture: { accessibilityAssistEnabled: value },
              })
            }
          />
          {nativeNotificationCaptureAvailable &&
          auto.accessibilityAssistEnabled &&
          accessibilityState !== 'running' ? (
            <AppButton
              theme={theme}
              label="前往无障碍设置"
              onPress={() => void openCurrentScreenCaptureSettings()}
              variant="quiet"
              compact
            />
          ) : null}
          <ToggleRow
            theme={theme}
            title="外币自动估算本币"
            detail="使用本地缓存的每日参考汇率立即计入本月预算，账目上标注“估”。"
            value={auto.autoEstimateForeignCurrency}
            onChange={(value) =>
              void updateSettings({
                autoCapture: { autoEstimateForeignCurrency: value },
              })
            }
          />
          <ToggleRow
            theme={theme}
            title="未知文案 AI 兜底"
            detail="本地规则未命中时，将脱敏后的单条纯文本发往已配置的 AI 接口解析。"
            value={auto.aiFallbackEnabled}
            onChange={(value) =>
              void updateSettings({
                autoCapture: { aiFallbackEnabled: value },
              })
            }
          />
        </View>

        <ChoiceChips
          theme={theme}
          value={auto.autoPostMode}
          options={autoPostOptions}
          onChange={(mode) =>
            void updateSettings({ autoCapture: { autoPostMode: mode } })
          }
        />

        <FormField
          theme={theme}
          label={`大额复核阈值（${currency}，可选）`}
          value={thresholdInput}
          onChangeText={setThresholdInput}
          placeholder="例如 1000，留空表示不提醒"
          keyboardType="decimal-pad"
          hint="达到该金额的自动入账会标为“待复核”，但仍会实时计入月预算。"
        />
        <AppButton
          theme={theme}
          label="保存阈值"
          onPress={() => void saveThreshold()}
          variant="secondary"
          compact
        />
      </View>

      <View style={styles.section}>
        <SectionHeader title="官方账单导入对账" theme={theme} />
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.cardTitle, { color: theme.colors.text }]}>
            微信 / 支付宝官方 CSV 账单对账
          </Text>
          <Text style={[styles.cardBody, { color: theme.colors.textMuted }]}>
            定期导入微信或支付宝导出的官方 CSV 账单，自动补齐漏记消费、升级缺商户的占位账目、并自动清理误记的基金/理财/转账记录。重复导入同一份账单会自动幂等跳过。
          </Text>
          <AppButton
            theme={theme}
            label={importingBill ? '正在解析对账…' : '选择官方账单 CSV'}
            icon="document-text-outline"
            onPress={() => void handleImportOfficialBill()}
            loading={importingBill}
            variant="secondary"
            compact
          />
        </View>
      </View>

      <View style={styles.section}>
        <SectionHeader title="监听白名单" theme={theme} />
        <Text style={[styles.helper, { color: theme.colors.textMuted }]}>
          非白名单应用、普通微信聊天与短信验证码会在原生层直接丢弃，绝不落盘。
        </Text>
        <View style={styles.chipWrap}>
          {CHANNEL_GROUPS.map((group) => {
            const active = group.packages.some((pkg) =>
              auto.allowedPackages.includes(pkg),
            );
            return (
              <Pressable
                key={group.id}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => void toggleGroup(group)}
                style={[
                  styles.channelChip,
                  {
                    backgroundColor: active
                      ? theme.colors.primaryContainer
                      : theme.colors.surface,
                    borderColor: active
                      ? theme.colors.primary
                      : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.channelChipText,
                    {
                      color: active
                        ? theme.colors.onPrimaryContainer
                        : theme.colors.textMuted,
                    },
                  ]}
                >
                  {group.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {nativeNotificationCaptureAvailable ? (
        <View style={styles.section}>
          <SectionHeader title="本机调试台（最近 50 条）" theme={theme} />
          <View style={styles.buttonRow}>
            <AppButton
              theme={theme}
              label="刷新日志"
              onPress={() => void refreshStatus()}
              variant="secondary"
              compact
            />
            <AppButton
              theme={theme}
              label="清空日志"
              onPress={() => void handleClearLogs()}
              variant="quiet"
              compact
            />
          </View>
          {logs.length === 0 ? (
            <Text style={[styles.helper, { color: theme.colors.textMuted }]}>
              暂无捕获记录。开启权限后消费一笔即可在这里看到原文与规则解析预览。调试日志不会写入备份。
            </Text>
          ) : (
            <View style={styles.logList}>
              {logs.map((entry) => {
                const parsed = parsePaymentEvent(
                  {
                    id: entry.id,
                    source:
                      entry.source === 'accessibility'
                        ? 'accessibility'
                        : 'notification',
                    packageName: entry.packageName,
                    title: entry.title,
                    text: entry.text,
                    postTimeMs: entry.postTimeMs,
                  },
                  currency,
                );
                const badge = !parsed
                  ? '未命中规则'
                  : parsed.isAmountMissing
                    ? `待补金额 · ${parsed.merchant}（原通知被截断）`
                    : parsed.kind !== 'expense' && parsed.kind !== 'refund'
                      ? `忽略 (${parsed.kind})${parsed.hasExplicitOccurredTime ? ' · 可回滚误记' : ''}`
                      : `${parsed.kind === 'refund' ? '退款' : '支出'} ${formatMoneyMinor(parsed.amountMinor, parsed.currency)} · ${parsed.merchant}${parsed.isPlaceholderMerchant ? '（待补全）' : ''}`;
                return (
                  <View
                    key={entry.id}
                    style={[
                      styles.logCard,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.logMeta,
                        { color: theme.colors.textMuted },
                      ]}
                      numberOfLines={1}
                    >
                      {entry.packageName} · {entry.source}
                      {entry.status === 'queued_ocr' ? ' (OCR)' : ''} ·{' '}
                      {new Date(entry.postTimeMs).toLocaleTimeString('zh-CN')}
                    </Text>
                    <Text
                      style={[styles.logTitle, { color: theme.colors.text }]}
                      numberOfLines={1}
                    >
                      {entry.title || '(无标题)'}
                    </Text>
                    <Text
                      style={[
                        styles.logBody,
                        { color: theme.colors.textMuted },
                      ]}
                    >
                      {entry.text}
                    </Text>
                    <Text
                      style={[
                        styles.logBadge,
                        {
                          color: parsed
                            ? theme.colors.primary
                            : theme.colors.warning,
                        },
                      ]}
                    >
                      预览：{badge}
                    </Text>
                  </View>
                );
              })}
            </View>
          )}
        </View>
      ) : null}

      <View style={styles.section}>
        <SectionHeader title="跨平台与 iOS 快捷指令" theme={theme} />
        <Text style={[styles.helper, { color: theme.colors.textMuted }]}>
          支持通过深链 nyaaccounting://capture-text?text=消费文本 将银行短信或 Apple Pay 交易传入同一套本地解析与去重引擎。
        </Text>
      </View>
    </Screen>
  );
}

function ToggleRow({
  theme,
  title,
  detail,
  value,
  onChange,
}: {
  theme: AppTheme;
  title: string;
  detail: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <View style={styles.toggleRow}>
      <View style={styles.toggleCopy}>
        <Text style={[styles.toggleTitle, { color: theme.colors.text }]}>
          {title}
        </Text>
        <Text style={[styles.toggleDetail, { color: theme.colors.textMuted }]}>
          {detail}
        </Text>
      </View>
      <Switch
        accessibilityLabel={title}
        value={value}
        onValueChange={onChange}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
    marginBottom: spacing.md,
  },
  section: {
    gap: spacing.sm,
    marginBottom: spacing.lg,
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.md,
  },
  cardTitle: {
    fontSize: typography.body,
    fontWeight: '600',
  },
  cardBody: {
    fontSize: typography.caption,
    lineHeight: 18,
  },
  buttonRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  toggleCopy: {
    flex: 1,
    gap: 2,
  },
  toggleTitle: {
    fontSize: typography.body,
    fontWeight: '500',
  },
  toggleDetail: {
    fontSize: typography.caption,
    lineHeight: 17,
  },
  helper: {
    fontSize: typography.caption,
    lineHeight: 18,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  channelChip: {
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  channelChipText: {
    fontSize: typography.caption,
    fontWeight: '500',
  },
  logList: {
    gap: spacing.sm,
  },
  logCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.md,
    padding: spacing.sm,
    gap: 4,
  },
  logMeta: {
    fontSize: 11,
  },
  logTitle: {
    fontSize: typography.caption,
    fontWeight: '600',
  },
  logBody: {
    fontSize: typography.caption,
    lineHeight: 17,
  },
  logBadge: {
    fontSize: typography.caption,
    fontWeight: '500',
  },
});
