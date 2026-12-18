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

CREATE TABLE IF NOT EXISTS attendance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES courses(id),
  attendance_date date NOT NULL,
  student_no varchar(50) NOT NULL,
  student_roster_id uuid NOT NULL REFERENCES student_rosters(id),
  status varchar(20) NOT NULL CHECK
    (status IN ('present', 'late', 'absent', 'leave', 'excused')),
  source varchar(20) NOT NULL CHECK (source IN ('teacher', 'import', 'system')),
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

CREATE TABLE IF NOT EXISTS danmaku_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id varchar(100) NOT NULL,
  course_id uuid NOT NULL REFERENCES courses(id),
  sender_user_id uuid NOT NULL REFERENCES users(id),
  sender_display_name varchar(100) NOT NULL,
  content varchar(500) NOT NULL,
  sent_at timestamptz NOT NULL,
  server_received_at timestamptz NOT NULL DEFAULT now(),
  status varchar(20) NOT NULL CHECK (status IN ('accepted', 'rejected', 'deleted')),
  deleted_at timestamptz,
  UNIQUE (course_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_danmaku_course_received
  ON danmaku_messages(course_id, server_received_at DESC);

ALTER TABLE courses ENABLE ROW LEVEL SECURITY;
ALTER TABLE course_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE student_rosters ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_change_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE danmaku_messages ENABLE ROW LEVEL SECURITY;

-- 考勤：教师/助教读取课程记录，学生只读取绑定到自己的记录
CREATE POLICY attendance_select_policy ON attendance_records
FOR SELECT TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant', 'admin')
  )
  OR EXISTS (
    SELECT 1 FROM student_rosters sr
    WHERE sr.course_id = attendance_records.course_id
      AND sr.student_no = attendance_records.student_no
      AND sr.user_id = auth.uid()
      AND sr.is_active
  )
);

-- 考勤写入：只有教师和助教可在其课程范围内写入
CREATE POLICY attendance_write_policy ON attendance_records
FOR ALL TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
)
WITH CHECK (
  EXISTS (
    SELECT 1 FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_records.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
);

-- 考勤修改明细只允许追加
CREATE POLICY attendance_change_insert_policy ON attendance_change_logs
FOR INSERT TO authenticated
WITH CHECK (
  operator_id = auth.uid()
  AND EXISTS (
    SELECT 1 FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = attendance_change_logs.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant')
  )
);

-- 审计日志追加和课程范围读取
CREATE POLICY audit_insert_policy ON audit_logs
FOR INSERT TO authenticated
WITH CHECK (actor_user_id = auth.uid());

CREATE POLICY audit_select_policy ON audit_logs
FOR SELECT TO authenticated
USING (
  EXISTS (
    SELECT 1 FROM course_memberships cm
    JOIN roles r ON r.id = cm.role_id
    WHERE cm.course_id = audit_logs.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
      AND r.name IN ('teacher', 'assistant', 'admin')
  )
);

-- 弹幕：同课程有效成员可读；发送者必须为当前登录用户
CREATE POLICY danmaku_select_policy ON danmaku_messages
FOR SELECT TO authenticated
USING (
  deleted_at IS NULL
  AND EXISTS (
    SELECT 1 FROM course_memberships cm
    WHERE cm.course_id = danmaku_messages.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
  )
);

CREATE POLICY danmaku_insert_policy ON danmaku_messages
FOR INSERT TO authenticated
WITH CHECK (
  sender_user_id = auth.uid()
  AND EXISTS (
    SELECT 1 FROM course_memberships cm
    WHERE cm.course_id = danmaku_messages.course_id
      AND cm.user_id = auth.uid()
      AND cm.is_active
  )
);
