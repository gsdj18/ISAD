const WebSocket = require("ws");

const wss = new WebSocket.Server({ noServer: true });
const rooms = new Map();

function roomKey(courseId) {
  return `course:${courseId}`;
}

wss.on("connection", (socket, context) => {
  const { courseId, user } = context;
  const key = roomKey(courseId);

  if (!rooms.has(key)) rooms.set(key, new Set());
  rooms.get(key).add(socket);

  socket.on("message", async (raw) => {
    let frame;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      socket.send(JSON.stringify({ type: "error", code: "INVALID_FRAME" }));
      return;
    }
    if (frame.type !== "send_danmaku") return;

    const content = String(frame.content || "").trim();
    if (!content) {
      socket.send(JSON.stringify({ type: "error", code: "EMPTY_MESSAGE" }));
      return;
    }
    if (content.length > 500) {
      socket.send(JSON.stringify({ type: "error", code: "MESSAGE_TOO_LONG" }));
      return;
    }

    // user由握手阶段校验并写入，不信任客户端伪造的sender。
    const accepted = await saveAndBroadcast({
      courseId,
      senderUserId: user.id,
      senderDisplayName: user.displayName,
      messageId: frame.messageId,
      content,
      sentAt: frame.sentAt
    });

    socket.send(JSON.stringify({
      type: accepted ? "ack" : "error",
      messageId: frame.messageId,
      accepted,
      code: accepted ? undefined : "DUPLICATE_MESSAGE",
      serverTime: new Date().toISOString()
    }));
  });

  socket.on("close", () => rooms.get(key)?.delete(socket));
});

async function saveAndBroadcast(message) {
  // 实现中应通过数据库唯一约束
  // INSERT ... ON CONFLICT (course_id, message_id) DO NOTHING。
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
