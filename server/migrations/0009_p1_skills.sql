-- P1-09 Skill registry: built-in and team packages, manifest validation, release/status lifecycle,
-- per-project grants and version rollback (PostgreSQL).
-- A package release is identified by (package_id, version). Release content (title, manifest,
-- instructions, tools, hashes, source, license) is immutable once written; lifecycle status is
-- mutable per transition rules. Built-in packages use the reserved "builtin." namespace and are
-- seeded here as published; team packages are imported by an instance administrator.
-- skill_grant grants a published release to a project (active/revoked); skill_pin pins a project
-- to an older granted release (rollback) without changing releases or historical batches.
-- skill_audit is an append-only record of imports, status changes, grants, revocations and pins.

CREATE TABLE skill_release (
  id text NOT NULL PRIMARY KEY,
  package_id text NOT NULL CHECK (length(btrim(package_id)) > 0),
  version text NOT NULL CHECK (length(btrim(version)) > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  description text NOT NULL DEFAULT '',
  kind text NOT NULL CHECK (kind IN ('local', 'image', 'video', 'workflow', 'guide')),
  scope text NOT NULL DEFAULT 'shot' CHECK (scope IN ('batch', 'shot', 'character-look', 'scene')),
  origin text NOT NULL CHECK (origin IN ('builtin', 'team')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sandbox', 'published', 'disabled', 'retired')),
  tools jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tools) = 'array'),
  requires jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(requires) = 'array'),
  provides jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(provides) = 'array'),
  permissions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(permissions) = 'array'),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  instructions text NOT NULL DEFAULT '',
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  source text NOT NULL DEFAULT 'builtin' CHECK (length(btrim(source)) > 0),
  license text NOT NULL DEFAULT 'internal' CHECK (length(btrim(license)) > 0),
  checksum text NOT NULL CHECK (length(checksum) = 64),
  signed_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_by text REFERENCES app_user (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CONSTRAINT skill_release_package_version_unique UNIQUE (package_id, version),
  CONSTRAINT skill_release_published_shape CHECK (status NOT IN ('published', 'disabled', 'retired') OR published_at IS NOT NULL)
);
CREATE INDEX skill_release_package_idx ON skill_release (package_id, status);
CREATE INDEX skill_release_status_idx ON skill_release (status);

CREATE TABLE skill_grant (
  id text NOT NULL PRIMARY KEY,
  release_id text NOT NULL REFERENCES skill_release (id) ON DELETE RESTRICT,
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  granted_by text REFERENCES app_user (id) ON DELETE SET NULL,
  revoked_by text REFERENCES app_user (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT skill_grant_release_project_unique UNIQUE (release_id, project_id),
  CONSTRAINT skill_grant_revoked_shape CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE INDEX skill_grant_project_idx ON skill_grant (project_id, status);

CREATE TABLE skill_pin (
  project_id text NOT NULL REFERENCES project (id) ON DELETE CASCADE,
  package_id text NOT NULL CHECK (length(btrim(package_id)) > 0),
  release_id text NOT NULL REFERENCES skill_release (id) ON DELETE RESTRICT,
  pinned_by text REFERENCES app_user (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, package_id)
);
CREATE INDEX skill_pin_release_idx ON skill_pin (release_id);

CREATE TABLE skill_audit (
  id text NOT NULL PRIMARY KEY,
  release_id text REFERENCES skill_release (id) ON DELETE RESTRICT,
  project_id text REFERENCES project (id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('imported', 'status_changed', 'granted', 'revoked', 'pinned', 'rolled_back', 'unpinned')),
  actor_user_id text REFERENCES app_user (id) ON DELETE SET NULL,
  note text NOT NULL DEFAULT '',
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_audit_release_idx ON skill_audit (release_id, created_at);
CREATE INDEX skill_audit_project_idx ON skill_audit (project_id, created_at);

CREATE FUNCTION skill_release_content_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.package_id <> OLD.package_id OR NEW.version <> OLD.version
     OR NEW.title <> OLD.title OR NEW.description <> OLD.description OR NEW.kind <> OLD.kind
     OR NEW.scope <> OLD.scope OR NEW.origin <> OLD.origin OR NEW.content_hash <> OLD.content_hash
     OR NEW.checksum <> OLD.checksum OR NEW.instructions <> OLD.instructions
     OR NEW.manifest::text <> OLD.manifest::text OR NEW.tools::text <> OLD.tools::text
     OR NEW.requires::text <> OLD.requires::text OR NEW.provides::text <> OLD.provides::text
     OR NEW.permissions::text <> OLD.permissions::text OR NEW.source <> OLD.source OR NEW.license <> OLD.license
     OR NEW.signed_by IS DISTINCT FROM OLD.signed_by THEN
    RAISE EXCEPTION 'immutable: skill_release content cannot be modified; import a new version' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER skill_release_content_stable
  BEFORE UPDATE ON skill_release
  FOR EACH ROW EXECUTE FUNCTION skill_release_content_immutable();

CREATE FUNCTION skill_audit_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'append-only: % is not allowed on skill_audit', TG_OP USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER skill_audit_no_update BEFORE UPDATE ON skill_audit FOR EACH ROW EXECUTE FUNCTION skill_audit_append_only();
CREATE TRIGGER skill_audit_no_delete BEFORE DELETE ON skill_audit FOR EACH ROW EXECUTE FUNCTION skill_audit_append_only();
CREATE TRIGGER skill_audit_no_truncate BEFORE TRUNCATE ON skill_audit FOR EACH STATEMENT EXECUTE FUNCTION skill_audit_append_only();

-- Built-in catalog seeded as published.
INSERT INTO skill_release (id, package_id, version, title, description, kind, scope, origin, status, tools, requires, provides, permissions, manifest, instructions, content_hash, source, license, checksum, created_at, updated_at, published_at) VALUES
('builtin-breakdown-1.0.0', 'builtin.breakdown', '1.0.0', '剧本拆镜', '按剧本标出出镜人、景别与动作起止', 'local', 'batch', 'builtin', 'published', '["derive.local"]'::jsonb, '["script","shots"]'::jsonb, '["shotNotes"]'::jsonb, '[]'::jsonb, '{"id":"breakdown","kind":"local","scope":"batch","units":1,"after":[],"inputs":["script","shots"],"output":"shotNotes","tool":"derive.local"}'::jsonb, '---
name: breakdown
description: 按剧本标出出镜人、景别与动作起止
---

# 剧本拆镜

分析已选剧本段落和镜头。逐镜保留稳定镜号与引文，列出场次、角色造型、道具、昼夜、景别、动作起止、视线、镜轴、前后镜承接和时长。锁定台词逐字保留。对缺失和冲突只做标记。

## 验收

检查对白时长与动作是否冲突。待确认人物标明出处，不合并同名角色，不向正式镜头表写入。
', 'c16d309eb4d2c564ebd31c43fdc1217dcd29733462fcb1f8a9734579339fb8f3', 'builtin', 'internal', '1f7edb1f331dd2c976a16885e868b27b8e0e8f187ca33c352cd9af48e0013495', now(), now(), now()),
('builtin-style-1.0.0', 'builtin.style', '1.0.0', '统一画风', '建立色板、光线、线条与禁改项', 'local', 'batch', 'builtin', 'published', '["derive.local"]'::jsonb, '["styleReference","brief"]'::jsonb, '["styleGuide"]'::jsonb, '[]'::jsonb, '{"id":"style","kind":"local","scope":"batch","units":1,"after":[],"inputs":["styleReference","brief"],"output":"styleGuide","tool":"derive.local"}'::jsonb, '---
name: style
description: 建立色板、光线、线条与禁改项
---

# 统一画风

从已获授权的样图与创作要求提炼画风表，按色板、笔触、材质、光线方向、构图、景深与禁改项输出。标明全局规则和允许变化的镜头条件，按内容版本引用参考。

## 验收

逐项核对角色、场景、分镜和视频继承的画风版本。剧情中的时段变化保留色相依据，不能覆盖明确的品牌色和服饰锁定。
', 'fcf3f44839bbbe8ea99b43e1f5c643dfa418a817057e45fe17d76c987149718d', 'builtin', 'internal', '9aab152e22aa83f237da8bfa82e49cf3d73de85722d421245d0cf96b544a616d', now(), now(), now()),
('builtin-character-1.0.0', 'builtin.character', '1.0.0', '角色多视图', '正面、侧面、背面与服饰细节', 'image', 'batch', 'builtin', 'published', '["image.reference"]'::jsonb, '["identity","look","styleGuide"]'::jsonb, '["characterSheet"]'::jsonb, '[]'::jsonb, '{"id":"character","kind":"image","scope":"batch","units":4,"after":["breakdown","style"],"inputs":["identity","look","styleGuide"],"output":"characterSheet","tool":"image.reference"}'::jsonb, '---
name: character
description: 正面、侧面、背面与服饰细节
---

# 角色多视图

每个角色按身份与本场造型分组。整理五官、体态、发色、服装分层、随身物、左右手和禁改项。先定同焦距、平视、中性站姿的正面，再以同一身份画侧面与背面，第四张记录关键配件、材质与颜色。

## 验收

四张图绑定同一造型和画风。核对身高比例、配件侧别、发型轮廓与色板，标出差异，缺任一视图都不得标记为完整。场内无人镜无需引用角色图。
', '9bad25b370689b1953b4507e517bec7b1f58ed1fb76e04f75356aa75c70de987', 'builtin', 'internal', 'e793553d431a229474ea82876e4c45c07050a8570d05f72df087c5b8aa4d4a7e', now(), now(), now()),
('builtin-scene-1.0.0', 'builtin.scene', '1.0.0', '场景参考', '空间全景与地标细节，标注光向', 'image', 'batch', 'builtin', 'published', '["image.reference"]'::jsonb, '["location","time","styleGuide"]'::jsonb, '["sceneRefs"]'::jsonb, '[]'::jsonb, '{"id":"scene","kind":"image","scope":"batch","units":2,"after":["breakdown","style"],"inputs":["location","time","styleGuide"],"output":"sceneRefs","tool":"image.reference"}'::jsonb, '---
name: scene
description: 空间全景与地标细节，标注光向
---

# 场景参考

按场地、时间、天气分组。第一张为空镜全景，记录地平线、入口、地标、光源和轴线。第二张是同场地关键道具或建筑细节。两图共同附上方位与光照注记。

## 验收

核对地标位置、尺度与光源。明确剧情变化发生的镜号，禁止把未来镜头的灯光状态带到前一镜。
', 'b395600221c8a6901db9e4ca5f57010a1f949be3aabd5dd7b8039feb32e70f29', 'builtin', 'internal', '9c7d8d5ef9947d286645321f62da16868cfd4ea3631cc2ca81f3b51fcb26f731', now(), now(), now()),
('builtin-board-1.0.0', 'builtin.board', '1.0.0', '分镜构图', '逐镜绑定设定，构图并输出首帧', 'image', 'shot', 'builtin', 'published', '["image.reference"]'::jsonb, '["shotNotes","styleGuide","sceneRefs","characterSheet"]'::jsonb, '["boardFrame"]'::jsonb, '[]'::jsonb, '{"id":"board","kind":"image","scope":"shot","units":1,"after":["breakdown","style","character","scene"],"inputs":["shotNotes","styleGuide","sceneRefs","characterSheet?"],"output":"boardFrame","tool":"image.reference"}'::jsonb, '---
name: board
description: 逐镜绑定设定，构图并输出首帧
---

# 分镜构图

按镜头景别、机位、人物位置、动作起点与视线构图。复用指定画风、出场造型和场景版本。按身份、环境、构图标注图像用途。无角色的空镜不带入人物。

## 验收

逐镜检查比例、轴线、光照、画面边界、字幕安全区和角色服装。输出可追溯的首帧，禁止用占位图冒充合格素材。
', '520b48825646fc92d0e994b7bdfa1d8f0373213d777e27a30ecbaee58f876a53', 'builtin', 'internal', 'bdff24302e168071265d5b0bd56c8dd2554fcd502edf484c33d7b87b8bb0cbff', now(), now(), now()),
('builtin-motion-1.0.0', 'builtin.motion', '1.0.0', '镜头试拍', '用分镜作首帧，生成每镜 5 秒候选', 'video', 'shot', 'builtin', 'published', '["video.firstFrame"]'::jsonb, '["boardFrame","camera","duration"]'::jsonb, '["videoTake"]'::jsonb, '[]'::jsonb, '{"id":"motion","kind":"video","scope":"shot","units":5,"after":["board"],"inputs":["boardFrame","camera","duration"],"output":"videoTake","tool":"video.firstFrame"}'::jsonb, '---
name: motion
description: 用分镜作首帧，生成每镜 5 秒候选
---

# 镜头试拍

把指定首帧、运镜、主体运动、节奏与结束姿态转成镜头描述。继承首帧中的造型、光向与背景，明确镜头速度、移动方向、允许变化和应保持静止的元素。

## 验收

核对首帧来源、时长、比例、人物漂移、运动连续性及穿帮。只写候选和质检记录，保留原入剪版本。
', 'd84167eb6e686ba42ea3fae7d43ca53673243026580a4c5680e47498a94ddb39', 'builtin', 'internal', 'f7f9322c88d8fc80596ba5e96e3977f6523c892e3e7ebc2de381e2339377a918', now(), now(), now());
