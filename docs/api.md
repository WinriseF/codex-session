# SDK 接口 · 0.3.1

[English guide](guide.en.md) · [架构](architecture.md) · [迁移](migration.md) · [验收](validation.md)

ESM 包 `@winrisef/codex-session` 包含类型声明和预编译 WASM。可在桌面浏览器模块 Worker 内直接导入根入口。原生 Rust 的内部结构不直接成为 npm 公共接口。

使用 `npm install --save-exact @winrisef/codex-session@0.3.1` 安装本文对应的版本。从 `0.2.0` 升级请先阅读[迁移说明](migration.md#从稳定版升级)和[变更记录](../CHANGELOG.md)。Rust 应用可直接使用[工作区原生库](native.md)。

| npm 入口 | 浏览器静态模块 | 适用场景 |
| --- | --- | --- |
| `@winrisef/codex-session` | `index.js` | 摘要、时间线、消息定位、存储与可还原归档 |
| `@winrisef/codex-session/analytics` | `audit/analytics.js` | [对已有结果做同步统计](#统计与宿主接入)，独立加载无需 WASM |
| `@winrisef/codex-session/audit` | `audit/index.js` | [单会话审计](#单会话审计)、文件搜索、轨迹下钻、计价与精简 |
| `@winrisef/codex-session/images` | `images.js` | [图片特征与像素复核](#可选图片分析) |

根入口的 `inspectTrace(input, options)` 返回消息位置与明确的文件证据。`/audit` 的 `inspectTrace(snapshot, event)` 读取选中事件的内容。两者不能互换。

## 调用模型

| 入口 | 用途 | 约定 |
| --- | --- | --- |
| `createEngine` | 初始化运行时 | 可传 WASM 字节、模块或宿主指定地址。默认使用包内资源，允许离线运行 |
| `createSessionDatabase` | 在同一个 WASM 实例内保存多个文件的摘要 | 串行导入，按条件查询，明细分页，支持删除与清空 |
| `createTimeline` | 单遍生成时间线、常驻查询和文件排行 | 可直接导入，也可从缓存恢复 |
| `inspectTrace`、`indexedRecords` | 定位消息、文件证据及原始记录 | 前者接收流，后者按需读取解压后的 Blob |
| `scanImages`、`createArchive`、`restoreArchive` | 统计并共享重复图片原文 | 使用 Blob 切片，恢复前校验 |
| `createSessionTail` | 对单个只追加来源持续更新摘要 | 保留解析状态，调用方提供连续的增量字节，使用完毕后 dispose |
| `summarizeMany` | 批量获取独立输入的摘要 | 顶层异步生成器，默认同时处理两个输入，按完成顺序返回原下标和结果 |
| `engine.summarize` | 分析一个输入 | 返回摘要、用量来源、完整性和诊断。默认不返回正文或媒体 |
| `engine.inspect` | 查看文件构成和显式耗时 | 包含元数据及诊断，跳过用量统计和步骤分配 |
| `engine.scan` | 顺序消费记录索引 | 异步逐批输出，调用方消费后继续。支持提前停止 |
| `engine.dispose` | 释放引擎 | 可重复调用。释放后拒绝新任务 |
| `./session.wasm` | 可选静态资源导出 | 供打包器拷贝或宿主自定义加载 |

输入支持 `Uint8Array`、`Blob` / `File`、`ReadableStream<Uint8Array>` 和 `AsyncIterable<Uint8Array>`。不接受会自动打开的路径、目录或远程 URL。调用方负责把 Node.js 文件和网络数据变成字节流。

读取 `Blob` 或 `File` 时，SDK 在解压前按 `size` 核对实际输入字节数。读取器出错、字节数不符或按引用读取时发生越界和短读，均返回 `INPUT_READ`，不转发底层错误中的路径或正文。压缩数据本身损坏时返回 `DECOMPRESSION_FAILED`。同一来源已保存的统计保持不变。流式接口可能已输出部分结果，请等迭代成功结束再保存。外部传入的 `sizeBytes` 仅用于存储统计。

在 Node.js 上读取超大文件时，优先使用 `createReadStream`。若需要随机访问，用 `stat` 核对文件长度与 `Blob.size`，尤其是超过 4 GiB 的文件。若两者不符，换用能提供完整长度的数据源。SDK 无法从截短且长度声明同样错误的输入推断原文件大小。

一项任务可提供 `sourceId`、`signal`、`onProgress(bytesRead)`、`maxSamples` 和 `maxDiagnostics`。相同引擎首版按顺序运行，重入请求返回忙状态。取消后仍可开始新任务。一次性流不保证能重读。

## 文件构成与显式耗时

只需查看文件构成时调用 `await engine.inspect(input)`。还要用量明细时调用 `await engine.summarize(input, { includeInspection: true })`，从 `summary.inspection` 取得相同的两项统计。也可以在批处理、创建常驻库或创建追加实例时启用。默认关闭。合并模式只读一次，数据库按文件返回这两项统计。

- `inventory` 按顶层记录、event_msg 子类型、response_item 子类型和 item_completed 的 item 类型分别统计 `records` 和 `bytes`。每条有效记录按整行解压字节计入对应类别，含行尾换行，排除文件 BOM、空行和无效记录。各层有重叠，不能跨层相加。历史快照内的嵌套内容不重复计数。
- 存在 `event_msg.item_completed` 且 `item.type` 为 `CommandExecution` 时，`inventory.commandOutcomes` 给出按物理行计数的 `completed`、`failed`、`declined`、`inProgress`、`conflicts` 与 `unknown`。六者相加等于 `inventory.completedItems.CommandExecution.records`。成功但退出码非零、失败但退出码为零记为冲突。未知状态或无效退出码记为未知。另列有效的有符号 32 位退出码数 `withExitCode` 与合法秒、纳秒结构数 `withDuration`。这两项可以重叠。未出现命令项时省略整个字段。不要把这些计数与工具调用数相加。
- `recordedTiming` 只统计 task_complete（含 turn_complete）和 turn_aborted 中明确记录的首响应及回合耗时。相同 turn_id 的每个字段各取最后一个有效非负安全整数毫秒值。缺失 ID 单独计数，不推算时间。各指标独立返回样本量、均值、按向上取整排名计算的 P50 和 P95，无样本时统计值为 null。
- 每层最多 256 个分类，每个标签最多 256 个 UTF-8 字节。最多 10 万个不同终止回合 ID，合计最多 8 MiB。超限返回 `RESOURCE_LIMIT`。

## 流式解压

- 具名 File 使用 `.jsonl.gz`、`.jsonl.zst` 自动识别。普通字节流显式传入 `{ input: stream, compression: 'zstd', maxDecodedBytes: 1024 ** 3 }`。也可选择 `gzip`，已解压但保留原文件名时用 `none`。解压上限按每次输入的解码字节数计算，默认 JS 安全整数上限。
- Node 24 优先使用原生 Zstd，每个输出块为 2 MiB，可预读两个输出块。至少 1 MiB 的 Zstd File 或 Blob 在支持 BYOB 的字节流上按 1 MiB 分块读取，压缩输入队列的高水位为 2 MiB。大文件可用 `createReadStream(path, { highWaterMark: 1024 * 1024 })` 减少读请求。浏览器按需加载 `zstd.wasm`，也可在输入描述中用 `zstdWasm` 指定可信 URL、字节或模块来强制使用独立解码器。WASM 解码至少 1 MiB 的 Zstd File 或 Blob 时，在支持 BYOB 的流上复用一页输入缓冲区。Zstd 支持连续帧，窗口上限 8 MiB，无外部字典。Gzip 依赖平台的 `DecompressionStream`。
- 进度、索引和追加偏移均指向已解压字节。压缩文件不能按这些偏移直接切片。数据库默认统计读到的原始输入大小，外部已解压时可显式传入 `sizeBytes`。每次追加须提供独立完整的压缩流，不能跨调用截断压缩帧。
- 解压失败返回 `DECOMPRESSION_FAILED`，超预算返回 `RESOURCE_LIMIT`。扫描时此前的批次可能已发出，需要完整性保证的调用方应在迭代成功结束后再提交。摘要和常驻库在流结束并验证通过后才返回或替换。

## 桌面部署

自托管时同步替换 JS 与 WASM。Shell 的三套语法文件保留 `.wasm.gz` 文件名，运行时仍使用 `web-tree-sitter.wasm`。浏览器或服务器已解压时，加载器直接使用解压后的字节。

### Brotli 静态部署

在 SDK 源码目录运行 `npm run build:static`，将 `target/static/sdk/` 部署到站点专用的 SDK 目录。若安装包已包含构建脚本，也可以在应用根目录用 Node.js 24 直接生成资源，无需重新编译 Rust。

```sh
node node_modules/@winrisef/codex-session/scripts/build-static.mjs public/session/sdk
```

脚本保留 JS 和 WASM 原件，在相邻位置生成 Brotli 11 的 `.br` 文件。三套 `.wasm.gz` 语法直接复制。脚本会覆盖同名文件，请使用独立的空目录。按原 URL 引用模块。服务器或 CDN 应按 `Accept-Encoding` 协商，支持 Brotli 时返回预压缩文件并设置 `Content-Encoding: br`，否则返回原件。两种响应都保留原始 MIME 类型（WASM 使用 `application/wasm`），并设置 `Vary: Accept-Encoding`。仅上传 `.br` 不能保证服务器会使用它。

### 普通静态部署

从已安装本地包的应用根目录运行以下 Bash 或 Zsh 命令。示例页面、Worker 与 SDK 放入同一静态目录，部署时保留相对位置。

```sh
mkdir -p public/session/sdk
cp node_modules/@winrisef/codex-session/examples/worker/{index.html,worker.js} public/session/
cp node_modules/@winrisef/codex-session/dist/*.js node_modules/@winrisef/codex-session/dist/*.wasm public/session/sdk/
# 根入口也引用 audit 下的模块，保留整个子目录
cp -R node_modules/@winrisef/codex-session/dist/audit public/session/sdk/
```

构建并启动站点后访问 `/session/index.html`。部署在子路径时加上对应前缀。用合成样本验证过 Next.js 16.4.6（Pages Router、webpack）和 Vite 8.2.1 的生产静态目录。此测试未覆盖打包器自动转换 WASM 导入。检查 Worker 网络请求时，确认模块路径正确、WASM 返回真实二进制和 `application/wasm`，避免站点把缺失文件回退到 HTML 页面。

[示例页面](../examples/worker/index.html)启动一个[模块 Worker](../examples/worker/worker.js)，每次替换选区都重新导入，筛选只发查询参数。示例在导入失败时清空整个选区，SDK 自身按文件提交。处理私有数据时请自行托管资源，使用离线字节可避免额外的 WASM 下载。

## 只追加的活跃会话

```ts
import { createSessionTail } from '@winrisef/codex-session'

async function follow(suffixes: AsyncIterable<{ offset: number; bytes: Uint8Array }>) {
  const tail = await createSessionTail({ sourceId: 'active' })
  try {
    for await (const { offset, bytes } of suffixes) {
      const summary = await tail.append(offset, bytes)
      if (summary) console.log(summary.bytesRead, summary.recordCount)
    }
  } finally {
    tail.dispose()
  }
}
```

- 首批从偏移 0 开始，后续传入相对已解压 JSONL 的实际起点和新字节。起点须等于上次成功调用后的 `tail.bytesRead`，否则返回 `OFFSET_MISMATCH`，不读取输入。偏移检查只能防止跳段或重复提交。宿主必须确认旧前缀未变，文件被替换、截断、改写或无法确认身份时要释放旧实例，从头重建。文件名、大小或时间戳单独都不足以证明只追加。
- 支持与 summarize 相同的输入。append 的第三个参数可提供 signal 及 onProgress，进度为累计字节数。sourceId、maxSamples 和 maxDiagnostics 在创建时固定，限制作用于完整会话。自定义 WASM 必须提供 snapshot 导出。
- 每次返回独立的完整摘要。尚无可识别记录时返回 null，字节仍被消费。当前末行按文件结束处理，但仅在快照里结算，后续追加可以补齐半行、修正诊断或与较早的步骤重新配对。建议合并短小的增量，避免每个字节都生成完整输出。
- 同一实例一次只接受一个任务。忙状态或调用前已取消不会改变进度。读取开始后发生取消、来源失败、资源超限等错误会释放实例，重试需重新创建并重放。dispose 后不再接受新数据。
- 增量模式保留未结算的行状态、元数据、去重 ID 和模型步骤，快照需要临时工作空间。只为活跃会话保留实例。历史文件优先使用 summarize 或 summarizeMany。

## 多文件处理

```ts
import { summarizeMany } from '@winrisef/codex-session'

async function readFiles(files: File[], signal: AbortSignal) {
  for await (const item of summarizeMany(files, { signal, concurrency: 2 })) {
    if ('error' in item) console.warn(item.index, item.error.code)
    else console.log(item.index, item.summary.bytesRead)
  }
}
```

- 输入为只读数组。每项可直接提供单文件输入，或提供同步工厂 `(signal) => Input`。需要异步打开或解压时可以使用异步生成器函数，只在获得处理名额时创建流。SDK 不自动打开文件路径。具名 File 的解压规则与单文件一致。
- `concurrency` 只接受 1 或 2。默认 2 可让一个文件等待输入期间处理另一个文件。多个任务共享编译模块，各自使用独立 WASM 实例，没有新建线程。按输入顺序启动，文件大小悬殊时建议让大文件先开始。需要按输入顺序返回或限制峰值内存时使用 1。
- 返回项的 `index` 是输入数组的零基下标。文件错误只影响该项。全局选项非法、WASM 加载失败或主动取消会终止迭代。每项独立应用 `maxSamples` 和 `maxDiagnostics`，进度通过 `onProgress(index, bytesRead)` 报告。
- 运行中与等待消费的任务总数不超过并发上限。暂停消费时不会无限预读。提前 break 会取消仍在读取的任务。工厂负责自己的上游清理，调用方已提前打开的未使用流由调用方处理。

## 常驻多会话查询

在桌面浏览器的模块 Worker 或 Node 中持有同一个数据库。导入异步执行，查询、排名、取页和删除同步返回。下例可在构建后的仓库根目录用 Node ESM 执行。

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
  console.log(db.storageRanking({ limit: 10 }))
  console.log(db.sessionDetail('demo', { offset: 0, limit: 20 })?.steps.length) // 1
} finally {
  db.dispose()
}
```

### 导入与生命周期

- 创建时可传 `wasm`、`maxSamples` 和 `maxDiagnostics`。自定义模块需导出 `database_v1`。每个文件独立应用样本和诊断限制。
- `db.import(sources, { signal, onProgress })` 按顺序读取。每项提供非空的 `sourceId`（最多 4096 个 UTF-8 字节）和 `input`（单个输入或同步工厂）。可选 `sizeBytes` 表示实际存储大小，默认使用输入源物理字节数。进度回调参数为文件下标和当前文件已读取字节数。
- 相同标识成功导入后整份替换。遇到读取失败、取消或超限时停止该批次，保留之前成功的文件和失败项的旧版本。导入期间重入报 `ENGINE_BUSY`。需要只追加解析时单独使用 `createSessionTail`，当前数据库按文件整体更新。
- `remove(sourceId)` 返回是否删除了记录。`clear()` 释放实例引用，下次使用时创建空库。`dispose()` 取消在途读取并永久关闭数据库。摘要仅在内存中保留，页面重载或 Worker 终止后需重新导入。
- 最多 10,000 个来源。按结构体、向量容量和字符串计算 128 MiB 的摘要预算，共享字符串按步骤重复计费。解析临时空间、分配器开销、结果及 JS 堆另计。删除条目可复用空间，线性内存容量可能维持高水位。单条查询命令编码后最多 64 KiB。

### 查询口径

- `query(filter)` 和 `storageRanking(filter)` 接受可选的 `minBytes`（含）、`maxBytes`（不含）、`project`（完整工作目录）及 `model`，按原值精确匹配。文件按元数据和步骤中出现的项目、模型筛选，每个文件只计一次。步骤必须同时满足所有条件，缺少工作目录时回退到文件目录，缺少模型时不推断。
- `stepTotals` 汇总匹配步骤。仅在未指定项目和模型时才计入 `unallocatedTokens`，两者的总量相加得到 `totalTokens`。缺少可用证据时返回 null。文件匹配但步骤不匹配时仍统计文件大小。`missingUsageCount` 表示没有可用总数的文件数，`incompleteCount` 表示用量记录不完整的文件数。
- `storage` 提供总量、均值、中位数、最近秩 P95、最大文件大小和至少 100 MiB 的文件数量及字节数。分桶上界依次为 1、10、50、100、500、1024 MiB 和无穷大，左闭右开。空集合的均值、中位数、P95 和最大值均为 null。
- `storageRanking` 按大小降序，同大小按标识的 UTF-8 字节升序，默认返回前 10 个标识和字节数。`sessionDetail(sourceId, options)` 返回文件摘要、步骤总数及指定页的 `steps`，默认 100 步，未知标识返回 null。两者都支持从零开始的 `offset` 和不超过 1000 的 `limit`。

## 返回值和限制

- `createEngine({ wasm })` 可传 URL、ArrayBuffer、Uint8Array 或预编译模块。省略时从当前 ESM 文件旁加载 `session.wasm`。默认编译结果可复用，每个任务单独实例化。
- `scan` 返回异步生成器，每批包含可选的 `sourceId` 和 `records`。损坏行的 `type` 为 null，附带 `diagnostic`。空行不产生记录。每消费完一批再拉取下一批，提前退出请用 for-await 的 break 或显式关闭迭代器。暂停在批次之间时，取消或释放引擎也会异步关闭读取器，再次调用 next 会得到 ABORTED。上游异步迭代器的清理由生产者实现，SDK 不等待可能永远不结束的清理。
- `summarize` 返回输入统计、`meta`、`diagnostics` 和 `tokenUsage`。没有任何已识别记录时抛出 `NO_CODEX_RECORDS`。两种调用各自消费一次输入，不能重复使用已读完的流。
- `tokenUsage.total` 是采用的累计或重建结果，`stepTotals` 是配对后所有已知步骤的和。累计记录只报告总数时，缺少的分类计数按基线规则填零。需要已知输入和输出明细时用 `stepTotals`。步骤携带 `sourceRef` 和可选的 `responseRef`。大于零的差额单列为 `unallocatedTokens`。
- 同一 response ID 的有效记录只计一次。用量或明确的模型、回合互相冲突时保留首次有效记录，报告 `TOKEN_RESPONSE_CONFLICT` 并将 `complete` 设为 false。切换到新回合时清除上一回合的专属目录与模型，保留会话元数据明确提供的默认值。
- 当采用的累计总量小于步骤和，或两者总量相等但输入、缓存、缓存写入或输出分类不一致时，摘要和详情的 `tokenUsage.pricingConflict` 及 `TimelineFile.pricingConflict` 为 true。完整估价和分组计价都排除这份文件。正常情况下省略该字段。`complete` 只说明用量记录是否完整，不能单独证明可以计价。旧快照请从原始日志重新生成。
- 没有独立响应的旧日志若累计为 15，已知两步各 10，摘要和卡片 `recordedTokens` 保留 15，时间线和卡片 `tokens` 采用 20。若累计为 25，未分配量为 5，允许对 20 个已知 Token 分组计价，完整估价仍为空。目录总量由各文件的用量统计相加得到。累计回退时放弃已重置的计数，优先使用能覆盖已知步骤的有效线程总量，否则按步骤重建。没有用量证据时保留未知，明确记录的零用量仍是有效样本。
- 摘要最多接收 100,000 个配对前的有效样本，可调低。样本文本与去重 ID 合计上限 16 MiB，模型名最多 1,024 种。超限返回 `RESOURCE_LIMIT`。诊断默认保留前 32 条，最多可配置 1,024 条，诊断总数独立计算。
- 输入按 64 KiB 的块送入 WASM。嵌套深度上限 128，选中字符串最多 16 KiB 原始内容，数字等字面量最多 256 字节。超过这些限制时该行记录 `JSON_DEPTH_LIMIT` 或 `JSON_FIELD_LIMIT`，后续行仍可读取。未选中的图片和正文不受这个字符串上限约束。
- 解压后内容须为 UTF-8 JSONL。不会从输入中展开附件、执行脚本或读取外部引用。私有信息仍可能出现在元数据和工作目录字段中。

## 数据契约

| 字段 | 含义 |
| --- | --- |
| `sourceId` | 调用方给本次输入的标识。不同文件可以具有同一 Codex 会话 ID |
| `bytesRead` | 已消费的输入字节，不以 UTF-16 字符数或进度百分比代替 |
| `line` | 物理行号，从 1 开始，空行也占行号 |
| `sequence` | 非空记录序号，从 1 开始，损坏行也占序号 |
| `byteStart` / `byteEnd` | 相对本次 JSONL 输入的零基半开区间，排除开头的 BOM 和行终止符 |
| `lineEnd` | 包含行终止符后的下一字节位置，供按整行复制或移除时使用 |
| `status` / `complete` | 区分用量可用、缺失、无效及覆盖不完整 |
| `totalSource` | 累计计数或有效步骤重建。无总数时不伪造来源 |
| `scope` | 区分普通会话与可能继承前缀的分支或子任务 |
| `meta.turnModelIndices` | 按首次出现顺序列出回合模型在 `meta.models` 中的索引，旧版自定义 WASM 可能缺失 |
| `diagnostics` | `count` 包含全部诊断，`warningCount` 排除累计下降提示。限制样例数不影响计数。样例包含位置、代码和 `severity`（info 或 warning）。旧版自定义 WASM 可能缺少分级字段 |

首版公开的字节位置使用 JS 安全整数。进入 JS 前检查范围，超限明确报错，禁止按 32 位截断。若由宿主解压，位置指向解压后的字节流。压缩包的物理大小由宿主单独提供。

## 例子

一份合成输入的字节内容为 `{"type":"a"}\r\n\n!\n{"type":"b"}`。这里的转义符表示实际的 CR 和 LF。总长度 29 字节。

| 行号 | 序号 | 范围 | lineEnd | 扫描结果 |
| --- | --- | --- | --- | --- |
| 1 | 1 | [0, 12) | 14 | 结构合法，未知类型 a |
| 2 | — | — | 15 | 空行，无记录 |
| 3 | 2 | [15, 16) | 17 | 损坏行，产生诊断 |
| 4 | 3 | [17, 29) | 29 | 结构合法，未知类型 b |

扫描接口可以报告这三个非空记录。摘要接口应明确报告没有可识别的 Codex 记录，不能把它计作正常会话。

## 错误和兼容性

- 捕获 `SessionError` 后读取 `code`。模块加载和运行失败分别为 `WASM_INIT`、`WASM_RUNTIME`。其余任务错误包括 `INPUT_READ`、`ABORTED`、`ENGINE_BUSY`、`DISPOSED`、`RESOURCE_LIMIT`、`UNSAFE_INTEGER` 和 `NO_CODEX_RECORDS`。
- 可继续的错误保留位置和诊断总数。默认错误不带原始行、密钥或路径。未知事件允许跳过，并且不影响后续序号。
- 缺失的模型、时间或执行状态保留为未知。公开输出不包含内部 Rust 指针和借用视图。
- 包版本、SDK 输出结构版本、日志生产者版本分开记录。变更计数口径或偏移含义必须提供差异样例和迁移说明。

## 时间线分析与常驻筛选

使用 `createTimeline({ day, project, decodeExec })` 建立独立的时间线索引。默认按运行环境本地日期及规范化工作目录分组。可提供日期和项目回调。禁止执行日志代码。普通 `createSessionDatabase` 保留精确目录匹配和轻量分组索引，日期筛选使用时间线接口。

### 批量导入文件

已有 File 或 Blob 时，使用 `timeline.importFiles(sources, options)`。下例用同一个合成样本模拟两个独立文件。实际导入目录时可用相对路径作为唯一的 sourceId，先用 `put` 恢复有效缓存，只传入新增和变更文件。

```js
import { readFile } from 'node:fs/promises'
import { createTimeline } from '@winrisef/codex-session'

const input = new Blob([await readFile('tests/fixtures/usage.jsonl')])
const timeline = await createTimeline()
try {
  const results = await timeline.importFiles([
    { sourceId: 'one', input },
    { sourceId: 'two', input }
  ], { concurrency: 2 })
  for (const r of results) {
    if ('error' in r) console.warn(r.sourceId, r.error.code)
  }
  console.log(timeline.query().total.total)
} finally {
  timeline.dispose()
}
```

- File 按文件名识别压缩。无文件名的 Blob 可在每项指定 `compression` 为 `gzip`、`zstd` 或 `none`。同批 sourceId 必须唯一。若需要流、输入工厂或按顺序遇错停止，请用 `import`。
- 默认 `concurrency: 'auto'`。至少两个文件且合计达到 8 MiB 时尝试增加一个模块 Worker。已知逻辑处理器不超过 2 个或设备内存提示不超过 4 GiB 时保留串行。设置 1 禁用并行，2 跳过设备提示和总量门槛。自定义解码函数、缺少 Worker 支持或启动失败时保留本地解析。
- 常驻端在辅助 Worker 启动时就开始读取。小批次可能在辅助端就绪前完成，此时会直接结束辅助线程。并行时优先解析大文件，物理大小达到 256 MiB 的文件只由常驻端逐个处理。文件大小不能预测解压后内存。可按文件设置统一的 `maxDecodedBytes`、`maxSamples`、`maxDiagnostics` 上限。辅助线程按批次释放。部署时保留同目录的 `timeline-batch.js` 和 `timeline-worker.js`。
- 成功项按完成顺序写入同一索引。同步回调 `onFile(index, entry, report)` 在提交后执行，entry 可供缓存。进度 `onProgress(index, bytesRead)` 使用原始下标和该文件已解压字节数，不同文件可交错。返回数组按输入顺序排列，失败项为 `{sourceId, error}`，旧版保留。取消或销毁会中止未完成任务，已提交的结果不会回滚。读取期间可查询，其他写操作返回 ENGINE_BUSY。

### 单文件与常驻查询

- `createTimeline()` 默认使用 Rust 静态识别参数为字面量的直接工具调用，复杂的 exec 源码使用随包提供的 Acorn 生成语法树，交给 Rust 静态展开。传入 `decodeExec: false` 可禁用，传入自定义静态解析函数可覆盖。普通摘要和轻量数据库不会加载 Acorn。execCount 是外层 exec 记录数，opaqueExecs 是无法识别内层调用的记录数，后者只计外层执行。支持有限静态展开，包括常量、模板、解构、局部函数、数组 map/filter、Promise.all 和 for..of。单段最多保留 128 个调用，函数和循环共享 128 次展开预算，另限制输入和中间值。动态属性和无法确认的分支可能被跳过。不能从静态命中推断操作成功。
- `await timeline.import([{sourceId, input, sizeBytes}])` 按顺序打开输入，逐文件原子替换。返回每个文件的物理大小、解压字节数、记录数、步骤数、回合数和诊断计数。`complete` 表示用量记录是否完整，工具投影另看 truncatedFields 等字段。sizeBytes 可省略，默认取实际输入字节数。支持输入工厂、取消、进度及样本上限。失败时保留之前已提交的文件和当前文件的旧版。导入期间查询可见已提交的结果，其他写请求返回 ENGINE_BUSY。
- `timeline.query(filter).storage` 和 `timeline.storageRanking({...filter, offset, limit})` 使用同一组选中文件。统计口径及分页限制与常驻数据库相同，支持日期范围。日期必须有效且起点不能晚于终点。
- `storage.top5Bytes` 和 `storage.top10Bytes` 按命中文件从大到小统计。给 `storageRanking` 传入 `order` 可按 largest（默认）、smallest、steps、duration、tokens、newest 或 oldest 排序，排序值相同时先返回文件较大的项，大小也相同时按来源 ID 升序排列，缺少排序值的项排在最后。
- `order: 'tokens'` 使用文件的记录总量与正的步骤合计中较大的值。缺少记录总量且步骤合计为零时保留未知。排序不改写原始累计值，也不增加可计价用量。步骤合计超出安全整数范围时返回 `UNSAFE_INTEGER`，之前提交的同名文件保持不变。
- 内置解析器按输入隔离 `store` / `load`，按记录顺序识别 `eval(load('key'))(...)` 中的单个函数表达式。只遍历 Acorn 语法树，不运行 JS。可保留标量、带未知片段的字符串模板和单条已等待命令的进程标识来源。读取 `store` 保存的 `session_id` 时，只有原命令仍在同一回合运行，才按来源关联。不会给未知的运行时 ID 补值。条件分支可能改写的键需要重新确认，达到容量时优先淘汰最久未使用的键。最多 128 个键，键长上限 256，键和值合计最多 1,048,576 个 UTF-16 码元，非字符串值按 1 计。单个函数字符串最多 16,384 个码元。追加读取的未终止行只在当前快照生效。独立调用 `decodeExecSource` 不共享状态。
- 静态展开支持用已知数组和 `for...of` 构造命令表，按对象键顺序枚举，并对已知的同步回调处理 `map` 和 `flatMap`。字符串的 `indexOf` 和 `slice` 使用 UTF-16 下标。写入只影响后续读取，已经记录的调用保留原参数。如果命令依赖未记录的工具输出或未知的切片位置，详情仍保留已识别的工具调用，无法确认的命令不会生成进程或文件路径。
- `opaqueExecs` 排除可证明只做数据运算、存取或打印的脚本。外层 exec 仍保留。依赖未记录的运行时值、无法区分的条件分支或超出预算时，不能据此补写命令。`unlinkedContinuations` 统计无法定位原任务的续接，`unlinkedResults` 统计未能关联至执行批次的返回。两个计数可能来自同一组记录，不宜相加当作失败次数。工具覆盖与 `summary.tokenUsage.complete` 独立。
- `partialExecs` 单独统计已识别工具、但所用辅助函数含未知插值的外层 exec。仅在未知片段位于普通字符串字面量内时尝试展开，受影响的参数保持未知。详情用一条 `EXEC_PARTIAL_INPUT` 诊断指向首次出现的位置，具体命令与文件路径仅按已知参数提取。该指标不包含在 `opaqueExecs` 内，也不代表所有动态参数的数量。
- `wait` 的 Cell ID 与 `write_stdin` 的进程 ID 分开匹配，保留冒号和字符串中的前导零。数字 ID 必须是 JS 安全整数。若同名字段的两种写法冲突、值无效或动态值无法确认，关联保持未知。`wait` 需要明确的 Cell ID。`write_stdin` 只有确实缺少标识时，才允许按同回合唯一运行的命令推断。明确的失败、退出或回合中断会停止这种推断。单条命令依次打印输出和 `session_id` 时，要求脚本完成头、输出、数字 ID 各占一块。输出末行的数字不能单独证明关联。并行结果只能归属批次时，子进程状态仍为未知。多任务轮询的共同结果只提供来源，不重复分配耗时。可通过详情轨迹中的 `resolvedInput` 查看由已保存函数还原的输入，原始记录仍以 `refs` 为准。
- `await timeline.analyze(file)` 单遍分析用量、工具批次、关联来源、步骤窗口和回合。工具结果可先于调用到达。共享批次仅有一份耗时。缺少显式耗时时尝试通过时间戳关联，无法确定则保留 null。超长工具正文字段按 256 KiB 上限跳过，检查 truncatedFields、opaqueExecs、partialExecs 和 unlinkedContinuations 决定是否回退。
- 同一调用 ID 在返回结果后再次使用时，工具和进程保留各自的来源、状态和输出。原始 `callId` 可重复，引用请使用返回的 `id`。多个同名调用同时等待结果时，无法判定归属的结果记为 `TOOL_RESULT_AMBIGUOUS`。结果中的明确状态优先于正文，普通命令在独立的 `Output:` 或 `Final output:` 分隔行之后的正文不提供退出码、耗时和句柄。脚本输出中的进程 JSON 必须同时满足两项条件，静态分析能证明该次调用只打印了完整的工具返回，且对象包含 `chunk_id` 和输出或耗时字段。仅打印 `r.output`、混合打印或来源不明时，即使正文形似进程返回也不采用其中的句柄和退出码。可证实的单独 ID 仍按打印规则匹配。脚本结束本身不能证明内部命令成功。`Script failed` 和 `Script terminated` 分别对应外层的失败和中断。仅有运行中的 Cell 时，不能据此推断 `write_stdin` 的目标。按明确 Cell ID 续接的 `wait` 可以返回原脚本打印的进程证据。
- `fileAudit.changes` 按路径归并成功的文件变更。`patchAttempts` 统计补丁尝试次数，`changes.length` 是变更文件数，各文件的 `patches.length` 是该文件的变更次数。移动记录保留 `oldPath`。同一文件可同时出现在 `reads` 和 `changes`，用 `mergeFiles(fileAudit)` 可合并查看。
- `0.3.1` 识别[分页日志的异步消息和 MCP 结果](codex-rollout.md#分页消息与工具结果)。异步通知和提问在详情中显示为独立的 `assistant` 事件。对同一回合内唯一匹配的直接 MCP 调用，`activity.tools` 补充完成状态和证据来源。
- `0.3.1` 补充了[分页日志的文件变更](codex-rollout.md#文件变更)。`0.3.0` 只识别旧版补丁事件。升级后请重新分析原始日志，并清空旧的路径搜索索引。
- `fileAudit.readOperations` 包含直接读取工具的调用数，以及至少有一个可识别文件路径的 Shell 读取命令数。一个命令读取多个文件只计一次操作，每个文件分别记录来源。例如 `nl -ba src/lib.rs | sed -n '1,8p'` 记一次，单独对标准输入编号不计。文件的 `occurrences[].status` 来自对应工具或进程，不能作为逐个文件确实读出的证明。
- Shell 文件读取只统计命令的显式文件参数。`cat -n a.txt > b.txt 2> err.txt` 只记录 `a.txt`，`cat < a.txt` 没有显式文件参数。带引号、转义或由直接参数数组传入的 `>` 可以是文件名的一部分。
- [进程 ID 有效期](codex-rollout.md#进程-id-有效期)按记录顺序判断。收到明确退出结果后，新轮询不再关联旧进程。遇到可核实的后台结束标记时，可按显式 ID 继续收取输出，也允许随后启动的新进程使用同一 ID。归属不明时保持未关联。并发轮询返回互相矛盾的终止证据时，进程状态为 `unknown`，退出码为空，详情保留来源和 `TOOL_RESULT_CONFLICT` 诊断。
- 旧回合的结束或中断事件只更新对应回合。明确记录的 0 ms 保留为零，只有缺少耗时才从时间戳推算。吞吐率与平均耗时仅使用耗时为正的回合。
- 筛选模型时，首响应和回合耗时只统计模型匹配的回合。未知模型回合仍参与未指定模型的统计。文件的末次模型不用于补齐回合。升级时请从源文件重建旧版 `TimelineFile` 缓存。
- 时间线和详情共用工具耗时证据。工具结果读取 payload、其 `output` 或 `result` 及结果下一层的 `data`、`result`、`output` 中的 `wall_time_seconds` 或 `wallTimeSeconds`，也识别文本行首的 `Wall time`。工具结束事件读取 `duration.secs` 和 `duration.nanos`。显式零值有效，忽略任意嵌套的元数据。步骤统计只计算执行区间与步骤窗口的交集。
- [官方回合记录](codex-rollout.md#回合与用量)中 `task_started` 和 `task_complete` 也接受 `turn_started` 和 `turn_complete`。优先使用合法整数秒 `started_at`、`completed_at`，缺失时可用行时间等已有证据。摘要位置和物理行时间保持原样。独立记录的 `duration_ms` 和 `time_to_first_token_ms` 优先于秒级时间差。
- 单文件 `analysis.activity` 与 `analysis.performance` 给出完整会话的活动及性能汇总。详情步骤的推理条数、助手消息和起始记录按回合分别结算。没有时间证据的批次仍计入执行次数。
- `timeline.query(filter)` 的 `cacheRate` 等于缓存输入除以总输入。`outputPerStep` 使用命中回合的输出量除以对应步骤数。分母为零时返回 null。项目键由适配器提供，Rust 对每份文件决定唯一存储归属，项目 Token 仍按步骤拆分。
- `timeline.put(timelineFile(id, analysis))` 提交或替换文件，也可用缓存中的 TimelineFile 恢复。单文件关联最多收集 25 万条事件，事件 JSON 字符总量上限为 48 × 1024²。单次命令上限 64 MiB，索引按编码大小限 128 MiB、最多一万个文件。调用 `query({ dateFrom, dateTo, project, model, minBytes, maxBytes })` 按闭区间日期查询，字节上界不含，未分配量只在未指定日期、模型及项目时加入。分位数由命中的原始样本重算。文件按时间跨度入选，跨度覆盖文件首尾、步骤和回合的日期，乱序记录同样可筛选。每个命中文件只计算一次存储量。标准带时区时间按实际时刻比较，`lastUsedAt` 返回原始字符串。
- `timeline.follow(id)` 为已验证只追加的来源保留一个解析实例。按已解压偏移调用 `append(offset, suffix)`，解析末行快照并原子替换索引。不要让多个写入者共用同一 ID。计算用量和关联工具调用时会使用此前收到的所有记录。读取失败后丢弃跟踪器并重建。跟踪器与时间线各自调用 dispose。追加期间其他写请求返回 ENGINE_BUSY。若首条无换行记录被后缀破坏且无其他可识别记录，撤销该跟踪器的临时摘要，返回 null。
- `decodeInput(input, { signal })` 逐块返回独立字节数组，用于需要按解压偏移读取的详情快照。对任意外部归档建议显式设置 maxDecodedBytes。

## 按需读取与原件归档

`indexedRecords(blob)` 接受不可变、已解压的 JSONL。逐行返回索引、timestamp、payloadType 和 role。只有调用 `await row.read()` 时才反序列化该行。默认单行读取上限 64 MiB，可传 maxRecordBytes，损坏行可查看诊断。调用方需保证原始 Blob 仍可读。

`scanImages(blob)` 对有效 JSONL 记录中 image_url、imageUrl、image、images、local_images、url 和 data 字段或其直接数组元素中的字面量 data:image/...;base64, 字符串计算原始内容与解码二进制两种 SHA-256。支持标准有填充和无填充 Base64 及 JSON 斜杠转义。报告中的 byteStart、byteEnd 为不含引号的半开区间。distanceBytes 表示相同二进制的起点间距，snapshotBytes 统计 compacted 行内的图片字符串。每文件最多 10 万处。此检查以 URI 语法为准，不解码像素、不验证图片类型，不识别任意 Unicode 转义拼出的 URI。未识别内容由原文保留。

`createArchive([{ id, blob }])` 以 CSAR1 封装一个或多个不可变 Blob。原始字符串完全相同才共用存储，二进制相同但原文不同的分别保留。压缩输入直接打包只保留其字节，需先解压才能识别内嵌资源。duplicateBytes 是去除的重复串字节，archiveBytes 包含索引和校验信息，小文件可能增大。另行使用 Gzip 等压缩时先解开外层再调用 `restoreArchive(blob)`。

归档按文件顺序保存标识、大小、SHA-256 和片段索引。先验证清单摘要及全部边界，再逐文件核验字节数和哈希。最多 1 万个文件、30 万次片段引用、16 MiB 清单。默认恢复总量上限 16 GiB，可传 maxRestoredBytes。清单和内容损坏返回 INVALID_ARCHIVE，超预算返回 RESOURCE_LIMIT。恢复时可传 `signal`。读取归档头、清单或内容时取消，操作以 `ABORTED` 结束，调用方可以重新读取同一份归档。校验不认证来源。标识仅为不可信字符串，不能直接作为文件路径。API 只返回 Blob，不写入原文件，不提供脱敏或加密。

```js
import {createTimeline, timelineFile, createArchive, restoreArchive} from '@winrisef/codex-session'
import {readFile} from 'node:fs/promises'

const file = new Blob([await readFile('tests/fixtures/usage.jsonl')])
const timeline = await createTimeline()
try {
  timeline.put(timelineFile('demo', await timeline.analyze(file)))
  console.log(timeline.query({model: 'model-a'}).total.total)
  const pack = await createArchive([{id: 'demo', blob: file}])
  const [restored] = await restoreArchive(pack.blob)
  console.log(restored.blob.size === file.size)
} finally {
  timeline.dispose()
}
```

### 归档哈希后端

`scanImages`、`createArchive` 和 `restoreArchive` 的第二个参数可传 `{ hash: 'wasm' }`，默认 `'auto'`。Node 默认流式使用原生 SHA-256，浏览器和强制 WASM 模式使用 Rust SHA-256。Rust 仍负责图片识别、Base64 校验及解码、位置、去重和 CSAR1 清单。打包只按原文字节共享资源，省去二进制哈希。扫描仍计算双哈希，恢复仍校验整文件。两种路径可互相还原。

## 可选图片分析

从 `@winrisef/codex-session/images` 导入，首次分析时加载 `images.wasm`。建议先用根入口 `scanImages(blob)` 获取图片位置，按 `binarySha256` 分组，每组只解码一次。不要按相似度删除原图。

- `await analyzeInlineImage(blob, occurrence, options)` 读取同一份不可变 JSONL 中的指定区间，支持转义斜杠。位置来自上述扫描，长度检查无法验证来源身份。
- `await analyzeImage(source, options)` 接受静态 PNG、JPEG、WebP 字节或 `{width, height, rgba}`。RGBA 为 8 位非预乘通道。返回宽高、64 位差值哈希的十六进制字符串、白底合成后的平均 RGB 和平均透明度。
- 传入 `{webp: true}` 会额外返回 `webp` 字节，编码后重新解码，逐个比对 RGBA 通道。仅当 `savedBytes > 0` 时副本更小，差额按输入二进制长度计算。副本不保存 EXIF 方向、颜色配置或其他元数据。JPEG 比对的是本解码器输出。原件与 CSAR1 均保持不变。
- `compareImageSignatures(a, b)` 返回汉明距离 `distance`、平均通道最大差 `colorDelta` 和宽高比相对差 `aspectDelta`。三者分别不超过 6、12、2% 时标记 `similar`。这些阈值仅用于提示人工复核，小字变化可能被漏掉。

编码输入上限 32 MiB，RGBA 上限 64 MiB，每边最多 16,383 像素，总计最多 16,777,216 像素。超限可能返回 `RESOURCE_LIMIT`，不支持的格式、动画、16 位 PNG 或无效内容返回 `INVALID_IMAGE`。可传 `wasm` 和 `signal`。建议在桌面 Worker 内逐张处理，取消在读取或初始化边界检查，无法中断同步编解码。

## 消息定位与文件证据

`await inspectTrace(input, { query, maxMatches, signal, onProgress, wasm })` 在 Rust 中单遍扫描。支持与摘要相同的流、Gzip 和 Zstd 输入。按 Unicode 小写后的字面子串搜索 user、assistant 消息及 user_message、agent_message 事件。query 为空时匹配所有非空可见消息。按物理记录返回位置，镜像事件分别保留。跳过推理密文、图片和历史替换快照。query 最多 4096 个 UTF-8 字节。matchingMessages 为命中行数，messages 默认最多返回 1000 条，可设为 0 到 100000。

files 独立于搜索条件。仅关联具有唯一 call_id 且有结构化成功结果的 read_file，允许结果先到。补丁来源包括明确成功的 `patch_apply_end` 和 `item_completed` 中状态为 `completed` 的 `FileChange`。按原始路径输出 `add`、`update` 和 `delete`。移动在这里按原路径计为 `update`，详情中可查看目标路径。不会从正文、Shell 命令或搜索命中推断访问。路径仅作不可信标签。source 指向读取调用或补丁事件，result 指向读取结果。所有位置均相对解压后的 JSONL。

消息文本、拼接内容和参数以 256 KiB 为上限，单个补丁最多保留 1024 个路径，路径键原文最多 256 字节。检查 truncatedRecords 和 invalidRecords 以识别不完整结果。文件证据和关联标识使用 16 MiB 逻辑预算，超限返回 RESOURCE_LIMIT。

```js
import { inspectTrace } from '@winrisef/codex-session'
const line = JSON.stringify({type: 'event_msg', payload: {type: 'user_message', message: 'Hello'}})
const report = await inspectTrace(new Blob([line]), {query: 'hello'})
console.log(report.messages[0].source.line)
```

## 单会话审计

从 `@winrisef/codex-session/audit` 导入。该 ESM 入口使用顶层 await 编译本地 session.wasm，适用于 Node 24 和桌面浏览器模块 Worker。主入口不会主动导入详情模块。静态部署使用 `./sdk/audit/index.js`。大文件优先在 Worker 中调用流式入口。

若主线程在创建 Worker 后立即发送文件，请先在 Worker 中同步注册 `onmessage`，再在处理函数中动态导入 `/audit`。静态导入该模块时，主线程应等待 Worker 完成初始化并发出就绪消息。这样可避免首次消息在顶层 await 期间到达而丢失。

```js
import { createReadStream } from 'node:fs'
import { analyzeDetail } from '@winrisef/codex-session/audit'

const { result, coverage } = await analyzeDetail(createReadStream('tests/fixtures/usage.jsonl'))
console.log(result.tokenUsage.total.total, result.trajectory.length, coverage)
```

- `analyzeDetail(input, options)` 单次消费输入，保留选中字段、轨迹与工具关系。需要正文的单行默认最多 64 MiB，可用 maxRecordBytes 调至 512 MiB，超限返回 RESOURCE_LIMIT。压缩流按输入描述声明 compression，建议指定 maxDecodedBytes。source.size 统计原始输入字节，记录位置相对解压数据。内存随记录数和保留字段增长。
- `parseDetail(file, options)` 在同一次读取中将实际解析的字节独立保存为可随机读取的 snapshot，源文件后续变更不影响下钻。默认解压上限 8 GiB，读取正文时单行上限 512 MiB。以该快照调用 `searchTrace(snapshot, query)`、`inspectTrace(snapshot, event)` 和 `conversation(snapshot, result.trajectory)`。这里的 inspectTrace 与包根入口同名，参数不同。
- 两个入口都返回 result 和 coverage。检查 truncatedFields、opaqueExecs、partialExecs、unlinkedContinuations 和 unlinkedResults。详情按实际解码的正文统计 `opaqueExecs` 和 `partialExecs`。当 `JSON_FIELD_LIMIT` 导致时间线跳过整条记录而详情能从原文恢复时，这些计数可能不同。重复使用调用 ID 仍会产生诊断，轨迹中的预览和辅助函数参数按各自的来源记录关联。静态识别有上限，未知状态不能当作执行成功。默认启用 Bash、PowerShell 和 CMD 分析，按需加载本地 Tree-sitter 资源。shellBaseUrl 可指定以斜杠结尾的可信资源目录。设置 shell 为 false 可跳过命令语法解析及相关文件推断。
- `estimateApiCost(result.tokenUsage, catalog, fallbackModel)` 按调用方提供的 PriceCatalog 估算费用。用量不完整、缺少模型价格或用量记录互相冲突时返回 `undefined`。单步输入与输出之和必须等于该步总量。仅有正总量时不显示零费用。自动计价不再使用文件中唯一出现过的回合模型补齐未知步骤。直接调用时可显式提供 `fallbackModel`，独立响应仍要求明确型号。
- `scanSessionCompression(file)` 返回的 `sourceFingerprint` 绑定扫描时的文件内容。`prepare(file, scan, edits)` 对同一不可变 File 复用指纹，重新打开文件后流式校验。指纹缺失、文件变化或行范围越界时抛出 `SOURCE_MISMATCH`。请重新扫描并基于新行生成编辑计划。旧版扫描缓存需要重建一次。
- Rust 在精简改写与重复判断时保留 JSON 数字原文，包括大整数、高精度小数、负零和指数。同一行的重复规则只计一次。整行删除与字段操作互斥。`edits.keep` 以记录序号为键，附件下标从 0 开始。选中行的无效附件下标会触发 `RangeError`。取消或校验失败时，传入的编辑缓存保持原样。
- `verifyPrepared` 和 `verifyCompaction` 检查用量的继承范围与父会话标识。两者额外扫描最终输出，按保留记录顺序核对附件。未编辑的附件行按每块最多 1 MiB 比较原始字节，已编辑行逐条读取并核对保留的附件。附件不符会抛错。单独调用五参数的 `compareMedia` 只检查编辑缓存。
- `verifyCompaction(file, { edits: 'audit' })` 返回编辑副本 blob、报告 report、记录大小 sizes、逐项 checks 和汇总结论 equal。也支持 deep 或自定义 Edits。精简可能删除内容。equal 只说明选定检查通过。要求原件可还原时使用根入口的 CSAR1 归档，并保留源文件。

### 详情搜索

使用 `/audit` 的 `searchTrace(input, query, signal?)` 做一次搜索，返回命中行号。输入接受快照、带压缩扩展名的 File 或显式标明压缩方式的流。已有解压字节流可继续调用 `searchCompressed(chunks, query, signal?, batchBytes?)`，保留第四个参数以兼容既有调用，读取器自行分页。需要反复输入关键词时，调用 `await createTraceIndex(snapshot, { signal, maxBytes })`。两者按可展示字段分别做 Unicode 小写字面匹配，跳过推理和替换历史。同一行只命中一次，关键词可以跨输入页，不能跨字段。

```ts
import { createTraceIndex } from '@winrisef/codex-session/audit'

const index = await createTraceIndex(snapshot)
try {
  const { total, lines } = index.search('git status', { offset: 0, limit: 20 })
  console.log(total, lines)
} finally {
  index.dispose()
}
```

索引只读取一次，WASM 常驻小写字段和位置，默认 `strategy: 'trigram'`。字段内容达到 256 KiB 且有剩余预算时，额外按三字节片段筛选候选组，再逐字段精确匹配。查询不足三个 UTF-8 字节、没有足够索引空间或显式选择 `strategy: 'linear'` 时顺序扫描。默认预算 96 MiB，按实际字段分配，可用 maxBytes 调低或提高到 512 MiB，按内容、字段表和可选索引的逻辑字节数计。该预算不限制进程峰值。超过预算报 RESOURCE_LIMIT，适合改用单次搜索。offset 从零开始，limit 默认 100，最多 10,000，传 0 只返回总数。释放后查询报 DISPOSED。快照变化需重新建索引。

### 详情资源限制

分析器逐块读取输入，详情对象仍会随保留的记录、工具和消息数量增长。每个内部命令上限 64 MiB，包括提交给 Rust 的单会话工具和轨迹索引。工具结果与子调用关联限制为 200 万次，轨迹按每行 32 字节提交，最多输出 100 万节点。命令路径的花括号列表最多展开 256 项，展开后有 64 MiB 处理预算。精简预设和导出校验每批最多处理 2,048 行，分块编辑单行的上限为 512 MiB。回合内未配对消息有 64 MiB 预算。超出任务资源限制会返回 RESOURCE_LIMIT。需要全量文件统计时可使用独立的时间线接口。调用方应分别检查投影覆盖情况和导出检查结果。

## 统计与宿主接入

从源码运行 `npm run build` 时会生成 `audit/policy.js` 等共享规则。按[桌面部署](#桌面部署)整体部署同一构建。宿主负责输入授权、版本校验和展示，详见[接入指南](migration.md#sdk-与宿主的分工)。

- 根入口的 `timelineSnapshot(sourceId, analysis)` 将 `timeline.analyze` 或非空的 `follow.append` 结果转成与批量导入相同的 `{entry, report}`。报告提供可选的 `sessionId` 和 `parentId`，子线程兼容 `source.subagent.thread_spawn.parent_thread_id`。文件名、大小和修改时间由调用方提供。
- `/analytics` 的 `sessionCard({ key, file }, entry, report)` 汇总时间线卡片。文件目录规范化后为空（如只有空格或路径分隔符）时，主项目取步骤数最多的已知项目。并列时取最先达到最高计数的项目。`projectKeys` 包含默认筛选可选的已知文件项目和所有步骤项目。步骤缺少目录时回退到文件目录，明确给出空白或纯分隔符时保留 `UNKNOWN_PROJECT`。有已知项目的文件仍可按未知步骤筛选，每次查询的存储量只归入主项目。自定义 `project` 回调仅影响时间线索引，卡片和用量分组使用默认键。
- `/audit` 的 `usageBuckets(entry, card, catalog?)` 按本地日期、规范化项目、明确模型分别汇总。价格表由调用方提供。没有匹配价格、缺少累计依据、可能继承、用量冲突及不完整记录均不计价。分组只对有明确模型且有费率的已知步骤计价，超出步骤之和的未分配量不参与。用 `priceCoverage(rows)` 查看计价覆盖，用 `usageBreakdown(index, ids, filters)` 查询命中步骤。`collectionQuery(timeline, index)` 仅用于同一索引版本，数据变更后重新创建。内置分组使用默认项目及本地日期键。
- `analyzeDetail(input, {catalog})` 除原有的 result 与 coverage，还返回 commandStats、performanceMetrics、cost 和以步骤 sequence 为键的 inferredModels。仅当独立响应缺少明确模型、当前文件同 ID 的回合上下文只有一种型号、没有相反步骤证据且下一物理行是 compacted 时，才显示推断。回合上下文允许在响应之后出现。推断值与原始样本分离，不参与计价、筛选和归档校验。
- `commandStats.count` 统计可见命令数。`successful` 和 `failed` 按含可见命令的进程计数，完成算成功，失败和中断算失败，未知、等待与运行中均不计。关闭 Shell 解析时，命令数为零，结果按所有进程统计。
- `/analytics` 提供 tokenMetrics、chartSamples、commandRows、mergeFiles、filterFiles、indexTrace 和 matchEvents。已解析的补丁可直接读取 normalizedPatch，片段保留原 diff。
- `/audit` 与包根均导出 `conversationPages(decodeInput(file), pageBytes?, pageSize?)` 顺序返回可见对话片段及物理行号。首次迭代按需加载随包 WASM。默认每页 4 MiB 或 12 条，跳过超过 512 KiB 的行。每条最多展示 2048 个 UTF-16 单元并保留完整字符。调用方可随时终止迭代。
- `0.3.1` 按实际 `File` 对象隔离搜索索引。重复搜索时复用同一对象。重新选择的文件即使键、大小和修改时间都相同，也会重新建立索引。移除版本后，尚未结束的搜索可返回结果，但不会再写回已移除的索引。文件移动后搜索旧名只会匹配记录该旧名的行。
- 在 `/audit` 中用 `searchFile({file,query,mode},{key,cache,signal})` 搜索 messages、tools 或 files。key 使用目录内唯一键。默认不保留索引，可选传入同一目录的 `new SearchCache(bytes)`，支持 clear 和按 versionOf 生成的版本集合 prune。命中总数与每份最多 20 个物理行号分开返回。工具搜索跳过超过 1 MiB 的行。身份筛选使用 `/analytics` 的 matchesIdentity。
- 详情使用 `createTraceReader(file)`、`reader.search(query,signal)` 和 `reader.dispose()`，压缩数据流式查询，普通文件索引超出预算时回退扫描。取消一次查询会立即结束该次等待，其他查询仍可共用正在构建的索引。索引构建失败后可重试，释放读取器会同时停止建索引。用 `inspectEvent(file,event,signal?)` 按引用查看压缩或普通文件。读取引用期间可以取消并重试。同一事件的多处引用按顺序合并，普通输出和原文预览各限 262,144 个 UTF-16 码元，最多返回 100 个附件。超长 `compact` 记录的原文预览取前 256 KiB，舍弃结尾不完整的字符。
- 用 `exportCommands(file, commandSources(result.activity.tools))` 获取静态命令数组。`commandSources` 位于 `/analytics`，保留恢复嵌套脚本所需的前置记录。普通文件按引用读取，压缩文件顺序解压整份输入。命令导出和 `searchFile` 的 `files` 模式按需提取信息，均省去完整 JS 详情对象。
- 归档按需使用 `openSessionFile(file,signal?)` 创建解码快照。`/analytics` 中的 archiveEvents、filterArchive、editArchive、archiveSelection 与 `/audit` 中的 prepare、previewEdit、verifyPrepared 使用相同规则。取消 `prepare` 会保留上一次成功的编辑缓存。更换输入要丢弃旧计划和编辑缓存。原件导出与裁剪副本分别处理。
