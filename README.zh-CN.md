# Codex Session

[English](README.md) · [接口](docs/api.md) · [项目目标](GOALS.md) · [架构](docs/architecture.md) · [路线图](ROADMAP.md)

用 Rust 和 WebAssembly 在本地分析 Codex 会话。支持 Node.js 和桌面浏览器的模块 Worker。读取时跳过大段截图正文，按原始字节定位记录，并对新旧格式的 Token 用量进行配对。

**当前是本地预览版。** npm 包仍为私有配置，尚未发布。本项目由社区独立维护，与 OpenAI 无隶属关系。输入为调用方提供的、已解压的 UTF-8 JSONL。SDK 不枚举目录、不访问日志里的路径、不执行记录中的命令。

## 从源码运行

准备 rustup、Node.js 24、npm 11。仓库已指定 Rust 工具链和 WASM 编译目标，无需额外的绑定生成器。

```sh
npm ci
npm test
cargo run --locked --quiet --example summary < tests/fixtures/usage.jsonl
```

多文件可使用顶层异步生成器 `summarizeMany(files)`，默认同时处理两个输入，按完成顺序返回原下标和结果。需要串行处理时可设 `concurrency: 1`。参见[批量示例](docs/api.md#多文件处理)。

反复筛选同一批文件时，用 [`createSessionDatabase()`](docs/api.md#常驻多会话查询) 在 Worker 中保留摘要。按模型、工作目录或大小查询 Token 和存储分布，按页获取文件排名或步骤。清空、关闭 Worker 或刷新页面后需重新导入。

对宿主能够确认只追加的单个会话，可用 `createSessionTail()` 保留解析状态，再用 `tail.append(offset, suffix)` 传入新增字节。旧内容可能发生变化时须重建。参见[只追加会话接口](docs/api.md#只追加的活跃会话)。仓库中的 `examples/refresh.mjs` 演示如何由宿主按可靠的内容版本复用历史摘要。

默认 WASM 产物使用 SIMD128。面向不支持该特性的运行环境，可用 `CODEX_SESSION_SIMD=0 npm run build` 构建同接口的标量版本。

构建后，在仓库根目录下用 Node.js 的 ESM 模式运行下面的示例。包名会解析到本地构建产物。

```js
import { createReadStream } from 'node:fs'
import { createEngine } from '@winrisef/codex-session'

const engine = await createEngine()
try {
  const { tokenUsage } = await engine.summarize(createReadStream('tests/fixtures/usage.jsonl'))
  console.log(tokenUsage.steps.length, tokenUsage.total?.total) // 1 150
  console.log(tokenUsage.stepTotals.freshInput, tokenUsage.stepTotals.visibleOutput) // 100 20
} finally {
  engine.dispose()
}
```

浏览器模块 Worker 可直接使用同一入口，传入 File 或 Blob。手动部署时请将 `dist/` 中的所有 JS 模块放在同一目录，包括 `wasm.js` 和 `database.js`。默认从该目录加载 `session.wasm`，也可通过 `createEngine({ wasm })` 指定 URL、字节或已编译模块。

通过 `engine.scan(file)` 按批访问记录索引。每条记录的 `byteStart` 和 `byteEnd` 可直接用于原始文件切片。扫描与摘要各消费一次输入流。摘要保留步骤明细，受[资源限制](docs/api.md)约束。

当前还未接入博客页面，工具耗时、搜索、图片去重和归档写入都在后续计划中。详见[验收结果](docs/validation.md)、[迁移对照](docs/migration.md)和[贡献指南](CONTRIBUTING.md)。反馈问题时请仅使用合成样本。
