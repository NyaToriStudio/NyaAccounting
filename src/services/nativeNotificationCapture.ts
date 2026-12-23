import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

import type { CapturedPaymentEvent } from '../domain/types';

export type NotificationListenerState =
  | 'running'
  | 'enabled_not_running'
  | 'disabled';

export interface NotificationDebugLogEntry {
  id: string;
  source: string;
  packageName: string;
  title: string;
  text: string;
  status: string;
  postTimeMs: number;
}

type NativeNotificationCaptureModule = {
  getListenerState: () => Promise<NotificationListenerState>;
  getAndroidSdkInt: () => Promise<number>;
  openListenerSettings: () => Promise<boolean>;
  openAppDetailsSettings: () => Promise<boolean>;
  syncConfig: (
    enabled: boolean,
    accessibilityAssistEnabled: boolean,
    allowedPackages: string[],
  ) => Promise<boolean>;
  peekPendingEvents: () => Promise<string>;
  ackPendingEvents: (ids: string[]) => Promise<boolean>;
  peekPendingUndos: () => Promise<string[]>;
  ackPendingUndos: (ids: string[]) => Promise<boolean>;
  consumePendingEditTransactionId: () => Promise<string | null>;
  showCapturedNotification: (
    transactionId: string,
    title: string,
    body: string,
  ) => Promise<boolean>;
  cancelQueuedHint: () => Promise<boolean>;
  getDebugLogs: () => Promise<string>;
  clearDebugLogs: () => Promise<boolean>;
  readTextFileAutoEncoding?: (uri: string) => Promise<string>;
  addListener: (eventName: string) => void;
  removeListeners: (count: number) => void;
};

const nativeModule = NativeModules.NyaNotificationCapture as
  | NativeNotificationCaptureModule
  | undefined;

export const nativeNotificationCaptureAvailable =
  Platform.OS === 'android' && Boolean(nativeModule);

const emitter =
  nativeNotificationCaptureAvailable && nativeModule
    ? new NativeEventEmitter(nativeModule)
    : null;

const EVENT_PENDING_AVAILABLE = 'NyaNotificationCapturePending';
const EVENT_EDIT_REQUESTED = 'NyaNotificationCaptureEdit';

export async function getNotificationListenerState(): Promise<NotificationListenerState> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return 'disabled';
  }
  return nativeModule.getListenerState();
}

export async function getAndroidSdkInt(): Promise<number> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return 0;
  }
  return nativeModule.getAndroidSdkInt();
}

export async function openNotificationListenerSettings(): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    throw new Error('通知自动记账仅支持 Android 安装包。');
  }
  await nativeModule.openListenerSettings();
}

export async function openAppDetailsSettings(): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    throw new Error('此操作仅支持 Android 安装包。');
  }
  await nativeModule.openAppDetailsSettings();
}

export async function syncNativeAutoCaptureConfig(
  enabled: boolean,
  accessibilityAssistEnabled: boolean,
  allowedPackages: readonly string[],
): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return;
  }
  await nativeModule.syncConfig(
    enabled,
    accessibilityAssistEnabled,
    [...allowedPackages],
  );
}

export async function peekPendingPaymentEvents(): Promise<CapturedPaymentEvent[]> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return [];
  }
  const raw = await nativeModule.peekPendingEvents();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is CapturedPaymentEvent =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).id === 'string' &&
        typeof (item as Record<string, unknown>).packageName === 'string',
    );
  } catch {
    return [];
  }
}

export async function ackPendingPaymentEvents(ids: readonly string[]): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule || ids.length === 0) {
    return;
  }
  await nativeModule.ackPendingEvents([...ids]);
}

export async function peekPendingAutoCaptureUndos(): Promise<string[]> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return [];
  }
  return nativeModule.peekPendingUndos();
}

export async function ackPendingAutoCaptureUndos(ids: readonly string[]): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule || ids.length === 0) {
    return;
  }
  await nativeModule.ackPendingUndos([...ids]);
}

export async function consumePendingEditTransactionId(): Promise<string | null> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return null;
  }
  return nativeModule.consumePendingEditTransactionId();
}

export async function showAutoCapturedNotification(
  transactionId: string,
  title: string,
  body: string,
): Promise<boolean> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return false;
  }
  return nativeModule.showCapturedNotification(transactionId, title, body);
}

export async function cancelQueuedAutoCaptureHint(): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return;
  }
  await nativeModule.cancelQueuedHint();
}

export async function getNotificationDebugLogs(): Promise<NotificationDebugLogEntry[]> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return [];
  }
  const raw = await nativeModule.getDebugLogs();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as NotificationDebugLogEntry[];
  } catch {
    return [];
  }
}

export async function clearNotificationDebugLogs(): Promise<void> {
  if (!nativeNotificationCaptureAvailable || !nativeModule) {
    return;
  }
  await nativeModule.clearDebugLogs();
}

export async function readNativeTextFileAutoEncoding(
  uri: string,
): Promise<string | null> {
  if (
    !nativeNotificationCaptureAvailable ||
    !nativeModule ||
    typeof nativeModule.readTextFileAutoEncoding !== 'function'
  ) {
    return null;
  }
  return nativeModule.readTextFileAutoEncoding(uri);
}

export function subscribePendingAutoCapture(listener: () => void): () => void {
  if (!emitter) {
    return () => undefined;
  }
  const sub = emitter.addListener(EVENT_PENDING_AVAILABLE, listener);
  return () => sub.remove();
}

export function subscribeAutoCaptureEditRequest(
  listener: (transactionId: string) => void,
): () => void {
  if (!emitter) {
    return () => undefined;
  }
  const sub = emitter.addListener(EVENT_EDIT_REQUESTED, (txId: unknown) => {
    if (typeof txId === 'string' && txId.trim()) {
      listener(txId.trim());
    }
  });
  return () => sub.remove();
}
