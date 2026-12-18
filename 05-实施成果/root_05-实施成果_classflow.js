/**
 * 浏览器端名单预校验。
 * 服务端必须重复执行相同规则，不能把前端校验作为安全边界。
 */
function validateRosterRows(rows, options = {}) {
  const studentNoPattern =
    options.studentNoPattern || /^[A-Za-z0-9_-]{4,30}$/;
  const existing = new Set(options.existingStudentNos || []);
  const seen = new Set();
  const errors = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 2;
    const studentNo = String(row.studentNo || "").trim();
    const studentName = String(row.studentName || "").trim();
    const className = String(row.className || "").trim();

    if (!studentNo) {
      errors.push({ row: rowNumber, field: "studentNo", code: "MISSING_STUDENT_NO", message: "学号不能为空" });
    } else if (!studentNoPattern.test(studentNo)) {
      errors.push({ row: rowNumber, field: "studentNo", code: "INVALID_STUDENT_NO", message: "学号格式非法" });
    }

    if (!studentName) {
      errors.push({ row: rowNumber, field: "studentName", code: "MISSING_STUDENT_NAME", message: "姓名不能为空" });
    }
    if (!className) {
      errors.push({ row: rowNumber, field: "className", code: "MISSING_CLASS_NAME", message: "班级不能为空" });
    }

    if (studentNo) {
      if (seen.has(studentNo)) {
        errors.push({ row: rowNumber, field: "studentNo", code: "DUPLICATE_STUDENT_NO", message: "当前文件中学号重复" });
      } else {
        seen.add(studentNo);
      }
      if (existing.has(studentNo)) {
        errors.push({ row: rowNumber, field: "studentNo", code: "EXISTING_STUDENT_NO", message: "该学号已存在于云端名单" });
      }
    }
  });

  const affectedRows = new Set(errors.map((error) => error.row));
  return {
    valid: errors.length === 0,
    validRows: rows.length - affectedRows.size,
    errors
  };
}
