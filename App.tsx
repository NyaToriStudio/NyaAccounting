import { Ionicons } from '@expo/vector-icons';
import { useFonts } from 'expo-font';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  Image,
  Linking,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';

import { AppTab, BottomNav } from './src/components/BottomNav';
import { CaptureFab, CaptureSheet } from './src/components/CaptureSheet';
import {
  Transaction,
  type CapturedPaymentEvent,
  type ParsedPaymentEvent,
} from './src/domain/types';
import { parseAppDeepLink } from './src/domain/deepLink';
import {
  parsePaymentEvent,
  shouldRefineWithAi,
  shouldTryAiFallback,
} from './src/domain/notificationParser';
import { getAutoCaptureSettings } from './src/domain/settings';
import { AutoCaptureSettingsScreen } from './src/screens/AutoCaptureSettingsScreen';
import { CaptureScreen, type CaptureEntryMode } from './src/screens/CaptureScreen';
import { CategorySettingsScreen } from './src/screens/CategorySettingsScreen';
import { RecordsScreen } from './src/screens/RecordsScreen';
import { RecurringExpensesScreen } from './src/screens/RecurringExpensesScreen';
import {
  SettingsScreen,
  type SettingsDetailSection,
} from './src/screens/SettingsScreen';
import { StatsScreen } from './src/screens/StatsScreen';
import { TransactionEditScreen } from './src/screens/TransactionEditScreen';
import { UpdateBanner } from './src/components/UpdateBanner';
import {
  ackPendingAutoCaptureUndos,
  ackPendingPaymentEvents,
  applyAutoCaptureBatch,
  type PaymentSuppression,
  applyExpoUpdate,
  cancelQueuedAutoCaptureHint,
  checkForAppUpdates,
  consumePendingEditTransactionId,
  consumePendingScreenCaptures,
  consumePendingScreenCaptureError,
  convertAmountMinor,
  CURRENT_APP_VERSION,
  downloadAndInstallGitHubApk,
  formatAutoCapturedNotification,
  getCachedExchangeRates,
  isGitHubReleaseNewer,
  parsePaymentEventWithAiFallback,
  peekPendingAutoCaptureUndos,
  peekPendingPaymentEvents,
  refreshExchangeRatesIfStale,
  resolveUpdateChannel,
  showAutoCapturedNotification,
  subscribeAutoCaptureEditRequest,
  subscribePendingAutoCapture,
} from './src/services';
import type { AppUpdateCheckResult } from './src/services';
import { useHardwareBack } from './src/hooks/useHardwareBack';
import {
  AppStoreProvider,
  useAppStore,
} from './src/store/AppStore';
import { getTheme, spacing, typography } from './src/theme';

function AppContent() {
  const [iconsLoaded, iconFontError] = useFonts(Ionicons.font);
  const systemColorScheme = useColorScheme();
  const {
    dataset,
    hydrated,
    updateTransaction,
    removeTransaction,
    mutateDataset,
    learnMerchantCategory,
  } = useAppStore();
  type AppRoute =
    | { type: 'tab'; tab: AppTab }
    | { type: 'capture'; mode?: CaptureEntryMode }
    | { type: 'settings'; section: SettingsDetailSection }
    | { type: 'auto-capture-settings' }
    | { type: 'category-settings' }
    | { type: 'transaction'; transactionId: string }
    | { type: 'recurring-expenses'; startCreating: boolean };
  const [routes, setRoutes] = useState<AppRoute[]>([
    { type: 'tab', tab: 'records' },
  ]);
  const [captureSheetVisible, setCaptureSheetVisible] = useState(false);
  const insets = useSafeAreaInsets();
  const [pendingScreenshotUris, setPendingScreenshotUris] = useState<string[]>([]);
  const [pendingScreenshotError, setPendingScreenshotError] = useState<string | null>(null);
  const [updateCheck, setUpdateCheck] = useState<AppUpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [downloadingUpdate, setDownloadingUpdate] = useState(false);
  const [applyingOta, setApplyingOta] = useState(false);
  const clearPendingScreenshot = useCallback(() => {
    setPendingScreenshotUris([]);
    setPendingScreenshotError(null);
  }, []);
  const currentRoute = routes[routes.length - 1];

  const drainingAutoCaptureRef = useRef(false);
  const recentSuppressionsRef = useRef<PaymentSuppression[]>([]);
  const lastExternalEditRef = useRef<{
    transactionId: string;
    handledAt: number;
  } | null>(null);
  const datasetRef = useRef(dataset);
  datasetRef.current = dataset;

  const openTransactionById = useCallback((transactionId: string) => {
    setRoutes((current) => {
      const top = current[current.length - 1];
      if (top?.type === 'transaction' && top.transactionId === transactionId) {
        return current;
      }
      const withoutDuplicate = current.filter(
        (route) =>
          !(route.type === 'transaction' && route.transactionId === transactionId),
      );
      return [...withoutDuplicate, { type: 'transaction', transactionId }];
    });
  }, []);

  const openTransactionFromExternal = useCallback(
    (transactionId: string, clearNativePending = false) => {
      if (clearNativePending) {
        void consumePendingEditTransactionId().catch(() => null);
      }
      const now = Date.now();
      const last = lastExternalEditRef.current;
      if (
        last &&
        last.transactionId === transactionId &&
        now - last.handledAt < 2_000
      ) {
        return;
      }
      lastExternalEditRef.current = { transactionId, handledAt: now };
      openTransactionById(transactionId);
    },
    [openTransactionById],
  );

  const drainAutoCaptureQueue = useCallback(async () => {
    if (drainingAutoCaptureRef.current) {
      return;
    }
    drainingAutoCaptureRef.current = true;
    try {
      const [undoIds, pendingEvents] = await Promise.all([
        peekPendingAutoCaptureUndos().catch(() => []),
        peekPendingPaymentEvents().catch(() => []),
      ]);
      if (undoIds.length === 0 && pendingEvents.length === 0) {
        return;
      }

      const currentSettings = datasetRef.current.settings;
      const autoSettings = getAutoCaptureSettings(currentSettings);
      const defaultCurrency = currentSettings.currency;
      const parsed: ParsedPaymentEvent[] = [];
      let aiFallbackCount = 0;
      for (const event of pendingEvents) {
        let result = parsePaymentEvent(event, defaultCurrency);
        const canUseAi =
          autoSettings.aiFallbackEnabled &&
          currentSettings.ai.enabled &&
          aiFallbackCount < 5;
        if (!result && canUseAi && shouldTryAiFallback(event, defaultCurrency)) {
          aiFallbackCount += 1;
          result = await parsePaymentEventWithAiFallback(event, currentSettings);
        } else if (result && canUseAi && shouldRefineWithAi(event, result)) {
          aiFallbackCount += 1;
          const refined = await parsePaymentEventWithAiFallback(
            event,
            currentSettings,
          );
          if (
            refined &&
            (refined.kind !== result.kind || !refined.isPlaceholderMerchant)
          ) {
            result = {
              ...result,
              ...refined,
              date: result.hasExplicitOccurredTime ? result.date : refined.date,
              time: result.hasExplicitOccurredTime ? result.time : refined.time,
              hasExplicitOccurredTime:
                result.hasExplicitOccurredTime || refined.hasExplicitOccurredTime,
              isEnrichmentOnly:
                result.isEnrichmentOnly || refined.isEnrichmentOnly,
            };
          }
        }
        if (result) {
          parsed.push(result);
        }
      }

      const hasForeign = parsed.some((item) => item.currency !== defaultCurrency);
      const rateSnapshot = hasForeign
        ? await getCachedExchangeRates()
        : null;
      if (hasForeign) {
        void refreshExchangeRatesIfStale();
      }

      let createdTransactions: Transaction[] = [];
      let snapshotForNotification = datasetRef.current;
      await mutateDataset((current) => {
        const batch = applyAutoCaptureBatch(current, parsed, undoIds, {
          suppressions: recentSuppressionsRef.current,
          convertForeignMinor: rateSnapshot
            ? (amountMinor, fromCurrency, toCurrency) =>
                convertAmountMinor(amountMinor, fromCurrency, toCurrency, rateSnapshot)
            : undefined,
        });
        recentSuppressionsRef.current = batch.suppressions;
        createdTransactions = batch.created;
        snapshotForNotification = batch.nextDataset;
        return batch.nextDataset;
      });

      await Promise.all([
        ackPendingAutoCaptureUndos(undoIds),
        ackPendingPaymentEvents(pendingEvents.map((event) => event.id)),
        cancelQueuedAutoCaptureHint(),
      ]);

      // Notify at most 3 recent creations so returning after days doesn't spam the shade.
      for (const tx of createdTransactions.slice(0, 3)) {
        const { title, body } = formatAutoCapturedNotification(
          tx,
          snapshotForNotification,
        );
        await showAutoCapturedNotification(tx.id, title, body).catch(() => false);
      }
    } catch {
      // Leave un-acked events in native queue for retry on next activation.
    } finally {
      drainingAutoCaptureRef.current = false;
    }
  }, [mutateDataset]);

  const ingestShortcutEvent = useCallback(
    async (event: CapturedPaymentEvent) => {
      const currentSettings = datasetRef.current.settings;
      const autoSettings = getAutoCaptureSettings(currentSettings);
      const defaultCurrency = currentSettings.currency;
      let parsed = parsePaymentEvent(event, defaultCurrency);
      const canUseAi =
        autoSettings.aiFallbackEnabled && currentSettings.ai.enabled;
      if (!parsed && canUseAi && shouldTryAiFallback(event, defaultCurrency)) {
        parsed = await parsePaymentEventWithAiFallback(event, currentSettings);
      } else if (parsed && canUseAi && shouldRefineWithAi(event, parsed)) {
        const refined = await parsePaymentEventWithAiFallback(
          event,
          currentSettings,
        );
        if (
          refined &&
          (refined.kind !== parsed.kind || !refined.isPlaceholderMerchant)
        ) {
          parsed = {
            ...parsed,
            ...refined,
            date: parsed.hasExplicitOccurredTime ? parsed.date : refined.date,
            time: parsed.hasExplicitOccurredTime ? parsed.time : refined.time,
            hasExplicitOccurredTime:
              parsed.hasExplicitOccurredTime || refined.hasExplicitOccurredTime,
            isEnrichmentOnly:
              parsed.isEnrichmentOnly || refined.isEnrichmentOnly,
          };
        }
      }
      if (!parsed) {
        return;
      }
      const rateSnapshot =
        parsed.currency !== defaultCurrency
          ? await getCachedExchangeRates()
          : null;
      if (parsed.currency !== defaultCurrency) {
        void refreshExchangeRatesIfStale();
      }
      let created: Transaction[] = [];
      let snapshot = datasetRef.current;
      await mutateDataset((current) => {
        const batch = applyAutoCaptureBatch(current, [parsed], [], {
          suppressions: recentSuppressionsRef.current,
          convertForeignMinor: rateSnapshot
            ? (amountMinor, fromCurrency, toCurrency) =>
                convertAmountMinor(amountMinor, fromCurrency, toCurrency, rateSnapshot)
            : undefined,
        });
        recentSuppressionsRef.current = batch.suppressions;
        created = batch.created;
        snapshot = batch.nextDataset;
        return batch.nextDataset;
      });
      for (const tx of created) {
        const { title, body } = formatAutoCapturedNotification(tx, snapshot);
        await showAutoCapturedNotification(tx.id, title, body).catch(() => false);
      }
    },
    [mutateDataset],
  );

  useEffect(() => {
    if (!hydrated) {
      return;
    }
    const handleUrl = (url: string | null) => {
      const link = parseAppDeepLink(url);
      if (!link) return;
      if (link.type === 'transaction') {
        void drainAutoCaptureQueue().then(() =>
          openTransactionFromExternal(link.transactionId, true),
        );
      } else if (link.type === 'capture-text') {
        void ingestShortcutEvent(link.event);
      }
    };
    void Linking.getInitialURL().then(handleUrl).catch(() => undefined);
    const sub = Linking.addEventListener('url', ({ url }) => handleUrl(url));
    return () => sub.remove();
  }, [
    hydrated,
    drainAutoCaptureQueue,
    ingestShortcutEvent,
    openTransactionFromExternal,
  ]);

  useEffect(() => {
    if (!hydrated) {
      return;
    }
    const checkEditRequest = () =>
      consumePendingEditTransactionId()
        .then((txId) => {
          if (txId) {
            openTransactionFromExternal(txId);
          }
        })
        .catch(() => undefined);

    void drainAutoCaptureQueue().then(checkEditRequest);
    const unsubscribePending = subscribePendingAutoCapture(() => {
      void drainAutoCaptureQueue();
    });
    const unsubscribeEdit = subscribeAutoCaptureEditRequest((txId) => {
      void drainAutoCaptureQueue().then(() =>
        openTransactionFromExternal(txId, true),
      );
    });
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void drainAutoCaptureQueue().then(checkEditRequest);
      }
    });
    return () => {
      unsubscribePending();
      unsubscribeEdit();
      appStateSub.remove();
    };
  }, [hydrated, drainAutoCaptureQueue, openTransactionFromExternal]);

  useEffect(() => {
    if (!hydrated) {
      return;
    }
    let active = true;
    const consumePendingCapture = () => Promise.all([
      consumePendingScreenCaptures().catch(() => []),
      consumePendingScreenCaptureError().catch(() => null),
    ]).then(([uris, error]) => {
      if (!active || (uris.length === 0 && !error)) {
        return;
      }
      setPendingScreenshotUris(uris);
      setPendingScreenshotError(error);
      setRoutes((current) =>
        current.some((route) => route.type === 'capture')
          ? current
          : [...current, { type: 'capture' }],
      );
    });
    void consumePendingCapture();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void consumePendingCapture();
      }
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [hydrated]);

  const effectiveUpdateChannel = resolveUpdateChannel(
    dataset.settings.updateChannel,
    CURRENT_APP_VERSION,
  );

  useEffect(() => {
    if (!hydrated) {
      return;
    }
    let active = true;
    setUpdateCheck(null);
    setUpdateError(null);
    setUpdateDismissed(false);
    const checkUpdates = () =>
      checkForAppUpdates(effectiveUpdateChannel)
        .then((result) => {
          if (active) {
            setUpdateCheck(result);
            setUpdateError(null);
          }
        })
        .catch((error: unknown) => {
          if (active) {
            setUpdateError(error instanceof Error ? error.message : '更新检查失败。');
          }
        });
    void checkUpdates();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void checkUpdates();
      }
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, [hydrated, effectiveUpdateChannel]);
  const activeTab =
    [...routes]
      .reverse()
      .find((route): route is Extract<AppRoute, { type: 'tab' }> =>
        route.type === 'tab',
      )?.tab ?? 'records';

  const effectiveColorScheme =
    dataset.settings.theme === 'system'
      ? systemColorScheme
      : dataset.settings.theme;
  const theme = useMemo(
    () => getTheme(effectiveColorScheme),
    [effectiveColorScheme],
  );
  const editingTransaction = currentRoute.type === 'transaction'
    ? dataset.transactions.find(
        (transaction) => transaction.id === currentRoute.transactionId,
      )
    : undefined;

  useEffect(() => {
    if (currentRoute.type === 'transaction' && !editingTransaction) {
      setRoutes((current) => current.slice(0, -1));
    }
  }, [currentRoute.type, editingTransaction]);

  const goBack = () => {
    setRoutes((current) =>
      current.length > 1 ? current.slice(0, -1) : current,
    );
  };

  useHardwareBack(
    () => {
      if (routes.length <= 1) {
        return false;
      }
      goBack();
      return true;
    },
    true,
    -1,
  );

  const openCapture = (mode?: CaptureEntryMode) => {
    setRoutes((current) => [...current, { type: 'capture', mode }]);
  };

  const changeDestination = (destination: AppTab) => {
    setRoutes((current) => {
      if (
        currentRoute.type === 'tab' &&
        currentRoute.tab === destination
      ) {
        return current;
      }
      const previousTabs = current.filter(
        (route) => route.type !== 'tab' || route.tab !== destination,
      );
      return [...previousTabs, { type: 'tab', tab: destination }];
    });
  };

  const openTransaction = (transaction: Transaction) => {
    openTransactionById(transaction.id);
  };

  const openSettingsSection = (section: SettingsDetailSection) => {
    setRoutes((current) => [...current, { type: 'settings', section }]);
  };

  const saveTransaction = async (transaction: Transaction) => {
    const previous = dataset.transactions.find((item) => item.id === transaction.id);
    await updateTransaction(transaction);
    if (
      previous &&
      (previous.categoryId !== transaction.categoryId ||
        previous.subcategoryId !== transaction.subcategoryId ||
        previous.needsReview)
    ) {
      await learnMerchantCategory(
        transaction.merchant,
        transaction.categoryId,
        transaction.subcategoryId,
      ).catch(() => undefined);
    }
    goBack();
  };

  const deleteTransaction = async (id: string) => {
    await removeTransaction(id);
    goBack();
  };

  const handleDownloadUpdate = async () => {
    const release = updateCheck?.githubRelease;
    if (!release) {
      return;
    }
    setDownloadingUpdate(true);
    setUpdateError(null);
    try {
      await downloadAndInstallGitHubApk(release);
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : '更新下载失败。');
    } finally {
      setDownloadingUpdate(false);
    }
  };

  const handleApplyOta = async () => {
    setApplyingOta(true);
    setUpdateError(null);
    try {
      const applied = await applyExpoUpdate();
      if (!applied) {
        setUpdateCheck((current) =>
          current ? { ...current, otaAvailable: false } : current,
        );
      }
    } catch (error) {
      setUpdateError(error instanceof Error ? error.message : '代码更新应用失败。');
    } finally {
      setApplyingOta(false);
    }
  };

  const hasGitHubUpdate = isGitHubReleaseNewer(
    updateCheck?.githubRelease ?? null,
    updateCheck?.currentVersion,
  );
  const shouldShowUpdate =
    !updateDismissed && (hasGitHubUpdate || Boolean(updateCheck?.otaAvailable));

  if (!hydrated || (!iconsLoaded && !iconFontError)) {
    return (
      <View
        style={[styles.loading, { backgroundColor: theme.colors.background }]}
        testID="app-loading"
      >
        <Image
          source={require('./assets/android-icon-foreground.png')}
          style={styles.loadingLogo}
          resizeMode="contain"
          accessibilityLabel="Nya 记账"
        />
        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>Nya 记账</Text>
        <View style={[styles.loadingTrack, { backgroundColor: theme.colors.border }]}>
          <View style={[styles.loadingTrackFill, { backgroundColor: theme.colors.primary }]} />
        </View>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
      </View>
    );
  }

  if (iconFontError) {
    return (
      <View
        style={[styles.loading, { backgroundColor: theme.colors.background }]}
        testID="app-font-error"
      >
        <Image
          source={require('./assets/android-icon-foreground.png')}
          style={styles.loadingLogo}
          resizeMode="contain"
          accessibilityLabel="Nya 记账"
        />
        <Text style={[styles.loadingTitle, { color: theme.colors.text }]}>无法加载界面</Text>
        <Text style={[styles.loadingText, { color: theme.colors.textMuted }]}>
          请重新打开应用后再试。
        </Text>
        <StatusBar style={theme.dark ? 'light' : 'dark'} />
      </View>
    );
  }

  let content;
  if (currentRoute.type === 'recurring-expenses') {
    content = (
      <RecurringExpensesScreen
        theme={theme}
        onBack={goBack}
        startCreating={currentRoute.startCreating}
      />
    );
  } else if (currentRoute.type === 'settings') {
    content = (
      <SettingsScreen
        theme={theme}
        section={currentRoute.section}
        onBack={goBack}
        onOpenSection={openSettingsSection}
        onOpenAutoCapture={() =>
          setRoutes((current) => [
            ...current,
            { type: 'auto-capture-settings' },
          ])
        }
        onOpenCategories={() =>
          setRoutes((current) => [
            ...current,
            { type: 'category-settings' },
          ])
        }
        onOpenRecurringExpenses={() =>
          setRoutes((current) => [
            ...current,
            {
              type: 'recurring-expenses',
              startCreating: dataset.recurringExpenses.length === 0,
            },
          ])
        }
      />
    );
  } else if (currentRoute.type === 'auto-capture-settings') {
    content = <AutoCaptureSettingsScreen theme={theme} onBack={goBack} />;
  } else if (currentRoute.type === 'category-settings') {
    content = <CategorySettingsScreen theme={theme} onBack={goBack} />;
  } else if (currentRoute.type === 'transaction' && editingTransaction) {
    content = (
      <TransactionEditScreen
        key={editingTransaction.id}
        theme={theme}
        transaction={editingTransaction}
        transactions={dataset.transactions}
        locale={dataset.settings.locale}
        defaultCurrency={dataset.settings.currency}
        categories={dataset.settings.categories}
        recurringExpenses={dataset.recurringExpenses}
        paymentChannels={dataset.settings.paymentChannels}
        onSave={saveTransaction}
        onDelete={deleteTransaction}
        onCancel={goBack}
      />
    );
  } else if (currentRoute.type === 'capture') {
    content = (
      <CaptureScreen
        theme={theme}
        initialMode={currentRoute.mode}
        onSaved={goBack}
        onCancel={goBack}
        initialScreenshotUris={pendingScreenshotUris}
        initialScreenshotError={pendingScreenshotError}
        onInitialScreenshotConsumed={clearPendingScreenshot}
      />
    );
  } else {
    switch (currentRoute.type === 'tab' ? currentRoute.tab : 'records') {
      case 'records':
        content = (
          <RecordsScreen
            theme={theme}
            onAdd={() => setCaptureSheetVisible(true)}
            onOpenTransaction={openTransaction}
            onOpenBudgetSettings={() => openSettingsSection('budget')}
          />
        );
        break;
      case 'stats':
        content = <StatsScreen theme={theme} />;
        break;
      case 'settings':
        content = (
          <SettingsScreen
            theme={theme}
            onOpenSection={openSettingsSection}
            onOpenAutoCapture={() =>
              setRoutes((current) => [
                ...current,
                { type: 'auto-capture-settings' },
              ])
            }
            onOpenCategories={() =>
              setRoutes((current) => [
                ...current,
                { type: 'category-settings' },
              ])
            }
            onOpenRecurringExpenses={() =>
              setRoutes((current) => [
                ...current,
                {
                  type: 'recurring-expenses',
                  startCreating: dataset.recurringExpenses.length === 0,
                },
              ])
            }
          />
        );
        break;
    }
  }

  return (
    <View style={[styles.app, { backgroundColor: theme.colors.background }]}>
      {shouldShowUpdate ? (
        <UpdateBanner
          theme={theme}
          release={hasGitHubUpdate ? updateCheck?.githubRelease ?? null : null}
          otaAvailable={Boolean(updateCheck?.otaAvailable)}
          downloading={downloadingUpdate}
          applyingOta={applyingOta}
          error={updateError}
          onDownload={() => void handleDownloadUpdate()}
          onApplyOta={() => void handleApplyOta()}
          onDismiss={() => setUpdateDismissed(true)}
        />
      ) : null}
      {content}
      {currentRoute.type === 'tab' ? (
        <BottomNav
          activeTab={activeTab}
          onChange={changeDestination}
          theme={theme}
        />
      ) : null}
      {currentRoute.type === 'tab' && activeTab === 'records' ? (
        <CaptureFab
          theme={theme}
          onPress={() => setCaptureSheetVisible(true)}
          // Navigation bar: 12 top padding + 32 indicator + 4 gap + ~16 label
          // + bottom inset; keep the FAB 16dp above it.
          bottomOffset={64 + Math.max(insets.bottom, 12) + 16}
        />
      ) : null}
      <CaptureSheet
        theme={theme}
        visible={captureSheetVisible}
        onClose={() => setCaptureSheetVisible(false)}
        onSelect={openCapture}
      />
      <StatusBar style={theme.dark ? 'light' : 'dark'} />
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <AppStoreProvider>
        <AppContent />
      </AppStoreProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  app: {
    flex: 1,
  },
  loading: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.xl,
  },
  loadingLogo: {
    width: 96,
    height: 96,
    marginBottom: spacing.sm,
  },
  loadingText: {
    fontSize: typography.body,
    lineHeight: 22,
    textAlign: 'center',
  },
  loadingTitle: {
    fontSize: typography.sectionTitle,
    fontWeight: '600',
  },
  loadingTrack: {
    width: 72,
    height: 3,
    borderRadius: 2,
    overflow: 'hidden',
    marginTop: spacing.sm,
  },
  loadingTrackFill: {
    width: 32,
    height: '100%',
    borderRadius: 2,
  },
});
