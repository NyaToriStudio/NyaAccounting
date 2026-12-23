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

describe('real-world Alipay / MYbank / fund DCA regressions', () => {
  test('parses embedded MYbank notice inside Alipay and merges with delayed 30s notification', () => {
    const t0 = Date.parse('2026-12-18T16:17:53+08:00');
    const alipay = domain.parsePaymentEvent({
      id: 'rw1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔13.00元的支出，点此查看详情。',
      postTimeMs: t0,
    });
    const mybank = domain.parsePaymentEvent({
      id: 'rw2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '网商银行交易提醒',
      text: '支付宝支付 13.00元',
      postTimeMs: t0 + 31_000,
    });
    assert.ok(alipay && mybank);
    assert.equal(mybank.role, 'backend');
    assert.equal(mybank.paymentChannel, 'alipay');
    assert.equal(mybank.fundingInstrument?.issuer, '网商银行');
    assert.equal(mybank.amountMinor, 1300);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [alipay, mybank], [], {
      nowIso: new Date(t0 + 32_000).toISOString(),
    });
    assert.equal(res.nextDataset.transactions.length, 1);
    assert.equal(res.nextDataset.transactions[0].amountMinor, 1300);
    assert.equal(res.nextDataset.transactions[0].fundingInstrument?.issuer, '网商银行');
  });

  test('absorbs N:1 split-order combined MYbank total (0.10 + 57.44 = 57.54) without 3rd entry', () => {
    const t0 = Date.parse('2026-12-18T18:55:12+08:00');
    const sub1 = domain.parsePaymentEvent({
      id: 'sp1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔0.10元的支出，点击领取2个支付宝积分。',
      postTimeMs: t0,
    });
    const sub2 = domain.parsePaymentEvent({
      id: 'sp2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔57.44元的支出，点击领取4个支付宝积分。',
      postTimeMs: t0,
    });
    const total = domain.parsePaymentEvent({
      id: 'sp3',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '网商银行交易提醒',
      text: '支付宝支付 57.54元',
      postTimeMs: t0 + 33_000,
    });
    assert.ok(sub1 && sub2 && total);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [sub1, sub2, total], [], {
      nowIso: new Date(t0 + 34_000).toISOString(),
    });
    assert.equal(res.nextDataset.transactions.length, 2);
    const amounts = res.nextDataset.transactions.map((t) => t.amountMinor).sort((a, b) => a - b);
    assert.deepEqual(amounts, [10, 5744]);
    assert.ok(res.nextDataset.transactions.every((t) => t.fundingInstrument?.issuer === '网商银行'));
  });

  test('extracts real merchant from Alipay accessibility success page and rejects home screen', () => {
    const t0 = Date.parse('2026-12-18T11:57:29+08:00');
    const shortA11y = domain.parsePaymentEvent({
      id: 'ac1',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝支付成功页',
      text: '支付成功，回首页，中味餐饮，¥24.00，完成',
      postTimeMs: t0,
    });
    const richA11y = domain.parsePaymentEvent({
      id: 'ac2',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝支付成功页',
      text: '支付成功，回首页，¥，24.00，中味餐饮，¥24.00，付款方式，网商银行储蓄卡(4695)，完成，翻译本页',
      postTimeMs: t0 + 2_000,
    });
    const homeScreen = domain.parsePaymentEvent({
      id: 'ac3',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝支付成功页',
      text: '松开刷新，广州，阴13℃，codex，扫一扫，收付款，出行，卡包，转账，余利宝，基金',
      postTimeMs: t0 + 10_000,
    });
    assert.ok(shortA11y && richA11y);
    assert.equal(shortA11y.merchant, '中味餐饮');
    assert.equal(richA11y.merchant, '中味餐饮');
    assert.equal(richA11y.fundingInstrument?.last4, '4695');
    assert.equal(homeScreen, null);

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [shortA11y, richA11y], [], {
      nowIso: new Date(t0 + 5_000).toISOString(),
    });
    assert.equal(res.nextDataset.transactions.length, 1);
    assert.equal(res.nextDataset.transactions[0].merchant, '中味餐饮');
    assert.equal(res.nextDataset.transactions[0].fundingInstrument?.last4, '4695');
  });

  test('enriches placeholder transaction from bill detail page without creating new row', () => {
    const t0 = Date.parse('2026-12-18T16:17:53+08:00');
    const generic = domain.parsePaymentEvent({
      id: 'bd1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔13.00元的支出，点此查看详情。',
      postTimeMs: t0,
    });
    const detail = domain.parsePaymentEvent({
      id: 'bd2',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝账单详情页',
      text: '账单详情，-13.00，交易成功，商户全称，广州瑞幸咖啡有限公司，商品说明，生椰拿铁，付款方式，网商银行储蓄卡(4695)',
      postTimeMs: t0 + 60_000,
    });
    const unmatchedDetail = domain.parsePaymentEvent({
      id: 'bd3',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝账单详情页',
      text: '账单详情，-99.00，交易成功，商户全称，老账单商户',
      postTimeMs: t0 + 120_000,
    });
    assert.ok(generic && detail && unmatchedDetail);
    assert.equal(detail.isEnrichmentOnly, true);

    const res = pipeline.applyAutoCaptureBatch(
      makeDataset(),
      [generic, detail, unmatchedDetail],
      [],
      { nowIso: new Date(t0 + 130_000).toISOString() },
    );
    assert.equal(res.nextDataset.transactions.length, 1);
    assert.equal(res.nextDataset.transactions[0].merchant, '广州瑞幸咖啡有限公司');
    assert.equal(res.nextDataset.transactions[0].description, '生椰拿铁');
  });

  test('retroactively reverts 交易提醒 and suppresses delayed MYbank notice for fund DCA', () => {
    const t0 = Date.parse('2026-12-18T11:34:43+08:00');
    const deduction = domain.parsePaymentEvent({
      id: 'fd1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔20.00元的支出，点此查看详情。',
      postTimeMs: t0,
    });
    const dca = domain.parsePaymentEvent({
      id: 'fd2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '基金定投扣款成功消息通知',
      text: '你的基金华安国际龙头(DAX)ETF联接(QDII)A定投成功，定投金额为20.00元，定投受理结果预计将于2026-12-2...',
      postTimeMs: t0 + 3_000,
    });
    const mybank = domain.parsePaymentEvent({
      id: 'fd3',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '网商银行交易提醒',
      text: '支付宝支付 20.00元',
      postTimeMs: t0 + 30_000,
    });
    assert.ok(deduction && dca && mybank);
    assert.equal(dca.kind, 'investment');

    // Simulate separate consecutive batches (as happens when JS is alive).
    const b1 = pipeline.applyAutoCaptureBatch(makeDataset(), [deduction], [], {
      nowIso: new Date(t0 + 1_000).toISOString(),
    });
    assert.equal(b1.nextDataset.transactions.length, 1);

    const b2 = pipeline.applyAutoCaptureBatch(b1.nextDataset, [dca], [], {
      nowIso: new Date(t0 + 4_000).toISOString(),
      suppressions: b1.suppressions,
    });
    assert.equal(b2.nextDataset.transactions.length, 0);
    assert.equal(b2.revertedIds.length, 1);

    const b3 = pipeline.applyAutoCaptureBatch(b2.nextDataset, [mybank], [], {
      nowIso: new Date(t0 + 31_000).toISOString(),
      suppressions: b2.suppressions,
    });
    assert.equal(b3.nextDataset.transactions.length, 0);
  });

  test('reverts earlier redacted fund DCA expense using T+2 confirmation notice (amount + fee)', () => {
    const buyTime = Date.parse('2026-12-16T11:06:45+08:00');
    const confirmTime = Date.parse('2026-12-18T12:06:26+08:00');
    const deduction = domain.parsePaymentEvent({
      id: 'fc1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔20.00元的支出，点此查看详情。',
      postTimeMs: buyTime,
    });
    const confirm = domain.parsePaymentEvent({
      id: 'fc2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '基金申购确认成功通知',
      text: '你于2026-12-16买入华安国际龙头(DAX)ETF联接(QDII)A基金已确认成功，确认金额19.98元，手续费0.02元查...',
      postTimeMs: confirmTime,
    });
    assert.ok(deduction && confirm);
    assert.equal(confirm.kind, 'investment');
    assert.equal(confirm.isFundConfirmation, true);
    assert.equal(confirm.originalPurchaseDate, '2026-12-16');
    assert.equal(confirm.confirmedTotalMinor, 2000);

    const b1 = pipeline.applyAutoCaptureBatch(makeDataset(), [deduction], [], {
      nowIso: new Date(buyTime + 1_000).toISOString(),
    });
    assert.equal(b1.nextDataset.transactions.length, 1);

    const b2 = pipeline.applyAutoCaptureBatch(b1.nextDataset, [confirm], [], {
      nowIso: new Date(confirmTime + 1_000).toISOString(),
    });
    assert.equal(b2.nextDataset.transactions.length, 0);
    assert.equal(b2.revertedIds.length, 1);
  });

  test('blocks spam/redacted notifications from AI fallback while allowing unknown real payments', () => {
    const spamCases = [
      { title: '8克能量快成熟了', text: '快来收我' },
      { title: '蚂蚁庄园的小鸡正等你喂食', text: '你的小鸡刚吃完饲料' },
      { title: '芝麻粒限时奖励提醒', text: '10粒晚间芝麻粒已送达' },
      { title: '自选资金流向提醒', text: '您的自选股宝钢股份' },
      { title: '支付宝', text: '已隐藏敏感通知内容' },
      { title: '总资产收益更新提醒', text: '总资产理财收益已更新，立即查看' },
    ];
    for (const item of spamCases) {
      assert.equal(
        domain.shouldTryAiFallback({
          source: 'notification',
          packageName: 'com.eg.android.AlipayGphone',
          title: item.title,
          text: item.text,
        }),
        false,
        `expected spam "${item.title}" to skip AI fallback`,
      );
    }

    // Genuine bank/payment notice with an amount still passes shouldTryAiFallback
    assert.equal(
      domain.shouldTryAiFallback({
        source: 'notification',
        packageName: 'cmb.pb',
        title: '招商银行',
        text: '您有一笔境外商户预授权 88.50 元',
      }),
      true,
    );
  });

  test('parses YuEBao bill detail with real timestamp & platform category and rolls back misclassified expense hours later', () => {
    const deductTime = new Date(2026, 11, 19, 9, 38, 15).getTime();
    const viewTime = new Date(2026, 11, 19, 11, 42, 37).getTime();

    const mybankNotice = domain.parsePaymentEvent({
      id: 'yb1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '网商银行交易提醒',
      text: '支付宝支付30.00元',
      postTimeMs: deductTime,
    });
    assert.ok(mybankNotice);
    const b1 = pipeline.applyAutoCaptureBatch(makeDataset(), [mybankNotice], [], {
      nowIso: new Date(deductTime + 1_000).toISOString(),
    });
    assert.equal(b1.nextDataset.transactions.length, 1);
    assert.equal(b1.nextDataset.transactions[0].needsReview, true);

    // Exact raw flat accessibility dump from screenshot (with icon_L, opaque token, 账单管理, 订单号)
    const rawBillDetail = domain.parsePaymentEvent({
      id: 'yb2',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝账单详情页',
      text: '余额宝, 30元, 交易成功, 创建时间, 2026-12-19 09:37:41, 付款方式, 网商银行储蓄卡(4695), 交易详情, 1713426337152_icon_L, 定时转入, A*BmLaTJYAY-cAAAAAAAAAAAAAAARQnAQ, 余额宝—银行卡定投, 订单号, 20261219019130100000730084912985, 账单管理, 我的消费图鉴, 账单分类, 投资理财, 标签, 请选择',
      postTimeMs: viewTime,
    });
    assert.ok(rawBillDetail);
    assert.equal(rawBillDetail.kind, 'investment');
    assert.equal(rawBillDetail.platformCategory, '投资理财');
    assert.equal(rawBillDetail.hasExplicitOccurredTime, true);
    assert.equal(rawBillDetail.date, '2026-12-19');
    assert.equal(rawBillDetail.time, '09:37:41');
    assert.ok(!/账单管理|icon_L|订单号/.test(rawBillDetail.merchant));

    // Hours later, viewing the bill detail automatically reverts the 09:38 misclassified expense.
    const b2 = pipeline.applyAutoCaptureBatch(b1.nextDataset, [rawBillDetail], [], {
      nowIso: new Date(viewTime + 1_000).toISOString(),
    });
    assert.equal(b2.revertedIds.length, 1);
    assert.equal(b2.nextDataset.transactions.length, 0);
  });

  test('captures truncated CMB Google One push as pending review and upgrades via bill detail or recurring match', () => {
    const pushTime = new Date(2026, 11, 19, 18, 8, 12).getTime();
    const viewTime = new Date(2026, 11, 19, 18, 35, 0).getTime();

    const truncated = domain.parsePaymentEvent({
      id: 'gp_trunc_1',
      source: 'notification',
      packageName: 'com.cmbchina.ccd.pluto.cmbActivity',
      title: '掌上生活',
      text: '您在GOOGLE *GOOGLE*ONE 04Mg.co/helppay#CA US有一笔...',
      postTimeMs: pushTime,
    });
    assert.ok(truncated);
    assert.equal(truncated.isAmountMissing, true);
    assert.equal(truncated.amountMinor, 0);
    assert.equal(truncated.merchant, 'GOOGLE *GOOGLE*ONE');
    assert.equal(truncated.fundingInstrument?.issuer, '招商银行');

    // Case A: Without recurring expense -> creates pending 0-amount review item (0 spending impact)
    const b1 = pipeline.applyAutoCaptureBatch(makeDataset(), [truncated], [], {
      nowIso: new Date(pushTime + 1_000).toISOString(),
    });
    assert.equal(b1.nextDataset.transactions.length, 1);
    const pendingTx = b1.nextDataset.transactions[0];
    assert.equal(pendingTx.status, 'pending');
    assert.equal(pendingTx.amountMinor, 0);
    assert.equal(pendingTx.needsReview, true);
    assert.equal(domain.getSpendingImpactMinor(pendingTx, 'CNY'), 0);

    // Tapping notification to view 掌上生活 bill detail upgrades pending record in-place!
    const bankDetail = domain.parsePaymentEvent({
      id: 'gp_detail_1',
      source: 'accessibility',
      packageName: 'com.cmbchina.ccd.pluto.cmbActivity',
      title: '掌上生活账单详情页',
      text: 'GOOGLE *GOOGLE*ONE\n交易金额：USD 1.99\n交易时间：2026-12-19 18:08:05\n交易卡号：招商银行信用卡(4321)',
      postTimeMs: viewTime,
    });
    assert.ok(bankDetail);
    assert.equal(bankDetail.isEnrichmentOnly, true);
    assert.equal(bankDetail.currency, 'USD');
    assert.equal(bankDetail.amountMinor, 199);

    const b2 = pipeline.applyAutoCaptureBatch(b1.nextDataset, [bankDetail], [], {
      nowIso: new Date(viewTime + 1_000).toISOString(),
      convertForeignMinor: mockConvert,
    });
    assert.equal(b2.nextDataset.transactions.length, 1);
    const upgraded = b2.nextDataset.transactions[0];
    assert.equal(upgraded.status, 'confirmed');
    assert.equal(upgraded.currency, 'USD');
    assert.equal(upgraded.amountMinor, 199);
    assert.equal(upgraded.convertedCurrency, 'CNY');
    assert.equal(upgraded.conversionSource, 'estimated');
    assert.equal(upgraded.needsReview, undefined);

    // Case B: With active Google One recurring expense -> backfills recurring amount for review
    const datasetWithRecurring = makeDataset({
      recurringExpenses: [
        {
          schemaVersion: 1,
          id: 'rec_g1',
          name: 'Google One',
          merchant: 'Google One',
          amountMinor: 199,
          currency: 'USD',
          categoryId: 'digital',
          cadence: 'monthly',
          interval: 1,
          startDate: '2026-01-01',
          active: true,
          paymentChannel: 'bank_app',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const bRec = pipeline.applyAutoCaptureBatch(datasetWithRecurring, [truncated], [], {
      nowIso: new Date(pushTime + 1_000).toISOString(),
      convertForeignMinor: mockConvert,
    });
    assert.equal(bRec.nextDataset.transactions.length, 1);
    const recTx = bRec.nextDataset.transactions[0];
    assert.equal(recTx.status, 'confirmed');
    assert.equal(recTx.amountMinor, 199);
    assert.equal(recTx.currency, 'USD');
    assert.equal(recTx.categoryId, 'digital');
    assert.equal(recTx.recurringExpenseId, 'rec_g1');
    assert.equal(recTx.needsReview, true);
  });

  test('flags placeholder lunch deduction for review and auto-categorizes + clears review upon structured bill detail enrichment', () => {
    const lunchTime = new Date(2026, 11, 19, 13, 34, 37).getTime();
    const eveningView = new Date(2026, 11, 19, 20, 15, 0).getTime();

    const alipay = domain.parsePaymentEvent({
      id: 'ln1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔54.33元的支出，点击领取4个支付宝积分。',
      postTimeMs: lunchTime,
    });
    const mybank = domain.parsePaymentEvent({
      id: 'ln2',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '网商银行交易提醒',
      text: '支付宝支付 54.33元',
      postTimeMs: lunchTime + 31_000,
    });
    assert.ok(alipay && mybank);
    assert.equal(
      domain.shouldRefineWithAi(
        {
          source: 'notification',
          packageName: 'com.eg.android.AlipayGphone',
          title: '交易提醒',
          text: '你有一笔54.33元的支出，点击领取4个支付宝积分。',
        },
        alipay,
      ),
      false,
    );

    const b1 = pipeline.applyAutoCaptureBatch(makeDataset(), [alipay, mybank], [], {
      nowIso: new Date(lunchTime + 32_000).toISOString(),
    });
    assert.equal(b1.nextDataset.transactions.length, 1);
    assert.equal(b1.nextDataset.transactions[0].merchant, '支付宝消费');
    assert.equal(b1.nextDataset.transactions[0].needsReview, true);

    // Hours later, viewing Alipay bill detail with real timestamp & platform category enriches it cleanly
    const detail = domain.parsePaymentEvent({
      id: 'ln3',
      source: 'accessibility',
      packageName: 'com.eg.android.AlipayGphone',
      title: '支付宝账单详情页',
      text: '广州某茶餐厅，-54.33，交易成功\n创建时间：2026-12-19 13:34:35\n商户全称：广州某茶餐厅\n商品说明：午餐套餐\n账单分类：餐饮美食\n付款方式：网商银行储蓄卡(4695)',
      postTimeMs: eveningView,
    });
    assert.ok(detail);
    assert.equal(detail.suggestedCategoryId, 'food');
    assert.equal(detail.hasExplicitOccurredTime, true);

    const b2 = pipeline.applyAutoCaptureBatch(b1.nextDataset, [detail], [], {
      nowIso: new Date(eveningView + 1_000).toISOString(),
    });
    assert.equal(b2.nextDataset.transactions.length, 1);
    const enriched = b2.nextDataset.transactions[0];
    assert.equal(enriched.merchant, '广州某茶餐厅');
    assert.equal(enriched.description, '午餐套餐');
    assert.equal(enriched.categoryId, 'food');
    assert.equal(enriched.needsReview, undefined);
  });

  test('filters expanded fund company, ETF, and WeChat Licaitong notices as investment', () => {
    const etf = domain.parsePaymentEvent({
      id: 'inv1',
      source: 'notification',
      packageName: 'com.eg.android.AlipayGphone',
      title: '交易提醒',
      text: '你有一笔100.00元的支出，商户：易方达沪深300ETF联接C',
      postTimeMs: BASE_TIME,
    });
    const licaitong = domain.parsePaymentEvent({
      id: 'inv2',
      source: 'notification',
      packageName: 'com.tencent.mm',
      title: '微信支付',
      text: '微信支付凭证：已支付 ¥500.00，收款方：腾讯理财通',
      postTimeMs: BASE_TIME + 2_000,
    });
    assert.equal(etf?.kind, 'investment');
    assert.equal(licaitong?.kind, 'investment');

    const res = pipeline.applyAutoCaptureBatch(makeDataset(), [etf, licaitong], []);
    assert.equal(res.nextDataset.transactions.length, 0);
  });
});

describe('official bill CSV import and reconciliation', () => {
  test('reconciles Alipay CSV: enriches placeholder, backfills missed, removes fund mis-captures, and is idempotent', () => {
    const existingPlaceholder = {
      schemaVersion: 1,
      id: 'tx_auto_lunch',
      kind: 'expense',
      status: 'confirmed',
      amountMinor: 3250,
      currency: 'CNY',
      date: '2026-12-20',
      time: '12:05:10',
      merchant: '支付宝消费',
      categoryId: 'other',
      paymentChannel: 'alipay',
      tags: [],
      source: 'notification',
      autoCaptured: true,
      needsReview: true,
      createdAt: '2026-12-20T04:05:10.000Z',
      updatedAt: '2026-12-20T04:05:10.000Z',
      confirmedAt: '2026-12-20T04:05:10.000Z',
    };
    const misclassifiedFund = {
      schemaVersion: 1,
      id: 'tx_auto_fund',
      kind: 'expense',
      status: 'confirmed',
      amountMinor: 10000,
      currency: 'CNY',
      date: '2026-12-20',
      time: '14:30:05',
      merchant: '支付宝消费',
      categoryId: 'other',
      paymentChannel: 'alipay',
      tags: [],
      source: 'notification',
      autoCaptured: true,
      needsReview: true,
      createdAt: '2026-12-20T06:30:05.000Z',
      updatedAt: '2026-12-20T06:30:05.000Z',
      confirmedAt: '2026-12-20T06:30:05.000Z',
    };

    const alipayCsv = [
      '支付宝交易记录明细查询',
      '------------------------------------------------------------------------------------',
      '交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注',
      '2026-12-20 12:05:00,餐饮美食,瑞幸咖啡,/,生椰拿铁,支出,32.50,招商银行信用卡(1234),交易成功,20261220001\t,M001\t,',
      '2026-12-20 14:30:00,投资理财,蚂蚁基金销售有限公司,/,华安纳斯达克100ETF联接A,不计收支,100.00,网商银行储蓄卡(4695),交易成功,20261220002\t,M002\t,',
      '2026-12-20 18:10:00,交通出行,广州地铁,/,地铁乘车费,支出,4.00,花呗,交易成功,20261220003\t,M003\t,',
      '2026-12-20 19:00:00,餐饮美食,某外卖店,/,取消订单,支出,25.00,花呗,交易关闭,20261220004\t,M004\t,',
    ].join('\n');

    const parsed = domain.parseOfficialBillCsv(alipayCsv);
    assert.equal(parsed.platform, 'alipay');
    assert.equal(parsed.rows.length, 4);

    const ds = makeDataset({ transactions: [existingPlaceholder, misclassifiedFund] });
    const res1 = domain.reconcileOfficialBill(ds, parsed, {
      nowIso: '2026-12-21T00:00:00.000Z',
    });

    assert.equal(res1.changed, true);
    assert.equal(res1.enriched.length, 1);
    assert.equal(res1.added.length, 1);
    assert.equal(res1.removedNonSpending.length, 1);
    assert.equal(res1.removedNonSpending[0].id, 'tx_auto_fund');
    assert.equal(res1.nextDataset.transactions.length, 2);

    const lunch = res1.nextDataset.transactions.find((t) => t.id === 'tx_auto_lunch');
    assert.equal(lunch?.merchant, '瑞幸咖啡');
    assert.equal(lunch?.description, '生椰拿铁');
    assert.equal(lunch?.categoryId, 'food');
    assert.equal(lunch?.fundingInstrument?.last4, '1234');
    assert.equal(lunch?.needsReview, undefined);

    const metro = res1.nextDataset.transactions.find((t) => t.merchant === '广州地铁');
    assert.equal(metro?.amountMinor, 400);
    assert.equal(metro?.categoryId, 'transport');
    assert.equal(metro?.source, 'import');

    // Re-importing the exact same CSV is 100% idempotent
    const res2 = domain.reconcileOfficialBill(res1.nextDataset, parsed, {
      nowIso: '2026-12-21T00:01:00.000Z',
    });
    assert.equal(res2.changed, false);
    assert.equal(res2.added.length, 0);
    assert.equal(res2.enriched.length, 0);
    assert.equal(res2.removedNonSpending.length, 0);
    assert.equal(res2.skippedAlreadyImported, 2);
  });

  test('parses and imports WeChat Pay CSV with ¥ amounts, refunds, and neutral transfers', () => {
    const wechatCsv = [
      '微信支付账单明细',
      '----------------------微信支付账单明细列表--------------------',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-21 09:15:00,商户消费,麦当劳,早餐套餐,支出,¥18.50,招商银行信用卡(8888),支付成功,4200001,S001,/',
      '2026-12-21 10:00:00,商户消费退款,麦当劳,早餐退款,收入,¥5.00,招商银行信用卡(8888),已全额退款,4200002,S002,/',
      '2026-12-21 11:00:00,零钱通转入,零钱通,/,/,¥200.00,零钱,支付成功,4200003,S003,/',
    ].join('\n');

    const parsed = domain.parseOfficialBillCsv(wechatCsv);
    assert.equal(parsed.platform, 'wechat_pay');
    assert.equal(parsed.rows.length, 3);

    const res = domain.reconcileOfficialBill(makeDataset(), parsed, {
      nowIso: '2026-12-21T12:00:00.000Z',
    });
    assert.equal(res.added.length, 2);
    assert.equal(res.ignoredNonSpendingRows, 1);
    const expense = res.added.find((t) => t.kind === 'expense');
    const refund = res.added.find((t) => t.kind === 'refund');
    assert.equal(expense?.amountMinor, 1850);
    assert.equal(expense?.fundingInstrument?.last4, '8888');
    assert.equal(refund?.amountMinor, 500);
  });
});
