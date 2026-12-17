# Nya 记账 v2 自动化改造设计文档

> 目标：在**只管月支出、不管账户余额、完全本地优先与隐私可控**的前提下，把 Nya 记账从「手动截图 + 逐笔人工确认」升级为「**无感自动捕获 + 默认直接入账 + 实时看月支出节奏**」。

---

## 1. 决策结论：在当前应用上修改 vs 重新做一个

**结论：直接在当前 Nya 记账仓库上迭代改造，不需要另起新项目。**

### 为什么不重写？

当前项目（`NyaAccounting`）的底层产品边界与核心模块已经和目标形态高度一致：

| 模块 | 当前代码位置 | 现状评估 | 改造方式 |
|---|---|---|---|
| 领域数据模型 | `src/domain/types.ts` | 已拆分 `paymentChannel`（支付渠道）与 `fundingInstrument`（实际扣款工具），已具备外币原币/折算本币/汇率字段，已区分 `expense / refund / transfer / repayment / investment` | **直接复用**，仅做向后兼容的可选字段扩展 |
| 去重、订阅与统计 | `src/domain/transactions.ts`、`recurring.ts`、`analytics.ts` | 已有 `findDuplicateCandidates`、`findRecurringExpenseMatch`（固定支出自动关联），且 `MonthlyBudgetSummary` 已算好 `elapsedDays`、`dailyAvailableMinor`、`projectedMonthEndMinor` | **增量增强**，补齐跨渠道合并，直接复用现成预算节奏字段 |
| 持久化与备份 | `src/services/storage.ts`、`src/domain/settings.ts`、`dataPortability.ts` | 本地 JSON 账本读写、备份导出导入均已稳定且有回归测试 | **同步扩展白名单序列化**，保持 `schemaVersion: 1` 兼容 |
| Android 原生与发布 | `android/`、`.github/workflows/ci.yml` | 已打通 Kotlin 原生桥接、无障碍服务、`nyaaccounting://` Scheme、签名 APK 自动构建与应用内更新 | **直接复用**，新增通知监听模块，并复用现有无障碍服务做前台支付页文本互补 |
| 截图/文字录入与 AI | `src/screens/CaptureScreen.tsx`、`src/services/ai.ts` | 目前是主入口，但要求人工截图 + 逐笔确认，使用负担过重 | **降级为兜底补录入口**，保留手动/截图录入能力但不作为日常主流程 |

重写一个新 App 只会重复搭建 Expo 工程、原生桥接、统计图表、预算系统、签名发布和备份体系，没有任何架构收益；在现有仓库里改造，可以把 100% 精力集中在「自动捕获、跨源去重、外币估算、自动入账」这四个真正决定体验的核心点上。

---

## 2. 产品原则调整（消除记账负担）

1. **继续坚持不管余额、不对账**：永远只关心「本月花了多少、花得快不快、钱去哪了」。
2. **采集无感化**：平时照常消费，不截图、不打开 App，靠系统通知 + 前台支付结果页文本节点自动采集。
3. **打破“每笔必须人工确认”**：
   - 旧流程：全部进草稿 → 逐笔核对 → 点击保存（容易攒成心理负担）。
   - 新流程：**高置信度直接自动入账**，通知栏给一条轻量反馈（带「撤销 / 改分类」按钮）；只有解析缺失或存在歧义的极少数记录才进入「待复核」。
4. **隐私完全透明可控**：全部代码在自己手里，白名单硬过滤，非白名单通知毫秒级丢弃不落盘。

---

## 3. 总体架构（兼顾当前 Android 与未来 iOS）

核心原则：**平台采集层尽量薄，解析/去重/入账引擎 100% 放在纯 TypeScript 领域层（`src/domain`），且坚持 `AppStore` 单一写入者原则**。

```mermaid
flowchart TD
  subgraph Sources["平台采集层 (薄，平台相关)"]
    A1["Android 通知监听 (NotificationListenerService 白名单过滤)"]
    A2["Android 现有无障碍互补 (仅读微信/支付宝支付成功页文本节点，不截屏)"]
    A3["未来 iOS 快捷指令自动化 (nyaaccounting://capture-text)"]
    A4["现有截图与手动补录 (兜底)"]
  end

  subgraph NativeStore["原生持久化层 (Kotlin)"]
    Q1["NotificationCaptureStore (peek + ack 队列，上限 500 条)"]
    Q2["pendingUndoIds (离线点击撤销持久化队列)"]
  end

  subgraph Engine["跨平台自动化引擎 (纯 TS，由 AppStore 串行调度)"]
    E0["0. 先执行 pendingUndoIds 离线撤销"]
    E1["1. 本地规则解析器 (6 大渠道 + 银行短信)"]
    E2["2. 纯文本 AI 兜底 (可选，脱敏后发送)"]
    E3["3. 交易类型过滤 (忽略内部转账 / 信用卡还款 / 申购)"]
    E4["4. 跨渠道合并 (含外币折算近似合并与 0-5 天退款合并)"]
    E5["5. 外币参考汇率自动估算 (标记 estimated)"]
    E6["6. 固定支出自动关联 (findRecurringExpenseMatch) + 商户分类记忆"]
  end

  subgraph Output["单一写入与极简反馈 (AppStore.enqueueMutation)"]
    O1["高置信度：直接落盘账本 -> ack 队列 -> 弹可撤销通知"]
    O2["低置信度或异常：进入待复核收件箱 -> ack 队列"]
    O3["首页：直接展示现有预算进度与月底预计支出节奏"]
  end

  A1 --> Q1
  A2 --> Q1
  Q2 --> E0
  Q1 --> E0
  A3 --> E1
  E0 --> E1
  E1 -->|规则未命中| E2
  E1 -->|命中| E3
  E2 --> E3
  E3 --> E4 --> E5 --> E6
  E6 --> O1 --> O3
  E6 --> O2
  A4 --> O3
```

### 两个关键采集设计

1. **优先只用「通知监听」抓短信，不申请高敏 `READ_SMS` 权限**：
   - 招行、工行、网商银行发消费短信时，系统「信息/短信 App」会在通知栏弹出短信通知。把系统短信 App 加入通知监听白名单即可捕获动账短信，权限最小化。
2. **复用现有无障碍服务补齐「微信/支付宝前台扫码不弹通知」盲区**：
   - 当用户正打开微信或支付宝**在前台主动扫码付款**时，App 经常不往系统状态栏发通知：若用银行卡付款，银行通知虽能兜底但缺商户名；若用**微信零钱/零钱通/支付宝余额/花呗**，连银行通知都没有，纯通知监听会漏单。
   - 现成的 `ScreenCaptureAccessibilityService` 无需新增任何权限，只需在检测到微信/支付宝「支付成功 / 付款成功」结果页时**直接提取页面金额与商户文本节点**（不截屏、不发图片给 AI），投入同一个 `NotificationCaptureStore` 队列即可零成本补齐盲区。

---

## 4. 核心引擎详细设计

### 4.1 目标渠道与捕获策略

针对高频使用的 6 个渠道，明确划分「消费前端」和「资金后端」：

| 角色 | 渠道 | 监听来源（Android） | 关键处理策略 |
|---|---|---|---|
| **消费前端** | 微信 | 微信支付通知 + 无障碍支付成功页文本 | 识别 `微信支付` 付款/退款通知与前台结果页，提取金额、收款方 |
| **消费前端** | 支付宝 | 支付宝通知 + 无障碍支付成功页文本 | 提取支出金额、商户名；自动过滤余额宝转入、还花呗/信用卡、内部互转 |
| **消费前端** | Google Play | Google Play 通知 + 绑定卡扣款通知 | 识别外币订阅/内购，配合参考汇率即时估算本币金额，并自动匹配固定支出 |
| **资金后端** | 招商银行 / 掌上生活 | 招行 App 通知 + 短信通知 | 提取金额、币种、卡尾号、摘要；识别 `支付宝/财付通/微信支付/网联/GOOGLE` 用于跨源合并 |
| **资金后端** | 工商银行 / 工银e生活 | 工行 App 通知 + 短信通知 | 同上；信用卡还款通知自动标为 `repayment` 不计支出 |
| **资金后端** | 网商银行 | 网商银行通知 + 短信通知 | 重点过滤「网商银行 ↔ 支付宝/余利宝」互转（标为 `transfer` 不计支出）；仅真实对外付款计支出 |

### 4.2 原生去噪与跨渠道自动合并（`src/domain/autoMerge.ts`）

1. **原生层通知去噪与精确幂等（不误杀同分钟连续消费）**：
   - 原生 `NotificationListenerService` 直接丢弃分组摘要通知（`FLAG_GROUP_SUMMARY`）和常驻通知（`FLAG_ONGOING_EVENT`）。
   - **禁止使用“分钟级截断时间戳”做哈希**（否则同一分钟连刷两次地铁码或买两瓶同价水会被吞掉第二笔）。
   - 改用系统通知自带的 `(sbn.key, sbn.postTime, textHash)` 毫秒级短期环形缓存（最近 200 条）：仅拦截系统对**同一条通知**（相同 `key` 与 `postTime`，或 1.5 秒内原地文本刷新）的重复回调；两笔独立交易因 `postTime` 不同会正常放行。
   - 前台无障碍文本节点在进入队列前，与最近 15 秒内同渠道同金额的前台页面事件做防抖（避免页面重绘触发多次）。

2. **前端 + 后端跨渠道消费合并**：
   - **同币种合并（时间窗 `±5 分钟`）**：
     - 先收到支付宝/微信（或无障碍支付成功页）`¥50.00 星巴克`，随后收到招行/工行/网商 `尾号1234 支付宝/财付通快捷支付 人民币50.00元`（命中代扣关键词：`支付宝 / 财付通 / 微信支付 / 网联 / 快捷支付 / GOOGLE / Google Play`）。
     - **不新建账目**，将银行 `fundingInstrument`（如 `credit_card / 招商银行 / 1234`）补全到前端记录上，并将事件指纹记入 `mergedSourceFingerprints`。
     - **乱序到达**：若先收到银行通知入账（占位商户 `支付宝消费`），后收到支付宝通知（商户 `星巴克`），原地升级原记录的商户名、描述和支付渠道。
   - **跨币种折算近似合并（时间窗 `±10 分钟`，专治 Google Play + 自动购汇信用卡）**：
     - 当一侧为外币前端消费（如 Google Play `USD 9.99`，参考汇率估算 `¥72.10`），另一侧为银行 `GOOGLE*` / 境外代扣本币通知（如 `人民币 72.45 元`），若时间差 ≤ 10 分钟且**折算金额误差 ≤ 5%**：
     - 自动合并为同一笔：保留原币 `USD 9.99` 与 Google Play 商户描述，同时**直接用银行实付本币金额 `¥72.45` 更新 `convertedAmountMinor`，并将 `conversionSource` 从 `'estimated'` 升级为 `'actual'`**。

3. **退款跨天归并（时间窗 `0～5 天`）**：
   - 退款（`kind: 'refund'`）在微信/支付宝端通常秒推通知，而招行/工行卡退货入账往往延迟 1～5 天。
   - 对 `refund` 类型单独采用 `0～5 天` 合并窗口：当银行退货入账通知命中第三方渠道关键词且金额一致（或外币折算误差 ≤ 5%）时，合并到已有退款记录，避免同一笔退款冲抵两次月支出。

4. **非支出自动过滤（不计入月支出）**：
   - 通过规则将以下事件自动标为 `transfer` / `repayment` / `investment`：
     - 信用卡还款、自动还款、还花呗/白条；
     - 网商银行与支付宝/余利宝之间的转入、转出、提现；
     - 余额宝、零钱通、理财申购与赎回；本人同名账户互转。

### 4.3 信用卡延迟入账与外币实时估算

1. **消费日优先（解决延迟入账）**：
   - 始终以**刷卡/授权通知发生日**作为交易 `date` 立刻计入当月支出，保证月内预算反馈实时。
   - 2～5 天后若收到同卡尾号、同原币金额（或折算误差 ≤ 3%）的“正式入账/账单入账”通知，仅做金额与 `conversionSource: 'actual'` 校准，不重复新建。
2. **外币参考汇率自动估算**：
   - 新增 `src/services/exchangeRates.ts`：每日最多拉取一次免费公开参考汇率缓存在本机；离线自动降级使用上次缓存汇率（内置常见币种静态兜底汇率防首次离线）。
   - 外币消费入账时自动写入 `convertedCurrency`、`convertedAmountMinor`、`exchangeRate` 与 `conversionSource: 'estimated'`，**立即计入本月支出进度**（UI 轻标 `估`），用户可按需手改为实付金额（`'manual'`）。

### 4.4 固定支出关联、分类记忆与默认自动入账

1. **接入现有固定支出/订阅自动关联（防双倍扣预算）**：
   - 入账前调用并扩展现有 `src/domain/recurring.ts` 的 `findRecurringExpenseMatch`（增加外币订阅按原币金额或估算本币近似匹配）。
   - 唯一命中时自动绑定 `recurringExpenseId`，消除该笔固定支出的月度预留额度，防止 Google Play 等订阅在开启“预留固定支出”时被重复扣减预算。
2. **商户分类记忆（`src/domain/merchantMemory.ts`）**：
   - 用户手动修改某商户分类时，在数据集记录 `normalizedMerchant -> { categoryId, subcategoryId, updatedAt }`，下次同一商户直接命中分类。
3. **自动入账 vs 待复核分流**：
   - **直接自动入账（90%+ 场景）**：金额明确、无歧义重复 → 直接写入 `confirmed` 账本，弹安静通知：`已记 餐饮 ¥32.00 · 星巴克（招行 1234）`，附 `[撤销]` 与 `[改分类]` 按钮。
   - **进入待复核（<10% 异常）**：缺金额、疑似重复难消歧、或超过用户设定的大额复核阈值 → 放入轻量待复核列表。
4. **直接复用现有统计字段展示「本月支出节奏」**：
   - `src/domain/analytics.ts` 的 `MonthlyBudgetSummary` 已经计算了 `elapsedDays`、`daysRemaining`、`dailyAvailableMinor`（剩余日均可花）和 `projectedMonthEndMinor`（按当前速度预计月底总支出），首页 `RecordsScreen.tsx` 直接展示这些指标即可，无需重复造统计逻辑。

---

## 5. 数据一致性、后台保活与撤销可靠性（核心工程约束）

### 5.1 单一写入者 + `peek` / `ack(ids)` 队列（杜绝双写覆写丢账）

现有 `AppStore.tsx` 在挂载时读取一次 `AsyncStorage`，运行期以内存 `datasetRef.current` 为准串行落盘。因此：

1. **严禁独立 Headless JS 绕过 `AppStore` 直接读写 `AsyncStorage`**（否则 App 挂在后台内存时会出现新账被旧内存全量覆盖的严重丢账 bug）。
2. **唯一账本写入通道为 `AppStore.enqueueMutation`**：
   - **当 RN JS 实例存活时（前台或后台驻留）**：Kotlin 写入原生队列后通过 `DeviceEventEmitter` 发射事件，`AppStore` 立即拉取队列、串行入账并触发通知反馈。
   - **当 RN JS 实例已被系统回收时**：Kotlin 仅将事件原子追加到 `NotificationCaptureStore`（可选发送一条轻量静默状态通知“已捕获 N 笔消费，打开自动入账”）；在用户下次打开 App 或 `AppState` 变为 `'active'` 时，`AppStore` 立即批量消费入账。
3. **`peek` + `ack(eventIds)` 两阶段确认**：
   - 不同于旧 `ScreenCaptureStore` 的“读即清空”，`NotificationCaptureStore` 读取时**不删除数据**；
   - 必须等 `AppStore` 完成 `saveDataset` 落盘成功后，才调用原生 `ackEvents(eventIds)` 移除已入账事件，中途崩溃或系统强杀 **0 丢单**。
   - 原生待处理队列上限设为 **500 条**（纯文本 JSON 约 100KB 量级，两三周不开 App 也不会溢出）。

### 5.2 通知栏「一键撤销」离线可靠机制

- 用户点击通知栏 `[撤销]` 时，RN JS 进程可能已休眠：
  1. 原生 `NotificationCaptureActionReceiver` 收到 `ACTION_UNDO(transactionId)` 后，**立刻收起该条通知**；
  2. 将 `transactionId` 原子写入原生持久化列表 `pendingUndoIds`；
  3. 若 JS 存活，立即发事件由 `AppStore` 执行删除并 `ackUndo(transactionId)`；若 JS 已休眠，`AppStore` 下次启动/回前台时的第 0 步先批量执行 `pendingUndoIds` 删除并 `ackUndo`，保证任何时候点 `[撤销]` 都 100% 生效。

### 5.3 Android 13～15 侧载 APK「受限设置」与三态诊断

- Nya 记账通过 GitHub Releases APK 安装与自更新，在 Android 13+ 上系统会默认置灰侧载应用的「通知使用权」和「无障碍服务」（受限设置）。
- 设置页 `AutoCaptureSettingsScreen` 必须提供：
  1. 与现有无障碍一致的**三态状态检测**（`running` 运行中 / `enabled_not_running` 已开启但被系统杀掉未重连 / `disabled` 未开启）；
  2. 清晰的 Android 13+ 解锁引导（打开系统应用详情页 → 右上角菜单 →「允许受限设置」→ 再开启通知使用权 & 电池无限制）。

---

## 6. 数据模型与工程改动范围

### 6.1 数据模型与备份兼容（保持 `schemaVersion: 1`）

由于 `src/domain/settings.ts`（`normalizeAppSettings`）和 `src/services/storage.ts`（`parseDatasetJson`）均采用显式字段白名单构造对象，以下新增字段**必须同步接入 `settings.ts`、`storage.ts` 与 `dataPortability.ts`**，确保重启和导入导出 JSON 备份时不丢失配置与学习记忆：

- `TRANSACTION_SOURCES` 新增 `'notification'`、`'accessibility'`、`'shortcut'`。
- `Transaction` 新增可选字段：
  - `conversionSource?: 'estimated' | 'actual' | 'manual'`
  - `autoCaptured?: boolean`
  - `mergedSourceFingerprints?: string[]`
  - `needsReview?: boolean`
- `AppSettings` 新增可选块 `autoCapture: AutoCaptureSettings`（缺失时自动填充默认值）：
  - `enabled: boolean`
  - `accessibilityAssistEnabled: boolean`（启用支付成功页文本互补）
  - `autoPostMode: 'auto_post' | 'review_all'`（默认 `'auto_post'`）
  - `allowedPackages: string[]`（默认预置微信、支付宝、招行、掌上生活、工行、工银e生活、网商银行、Google Play 及常见系统短信包名）
  - `aiFallbackEnabled: boolean`（默认 `false`）
  - `autoEstimateForeignCurrency: boolean`（默认 `true`）
  - `largeExpenseReviewThresholdMinor?: number`
- `DomainDataset` 新增可选字段：
  - `merchantMemory?: MerchantCategoryRule[]`（随账本 JSON 一起备份导出/导入，换机或迁移 iOS 不丢分类习惯；旧备份无此字段时默认为空数组 `[]`）。

### 6.2 代码文件规划

**Android 原生层（`android/app/src/main/java/app/nya/accounting/`）**
- `PaymentNotificationListenerService.kt`：白名单硬过滤、跳过 `FLAG_GROUP_SUMMARY` / `FLAG_ONGOING_EVENT`、毫秒级 `(key, postTime, textHash)` 防重推、写入 `NotificationCaptureStore` 并通知存活的 RN 实例。
- `ScreenCaptureAccessibilityService.kt`（增量扩展）：在开启 `accessibilityAssistEnabled` 时，轻量识别微信/支付宝支付成功页的金额与商户文本节点并写入 `NotificationCaptureStore`（不触发截屏）。
- `NotificationCaptureStore.kt`：`peek` + `ack` 事件队列（上限 500）、`pendingUndoIds` 离线撤销队列、最近 50 条白名单调试日志。
- `NotificationCaptureActionReceiver.kt`：处理通知栏 `[撤销]` 与 `[改分类]` 广播。
- `NotificationCaptureModule.kt` & `NotificationCapturePackage.kt`：RN 桥接（三态权限诊断、跳转设置、同步白名单、队列 `peek/ack`、撤销 `peek/ack`、发送入账通知、读写清空调试日志）。
- `AndroidManifest.xml`：注册 `PaymentNotificationListenerService` 与 `NotificationCaptureActionReceiver`。

**跨平台领域层（`src/domain/`，配套完整单元测试）**
- `notificationParser.ts`：6 大渠道通知、银行动账短信、微信/支付宝支付成功页文本的纯函数规则解析器。
- `autoMerge.ts`：同币种 `±5 分钟` 跨源合并、外币 `±10 分钟` `≤5%` 折算近似合并、退款 `0～5 天` 归并、延迟入账校准、内部转账/还款识别。
- `merchantMemory.ts`：商户名归一化与分类记忆匹配/学习。
- `recurring.ts`（增量扩展）：支持外币订阅的原币或估算本币匹配。

**服务与界面层（`src/services/`、`src/screens/`）**
- `src/services/nativeNotificationCapture.ts`：原生桥接封装与事件订阅。
- `src/services/exchangeRates.ts`：每日参考汇率获取、本机缓存与离线兜底。
- `src/services/autoCapturePipeline.ts`：由 `AppStore` 调度的统一流水线（离线撤销 → 解析 → 过滤 → 跨源合并 → 汇率估算 → 订阅关联 → 分类记忆 → 入账/待复核 → `ack` → 反馈通知）。
- `src/screens/AutoCaptureSettingsScreen.tsx`：三态权限状态与受限设置引导、渠道开关、自动入账开关、**本机通知调试台**（查看最近 50 条白名单原文、一键测试解析结果、清空日志）。
- `src/screens/RecordsScreen.tsx`：顶部直接消费 `MonthlyBudgetSummary` 展示支出节奏（已过天数 vs 已用预算 / 预计月底支出）及异常「待复核」入口。

---

## 7. 隐私与安全边界

1. **硬白名单过滤**：原生层第一行即校验 `packageName` 白名单；非白名单通知直接 `return`，**绝不进内存队列、不落盘**。
2. **微信与短信精细二次过滤**：
   - 微信通知仅放行包含支付特征（`微信支付`、`收付款`、白名单银行服务号动账）的通知，普通私聊/群聊直接丢弃；
   - 系统短信通知仅放行包含银行/金额动账特征（如 `银行`、`尾号`、`消费`、`支出`、`扣款`、`人民币`）的通知，普通验证码和私人短信直接丢弃。
3. **脱敏后才允许走 AI（且默认关闭）**：仅当用户显式开启“未知文案 AI 兜底”时，才对单条未命中文本抹去长数字卡号/姓名后发往用户自己的 API 端点。
4. **调试日志严格本机隔离**：上限 50 条滚动覆盖、支持一键清空，且**不包含在导出的账本备份 JSON 中**。

---

## 8. 分阶段实施路线

### Phase 1：MVP 闭环（最快彻底告别截图）
- 落地 `PaymentNotificationListenerService` + 现有无障碍支付成功页文本互补 + `peek/ack` 队列 + 离线撤销 `pendingUndoIds` + 调试日志台。
- 落地 6 大渠道与银行短信初版解析器 + 内部转账/还款过滤 + 接入现有 `findRecurringExpenseMatch`（附完整单测）。
- 接入 `AppStore` 单一写入自动入账流与通知栏一键「撤销 / 改分类」。
- **验收标准**：实机跑 3～5 天，日常消费（含零钱/花呗前台扫码与银行卡后台扣款）自动入账不丢单，通过本机调试日志快速补齐真实文案边缘格式。

### Phase 2：跨源合并精修 + 外币实时估算 + 支出节奏展示
- 落地 `autoMerge.ts`（同币种合并、Google Play 外币折算近似合并、退款 0～5 天归并、延迟入账校准）。
- 接入 `exchangeRates.ts` 每日参考汇率缓存与外币自动估算（`conversionSource: 'estimated'`）。
- 落地 `merchantMemory`（含备份导入导出兼容）及首页「本月支出节奏」提示卡片。

### Phase 3：AI 脱敏兜底 & 未来 iOS 快捷指令入口
- 落地未知文案纯文本脱敏 AI 兜底解析。
- 打通 `nyaaccounting://capture-text?source=...&text=...` 深链入口，未来切到 iOS 时直接用快捷指令自动化（银行短信 / Apple Pay）无缝调用同一套 TS 引擎。
