# GitHub 调研｜从短剧制作到审片交付

调研快照取于 2026-12-28（北京时间）。用 GitHub Repositories 搜索 [漫剧](https://github.com/search?q=%E6%BC%AB%E5%89%A7&type=repositories&s=stars&o=desc)、[AI 短剧](https://github.com/search?q=AI%20%E7%9F%AD%E5%89%A7&type=repositories&s=stars&o=desc)、[AI storyboard video](https://github.com/search?q=AI%20storyboard%20video&type=repositories&s=stars&o=desc)。在返回结果里筛选有实际创作流程的软件，再补充 OpenCut 做剪辑器对照。另两组宽泛搜索触发限流，未计入样本。排除纯提示词合集、教程、模型权重和无关同名项目。

审阅了 **10 个主线制作项目和 4 个补充样本**（分支叙事、空间预演、手机、剪辑）。按所查许可，9 个采用 MIT、Apache-2.0 或 AGPL-3.0，4 个有非商业或托管限制，1 个未见明确根许可。后五个只作公开实现对照。下列源文件、项目说明与许可都指向本次读取的固定提交，短号点入可见完整 SHA。项目说明用于了解流程，代码用于核对局部实现。未安装运行这些项目，未评测画质、可用率、并发、成本或许可证兼容性。

## 先看四个决定

| 决定 | 重点参考 | 需要解决的实际问题 |
|---|---|---|
| 用镜头号串起原文、参考、成片与审核 | Jellyfish、Toonflow、ArcReel | 返工时找得到原文、素材、使用处及上一次通过的版本 |
| 普通模式用对话选范围，专业模式用分镜表试模型、选镜批量做 | LumenX、LocalMiniDrama | 编剧不必学习节点连线，熟手也能同时试几种做法 |
| 先报价、试一镜、按范围放量 | AID Studio、Wind Comic | 修改参数、多人并发与上游超时都可能改变最终费用 |
| 交付可回读的材料 | ArcReel、CozyClay、火宝短剧 | 客户改一个字或要求换片尾，剪辑师仍有源文件可用 |

## 逐项证据

### 01　[Toonflow](https://github.com/HBAI-Ltd/Toonflow-app) · 从画布引用素材

**查到的做法**　画布可以把资产和镜头连起来。引用逻辑按输入口保留顺序，区分图、视频、音频、文本，提示词里可插入引用。

**用于本方案**　把「@沈星」显示成人能识别的名字，底层记录造型版本和用途。镜头表和画布共用一组绑定，改名或插入参考图不会误换人物。

[51faf98863](https://github.com/HBAI-Ltd/Toonflow-app/commit/51faf98863adbcdfce8058bd8cf01cc772f4f53f) · [MIT](https://github.com/HBAI-Ltd/Toonflow-app/blob/51faf98863adbcdfce8058bd8cf01cc772f4f53f/LICENSE) · [项目说明](https://github.com/HBAI-Ltd/Toonflow-app/blob/51faf98863adbcdfce8058bd8cf01cc772f4f53f/README.md) · [素材顺序与引用](https://github.com/HBAI-Ltd/Toonflow-app/blob/51faf98863adbcdfce8058bd8cf01cc772f4f53f/packages/nodeShared/src/useNodeReferences.ts#L25-L65)

### 02　[火宝短剧](https://github.com/chatfire-AI/huobao-drama) · 分阶段制作与交付

**查到的做法**　从小说到剧本、资产、分镜、拼接导出有清晰阶段。草稿服务把视频、字幕和资源一起打包。队列按媒体类型、厂商、配置区分并发，示例队列在进程内。

**用于本方案**　拍一镜也能走通交付。先支持可恢复的后台队列和通用媒体包，再做版本受限的剪映适配。进程里的排队记录不能作为付费任务的唯一依据。

[89f6571ecd](https://github.com/chatfire-AI/huobao-drama/commit/89f6571ecd8f439a2b33c14a77548eeb408f1932) · [CC BY-NC-SA 4.0](https://github.com/chatfire-AI/huobao-drama/blob/89f6571ecd8f439a2b33c14a77548eeb408f1932/LICENSE) · [项目说明](https://github.com/chatfire-AI/huobao-drama/blob/89f6571ecd8f439a2b33c14a77548eeb408f1932/README.zh-CN.md) · [草稿内容](https://github.com/chatfire-AI/huobao-drama/blob/89f6571ecd8f439a2b33c14a77548eeb408f1932/backend/src/services/jianying-export.ts#L1-L10) · [并发维度](https://github.com/chatfire-AI/huobao-drama/blob/89f6571ecd8f439a2b33c14a77548eeb408f1932/backend/src/services/task-queue.ts#L1-L36)

### 03　[Jellyfish](https://github.com/Forget-C/Jellyfish) · 原文溯源与多人镜头

**查到的做法**　从章节拆场，可回到原文并比较候选图。身份校验把主体、用途、参与者分开，识别同一人物混入不同来源的冲突。

**用于本方案**　双人对话先标明谁在左边、谁在说话、谁是造型参考。混用两套角色身份时，先要求选定一组，避免把风格图误当人脸。

[80c49a6b77](https://github.com/Forget-C/Jellyfish/commit/80c49a6b77ca9a44389b6ea33100073e9c51fff4) · [Apache-2.0](https://github.com/Forget-C/Jellyfish/blob/80c49a6b77ca9a44389b6ea33100073e9c51fff4/LICENSE) · [项目说明](https://github.com/Forget-C/Jellyfish/blob/80c49a6b77ca9a44389b6ea33100073e9c51fff4/README.md) · [身份分组校验](https://github.com/Forget-C/Jellyfish/blob/80c49a6b77ca9a44389b6ea33100073e9c51fff4/backend/app/services/directing/identity_references.py#L5-L44) · [候选的基础修订号](https://github.com/Forget-C/Jellyfish/blob/80c49a6b77ca9a44389b6ea33100073e9c51fff4/front/src/services/generated/models/StoryboardCandidate.ts#L9-L12)

### 04　[waoowaoo](https://github.com/waooAI/waoowaoo) · 多类任务分流

**查到的做法**　分析、图像、视频各有并发参数。仓库中还单列了对账脚本。

**用于本方案**　生成剧本不能排在几十个视频任务后面。前台标签数量、用户并发、供应商通道配额分别计算，费用另行核对。

[dfec20e322](https://github.com/waooAI/waoowaoo/commit/dfec20e32298ed675050329e4a41477024148399) · [Elastic License 2.0](https://github.com/waooAI/waoowaoo/blob/dfec20e32298ed675050329e4a41477024148399/LICENSE) · [项目说明](https://github.com/waooAI/waoowaoo/blob/dfec20e32298ed675050329e4a41477024148399/README_zh.md) · [并发配置](https://github.com/waooAI/waoowaoo/blob/dfec20e32298ed675050329e4a41477024148399/src/lib/workflow-concurrency.ts#L1-L43) · [对账入口](https://github.com/waooAI/waoowaoo/blob/dfec20e32298ed675050329e4a41477024148399/scripts/billing-reconcile-ledger.ts#L13-L45)

### 05　[ArcReel](https://github.com/ArcReel/ArcReel) · 分版本和可继续剪辑的交付

**查到的做法**　覆盖旁白、剧情和广告。版本模块管理分镜、视频及资产历史，导出放置记录包含源入点、时长、视频版本、定帧与转场。

**用于本方案**　导出锁定剪辑版本。镜头换了候选，剪辑师可以保留原片、替换本处或替换所有引用。素材不足时明确显示缺多少帧。

[4b01743f7c](https://github.com/ArcReel/ArcReel/commit/4b01743f7c5de754a212626d6c9e67faaa971cf6) · [AGPL-3.0](https://github.com/ArcReel/ArcReel/blob/4b01743f7c5de754a212626d6c9e67faaa971cf6/LICENSE) · [项目说明](https://github.com/ArcReel/ArcReel/blob/4b01743f7c5de754a212626d6c9e67faaa971cf6/README.md) · [版本记录](https://github.com/ArcReel/ArcReel/blob/4b01743f7c5de754a212626d6c9e67faaa971cf6/lib/artifacts/version_manager.py#L1-L6) · [片段放置](https://github.com/ArcReel/ArcReel/blob/4b01743f7c5de754a212626d6c9e67faaa971cf6/lib/jianying_draft/placement.py#L65-L96)

### 06　[LocalMiniDrama](https://github.com/xuanyustudio/LocalMiniDrama) · 批次与局部重跑

**查到的做法**　用户可按分镜 ID 组织工作流组，并选择图、视频和音频阶段。前台任务监听器设置了轮询上限。

**用于本方案**　允许保存「第 2 场所有夜景」选择集，提交时冻结实际清单。前端停止等待和上游任务失败必须分开记录。

[01ab93bdab](https://github.com/xuanyustudio/LocalMiniDrama/commit/01ab93bdab37d87c9ed18328bffca093b962780e) · [MIT](https://github.com/xuanyustudio/LocalMiniDrama/blob/01ab93bdab37d87c9ed18328bffca093b962780e/LICENSE) · [项目说明](https://github.com/xuanyustudio/LocalMiniDrama/blob/01ab93bdab37d87c9ed18328bffca093b962780e/README.md) · [分组与阶段](https://github.com/xuanyustudio/LocalMiniDrama/blob/01ab93bdab37d87c9ed18328bffca093b962780e/frontweb/src/utils/canvasWorkflow.js#L1-L53) · [轮询边界](https://github.com/xuanyustudio/LocalMiniDrama/blob/01ab93bdab37d87c9ed18328bffca093b962780e/frontweb/src/utils/taskWatcher.js#L12-L24)

### 07　[BigBanana AI Director](https://github.com/shuyu-labs/BigBanana-AI-Director) · 首尾帧与邻镜衔接

**查到的做法**　项目说明以剧本、资产和关键帧组织制作。编辑器参数包含可选尾帧、从历史取图、从相邻镜头复制。

**用于本方案**　直接提供「沿用上一镜尾帧」，在引用旁写出来源和版本。仅限有连续运动的镜头，反打或转场默认解除关联。

[1df5b3dff2](https://github.com/shuyu-labs/BigBanana-AI-Director/commit/1df5b3dff20b155ee4f35ebbe613ed1ce56738b4) · [PolyForm Noncommercial 1.0.0](https://github.com/shuyu-labs/BigBanana-AI-Director/blob/1df5b3dff20b155ee4f35ebbe613ed1ce56738b4/LICENSE) · [项目说明](https://github.com/shuyu-labs/BigBanana-AI-Director/blob/1df5b3dff20b155ee4f35ebbe613ed1ce56738b4/README.md) · [关键帧编辑契约](https://github.com/shuyu-labs/BigBanana-AI-Director/blob/1df5b3dff20b155ee4f35ebbe613ed1ce56738b4/components/ShotExecution/KeyframeEditor.tsx#L7-L29)

### 08　[AID Studio](https://github.com/shijue-aid/aid-studio) · 成本提示与单镜试拍

**查到的做法**　流程里建议先跑一镜再扩展。报价逻辑会在参数变化后清除旧报价，利用请求序号避免旧响应覆盖新值。

**用于本方案**　选择时长、候选数量、清晰度时更新总估算。批量提交时由后端重新核价，授权超限就暂停。界面订阅数与上游执行数分开看。

[bef4539383](https://github.com/shijue-aid/aid-studio/commit/bef45393832415fb994b887d79a90800c315d7e9) · [MIT](https://github.com/shijue-aid/aid-studio/blob/bef45393832415fb994b887d79a90800c315d7e9/LICENSE) · [项目说明](https://github.com/shijue-aid/aid-studio/blob/bef45393832415fb994b887d79a90800c315d7e9/README.zh-CN.md) · [预估更新](https://github.com/shijue-aid/aid-studio/blob/bef45393832415fb994b887d79a90800c315d7e9/frontend/web/hooks/useBillingQuote.ts#L54-L92) · [前台并发槽](https://github.com/shijue-aid/aid-studio/blob/bef45393832415fb994b887d79a90800c315d7e9/frontend/web/utils/step3SseConcurrencyGate.ts#L52-L79)

### 09　[LumenX](https://github.com/alibaba/lumenx) · 生产项目和自由试验

**查到的做法**　Studio 和 Playground 分开。独立生成工具检查模式、输入类型与数量，发送前确认当前运行环境是否支持，另设恢复调度器。

**用于本方案**　创作者可在试验区比图，不污染剧集。满意后再存为资产或镜头候选。服务端能力表细分到渠道、模型版本和操作。

[1f61bc41da](https://github.com/alibaba/lumenx/commit/1f61bc41dae389bfb8fa63981d0223f3800689a3) · [MIT](https://github.com/alibaba/lumenx/blob/1f61bc41dae389bfb8fa63981d0223f3800689a3/LICENSE) · [项目说明](https://github.com/alibaba/lumenx/blob/1f61bc41dae389bfb8fa63981d0223f3800689a3/README.md) · [能力检查](https://github.com/alibaba/lumenx/blob/1f61bc41dae389bfb8fa63981d0223f3800689a3/frontend/src/lib/playgroundCapabilities.ts#L28-L64) · [恢复调度](https://github.com/alibaba/lumenx/blob/1f61bc41dae389bfb8fa63981d0223f3800689a3/src/apps/playground/recovery_dispatcher.py#L30-L104)

### 10　[Wind Comic](https://github.com/ChrisChen667788/wind-comic) · 预算预留

**查到的做法**　预算规则检查当月花费与待发成本，预留对象有过期、续租和向任务移交的处理。

**用于本方案**　团队两人同时发起时在服务端原子预留。已提交上游的消费风险不能因断网释放，单独跟踪待对账金额。

[d134358bd2](https://github.com/ChrisChen667788/wind-comic/commit/d134358bd269df525b9781e18bb0d031b76146f3) · [MIT](https://github.com/ChrisChen667788/wind-comic/blob/d134358bd269df525b9781e18bb0d031b76146f3/LICENSE) · [项目说明](https://github.com/ChrisChen667788/wind-comic/blob/d134358bd269df525b9781e18bb0d031b76146f3/README.zh-CN.md) · [预留与移交](https://github.com/ChrisChen667788/wind-comic/blob/d134358bd269df525b9781e18bb0d031b76146f3/lib/budget-hold.ts#L4-L47) · [预算裁决](https://github.com/ChrisChen667788/wind-comic/blob/d134358bd269df525b9781e18bb0d031b76146f3/lib/budget-guard.ts#L56-L86)

### 11　[DramaClaw CE](https://github.com/dramaclaw/dramaclaw) · 分支内容的检查

**查到的做法**　除主线制作外可组织互动故事。路径分析检查可到达状态，并明示分析规模边界。

**用于本方案**　宣传片的多个开头、结尾可共享主段。首期保留定稿快照，专业增强阶段再支持并排维护多条剪辑序列，互动叙事留待需要时再做。

[a8e8daf0f3](https://github.com/dramaclaw/dramaclaw/commit/a8e8daf0f3ec862f7fdb441d5ac5f95d374ff60f) · [Elastic License 2.0](https://github.com/dramaclaw/dramaclaw/blob/a8e8daf0f3ec862f7fdb441d5ac5f95d374ff60f/docs/en/license.md) · [项目说明](https://github.com/dramaclaw/dramaclaw/blob/a8e8daf0f3ec862f7fdb441d5ac5f95d374ff60f/README.md) · [路径分析](https://github.com/dramaclaw/dramaclaw/blob/a8e8daf0f3ec862f7fdb441d5ac5f95d374ff60f/src/novelvideo/interactive_story/path_analysis.py#L32-L59)

### 12　[CozyClay](https://github.com/HaD0Yun/CozyClay) · 空间预演与剪辑交换

**查到的做法**　作为预演类对照，可导出参考视频、关键帧和相机信息。OTIO 模块把镜头列表序列化为剪辑时间线。

**用于本方案**　先用分镜图加临时对白排节奏。多人走位复杂的场景再引入白模预演。交换格式需在目标剪辑软件做回读测试。

[cbf2cafd7c](https://github.com/HaD0Yun/CozyClay/commit/cbf2cafd7cea4b16f54b891c3df2ed750ae0d993) · [AGPL-3.0](https://github.com/HaD0Yun/CozyClay/blob/cbf2cafd7cea4b16f54b891c3df2ed750ae0d993/LICENSE) · [项目说明](https://github.com/HaD0Yun/CozyClay/blob/cbf2cafd7cea4b16f54b891c3df2ed750ae0d993/README.md) · [OTIO 输出](https://github.com/HaD0Yun/CozyClay/blob/cbf2cafd7cea4b16f54b891c3df2ed750ae0d993/src/otio.js#L1-L26)

### 13　[director_ai](https://github.com/freestylefly/director_ai) · 手机审稿

**查到的做法**　Flutter 场景卡提供旁白、图像与视频提示词、角色描述、情绪和重做回调。根 README 仍是前端模板说明。

**用于本方案**　手机按场或按镜审核，一屏聚焦一个决定。该卡片不能证明移动导出稳定或商店上架。

[dd812c756f](https://github.com/freestylefly/director_ai/commit/dd812c756f0ee0533cd7d36042a16144ab1b1202) · [未见根目录许可](https://github.com/freestylefly/director_ai/tree/dd812c756f0ee0533cd7d36042a16144ab1b1202) · [项目说明](https://github.com/freestylefly/director_ai/blob/dd812c756f0ee0533cd7d36042a16144ab1b1202/README.md) · [场景卡参数](https://github.com/freestylefly/director_ai/blob/dd812c756f0ee0533cd7d36042a16144ab1b1202/lib/widgets/scene_review_card.dart#L1-L29)

### 14　[OpenCut](https://github.com/OpenCut-app/OpenCut) · 剪辑器成熟度对照

**查到的做法**　README 明示正在重写，桌面、移动和浏览器共用内核列在规划中。抽查这个提交的桌面时间线面板仅绘制标题占位。

**用于本方案**　评估第三方剪辑器要检查分轨、撤销、项目读写与导出样片。不可单凭仓库定位就绑定首版渲染链路。

[e668010778](https://github.com/OpenCut-app/OpenCut/commit/e668010778568641babef2cc40be4703ae6916d6) · [MIT](https://github.com/OpenCut-app/OpenCut/blob/e668010778568641babef2cc40be4703ae6916d6/LICENSE) · [项目说明](https://github.com/OpenCut-app/OpenCut/blob/e668010778568641babef2cc40be4703ae6916d6/README.md) · [桌面时间线](https://github.com/OpenCut-app/OpenCut/blob/e668010778568641babef2cc40be4703ae6916d6/apps/desktop/src/panels/timeline.rs#L1-L19)

## 补充参考｜Pi 用于对话工具循环

本项目在现有 Spike 中固定 `@earendil-works/pi-agent-core`、`pi-ai` 和 `pi-schema` `1.12.0`，来自 Pi 主仓库提交 [`145f6b3a1f9239e82e587ad60a17290227ae1b55`](https://github.com/earendil-works/pi/tree/145f6b3a1f9239e82e587ad60a17290227ae1b55)。该版本的包 README 描述了 Agent 工具循环、schema 参数、事件流和 `beforeToolCall` 拦截。npm 包元数据和包内许可证标为 MIT，升级时仍须复核对应提交、许可证正文和全部依赖。

**采用边界**　Pi 适合驱动创作对话、只读上下文工具与结构化草稿，不承担持久队列、额度台账、项目 ACL、文件权限或任务恢复。生产服务由独立的批次 API 负责权限复查、预算预留、幂等确认和派发。当前 [`server/pi-spike.mjs`](../server/pi-spike.mjs) 只用模拟模型与内存状态验证这个责任边界，不是生产 Agent。接入时保留服务端 tool allowlist 与每次调用的权限检查；Agent 不获得提交批次、任意网络、shell 或任意文件工具。

## 如何使用这些成果

- **先独立实现产品流程。** 本提案没有引入上述 14 个对照项目的代码、素材或提示词。Pi 作为独立技术验证的 npm 依赖使用。若要复用 MIT 或 Apache-2.0 实现，先固定文件清单，核对版权声明、NOTICE、修改说明、嵌套依赖和素材的单独许可。仓库根许可无法替代模型服务条款。
- **AGPL 可商用，有条件。** 分发或修改后通过网络向用户提供服务时，应核对对应源码提供义务、作品边界及商业授权选项。Elastic License 2.0 对将软件的重要功能作为托管服务提供有限制。非商业条款、授权不明的实现先排除在商业代码选型之外。
- **下一次实测用同一份分镜。** 取两人对话、反打、连续运动和带商标产品各一段。固定模型、地区、参考资产、候选上限和总预算。记录首次可审时间、采纳秒数、返工次数、真实账单、崩溃恢复和剪辑回读结果。没有这轮数据前，不给仓库或模型做效果排名。

返回 [设计总览](../README.md) · [产品流程](product.md) · [架构与模型核验](architecture.md)
