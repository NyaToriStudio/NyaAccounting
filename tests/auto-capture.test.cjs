const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const domain = require('../.test-build-tests/domain/index.js');

const BASE_TIME = Date.parse('2026-12-17T12:30:15+08:00');

describe('notificationParser', () => {
  test('parses WeChat payment notification and ignores regular chats', () => {
    const chat = domain.parsePaymentEvent({
      id: 'e1',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '张三',
      text: '今天午饭花了 35 元',
      postTimeMs: BASE_TIME,
    });
    assert.equal(chat, null);

    const payment = domain.parsePaymentEvent({
      id: 'e2',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：你已成功支付 ¥32.50，收款方：瑞幸咖啡',
      postTimeMs: BASE_TIME,
    });
    assert.ok(payment);
    assert.equal(payment.kind, 'expense');
    assert.equal(payment.amountMinor, 3250);
    assert.equal(payment.currency, 'CNY');
    assert.equal(payment.merchant, '瑞幸咖啡');
    assert.equal(payment.paymentChannel, 'wechat_pay');
    assert.equal(payment.role, 'frontend');
  });

  test('parses Alipay notification and filters internal repayment', () => {
    const expense = domain.parsePaymentEvent({
      id: 'e3',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '你有一笔支出 50.00 元，商户：星巴克，使用招商银行信用卡(1234)',
      postTimeMs: BASE_TIME,
    });
    assert.ok(expense);
    assert.equal(expense.kind, 'expense');
    assert.equal(expense.amountMinor, 5000);
    assert.equal(expense.merchant, '星巴克');
    assert.equal(expense.fundingInstrument?.last4, '1234');
    assert.equal(expense.fundingInstrument?.issuer, '招商银行');

    const repayment = domain.parsePaymentEvent({
      id: 'e4',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '花呗还款成功 1200.00 元',
      postTimeMs: BASE_TIME,
    });
    assert.ok(repayment);
    assert.equal(repayment.kind, 'repayment');
  });

  test('parses CMB credit card notification and strips account balance', () => {
    const cmb = domain.parsePaymentEvent({
      id: 'e5',
      source: 'notification',
      packageName: 'cmb.pb',
      title: '招商银行',
      text: '您尾号1234的信用卡12月17日快捷支付人民币50.00元，商户：支付宝-星巴克，可用额度人民币20000.00元。',
      postTimeMs: BASE_TIME + 3000,
    });
    assert.ok(cmb);
    assert.equal(cmb.kind, 'expense');
    assert.equal(cmb.amountMinor, 5000);
    assert.equal(cmb.thirdPartyChannelHint, 'alipay');
    assert.equal(cmb.fundingInstrument?.issuer, '招商银行');
    assert.equal(cmb.fundingInstrument?.last4, '1234');
    assert.equal(cmb.fundingInstrument?.type, 'credit_card');
    assert.equal(cmb.role, 'backend');
  });

  test('parses ICBC SMS notification and ignores OTP messages', () => {
    const otp = domain.parsePaymentEvent({
      id: 'e6',
      source: 'notification',
      packageName: 'com.google.android.apps.messaging',
      title: '95588',
      text: '【工商银行】您的验证码为 482910，切勿告知他人。',
      postTimeMs: BASE_TIME,
    });
    assert.equal(otp, null);

    const sms = domain.parsePaymentEvent({
      id: 'e7',
      source: 'notification',
      packageName: 'com.google.android.apps.messaging',
      title: '95588',
      text: '您尾号8899卡12月17日12:30网上支付(财付通)支出人民币18.80元，余额520.00元。【工商银行】',
      postTimeMs: BASE_TIME,
    });
    assert.ok(sms);
    assert.equal(sms.kind, 'expense');
    assert.equal(sms.amountMinor, 1880);
    assert.equal(sms.fundingInstrument?.issuer, '工商银行');
    assert.equal(sms.fundingInstrument?.last4, '8899');
    assert.equal(sms.thirdPartyChannelHint, 'wechat_pay');
  });

  test('classifies MYbank internal transfers as transfer', () => {
    const transfer = domain.parsePaymentEvent({
      id: 'e8',
      source: 'notification',
      packageName: 'com.mybank.android.phone',
      title: '网商银行',
      text: '您尾号5566账户向余利宝转出人民币1000.00元。',
      postTimeMs: BASE_TIME,
    });
    assert.ok(transfer);
    assert.equal(transfer.kind, 'transfer');
    assert.equal(transfer.amountMinor, 100000);
  });

  test('parses Google Play foreign currency notification', () => {
    const gp = domain.parsePaymentEvent({
      id: 'e9',
      source: 'notification',
      packageName: 'com.android.vending',
      title: 'Google Play',
      text: 'Payment of US$9.99 for YouTube Premium was successful.',
      postTimeMs: BASE_TIME,
    });
    assert.ok(gp);
    assert.equal(gp.kind, 'expense');
    assert.equal(gp.currency, 'USD');
    assert.equal(gp.amountMinor, 999);
    assert.equal(gp.role, 'frontend');
  });

  test('does not collapse two distinct transactions inside the same minute', () => {
    const fp1 = domain.computeEventFingerprint({
      id: 'e10',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：¥3.00',
      postTimeMs: BASE_TIME,
    });
    const fp2 = domain.computeEventFingerprint({
      id: 'e11',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：¥3.00',
      postTimeMs: BASE_TIME + 12_000,
    });
    assert.notEqual(fp1, fp2);
  });

  test('masks sensitive digits and balances before AI fallback', () => {
    const masked = domain.maskSensitivePaymentText(
      '尊敬的张三先生，卡号6222021234567890123消费50元，余额人民币12345.67元，手机13800138000',
    );
    assert.ok(!masked.includes('6222021234567890123'));
    assert.ok(!masked.includes('12345.67'));
    assert.ok(!masked.includes('13800138000'));
    assert.ok(masked.includes('****0123'));
    assert.ok(masked.includes('余额[已脱敏]'));
  });
});

describe('merchantMemory & autoCapture settings', () => {
  test('learns and matches merchant categories while ignoring placeholders', () => {
    let rules = domain.upsertMerchantCategory([], '支付宝消费', 'food');
    assert.equal(rules.length, 0);

    rules = domain.upsertMerchantCategory(rules, '支付宝-星巴克有限公司', 'food', 'coffee');
    const found = domain.findMerchantCategory('星巴克', rules);
    assert.deepEqual(found, { categoryId: 'food', subcategoryId: 'coffee' });
  });

  test('normalizes autoCapture settings with defaults', () => {
    const settings = domain.normalizeAppSettings({});
    assert.equal(settings.autoCapture?.enabled, false);
    assert.equal(settings.autoCapture?.autoPostMode, 'auto_post');
    assert.equal(settings.autoCapture?.autoEstimateForeignCurrency, true);
    assert.ok(settings.autoCapture?.allowedPackages.includes('com.tencent.mm'));
  });
});

const pipeline = require('../.test-build-tests/services/autoCapturePipeline.js');

function makeDataset(overrides = {}) {
  return {
    settings: domain.createDefaultAppSettings(overrides.settings),
    transactions: overrides.transactions ?? [],
    recurringExpenses: overrides.recurringExpenses ?? [],
    merchantMemory: overrides.merchantMemory ?? [],
  };
}

const mockConvert = (amountMinor, from, to) => {
  if (from === 'USD' && to === 'CNY') {
    return {
      convertedAmountMinor: Math.round(amountMinor * 7.25),
      exchangeRate: 7.25,
    };
  }
  return null;
};

describe('autoMerge & applyAutoCaptureBatch', () => {
  test('merges Alipay + CMB same-currency notifications into one transaction', () => {
    const alipay = domain.parsePaymentEvent({
      id: 'm1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '支出 50.00 元，商户：星巴克',
      postTimeMs: BASE_TIME,
    });
    const cmb = domain.parsePaymentEvent({
      id: 'm2',
      source: 'notification',
      packageName: 'cmb.pb',
      title: '招商银行',
      text: '您尾号1234的信用卡快捷支付人民币50.00元，商户：支付宝-星巴克',
      postTimeMs: BASE_TIME + 4_000,
    });
    assert.ok(alipay && cmb);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [alipay, cmb], []);
    assert.equal(res.created.length, 1);
    assert.equal(res.updated.length, 1);
    assert.equal(res.nextDataset.transactions.length, 1);
    const tx = res.nextDataset.transactions[0];
    assert.equal(tx.amountMinor, 5000);
    assert.equal(tx.merchant, '星巴克');
    assert.equal(tx.paymentChannel, 'alipay');
    assert.equal(tx.fundingInstrument?.last4, '1234');
    assert.equal(tx.mergedSourceFingerprints?.length, 1);
  });

  test('upgrades placeholder merchant when CMB arrives before Alipay', () => {
    const cmb = domain.parsePaymentEvent({
      id: 'r1',
      source: 'notification',
      packageName: 'cmb.pb',
      title: '招商银行',
      text: '您尾号1234的信用卡通过支付宝快捷支付人民币42.00元',
      postTimeMs: BASE_TIME,
    });
    const alipay = domain.parsePaymentEvent({
      id: 'r2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '支出 42.00 元，商户：盒马鲜生',
      postTimeMs: BASE_TIME + 3_000,
    });
    assert.ok(cmb && alipay);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [cmb, alipay], []);
    assert.equal(res.nextDataset.transactions.length, 1);
    assert.equal(res.nextDataset.transactions[0].merchant, '盒马鲜生');
    assert.equal(res.nextDataset.transactions[0].fundingInstrument?.last4, '1234');
  });

  test('merges Google Play USD + bank CNY auto-conversion and upgrades estimated to actual', () => {
    const gp = domain.parsePaymentEvent({
      id: 'g1',
      source: 'notification',
      packageName: 'com.android.vending',
      title: 'Google Play',
      text: 'Payment of US$9.99 was successful.',
      postTimeMs: BASE_TIME,
    });
    const cmb = domain.parsePaymentEvent({
      id: 'g2',
      source: 'notification',
      packageName: 'cmb.pb',
      title: '招商银行',
      text: '您尾号4321信用卡消费人民币72.90元，商户：GOOGLE *YouTube',
      postTimeMs: BASE_TIME + 10_000,
    });
    assert.ok(gp && cmb);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [gp, cmb], [], {
      convertForeignMinor: mockConvert,
    });
    assert.equal(res.nextDataset.transactions.length, 1);
    const tx = res.nextDataset.transactions[0];
    assert.equal(tx.currency, 'USD');
    assert.equal(tx.amountMinor, 999);
    assert.equal(tx.convertedCurrency, 'CNY');
    assert.equal(tx.convertedAmountMinor, 7290);
    assert.equal(tx.conversionSource, 'actual');
    assert.equal(tx.fundingInstrument?.last4, '4321');
  });

  test('merges cross-day refunds within 5 days', () => {
    const alipayRefund = domain.parsePaymentEvent({
      id: 'rf1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝',
      text: '退款成功 35.00 元，商户：淘宝',
      postTimeMs: BASE_TIME,
    });
    const bankRefund = domain.parsePaymentEvent({
      id: 'rf2',
      source: 'notification',
      packageName: 'cmb.pb',
      title: '招商银行',
      text: '您尾号1234信用卡退货入账人民币35.00元，商户：支付宝-淘宝',
      postTimeMs: BASE_TIME + 3 * 24 * 60 * 60 * 1000,
    });
    assert.ok(alipayRefund && bankRefund);

    const res = pipeline.applyAutoCaptureBatch(
      makeDataset(),
      [alipayRefund, bankRefund],
      [],
    );
    assert.equal(res.nextDataset.transactions.length, 1);
    assert.equal(res.nextDataset.transactions[0].kind, 'refund');
  });

  test('links recurring expense, applies merchant memory, and flags large expenses', () => {
    const dataset = makeDataset({
      settings: {
        autoCapture: { largeExpenseReviewThresholdMinor: 100000 },
      },
      recurringExpenses: [
        {
          schemaVersion: 1,
          id: 'rec_gp',
          name: 'Google Play',
          merchant: 'Google Play',
          amountMinor: 999,
          currency: 'USD',
          categoryId: 'digital',
          cadence: 'monthly',
          interval: 1,
          startDate: '2026-01-01',
          active: true,
          paymentChannel: 'other',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      merchantMemory: [
        {
          merchantKey: '星巴克',
          categoryId: 'food',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    });

    const gp = domain.parsePaymentEvent({
      id: 'p1',
      source: 'notification',
      packageName: 'com.android.vending',
      title: 'Google Play',
      text: 'Payment of US$9.99 successful.',
      postTimeMs: BASE_TIME,
    });
    const coffee = domain.parsePaymentEvent({
      id: 'p2',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：¥1200.00，收款方：星巴克',
      postTimeMs: BASE_TIME + 1_000,
    });
    assert.ok(gp && coffee);

    const res = pipeline.applyAutoCaptureBatch(dataset, [gp, coffee], [], {
      convertForeignMinor: mockConvert,
    });
    const gpTx = res.nextDataset.transactions.find((t) => t.currency === 'USD');
    const coffeeTx = res.nextDataset.transactions.find((t) => t.currency === 'CNY');
    assert.equal(gpTx?.recurringExpenseId, 'rec_gp');
    assert.equal(gpTx?.categoryId, 'digital');
    assert.equal(gpTx?.conversionSource, 'estimated');
    assert.equal(coffeeTx?.categoryId, 'food');
    assert.equal(coffeeTx?.needsReview, true);

    // Offline undo removes the transaction
    const undoRes = pipeline.applyAutoCaptureBatch(
      res.nextDataset,
      [],
      [coffeeTx.id],
    );
    assert.deepEqual(undoRes.undoneIds, [coffeeTx.id]);
    assert.equal(undoRes.nextDataset.transactions.length, 1);
  });
});

describe('parseAppDeepLink', () => {
  test('parses capture-text deep link for iOS Shortcuts', () => {
    const link = domain.parseAppDeepLink(
      'nyaaccounting://capture-text?source=ios_sms&title=%E6%8B%9B%E5%95%86%E9%93%B6%E8%A1%8C&text=%E6%B6%88%E8%B4%B9%E4%BA%BA%E6%B0%91%E5%B8%8125.00%E5%85%83',
      BASE_TIME,
    );
    assert.equal(link?.type, 'capture-text');
    assert.equal(link?.event.source, 'shortcut');
    assert.equal(link?.event.title, '招商银行');
    assert.equal(link?.event.text, '消费人民币25.00元');
  });

  test('parses transaction edit deep link and rejects unknown schemes', () => {
    const link = domain.parseAppDeepLink('nyaaccounting://transaction/tx_123');
    assert.deepEqual(link, { type: 'transaction', transactionId: 'tx_123' });
    assert.equal(domain.parseAppDeepLink('https://example.com'), null);
    assert.equal(domain.parseAppDeepLink('nyaaccounting://capture-text?text='), null);
  });
});
