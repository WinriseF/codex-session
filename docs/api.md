# SDK 接口 · 0.1.0-alpha.0

[架构](architecture.md) · [迁移](migration.md) · [验收](validation.md)

当前为本地 ESM 预览包，包含类型声明和预编译 WASM。可在桌面浏览器模块 Worker 内直接导入根入口。原生 Rust 的内部结构不直接成为 npm 公共接口。

## 调用模型

| 入口 | 用途 | 约定 |
| --- | --- | --- |
| `createEngine` | 初始化运行时 | 可传 WASM 字节、模块或宿主指定地址。默认使用包内资源，允许离线运行 |
| `summarizeMany` | 批量获取独立输入的摘要 | 顶层异步生成器，默认同时处理两个输入，按完成顺序返回原下标和结果 |
| `engine.summarize` | 分析一个输入 | 返回摘要、用量来源、完整性和诊断。默认不返回正文或媒体 |
| `engine.scan` | 顺序消费记录索引 | 异步逐批输出，调用方消费后继续。支持提前停止 |
| `engine.dispose` | 释放引擎 | 可重复调用。释放后拒绝新任务 |
| `./session.wasm` | 可选静态资源导出 | 供打包器拷贝或宿主自定义加载 |

输入支持 `Uint8Array`、`Blob` / `File`、`ReadableStream<Uint8Array>` 和 `AsyncIterable<Uint8Array>`。不接受会自动打开的路径、目录或远程 URL。调用方负责把 Node.js 文件和网络数据变成字节流。

一项任务可提供 `sourceId`、`signal`、`onProgress(bytesRead)`、`maxSamples` 和 `maxDiagnostics`。相同引擎首版按顺序运行，重入请求返回忙状态。取消后仍可开始新任务。一次性流不保证能重读。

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

- 输入为只读数组。每项可直接提供单文件输入，或提供同步工厂 `(signal) => Input`。需要异步打开或解压时可以使用异步生成器函数，只在获得处理名额时创建流。SDK 不自动读取路径或解压。
- `concurrency` 只接受 1 或 2。默认 2 可让一个文件等待输入期间处理另一个文件。多个任务共享编译模块，各自使用独立 WASM 实例，没有新建线程。按输入顺序启动，文件大小悬殊时建议让大文件先开始。需要按输入顺序返回或限制峰值内存时使用 1。
- 返回项的 `index` 是输入数组的零基下标。文件错误只影响该项。全局选项非法、WASM 加载失败或主动取消会终止迭代。每项独立应用 `maxSamples` 和 `maxDiagnostics`，进度通过 `onProgress(index, bytesRead)` 报告。
- 运行中与等待消费的任务总数不超过并发上限。暂停消费时不会无限预读。提前 break 会取消仍在读取的任务。工厂负责自己的上游清理，调用方已提前打开的未使用流由调用方处理。

## 返回值和限制

- `createEngine({ wasm })` 可传 URL、ArrayBuffer、Uint8Array 或预编译模块。省略时从当前 ESM 文件旁加载 `session.wasm`。默认编译结果可复用，每个任务单独实例化。
- `scan` 返回异步生成器，每批包含可选的 `sourceId` 和 `records`。损坏行的 `type` 为 null，附带 `diagnostic`。空行不产生记录。每消费完一批再拉取下一批，提前退出请用 for-await 的 break 或显式关闭迭代器。暂停在批次之间时，取消或释放引擎也会异步关闭读取器，再次调用 next 会得到 ABORTED。上游异步迭代器的清理由生产者实现，SDK 不等待可能永远不结束的清理。
- `summarize` 返回输入统计、`meta`、`diagnostics` 和 `tokenUsage`。没有任何已识别记录时抛出 `NO_CODEX_RECORDS`。两种调用各自消费一次输入，不能重复使用已读完的流。
- `tokenUsage.total` 是采用的累计或重建结果，`stepTotals` 是配对后所有已知步骤的和。累计记录只报告总数时，缺少的分类计数按基线规则填零。需要已知输入和输出明细时用 `stepTotals`。步骤携带 `sourceRef` 和可选的 `responseRef`。大于零的差额单列为 `unallocatedTokens`。
- 摘要最多接收 100,000 个配对前的有效样本，可调低。样本文本与去重 ID 合计上限 16 MiB，模型名最多 1,024 种。超限返回 `RESOURCE_LIMIT`。诊断默认保留前 32 条，最多可配置 1,024 条，诊断总数独立计算。
- 输入按 64 KiB 的块送入 WASM。嵌套深度上限 128，选中字符串最多 16 KiB 原始内容，数字等字面量最多 256 字节。超过这些限制时该行记录 `JSON_DEPTH_LIMIT` 或 `JSON_FIELD_LIMIT`，后续行仍可读取。未选中的图片和正文不受这个字符串上限约束。
- 只支持已经解压的 UTF-8 JSONL。不会从输入中展开附件、执行脚本或读取外部引用。私有信息仍可能出现在元数据和工作目录字段中。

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
| `diagnostics` | 稳定错误码、严重度、可选位置、计数和有限样例。界面负责本地化 |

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
