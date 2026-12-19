# Codex Session

[![SDK checks](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml) · [English](README.md) · [接口](docs/api.md) · [架构](docs/architecture.md) · [更新记录](CHANGELOG.md) · [MIT](LICENSE)

在 Node.js 或桌面浏览器 Worker 中本地分析 Codex 会话。按字节定位记录，核对新旧格式的 Token 用量，导入一次后反复筛选多份会话。Rust 负责核心计算。一个 ESM 包提供会话引擎、TypeScript 声明、Acorn，以及按需加载的 Zstandard、Shell 与图片分析 WASM，无需另装运行时依赖。

Rust 宿主可以在 SDK 源码工作区直接使用[原生流式读取器](docs/native.md)，支持普通 JSONL、Gzip 和 Zstd。

## 安装

```sh
npm install @winrisef/codex-session
```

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
| 单文件元数据与用量对账 | `createEngine()` → `summarize(input)` | JS 收到包含全部步骤的摘要 |
| 统计记录类型、字节占比及显式耗时 | `engine.inspect(input)` | 返回分类计数和耗时分布，省去模型步骤明细 |
| 按字节定位记录 | `engine.scan(input)` | 分批消费索引，按需读取正文 |
| 一次处理多个文件 | [`summarizeMany(inputs)`](docs/api.md#多文件处理) | 最多两个任务，按完成顺序返回 |
| 反复筛选、排行和查看明细 | [`createSessionDatabase()`](docs/api.md#常驻多会话查询) | 摘要与步骤保留在 WASM 内存中 |
| 按日期、项目和模型汇总用量、性能、工具区间和存储 | `createTimeline()` → `importFiles` 或 `import`、`query`、`storageRanking` | 规范化的统计样本常驻 WASM |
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

在 Chrome 159 Worker 中，v0.2.0 为 100 MiB 合成日志生成摘要用时 **15.20 ms**。解析速度是原 TypeScript 版本的 **4.69 倍**，是只提取元数据和 Token 用量的精简 JS 版本的 **3.42 倍**。

| 内存样本 | 原版 TS | 精简 JS | WASM SDK | 相对原版 TS 加速比 |
| --- | ---: | ---: | ---: | ---: |
| 10 MiB，81,920 条短记录 | 80.15 ms | 24.60 ms | 15.00 ms | 5.34× |
| 100 MiB，25,600 条记录 | 71.25 ms | 52.05 ms | 15.20 ms | 4.69× |
| 5,000 回合，含成对的用量事件 | 37.55 ms | 13.95 ms | 14.55 ms | 2.58× |

表中耗时取 Apple M6 上预热后 12 轮测试的中位数。三种实现读取同一份内存文件，Token 统计结果一致。

在 Node.js 24 磁盘测试中，SDK 流式读取日志，生成摘要时跳过 200 MiB 的内嵌 Base64 正文。**进程峰值内存（RSS）降低 85.8%**，从 836.17 MiB 降至 118.64 MiB。字段为 1 MiB 时，降幅为 1.8%。

单独测量记录索引时，100 MiB 档从流式 JS 的 46.45 ms 降至 SDK 的 13.05 ms。参见[各档样本与测试方法](docs/validation.md#摘要解析速度与峰值内存)和[复现步骤](docs/validation.md#复现)。

## 验收与范围

运行 `npm run verify` 验证 Rust、JS、超大流、离线安装包、Chrome 页面与 Worker。参见[贡献指南](CONTRIBUTING.md)和[第三方声明](THIRD_PARTY_NOTICES.txt)。

[接入指南](docs/migration.md)介绍 SDK 与宿主的分工、缓存策略和迁移验证。版本计划见[路线图](ROADMAP.md)。请仅用合成样本反馈问题。
