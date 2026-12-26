# 日记反思转个人记忆的依赖复核

2026-12-26，以 Windows 候选版 `c02ce6a` 为对照，复核日记实现 `307bd5d` 与并行提交 `5531261` 的 AC-05b 变更。本记录只适用于日记功能分支。

## 为什么拆分

原有每日视图超过千行。把已有的 AI 草稿展示和新建记忆的输入表单分开，可以独立检查两者的写入时机。只有明确确认表单时，父视图才调用已有的个人记忆接口。来源筛选只依赖客户端类型定义。没有增加服务端调用入口、数据库表、同步实体或 AI 出站授权。

现有规则按文件名识别领域，同目录的独立文件与通用 UI 引用也会命中。逐项核对了下面 12 个静态导入，其中 3 个仅用于类型。路径相对于 `src/client/v2/`。

| 来源 | 目标 | 用途 |
| --- | --- | --- |
| diary/DailyDiaryView.tsx | diary/DailyDiaryAiDraftSection.tsx | 将原视图的 AI 草稿展示移入独立区域 |
| diary/DailyDiaryView.tsx | diary/SaveReflectionMemoryModal.tsx | 打开确认表单并接收用户提交 |
| diary/DailyDiaryAiDraftSection.tsx | diary/contracts.ts | 复用草稿状态类型，仅类型 |
| diary/DailyDiaryAiDraftSection.tsx | ui/Button.tsx | 复用操作按钮 |
| diary/DailyDiaryAiDraftSection.tsx | ui/Spinner.tsx | 展示草稿生成进度 |
| diary/SaveReflectionMemoryModal.tsx | ../types.ts | 记忆类别选项、提示文案、错误说明与类型 |
| diary/SaveReflectionMemoryModal.tsx | diary/reflectionMemorySources.ts | 筛选来源、校验日期、构造提交内容 |
| diary/SaveReflectionMemoryModal.tsx | ui/Button.tsx | 复用保存、取消和引导按钮 |
| diary/SaveReflectionMemoryModal.tsx | ui/Spinner.tsx | 展示保存进度 |
| diary/SaveReflectionMemoryModal.tsx | ui/portalHost.ts | 沿用页面主题和弹窗挂载点 |
| diary/reflectionMemorySources.ts | ../types.ts | 与已有记忆写入接口对齐，仅类型 |
| diary/reflectionMemorySources.ts | diary/contracts.ts | 复用日记与实时来源索引，仅类型 |

一并移除 `diary/DailyDiaryView.tsx → ui/Spinner.tsx`。该引用随草稿进度提示迁入独立组件。对比前后 JSON，除了以上 12 增 1 减，其他记录与顺序均相同。保留已有规则、行数限制、层间约束与领域禁令。未运行全量基线生成，未引入动态加载或新循环。隔离测试工具及测试命令授权不在这组依赖变更中。

## 复核与撤回

运行 `npm run check:architecture`、`npm run typecheck:all` 和 `npm run test:diary`。若撤回功能，应连同本次依赖差异一起撤回，避免把已不再使用的导入留在允许范围内。
