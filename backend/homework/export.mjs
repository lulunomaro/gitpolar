/**
 * @file       export.mjs
 * @brief      作业提交附件 ZIP 流式打包导出与作业成绩统计 CSV 构建（Layer 4，复用 core/upload.mjs）。
 */

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { db } from '../store.mjs';
import { contentDisposition } from '../auth.mjs';
import { homeworkFilesRoot } from '../config.mjs';
import { csvEscape, safeZipSegment } from '../core/upload.mjs';
import { REVIEW_STATUS_LABELS } from './schema.mjs';
import {
  displayNameOf,
  getExpectedMembersForHomework,
  parseJson,
  roundScore,
  userSummaryMap,
} from './access.mjs';

/**
 * @brief      将选定提交记录的全部附件与说明备注打包为 ZIP 流式响应。
 */
export async function streamSubmissionsZip(res, hwRow, subRows) {
  const questions = db
    .prepare('SELECT * FROM homework_questions WHERE homework_id=? ORDER BY sort_order ASC, created_at ASC')
    .all(hwRow.id);
  const qIndexMap = new Map(questions.map((q, idx) => [q.id, { q, num: idx + 1 }]));
  const uMap = userSummaryMap(subRows.map((s) => s.user_id));

  const zip = new ZipFile();
  const usedPaths = new Set();
  const uniqueZipPath = (candidate) => {
    let p = candidate;
    let n = 2;
    while (usedPaths.has(p)) {
      const dot = candidate.lastIndexOf('.');
      p =
        dot > candidate.lastIndexOf('/')
          ? `${candidate.slice(0, dot)}_${n}${candidate.slice(dot)}`
          : `${candidate}_${n}`;
      n++;
    }
    usedPaths.add(p);
    return p;
  };

  let addedAny = false;
  for (const sub of subRows) {
    const stu = uMap.get(sub.user_id) || {
      username: `user${sub.user_id}`,
      name: displayNameOf(sub.user_id),
    };
    const folder = `${safeZipSegment(stu.name)}_${safeZipSegment(stu.username)}`;

    const files = db
      .prepare('SELECT * FROM homework_submission_files WHERE submission_id=? ORDER BY created_at ASC')
      .all(sub.id);
    for (const f of files) {
      const fullPath = join(homeworkFilesRoot, f.storage_name);
      try {
        await stat(fullPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn('[homework] stat submission file for zip failed:', fullPath, err?.message || err);
        }
        continue;
      }
      const qInfo = qIndexMap.get(f.question_id);
      const qPrefix = qInfo ? `Q${qInfo.num}_${safeZipSegment(qInfo.q.title, 'item')}` : 'files';
      const zipPath = uniqueZipPath(
        `${folder}/${qPrefix}/${safeZipSegment(f.original_name, 'file.bin')}`,
      );
      zip.addFile(fullPath, zipPath);
      addedAny = true;
    }

    const ansRows = db.prepare('SELECT * FROM homework_answers WHERE submission_id=?').all(sub.id);
    for (const a of ansRows) {
      const qInfo = qIndexMap.get(a.question_id);
      if (!qInfo) continue;
      const parsed = parseJson(
        a.answer_json,
        {},
        `homework_answers.answer_json(${sub.id}:${a.question_id})`,
      );
      if (typeof parsed.text === 'string' && parsed.text.trim()) {
        const zipPath = uniqueZipPath(
          `${folder}/Q${qInfo.num}_${safeZipSegment(qInfo.q.title, 'item')}/说明备注.txt`,
        );
        zip.addBuffer(Buffer.from(parsed.text, 'utf8'), zipPath);
        addedAny = true;
      }
    }
  }

  if (!addedAny) {
    zip.addBuffer(Buffer.from('当前选定范围内暂无可打包的作业附件。\n', 'utf8'), 'README.txt');
  }
  zip.outputStream.on('error', () => {});
  zip.on('error', (error) => zip.outputStream.destroy(error));
  const abort = () => {
    zip.outputStream.destroy();
  };
  res.once('close', abort);
  zip.end();

  const fileLabel =
    subRows.length === 1
      ? `${safeZipSegment(hwRow.title)}_${safeZipSegment(displayNameOf(subRows[0].user_id))}_作业附件.zip`
      : `${safeZipSegment(hwRow.title)}_全员作业附件.zip`;
  try {
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Cache-Control': 'private, no-store',
      'Content-Disposition': contentDisposition('attachment', fileLabel, 'homework.zip'),
    });
    await pipeline(zip.outputStream, res);
  } finally {
    res.off('close', abort);
    abort();
  }
}

/**
 * @brief      生成带 UTF-8 BOM 的作业成绩与提交统计 CSV Buffer 及文件名。
 */
export function buildHomeworkStatsCsv(hwRow) {
  const subRows = db
    .prepare('SELECT * FROM homework_submissions WHERE homework_id=? ORDER BY total_score DESC, submitted_at ASC')
    .all(hwRow.id);
  const uMap = userSummaryMap(subRows.map((r) => r.user_id));
  const fileCounts = new Map(
    db
      .prepare(
        'SELECT submission_id, COUNT(*) AS cnt FROM homework_submission_files WHERE submission_id IN (SELECT id FROM homework_submissions WHERE homework_id=?) GROUP BY submission_id',
      )
      .all(hwRow.id)
      .map((r) => [r.submission_id, Number(r.cnt)]),
  );
  const totalPoints = roundScore(
    db
      .prepare('SELECT COALESCE(SUM(points), 0) AS p FROM homework_questions WHERE homework_id=?')
      .get(hwRow.id)?.p || 0,
  );
  const expectedMembers = getExpectedMembersForHomework(hwRow);
  const subByUser = new Map(subRows.map((s) => [s.user_id, s]));

  const lines = [
    [
      '姓名',
      '用户名',
      '所属组别',
      '提交状态',
      '是否逾期',
      '提交次数',
      '提交时间',
      '审批状态',
      '附件数',
      '总分',
      '得分率',
      '批改状态',
      '批改评语',
    ]
      .map(csvEscape)
      .join(','),
  ];

  const submittedRows = subRows.filter((s) => s.status === 'submitted');
  for (const s of submittedRows) {
    const u = uMap.get(s.user_id) || {
      username: `user${s.user_id}`,
      name: displayNameOf(s.user_id),
      groupNames: [],
    };
    const rate = totalPoints > 0 ? `${Math.round((roundScore(s.total_score) / totalPoints) * 100)}%` : '—';
    lines.push(
      [
        u.name,
        u.username,
        (u.groupNames || []).join(' / '),
        '已提交',
        s.is_late ? '逾期补交' : '按时提交',
        s.revision || 1,
        s.submitted_at || '',
        REVIEW_STATUS_LABELS[s.review_status || 'pending_approval'] || s.review_status || '',
        fileCounts.get(s.id) || 0,
        roundScore(s.total_score),
        rate,
        s.grading_status === 'graded' ? '已批改' : '待批改',
        s.grader_comment || '',
      ]
        .map(csvEscape)
        .join(','),
    );
  }

  for (const m of expectedMembers) {
    const sub = subByUser.get(m.id);
    if (sub && sub.status === 'submitted') continue;
    lines.push(
      [
        m.name,
        m.username,
        (m.groupNames || []).join(' / '),
        sub ? '草稿未交' : '未提交',
        '—',
        0,
        '',
        '未提交',
        sub ? fileCounts.get(sub.id) || 0 : 0,
        '',
        '',
        '未提交',
        '',
      ]
        .map(csvEscape)
        .join(','),
    );
  }

  const csvBuffer = Buffer.from('\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
  const csvName = `${safeZipSegment(hwRow.title)}_作业统计表.csv`;
  return { csvBuffer, csvName };
}

/**
 * @brief      将作业统计 CSV 直接写入 HTTP 响应。
 */
export function sendHomeworkStatsCsv(res, hwRow) {
  const { csvBuffer, csvName } = buildHomeworkStatsCsv(hwRow);
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': csvBuffer.byteLength,
    'Cache-Control': 'private, no-store',
    'Content-Disposition': contentDisposition('attachment', csvName, 'homework.csv'),
  });
  res.end(csvBuffer);
}
