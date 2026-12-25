/**
 * @file       export.mjs
 * @brief      考生答卷与实机提交文件流式 ZIP 打包、防公式注入成绩单 CSV 生成。
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { db } from '../store.mjs';
import { contentDisposition, fail } from '../auth.mjs';
import { examFilesRoot } from '../config.mjs';
import { csvEscape, safeZipSegment, sanitizeFileName } from '../core/upload.mjs';
import { normalizeLanguage } from '../exam-runner.mjs';
import { REVIEW_STATUS_LABELS } from './schema.mjs';
import { displayNameOf, parseJson, roundScore, userSummaryMap } from './access.mjs';

export async function streamAttemptZip(res, examRow, attempts) {
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC').all(examRow.id);
  const qMap = new Map(questions.map((q) => [q.id, q]));
  const users = userSummaryMap(attempts.map((a) => a.user_id));

  // Verify every referenced file exists BEFORE sending ZIP headers.
  const entriesToAdd = [];
  const missingNames = [];
  const buffersToAdd = [];

  for (const attempt of attempts) {
    const u = users.get(attempt.user_id) || { username: `user${attempt.user_id}`, name: displayNameOf(attempt.user_id) };
    const prefix = attempts.length === 1
      ? ''
      : `${safeZipSegment(`${u.name}_${u.username}`)}/`;

    const answers = db.prepare('SELECT * FROM exam_answers WHERE attempt_id=?').all(attempt.id);
    const files = db.prepare('SELECT * FROM exam_submission_files WHERE attempt_id=? ORDER BY created_at ASC').all(attempt.id);

    const summaryLines = [
      `考试名称：${examRow.title}`,
      `考生：${u.name} (@${u.username})`,
      `状态：${attempt.status}${attempt.terminated_reason ? `（${attempt.terminated_reason}）` : ''}`,
      `开考时间：${attempt.started_at}`,
      `笔试冻结时间：${attempt.written_submitted_at || '—'}`,
      `交卷时间：${attempt.submitted_at || '—'}`,
      `违纪次数：${attempt.violation_count}`,
      `客观分：${roundScore(attempt.auto_score)} | 主观分：${roundScore(attempt.manual_score)} | 总分：${roundScore(attempt.total_score)}`,
      '',
      '--- 答题记录 ---',
    ];

    for (const a of answers) {
      const q = qMap.get(a.question_id);
      if (!q) continue;
      const ans = parseJson(a.answer_json, {}, 'exams.answer.payload');
      summaryLines.push(`\n[${q.section === 'practical' ? '实机' : '笔试'}] ${q.title} (${q.points}分)`);
      if (q.type === 'code' && typeof ans.code === 'string' && ans.code.trim()) {
        const ext = normalizeLanguage(ans.language) === 'python' ? 'py' : 'c';
        const codeFileName = `${prefix}code/${safeZipSegment(`${q.section}_${q.sort_order}_${q.title}`)}.${ext}`;
        buffersToAdd.push({ name: codeFileName, buffer: Buffer.from(ans.code, 'utf8') });
        summaryLines.push(`代码文件已导出：${codeFileName}（语言：${ans.language || 'c'}，自动分：${roundScore(a.auto_score)}）`);
      } else {
        summaryLines.push(`作答：${JSON.stringify(ans)}`);
      }
      if (a.grader_note) summaryLines.push(`评语：${a.grader_note}`);
    }

    buffersToAdd.push({ name: `${prefix}summary.txt`, buffer: Buffer.from(summaryLines.join('\n') + '\n', 'utf8') });

    const usedNames = new Set();
    for (const f of files) {
      const fullPath = join(examFilesRoot, f.storage_name);
      let info;
      try {
        info = await stat(fullPath);
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
          missingNames.push(`${u.name}/${f.original_name}`);
          continue;
        }
        throw err;
      }
      const q = qMap.get(f.question_id);
      const qFolder = q ? safeZipSegment(`Q${q.sort_order}_${q.title}`) : 'files';
      let entryName = `${prefix}files/${qFolder}/${sanitizeFileName(f.original_name)}`;
      if (usedNames.has(entryName)) {
        entryName = `${prefix}files/${qFolder}/${f.id.slice(0, 8)}_${sanitizeFileName(f.original_name)}`;
      }
      usedNames.add(entryName);
      entriesToAdd.push({ fullPath, entryName, size: info.size });
    }
  }

  if (missingNames.length) {
    fail(409, `无法导出完整实机包，以下提交文件已从磁盘缺失：${missingNames.slice(0, 5).join('、')}${missingNames.length > 5 ? ' 等' : ''}`);
  }
  if (res.destroyed) return;

  const zip = new ZipFile();
  const activeStreams = new Set();
  zip.outputStream.on('error', () => {});
  const abort = () => {
    for (const s of activeStreams) s.destroy();
    zip.outputStream.destroy();
  };
  res.once('close', abort);
  zip.on('error', (error) => zip.outputStream.destroy(error));

  try {
    const zipName = `${safeZipSegment(examRow.title)}_${attempts.length === 1 ? 'submission' : 'all_submissions'}.zip`;
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition('attachment', zipName, 'exam-submissions.zip'),
    });

    for (const item of buffersToAdd) {
      zip.addBuffer(item.buffer, item.name);
    }
    for (const entry of entriesToAdd) {
      zip.addReadStreamLazy(entry.entryName, { size: entry.size }, (callback) => {
        if (res.destroyed) return callback(new Error('下载已取消。'));
        const stream = createReadStream(entry.fullPath);
        activeStreams.add(stream);
        stream.once('close', () => activeStreams.delete(stream));
        stream.once('error', (error) => zip.outputStream.destroy(error));
        callback(null, stream);
      });
    }

    const done = pipeline(zip.outputStream, res);
    zip.end();
    await done;
  } finally {
    res.off('close', abort);
    abort();
  }
}

export function buildExamGradesCsv(examRow) {
  const rows = db
    .prepare('SELECT * FROM exam_attempts WHERE exam_id=? AND is_active=1 ORDER BY total_score DESC, started_at ASC')
    .all(examRow.id);
  const users = userSummaryMap(rows.map((r) => r.user_id));
  const fileCounts = new Map(
    db.prepare('SELECT attempt_id, COUNT(*) AS cnt FROM exam_submission_files WHERE attempt_id IN (SELECT id FROM exam_attempts WHERE exam_id=?) GROUP BY attempt_id')
      .all(examRow.id)
      .map((r) => [r.attempt_id, Number(r.cnt)]),
  );
  const statusText = {
    written: '笔试进行中',
    practical: '实机进行中',
    submitted: '已交卷',
    terminated_violation: '切屏强制交卷',
  };
  const lines = [
    ['姓名', '用户名', '考试状态', '审批状态', '开考时间', '笔试冻结时间', '最终交卷时间', '违纪次数', '违纪原因', '实机文件数', '客观分', '主观分', '总分', '阅卷状态', '阅卷评语']
      .map(csvEscape)
      .join(','),
  ];
  for (const a of rows) {
    const u = users.get(a.user_id) || { username: `user${a.user_id}`, name: displayNameOf(a.user_id) };
    lines.push([
      u.name,
      u.username,
      statusText[a.status] || a.status,
      REVIEW_STATUS_LABELS[a.review_status || 'none'] || a.review_status || '',
      a.started_at || '',
      a.written_submitted_at || '',
      a.submitted_at || '',
      a.violation_count || 0,
      a.terminated_reason || '',
      fileCounts.get(a.id) || 0,
      roundScore(a.auto_score),
      roundScore(a.manual_score),
      roundScore(a.total_score),
      a.grading_status === 'graded' ? '已阅卷' : '待阅卷',
      a.grader_comment || '',
    ].map(csvEscape).join(','));
  }
  const csvBuffer = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
  const csvName = `${safeZipSegment(examRow.title)}_成绩表.csv`;
  return { csvBuffer, csvName };
}

export function sendExamGradesCsv(res, examRow) {
  const { csvBuffer, csvName } = buildExamGradesCsv(examRow);
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': csvBuffer.byteLength,
    'Cache-Control': 'private, no-store',
    'Content-Disposition': contentDisposition('attachment', csvName, 'exam-scores.csv'),
  });
  res.end(csvBuffer);
}
