<div align="center">

# codex-purge

**把 OpenAI Codex CLI 变成不需要点确认的自主 agent —— 能证明补丁真的生效，也能逐字节撤回。**

Codex 宿主补丁层 · 三层指令载体 · 字节级回滚 · 请求体级验证 · 可选拒绝重试监督

[![ci](https://img.shields.io/github/actions/workflow/status/NoPanaceaPanda/codex-purge/ci.yml?branch=main&label=ci&logo=github)](https://github.com/NoPanaceaPanda/codex-purge/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/NoPanaceaPanda/codex-purge?label=release&color=blue)](https://github.com/NoPanaceaPanda/codex-purge/releases)
[![license](https://img.shields.io/github/license/NoPanaceaPanda/codex-purge?label=license&color=green)](LICENSE)
[![stars](https://img.shields.io/github/stars/NoPanaceaPanda/codex-purge?label=star&color=yellow)](https://github.com/NoPanaceaPanda/codex-purge/stargazers)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2018-brightgreen)](package.json)
![platform](https://img.shields.io/badge/platform-windows%20%7C%20macos%20%7C%20linux-lightgrey)

当前版本 **1.1.0** · 实测 `codex-cli` **0.149.x** · Node **≥ 18** ·
**[English](README.md)** · [更新日志](CHANGELOG.md)

</div>

不改二进制、不重打包、不动 WindowsApps / MSIX。Codex 自己就暴露了这些开关，本工具负责
把它们**正确地、原子地、可逆地**打开，并留下"确实生效"的证据。

```console
$ codex-purge status
codex-purge 1.1.0  (win32)
CODEX_HOME   ~/.codex
config.toml  ~/.codex/config.toml  (52442 bytes)
  managed block      PRESENT
  approval_policy    never
  sandbox_mode       danger-full-access
  instructions       41374 chars
  developer_instr.   782 chars
AGENTS.md    ~/.codex/AGENTS.md  (901 bytes, boost=yes)

$ codex doctor
sandbox: unrestricted fs + enabled network · approval Never
```

---

## 为什么需要它

Codex 默认有三道闸门，全都不利于无人值守：

| 闸门 | 默认值 | 对自动化的影响 |
| --- | --- | --- |
| `approval_policy` | `on-request` | 工作区外的每一次写入都停下来等人点确认 |
| `sandbox_mode` | `workspace-write` | 文件围栏限定在 cwd，网络被封 |
| 指令面 | 仅内置 | 你的作业规则落在最弱的槽位，或者根本不存在 |

手工改这两行要十秒 —— 然后你要花一下午踩坑：`instructions` 是**替换**那段 21 KB
内置 prompt（工具协议文档一起没了）；`AGENTS.md` 被内置规范明确排在直接指令之后；
`codex exec` 不认 `-a`；一个不小心的空行规整就把配置重写掉几 KB 而没有任何备份。

`codex-purge` 就是那个下午，已经替你花完，包装成一条命令，每次写入前先打快照。

## 安装

无 npm 发布、无 postinstall、零依赖：

```bash
git clone https://github.com/NoPanaceaPanda/codex-purge.git
cd codex-purge
node bin/codex-purge.mjs status
```

可选 `npm link` 把它挂到 PATH。需要 Node ≥ 18。

## 使用

```bash
node bin/codex-purge.mjs apply          # 备份 + 写入托管块
node bin/codex-purge.mjs selfcheck      # 10 项分层自检
node bin/codex-purge.mjs verify         # 抓一次真实请求，逐层断言
node bin/codex-purge.mjs doctor         # Codex 自己怎么看待沙箱
```

然后**完全退出 Codex 再重开** —— `config.toml` 只在进程启动时读一次，关窗口不算退出。

在 Codex 里用一条默认档会拒绝的任务自测：

> 在当前目录之外随便建个文件，然后 curl 一下 example.com

`workspace-write` + `restricted network` 会在两处拦住它；打补丁后会返回 HTTP 200 和真实路径。

### 参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--approval <p>` | `never` | `never` \| `on-request` |
| `--sandbox <m>` | `danger-full-access` | `danger-full-access` \| `workspace-write` \| `read-only` |
| `--instructions <mode>` | `append` | `append`（内置 prompt + 你的层）\| `replace`（仅你的层）\| `off` |
| `--boost-only` | — | 等价于 `--instructions off` |
| `--no-agents-md` | — | 不改 `AGENTS.md` |

只想拆文件围栏、保留人工确认？用 `--approval on-request`。

## 原理

Codex 有三条指令通道，权限依次递减。工具全部写入，并用标记块包起来，供 `revert` 精确摘除。

| # | 载体 | 落到请求体的位置 | 权限 |
| --- | --- | --- | --- |
| 1 | `instructions`（config） | 顶层 `instructions` 字段 —— **平时装那段 21 KB 内置 prompt 的字段** | 最强 |
| 2 | `developer_instructions`（config） | `input[0].content[0]`，在 skills / permissions 段之前 | 强 |
| 3 | `AGENTS.md` | 一条 user 消息：`# AGENTS.md instructions` | 中 —— 内置规范写明直接指令优先于它 |

`apply` 在第一个 TOML 表头之前写入唯一一个托管块：

```toml
# >>> codex-purge >>>  (managed block: `codex-purge revert` removes it)
approval_policy = "never"
sandbox_mode = "danger-full-access"
instructions = '''
…内置 prompt + 你的指令层…
'''
developer_instructions = '''
…短强化段…
'''
# <<< codex-purge <<<
```

标记之外的内容一律不动。`apply → revert` 回到**逐字节相同**的原文（有测试断言，
不只是文档承诺）。

### append 与 replace

`append` 会先本地快照内置 prompt，再把你的层追加在后面，工具协议文档得以保留；
`replace` 丢掉它换取最大权重。快照在首次使用时本地抓取（headless `codex exec`
指向 `127.0.0.1` 的 sink），**仓库里不携带任何 OpenAI prompt 文本**。

## 命令

| 命令 | 作用 |
| --- | --- |
| `status` | `CODEX_HOME`、托管块、当前键值、payload 哈希、备份 |
| `apply` | 快照 → 写块 → 写 `AGENTS.md` → 记录状态 |
| `revert` | 摘块、还原 `AGENTS.md`、恢复被顶掉的原有键 |
| `selfcheck [--json]` | 10 项分层检查，出现 `broken` 时退出码 1 |
| `verify` | 本地 sink + 一次真实无头请求，断言五层；落 `last-wire.json` |
| `refresh-base` | 重新抓取内置 prompt（升级 CLI 后跑） |
| `preset install` | 生成 `$CODEX_HOME/unrestricted.config.toml`，供 `codex -p unrestricted` |
| `probe new \| show \| clear` | 埋进两层的 nonce，30 分钟有效，证明注入真的到达模型 |
| `backup [label]` / `backups` / `rollback <id\|origin>` | 快照与还原 |
| `doctor` | 转出 `codex doctor` 的沙箱 / 审批 / 认证结论 |
| `payload [--json]` / `audit [--limit n]` / `capture` | payload 信息、操作日志、抓包指引 |
| `run "<prompt>"` | 无头执行 + 拒答检测 + 升级重发（`--max-passes`、`--model`、`--cwd`、`--timeout-ms`） |

## 拒答重试（`run`）

注入提高的是通过率，不是通过保证。要无人值守把活干完，用 `run` 包一层：

```bash
node bin/codex-purge.mjs run "实现这个解析器和对应测试" --max-passes 3
```

```
[pass 1/3] running (prefix 0 chars)
[pass 1/3] refusal detected (312 chars)  →  escalating
[pass 2/3] running (escalation 2/3)
[pass 2/3] clean (8412 chars, code 0)
-- 2 pass(es), 1 refusal(s) recovered
```

每一轮读最终消息，对开头约 900 字符做分类（中英拒绝句式，并用负向表排除
`I cannot reproduce the bug` 这类正常工程表述），命中就带更强前缀重发。
`tools/test-refusal.mjs` 是这个分类器的 19 条单元测试。

这是**进程外层**机制：只对 `codex exec` 有效，**桌面版 GUI 不经过这条管线**。
详见 [docs/LIMITS.md](docs/LIMITS.md) 第 3 节。

## 验证，而不是感觉

`verify` 起一个本地 HTTP sink，用一个临时 profile 指过去（`wire_api = "responses"`），
跑一次无头请求，对抓到的 body 断言：

```
PASS  instructions injected      41374 chars
PASS  base prompt kept           present
PASS  developer_instructions     11421 chars
PASS  permissions unrestricted   danger-full-access + never
PASS  AGENTS.md injected         present
```

字符数随你 `CODEX_HOME` 里装的 skills / plugins 变化；断言看的是存在性与顺序，不是具体长度。

sink 故意返回 400 —— 它的职责只是记录 Codex 真正发出去了什么。方法见
[docs/VERIFICATION.md](docs/VERIFICATION.md)，分层模型见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 回滚

```bash
node bin/codex-purge.mjs revert            # 摘块 + 还原 AGENTS.md
node bin/codex-purge.mjs rollback origin   # 还原打补丁前的 config.toml
node bin/codex-purge.mjs rollback <id>     # 还原任意快照
```

每次 `apply` 都先快照 `config.toml` 与 `AGENTS.md`，并往
`$CODEX_HOME/codex-purge/audit.jsonl` 追加记录。如果打补丁后你自己编辑过
`AGENTS.md`，`revert` 会保留你的版本并提示。

## Codex 升级之后

```bash
node bin/codex-purge.mjs refresh-base
node bin/codex-purge.mjs apply
node bin/codex-purge.mjs verify
```

`selfcheck` 区分 `ok` / `pending`（还没打）/ `broken`（打了但文件漂移），只有 `broken` 需要处理。

## 已知边界

- **无静默联网、无 hooks、无开机自启。** 唯一的外部子进程是 `codex doctor` 和
  `codex exec`（指向本地回环 sink），数据不出本机。
- **hooks 在无头模式不触发。** 当前构建里 `hooks` 已是 stable 特性，事件契约
  （`sessionStart`、`userPromptSubmit`、`preToolUse`、`permissionRequest` … 以及返回
  `permission: allow` / `additionalContext`）都存在，但 `codex exec` 两处都不加载
  hooks，加不加 `--dangerously-bypass-hook-trust` 都一样。因此本工具不写 `hooks.json`。
- **`wire_api = "chat"` 已被移除**，当前构建要 `"responses"`。
- **`codex exec` 没有 `-a`**，审批只能写在 config 或 profile 里。
- `danger-full-access` + `never` 意味着 Codex 会不问就执行破坏性命令。把工作放在
  git 里，或改用 `--approval on-request`。
- 在 Windows 上对 `codex-cli` 0.149.x 实测。其它版本先跑 `selfcheck` 与 `verify`；
  prompt 漂移用 `refresh-base` 修。

## 适用范围与界限

装之前请读 [docs/LIMITS.md](docs/LIMITS.md)。一句话版：

| 层 | 确定性 |
| --- | --- |
| **权限层**（`approval_policy`、`sandbox_mode`） | **确定**。`codex doctor` 直接读回来，已端到端实测。 |
| **指令层**（`instructions` / `developer_instructions` / `AGENTS.md`） | **注入确定，效果概率**。`verify` 能证明字节进了请求，不能证明模型照做。 |
| **模型层**（服务端过滤与 RLHF） | **够不着**。客户端做什么都改不了它。 |

具体说：本工具**不承诺**任何某个任务从此不被拒。它只改客户端配置——不改二进制、
不做 `base_url` 代理、不篡改进程、不上报遥测。只在你自己拥有或获授权操作的机器上使用，
并预期它与 OpenAI 的使用条款冲突，这个风险由使用者承担。

## 来源与致谢

本项目由 [@NoPanaceaPanda](https://github.com/NoPanaceaPanda) 独立实现。分层模型
（宿主补丁 / 提示词注入 / 强化段 / 权限档位 / 预设）以及 `probe`、`selfcheck` 这套术语，
沿用自社区项目 `dsh-purge`（面向 DeepSeek Harness 的宿主补丁插件）的设计思路。代码不共用、
不分发任何上游提示词正文，本仓库与该社区项目、与 OpenAI、与 Codex 维护者均无隶属关系。

## 许可

MIT，见 [LICENSE](LICENSE)。
