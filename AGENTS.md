# 架构硬约束（详见 `ARCHITECTURE.md`）

- 固定路线：**WebView2（主界面、按需重工具与 QuickPanel / ClipboardBar，弹窗共用环境、控制器独立，隐藏 20 秒后销毁）+ Direct2D（高频即时表面：overlay / pin / island / toast）+ C++ 原生宿主 `suira-host` + 按需独立短命重型 Worker + SQLite 单一数据源**。
- 禁止提议改用 C# + WinUI 3 重写；Electron 处于过渡冻结期，**禁止往 Electron 新增功能**（**2026-12-09 PAYATHON 2026 唯一批准例外**：仓库所有者已明确允许为现役 Electron 正式版接入与 `suira-host` 共享同一 SQLite 凭证的「随序 Pro 许可证激活、悬浮面板右下角未激活胶囊、`suira://` 唤起与 Pro 进阶功能免费试用 3 次门禁」闭环，其余功能仍严格冻结），正式切换验收达标前也不得删坏现有 Electron 正式功能，达标后整块删除。
- 必须完整保留 `assets/fonts/MiSansVF.ttf` 与 `assets/fonts/MiSans-LICENSE.pdf`，不得裁剪或改写。
- 三条红线：一个功能只有一个主人；只用一套统一 IPC；重型推理/编码任务（如 PP-OCRv4、语音、视频编码）必须独立子进程且用完即退，绝不常驻 `suira-host`。
- 重大功能或跨层改动开工前先答清四问：属于哪一层、数据存哪谁是唯一数据源、走什么统一 IPC、旧代码如何冻结或删除。

# 完成任务后的固定流程

- 完成与改动相匹配的验证。
- 清理本次及此前已确认无用的缓存、临时文件、旧测试包和旧打包产物。优先运行 `npm run clean`；其他目标先确认用途和绝对路径。
- 保留用户数据、密钥、当前运行环境、依赖、有效测试源码和正在使用的文件，不做笼统清空。
- 提交完成的改动并正常推送到当前关联的 GitHub 分支；禁止强制推送。推送后核对远端提交与本地 HEAD，并检查工作区状态。
