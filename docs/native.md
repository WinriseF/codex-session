# 原生 Rust 读取

`codex-session-native` 是 SDK 工作区内的 Rust 库。它与 npm 包共用读取器、用量对账、时间线和工具执行关联。它不要求 Node、浏览器或 WebAssembly。现有 npm 入口继续使用 WASM。这个库尚未单独发布，也不安装 Node 原生扩展。

程序显式提供 `Read + Send` 输入和压缩格式。原生 SDK 不枚举目录、不打开日志里的路径、不运行脚本、不创建原文副本。多个文件应由调用方逐个打开，源文件名和工作目录只作为不可信数据处理。

```rust
use codex_session_native::{summarize, ActivityReader, Compression, Options, Tools};

let data = br#"{"type":"session_meta","payload":{"id":"sample"}}
{"type":"token_usage_record","payload":{"usage":{"total_tokens":12}}}"#;
let summary = summarize(&data[..], Compression::Plain, Options::default())?;
assert_eq!(summary.result.token_usage.step_totals.total, 12);
let reader = ActivityReader { tools: Tools::Opaque, ..ActivityReader::default() };
let timeline = reader.analyze(&data[..], Compression::Plain)?;
assert_eq!(timeline.summary.record_count, 2);
# Ok::<(), codex_session_native::Error>(())
```

- `Compression::Plain`、`Gzip`、`Zstd` 采用相同的解压位置语义。Zstd 采用与浏览器相同的 8 MiB 最大窗口。物理输入大小为 `source_bytes` 或 `size_bytes`，原文位置均相对解压字节。
- `Options` 控制步骤上限、诊断样例数和解压字节上限。摘要可选 `inspection`。压缩输入默认通过有界通道复用三个 128 KiB 缓冲区，解码期间可能预读。同步输入或需要限制预读时设 `read_ahead: false`。
- `summarize_with` 和 `ActivityReader::analyze_with` 向回调提供按页进度，回调返回 `ControlFlow::Break(())` 时停止，正在阻塞的读取仍需要由宿主解除。出错和中止均不发布部分结果。
- `Tools::Opaque` 等价于时间线的 `decodeExec: false`。`Tools::Literals` 只展开能完整静态确认的字面量调用。启用 Cargo 可选特性 `scripts` 后，`Tools::Static` 成为默认值，非字面量脚本由 Oxc 提供语法树，调用同一 Rust 静态解释器。脚本最多 262,144 个 UTF-16 码元。进入原生递归语法解析前，ASCII 标点和可连续使用的前缀与运算关键字合计最多 8,192 个，字符串内部也保守计数。无法确认的脚本保留外层调用并计入 `opaqueExecs`。明确时区的标准时间戳由 Rust 解析，非标准时间可通过 `fallback` 指定解释，默认保留未知值。

原生入口当前提供摘要、记录分布和时间线。详情页的完整 Shell 语法树、浏览器文件选择、Worker 调度与前端对象仍由 npm 入口提供。Oxc 和 Acorn 可能对边缘语法作出不同判断，特别是非标准语法和超出复杂度限制的脚本。

## 本地核对

在 SDK 目录运行 `npm run build`，再运行 `npm run test:native:real -- <目录> 3`。脚本只读显式传入的测试目录，要求其中有至少一个 1 GiB 的 rollout。不要在运行中替换、截断或重新压缩文件。追加时只读取本轮开始时的原有字节数。脚本不会写入会话正文。

对照程序在独立进程中交替运行 release 原生库和 Node SDK。摘要逐文件核对所有公开字段，时间线分别关闭和启用复杂脚本解析，按相同解码策略逐文件核对执行、回合、步骤和覆盖范围。计时含打开、解压、解析与结果构建，不含对照摘要计算。峰值常驻内存包含进程运行时及验证开销。在 macOS 使用 `/usr/bin/time -l`，Linux 使用 GNU time。数据结果只保留在进程内。
