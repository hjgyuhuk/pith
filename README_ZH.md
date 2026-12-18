# pith

[English](README.md) | 简体中文

基于通用 Tree-sitter CST 切块与 TypeSafe Jev 决策模型入口过滤（Ingress Filtering）的 Agent 代码脱水 MCP / CLI 单二进制工具。

`pith` 在代码进入主模型上下文**之前**完成无状态相关性过滤——零破坏 Prefix Cache、保留原始精确行号，并支持通过宿主原生 `read_file` 100% 无损召回。

## 工作原理

```text
read_smart(path, intent)
  ├─ [0] 短文件熔断（< 12KB && < 350 行）──► 直接返回带行号原文（0ms, $0）
  ├─ [1] Tree-sitter CST 递归切块（400+ 语言 + JSON/YAML/TOML）
  │      └─ 祖先面包屑（Class > Method / $.a.b.c）+ PIN 钉死导入 + 自适应块大小
  ├─ [2] Jev /v1/systemone 并发 noul 打分（限流并发池，单块瞬时失败优雅降级）
  └─ [3] 确定性脱水拼装 + 按得分输出预算保护（32KB / 48KB）
         └─ PIN / FULL  |  SKELETON（签名 + 面包屑 + 行号）  |  DROP（折叠符号列表）
```

### 脱水输出示例

```text
# src/auth/session.ts (typescript, 386 lines | kept 57/386 lines, 85% dehydrated)
# Recall omitted ranges with native read_file("src/auth/session.ts", start_line, end_line)
  1 | import { createHash, randomUUID } from "node:crypto";
  2 | import type { HttpResponse, Logger } from "./shared.ts";
// ... Lines 4-146 omitted (formatBanner1, formatBanner2, ..., +16 more) ...
148 | export class PaymentRetryOrchestrator {
149 |   buildIdempotencyKey(orderId: string, window: string): string {
150 |     return createHash("sha256").update(orderId + ":" + window).digest("hex");
151 |   }
152 | }
180 | export async function refreshToken(id: string) {  // [SKELETON Auth > refreshToken, L178-L210, score=0.52]
// ... Lines 212-386 omitted (buildAnalyticsTag1, buildAnalyticsTag2, ..., +12 more) ...
```

## MCP 工具与路由边界

| 工具 | 开销 | 适用场景 |
| --- | --- | --- |
| `read_outline` | 纯本地 / `$0` | 毫秒级浏览大文件符号目录与 `[Lstart-Lend]` 行号区间，配合 `read_file` 精准展开 |
| `read_smart` | Jev API（短文件 `$0`） | 按具体意图对超大源码或大 JSON/YAML/TOML 做语义脱水读取 |
| `search_smart` | Jev API（两级漏斗） | 不知道目标文件且 `grep` 搜不到字面关键词时的跨文件语义定位 |

> **原生工具边界**：小文件或已知精确行号走宿主原生 `read_file`；已知精确标识符或报错字面量走宿主原生 `grep` / `ripgrep`。

### 工具参数速查

- **`read_outline`**
  - `path`（`string`，必填）：相对工作区根目录的文件路径
  - `max_depth`（`number`，可选）：嵌套深度 `1..5`（默认：代码 `3`，JSON/YAML/TOML `2`）
- **`read_smart`**
  - `path`（`string`，必填）：相对工作区根目录的文件路径
  - `intent`（`string`，必填）：当前要排查/修改的具体意图
  - `threshold`（`"strict" | "balanced" | "wide"`，可选）：默认 `"balanced"`（`0.70 / 0.35`；`strict`：`0.80 / 0.50`；`wide`：`0.55 / 0.25`）
- **`search_smart`**
  - `intent`（`string`，必填）：要定位的业务逻辑、机制或现象
  - `scope`（`string`，可选）：子目录或 glob（如 `"src/auth/**"`）；大仓建议传入（超过 200 文件触发 Stage-1 护栏并动态下钻提示子目录分布）
  - `max_files`（`number`，可选）：最多返回文件数（默认 `5`，硬上限 `12`）

## 构建与独立二进制

需要 [Bun](https://bun.sh/)（`>= 1.2`）。

```bash
bun install
bun run typecheck   # TypeScript 严格类型检查
bun test            # 单元与 MCP 协议集成测试
bun run build       # 编译单二进制至 ./dist/pith
```

- `./dist/pith` 内嵌 Bun 运行时与 Tree-sitter 原生核心，可直接拷贝到任意目录独立运行，不依赖 `node_modules`。
- 各语言 Tree-sitter 语法解析器在首次使用时按需自动下载并缓存到本地。

## 环境变量

| 变量 | 说明 | 默认值 |
| --- | --- | --- |
| `PITH_API_KEY` | Jev API Bearer Token（兼容回退 `TYPESAFE_API_KEY`） | 必填（非短文件时） |
| `PITH_API_URL` | Jev System One 接口地址 | `https://api.typesafe.ai/v1/systemone` |
| `PITH_MODEL` | 决策模型名称 | `jev-latest` |
| `PITH_WORKSPACE` | 默认工作区根目录 | 当前工作目录 |
| `PITH_CONCURRENCY` | 并发打分数（`1..20`） | `15` |
| `PITH_MAX_CHUNK_CHARS` | 固定单块字符上限（不设置时按文件大小自适应 `2400..6400`） | 自适应 |
| `PITH_MAX_OUTPUT_CHARS` | 输出总字符预算上限（超限时按得分从低到高将 `FULL` 降级为 `SKELETON`） | `read_smart` 32000 / `search_smart` 48000 |
| `PITH_TIMEOUT_MS` | 单次 Jev 请求超时时间（毫秒） | `30000` |
| `PITH_CACHE_DIR` | 骨架缓存目录 | `~/.cache/pith` |

## 使用方式

### MCP (`stdio`) 配置示例

适用于 Claude Code、Cursor、Windsurf 等任意 MCP 宿主：

```json
{
  "mcpServers": {
    "pith": {
      "command": "/path/to/pith",
      "args": ["mcp", "--root", "/path/to/your/workspace"],
      "env": {
        "PITH_API_KEY": "your_jev_api_key"
      }
    }
  }
}
```

### CLI 直测

```bash
# 纯本地零 API 符号大纲
./dist/pith outline src/auth/session.ts --max-depth 3

# 单文件脱水读取
PITH_API_KEY=your_key ./dist/pith read src/auth/session.ts --intent "refresh token rotation" --threshold balanced

# 全库两级漏斗定位
PITH_API_KEY=your_key ./dist/pith search --intent "webhook signature verification" --scope "src/**" --max-files 5
```

## 开源协议

[MIT](LICENSE)
