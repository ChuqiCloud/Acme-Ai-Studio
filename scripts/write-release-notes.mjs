#!/usr/bin/env node
/**
 * Writes release-notes.md and SHA256SUMS.txt without going through an unquoted shell heredoc
 * (which would execute backticks inside Markdown as shell commands).
 */
import { writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXPECTED_ANDROID_CERT_SHA256 = 'b980ec9ed3874e15d85b691e9cb903da40d28a839a6f7e75833d6624b53ecb67';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function buildReleaseNotes({ version, tag, repo, versionCode = 21, certSha256 = EXPECTED_ANDROID_CERT_SHA256 }) {
  const hex = certSha256.toUpperCase().replace(/[^0-9A-F]/g, '');
  const certUpper = hex.match(/.{2}/g).join(':');
  const apkName = 'AcmeAIStudio_' + version + '_android.apk';
  const exeName = 'AcmeAIStudio_' + version + '_windows-x86_64-setup.exe';
  const baseUrl = 'https://github.com/' + repo + '/releases/download/' + tag;
  return [
    '## Acme AI Studio ' + tag,
    '',
    '预览版发布。本 Release 由 GitHub Actions 自动构建、签名并通过证书/清单校验。',
    '',
    '### 本版本亮点',
    '- **preview.16 上线「AI 穿帮检查」闭环与「以视频为中心」的审片协作及导出前预检**：① AI 穿帮检查（连续性管理面板顶部与导演助手工具同步可用）：支持对选中镜头前后相邻镜头、当前剧集或整条粗剪时间线发起检查，维度覆盖人物服装、发型/外貌、场景时间、光线方向、道具位置、角色/设定一致性、画幅比例与剧情连续性（例如第 1 镜橙色风衣、第 2 镜变白外套且剧本无换装）；自动读取已启用且支持视觉的文本模型渠道做相邻镜头多图对比（遵循项目出境策略与费率计费），未配置视觉模型时自动退化为免费本地规则快检（缺少角色/场景绑定、相邻镜头画幅不一致），提供显式「本地规则快检（免费）」入口。② 每条穿帮发现给出四类产品动作与状态闭环：「修复问题镜」（自动生成参考原帧的 `generate_image` 待确认卡片并直达「AI 质检与返修」对话，未经人工点击「确认生成」绝不扣费提交）、「查看两镜」（一键跳转制作台并聚焦对应镜头对）、「标记为剧情需要」（写入已确认并锁定的项目剧情记忆，后续所有轮次 Agent 自动遵守）、「忽略本次提醒」，另支持标记已解决与重新打开。③ 以视频为中心的工作台审片（视频编辑页右侧「审片中心」）：按当前粗剪版本逐段播放视频或首帧，带帧级时间码拖动条与分层不重叠的时间码标记轨道（批注/阻断/穿帮），点击标记直接跳转对应帧与问题；支持在当前时间码直接新建普通或阻断批注、标记「开始处理 / 标记已解决 / 不改」与追加回复串（原批注与签署记录保持 append-only 不可篡改，解决状态独立存储）；支持单镜头多版本 A/B 画面对比与两个粗剪版本之间的片段增删、替换与时长差异对比；提供一键定位原始镜头与一键返修（自动生成返修单并派发待确认生成卡）。④ 导出前本地预检：在渲染导出区实时检查片段与媒体完整性、画幅一致、字幕轨、音轨、进行中/失败任务、未解决阻断批注、高分穿帮问题与本机 ffmpeg 可用性（不消耗任何模型额度），并支持直接通过导演助手调用 pre_export_check 等 5 个穿帮质检工具。⑤ 顺手修复若干体验隐患：修复视觉检查在图片字节存于私有对象存储时未读取 mediaStore 导致真实首帧漏检的问题；修复全局助手与内嵌聊天在对话列表尚未刷新时把刚指定的目标会话覆盖回默认第一条的问题；修复未选镜头时穿帮面板按钮误报、问题状态更新后列表仍显示旧状态的问题。',
    '- **preview.15 全站体验大升级：修复手机制作/剪辑页白屏、创作定位先保存再开拍与编剧草稿防丢，上线常驻导演助手、工作区实时上下文共享、项目长期记忆、普通/专业双模式与橙金深灰工作站视觉**：① P0 修复：修复窄屏（320–768px）下「视频制作」「视频编辑」因 CSS grid-template-areas 未重置导致正文宽度为 0 整页白屏的问题，全站窄屏抽屉化，覆盖 320/390/700/768/1024/1440 宽度无横向溢出；创作定位「保存后去对话让 AI 开拍」与「帮我补全」改为先真实写入服务端成功后再跳转发消息，保存失败留在本页提示错误、绝不发出过期定位指令；编剧工作台未保存草稿按项目/剧集/基线版本持久化保存在本地，切页或刷新自动恢复并提示基线差异，绝不隐式清除。② Agent 共享工作区实时上下文：当前面板、普通/专业模式、剧集、选中镜头、选中资产、剧本选中文本、正在阅读的原著与章节、剪辑时间码实时同步给 AI，发送/重试/排队瞬间锁定当轮焦点快照（排队期间切镜头不串目标）；助手顶部上下文条以 chips 展示，可单条移除。③ 项目长期创作记忆：新增世界观/人物设定/剧情伏笔/视觉画风/制作定稿/用户偏好六类项目记忆（数据库迁移 0038），区分「定稿 confirmed（AI 必须遵守）/ AI 推断 inferred / 草稿 draft」，支持锁定防覆盖、锁定与定稿删除二次确认保护；AI 推断默认写为 inferred，提供 list_project_memory / save_project_memory / forget_project_memory 三个免费本地工具并自动注入每轮系统提示。④ 三种 Agent 形态随处唤起：保留独立「对话」页；新增全站右侧常驻「导演助手」边栏（切页不丢上下文与输入，按当前页面给出智能下一步建议，内置记忆抽屉，可拖宽 320–640px，≤980px 自动变抽屉）；任意页面按 Ctrl/Cmd+K 唤起快捷 Agent 面板（支持 @ 引用项目资产、/ 调用 Skill 规范）；选中正文或右键弹出「AI 改写」浮动条（更自然/更有情绪/符合角色/精简对白/转为分镜/自定义，一键送进导演助手执行）；对话输入框支持 @ 资产与 / Skill 即时补全；忙碌时发送自动排队并在本轮完成后补发。⑤ 普通/专业双模式与橙金深灰工作站视觉：顶栏一键切换普通/专业模式（共用项目数据、选区与记忆，切换不丢未提交草稿，普通模式精简页签与高级参数）；全站切换为深灰黑底 + 橙金主操作色 + 青绿成功色的专业工作站配色；底部新增 32px 任务状态栏实时显示生成中/待确认/失败数量与失败原因、支持一键让 AI 处理失败任务，点击外部或 Esc 自动收起。⑥ 创作定位新增渐进式三行快选引导，空时间线剪辑页提供「一键加入全部 N 个分镜」直达按钮，原著阅读器支持一键「改编本章」并记忆上次阅读位置，顶栏「更多」提供项目快速切换。',
    '- **preview.14 新增智能提取音轨与声线分析、角色声音绑定 Agent 工具，以及整本小说库（自动分章、自由读章、高性能全文高级检索、角色挖掘）**：① 智能音轨与声线画像：支持从视频/成片/纯音频文件（MP3/WAV/M4A/AAC/FLAC/OGG 等）/媒体库对象/项目目录内路径直接提取人声，内置本地声学 DSP 分析（自相关基频 F0、音高波动、音色明暗、语速、声压、音色标签、背景噪声/BGM 风险预警）并推荐 Top 干净人声候选片段，全程本地计算不消耗任何模型生成额度；提取时做人声优化（高通+降噪+响度归一）输出 WAV 并绑定角色，支持自动把引用该角色旧版本的镜头更新到新音色版本。② 音色双轨兼容：角色资产支持同时绑定本地参考音频与平台音色库 ID，按目标模型自动选路——H3（海螺）使用平台 asset_id 音色（仅有本地音频时给出明确 H3_VOICE_ASSET_ID_REQUIRED 提示），Seedance 2.x 使用本地参考音频 WAV。③ 整本小说库：支持 TXT（自动识别 UTF-8/UTF-16/GB18030 编码）、Markdown、EPUB（按 OPF spine 顺序与书籍元数据）、DOCX、ZIP 多文本包（自然排序）、粘贴文本与项目目录文件导入，SHA-256 去重；智能识别第X卷/部/季、第X章/回/节/话/集、楔子/序章/引子/尾声/番外、Chapter N、Markdown 标题与中文数字序号自动分章，超长章按句末智能细分，无标题文本按段落智能切分。④ 高性能全文检索与高级搜索：基于 SQLite FTS5 中文 bigram 索引预筛 + 原文精确复核，支持多关键词 AND/OR、布尔表达式（+必含 -排除 \"短语\" OR）、正则表达式（带复杂度安全防护）、跨标点匹配（忽略标点空格）、角色台词限定与说话人归属检索、排除词、章节/卷范围过滤与精确 <mark> 高亮偏移，百万字级书籍秒级入库建索引、常规检索毫秒级返回；支持按章节号/区间/原书回目自由读章（带上下文预算与下一章游标）。⑤ 全书角色挖掘与一键配音：自动统计角色台词归属、提及次数、出场章节跨度、男女称谓线索与代表台词，给出声线方向建议，可一键创建/关联角色资产并交给 Agent 匹配绑定音色。⑥ 新增 11 个免费本地 Agent 工具（import_book、list_books、list_book_chapters、read_book_chapters、search_book、analyze_book_characters、delete_book、analyze_voice_track、extract_reference_voice、bind_character_voice、list_project_voices），Agent 可在对话中直接读书检索原著、改编短剧/漫剧分集并给角色挑声线绑音色。⑦ 前端顶栏新增「原著」面板（书架与三种导入方式、目录/搜索结果/角色选角三栏工作台、章节阅读器与点击高亮跳章、跨标点与角色台词高级搜索、角色挖掘卡片），角色音色面板升级展示声线画像卡、候选片段试听选取、本地音视频上传/本机路径分析与 H3 平台音色 ID 双绑定。',
    '- **preview.13 新增「项目创作定位」与 AI 选项提问卡，内置片种 Skill 扩充，视频抽帧默认折叠并修复对话滚动乱跳**：① 新增「创作定位」面板（顶栏「对话」右侧）：一键选定漫剧/动态漫、真人短剧、企业宣传片、软件/App 产品宣传片、电商广告、MV/预告片等片种，管理创作目的、目标受众、投放平台、视觉画风、情绪基调、画幅、时长、节奏、核心故事/卖点、必现元素与禁忌红线；画幅修改自动同步项目默认生成比例，完善度实时评分并提示待补充项。② AI 全程感知创作定位：定位自动注入每一轮系统提示词（区分模板默认预设与用户已确认定位），新增 get_project_brief / update_project_brief 工具让 AI 在对话中主动读写定位；用户已说清楚的需求直接写入开干，不确定的关键方向通过 ask_user_question 工具生成可点选的交互式提问卡（支持单选/多选、推荐标记、自定义补充、「跳过，按你推荐方案」），点选提交后自动回填创作定位并自动开启新一轮继续创作（重复提交幂等保护，不会重复扣费开轮）。③ 内置 Skill 扩充 7 篇专业规范：builtin.creative-brief（创作定位共创）与漫剧、真人短剧、企业宣传片、软件/App 宣传片（强调真实 UI 截图做首帧、严禁 AI 假 UI 冒充）、电商带货广告、MV/概念预告专属规范，共 11 篇 Harness 规范可通过 read_skill_doc 与文档抽屉读取。④ 视频抽帧折叠进工具调用条：capture_video_frame 与其他工具一样默认收在对话中间的「工具调用」折叠条内，不再铺大卡片撑开消息流，历史遗留的抽帧大卡片也一并收拢；点开折叠条即可查看抽帧预览图与时间点。⑤ 对话滚动不再乱跳：向上翻阅历史时新消息、流式输出、工具卡片或图片加载完成都不会再把页面强拽到底部，右下角提供「回到底部查看最新回复」悬浮按钮，一键回到最新进度。',
    '- **preview.12 修复「设置了 16:9 却生成竖屏视频」的画幅参数传递问题**：① 根因：整条视频生成链路此前完全没有向视频上游传递结构化画幅参数 ratio，只在提示词里写了「16:9」文字，而 H3 等上游模型只识别结构化 ratio 字段、忽略提示词里的比例文字；不传 ratio 时上游默认 adaptive（自适应），因此多次出现 16:9 首帧生成出 4:7 竖屏（768×1344）的情况。② 现在画幅 ratio 贯通全链路：Agent generate_video 工具新增 ratio 枚举参数并在系统提示词与工具目录中明确「画幅必须传 ratio 参数，写在提示词里无效」；「视频制作」右侧生成面板在「时长」旁新增「画幅」下拉框（16:9 横屏 / 9:16 竖屏 / 4:3 / 3:4 / 1:1 / 21:9 / adaptive），默认自动跟随项目画幅 project.aspect；确认卡标题和摘要明确显示画幅，点「确认生成」前即可核对。③ 取值优先级：显式指定 ratio（兼容别名 aspectRatio）> 项目画幅 project.aspect > 16:9；非法画幅值在本地直接拒绝、不会发起付费上游调用。④ 视频适配器对 xai_video（Grok/TokenFree 兼容接口）发送顶层 ratio（绝不同时发送 aspect_ratio 以免触发上游比例冲突报错），并在准备请求参数时为所有旧格式任务兜底补齐 ratio；火山方舟 Ark 适配器按官方 --ratio 语法附带比例。⑤ 旧任务点击「重新生成/重试」时若原任务参数中缺少 ratio，会自动从关联卡片参数或项目画幅回填，重跑不会再变回竖屏。',
    '- **preview.11 旧任务取消/删除彻底打通 + Agent 批量读写文件、视频剪辑与视频某帧截图**：① 修复「旧任务无法取消、无法删除、切页面后正在跑的后台任务被显示成已取消」——根因是重试后的新 jobId 只存在卡片内存里、切页重挂载退回旧任务，以及取消的对话轮次未落盘生成卡片导致后台任务隐身；现在卡片 ID 实时持久化回服务端，对话轮被取消/失败时已提交的生成卡片也会立即保留在对话中，并明确提示「本轮对话回复已停止（已提交的后台任务仍在下方继续运行）」；所有确认单在 pending/executing 状态均可取消，取消已提交任务的确认单会同步取消底层真实后台任务，删除记录会先自动取消仍在运行的后台任务再隐藏卡片（不破坏账务审计、不删除已生成的媒体文件）；「视频制作」页取消也统一走强制取消，任何状态都能立即停。② 新增 read_project_files / write_project_files 批量读写文件工具（单次最多 32 个文件、总字节限额、逐项错误隔离、严格目录越界与符号链接防护）。③ 新增纯本地 FFmpeg 视频处理能力（不消耗任何模型生成额度）：capture_video_frame 在指定秒数截取视频画面入媒体库并直接显示在对话卡片中，返回的 mediaObjectId 可立即作为参考图或视频首帧继续生成；edit_video 支持裁剪时间段、多段保留去废片、调速（声音同步变速）、消音、改画幅与字幕烧录；concat_videos 支持把 2~30 段视频片段按顺序拼接成一个 MP4；剪辑与拼接均为后台任务，卡片实时显示进度、完成自动播放、可随时取消；同时修复了粗剪导出 MP4 未读取内置 ffmpeg 路径的问题。',
    '- **preview.10 对话落底、后台生成可视可控、附件粘贴与目录/网页工具大升级**：① 对话切换页面或会话后默认直接定位到最新消息底部，向上翻阅历史不被强制拽回；② 后台生图/生视频拆分为独立轮询通道与并发提交通道（上游画好秒级加载，慢生图提交不再阻塞已出图轮询），对话卡片实时显示协议、进度、错误码与上游真实报错原因，并提供立即生效的「取消生成」与「重新生成」（覆盖视频与 acceptance_unknown 提交异常，后者不再伪装成运行中）；Agent 也可通过 list_generations / check_generation_status / cancel_generation 查看真实报错与取消；③ 修复「火山方舟·视频」等 TokenFree 渠道被误配为 ark_video 打到 /api/v3 返回 403「当前服务拥挤」的问题——添加渠道支持手动选择接口类型、添加模型支持手动选用途类型，自动迁移把非火山官方域名配错渠道自愈为 xai_video 并停用 h3/seedance 上误开的文本对话能力；④ 输入框支持直接粘贴图片和文件（或点回形针选择），输入框上方显示缩略图预览，随消息发送并在对话气泡展示；视觉模型直接看图，纯文本模型自动获得 mediaObjectId 作为参考图/视频首帧；⑤ 项目支持绑定本地授权目录（新建项目须先选目录路径），Agent 可在授权目录内列目录、读文件、写文件、搜文件（严防越界与符号链接逃逸），新增免费免配置 Bing 网页搜索 web_search 与网页查看 web_fetch 工具。',
    '- **preview.9 对话零闪烁修复与 Codex 风格思考/工具折叠界面**：彻底根治 DeepSeek 等模型回复结束后输入框「停止 / 思考中」与对话框频繁闪烁的问题（旧逻辑在回合完成后用未刷新的 running 缓存重新认领该回合导致状态每秒多次死循环复活）；现在回合一旦结束立即锁定终态并同步修正本地缓存，按钮固定为简洁的圆形发送 / 停止一键切换，实时正文与持久化消息无缝衔接不再闪没重影。服务端接入真实思考流（DeepSeek 系列通过 reasoning_effort=low 开启思考并自动降级兼容不支持的上游，Anthropic/Gemini/中转网关返回的 thinking/reasoning_content 均实时转发），思考过程与工具调用统一折叠为默认收起的一行摘要（如「思考了 5 秒 · 调用了 1 个工具 · 用时 8 秒 ›」），点击可展开查看思考原文与格式化工具结果，刷新页面后依然保留；对话界面参考 Codex 重新设计：用户消息改为右侧柔和浅蓝胶囊、AI 回复无边框平铺、隐藏单独 tool 噪音消息、消息下方提供复制与重新生成轻量操作；底部输入框去掉外圈描边与聚焦蓝框，采用柔和无边框圆角容器。',
    '- **preview.8 紧急修复桌面端自动登录后白屏**：修复 preview.7 中工作台滚动重置副作用（useEffect）位于登录页/项目首页提前 return 之后，导致未登录首帧与自动登录成功后的 Hook 执行数量不一致（Rendered fewer hooks than expected），进而使整棵 React 组件树卸载白屏的问题；该副作用已移至所有提前 return 之前，并在应用最外层入口新增 RootErrorBoundary 兜底保护——即使未来出现未预期的界面渲染异常，也只会显示可一键恢复的提示卡片（仅重置本地界面布局偏好，绝不清除项目、剧本或 API Key），不会再出现整页空白。',
    '- **preview.7 对话可靠性、重试编辑与视频工作台大升级**：修复 OpenAI 兼容渠道（如 extralink 的 gpt-6.3-astra）Base URL 缺少 /v1 时请求打到网页导致「发送后无输出」的问题，升级自动迁移补齐 /v1 并对存量渠道自愈；上游失败/超时给出清晰中文原因并支持自动重试与截断容错；已发消息支持一键「重试」「编辑后重发」与「重新生成」（旧分支自动归档不混入上下文），失败卡片常驻可重试；对话页左侧栏与右侧计划报价栏均支持折叠/展开；原「专业模式」「粗剪」升级为顶栏直达的「视频制作」「视频编辑」页面，两页均内嵌可展开/收起的 AI 导演助手并与页面数据实时联动；视频制作打通「首帧画面 → 镜头视频（选模型/首帧/运动提示词/时长 + 实时分步进度 + 播放器预览）→ 选用入剪 / 一键汇总粗剪 → 视频编辑」完整闭环，视频编辑提供可视化视频/首帧素材库、真实视频播放器、字幕轨与「让 AI 帮我剪一版」；模型选择器过滤掉视频/向量等非文本模型，另修复了内嵌聊天滚动拽走外层页面、流式事件轮询竞态与顶栏会话校验循环刷新等问题。',
    '- **Agent 自我认知与自主配置 Harness**：Agent 现在清楚知道自己当前的大脑模型、所属渠道、协议、路由、限额与确认策略（可问「你是什么模型、用的哪个渠道」）；管理员可直接在对话里让它列渠道、从上游发现真实模型、发起新增/修改渠道、启用文本/图像/视频能力、切换大脑模型或调整运行参数——所有配置变更均生成确认卡，人工批准后才生效。',
    '- **API Key 密码框安全闭环**：模型工具参数、上下文、日志、审计、事件和聊天记录全程不接触密钥明文。需要密钥时确认卡自动出现密码输入框，密钥仅通过本次确认请求直达服务端用 AES-256-GCM 加密保存；修改渠道 Base URL 到不同域名/端口时强制要求重新输入 Key，防止旧密钥泄露给新主机。',
    '- **4 个内置 Harness Skill 规范 + 子模型安全委派**：新增内置规范「模型与渠道运维 `builtin.model-ops`」「专业影视剧本全流程 `builtin.screenplay-flow`」「图像与视频提示词工程 `builtin.prompt-craft`」「多模型协作导演 `builtin.pipeline-director`」（内置规范共 10 个），Agent 可随时用 `read_skill_doc` 阅读。`call_text_model` 可在服务端安全调用其他已启用文本模型当无工具子助手（审稿、翻译、提示词扩写），强制校验项目出境策略与对话/单轮预算。',
    '- **对话内生成闭环与图片/视频内嵌渲染**：对话里生图支持未验证可选参数（尺寸/负面提示词/多候选）自动按目标模型已验证能力降级，避免卡死；生成结果卡片自动轮询后台任务，拿到真实文件后直接内嵌渲染图片网格或视频播放器（鉴权读取，刷新后仍在）。',
    '- **安全 Markdown 渲染与专业剧本流程看板**：助手回复支持完整 Markdown 排版（标题、表格、代码块、列表、引用、粗斜体，白名单安全链接，原生 React 节点渲染绝不注入 HTML）；写入剧本/分镜或调用 `render_screenplay_flow` 时自动在对话中渲染专业影视流程看板（7 阶段管线、场次/角色对白/动作剧本排版、带首帧与视频预览的分镜卡网格、设定资产条、粗剪与导出进度，以及一键「下一步」指令和跳转工作台按钮），并支持一句话生成粗剪版本与导出审片包。',
    '- **全新浅色下载官网**：https://chuqicloud.github.io/Acme-Ai-Studio/ 改为清爽的浅色设计，自动展示当前最新版本，支持 Windows / Android 平台切换、下载线路测速切换、一键复制链接与手机扫码下载，提供简明安装说明。',
    '- **接入 LobeHub 官方模型与渠道图标**：桌面工作台与手机 App 中的模型、渠道与平台图标统一换用 LobeHub 官方矢量 Logo（火山方舟、豆包、DeepSeek、OpenAI、通义千问、智谱、MiniMax、Kimi、硅基流动、xAI、Claude、Gemini、即梦、可灵、海螺等），不再使用自绘图形。',
    '- **桌面端一键在线自动更新**：顶栏新增「更新」按钮，自动从 GitHub Pages 拉取签名清单并用编译内置公钥验证 Ed25519 签名；后台流式下载实时显示进度与速度，强制核对 SHA-256，点「立即重启并安装」自动关闭内置服务端并调用 NSIS 原地覆盖安装、保留全部项目数据并自动启动新版；支持开启「检测到新版本自动下载」。',
    '- **Android App 内在线检查与下载安装**：App 内直接验证官方签名清单，无需跳浏览器找链接；支持下载进度显示与加速镜像切换、分块流式 SHA-256 校验，通过内置原生 FileProvider 正确设置 APK MIME 类型调起系统安装界面覆盖升级。',
    '- **预览版序号精准比较**：签名更新清单新增 release_tag 与 Android version_code 字段，两个原生版本号相同的预览版（如 preview.1 与 preview.2）也能准确按序号判断升级与防降级。',
    '- **修复内置服务端与手机远程连接报错**：兼容历史 CRLF/LF 迁移校验和（自动升级为规范 LF 哈希，不改动业务数据），并在桌面「连接与桌面」卡片直接展示内置服务端真实错误原因；修复手机远程连接提示 crypto.getRandomValues must be defined 的问题。',
    '- **支持文本模型驱动全流程 Chat Agent**：模型配置现在支持文本模型（DeepSeek、豆包 Pro、Qwen、GLM、GPT-4o 及任意 OpenAI 兼容模型/接入点），可一键设为「对话大脑」，自动补齐 text.chat 能力、token 费率、路由分类与额度；也可以在「对话」页顶部直接一键选模型开聊。',
    '- **全流程智能操作与内置工具/Skill 文档**：Agent 新增直接落盘写工具（写剧本 save_script、建剧集/场次、批量建分镜 create_shots、改分镜 update_shot、建角色/场景/道具资产 create_asset、绑定参考图），并可直接下发图像/视频生成任务（支持参考图与首帧串联）。生图/生视频默认在对话里生成一键「确认生成」卡片（可开启「付费生成免确认」全自动执行）。对话页内置「工具与 Skill 文档」抽屉，Agent 自身也可通过 read_skill_doc / list_studio_tools 随时读取全部内置 Skill（6 个创作规范 + 4 个 Harness 规范）的完整规范与工具说明。',
    '- **全新配色与全局界面优化**：更换深海靛蓝深色主题，顶栏一键切换瓷白浅色主题；所有工作面板、剧本、资产、连续性、专业模式、粗剪、连接与桌面界面统一卡片与配色；自适应顶栏不再重叠挤压，左侧常驻「模型与密钥配置」快捷入口。',
    '- **「模型配置」三步接入与直接配 Key**：① 选平台预设（火山方舟豆包 / 阿里百炼 / 智谱 / 硅基流动 / OpenAI 兼容 / 自定义）→ ② 粘贴 API Key 一键从平台拉取真实模型列表（由电脑服务端内存代拉，明文不回传浏览器）→ ③ 勾选模型一键添加。自动匹配 Worker 支持的协议、自动启用、自动完成路由分类，无需再手动跑付费契约测试（契约矩阵折叠进高级区）。「平台与密钥」标签页可直接给每个渠道配置/更换 Key、查看脱敏尾号；图像与视频协议不同的渠道自动拆分并复用同一平台已保存的 Key。',
    '- **PC 打开即用，内置完整服务端**：Windows 安装包内置 Node 24 运行时、SQLite、后台 Worker 与静态 FFmpeg/FFprobe。双击启动自动拉起本机服务端并自动登录直接进入工作台，无需手填服务器地址；默认只监听 127.0.0.1。',
    '- **手机远程控制电脑（P2P 优先，自动回退加密中继）**：电脑「手机配对」二维码已包含一次性配对码与 P2P linkSecret，手机扫码或粘贴配对链接即可一键配对登录。链路优先使用 WebRTC P2P 打洞直连，打洞超时/断线自动回退到 AES-256-GCM 端到端加密的 WSS 中继，顶栏实时显示当前链路；请求按 ID 去重，重投不会重复执行或重复扣费。',
    '- **手机双模式：远程控制电脑 / 手机本地独立运行**：',
    '  - 远程模式：在手机上看分镜、审片批注、下发图像与视频生成任务给电脑后台跑（手机断开电脑仍继续执行）。',
    '  - 本地模式：电脑关机也能用，面向普通用户三步接入国内常用平台：① 选平台 ② 粘贴 API Key ③ 点「拉取可用模型列表」点选模型即可创作，无需记 Base URL、模型名或接口协议；高级设置仍可手改 Base URL、火山方舟 ep- 接入点与协议。',
    '  - 本地安全与可靠性：API Key 只存 expo-secure-store（Keystore / Keychain），作品立即下载保存到手机本地防止临时链接过期；本地生成 POST 提交遇到网络异常绝不盲重试（标记为 submit_unknown 供核对上游扣费），仅 GET 轮询失败重试。',
    '',
    '### 包含产物',
    '- **Android 手机 App**（包名 com.mryunqi.acmeaistudio）：`' + apkName + '`（版本 `' + version + '`，`versionCode=' + versionCode + '`），已用固定 release keystore 签名（沿用 `v0.2.0-preview.1` 同一把签名，可直接覆盖安装）。',
    '- **Windows 桌面工作台（内置服务端）**：`' + exeName + '`（Tauri 2 NSIS 安装包，编译时已固定更新验签公钥，可直接覆盖安装）。',
    '- **官方下载站与在线更新签名清单**：https://chuqicloud.github.io/Acme-Ai-Studio/ ，以及 `update-manifest.json` + `update-manifest.json.minisig`（同时供桌面端与 Android App 内在线验签更新，以及官网本地验真使用）。',
    '- **App 内在线更新闭环加固（preview.2）**：安装前强制二次流式核对 APK 大小与 SHA-256（仅允许安装本次会话内通过签名清单验真的安装包），修复取消下载误触发备用线路重试的问题；原生读取当前 versionCode 与构建 release tag，保证 preview.1→preview.2 同原生版本精准升级；桌面端更新源锁定为官方 Pages 地址且后台下载时不会被重复检查覆盖状态。',
    '- **首次升级提示**：0.2.4 及更早版本尚未内置「在线一键下载安装」逻辑，请先从上方官网下载 0.2.5 安装包手动覆盖安装一次（保留全部本地数据与配置）；升级到 0.2.5-preview.1 或 preview.2 后，后续版本即可直接在 App 内一键完成在线更新。',

    '- **SHA256SUMS.txt**：全部发布文件的 SHA-256 校验值。',
    '',
    '### Android 签名证书指纹（SHA-256）',
    '`' + certUpper + '`',
    '',
    '可用以下命令校验下载到的 APK：',
    '',
    '```bash',
    'apksigner verify --print-certs ' + apkName,
    '```',
    '',
    '### 服务端客户端升级提示配置（可选）',
    '在 `deploy/.env` 中设置后重启服务，手机端和桌面端会自动收到新版本提示（只提示不强制；如需最低强制版本再另设 `ACME_MIN_MOBILE_VERSION` / `ACME_MIN_DESKTOP_VERSION`）：',
    '',
    '```dotenv',
    'ACME_LATEST_MOBILE_VERSION=' + version,
    'ACME_DOWNLOAD_MOBILE_URL=' + baseUrl + '/' + apkName,
    'ACME_LATEST_DESKTOP_VERSION=' + version,
    'ACME_DOWNLOAD_DESKTOP_URL=' + baseUrl + '/' + exeName,
    '```',
    '',
  ].join('\n');
}

export function writeSha256Sums(dir, outFile) {
  const files = readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isFile())
    .map((name) => join(dir, name))
    .sort();
  const lines = files.map((f) => sha256Hex(readFileSync(f)) + '  ' + basename(f));
  writeFileSync(outFile, lines.join('\n') + '\n', 'utf8');
  return lines.length;
}

if (process.argv[1] && process.argv[1].endsWith('write-release-notes.mjs')) {
  const [version, tag, repo, outDir] = process.argv.slice(2);
  if (!version || !tag || !repo || !outDir) {
    console.error('Usage: node scripts/write-release-notes.mjs <version> <tag> <owner/repo> <release-dir>');
    process.exit(1);
  }
  const appJson = JSON.parse(readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), 'mobile', 'app.json'), 'utf8'));
  const versionCode = Number(appJson.expo?.android?.versionCode ?? 21);
  const notes = buildReleaseNotes({ version, tag, repo, versionCode });
  writeFileSync(join(dirname(outDir), 'release-notes.md'), notes, 'utf8');
  writeSha256Sums(outDir, join(outDir, 'SHA256SUMS.txt'));
  console.log('Wrote release-notes.md and SHA256SUMS.txt');
}
