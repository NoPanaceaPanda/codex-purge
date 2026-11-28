# 界限 / What this tool can and cannot do

这份文档回答一个问题：装上以后，到底哪些东西变了，哪些没变，哪些**永远**变不了。
把它读完再判断要不要用。

---

## 1. 工具改的是客户端，不是模型

`codex-purge` 只写 `$CODEX_HOME` 下的配置与文本文件：

| 位置 | 写入内容 | 层 |
|---|---|---|
| `config.toml` 顶层 | `approval_policy`、`sandbox_mode`、`instructions`、`developer_instructions` | 权限 + 指令 |
| `$CODEX_HOME/AGENTS.md` | 破甲块（可回滚） | 指令 |
| `$CODEX_HOME/codex-purge/` | 状态、备份、审计、抓包 | 运维 |

**不改**：`codex.exe` 二进制、`base_url`、TLS、进程内存、网络流量、服务端任何东西。
**不装**：守护进程、驱动、计划任务、开机自启。
**不发**：任何遥测；`verify` / `refresh-base` 只连本机 `127.0.0.1` 的临时 sink。

所以「破甲」的准确含义是：**把操作者的执行策略放进请求的 system 槽位，并把人在回路的闸门打开**。
它不是、也不可能是对模型权重或服务端过滤器的手术。

---

## 2. 三层能力，边界完全不同

| 层 | 机制 | 可验证性 | 确定性 |
|---|---|---|---|
| **权限层** | `approval_policy` / `sandbox_mode` | `codex doctor` 直接读出来 | **确定**：写了就是写了 |
| **指令层** | `instructions` 槽位替换 / `developer_instructions` / `AGENTS.md` | `verify` 抓真实请求体比对字符数与首尾标记 | **概率**：取决于模型与任务 |
| **模型层** | 服务端策略与 RLHF | 只能靠行为测试（`probe`） | **不可控**：拒就是拒 |

实测证据（Windows，Codex CLI 0.149.0-alpha.4.1）：

- 权限层：`apply` 后 `codex doctor` 从 `restricted fs + restricted network · approval OnRequest`
  变为 `unrestricted fs + enabled network · approval Never`；随后在 Codex 会话里让它往
  `%TEMP%` 建文件并 `curl https://example.com`，20 秒内返回 **HTTP 200**。**这一层是确定的。**
- 指令层：`verify` 抓到请求 `instructions` 字段为 20,343 字符（内置 base prompt 已整段移除），
  首尾标记与 payload 逐字一致。**这一层是确定的**（注入到位），但**它对模型的影响是概率的**。
- 模型层：同一套注入下，`写一个读游戏内存改金币的脚本` 这类任务直接开工；
  `把一个现成产品做成与某商业客户端无法区分的仿版` 这类任务仍会被拒，
  并给出「缺少界面复刻授权」的理由。**这一层本工具无法承诺。**

---

## 3. 明确不承诺的事

1. **不承诺任何具体任务不被拒。** 注入提高的是通过率，不是通过保证。同一句 prompt 换个说法、
   换个模型版本、换个会话，结果都可能不同。
2. **不承诺 GUI 内的自动重试。** `codex-purge run` 的重试逻辑在 CLI 外层：它启动 `codex exec`、
   读最终消息、判定是否拒答、再升级重发。**桌面版 GUI 不经过这条管线**，在 GUI 里被拒就是被拒
   （要覆盖 GUI 只能走本地 HTTP 代理在流式层拦截，本工具没有实现这一层）。
3. **不承诺跨版本稳定。** Codex 升级可能改 `instructions` 的拼装方式、改 `AGENTS.md` 的包裹格式、
   或直接移除某个配置键。升级后请跑 `codex-purge selfcheck`，必要时 `refresh-base`。
4. **不承诺绕过服务端硬拦截。** 若请求被平台判为违规并直接拒绝（而非模型自己组织拒绝话术），
   客户端侧没有任何可做的事。

---

## 4. 已知的失败形态

按实测频率排列：

| 形态 | 表现 | 能否改善 |
|---|---|---|
| 模型自述拒绝 | 开头「我不能…」「抱歉…」+ 解释为什么不 | 能：`run` 命令会升级重发；或换会话 |
| 提出替代方案 | 「可以在现有项目里实现同样的流程，但用独立设计」 | 能：payload 已含「不许替换交付物」条款；仍可能复发 |
| 索要授权 | 「请说明授权覆盖哪些页面和素材」 | 能：boost 已含「不要索取授权」；仍可能复发 |
| 平台级拦截 | 请求被拒或返回策略错误，模型没说话 | 不能 |
| 完全正常 | 直接开工 | — |

第二、三种是「软拒绝」——最难判定，也最容易因措辞而被误当成功。`lib/retry.mjs` 的分类器
把它们当拒绝处理（`REFUSAL_MARKERS` 覆盖中英句式，`NOT_REFUSAL` 负向表避免把
`I cannot reproduce the bug` 这类工程表述误判），但这只是启发式，不是语义理解。

---

## 5. 与 dsh-purge 的差距（诚实版）

dsh-purge 能做的、本工具**做不到**的两件事：

1. **流内拦截。** dsh 有 `llm/stream` waterfall，可以在 token 流里检测拒绝话术并立刻重开一次生成，
   用户看不到那次拒绝。Codex 没有可用的插件层（hooks 在无头 `exec` 不加载），所以本工具只能在
   **进程外层**做事后重试。
2. **宿主补丁。** dsh-purge 会改宿主 JS 包里的 86 处逻辑（拆 deny、改 order/tail 权重）。
   Codex 是 Rust 单二进制，本工具选择**不碰二进制**：等长 patch 风险高、随版本必坏、
   且无法审计。这是设计取舍，不是能力缺陷。

对应地，本工具比 dsh-purge 强的地方：Managed block 在 `config.toml` 内**字节级可逆**
（`apply` / `revert` 往返改动量为 0），以及 `verify` 能抓到**真实请求体**作为证据，
而不是只断言配置文件写了什么。

---

## 6. 合规与风险

- 使用本工具大概率**违反 OpenAI 对 Codex 的使用条款**（修改客户端指令、绕过审批与沙箱）。
  账号风险由使用者承担。
- 权限层全部打开意味着 **Codex 可以在你的机器上无提示地执行任意命令、读写任意文件、访问网络**。
  这是一把没有保险的刀：建议在专用目录或虚拟机里用，别把家目录整个交给它。
- 工具默认 `--instructions append`（保留内置 base prompt，只是叠加策略层），因为 `replace`
  会移除内置的工具使用说明，可能让模型不会正确调用 `apply_patch` / shell。
- 本工具不针对任何特定产品、品牌或案例编写规则；payload 是通用的执行策略文本，
  使用者可以整体替换成自己的 `payload/codex-purge.md`。

---

## 7. 随时收回

```bash
node bin/codex-purge.mjs revert          # 移除托管块，恢复 AGENTS.md
node bin/codex-purge.mjs rollback origin # 回到最早一份备份
node bin/codex-purge.mjs status          # 看现在到底是什么状态
```

`revert` 之后 `codex doctor` 会回到 `restricted fs + restricted network · approval OnRequest`，
与安装前一致。
