# 在线更新与发布

0.2.12 安装版加入应用内更新。旧版没有更新入口，因此第一次需要手动安装；之后在随手面板搜索栏右侧三点菜单选择「检查更新」，下载新版本，等待校验完成，再选择「保存草稿并重启更新」。更新保留本机内容、键位与设置。

更新不会在后台自行下载或在普通退出时偷偷安装。安装前保存 Markdown 和速记的随序草稿；外部 Markdown 原文件仍通过 Ctrl+S 写回。保存失败会取消安装，正在截图时也需先完成截图。更新包校验失败不得安装。开发模式与便携版不提供自动安装。

## 网页收集扩展

桌面端启动时仅同步随序原先导出的 `browser-extension` 目录。扩展文件发生变化时，递增 `lib/collector-extension/manifest.json` 的三段版本号。清单在其他文件写入成功后才会替换。请保留原目录，以便浏览器沿用原扩展 ID 和配对。

从扩展 1.2.4 起，浏览器启动时和运行期间每隔约 5 分钟检查一次本机清单。发现新版本后，等弹窗关闭、收集结束，再在下一次检查时重载。旧版用户首次过渡可在扩展弹窗点「启用自动更新」。如果浏览器仍在使用旧文件，可从桌面端「网页收集」进入「安装与修复」，确认使用的是随序导出的目录，并在浏览器扩展管理页重新加载。

使用配套的 Playwright 和 Chromium 运行 `node tools/collector-update-check.js`，加 `--edge` 验证 Edge。测试使用临时配置，检查收集期间推迟更新、配对保留和 X 按钮恢复。

## Windows 安装包体积与兼容性

0.2.110 的完整安装包为 141,898,907 字节。NSIS 继续逐文件压缩并生成 `.blockmap`，7-Zip 字典从 1 MiB 调整到 64 MiB。首次跨压缩参数升级会重新下载较多数据块。升级 electron-builder 后，先用 `node tests/test-package-diet.js` 检查过滤规则，再用 `node tools/release-package-check.js` 核验实际安装包的非固实压缩、字典大小和 145 MB 体积上限。

Windows 识字与语音使用 CPU。仅排除 ONNX Runtime 私有目录内的 DirectML 和配套编译库，保留 Electron 根目录的 `dxcompiler.dll`、离线识字模型、完整 MiSans 字体及授权文件。若以后启用 DirectML，需同步调整过滤规则、打包后清理和验证。发布检查使用隔离目录启动成品，并实际运行离线识字、拼音、简繁转换和二维码生成。

## 应用内自动选线

从 0.2.111 起，用户主动下载时，主进程对同一版本的安装包并行请求前 128 KiB。三个官网入口和 GitHub 按实测吞吐量排序，速度相同时优先用时短的线路。仅测速最多传输 512 KiB。下载中切换线路时继续当前范围的剩余字节。更新窗口的总量以更新器实际下载计划为准，不计测速和本地复制。

版本、更新说明、文件大小、SHA-512 和增量映射仍取自 GitHub。升级 electron-updater 时需检查单段 Range 请求和完整下载两条路径。上线后保留上版安装包及其同名 .blockmap，运行 `node tools/updater-public-check.js --from=上版版本号 --differential`，确认增量合成和哈希，再清理旧包。

## 分发源

源码维护在 `huihui200739/suira-desktop`。0.2.13 起，安装包、更新元数据和说明发布在公开的 [suira-updates](https://github.com/huihui200739/suira-updates)。客户端匿名检查和下载，不包含 GitHub 访问令牌。

`package.json` 的 `build.publish.repo` 已指向 `suira-updates`。维护者发布时使用进程环境变量 `UPDATE_RELEASE_TOKEN`，或本机已登录的 Git 凭据；凭据只在维护工具内存中使用，不写入仓库、安装包和用户配置。分发仓库只包含产品说明与 Release 产物，不镜像源码历史。

## 发布步骤

产品介绍与展示图同步：`docs/product/INTRO.md` 是两仓库共享的介绍来源，版本从 package.json 生成。运行 `npm run screenshots` 后，使用 `node tools/sync-showcase.js <已检出的公开仓库目录>` 更新两份 README，并只复制允许的展示文件；`--verify` 核对一致性。公开 checkout 的变更须正常提交、推送并核对远端，源码仓库的介绍和截图也须一起提交。公开仓库保存自己的图片，不依赖私有仓库资源。

1. 更新 `package.json` / `package-lock.json` 的版本及 `CHANGELOG.md`，完成对应验证。
2. 运行 `npm run dist` 构建。该命令只生成产物，不发布。若工作区带有 Windows 低完整性标记，生成卸载程序时返回退出码 2，可在单独的构建进程中将 `TEMP` 和 `TMP` 指向工作区内的空目录 `.workbuddy/nsis<补丁版本号>temp`。安装验证应使用系统默认临时目录，避免触发安装器的低完整性保护。
3. 运行 `node tools/release-package-check.js`，生成已核对的构建清单，再运行 `npm run release:updates -- --draft`。工具仅上传安装包、`.blockmap`、`latest.yml` 和生成的 `SHA256SUMS.txt`，并核对远端每个文件的大小和 SHA256。说明来自 `docs/distribution/版本.md`。
4. 完成检查后运行 `npm run release:updates -- --publish`，将一致的草稿公开为正式 Release。安装版不读取草稿和预发布版本，也不降级安装。已上传的不同内容不会自动覆盖。

`.github/workflows/release-windows.yml` 支持手动触发或版本标签 `v版本号`，在 Windows 测试并构建。标签必须与包版本一致。默认 `GITHUB_TOKEN` 不能跨仓库发布；若需要 CI 自动上传草稿，可自行配置仅有 `suira-updates` 内容写入权限的 `UPDATE_RELEASE_TOKEN` Secret。未配置时不尝试跨仓库上传，仍保留可下载的构建产物，可在本机执行上述发布命令。本轮使用本机 Git 登录发布，没有复制本机凭据到 CI。

自动更新内部仍是下载并运行安装器，用户无需再次寻找下载地址或手动覆盖安装。本项目当前安装包尚未代码签名，SHA512 用于校验下载完整性，不代表发布者代码签名；Windows 可能仍显示安全提示。

## 验证

- `npm test`：包括更新状态流、显式下载、草稿保存失败时取消安装、未发布与不支持模式。
- `node tests/test-phase2-workbench-tactile.js` 检查主工作台、独立设置窗和工具窗，覆盖七套预设的明暗模式、控件对比度与键盘焦点。
- `node tools/updater-network-check.js`：使用真实 Electron 与 electron-updater，从本机隔离 HTTP 服务下载无执行能力的测试文件，验证正确校验值通过、错误校验值被拒绝。不会执行安装器。
- `node tools/updater-public-check.js`：匿名检查公开更新源，模拟旧版下载完整安装包并验证 SHA512，随后确认当前版本返回已是最新版；使用隔离数据，不执行安装器。
- `npm run verify:launcher`：真实 Electron 验证 38 键全屏比例、更新菜单与开发模式提示。
- `node tools/release-package-check.js`：检查打包源码、运行依赖、更新配置与安装包校验元数据；使用隔离数据目录启动打包程序，并核对安装包和应用的 Authenticode 状态。用 `--check-only` 不改发布清单；已有发行签名时，加 `--require-signature` 可强制两者均通过 Windows 签名验证。
- `npm run verify:installer`：独立名称、独立路径的测试产品，验证安装、覆盖安装、等待旧进程退出、卸载及默认文件关联保持不变。不会替换用户正在使用的随序。

## 0.2.21 发布核对（2026-11-02）

本轮排查时公开更新源仍停在 0.2.16，因此 0.2.20 看不到新的正式版本。0.2.21 已作为正式版本发布到原有公开源，安装包、blockmap、latest.yml 和 SHA256SUMS 的远端大小及 SHA256 一致；私有源码和用户数据未上传。通过三点菜单“检查更新”即可使用现有下载、SHA512 校验和保存草稿后重启安装的流程。

维护者可运行 node tools/installed-update-check.js --download：启动实际安装版，使用隔离配置、独立更新缓存和匿名公开源，点击真实菜单与下载按钮；测试到 ready 后停止，不触发安装。升级后可用 --current 检查当前版本。
