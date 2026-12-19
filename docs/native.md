# 原生 Rust 读取

`codex-session-native` 是 SDK 工作区内的 Rust 库。它与 npm 包共用读取器、用量对账、时间线和工具执行关联。它不要求 Node、浏览器或 WebAssembly。现有 npm 入口继续使用 WASM。这个库尚未单独发布，也不安装 Node 原生扩展。

如果应用与 SDK 仓库位于同一父目录，可以在应用的 Cargo.toml 引入本地依赖。只读摘要和基础时间线可以省略 `features`。需要完整脚本分析时选 `scripts`，还需要 Shell 命令分析时选 `shell`。

```toml
[dependencies]
codex-session-native = { path = "../codex-session/crates/session-native", features = ["shell"] }
```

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
let mut snapshot = timeline.into_snapshot("sample".into())?;
assert_eq!(snapshot.samples().count(), 1);
assert_eq!(snapshot.samples().count(), 0);
# Ok::<(), codex_session_native::Error>(())
```

只需多会话统计时，`TimelineAnalysis::into_snapshot` 接收调用方给出的文件 ID，消耗完整分析结果并返回紧凑快照。`header` 和 `report` 可独立序列化。`samples()` 按步骤、`timings()` 按回合分别向前读取，读完后再次调用不会从头开始。快照不带执行列表、原始记录或来源位置。要查看这些证据，先从完整分析结果取出所需字段。

- `Compression::Plain`、`Gzip`、`Zstd` 采用相同的解压位置语义。Zstd 采用与浏览器相同的 8 MiB 最大窗口。物理输入大小为 `source_bytes` 或 `size_bytes`，原文位置均相对解压字节。
- `Options` 控制步骤上限、诊断样例数和解压字节上限。摘要可选 `inspection`。压缩输入默认通过有界通道复用三个 128 KiB 缓冲区，解码期间可能预读。同步输入或需要限制预读时设 `read_ahead: false`。
- `summarize_with` 和 `ActivityReader::analyze_with` 向回调提供按页进度，回调返回 `ControlFlow::Break(())` 时停止，正在阻塞的读取仍需要由宿主解除。出错和中止均不发布部分结果。
- `Tools::Opaque` 等价于时间线的 `decodeExec: false`。`Tools::Literals` 只展开能完整静态确认的字面量调用。启用 Cargo 可选特性 `scripts` 后，`Tools::Static` 成为默认值，非字面量脚本由 Oxc 提供语法树，调用同一 Rust 静态解释器。脚本最多 262,144 个 UTF-16 码元。进入原生递归语法解析前，ASCII 标点和可连续使用的前缀与运算关键字合计最多 8,192 个，字符串内部也保守计数。无法确认的脚本保留外层调用并计入 `opaqueExecs`。明确时区的标准时间戳由 Rust 解析，非标准时间可通过 `fallback` 指定解释，默认保留未知值。

启用 `scripts` 时，`detail::DetailReader` 还提供详情。它在同一遍读取中生成元数据、工具图、请求关联、进程、文件证据和消息轨迹。`Detail::page` 依次取出工具、请求、进程和轨迹。页内使用从 1 开始的记录编号，`Detail::location` 返回解压后字节位置。跨记录辅助函数的参数保留在 `resolved`，特殊值由路径和标记表示。轨迹页的 `stored` 字段提供对应的键。首次出现时使用子调用 ID，重复键在末尾追加 `#` 和从 1 开始的记录编号。单条入选正文上限默认 64 MiB，最多 512 MiB，跳过的历史快照可以更大。`DetailReader::analyze_with` 支持进度和取消。

启用 `shell` 会同时启用 `scripts`。构建时需要 C 编译器，运行时无需 Node。`DetailReader` 默认启用 Bash、PowerShell 和 CMD 语法，可将 `shell` 设置为 false 关闭。`Detail::shell` 保存与原始进程逐条对应的分析结果和额外诊断，可直接序列化。文件证据在过滤隐藏命令之前统计。单独分析命令时可用 `shell::analyze`，它保留全部命令。原生语法入口限制每段脚本最多 4,194,304 个 UTF-16 码元、100 万个语法节点和 25 万个命令节点，语法分析还有 50 万次进度回调的工作上限，超限返回 `RESOURCE_LIMIT`。SDK 使用 Tree-sitter 0.26.12，按 UTF-16 位置输出命令范围。

详情页在解析线程中共享文本。需要跨线程显示时，可以在解析线程内按页提取所需字段或序列化，再发送给界面线程。下面的例子展示从同一份输入读取命令和来源位置，示例中的命令只作为字符串处理。

```rust
# #[cfg(feature = "shell")]
# {
use codex_session_native::{Compression, detail::{DetailReader, Page}};

let data = br#"{"type":"turn_context","payload":{"turn_id":"one"}}
{"type":"response_item","payload":{"type":"function_call","name":"exec_command","call_id":"x","arguments":"{\"cmd\":\"git status\",\"shell\":\"bash\"}"}}"#;
let mut detail = DetailReader::default().analyze(&data[..], Compression::Plain)?;
assert_eq!(detail.location(2).unwrap().line, 2);
let mut processes = 0;
while let Some(page) = detail.page() {
    if let Page::Processes(batch) = page {
        processes += batch.len();
    }
}
assert_eq!(processes, 1);
assert_eq!(detail.files.command_stats.count, 1);
assert_eq!(detail.shell.unwrap().analyses.len(), processes);
# }
# Ok::<(), codex_session_native::Error>(())
```

浏览器文件选择、Worker 调度与前端对象仍由 npm 入口提供。Oxc 和 Acorn 可能对边缘语法作出不同判断，特别是非标准语法和超出复杂度限制的脚本。

## 本地核对

在 SDK 目录运行 `npm run build`，再运行 `npm run test:native:real -- <目录> 3`。脚本只读显式传入的测试目录，要求其中有至少一个 1 GiB 的 rollout。不要在运行中替换、截断或重新压缩文件。追加时只读取本轮开始时的原有字节数。脚本不会写入会话正文。

对照程序在独立进程中交替运行 release 原生库和 Node SDK，覆盖 `summary`、`opaque`、`timeline`、`snapshot`、`detail` 和 `shell` 六种模式。摘要逐文件核对所有公开字段，时间线分别关闭和启用复杂脚本解析，按相同解码策略逐文件核对执行、回合、步骤和覆盖范围。快照依次对照文件头、导入报告、全部步骤和回合。详情对照使用两端的分页结果，包含原文范围、工具、步骤、进程、文件证据、轨迹和恢复出的参数，另行核对 `files.command_stats`。分别验证关闭与开启 Shell 语法的结果，开启时逐进程比较命令、语法诊断和文件操作，不包含最后的 JS 对象关联与排序。计时含打开、解压、解析与结果构建，不含对照摘要计算。峰值常驻内存包含进程运行时及验证开销。在 macOS 使用 `/usr/bin/time -l`，Linux 使用 GNU time。数据结果只保留在进程内。
