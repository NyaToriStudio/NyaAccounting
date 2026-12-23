import * as DocumentPicker from 'expo-document-picker';
import type { DocumentPickerAsset } from 'expo-document-picker';
import { Platform } from 'react-native';

import {
  parseOfficialBillCsv,
  type OfficialBillParseResult,
} from '../domain/billImport';
import { readNativeTextFileAutoEncoding } from './nativeNotificationCapture';

const MAX_BILL_BYTES = 20 * 1024 * 1024;

export interface PickedOfficialBill {
  fileName: string;
  parsed: OfficialBillParseResult;
}

function decodeBufferAutoEncoding(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(buffer);
    } catch {
      return new TextDecoder('utf-8').decode(buffer);
    }
  }
}

async function readBillAssetText(asset: DocumentPickerAsset): Promise<string> {
  if (typeof asset.size === 'number' && asset.size > MAX_BILL_BYTES) {
    throw new Error('账单文件过大，最大支持 20 MB。');
  }

  if (Platform.OS === 'web') {
    const buffer = asset.file
      ? await asset.file.arrayBuffer()
      : await (async () => {
          const response = await fetch(asset.uri);
          if (!response.ok) {
            throw new Error(`浏览器无法读取所选文件（${response.status}）。`);
          }
          return response.arrayBuffer();
        })();
    return decodeBufferAutoEncoding(buffer);
  }

  if (Platform.OS === 'android') {
    const nativeDecoded = await readNativeTextFileAutoEncoding(asset.uri).catch(
      () => null,
    );
    if (typeof nativeDecoded === 'string') {
      return nativeDecoded;
    }
  }

  const { File } = await import('expo-file-system');
  const file = new File(asset.uri);
  if (file.size > MAX_BILL_BYTES) {
    throw new Error('账单文件过大，最大支持 20 MB。');
  }
  return file.text();
}

export async function pickOfficialBillCsv(): Promise<PickedOfficialBill | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: [
      'text/csv',
      'text/comma-separated-values',
      'application/csv',
      'text/plain',
      'application/octet-stream',
      '*/*',
    ],
    copyToCacheDirectory: true,
    multiple: false,
    base64: false,
  });
  if (result.canceled) {
    return null;
  }

  const asset = result.assets[0];
  if (!asset) {
    throw new Error('没有读取到所选文件。');
  }
  const fileName = asset.name || '官方账单.csv';
  if (/\.zip$/i.test(fileName)) {
    throw new Error('检测到 ZIP 压缩包：微信/支付宝导出的账单压缩包带有 6 位解压密码，请先在系统文件管理器解压出 .csv 文件后再导入。');
  }
  if (/\.xlsx?$/i.test(fileName)) {
    throw new Error('当前请导入 .csv 格式的官方账单（支付宝/微信导出账单解压后即包含 .csv 文件）。');
  }

  const rawText = await readBillAssetText(asset);
  const parsed = parseOfficialBillCsv(rawText);
  return { fileName, parsed };
}
