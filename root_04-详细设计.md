# D4：详细设计说明书

## 文档说明

本文基于以下两个迭代方向进行详细设计：

1. 考勤数据云端持久化与教师安全鉴权。
2. 弹幕 WebSocket 实时同步与名单导入强校验。

设计目标是在保留静态站点前端的前提下，通过安全登录、云数据库、服务器端权限校验、事务审计、WebSocket 实时通信和导入校验，实现跨设备考勤持久化、教师身份可信、弹幕可靠推送及名单数据准确性。

---

## 1. 数据设计

### 1.1 数据库总体约定

示例数据库采用 PostgreSQL。字符串主键优先使用 `UUID`，时间字段统一使用 `TIMESTAMPTZ`，创建和修改操作均记录时间和操作人。

公共约定：

| 字段或约定 | 说明 |
|---|---|
| `id UUID` | 各资源的唯一主键 |
| `created_at TIMESTAMPTZ` | 记录创建时间 |
| `updated_at TIMESTAMPTZ` | 记录更新时间 |
| `deleted_at TIMESTAMPTZ` | 逻辑删除时间；空值表示未删除 |
| `course_id UUID` | 课程或课堂租户边界 |
| `operator_id UUID` | 执行敏感操作的用户ID |
| `idempotency_key TEXT` | 客户端幂等标识，用于防止重复提交 |

数据访问采用三层控制：

1. API 在业务代码中校验登录会话、角色和课程成员关系。
2. 数据库使用 RLS，仅允许已认证主体读取或修改其权限范围内的数据。
3. 数据库账号按运行环境隔离：应用账号不能绕过RLS直接执行不必要的跨课程操作，迁移账号仅在部署时使用。

### 1.2 用户与角色鉴权表

#### 表名：`users`

用户主表保存身份认证提供商返回的用户信息，不保存明文口令。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 系统内部用户ID |
| `identity_provider` | VARCHAR(50) | NOT NULL | 与`provider_subject`联合唯一索引 | 身份提供商，如OIDC或OAuth |
| `provider_subject` | VARCHAR(255) | NOT NULL | 与`identity_provider`联合唯一索引 | 身份提供商的用户唯一标识 |
| `display_name` | VARCHAR(100) | NOT NULL | 普通索引可按需建立 | 显示名称 |
| `email` | VARCHAR(255) | NULL | 不公开展示时可建立普通索引 | 身份提供商返回的邮箱 |
| `is_active` | BOOLEAN | NOT NULL，DEFAULT true | 普通索引 | 是否允许登录和执行操作 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 创建时间 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 更新时间 |
| `deleted_at` | TIMESTAMPTZ | NULL | 普通索引 | 逻辑删除时间 |

约束：

- 联合唯一约束：`UNIQUE(identity_provider, provider_subject)`。
- 禁止业务接口直接修改 `provider_subject`。
- 禁止保存在前端的明文口令字段进入此表。

权限：

- 用户只能读取自己的公开资料。
- 教师只能读取所负责课程的成员基本信息。
- 管理员可维护用户状态和角色。

#### 表名：`roles`

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | SMALLINT | PRIMARY KEY | 主键索引 | 角色ID |
| `name` | VARCHAR(50) | NOT NULL，UNIQUE | 唯一索引 | 角色名称：student、assistant、teacher、admin |
| `description` | VARCHAR(255) | NOT NULL | 无 | 角色说明 |
| `is_active` | BOOLEAN | NOT NULL，DEFAULT true | 普通索引 | 是否启用 |

固定角色至少包括：`student`、`assistant`、`teacher`、`admin`。

#### 表名：`course_memberships`

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 成员关系ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与`user_id`联合唯一索引 | 所属课程 |
| `user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 用户ID |
| `role_id` | SMALLINT | NOT NULL，FOREIGN KEY -> roles(id) | 普通索引 | 课程内角色 |
| `is_active` | BOOLEAN | NOT NULL，DEFAULT true | 普通索引 | 成员关系是否有效 |
| `assigned_by` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 分配角色的管理员或教师 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 创建时间 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 更新时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, user_id)`。
- 一个用户在一个课程中只保留一个有效角色。
- 角色变更应写入审计日志，不允许只修改前端菜单。

权限：

- 教师和助教只能查询或维护自己课程内的成员关系。
- 学生只能读取本人和课程公开成员的必要字段。
- 管理员可按授权范围维护课程成员。

### 1.3 课程、名单与考勤表

#### 表名：`courses`

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 课程ID |
| `name` | VARCHAR(150) | NOT NULL | 普通索引 | 课程名称 |
| `code` | VARCHAR(50) | NOT NULL，UNIQUE | 唯一索引 | 课程代码 |
| `owner_user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 课程负责人 |
| `is_active` | BOOLEAN | NOT NULL，DEFAULT true | 普通索引 | 是否开放使用 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 创建时间 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 更新时间 |

#### 表名：`student_rosters`

此表保存每个课程确认导入后的有效名单。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 名单记录ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与`student_no`联合唯一索引 | 所属课程 |
| `student_no` | VARCHAR(50) | NOT NULL | 与`course_id`联合唯一索引；普通索引 | 学号 |
| `student_name` | VARCHAR(100) | NOT NULL | 普通索引可按需建立 | 姓名 |
| `class_name` | VARCHAR(100) | NULL | 普通索引可按需建立 | 班级 |
| `user_id` | UUID | NULL，FOREIGN KEY -> users(id) | 普通索引 | 已绑定用户时可填写 |
| `source_import_id` | UUID | NOT NULL，FOREIGN KEY -> roster_imports(id) | 普通索引 | 来源导入批次 |
| `is_active` | BOOLEAN | NOT NULL，DEFAULT true | 普通索引 | 是否在名单中 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 创建时间 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 更新时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, student_no)`。
- `student_no` 最终格式由课程配置中的正则表达式校验，不能只依赖数据库长度。
- 姓名不能为空或仅为空白字符。
- 导入和重复学号冲突在后端事务中处理。

#### 表名：`roster_imports`

| 字段 | 类型 | 约束 | 素引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 导入任务或批次ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 普通索引 | 所属课程 |
| `operator_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 操作教师 |
| `file_name` | VARCHAR(255) | NOT NULL | 无 | 上传文件名 |
| `file_type` | VARCHAR(10) | NOT NULL，CHECK IN ('csv','xls','xlsx') | 普通索引 | 文件类型 |
| `status` | VARCHAR(20) | NOT NULL，CHECK IN ('validating','validated','imported','failed','expired') | 普通索引 | 导入状态 |
| `total_rows` | INTEGER | NOT NULL，DEFAULT 0 | 无 | 文件总行数 |
| `valid_rows` | INTEGER | NOT NULL，DEFAULT 0 | 无 | 校验通过行数 |
| `invalid_rows` | INTEGER | NOT NULL，DEFAULT 0 | 无 | 校验失败行数 |
| `error_summary` | JSONB | NOT NULL，DEFAULT '{}'::jsonb | 无 | 错误统计 |
| `validated_snapshot` | JSONB | NULL | 无 | 校验通过但未入库的数据快照 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 校验时间 |
| `expires_at` | TIMESTAMPTZ | NOT NULL | 普通索引 | 校验任务过期时间 |

约束：

- 正式导入必须使用状态为 `validated` 且未过期的任务。
- 临时文件解析后应删除；`validated_snapshot` 只保存脱敏名单字段。
- 正式导入使用数据库事务写入，并更新原任务状态。

#### 表名：`attendance_records`

考勤记录表保存云端最终状态。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 考勤记录ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与`attendance_date`、`student_no`联合唯一索引 | 所属课程 |
| `attendance_date` | DATE | NOT NULL | 与课程、学生联合索引 | 考勤日期 |
| `student_no` | VARCHAR(50) | NOT NULL | 与课程、日期联合索引 | 学生学号 |
| `student_roster_id` | UUID | NOT NULL，FOREIGN KEY -> student_rosters(id) | 普通索引 | 名单记录 |
| `status` | VARCHAR(20) | NOT NULL，CHECK IN ('present','late','absent','leave','excused') | 普通索引；课程、日期联合索引 | 考勤状态 |
| `source` | VARCHAR(20) | NOT NULL，CHECK IN ('teacher','import','system') | 普通索引 | 状态来源 |
| `last_modifier_id` | UUID | NULL，FOREIGN KEY -> users(id) | 普通索引 | 最后修改人 |
| `last_change_reason` | VARCHAR(500) | NULL | 无 | 最后一次修改原因 |
| `client_change_id` | VARCHAR(100) | NULL | 与课程联合唯一索引或幂等表联合索引 | 客户端批量同步幂等标识 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 首次创建时间 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 最后更新时间 |
| `deleted_at` | TIMESTAMPTZ | NULL | 普通索引 | 逻辑删除时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, attendance_date, student_no)`。
- 学生学号必须存在于该课程有效名单中。
- 状态修改必须写入 `attendance_change_logs`。
- 禁止普通用户直接物理删除考勤记录。

索引：

- `CREATE INDEX idx_attendance_course_date ON attendance_records(course_id, attendance_date);`
- `CREATE INDEX idx_attendance_student ON attendance_records(course_id, student_no);`
- `CREATE UNIQUE INDEX uq_attendance_client_change ON attendance_records(course_id, client_change_id) WHERE client_change_id IS NOT NULL;`

#### 表名：`attendance_change_logs`

考勤修改明细表保存每次变更原值和新值。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 修改记录ID |
| `attendance_id` | UUID | NOT NULL，FOREIGN KEY -> attendance_records(id) | 普通索引 | 考勤记录 |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 普通索引；与时间联合索引 | 所属课程 |
| `student_no` | VARCHAR(50) | NOT NULL | 普通索引 | 学生学号 |
| `operator_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 修改人 |
| `old_status` | VARCHAR(20) | NULL，CHECK合法状态 | 无 | 修改前状态 |
| `new_status` | VARCHAR(20) | NOT NULL，CHECK合法状态 | 普通索引 | 修改后状态 |
| `reason` | VARCHAR(500) | NOT NULL | 无 | 修改原因 |
| `sync_id` | UUID | NULL | 普通索引 | 批量同步批次 |
| `client_change_id` | VARCHAR(100) | NOT NULL | 与课程联合唯一索引 | 前端幂等标识 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引；与课程联合索引 | 修改时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, client_change_id)`。
- 修改原因不可为空字符串。
- 只允许通过 API 或事务过程新增，不允许普通用户更新或删除。

RLS思路：

- 教师只允许访问自己负责课程的考勤记录。
- 学生只允许查询本人对应学号的考勤记录。
- 考勤修改策略要求角色为 `teacher` 或 `assistant`，并检查课程成员关系有效。
- 修改日志教师可读取本课程记录，管理员可按授权范围读取。

### 1.4 审计日志表

#### 表名：`audit_logs`

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 审计日志ID |
| `actor_user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引；与时间联合索引 | 操作人 |
| `course_id` | UUID | NULL，FOREIGN KEY -> courses(id) | 普通索引；与时间联合索引 | 关联课程 |
| `action` | VARCHAR(100) | NOT NULL | 普通索引 | 动作编码，如LOGIN、ROSTER_IMPORT、ATTENDANCE_CHANGE |
| `target_type` | VARCHAR(50) | NOT NULL | 普通索引 | 对象类型 |
| `target_id` | VARCHAR(100) | NULL | 普通索引 | 对象ID |
| `old_value` | JSONB | NULL | 无 | 修改前值 |
| `new_value` | JSONB | NULL | 无 | 修改后值 |
| `reason` | VARCHAR(500) | NULL | 无 | 操作原因 |
| `request_id` | VARCHAR(100) | NOT NULL | 普通索引 | 请求追踪ID |
| `ip_address` | INET | NULL | 普通索引可按需建立 | 请求来源地址 |
| `user_agent` | VARCHAR(500) | NULL | 无 | 客户端标识 |
| `result` | VARCHAR(20) | NOT NULL，CHECK IN ('success','denied','failed') | 普通索引 | 操作结果 |
| `created_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引；与course联合索引 | 操作时间 |

约束：

- 普通 API 不允许更新或删除审计日志。
- 若数据库支持追加写入策略，审计表只授予应用账号 `INSERT` 和受限 `SELECT`。
- 日志保留和归档策略由运维层执行，不允许前端直接清理。

RLS思路：

- 教师只能查询其课程范围内的审计日志。
- 学生不能读取考勤修改审计日志。
- 管理员可按配置范围读取审计日志。

### 1.5 弹幕消息表

#### 表名：`danmaku_messages`

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 数据库记录ID |
| `message_id` | VARCHAR(100) | NOT NULL | 与`course_id`联合唯一索引 | 客户端生成的消息幂等ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与课程和时间联合索引 | 所属课程 |
| `sender_user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 发送者 |
| `sender_display_name` | VARCHAR(100) | NOT NULL | 无 | 展示名称快照 |
| `content` | VARCHAR(500) | NOT NULL | 无 | 弹幕文本 |
| `sent_at` | TIMESTAMPTZ | NOT NULL | 与课程联合索引 | 客户端发送时间 |
| `server_received_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 服务端接收时间 |
| `status` | VARCHAR(20) | NOT NULL，CHECK IN ('accepted','rejected','deleted') | 普通索引 | 消息状态 |
| `deleted_at` | TIMESTAMPTZ | NULL | 普通索引 | 逻辑删除时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, message_id)`。
- 内容长度必须在1至500字符之间，且不允许空白字符串。
- 消息发送者必须是课程有效成员。
- 删除弹幕使用逻辑删除，不物理删除审计痕迹。

索引：

- `CREATE INDEX idx_danmaku_course_received ON danmaku_messages(course_id, server_received_at DESC);`
- `CREATE UNIQUE INDEX uq_danmaku_course_message ON danmaku_messages(course_id, message_id);`

RLS思路：

- 同课程成员可读取未删除弹幕。
- 普通用户只能发送为本人身份的弹幕。
- 教师和助教可按课程权限删除或查询弹幕。

### 1.6 同步游标与答题幂等辅助表

#### 表名：`sync_cursors`

断线重连时记录课程和用户的最近同步游标。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 游标记录ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与用户联合唯一索引 | 所属课程 |
| `user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 与课程联合唯一索引 | 用户 |
| `last_message_id` | VARCHAR(100) | NULL | 普通索引可按需建立 | 最近确认的弹幕ID |
| `last_sync_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 最近同步时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, user_id)`。
- 游标只能向消息顺序推进，不允许客户端任意回退历史。

#### 表名：`answer_submissions`

答题提交幂等表用于防止重复计分。

| 字段 | 类型 | 约束 | 索引 | 说明 |
|---|---|---|---|---|
| `id` | UUID | PRIMARY KEY，DEFAULT gen_random_uuid() | 主键索引 | 提交记录ID |
| `course_id` | UUID | NOT NULL，FOREIGN KEY -> courses(id) | 与用户、题目联合唯一索引 | 所属课程 |
| `question_id` | UUID | NOT NULL | 普通索引；与课程联合索引 | 题目ID |
| `student_user_id` | UUID | NOT NULL，FOREIGN KEY -> users(id) | 普通索引 | 学生用户 |
| `submission_id` | VARCHAR(100) | NOT NULL | 与课程联合唯一索引 | 客户端幂等ID |
| `answer_payload` | JSONB | NOT NULL | 无 | 提交答案 |
| `score_status` | VARCHAR(20) | NOT NULL，CHECK IN ('pending','graded','invalid') | 普通索引 | 评分状态 |
| `submitted_at` | TIMESTAMPTZ | NOT NULL，DEFAULT now() | 普通索引 | 提交时间 |

约束：

- 联合唯一约束：`UNIQUE(course_id, student_user_id, question_id, submission_id)`。
- 同一提交ID重复请求应返回原结果，不重复计分。
- 答案响应不得返回未公开的题目答案或教师参考解析。

---

## 2. 接口设计

### 2.1 通用约定

- 所有 REST 接口使用 `HTTPS + application/json`，文件上传接口使用 `multipart/form-data`。
- 受保护接口必须携带短期、安全会话或短期访问令牌。
- 请求和响应均采用 JSON，并包含稳定业务错误码。
- 修改性接口支持幂等标识：
  - 考勤保存使用批次中的 `client_change_id`。
  - 弹幕发送使用 `message_id`。
  - 名单正式导入使用 `task_id`。
- 失败响应统一格式：

```json
{
  "error": {
    "code": "错误码",
    "message": "面向用户的错误描述",
    "request_id": "请求追踪ID",
    "details": []
  }
}
```

### 2.2 关键接口清单

| 接口名称 | 请求路径 | 方法 | 请求参数 | 返回格式 | 错误码 |
|---|---|---|---|---|---|
| 教师安全登录 | `/api/v1/auth/oidc/login` | `POST` | JSON或表单：`provider`、`redirect_uri`；回调接口需接收身份提供商的短期授权码及状态参数 | `200`：`{"status":"ok","session_expires_at":"...","user":{"id":"...","role":"teacher"},"courses":["..."]}` | `AUTH_PROVIDER_INVALID`、`AUTH_CODE_INVALID`、`AUTH_STATE_MISMATCH`、`AUTH_USER_INACTIVE`、`403 FORBIDDEN_ROLE` |
| 登录回调 | `/api/v1/auth/oidc/callback` | `GET` | 查询参数：`code`、`state`；自动校验PKCE、状态和重定向地址 | `302`：重定向到教师端安全页面，并设置HttpOnly、Secure、SameSite会话Cookie；失败重定向到登录错误页 | `AUTH_CALLBACK_INVALID`、`AUTH_SESSION_CREATE_FAILED`、`AUTH_PROVIDER_UNAVAILABLE` |
| 注销登录 | `/api/v1/auth/logout` | `POST` | 请求头携带安全会话；请求体可为空 | `200`：`{"status":"ok","logged_out":true}` | `401 UNAUTHENTICATED`、`AUTH_SESSION_INVALID` |
| 考勤批量保存/云端同步 | `/api/v1/attendance/sync` | `POST` | JSON：`course_id`、`attendance_date`、`sync_id`、`changes[]`；每项包含`student_no`、`status`、`reason`、`client_change_id`。请求头携带安全会话 | `200`：`{"status":"ok","sync_id":"...","server_time":"...","applied":5,"duplicated":2,"failed":[],"records":[...]}` | `400 INVALID_ATTENDANCE_STATUS`、`400 MISSING_CHANGE_REASON`、`400 DUPLICATE_STUDENT_IN_BATCH`、`401 UNAUTHENTICATED`、`403 COURSE_PERMISSION_DENIED`、`409 SYNC_CONFLICT`、`422 STUDENT_NOT_IN_ROSTER` |
| 查询考勤云端记录 | `/api/v1/attendance/records` | `GET` | 查询参数：`course_id`、`attendance_date`、可选`student_no`、可选分页参数 | `200`：`{"status":"ok","records":[{"student_no":"...","status":"present","updated_at":"...","last_modifier_id":"..."}],"page":1,"page_size":100,"total":100}` | `401 UNAUTHENTICATED`、`403 COURSE_PERMISSION_DENIED`、`404 COURSE_NOT_FOUND`、`400 INVALID_DATE` |
| 名单导入校验 | `/api/v1/rosters/import/validate` | `POST` | `multipart/form-data`：`course_id`、`file`、可选`encoding`、可选`header_row`；请求头携带安全会话 | `200`：`{"status":"ok","task_id":"...","total_rows":100,"valid_rows":98,"invalid_rows":2,"errors":[{"row":12,"field":"student_no","code":"DUPLICATE_STUDENT_NO","message":"学号重复"}],"preview":[...]}` | `400 UNSUPPORTED_FILE_TYPE`、`400 INVALID_FILE_ENCODING`、`413 FILE_TOO_LARGE`、`422 HEADER_REQUIRED`、`422 INVALID_STUDENT_NO`、`422 DUPLICATE_STUDENT_NO`、`422 MISSING_REQUIRED_FIELD`、`403 COURSE_PERMISSION_DENIED` |
| 确认名单导入 | `/api/v1/rosters/import` | `POST` | JSON：`course_id`、`task_id`、可选`replace_existing`、可选`selected_rows[]` | `200`：`{"status":"ok","import_id":"...","added":98,"updated":0,"skipped":2,"failed":0,"audit_id":"..."}` | `400 INVALID_IMPORT_TASK`、`409 IMPORT_TASK_EXPIRED`、`409 ROSTER_CONFLICT`、`403 COURSE_PERMISSION_DENIED`、`422 IMPORT_VALIDATION_FAILED` |
| 弹幕发送 | `POST /api/v1/danmaku/messages` 或 `WebSocket ws/wss /ws/v1/courses/{courseId}/danmaku` | `POST`或WebSocket帧 | REST：`course_id`、`message_id`、`content`、`sent_at`；WebSocket帧可携带相同字段并使用认证握手中的会话 | REST `201`：`{"status":"ok","message_id":"...","accepted":true,"server_time":"..."}`；WebSocket ACK：`{"type":"ack","message_id":"...","accepted":true,"server_time":"..."}` | `400 EMPTY_MESSAGE`、`422 MESSAGE_TOO_LONG`、`429 RATE_LIMITED`、`401 UNAUTHENTICATED`、`403 COURSE_PERMISSION_DENIED`、`409 DUPLICATE_MESSAGE` |
| 弹幕拉取历史 | `/api/v1/danmaku/messages` | `GET` | 查询参数：`course_id`、可选`after_message_id`、可选`after_time`、`limit`（默认50，最大100） | `200`：`{"status":"ok","messages":[{"message_id":"...","sender":{"id":"...","display_name":"..."},"content":"...","server_received_at":"..."}],"next_cursor":"...","has_more":true}` | `400 INVALID_CURSOR`、`401 UNAUTHENTICATED`、`403 COURSE_PERMISSION_DENIED`、`404 COURSE_NOT_FOUND` |
| 弹幕断线重连 | `WebSocket /ws/v1/courses/{courseId}/danmaku` | `WebSocket CONNECT/RECONNECT` | 握手携带安全会话；首次连接可携带`last_message_id`、`last_sync_at`；重连应重新验证课程权限 | 首帧：`{"type":"sync","cursor":"...","messages":[...],"missed_count":n}`；ACK确认游标后返回`{"type":"ready","course_id":"...","server_time":"..."}` | `4401 UNAUTHENTICATED`、`4403 COURSE_PERMISSION_DENIED`、`4408 RECONNECT_TIMEOUT`、`4429 CONNECTION_RATE_LIMITED`、`4500 RECONNECT_INTERNAL_ERROR` |
| 查询考勤审计日志 | `/api/v1/attendance/audit-logs` | `GET` | 查询参数：`course_id`、可选`student_no`、可选`start_time`、可选`end_time`、分页参数 | `200`：`{"status":"ok","logs":[{"audit_id":"...","old_status":"absent","new_status":"present","reason":"...","operator_id":"...","created_at":"..."}],"total":1}` | `401 UNAUTHENTICATED`、`403 COURSE_PERMISSION_DENIED`、`400 INVALID_TIME_RANGE`、`404 COURSE_NOT_FOUND` |

### 2.3 弹幕WebSocket帧格式

客户端发送帧：

```json
{
  "type": "send_danmaku",
  "course_id": "课程UUID",
  "message_id": "客户端UUID",
  "content": "弹幕内容",
  "sent_at": "2026-12-18T11:12:34.889Z"
}
```

服务端确认帧：

```json
{
  "type": "ack",
  "message_id": "客户端UUID",
  "accepted": true,
  "server_time": "2026-12-18T11:12:35.100Z"
}
```

服务端推送帧：

```json
{
  "type": "danmaku",
  "message_id": "客户端UUID",
  "course_id": "课程UUID",
  "sender": {
    "id": "用户UUID",
    "display_name": "脱敏显示名"
  },
  "content": "弹幕内容",
  "server_received_at": "2026-12-18T11:12:35.100Z"
}
```

重连同步帧：

```json
{
  "type": "sync",
  "course_id": "课程UUID",
  "cursor": "最后确认的消息游标",
  "messages": [],
  "has_more": false
}
```

---

## 3. 时序设计

### 3.1 教师鉴权与考勤保存时序图

```mermaid
sequenceDiagram
    actor T as 教师
    participant UI as 教师端
    participant IdP as OIDC身份提供商
    participant API as API网关与鉴权
    participant Auth as 角色鉴权模块
    participant DB as Postgre云数据库
    participant Audit as 审计日志模块

    T->>UI: 点击安全登录
    UI->>IdP: 发起OIDC授权请求
    IdP-->>T: 展示身份登录或选择账号
    T->>IdP: 完成身份认证
    IdP-->>UI: 返回授权码和state
    UI->>API: POST /api/v1/auth/oidc/callback
    API->>IdP: 用授权码交换短期身份令牌
    IdP-->>API: 返回可信身份声明
    API->>Auth: 校验identity_subject和用户状态
    Auth->>DB: 查询users与course_memberships
    DB-->>Auth: 返回用户角色和课程权限
    Auth-->>API: 建立服务端安全会话
    API-->>UI: 设置HttpOnly Secure Cookie并返回课程

    T->>UI: 修改考勤并填写原因
    UI->>API: POST /attendance/sync，携带安全会话
    API->>Auth: 校验登录、教师角色和课程权限
    Auth->>DB: 查询course_memberships
    DB-->>Auth: 角色有效
    Auth-->>API: 鉴权通过

    API->>DB: 开始事务
    API->>DB: 校验名单、状态和client_change_id
    alt 首次提交
        DB-->>API: 当前考勤记录
        API->>DB: 更新attendance_records
        API->>DB: 插入attendance_change_logs
        API->>Audit: 插入审计日志
        Audit->>DB: 写入audit_logs
        DB-->>API: 提交事务成功
        API-->>UI: 200，返回已保存记录和服务端时间
        UI-->>T: 显示“已保存至云端”
    else 重复client_change_id
        DB-->>API: 返回已有同步结果
        API-->>UI: 200，标记duplicated=true
        UI-->>T: 显示“该批次已保存”
    else 无权限或校验失败
        API-->>UI: 401或403或422错误
        UI-->>T: 显示无权操作或需要修正原因
    end
```

上图的第一阶段完成教师身份认证。前端只负责发起OIDC流程，不保存明文口令；后端使用授权码和身份声明建立会话，再查询云数据库中的用户状态、课程成员关系和角色。只有用户在目标课程中具有教师或助教权限时，考勤接口才会继续执行。

第二阶段执行考勤保存。API在事务中校验学生是否属于该课程、考勤状态是否合法、修改原因是否填写，以及 `client_change_id` 是否重复。首次提交时，系统同时更新考勤最终状态、写入修改明细和审计日志；重复提交则返回已有结果，避免重复计数或重复审计。鉴权失败、名单校验失败或事务失败时，界面应明确展示未保存状态。

### 3.2 弹幕实时发送与断线重连时序图

```mermaid
sequenceDiagram
    actor S as 学生
    actor T as 教师端
    participant UI as 学生端
    participant WS as WebSocket服务
    participant Auth as 鉴权模块
    participant Redis as Redis限流与去重
    participant DB as 云数据库

    S->>UI: 输入并发送弹幕
    UI->>UI: 校验空白、长度和消息ID
    UI->>WS: 建立或复用WSS连接并发送消息帧
    WS->>Auth: 校验安全会话、课程成员和角色
    Auth->>DB: 查询课程成员关系
    DB-->>Auth: 返回有效成员身份
    Auth-->>WS: 鉴权通过

    WS->>Redis: 检查限流和course+message_id去重
    Redis-->>WS: 首次有效请求
    WS->>DB: 事务插入danmaku_messages
    DB-->>WS: 接收成功
    WS->>Redis: 缓存已确认消息和游标
    WS-->>UI: ACK确认已接收
    UI-->>S: 消息进入已发送状态
    WS-->>T: 实时推送弹幕

    Note over UI,WS: 网络断开或心跳超时
    UI-->>S: 显示“连接断开，正在重连”
    loop 指数退避重连
        UI->>WS: WSS重连并携带安全会话、last_message_id
        alt 重连成功且权限有效
            WS->>Auth: 重新校验课程权限
            Auth-->>WS: 鉴权通过
            WS->>Redis: 查询最近确认游标
            Redis-->>WS: 返回游标
            WS->>DB: 拉取游标后的未删除弹幕
            DB-->>WS: 返回补发消息
            WS-->>UI: sync帧和历史消息
            UI->>UI: 按message_id去重并更新游标
            UI-->>S: 显示“已恢复连接”
        else 重连失败
            WS-->>UI: 超时或连接拒绝
            UI-->>S: 保持重连状态并递增等待时间
        end
    end
```

上图包含弹幕发送、服务端校验、持久化和断线恢复四个环节。客户端在发送前校验基本格式并生成唯一 `message_id`；服务端通过安全会话确认用户身份，再检查课程成员关系、限流和消息去重。只有首次有效消息才写入云数据库并实时推送给教师端。

断线后，界面应立即提示重连状态并停止重复发送相同帧。重连时携带安全会话和最后确认游标，服务端重新鉴权并补发游标之后的消息。客户端用 `course_id + message_id` 去重，避免重复弹幕；指数退避和最大重试间隔用于防止所有客户端同时重连造成服务负载尖峰。

---

## 4. 界面设计

### 4.1 教师登录界面

登录页面包含：

- “使用校园统一身份登录”或“使用OIDC身份登录”主按钮。
- 身份提供商选择和登录跳转提示。
- 登录成功后按课程加载教师或助教角色。
- 登录失败、会话过期、用户无权限、身份提供商不可用等状态提示。
- 注销入口，注销后清除前端登录状态并失效服务端会话。

交互反馈：

- 登录跳转时禁用重复点击并显示加载状态。
- 回调失败时显示具体但不暴露内部令牌的错误提示。
- 非教师或无课程权限的账号登录后不得进入考勤管理页面。
- 页面不展示或接收明文教师口令输入框。

### 4.2 名单导入界面

页面应包含文件选择、模板下载、编码选择、表头映射和导入确认区域。

交互流程：

1. 教师选择 CSV、XLS 或 XLSX 文件。
2. 前端检查扩展名、文件大小和空文件，发现问题立即提示。
3. 上传后显示校验进度和任务状态。
4. 校验完成后展示总行数、有效行数、无效行数和错误摘要。
5. 错误列表至少显示行号、字段名、错误码和修正建议。
6. 教师修正文件或重新上传后，再次执行校验。
7. 未修正的重复学号、非法学号和缺失字段不得进入正式导入按钮流程。

示例错误列表：

| 行号 | 字段 | 错误码 | 错误描述 | 建议操作 |
|---|---|---|---|---|
| 12 | student_no | DUPLICATE_STUDENT_NO | 学号在本文件中重复 | 删除或修改重复学号 |
| 21 | student_no | INVALID_STUDENT_NO | 学号不符合课程格式 | 按学号模板修正 |
| 35 | student_name | MISSING_REQUIRED_FIELD | 学生姓名为空 | 补充姓名后重传 |

正式导入时应二次确认：

- 显示将新增、更新或跳过的数据量。
- 已存在名单冲突时要求教师明确选择更新或保留。
- 导入成功后显示新增、更新、跳过和失败数量。
- 导入失败时保留校验任务和错误明细，不执行部分未知状态的再次提交。

### 4.3 考勤管理与保存界面

考勤页面应按课程、日期和名单展示学生列表，并提供出勤、迟到、缺勤、请假等状态操作。

交互反馈：

- 修改状态时立即在前端标记为“未保存”。
- 必须填写修改原因的页面应在原因为空时禁止提交，并显示原因字段校验提示。
- 点击保存时显示“正在保存至云端”。
- 成功后显示“已保存”，并展示服务端更新时间和修改人。
- 重复提交或网络重连时显示“该批次已保存”或“正在确认云端状态”。
- 保存失败时保留本地草稿，显示具体错误原因和重试按钮。
- 越权访问时不显示考勤修改控件或按钮；若绕过前端直接调用接口，服务端返回403。

多设备考勤：

- 页面进入时从云端加载最新考勤。
- 云端状态刷新后更新界面，不再以 `localStorage` 为最终真值。
- 可提供“刷新云端状态”按钮和最后同步时间。
- 冲突发生时展示服务端结果和本地草稿，不静默覆盖。

### 4.4 弹幕与连接状态界面

弹幕页面应包含：

- 弹幕输入框、发送按钮、剩余可输入字符、发送中状态和发送失败提示。
- 连接状态标签：在线、连接中、重连中、离线。
- 重连提示：网络断开后显示“连接已断开，正在自动重连”。
- 重连成功后显示“连接已恢复，已同步未读弹幕”。
- 长时间重连失败时显示手动重连按钮。
- 未确认发送的弹幕保留在待发送队列中，成功后显示已发送，重复消息按 `message_id` 不重复展示。

用户操作反馈：

- 空消息或超长消息应在前端拦截并给出具体提示。
- 限流时显示发送过快提示，不允许以快速重复点击绕过。
- 网络恢复后，先同步游标，再恢复正常发送。
- 离线时可保留草稿，但不允许假设弹幕已经发送成功。

### 4.5 学生端答案隔离设计

学生端不得直接读取题目答案、教师参考解析、其他学生答题明细或考勤审计信息。

隔离措施：

- 页面只请求学生允许看到的题目和提交接口，不加载完整答案字段。
- API响应中不包含教师答案、评分模型或其他学生答题结果。
- 答题提交接口仅校验题目、用户、课程和幂等ID，不由前端自行计算正确答案。
- 题目答案、参考解析和成绩后台数据只保存在教师端或后端服务可访问的字段中。
- 数据库使用RLS限制学生只能读取自己的提交记录和已公开的题目状态。
- 前端不得依赖隐藏答案或禁用代码来保护答案，真正的隔离由API和RLS保证。
- 考勤审计页面不向学生开放，学生只查询本人最终考勤状态。

---

## 5. 安全设计

### 5.1 废除前端明文口令

原有口令 `isd-teacher-2026`及其他硬编码教师口令不得继续保留在：

- 前端HTML、JavaScript、配置文件或浏览器存储。
- REST接口、日志、错误消息、演示文档和测试脚本。
- localStorage、sessionStorage、Cookie中的明文口令字段。

替代方案：

1. 教师通过OIDC或OAuth身份提供商登录，不手工输入项目口令。
2. 登录回调由后端校验授权码、状态、重定向地址和身份声明。
3. 后端签发短期、与用户和课程权限关联的安全会话或短期令牌。
4. 会话使用HttpOnly、Secure、SameSite属性保存；访问令牌不能暴露给普通脚本或长期保存在浏览器存储。
5. 后端每次请求从会话或令牌中恢复身份，再查询 `course_memberships` 和角色。
6. 注销、角色变更、用户禁用或课程成员移除后立即使原会话失效或拒绝受保护操作。

前端可保存的只是登录状态、课程信息和页面用途，不保存身份认证主密钥。

### 5.2 会话与令牌安全

- HTTPS用于登录回调、REST接口和WSS实时连接。
- OIDC使用PKCE、state和nonce防止授权码拦截、登录伪造和重放。
- 会话和令牌设置合理有效期，支持刷新和注销。
- 高风险操作要求会话新鲜度或重新认证。
- API网关限制请求体大小、速率和异常重试。
- 用户资料、课程和考勤接口使用服务器端字段过滤，避免返回无关敏感字段。
- GitHub PAT等长期凭据不得由前端输入；若需要仓库或云端操作，应由后端使用平台托管密钥或短期令牌。

### 5.3 数据库角色与RLS

数据库至少划分以下角色：

| 数据库角色 | 权限 |
|---|---|
| `app_user` | 通过RLS访问当前用户权限范围内的数据；不能直接绕过策略修改审计日志 |
| `app_teacher` | 限制于所负责课程的名单、考勤和实时数据；不能读取其他课程或管理员数据 |
| `app_student` | 限制读取本人考勤、本人提交和当前课程公开弹幕；不能读取答案或审计日志 |
| `app_migration` | 部署和迁移使用；不得用于前端或运行时API |
| `app_readonly` | 报表或只读查询使用；不得写入业务表 |

RLS策略示例：

```sql
-- 考勤记录：学生只能查看本人，教师只能查看其课程
CREATE POLICY attendance_select_policy ON attendance_records
FOR SELECT TO app_user
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = current_setting('app.user_id')::uuid
      AND cm.is_active = true
  )
  AND (
    EXISTS (
      SELECT 1 FROM course_memberships cm
      JOIN roles r ON r.id = cm.role_id
      WHERE cm.course_id = attendance_records.course_id
        AND cm.user_id = current_setting('app.user_id')::uuid
        AND r.name IN ('teacher', 'assistant', 'admin')
    )
    OR attendance_records.student_no = current_setting('app.student_no', true)
  )
);

-- 弹幕：同课程有效成员才能读取
CREATE POLICY danmaku_select_policy ON danmaku_messages
FOR SELECT TO app_user
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    WHERE cm.course_id = danmaku_messages.course_id
      AND cm.user_id = current_setting('app.user_id')::uuid
      AND cm.is_active = true
  )
  AND danmaku_messages.deleted_at IS NULL
);
```

RLS示例只描述访问原则，实际部署应在数据库会话中设置不可伪造的用户上下文，并结合API二次鉴权。

### 5.4 审计留痕设计

以下操作必须记录审计日志：

- 登录成功、登录失败、注销和会话过期。
- 用户角色变更、课程成员变更和权限拒绝。
- 名单校验任务创建、正式导入和导入冲突。
- 考勤状态新增、修改、批量同步和失败修改。
- 弹幕发送、限流拒绝、删除和异常重连。
- 答题提交和重复提交。

审计记录至少包含：

- 操作人或未认证主体标识。
- 课程、对象和操作动作。
- 修改前值、修改后值和修改原因。
- 请求追踪ID、时间、结果和来源。

审计表只允许追加写入；更新和删除由受控归档流程执行，不对运行时API开放。考勤原始记录、考勤修改明细和审计日志相互关联，确保一条考勤变更可追溯到操作人、时间、原因和请求。

### 5.5 考核公平性设计

考核公平性主要通过以下机制实现：

1. 考勤状态只能由教师或助教在授权课程内修改。
2. 考勤修改必须填写原因，且保存原状态、新状态、修改人和修改时间。
3. 考勤批量保存使用 `sync_id` 和 `client_change_id` 去重，重复提交不重复计入。
4. 名单导入在正式写入前校验重复学号、非法学号和缺失字段，避免脏名单影响考勤统计。
5. 弹幕和答题使用消息或提交唯一ID防止重复操作影响互动或得分。
6. 弹幕重连通过游标补发，客户端按唯一消息ID去重，不重复展示。
7. 学生答案接口只返回学生自身提交状态，不暴露答案、教师解析或其他学生数据。
8. 所有关键操作保留审计日志，争议发生时可进行核对。
9. 禁止前端口令和本地存储作为权限和考勤真值。
10. 管理员查看审计数据时仍受授权范围和操作日志约束。
