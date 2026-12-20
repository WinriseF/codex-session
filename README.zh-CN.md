# Codex Session

[![SDK checks](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml) · [English](README.md) · [接口](docs/api.md) · [架构](docs/architecture.md) · [更新记录](CHANGELOG.md) · [MIT](LICENSE)

在 Node.js 或桌面浏览器 Worker 中本地分析 Codex 会话。按字节定位记录，统计新旧格式的 Token 用量，导入一次后反复筛选多份会话。Rust 负责核心计算。一个 ESM 包提供会话引擎、TypeScript 声明、Acorn，以及按需加载的 Zstandard、Shell 与图片分析 WASM，无需另装运行时依赖。

Rust 宿主可以在 SDK 源码工作区直接使用[原生流式读取器](docs/native.md)，支持普通 JSONL、Gzip 和 Zstd。

本文对应 npm `next` 渠道的候选版 **0.3.0-rc.1**。本版新增独立的 `/analytics` 入口，改进了 Token 统计、工具调用分析和浏览器批量导入。升级前请查看[变更记录](CHANGELOG.md)和[迁移说明](docs/migration.md#从稳定版升级)。

## 安装

```sh
npm install --save-exact @winrisef/codex-session@0.3.0-rc.1
```

上面的命令固定本文示例所用的版本。安装当前候选版可使用 `@winrisef/codex-session@next`，稳定版使用 `@winrisef/codex-session@latest`。

[npm 包](https://www.npmjs.com/package/@winrisef/codex-session) 已包含预编译 WASM 和 TypeScript 类型声明，使用者无需安装 Rust。

调用方传入 UTF-8 JSONL，File 的 `.jsonl.gz` 和 `.jsonl.zst` 后缀会自动触发流式解压。字节流可传 `{ input: stream, compression: 'zstd' }`。默认摘要跳过图片正文，不执行日志内命令，也不上传输入。摘要可能包含私有路径。本项目由社区独立维护，与 OpenAI 无隶属关系。

多会话筛选使用包根入口。单会话深度分析使用 [`/audit`](docs/api.md#单会话审计)。Rust 负责工具和进程关联、消息配对、路径归并、补丁统计、计价及归档规则。TypeScript 对接文件流、Acorn 和 Tree-sitter，并按需还原详情对象。

## 三步体验

准备 rustup、支持 wasm32 的 Clang、Node.js 24 和 npm 11，在仓库根目录运行

```sh
npm ci
npm run build
npm run demo
```

用桌面 Chrome 打开终端输出的本地地址。点击 **Load sample**，两份合成会话合计 400 Token。输入 `model-a` 后点击 **Query**，应显示 150。点击 **Clear** 可清空，按 Ctrl+C 停止服务。安装包包含完整的[页面](examples/worker/index.html)和 [Worker](examples/worker/worker.js)。

## 如何选择接口

| 需求 | 入口 | 数据保留方式 |
| --- | --- | --- |
| 查看单文件元数据和 Token 用量 | `createEngine()` → `summarize(input)` | JS 收到包含全部步骤的摘要 |
| 统计记录类型、字节占比及显式耗时 | `engine.inspect(input)` | 返回分类计数和耗时分布，省去模型步骤明细 |
| 按字节定位记录 | `engine.scan(input)` | 分批消费索引，按需读取正文 |
| 一次处理多个文件 | [`summarizeMany(inputs)`](docs/api.md#多文件处理) | 最多两个任务，按完成顺序返回 |
| 反复筛选、排行和查看明细 | [`createSessionDatabase()`](docs/api.md#常驻多会话查询) | 摘要与步骤保留在 WASM 内存中 |
| 按日期、项目和模型汇总用量、性能、工具区间和存储 | `createTimeline()` → `importFiles` 或 `import`、`query`、`storageRanking` | 规范化的统计样本常驻 WASM |
| 从已有数据生成卡片、用量明细和命令列表 | [`/analytics`](docs/api.md#统计与宿主接入) 的 `sessionCard`、`usageBreakdown`、`commandRows` | 复用 JS 对象，独立加载无需 WASM |
| 搜索文件、工具和消息 | `/audit` 的 `searchFile` | 默认只返回命中统计和行号，按需建立临时索引 |
| 在详情快照中反复搜索 | 详情入口的 `createTraceIndex(snapshot)` | 常驻 WASM，按页返回行号，用完调用 dispose |
| 搜索消息和定位已确认的文件操作 | `inspectTrace(input, {query})` | 记录位置、显式读取与成功补丁证据 |
| 审计工具关系、命令、补丁和费用 | [独立详情入口](docs/api.md#单会话审计) `@winrisef/codex-session/audit` | JS 保留关联结果，`parseDetail` 还保留解压快照 |
| 验证精简后的 JSONL 副本 | 详情入口的 `verifyCompaction` | 解压文件和对照结果 |
| 读取指定消息 | `indexedRecords(blob)` | 按需解码原始 JSONL 字节区间 |
| 识别图片重复、打包和还原 | `scanImages`、`createArchive`、`restoreArchive` | 图片位置、哈希及 Blob 切片 |
| 比较截图、生成逐像素校验的 WebP 副本 | [`/images`](docs/api.md#可选图片分析) | 仅解码选定的单张图片，独立于原件归档 |
| 跟踪只追加的单个文件 | [`createSessionTail()`](docs/api.md#只追加的活跃会话) | 保留解析状态，宿主保证前缀不变 |

## Node.js 示例

可在构建后的仓库根目录运行此 ESM 示例，或将样本路径替换为自己的 JSONL 文件。

```js
import { createReadStream } from 'node:fs'
import { createSessionDatabase } from '@winrisef/codex-session'

const db = await createSessionDatabase()
try {
  await db.import([{
    sourceId: 'demo',
    input: () => createReadStream('tests/fixtures/usage.jsonl')
  }])
  console.log(db.query({ model: 'model-a' }).totalTokens) // 150
  console.log(db.sessionDetail('demo', { limit: 1 }).steps.length) // 1
} finally {
  db.dispose()
}
```

每个文件使用独立且稳定的 `sourceId`。同一标识导入成功后整份替换。每个库最多 10,000 个来源，摘要逻辑预算为 128 MiB。页面重载、Worker 终止或清空后需重新导入。详见[使用限制](docs/api.md#导入与生命周期)和[桌面部署](docs/api.md#桌面部署)。

## 数据流

```text
File / Blob / Node stream
            │
   TypeScript SDK  ──  64 KiB  ──▶  session-wasm  ──▶  session-core
            ▲                                               │
            └────  metrics / pages / byte ranges  ◀─────────┘
```

宿主负责文件授权、任务调度和展示。浏览器按需加载独立的 `zstd.wasm`。需要重复查询时，在长期运行的 Worker 中创建一个数据库，向页面只返回指标或指定页的结果。需要查看原文时由宿主保留原文件，按字节区间切片。

## 性能实测

在 Apple M6 上，Chrome Worker 用 **5.38 秒**导入了 89 个会话文件（共 4.18 GiB）并完成首次汇总，平均每秒处理 **796 MiB**。

| 任务 | 运行环境 | 耗时 | 峰值内存 |
| --- | --- | ---: | ---: |
| 导入 4.18 GiB 并首次汇总 | Chrome 159 Worker | 5.38 秒 | 354 MiB |
| 导入 4.18 GiB 并首次汇总 | Node.js 24 | 5.96 秒 | 210 MiB |
| 解析 2.79 GiB 单文件详情 | Chrome 159 Worker | 6.13 秒 | 425 MiB |
| 解析 2.79 GiB 单文件详情 | Node.js 24 | 4.71 秒 | 435 MiB |
| 在 2.79 GiB 文件中搜索路径 | Node.js 24 | 4.38 秒 | 280 MiB |

导入后，Node.js 连续执行 40 次查询共用 **8 毫秒**，平均每次 **0.2 毫秒**。查询覆盖全量汇总和按文件大小、项目、日期筛选，全程无需重读文件。

以上为 `0.3.0-rc.1` 本地实测，取 5 次运行的中位数。[测试方法](docs/validation.md#候选版性能实测)

## 验收与范围

[候选版验收](docs/validation.md#候选版验收记录)覆盖四个 JS 入口。标量和 SIMD 构建各通过 415 项 JS 测试，Rust 全特性 Debug 和 Release 各通过 108 项测试。

运行 `npm run verify` 验证 Rust、JS、超大流、离线安装包、Chrome 页面与 Worker。参见[贡献指南](CONTRIBUTING.md)和[第三方声明](THIRD_PARTY_NOTICES.txt)。

[接入指南](docs/migration.md)介绍 SDK 与宿主的分工、缓存策略和迁移验证。版本计划见[路线图](ROADMAP.md)。请仅用合成样本反馈问题。
