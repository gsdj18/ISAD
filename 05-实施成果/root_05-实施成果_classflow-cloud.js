/**
 * 云端考勤、鉴权和实时弹幕适配器。
 * 不保存明文教师口令、数据库管理员密钥或GitHub PAT。
 */
class CloudError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.name = "CloudError";
    this.code = code;
    this.details = details;
  }
}

class ClassFlowCloud {
  constructor({ apiBaseUrl, authProvider }) {
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, "");
    this.authProvider = authProvider;
  }

  async getSession() {
    const session = await this.authProvider.getSession();
    if (!session) throw new CloudError("UNAUTHENTICATED", "请先登录");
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

  async syncAttendance({ courseId, attendanceDate, changes }) {
    if (!courseId || !attendanceDate) {
      throw new CloudError("INVALID_ATTENDANCE_REQUEST", "课程或考勤日期不能为空");
    }

    const syncId = crypto.randomUUID();
    const normalizedChanges = changes.map((item) => {
      if (!item.studentNo || !item.status) {
        throw new CloudError("INVALID_ATTENDANCE_ITEM", "学号或考勤状态不能为空");
      }
      if (!item.reason?.trim()) {
        throw new CloudError("MISSING_CHANGE_REASON", "考勤状态修改必须填写修改原因");
      }
      return {
        studentNo: item.studentNo,
        status: item.status,
        reason: item.reason.trim(),
        clientChangeId: item.clientChangeId || crypto.randomUUID()
      };
    });

    return this.request("/api/v1/attendance/sync", {
      method: "POST",
      body: JSON.stringify({
        courseId,
        attendanceDate,
        syncId,
        changes: normalizedChanges
      })
    });
  }

  async logout() {
    await this.authProvider.signOut();
  }
}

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
    this.seen = new Set();
    this.stopped = false;
  }

  async connect() {
    if (this.stopped) return;
    this.onStatus?.("connecting");
    const session = await this.getSession();
    if (!session?.accessToken) throw new CloudError("UNAUTHENTICATED", "请先登录");

    // 生产环境应优先使用一次性连接票据或HttpOnly Cookie，不建议将令牌长期放入URL。
    const separator = this.url.includes("?") ? "&" : "?";
    const url = `${this.url}${separator}courseId=${encodeURIComponent(this.courseId)}` +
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
      const messages = frame.type === "sync" ? frame.messages || [] :
        frame.type === "danmaku" ? [frame] : [];

      messages.forEach((message) => {
        if (this.seen.has(message.messageId)) return;
        this.seen.add(message.messageId);
        this.lastMessageId = message.messageId;
        this.onMessage?.(message);
      });
      if (frame.type === "error") this.onStatus?.("error");
    };
    this.socket.onclose = () => {
      if (this.stopped) return;
      this.onStatus?.("reconnecting");
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    const delay = Math.min(30000, 1000 * (2 ** this.retryCount));
    this.retryCount += 1;
    setTimeout(() => this.connect().catch(() => this.scheduleReconnect()), delay);
  }

  send(content) {
    const clean = content.trim();
    if (!clean) throw new CloudError("EMPTY_MESSAGE", "弹幕不能为空");
    if (clean.length > 500) throw new CloudError("MESSAGE_TOO_LONG", "弹幕不能超过500字符");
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
