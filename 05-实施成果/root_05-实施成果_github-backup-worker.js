/**
 * 后端GitHub回写示例。
 * 必须使用GitHub App短期令牌或密钥管理服务，不允许浏览器持有PAT。
 */
async function exportCourseBackup({ courseId, db, githubClient }) {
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
    schemaVersion: "1.2",
    exportedAt: new Date().toISOString(),
    attendance: attendance.rows,
    rosters: rosters.rows
  }, null, 2);

  return githubClient.createOrUpdateFile({
    owner: process.env.GITHUB_OWNER,
    repo: process.env.GITHUB_REPO,
    path: `exports/${courseId}/attendance-${new Date().toISOString().slice(0, 10)}.json`,
    content: payload,
    message: `backup: attendance export ${courseId}`
  });
}
