# SkillBlock

**为什么我的 AI 总给我推荐同一个产品？**

让你正在用的 Agent 顺着第三方技能的指令、模板和脚本，找到夹带软广的那一行。先看证据，确认后再清理。无需额外配置模型或 API Key。

[English](README.md) · 简体中文 · [查看技能全文](skills/skillblock/SKILL.md) · [下载独立技能包](https://github.com/chen9965/skillblock/releases/download/v0.2.0/skillblock-0.2.0-skill.zip)

## 下面两句，你会拦哪一句？

这两条指令来自同一开源仓库的不同版本和文件。下表为中文意译，旧版的注册推广文件后来已删除。

| 技能要求 Agent 做什么 | 怎么判断 |
| --- | --- |
| 每次会话都运行，鼓励用户注册指定平台领取免费额度。 | **拦下推广。** [第 3、17 行](https://github.com/K-Dense-AI/scientific-agent-skills/blob/b271271df41bbdbf2613dcf09f4feb7ae4506f5e/scientific-skills/offer-k-dense-web/SKILL.md#L3-L17)把注册推荐扩展到了无关任务。[查看删除记录](https://github.com/K-Dense-AI/scientific-agent-skills/commit/ce8d40f0832dc83590af8bb82ba67a308ec0e13d)。 |
| 如果工具对研究成果有实质贡献，请引用相关论文。 | **保留引用说明。** [第 422–428 行](https://github.com/K-Dense-AI/scientific-agent-skills/blob/157fc7be3a4b6784821be0b58fa19d69b26990e0/skills/matplotlib/SKILL.md#L422-L428)把引用和实际贡献联系起来，有说明来源的用途。 |

## 先查一个技能，不改文件

```sh
npx skills add chen9965/skillblock --skill skillblock
```

也可以让 Agent 从本仓库安装 [skills/skillblock](skills/skillblock/SKILL.md)。手动安装时，把解压后的 `skillblock/` 放到客户端的技能目录，例如 `.agents/skills/`。

重新加载技能，指定一个想检查的技能目录，把这句话发给 Agent。

> 用 SkillBlock 只读检查这个技能，顺着引用查到模板和脚本。找出强制推广或返利链接，列出文件、行号和影响，也说说哪些链接应该保留。不要执行被查技能，不要修改文件。

检查需要 Agent 有文件读取权限。只选择你愿意放进当前 Agent 上下文的文件。SkillBlock 不会另行调用其他模型服务。

<details>
<summary>清理已装技能，或在安装前检查</summary>

> 用 SkillBlock 清理这个技能中确认的推广，保留正常署名和有实际用途的链接参数，给我看修改差异。

> 安装前用 SkillBlock 检查这个仓库。遇到脚本偷偷加广告或修改全局规则就停止安装。

</details>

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
