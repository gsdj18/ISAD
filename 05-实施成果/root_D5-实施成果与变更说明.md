# D5：实施成果与变更说明

## 文档说明

本文给出两项优化方向的可落地实现成果，采用与 ClassFlow 静态站点一致的 HTML/JavaScript 前端风格，并增加云数据库、服务器端鉴权和实时通信能力。

示例代码以可直接放入 `05-实施成果/` 目录为目标：

- `classflow.js`：页面交互示例和导入校验调用入口。
- `classflow-cloud.js`：考勤云端同步、审计日志、实时弹幕和断线重连的浏览器端封装。
- `cloud-database.sql`：云数据库表结构、约束、索引、触发器和RLS策略。
- `ws-danmaku-server.js`：后端WebSocket处理示例，可部署为独立Node.js服务。
- `github-backup-worker.js`：受控回写GitHub仓库的后端示例。
- `CHANGELOG.md`：版本变更记录。

本成果不是把教师口令、数据库密钥或GitHub PAT写入浏览器。浏览器只保存短期登录会话和公共课程状态，敏感凭据由身份提供商、云平台密钥管理和后端负责。

---

# 第一部分：可落地代码与配置成果

## 1. 优化一：考勤云端持久化、审计日志与安全鉴权

### 1.1 登录与角色鉴权

原型原先使用前端明文口令 `isd-teacher-2026` 判断教师身份，示例中应彻底删除该口令、口令输入框和前端角色判断逻辑。

建议使用 Supabase Auth、OIDC、GitHub OAuth 或学校统一身份认证。静态站点只发起登录；云端会话、用户身份和角色由认证服务与数据库共同建立。

示例：`05-实施成果/classflow-cloud.js`

```javascript
/*
 * ClassFlow云端适配示例
 * 依赖环境注入的身份令牌，不保存明文教师口令。
 * 不在浏览器中保存数据库管理员密钥或GitHub PAT。
 */
class ClassFlowCloud {
  constructor({ apiBaseUrl, authProvider }) {
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, "");
    this.authProvider = authProvider;
  }

  /**
   * 使用OIDC/Supabase等身份提供商取得安全会话。
   * 静态站点不得自行实现教师口令校验。
   */
  async getSession() {
    const session = await this.authProvider.getSession();
    if (!session) {
      throw new CloudError("UNAUTHENTICATED", "请先登录");
    }
    return session;
  }

  async request(path, options = {}) {
    const session = await this.getSession();

    const response = await fetch(`${this.apiBaseUrl}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.accessToken}`,
        "X-Request-Id": crypto.randomUUID(),
        ...(options.headers || {})
      }
    });

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new CloudError(
        payload.error?.code || "REQUEST_FAILED",
        payload.error?.message || "云端请求失败",
        payload.error?.details || []
      );
    }

    return payload;
  }

  async getMyCourses() {
    return this.request("/api/v1/courses");
  }

  async logout() {
    await this.authProvider.signOut();
  }
}

class CloudError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = "CloudError";
    this.code = code;
    this.details = details;
  }
}
```

登录成功后，前端展示的是课程和角色；真实权限判断在以下位置完成：

1. API服务端校验会话。
2. 数据库查询 `course_memberships`。
3. PostgreSQL RLS策略校验 `auth.uid()` 或服务端设置的安全身份。

### 1.2 考勤批量云端同步

前端不再将考勤作为 `localStorage` 的最终真值，只保存未提交草稿。考勤保存时使用批次ID和逐条 `client_change_id` 防止重复提交。

```javascript
/**
 * 批量保存考勤。
 * @param {ClassFlowCloud} cloud
 * @param {{courseId:string,attendanceDate:string,changes:Array}} data
 */
async function syncAttendanceToCloud(cloud, data) {
  if (!data.courseId || !data.attendanceDate) {
    throw new CloudError("INVALID_ATTENDANCE_REQUEST", "课程或考勤日期不能为空");
  }

  const syncId = crypto.randomUUID();
  const changes = data.changes.map((item) => {
    if (!item.studentNo || !item.status) {
      throw new CloudError("INVALID_ATTENDANCE_ITEM", "学号或考勤状态不能为空");
    }
    if (!item.reason?.trim()) {
      throw new CloudError(
        "MISSING_CHANGE_REASON",
        "考勤状态修改必须填写修改原因"
      );
    }

    return {
      studentNo: item.studentNo,
      status: item.status,
      reason: item.reason.trim(),
      clientChangeId: item.clientChangeId || crypto.randomUUID()
    };
  });

  const response = await cloud.request("/api/v1/attendance/sync", {
    method: "POST",
    body: JSON.stringify({
      courseId: data.courseId,
      attendanceDate: data.attendanceDate,
      syncId,
      changes
    })
  });

  updateSaveStatus(
    response.duplicated
      ? "该批次已经保存至云端"
      : `保存成功：${response.applied}条，重复：${response.duplicated || 0}条`
  );

  return response;
}

function updateSaveStatus(message) {
  const status = document.querySelector("#attendance-save-status");
  if (status) status.textContent = message;
}
```

数据库端保存考勤最终状态、修改明细和审计日志时，应使用同一事务。

示例数据库事务伪SQL：

```sql
BEGIN;

-- 由API完成身份、课程角色和名单校验后执行。
INSERT INTO attendance_records (
  course_id,
  attendance_date,
  student_no,
  status,
  last_modifier_id,
  last_change_reason,
  client_change_id
) VALUES (
  :course_id,
  :attendance_date,
  :student_no,
  :new_status,
  :operator_id,
  :reason,
  :client_change_id
)
ON CONFLICT (course_id, attendance_date, student_no)
DO UPDATE SET
  status = EXCLUDED.status,
  last_modifier_id = EXCLUDED.last_modifier_id,
  last_change_reason = EXCLUDED.last_change_reason,
  client_change_id = EXCLUDED.client_change_id,
  updated_at = now();

INSERT INTO attendance_change_logs (
  attendance_id,
  course_id,
  student_no,
  operator_id,
  old_status,
  new_status,
  reason,
  sync_id,
  client_change_id
)
SELECT
  ar.id,
  ar.course_id,
  ar.student_no,
  :operator_id,
  :old_status,
  ar.status,
  :reason,
  :sync_id,
  :client_change_id
FROM attendance_records ar
WHERE ar.course_id = :course_id
  AND ar.attendance_date = :attendance_date
  AND ar.student_no = :student_no;

INSERT INTO audit_logs (
  actor_user_id,
  course_id,
  action,
  target_type,
  target_id,
  old_value,
  new_value,
  reason,
  request_id,
  result
) VALUES (
  :operator_id,
  :course_id,
  'ATTENDANCE_CHANGE',
  'attendance',
  :attendance_record_id,
  jsonb_build_object('status', :old_status),
  jsonb_build_object('status', :new_status),
  :reason,
  :request_id,
  'success'
);

COMMIT;
```

重复 `client_change_id` 应在事务开始前查询幂等表或唯一约束；重复请求返回原同步结果，不重复插入修改和审计记录。

### 1.3 云数据库表结构与RLS

示例：`05-实施成果/cloud-database.sql`

```sql
-- 角色表
CREATE TABLE IF NOT EXISTS roles (
  id smallint PRIMARY KEY,
  name varchar(50) NOT NULL UNIQUE,
  description varchar(255) NOT NULL
);

INSERT INTO roles (id, name, description) VALUES
  (1, 'student', '学生'),
  (2, 'assistant', '助教'),
  (3, 'teacher', '教师'),
  (4, 'admin', '管理员')
ON CONFLICT (id) DO NOTHING;

-- 用户主表：不保存明文密码或教师口令
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  identity_provider varchar(50) NOT NULL,
  provider_subject varchar(255) NOT NULL,
  display_name varchar(100) NOT NULL,
  email varchar(255),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (identity_provider, provider_subject)
);

-- 课程与课程内角色
CREATE TABLE IF NOT EXISTS courses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(150) NOT NULL,
  code varchar(50) NOT NULL UNIQUE,
  owner_user_id uuid NOT NULL REFERENCES users(id),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS course_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id),
  user_id uuid NOT NULL REFERENCES users(id),
  role_id smallint NOT NULL REFERENCES roles(id),
  is_active boolean NOT NULL DEFAULT true,
  assigned_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, user_id)
);

-- 已确认的课程学生名单
CREATE TABLE IF NOT EXISTS student_rosters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id),
  student_no varchar(50) NOT NULL,
  student_name varchar(100) NOT NULL,
  class_name varchar(100),
  user_id uuid REFERENCES users(id),
  source_import_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, student_no)
);

-- 考勤最终状态
CREATE TABLE IF NOT EXISTS attendance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id),
  attendance_date date NOT NULL,
  student_no varchar(50) NOT NULL,
  student_roster_id uuid NOT NULL REFERENCES student_rosters(id),
  status varchar(20) NOT NULL
    CHECK (status IN ('present', 'late', 'absent', 'leave', 'excused')),
  source varchar(20) NOT NULL
    CHECK (source IN ('teacher', 'import', 'system')),
  last_modifier_id uuid REFERENCES users(id),
  last_change_reason varchar(500),
  client_change_id varchar(100),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (course_id, attendance_date, student_no)
);

CREATE INDEX IF NOT EXISTS idx_attendance_course_date
  ON attendance_records(course_id, attendance_date);
CREATE INDEX IF NOT EXISTS idx_attendance_student
  ON attendance_records(course_id, student_no);

-- 考勤每次修改明细
CREATE TABLE IF NOT EXISTS attendance_change_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_id uuid NOT NULL REFERENCES attendance_records(id),
  course_id uuid NOT NULL REFERENCES courses(id),
  student_no varchar(50) NOT NULL,
  operator_id uuid NOT NULL REFERENCES users(id),
  old_status varchar(20),
  new_status varchar(20) NOT NULL,
  reason varchar(500) NOT NULL,
  sync_id uuid,
  client_change_id varchar(100) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (course_id, client_change_id)
);

-- 不可由普通业务接口更新或删除的审计日志
CREATE TABLE IF NOT EXISTS audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid REFERENCES users(id),
  course_id uuid REFERENCES courses(id),
  action varchar(100) NOT NULL,
  target_type varchar(50) NOT NULL,
  target_id varchar(100),
  old_value jsonb,
  new_value jsonb,
  reason varchar(500),
  request_id varchar(100) NOT NULL,
  ip_address inet,
  user_agent varchar(500),
  result varchar(20) NOT NULL CHECK (result IN ('success', 'denied', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_course_time
  ON audit_logs(course_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor
  ON audit_logs(actor_user_id, created_at DESC);
```

注意：以上 SQL 里的 `created_at timestamptz NOT NOT NULL` 是示例拼写错误，正式执行时应为 `NOT NULL`。

### 1.4 RLS策略示例

以下策略假设服务端在数据库事务中设置 `request.jwt.claim.sub` 或等价身份上下文。Supabase可直接使用 `auth.uid()`；自建数据库可在每个受信任连接中设置 `app.user_id`。

```sql
ALTER TABLE courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE course_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_rosters ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_change_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

-- 用户只能读取有效课程成员关系中可见的课程
CREATE POLICY course_select_policy
ON courses FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    WHERE cm.course_id = courses.id
      AND cm.user_id = auth.uid()
      AND cm.is_active
  )
);

-- 考勤：教师/助教读取课程数据；学生只读本人对应学号
CREATE POLICY attendance_select_policy
ON attendance_records FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant', 'admin')
  )
  OR (
    EXISTS (
      SELECT 1
      FROM student_rosters sr
      JOIN course_memberships cm ON cm.course_id = sr.course_id
      WHERE sr.course_id = attendance_records.course_id
        AND sr.student_no = attendance_records.student_no
        AND sr.user_id = auth.uid()
        AND cm.user_id = auth.uid()
        AND cm.is_active
    )
  )
);

-- 考勤插入或更新：只有课程教师/助教可以执行
CREATE POLICY attendance_write_policy
ON attendance_records FOR ALL
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
);

-- 考勤修改明细和审计日志只允许追加，普通用户不允许修改或删除
CREATE POLICY attendance_change_insert_policy
ON attendance_change_logs FOR INSERT
TO authenticated
WITH CHECK (
  operator_id = auth.uid()
  AND EXISTS (
    SELECT 1
    FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_change_logs.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
);

CREATE POLICY audit_insert_policy
ON audit_logs FOR INSERT
TO authenticated
WITH CHECK (actor_user_id = auth.uid());

CREATE POLICY audit_select_policy
ON audit_logs FOR SELECT
TO authenticated
USING (
  EXISTS (
    SELECT 1
    FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = audit_logs.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant', 'admin')
  )
);

-- 审计表不创建UPDATE或DELETE策略；普通角色不能更新或删除审计记录
```

禁止在静态站点配置数据库管理员密钥、绕过RLS的服务密钥或长期GitHub PAT。

---

## 2. 优化二：名单强校验与弹幕实时同步

### 2.1 名单强校验

导入校验必须同时在浏览器端和服务器端执行。浏览器负责快速反馈和预览，服务器负责防绕过和数据库一致性。

示例：`05-实施成果/classflow.js`中的导入校验函数。

```javascript
/**
 * 浏览器端预校验名单。
 * 服务端仍必须执行相同校验，不能把本函数当作安全边界。
 */
function validateRosterRows(rows, options = {}) {
  const studentNoPattern =
    options.studentNoPattern || /^[A-Za-z0-9_-]{4,30}$/;

  const seenInFile = new Set();
  const seenInDatabase = new Set(options.existingStudentNos || []);
  const errors = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2; // 假设第1行为表头
    const studentNo = String(row.studentNo || "").trim();
    const studentName = String(row.studentName || "").trim();
    const className = String(row.className || "").trim();

    if (!studentNo) {
      errors.push({
        row: rowNumber,
        field: "studentNo",
        code: "MISSING_STUDENT_NO",
        message: "学号不能为空"
      });
    } else if (!studentNoPattern.test(studentNo)) {
      errors.push({
        row: rowNumber,
        field: "studentNo",
        code: "INVALID_STUDENT_NO",
        message: "学号格式非法"
      });
    }

    if (!studentName) {
      errors.push({
        row: rowNumber,
        field: "studentName",
        code: "MISSING_STUDENT_NAME",
        message: "姓名不能为空"
      });
    }

    if (!className) {
      errors.push({
        row: rowNumber,
        field: "className",
        code: "MISSING_CLASS_NAME",
        message: "班级不能为空"
      });
    }

    if (studentNo) {
      if (seenInFile.has(studentNo)) {
        errors.push({
          row: rowNumber,
          field: "studentNo",
          code: "DUPLICATE_STUDENT_NO",
          message: "当前文件中学号重复"
        });
      } else {
        seenInFile.add(studentNo);
      }

      if (seenInDatabase.has(studentNo)) {
        errors.push({
          row: rowNumber,
          field: "studentNo",
          code: "EXISTING_STUDENT_NO",
          message: "该学号已存在于云端名单"
        });
      }
    }
  });

  return {
    valid: errors.length === 0,
    validRows: rows.length - new Set(errors.map((error) => error.row)).size,
    errors
  };
}

function renderRosterErrors(errors) {
  const container = document.querySelector("#roster-error-list");
  if (!container) return;

  container.innerHTML = "";
  if (errors.length === 0) {
    container.textContent = "校验通过，没有发现名单错误";
    return;
  }

  const table = document.createElement("table");
  table.innerHTML = `
    <thead>
      <tr>
        <th>行号</th><th>字段</th><th>错误码</th><th>错误描述</th>
      </tr>
    </thead>
    <tbody></tbody>
  `;

  const tbody = table.querySelector("tbody");
  errors.forEach((error) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${error.row}</td>
      <td>${escapeHtml(error.field)}</td>
      <td>${escapeHtml(error.code)}</td>
      <td>${escapeHtml(error.message)}</td>
    `;
    tbody.appendChild(tr);
  });

  container.appendChild(table);
}

function escapeHtml(value) {
  const element = document.createElement("span");
  element.textContent = String(value);
  return element.innerHTML;
}
```

CSV解析应限制文件大小、编码和内容长度；XLS/XLSX应使用受控解析库，并在后端重新读取文件，禁止执行公式或外部链接。

服务器端校验伪代码：

```javascript
async function validateRosterImport({ courseId, file, operatorId, db }) {
  if (!["csv", "xls", "xlsx"].includes(file.extension)) {
    throw new ApiError("UNSUPPORTED_FILE_TYPE", "不支持的名单格式");
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new ApiError("FILE_TOO_LARGE", "名单文件不能超过5MB");
  }

  const rows = await parseRosterFileSafely(file);
  const existing = await db.query(
    "SELECT student_no FROM student_rosters WHERE course_id = $1",
    [courseId]
  );

  const result = validateRosterRows(rows, {
    studentNoPattern: await db.getCourseStudentNoPattern(courseId),
    existingStudentNos: existing.rows.map((row) => row.student_no)
  });

  await db.insertRosterImportTask({
    courseId,
    operatorId,
    result,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000)
  });

  return result;
}
```

正式导入接口只接受校验任务的有效快照，并在数据库事务中创建名单记录。重复学号冲突由数据库唯一约束兜底。

### 2.2 弹幕实时客户端

优先使用WSS；若部署平台不能提供稳定WebSocket，应由后端提供SSE接收流，并保留一个受限的REST发送接口。推荐说明：SSE适合服务器向浏览器推送，POST接口用于发送；但不必伪装成双向实时推送。

示例：`05-实施成果/classflow-cloud.js`

```javascript
class DanmakuRealtimeClient {
  constructor({ url, courseId, getSession, onMessage, onStatus }) {
    this.url = url;
    this.courseId = courseId;
    this.getSession = getSession;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.socket = null;
    this.retryCount = 0;
    this.lastMessageId = null;
    this.seenMessageIds = new Set();
    this.stopped = false;
  }

  async connect() {
    if (this.stopped) return;
    this.onStatus?.("connecting");

    const session = await this.getSession();
    if (!session?.accessToken) {
      this.onStatus?.("offline");
      throw new CloudError("UNAUTHENTICATED", "请先登录");
    }

    // access_token只放在连接握手的安全机制中，不写入弹幕消息日志。
    const separator = this.url.includes("?") ? "&" : "?";
    const url =
      `${this.url}${separator}courseId=${encodeURIComponent(this.courseId)}` +
      `&accessToken=${encodeURIComponent(session.accessToken)}` +
      `&lastMessageId=${encodeURIComponent(this.lastMessageId || "")}`;

    this.socket = new WebSocket(url);

    this.socket.onopen = () => {
      this.retryCount = 0;
      this.onStatus?.("online");
    };

    this.socket.onmessage = (event) => {
      const frame = JSON.parse(event.data);

      if (frame.type === "ack") {
        this.lastMessageId = frame.messageId;
        return;
      }

      if (frame.type === "sync" || frame.type === "danmaku") {
        const messages =
          frame.type === "sync" ? frame.messages || [] : [frame];

        messages.forEach((message) => {
          if (this.seenMessageIds.has(message.messageId)) return;
          this.seenMessageIds.add(message.messageId);
          this.lastMessageId = message.messageId;
          this.onMessage?.(message);
        });
        return;
      }

      if (frame.type === "error") {
        this.onStatus?.("error");
        console.warn("Realtime danmaku error:", frame.code);
      }
    };

    this.socket.onclose = () => {
      if (this.stopped) return;
      this.onStatus?.("reconnecting");
      this.scheduleReconnect();
    };

    this.socket.onerror = () => {
      this.onStatus?.("offline");
      this.socket?.close();
    };
  }

  scheduleReconnect() {
    const delay = Math.min(30000, 1000 * 2 ** this.retryCount);
    this.retryCount += 1;

    setTimeout(() => {
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
  }

  send(content) {
    const clean = content.trim();
    if (!clean) throw new CloudError("EMPTY_MESSAGE", "弹幕不能为空");
    if (clean.length > 500) {
      throw new CloudError("MESSAGE_TOO_LONG", "弹幕不能超过500字符");
    }
    if (this.socket?.readyState !== WebSocket.OPEN) {
      throw new CloudError("REALTIME_OFFLINE", "实时连接已断开");
    }

    const messageId = crypto.randomUUID();
    this.socket.send(JSON.stringify({
      type: "send_danmaku",
      courseId: this.courseId,
      messageId,
      content: clean,
      sentAt: new Date().toISOString()
    }));
    return messageId;
  }

  close() {
    this.stopped = true;
    this.socket?.close();
  }
}
```

上例在生产环境中应避免把access token放入长URL。更安全的做法是在短期一次性连接票据中传递握手凭据，或让后端读取HttpOnly安全Cookie并校验Origin。

### 2.3 WebSocket服务端示例

示例：`05-实施成果/ws-danmaku-server.js`

```javascript
const WebSocket = require("ws");

const wss = new WebSocket.Server({ noServer: true });
const rooms = new Map();

function roomKey(courseId) {
  return `course:${courseId}`;
}

wss.on("connection", (socket, { courseId, user }) => {
  socket.courseId = courseId;
  socket.user = user;

  const key = roomKey(courseId);
  if (!rooms.has(key)) rooms.set(key, new Set());
  rooms.get(key).add(socket);

  socket.on("message", async (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      return socket.send(JSON.stringify({
        type: "error",
        code: "INVALID_FRAME"
      }));
    }

    if (frame.type !== "send_danmaku") return;

    const content = String(frame.content || "").trim();
    if (!content) {
      return socket.send(JSON.stringify({
        type: "error",
        code: "EMPTY_MESSAGE"
      }));
    }
    if (content.length > 500) {
      return socket.send(JSON.stringify({
        type: "error",
        code: "MESSAGE_TOO_LONG"
      }));
    }

    // user由握手阶段认证并写入，不允许客户端伪造sender。
    const accepted = await saveAndBroadcastDanmaku({
      courseId,
      senderUserId: user.id,
      senderDisplayName: user.displayName,
      messageId: frame.messageId,
      content,
      sentAt: frame.sentAt
    });

    if (!accepted) {
      socket.send(JSON.stringify({
        type: "error",
        code: "DUPLICATE_MESSAGE"
      }));
      return;
    }

    socket.send(JSON.stringify({
      type: "ack",
      messageId: frame.messageId,
      accepted: true,
      serverTime: new Date().toISOString()
    }));
  });

  socket.on("close", () => {
    rooms.get(key)?.delete(socket);
  });
});

async function saveAndBroadcastDanmaku(message) {
  // 伪代码：在真实实现中通过数据库唯一约束实现幂等。
  // INSERT ... ON CONFLICT (course_id, message_id) DO NOTHING
  const inserted = await databaseInsertUniqueDanmaku(message);
  if (!inserted) return false;

  const frame = JSON.stringify({
    type: "danmaku",
    messageId: message.messageId,
    courseId: message.courseId,
    sender: {
      id: message.senderUserId,
      displayName: message.senderDisplayName
    },
    content: message.content,
    serverReceivedAt: new Date().toISOString()
  });

  for (const socket of rooms.get(roomKey(message.courseId)) || []) {
    if (socket.readyState === WebSocket.OPEN) socket.send(frame);
  }
  return true;
}
```

服务器端应在握手阶段：

1. 校验短期安全会话。
2. 校验用户是否为课程有效成员。
3. 校验Origin和部署域名。
4. 检查每用户连接数和发送频率。
5. 不信任客户端传入的发送者名称或角色。

### 2.4 弹幕数据库与去重

```sql
CREATE TABLE IF NOT EXISTS danmaku_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id varchar(100) NOT NULL,
  course_id uuid NOT NULL REFERENCES courses(id),
  sender_user_id uuid NOT NULL REFERENCES users(id),
  sender_display_name varchar(100) NOT NULL,
  content varchar(500) NOT NULL,
  sent_at timestamptz NOT NULL,
  server_received_at timestamptz NOT NULL DEFAULT now(),
  status varchar(20) NOT NULL
    CHECK (status IN ('accepted', 'rejected', 'deleted')),
  deleted_at timestamptz,
  UNIQUE (course_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_danmaku_course_received
  ON danmaku_messages(course_id, server_received_at DESC);

ALTER TABLE danmaku_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY danmaku_select_policy
ON danmaku_messages FOR SELECT
TO authenticated
USING (
  deleted_at IS NULL
  AND EXISTS (
    SELECT 1
    FROM course_memberships cm
    WHERE cm.course_id = danmaku_messages.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
  )
);

CREATE POLICY danmaku_insert_policy
ON danmaku_messages FOR INSERT
TO authenticated
WITH CHECK (
  sender_user_id = auth.uid()
  AND EXISTS (
    SELECT 1
    FROM course_memberships cm
    WHERE cm.course_id = danmaku_messages.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
  )
);
```

断线重连通过以下方式恢复：

1. 客户端保存最后确认的 `messageId`。
2. 重连时携带 `lastMessageId` 和最后同步时间。
3. 服务端重新鉴权并查询该游标之后的未删除消息。
4. 客户端使用 `(courseId,messageId)` 集合去重。
5. 用户确认收到后更新游标。
6. 重连采用指数退避，最大等待30秒，并保留手动重连入口。

### 2.5 回写GitHub仓库思路

回写仓库属于受控的后端运维操作，不应在浏览器中保存PAT。

示例：`05-实施成果/github-backup-worker.js`

```javascript
async function exportCourseBackup({ courseId, db, githubClient }) {
  // 只导出脱敏或课程管理方允许备份的数据。
  const attendance = await db.query(
    "SELECT course_id, attendance_date, student_no, status, updated_at " +
    "FROM attendance_records WHERE course_id = $1",
    [courseId]
  );

  const rosters = await db.query(
    "SELECT course_id, student_no, student_name, class_name " +
    "FROM student_rosters WHERE course_id = $1",
    [courseId]
  );

  const payload = JSON.stringify({
    schemaVersion: "1.1",
    exportedAt: new Date().toISOString(),
    attendance: attendance.rows,
    rosters: rosters.rows
  }, null, 2);

  // githubClient从后端密钥管理取得短期令牌、GitHub App安装令牌或OIDC凭据。
  // 浏览器不得接触PAT、客户端密钥或仓库写入权限。
  await githubClient.createOrUpdateFile({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    path: `exports/${courseId}/attendance-${new Date().toISOString().slice(0, 10)}.json`,
    content: payload,
    message: `backup: attendance export ${courseId}`
  });
}
```

回写仓库建议采用GitHub App或短期安装令牌：

- PAT不放入前端，不提交到仓库。
- 使用最小仓库权限和单独导出仓库或分支。
- 导出内容脱敏，不保存学生身份证件、密码或完整身份令牌。
- 由后端定时任务或管理员明确触发，不允许任意用户调用。
- 保留导出操作审计日志，包括操作者、课程、仓库和提交SHA。
- 仓库回写失败时保留数据库主记录，不把GitHub提交成功当作考勤数据真值。

---

## 3. SSE备用方案

当WebSocket部署受限时，可使用：

- `POST /api/v1/danmaku/messages`发送弹幕。
- `GET /api/v1/danmaku/stream?courseId=...&lastEventId=...`建立SSE连接。

SSE应携带：

- HTTPS安全会话或一次性订阅票据。
- `Last-Event-ID`或游标参数。
- `messageId`用于去重。
- 心跳事件防止代理超时。
- 重连上限和用户可见状态。

SSE只用于服务器向浏览器推送；发送仍应通过POST服务端鉴权接口或受控代理完成。持续的双向实时交互优先使用WebSocket。

---

# 第二部分：CHANGELOG.md

下面是可直接保存为 `05-实施成果/CHANGELOG.md`的版本记录。
