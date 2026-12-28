// Built from skills/ by tools/build_skills.py
globalThis.studioCatalog = [
  {
    "id": "breakdown",
    "title": "剧本拆镜",
    "version": "1.0.0",
    "kind": "local",
    "scope": "batch",
    "units": 1,
    "after": [],
    "inputs": [
      "script",
      "shots"
    ],
    "output": "shotNotes",
    "tool": "derive.local",
    "description": "按剧本标出出镜人、景别与动作起止",
    "instructions": "# 剧本拆镜\n\n分析已选剧本段落和镜头。逐镜保留稳定镜号与引文，列出场次、角色造型、道具、昼夜、景别、动作起止、视线、镜轴、前后镜承接和时长。锁定台词逐字保留。对缺失和冲突只做标记。\n\n## 验收\n\n检查对白时长与动作是否冲突。待确认人物标明出处，不合并同名角色，不向正式镜头表写入。"
  },
  {
    "id": "style",
    "title": "统一画风",
    "version": "1.0.0",
    "kind": "local",
    "scope": "batch",
    "units": 1,
    "after": [],
    "inputs": [
      "styleReference",
      "brief"
    ],
    "output": "styleGuide",
    "tool": "derive.local",
    "description": "建立色板、光线、线条与禁改项",
    "instructions": "# 统一画风\n\n从已获授权的样图与创作要求提炼画风表，按色板、笔触、材质、光线方向、构图、景深与禁改项输出。标明全局规则和允许变化的镜头条件，按内容版本引用参考。\n\n## 验收\n\n逐项核对角色、场景、分镜和视频继承的画风版本。剧情中的时段变化保留色相依据，不能覆盖明确的品牌色和服饰锁定。"
  },
  {
    "id": "character",
    "title": "角色多视图",
    "version": "1.0.0",
    "kind": "image",
    "scope": "batch",
    "units": 4,
    "after": [
      "breakdown",
      "style"
    ],
    "inputs": [
      "identity",
      "look",
      "styleGuide"
    ],
    "output": "characterSheet",
    "tool": "image.reference",
    "description": "正面、侧面、背面与服饰细节",
    "instructions": "# 角色多视图\n\n每个角色按身份与本场造型分组。整理五官、体态、发色、服装分层、随身物、左右手和禁改项。先定同焦距、平视、中性站姿的正面，再以同一身份画侧面与背面，第四张记录关键配件、材质与颜色。\n\n## 验收\n\n四张图绑定同一造型和画风。核对身高比例、配件侧别、发型轮廓与色板，标出差异，缺任一视图都不得标记为完整。场内无人镜无需引用角色图。"
  },
  {
    "id": "scene",
    "title": "场景参考",
    "version": "1.0.0",
    "kind": "image",
    "scope": "batch",
    "units": 2,
    "after": [
      "breakdown",
      "style"
    ],
    "inputs": [
      "location",
      "time",
      "styleGuide"
    ],
    "output": "sceneRefs",
    "tool": "image.reference",
    "description": "空间全景与地标细节，标注光向",
    "instructions": "# 场景参考\n\n按场地、时间、天气分组。第一张为空镜全景，记录地平线、入口、地标、光源和轴线。第二张是同场地关键道具或建筑细节。两图共同附上方位与光照注记。\n\n## 验收\n\n核对地标位置、尺度与光源。明确剧情变化发生的镜号，禁止把未来镜头的灯光状态带到前一镜。"
  },
  {
    "id": "board",
    "title": "分镜构图",
    "version": "1.0.0",
    "kind": "image",
    "scope": "shot",
    "units": 1,
    "after": [
      "breakdown",
      "style",
      "character",
      "scene"
    ],
    "inputs": [
      "shotNotes",
      "styleGuide",
      "sceneRefs",
      "characterSheet?"
    ],
    "output": "boardFrame",
    "tool": "image.reference",
    "description": "逐镜绑定设定，构图并输出首帧",
    "instructions": "# 分镜构图\n\n按镜头景别、机位、人物位置、动作起点与视线构图。复用指定画风、出场造型和场景版本。按身份、环境、构图标注图像用途。无角色的空镜不带入人物。\n\n## 验收\n\n逐镜检查比例、轴线、光照、画面边界、字幕安全区和角色服装。输出可追溯的首帧，禁止用占位图冒充合格素材。"
  },
  {
    "id": "motion",
    "title": "镜头试拍",
    "version": "1.0.0",
    "kind": "video",
    "scope": "shot",
    "units": 5,
    "after": [
      "board"
    ],
    "inputs": [
      "boardFrame",
      "camera",
      "duration"
    ],
    "output": "videoTake",
    "tool": "video.firstFrame",
    "description": "用分镜作首帧，生成每镜 5 秒候选",
    "instructions": "# 镜头试拍\n\n把指定首帧、运镜、主体运动、节奏与结束姿态转成镜头描述。继承首帧中的造型、光向与背景，明确镜头速度、移动方向、允许变化和应保持静止的元素。\n\n## 验收\n\n核对首帧来源、时长、比例、人物漂移、运动连续性及穿帮。只写候选和质检记录，保留原入剪版本。"
  }
];
