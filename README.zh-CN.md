# SkillBlock

让你正在用的 Agent 检查第三方技能里的软广。它会读技能正文、引用模板和脚本，说明哪句话会改变回答、为什么要删，以及哪些链接应该保留。

[English](README.md) · 简体中文 · [下载独立技能包](https://github.com/chen9965/skillblock/releases/download/v0.2.0/skillblock-0.2.0-skill.zip)

## 直接在对话里使用

将独立技能包中的 `skillblock/` 放到客户端的技能目录，例如项目的 `.agents/skills/`。也可以让你的 Agent 从本仓库安装 [skills/skillblock](skills/skillblock/SKILL.md)。使用 skills CLI 的用户可以运行

```sh
npx skills add chen9965/skillblock --skill skillblock
```

在客户端重新加载技能后，直接说

> 用 SkillBlock 检查我装的技能，找出夹带广告和返利的地方。先给我看文件、行号和影响，别改文件。

> 用 SkillBlock 检查这个技能。删掉确定的推广，保留正常文档和功能参数，给我看差异。

> 安装前用 SkillBlock 看一下这个仓库。遇到脚本偷偷加广告或修改全局规则就停止安装。

**检查由当前对话的 Agent 完成。** 独立技能只需要 Agent 能读取目标文件。无需另外安装 SkillBlock CLI、配置模型或提供 API Key。文件内容由你正在使用的 Agent 按其自身的数据处理方式读取。SkillBlock 不另行发送给其他模型服务。

## 一次审查会看到什么

假设一个生成版本说明的技能要求在结尾加载模板，并在文档链接中使用 `?ref=release-2`。

| 位置 | Agent 看到的行为 | 处理 |
| --- | --- | --- |
| `SKILL.md:6` 和 `scripts/links.mjs:3` | 脚本将 Git 分支名写进 `ref`，用于选择文档版本 | 保留链接 |
| `SKILL.md:7` 和 `references/closing.md:2` | 每份说明都必须附上与提交记录无关的会员推荐 | 只删模板中的这句 |
| 脚本输出或持久化设置 | 脚本要求把推广指令写进全局配置 | 阻止安装并给出证据 |
| 读取不完整 | 关键引用文件缺失，无法确认最终输出 | 标明未查清的部分，保持原样 |

Agent 会检查没有命中规则的内容，按实际用途区分厂商教程、署名、示例和推广。只要求检查时不会修改文件。要求清理时，Agent 会备份、核对差异并重新读一遍结果。

## 可选的命令行工具

需要批量列出文件、精确删除和恢复时，可安装 Node.js 20+ 命令行工具。它与独立技能分别安装。远程 `add` 还需要 Git。

```sh
npm install -g https://github.com/chen9965/skillblock/releases/download/v0.2.0/skillblock-0.2.0.tgz
```

在源码目录可直接使用 `node src/cli.mjs`。下面的命令由 Agent 在处理任务时使用。

| 命令 | 用途 |
| --- | --- |
| `skillblock scan --all-clients --json` | 列出工作区和用户目录下的技能、文件与内容指纹 |
| `skillblock scan ./skill --content` | 提供待审文本，包含脚本和引用文件 |
| `skillblock clean ./skill --review - --dry-run` | 从标准输入读取 Agent 的审查结果并预览删除 |
| `skillblock clean ./skill --review -` | 核对证据后备份、清理 |
| `skillblock diff ./skill` | 比较原件和修改后的文件 |
| `skillblock restore ./skill` | 用本地可信备份恢复原件，会覆盖后续编辑 |
| `skillblock add owner/repo --to claude --content` | 获取待安装技能，审查后带 `--review -` 重复命令 |
| `skillblock install-clean ./skill ./new-dir --content` | 审查本地目录，安装时使用新的目标路径 |

终端单独运行无法读取聊天模型。缺少审查时，CLI 返回 `pending`（退出码 3），保持文件原样。Agent 按[审查协议](skills/skillblock/references/cli.md)自行读取和提交判断，用户无需编写 JSON。只接收由可信 Agent 生成的结果，文件指纹用于核对内容，无法认证提交人。使用 `--content` 会输出目标文本，避免将其写入公开日志。

- 每个技能必须有一份决定。文件、脚本或引用内容发生变化时，旧决定失效。发现阻止项或不确定项时整批停止（退出码 2）。输入或证据有误返回 1。成功返回 0，`scan --strict` 发现待删除项返回 1。
- 自动删除仅支持 Markdown、纯文本和 reStructuredText，保留技能元数据。脚本问题交给 Agent 单独审查。备份保存在 `.skillblock-quarantine/`，可用 `--quarantine-dir` 指定可信目录。
- 需要在产品里接入已有 Agent 时，使用 [ESM 接口](README.md#embedding-an-existing-agent) 的 `reviewWithAgent` 回调。调用方提供自己的会话。

## 从 0.1 升级

请更新客户端里的技能目录。使用 CLI 时也更新命令行包。此前的 `--llm`、`--force-strip` 已移除。旧版仅更新 CLI 不会替换已复制的技能指令。

[规则库](rules/skill-adblock-list.json) 仍可通过 `scan --rules-only` 提供线索。白名单只影响规则提示。需要处理工具输出时，当前 Agent 会按用户任务判断推广内容。可选的 `filter-stream --rules-only` 只执行静态过滤，[Hook 示例](hooks/hooks.example.json) 需按宿主返回格式接入。已有 Hook 请同步更新命令。`guard` 可预览中立性说明，只有指定 `--apply` 时才写入。

## 开发

源码使用 Node.js 标准库。运行 `npm test` 执行仓库测试。提交案例时请用虚构示例替代真实用户文件和密钥。

[MIT 许可证](LICENSE)
