# P0-04 / 真实模型联调与 P0-01 基准样片证据

## 结论摘要

- **文本真实模型联调（通过服务端正式代码路径）**：`glm-5.3-flash` 经 `https://apis.extralink.net/v1`（`openai_compatible`）通过 Pi Agent 规划链路完成对话 turn，状态 `completed`，真实调用只读工具 `list_shots`（`agent_tool_audit` 记录 `resultCode = ok`，耗时 4ms）。模型准确列出 6 镜标题、每镜 125 帧 ÷ 25fps = 5 秒、合计 30 秒，并指出含阿遥的镜头为第 2、3、5、6 镜（第 1、4 镜仅场景），与项目镜头和资产绑定一致。token 用量 `tokensIn = 4890`、`tokensOut = 402`、`tokensCacheRead = 3392`。
- **图像真实模型联调（通过服务端正式 API + `createWorkerLoop` + `job_charge`）**：`gpt-image-2.6` 完成 1 张文生图（`image.generate`）+ 5 张参考首镜关键帧的图生图（`image.reference`），6/6 全部 `succeeded`、候选图状态全部 `ready`，每张 `job_charge` 均为 `unit = image, units = 1, unit_amount = 200, amount = 200, basis = upstream_usage`（按张计费，未按秒误计费），`job.channel_id` 均已绑定，`media_object` 与 `project_file` 独立落盘。
- **限外发防线**：项目 `egressPolicy = internal_only` 下发起外部 `image.generate` 返回 HTTP `403 FORBIDDEN`，未提交到外部网关。证据 JSON 经脚本检查不包含 API Key。
- **Skill 批量生成真实模型联调（通过 `/skill-quotes` → `confirm` → outbox 自动建批 → `createWorkerLoop`）**：组合 `builtin.breakdown` + `builtin.style`（本地 `derive.local`，0 分/次）与 `builtin.scene`（2 张 `image.reference` 真实图），报价总额 400 分（2 图 × 200 分）。**未调用 `POST /batch`**，确认后批次由 worker `drainOutbox` 消费事务内写入的 `batch.confirm` outbox 自动创建并跑到 `completed`（验证断网/关页也能启动批次）。4 个节点/作业全部 `succeeded`：图像 job 的 `payload.model = gpt-image-2.6`（不再是 `mock-image`），`payload.prompt` 是编译冻结的场景设定全文（含「南岬灯塔（暮色）— 红白条纹灯塔、松林山脊、铁索吊桥、暮色海雾」，不再是 `skill_package_id:output_slot` 拼接），按 `unit=image` 每张 200 分计费（`basis=upstream_usage`）；本地 0 元 `derive.local` 正常派发（验证 0 元步骤不误拦），`artifact_lineage` 落 4 行，预算预留 `amount=400` 自动转为 `status=settled, settled_amount=400`。详见 `skill-batch-integration-evidence.json`。
- **P0-01 基准样片**：`output/baseline-sample/muxin-signal-baseline-30s-1080p.mp4`（不入库二进制，由 `scripts/build-baseline-sample.mjs` 复现生成），1920×1080、25/1 fps、精确 750 帧、时长 30.016s（30–60 秒验收区间内），H.264 视频 + AAC 48kHz 立体声音轨，烧录微软雅黑中文字幕并附 `.srt` 文件。7 项结构 QC 全部通过。首镜灯室完全熄灭（贴合台词「那座灯塔，已经熄灭七年了」），第 4 镜为灯室近景特写、暖光初亮（贴合景别「近景」与守塔人画外音「风停了。」，配无线电带通音效），第 2/3/5/6 镜橙色风衣/围巾/黑发/背包跨镜一致，均已逐张人工目视核对。

## 联调中发现并修复的真实生产缺陷（对应提交）

1. **图像任务漏绑 `channelId`**（`6a12c51`）：`image-generation.ts` 入队 `image.candidate` 未传 `channelId`，导致 `job.channel_id = NULL`，绕过渠道密钥、限流、限外发预检与按张计费；已补齐 `channelId` 与 `payload.kind = 'image'`。
2. **OpenAI 兼容渠道图像任务走 mock HTTP 适配器**（`6a12c51`）：原先发送无 `Authorization` 的 mock 协议请求。新增 `server/src/adapters/image.ts`（`createOpenAIImageAdapter`），按 `openai_compatible`/`deepseek` 协议路由图像任务，注入解密后的 `Bearer` 密钥，桥接同步响应到 worker `accepted -> poll -> collect` 状态机；超时与 5xx 归类为 `unknown`（受理结果不确定）绝不盲目重试，422/401 归类 `rejected`，429 归类 `retryable`。
3. **参考图被网关静默忽略（协议错配）**（`aab66b3`）：实测向 `/images/generations` 发送 JSON `image`（data URL 数组）会返回 HTTP 200 但完全忽略参考图（灯塔从画面右侧变到左侧、画风偏离）。改为有 `references` 时走 `multipart/form-data` 的 `POST {baseUrl}/images/edits`，把 `private://` / `media_object.id` 解析为真实字节填入 `image` 文件字段，纯文生图保持 JSON `/images/generations`。修复后第 4 镜灯塔位置与原图完全一致且灯室点亮暖黄光束，第 2/3/5/6 镜角色与场景跨镜一致。
4. **Chat 重试生成新消息 ID 导致重复付费 turn**（`774b278`）：`ChatPanel` 原先在 `mutationFn` 内调用 `clientMessageId()`，网络失败重试会生成新 key；现改为 `createChatClientIdStore` 在同一草稿确认成功前复用同一 `clientMessageId`（附 `chatClientId.test.mjs` 5 项测试）。
5. **图像按秒误计费**（`075624c`）：上游 mock 返回 `billed_seconds` 导致图像按 5 秒扣费；已修复 `findRate` 优先匹配规范单位并忽略非时长单位的 `billed_seconds`。

## 未完成 / 未验证边界（如实说明，未伪造）

- **Grok（xAI）与 Seedance（火山方舟）真实视频联调未执行**：服务端 `server/src/adapters/video.ts` 仅实现了 `xai_video` 和 `ark_video` 两种真实视频协议（其他协议回退到 mock 适配器），但本机环境变量与 `config.yaml` 中均无 xAI 或火山方舟 API 密钥。
- **替代视频通道 `mcode-tools` 额度阻断**：实测 `connector__matrix__submit_video_generation`（`MiniMax-Hailuo-2.3` 6s 768P `first_frame`）返回 `code = 402`（套餐额度不足且账户关闭积分自动抵扣），`connector__matrix__synthesize_speech`（TTS）与 `connector__matrix__describe_images` 同样返回 `402` 套餐余额耗尽。按要求未重试。原始脱敏报文见 `video-tts-blockers.json`。
- **因此交付样片为「动态分镜（animatic）」而非动态视频模型成片**：画面是上述 6 张真实模型首帧经本机 `ffmpeg` 按各镜 `cameraMove`（`truck`/`tracking`/`dolly`/`static`/`pull`）做的推拉横移运镜；配音是本机 Windows SAPI（`Microsoft Huihui Desktop` 中文女声，守塔人降速降调）合成的真实中文语音，海风底音为 `ffmpeg anoisesrc` 合成。
- **服务端 P3-09 渲染器能力边界**：`server/src/domain/render-engine.ts` 对所有素材统一加 `-loop 1` 且 `-an`（丢弃音轨），设计用途是把静态分镜图渲染为粗剪预览，不支持动态视频片段剪辑与对白/混音轨合成，因此成片合成在本机 `ffmpeg` 完成。
- **云端视觉复核接口不可用**：`describe_images` 返回 402，已改用本模型原生读图能力对 6 张首帧与成片抽帧逐张目视核对；未做专业评审的人脸像素级相似度打分。

## 文件说明

- `integration-evidence.json`：服务端文本 turn、工具审计、6 次图像生成的任务句柄、耗时、SHA-256、字节数、`job_charge` 与 `internal_only` 拦截证据。
- `video-tts-blockers.json`：Grok/Seedance 缺密钥、Hailuo 视频与云端 TTS 402 的原始返回码与脱敏说明，以及替代方案诚实边界。
- `media/shot01-keyframe.png` … `media/shot06-keyframe.png`：服务端生成的 6 张首帧原图。
- `media/edits-probe.png`：multipart `/images/edits` 早期直连验证图（灯塔点亮光束、构图保持不变）。
- `audio/tts-01.wav` … `tts-06.wav`：本机 SAPI 合成的 6 段中文配音。

## 复现命令

```powershell
cd server; npm run build; cd ..
node scripts/real-model-integration.mjs   # 生成联调证据与 6 张首帧（需在 config.yaml 配置 extralink 或设 ACME_LLM_API_KEY）
node scripts/build-baseline-sample.mjs    # 合成 30s 1080p 成片并输出 sample-build-report.json
```
