/**
 * @file       papers.mjs
 * @brief      独立试卷库（编写试题）CRUD、从母卷克隆发布在线考试与从考试反向另存为试卷。
 */

import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { db, now } from '../store.mjs';
import { fail } from '../auth.mjs';
import { examFilesRoot } from '../config.mjs';
import { runTx } from '../core/tx.mjs';
import { QUESTION_TYPES } from './schema.mjs';
import {
  canCreateExam,
  canManageExam,
  displayNameOf,
  normalizeExamEntryWindow,
  parseJson,
  roundScore,
  trackLabelFor,
} from './access.mjs';
import { hydrateQuestion, normalizeQuestionConfig } from './questions.mjs';
import { hydrateExamSummary, validateExamMetaInput } from './attempts.mjs';

export function hydratePaperSummary(paperRow, user) {
  const counts = db.prepare(`
    SELECT section, COUNT(*) AS count, COALESCE(SUM(points), 0) AS points
    FROM exam_paper_questions WHERE paper_id=? GROUP BY section
  `).all(paperRow.id);
  const writtenStat = counts.find((c) => c.section === 'written') || { count: 0, points: 0 };
  const practicalStat = counts.find((c) => c.section === 'practical') || { count: 0, points: 0 };
  const linkedRows = db.prepare('SELECT * FROM exams WHERE paper_id=? ORDER BY created_at DESC').all(paperRow.id);
  const publishedExams = linkedRows
    .filter((ex) => canManageExam(user, ex))
    .map((ex) => ({
      id: ex.id,
      title: ex.title,
      status: ex.status,
      entryStartAt: ex.entry_start_at || null,
      entryEndAt: ex.entry_end_at || null,
      createdAt: ex.created_at,
    }));

  return {
    id: paperRow.id,
    title: paperRow.title,
    description: paperRow.description,
    teamId: paperRow.team_id,
    track: paperRow.track,
    trackLabel: trackLabelFor(paperRow.track, paperRow.team_id),
    scope: paperRow.scope,
    writtenDurationMin: paperRow.written_duration_min,
    hasPractical: Boolean(paperRow.has_practical),
    practicalDurationMin: paperRow.practical_duration_min,
    maxViolations: paperRow.max_violations,
    graceMs: paperRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(paperRow.show_answer_after_grade),
    allowedLanguages: parseJson(paperRow.allowed_languages_json, ['c', 'python'], 'exams.paper.allowed_languages'),
    writtenCount: Number(writtenStat.count || 0),
    writtenPoints: roundScore(writtenStat.points),
    practicalCount: Number(practicalStat.count || 0),
    practicalPoints: roundScore(practicalStat.points),
    totalPoints: roundScore(Number(writtenStat.points || 0) + Number(practicalStat.points || 0)),
    publishedCount: publishedExams.length,
    publishedExams,
    createdBy: paperRow.created_by,
    creatorName: displayNameOf(paperRow.created_by),
    createdAt: paperRow.created_at,
    updatedAt: paperRow.updated_at,
    canManage: true,
  };
}

export function hydratePaperQuestions(paperId) {
  const qRows = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(paperId);
  const assetRows = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(paperId);
  const assetsByQ = new Map();
  for (const a of assetRows) {
    if (!assetsByQ.has(a.question_id)) assetsByQ.set(a.question_id, []);
    assetsByQ.get(a.question_id).push(a);
  }
  const assetUrlPrefix = `/api/exams/papers/${encodeURIComponent(paperId)}/assets`;
  return qRows.map((q) => hydrateQuestion(q, {
    managerMode: true,
    assets: assetsByQ.get(q.id) || [],
    assetUrlPrefix,
  }));
}

export function insertPaperQuestionInsideTx(paperId, paperTrack, qInput, fallbackSortOrder) {
  const section = qInput.section === 'practical' ? 'practical' : 'written';
  const type = String(qInput.type || '').trim();
  if (!QUESTION_TYPES.has(type)) fail(400, `无效题型：${type}`);
  if (section === 'written' && type === 'file_upload') {
    fail(400, '文件提交题仅支持放在实机阶段（笔试阶段禁止切屏）。');
  }
  const title = String(qInput.title || '').trim();
  if (!title || title.length > 200) fail(400, '请输入 1–200 字的题目标题。');
  const prompt = String(qInput.prompt ?? '').trim().slice(0, 20000);
  const points = roundScore(Math.min(1000, Math.max(0, Number(qInput.points ?? 10))));
  const sortOrder = Number.isFinite(Number(qInput.sortOrder)) ? Math.round(Number(qInput.sortOrder)) : fallbackSortOrder;
  const config = normalizeQuestionConfig(type, qInput.config, paperTrack);
  const id = randomUUID();
  const at = now();
  db.prepare(`
    INSERT INTO exam_paper_questions(id, paper_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, paperId, section, sortOrder, type, title, prompt, points, JSON.stringify(config), at, at);
  return db.prepare('SELECT * FROM exam_paper_questions WHERE id=?').get(id);
}

export function createPaperWithOptionalQuestions(user, input) {
  const meta = validateExamMetaInput({ ...input, status: 'draft' }, user, null);
  const paperId = randomUUID();
  const at = now();
  runTx(() => {
    db.prepare(`
      INSERT INTO exam_papers(
        id, title, description, team_id, track, scope,
        written_duration_min, has_practical, practical_duration_min,
        max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
        allowed_languages_json, created_by, created_at, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      paperId, meta.title, meta.description, meta.teamId, meta.track, meta.scope,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, user.id, at, at,
    );
    const questions = Array.isArray(input.questions) ? input.questions : [];
    let writtenOrder = 1;
    let practicalOrder = 1;
    for (const q of questions) {
      const order = q?.section === 'practical' ? practicalOrder++ : writtenOrder++;
      insertPaperQuestionInsideTx(paperId, meta.track, q, order);
    }
  });
  return db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
}

export function assertPaperManageableInsideTx(user, paperId) {
  const latestPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
  if (!latestPaper) fail(404, '找不到该试卷。');
  if (!canManageExam(user, latestPaper)) {
    fail(403, '试卷归属或组长权限已变更，无权操作该试卷。');
  }
  return latestPaper;
}

export function loadManagedPaper(user, paperId) {
  if (!canCreateExam(user)) fail(403, '只有管理员或各组组长可以访问试卷库。');
  const paperRow = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperId);
  if (!paperRow) fail(404, '找不到该试卷。');
  if (!canManageExam(user, paperRow)) fail(403, '只有管理员或本组组长可以管理该试卷。');
  return paperRow;
}

export function updatePaperRecord(user, paperId, input = {}) {
  const paperRow = loadManagedPaper(user, paperId);
  const meta = validateExamMetaInput({ ...(input || {}), status: 'draft' }, user, paperRow);
  const at = now();
  const updated = runTx(() => {
    const latestPaper = db.prepare('SELECT * FROM exam_papers WHERE id=?').get(paperRow.id);
    if (!latestPaper) fail(404, '找不到该试卷。');
    if (!canManageExam(user, latestPaper)) fail(403, '试卷归属或组长权限已变更，无权修改该试卷。');
    db.prepare(`
      UPDATE exam_papers SET
        title=?, description=?, team_id=?, track=?, scope=?,
        written_duration_min=?, has_practical=?, practical_duration_min=?,
        max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
        allowed_languages_json=?, updated_at=?
      WHERE id=?
    `).run(
      meta.title, meta.description, meta.teamId, meta.track, meta.scope,
      meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
      meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
      meta.allowedLanguagesJson, at, latestPaper.id,
    );
    return db.prepare('SELECT * FROM exam_papers WHERE id=?').get(latestPaper.id);
  });
  return { paper: hydratePaperSummary(updated, user) };
}

export async function deletePaperRecord(user, paperId) {
  const paperRow = loadManagedPaper(user, paperId);
  const assetPaths = runTx(() => {
    const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
    const pList = db
      .prepare('SELECT storage_name FROM exam_paper_assets WHERE paper_id=?')
      .all(latestPaper.id)
      .map((r) => r.storage_name);
    db.prepare('DELETE FROM exam_papers WHERE id=?').run(latestPaper.id);
    return pList;
  });
  await rm(join(examFilesRoot, 'paper-assets', paperRow.id), { recursive: true, force: true }).catch(() => {});
  for (const storageName of assetPaths) {
    await rm(join(examFilesRoot, storageName), { force: true }).catch(() => {});
  }
  return { ok: true };
}

export function buildPaperExportPayload(user, paperId) {
  const paperRow = loadManagedPaper(user, paperId);
  const qRows = db
    .prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC')
    .all(paperRow.id);
  return {
    title: paperRow.title,
    description: paperRow.description,
    track: paperRow.track,
    teamId: paperRow.team_id,
    scope: paperRow.scope,
    writtenDurationMin: paperRow.written_duration_min,
    hasPractical: Boolean(paperRow.has_practical),
    practicalDurationMin: paperRow.practical_duration_min,
    maxViolations: paperRow.max_violations,
    graceMs: paperRow.grace_ms,
    showScoreAfterSubmit: false,
    showAnswerAfterGrade: Boolean(paperRow.show_answer_after_grade),
    allowedLanguages: parseJson(paperRow.allowed_languages_json, ['c', 'python'], 'exams.paper.allowed_languages'),
    questions: qRows.map((q) => ({
      section: q.section,
      sortOrder: q.sort_order,
      type: q.type,
      title: q.title,
      prompt: q.prompt,
      points: roundScore(q.points),
      config: parseJson(q.config_json, {}, 'exams.question.config'),
    })),
  };
}

export async function publishExamFromPaper(user, paperRow, input = {}) {
  const savePaperFirst = Boolean(input.savePaperFirst);
  // Pre-validate user input (including admission window) before copying attachment files on disk.
  normalizeExamEntryWindow(input, null);
  const prePaperMeta = savePaperFirst
    ? validateExamMetaInput({ ...(input.paperMeta || input), status: 'draft' }, user, paperRow)
    : null;
  const preQuestions = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(paperRow.id);
  const preHasPractical = prePaperMeta
    ? Boolean(prePaperMeta.hasPractical)
    : (input.hasPractical !== undefined && !savePaperFirst ? Boolean(input.hasPractical) : Boolean(paperRow.has_practical));
  const preWrittenCount = preQuestions.filter((q) => q.section === 'written').length;
  if (!preQuestions.length || (!preHasPractical && preWrittenCount === 0)) {
    fail(400, !preQuestions.length
      ? '该试卷尚未添加任何题目，请先添加题目后再发布考试。'
      : '已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
  }

  const preAssets = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(paperRow.id);
  const newExamId = randomUUID();
  const assetDir = join(examFilesRoot, 'assets', newExamId);
  const copiedAssetMap = new Map();
  let committed = false;

  try {
    if (preAssets.length) {
      await mkdir(assetDir, { recursive: true });
      for (const a of preAssets) {
        const newAssetId = randomUUID();
        const storageName = `assets/${newExamId}/${newAssetId}.bin`;
        const srcPath = join(examFilesRoot, a.storage_name);
        const dstPath = join(examFilesRoot, storageName);
        try {
          await copyFile(srcPath, dstPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            fail(409, `题目参考附件「${a.original_name}」在磁盘上缺失，请重新上传后再发布。`);
          }
          throw err;
        }
        copiedAssetMap.set(a.id, { newAssetId, storageName });
      }
    }

    const { createdExam, updatedPaper, usedAssetIds } = runTx(() => {
      const latestPaper = assertPaperManageableInsideTx(user, paperRow.id);
      const paperMeta = savePaperFirst
        ? validateExamMetaInput({ ...(input.paperMeta || input), status: 'draft' }, user, latestPaper)
        : null;
      const baseRow = paperMeta
        ? {
            ...latestPaper,
            title: paperMeta.title,
            description: paperMeta.description,
            team_id: paperMeta.teamId,
            track: paperMeta.track,
            scope: paperMeta.scope,
            written_duration_min: paperMeta.writtenDurationMin,
            has_practical: paperMeta.hasPractical,
            practical_duration_min: paperMeta.practicalDurationMin,
            max_violations: paperMeta.maxViolations,
            grace_ms: paperMeta.graceMs,
            show_score_after_submit: paperMeta.showScoreAfterSubmit,
            show_answer_after_grade: paperMeta.showAnswerAfterGrade,
            allowed_languages_json: paperMeta.allowedLanguagesJson,
          }
        : latestPaper;

      const examTitleOverride = input.examTitle !== undefined
        ? String(input.examTitle || '').trim()
        : (input.title !== undefined && !savePaperFirst ? String(input.title || '').trim() : '');
      const examMeta = validateExamMetaInput({
        ...(savePaperFirst ? {
          unlimitedEntryTime: input.unlimitedEntryTime,
          entryStartAt: input.entryStartAt,
          entryEndAt: input.entryEndAt,
        } : input),
        title: examTitleOverride || baseRow.title,
        status: 'published',
      }, user, baseRow);

      const txQuestions = db.prepare('SELECT * FROM exam_paper_questions WHERE paper_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(latestPaper.id);
      const txWrittenCount = txQuestions.filter((q) => q.section === 'written').length;
      if (!txQuestions.length) {
        fail(400, '该试卷尚未添加任何题目，请先添加题目后再发布考试。');
      }
      if (!examMeta.hasPractical && txWrittenCount === 0) {
        fail(400, '已关闭第二阶段「实机部分」，请至少添加一道笔试题目后再发布考试。');
      }

      const txAssets = db.prepare('SELECT * FROM exam_paper_assets WHERE paper_id=? ORDER BY created_at ASC').all(latestPaper.id);
      for (const a of txAssets) {
        if (!copiedAssetMap.has(a.id)) {
          fail(409, '试卷参考附件正在变更，请重新点击发布。');
        }
      }
      const at = now();
      if (paperMeta) {
        db.prepare(`
          UPDATE exam_papers SET
            title=?, description=?, team_id=?, track=?, scope=?,
            written_duration_min=?, has_practical=?, practical_duration_min=?,
            max_violations=?, grace_ms=?, show_score_after_submit=?, show_answer_after_grade=?,
            allowed_languages_json=?, updated_at=?
          WHERE id=?
        `).run(
          paperMeta.title, paperMeta.description, paperMeta.teamId, paperMeta.track, paperMeta.scope,
          paperMeta.writtenDurationMin, paperMeta.hasPractical, paperMeta.practicalDurationMin,
          paperMeta.maxViolations, paperMeta.graceMs, paperMeta.showScoreAfterSubmit, paperMeta.showAnswerAfterGrade,
          paperMeta.allowedLanguagesJson, at, latestPaper.id,
        );
      }

      db.prepare(`
        INSERT INTO exams(
          id, paper_id, title, description, team_id, track, scope, status,
          written_duration_min, has_practical, practical_duration_min,
          max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
          allowed_languages_json, entry_start_at, entry_end_at, created_by, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        newExamId, latestPaper.id, examMeta.title, examMeta.description, examMeta.teamId, examMeta.track, examMeta.scope, 'published',
        examMeta.writtenDurationMin, examMeta.hasPractical, examMeta.practicalDurationMin,
        examMeta.maxViolations, examMeta.graceMs, examMeta.showScoreAfterSubmit, examMeta.showAnswerAfterGrade,
        examMeta.allowedLanguagesJson, examMeta.entryStartAt, examMeta.entryEndAt, user.id, at, at,
      );

      const qIdMap = new Map();
      const insQ = db.prepare(`
        INSERT INTO exam_questions(id, exam_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const q of txQuestions) {
        const newQId = randomUUID();
        qIdMap.set(q.id, newQId);
        insQ.run(newQId, newExamId, q.section, q.sort_order, q.type, q.title, q.prompt, q.points, q.config_json, at, at);
      }

      const insA = db.prepare(`
        INSERT INTO exam_question_assets(id, exam_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const usedIds = new Set();
      for (const a of txAssets) {
        const mappedQId = qIdMap.get(a.question_id);
        const copied = copiedAssetMap.get(a.id);
        if (!mappedQId || !copied) continue;
        usedIds.add(a.id);
        insA.run(
          copied.newAssetId, newExamId, mappedQId, a.original_name, a.ext,
          a.mime_type, a.size_bytes, a.sha256, copied.storageName, user.id, at,
        );
      }

      return {
        createdExam: db.prepare('SELECT * FROM exams WHERE id=?').get(newExamId),
        updatedPaper: db.prepare('SELECT * FROM exam_papers WHERE id=?').get(latestPaper.id),
        usedAssetIds: usedIds,
      };
    });
    committed = true;

    // Clean up any pre-copied files whose source asset was concurrently removed before commit.
    for (const [srcAssetId, copied] of copiedAssetMap.entries()) {
      if (!usedAssetIds.has(srcAssetId)) {
        await rm(join(examFilesRoot, copied.storageName), { force: true }).catch(() => {});
      }
    }

    return {
      exam: hydrateExamSummary(createdExam, user),
      paper: hydratePaperSummary(updatedPaper, user),
    };
  } catch (error) {
    if (!committed && copiedAssetMap.size) {
      await rm(assetDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function saveExamAsPaper(user, examRow, input = {}) {
  const preAssets = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(examRow.id);
  const newPaperId = randomUUID();
  const assetDir = join(examFilesRoot, 'paper-assets', newPaperId);
  const copiedAssetMap = new Map();
  let committed = false;

  try {
    if (preAssets.length) {
      await mkdir(assetDir, { recursive: true });
      for (const a of preAssets) {
        const newAssetId = randomUUID();
        const storageName = `paper-assets/${newPaperId}/${newAssetId}.bin`;
        const srcPath = join(examFilesRoot, a.storage_name);
        const dstPath = join(examFilesRoot, storageName);
        try {
          await copyFile(srcPath, dstPath);
        } catch (err) {
          if (err?.code === 'ENOENT') {
            fail(409, `题目参考附件「${a.original_name}」在磁盘上缺失，无法保存为试卷。`);
          }
          throw err;
        }
        copiedAssetMap.set(a.id, { newAssetId, storageName });
      }
    }

    const { createdPaper, usedAssetIds } = runTx(() => {
      const latestExam = db.prepare('SELECT * FROM exams WHERE id=?').get(examRow.id);
      if (!latestExam) fail(404, '找不到该考试。');
      if (!canManageExam(user, latestExam)) fail(403, '无权将该考试保存为试卷。');
      const paperTitle = String(input.title ?? latestExam.title ?? '').trim() || latestExam.title;
      const meta = validateExamMetaInput({ ...input, title: paperTitle, status: 'draft' }, user, latestExam);
      const txQuestions = db.prepare('SELECT * FROM exam_questions WHERE exam_id=? ORDER BY section DESC, sort_order ASC, created_at ASC').all(latestExam.id);
      const txAssets = db.prepare('SELECT * FROM exam_question_assets WHERE exam_id=? ORDER BY created_at ASC').all(latestExam.id);
      for (const a of txAssets) {
        if (!copiedAssetMap.has(a.id)) fail(409, '考试参考附件正在变更，请重试。');
      }
      const at = now();
      db.prepare(`
        INSERT INTO exam_papers(
          id, title, description, team_id, track, scope,
          written_duration_min, has_practical, practical_duration_min,
          max_violations, grace_ms, show_score_after_submit, show_answer_after_grade,
          allowed_languages_json, created_by, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        newPaperId, meta.title, meta.description, meta.teamId, meta.track, meta.scope,
        meta.writtenDurationMin, meta.hasPractical, meta.practicalDurationMin,
        meta.maxViolations, meta.graceMs, meta.showScoreAfterSubmit, meta.showAnswerAfterGrade,
        meta.allowedLanguagesJson, user.id, at, at,
      );

      const qIdMap = new Map();
      const insQ = db.prepare(`
        INSERT INTO exam_paper_questions(id, paper_id, section, sort_order, type, title, prompt, points, config_json, created_at, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const q of txQuestions) {
        const newQId = randomUUID();
        qIdMap.set(q.id, newQId);
        insQ.run(newQId, newPaperId, q.section, q.sort_order, q.type, q.title, q.prompt, q.points, q.config_json, at, at);
      }

      const insA = db.prepare(`
        INSERT INTO exam_paper_assets(id, paper_id, question_id, original_name, ext, mime_type, size_bytes, sha256, storage_name, uploaded_by, created_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const usedIds = new Set();
      for (const a of txAssets) {
        const mappedQId = qIdMap.get(a.question_id);
        const copied = copiedAssetMap.get(a.id);
        if (!mappedQId || !copied) continue;
        usedIds.add(a.id);
        insA.run(
          copied.newAssetId, newPaperId, mappedQId, a.original_name, a.ext,
          a.mime_type, a.size_bytes, a.sha256, copied.storageName, user.id, at,
        );
      }

      const hasLiveSource = Boolean(
        latestExam.paper_id && db.prepare('SELECT 1 FROM exam_papers WHERE id=?').get(latestExam.paper_id),
      );
      if (!hasLiveSource) {
        db.prepare('UPDATE exams SET paper_id=? WHERE id=?').run(newPaperId, latestExam.id);
      }
      return {
        createdPaper: db.prepare('SELECT * FROM exam_papers WHERE id=?').get(newPaperId),
        usedAssetIds: usedIds,
      };
    });
    committed = true;

    for (const [srcAssetId, copied] of copiedAssetMap.entries()) {
      if (!usedAssetIds.has(srcAssetId)) {
        await rm(join(examFilesRoot, copied.storageName), { force: true }).catch(() => {});
      }
    }

    return hydratePaperSummary(createdPaper, user);
  } catch (error) {
    if (!committed && copiedAssetMap.size) {
      await rm(assetDir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}
