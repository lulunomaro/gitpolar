/**
 * @file       questions.mjs
 * @brief      题型配置规范化、考生/阅卷人安全脱敏投影、代码题锁定框架校验与客观题自动判分。
 */

import { createHash } from 'node:crypto';
import { fail } from '../auth.mjs';
import { normalizeExtensionList } from '../core/upload.mjs';
import { normalizeLanguage } from '../exam-runner.mjs';
import { isScaffoldCodeAnswered, parseScaffold, validateAgainstScaffold } from '../exam-scaffold.mjs';
import { FILE_PRESETS } from './schema.mjs';
import { parseJson, roundScore } from './access.mjs';

export function normalizeQuestionConfig(type, rawConfig = {}, fallbackTrack = 'all') {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  if (type === 'single_choice') {
    const rawOpts = Array.isArray(cfg.options) ? cfg.options : [];
    const options = rawOpts.map((opt, idx) => {
      if (typeof opt === 'string') {
        return { id: String.fromCharCode(65 + idx), text: opt.trim() };
      }
      const id = String(opt?.id || String.fromCharCode(65 + idx)).trim().toUpperCase();
      return { id: id || String.fromCharCode(65 + idx), text: String(opt?.text ?? '').trim() };
    }).filter((o) => o.text || rawOpts.length <= 2);
    const finalOptions = options.length >= 2 ? options : [
      { id: 'A', text: '选项 A' },
      { id: 'B', text: '选项 B' },
    ];
    const correctAnswer = String(cfg.correctAnswer ?? cfg.answer ?? finalOptions[0].id).trim().toUpperCase();
    return {
      options: finalOptions,
      correctAnswer,
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'multiple_choice') {
    const rawOpts = Array.isArray(cfg.options) ? cfg.options : [];
    const options = rawOpts.map((opt, idx) => {
      if (typeof opt === 'string') {
        return { id: String.fromCharCode(65 + idx), text: opt.trim() };
      }
      const id = String(opt?.id || String.fromCharCode(65 + idx)).trim().toUpperCase();
      return { id: id || String.fromCharCode(65 + idx), text: String(opt?.text ?? '').trim() };
    }).filter((o) => o.text || rawOpts.length <= 2);
    const finalOptions = options.length >= 2 ? options : [
      { id: 'A', text: '选项 A' },
      { id: 'B', text: '选项 B' },
    ];
    const rawCorrect = Array.isArray(cfg.correctAnswers)
      ? cfg.correctAnswers
      : (Array.isArray(cfg.answers) ? cfg.answers : String(cfg.correctAnswer || '').split(/[\s,，]+/));
    const correctAnswers = [...new Set(rawCorrect.map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    return {
      options: finalOptions,
      correctAnswers,
      partialCredit: Boolean(cfg.partialCredit),
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'true_false') {
    const raw = cfg.correctAnswer ?? cfg.answer;
    const correctAnswer = raw === true || String(raw).trim().toLowerCase() === 'true' || raw === '对' || raw === '正确';
    return {
      correctAnswer,
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'fill_blank') {
    let blanks = [];
    if (Array.isArray(cfg.blanks) && cfg.blanks.length) {
      blanks = cfg.blanks.map((b, idx) => {
        if (typeof b === 'string') {
          return { label: `空 ${idx + 1}`, answers: [b.trim()].filter(Boolean) };
        }
        const answers = Array.isArray(b?.answers)
          ? b.answers.map((a) => String(a ?? '').trim()).filter(Boolean)
          : [String(b?.answer ?? '').trim()].filter(Boolean);
        return {
          label: String(b?.label || `空 ${idx + 1}`).trim(),
          answers,
        };
      });
    } else {
      const singleAnswers = Array.isArray(cfg.answers)
        ? cfg.answers.map((a) => String(a ?? '').trim()).filter(Boolean)
        : [String(cfg.correctAnswer ?? cfg.answer ?? '').trim()].filter(Boolean);
      blanks = [{ label: '空 1', answers: singleAnswers }];
    }
    return {
      blanks,
      caseSensitive: Boolean(cfg.caseSensitive),
      explanation: String(cfg.explanation || '').trim(),
    };
  }
  if (type === 'short_answer') {
    return {
      placeholder: String(cfg.placeholder || '请在此填写你的作答内容…').trim(),
      referenceAnswer: String(cfg.referenceAnswer || cfg.answer || '').trim(),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  if (type === 'code') {
    const rawLangs = Array.isArray(cfg.allowedLanguages) && cfg.allowedLanguages.length
      ? cfg.allowedLanguages
      : ['c', 'python'];
    const allowedLanguages = [...new Set(rawLangs.map(normalizeLanguage).filter(Boolean))];
    if (!allowedLanguages.length) allowedLanguages.push('c');
    const starterCode = {
      c: typeof cfg.starterCode?.c === 'string' ? cfg.starterCode.c : '',
      python: typeof cfg.starterCode?.python === 'string' ? cfg.starterCode.python : '',
    };
    const rawCases = Array.isArray(cfg.testCases) ? cfg.testCases : [];
    const testCases = rawCases.map((tc, idx) => ({
      id: String(tc?.id || `tc-${idx + 1}`).trim(),
      label: String(tc?.label || `测试点 ${idx + 1}`).trim(),
      input: String(tc?.input ?? ''),
      expectedOutput: String(tc?.expectedOutput ?? tc?.output ?? ''),
      score: Number.isFinite(Number(tc?.score)) ? Math.max(0, Number(tc.score)) : 0,
      hidden: Boolean(tc?.hidden),
    }));
    const timeLimitMs = Math.min(10000, Math.max(200, Number(cfg.timeLimitMs) || 2000));
    const memoryLimitMb = Math.min(1024, Math.max(64, Number(cfg.memoryLimitMb) || 256));
    return {
      allowedLanguages,
      starterCode,
      timeLimitMs,
      memoryLimitMb,
      testCases,
      sampleInput: String(cfg.sampleInput ?? testCases.find((t) => !t.hidden)?.input ?? ''),
      sampleOutput: String(cfg.sampleOutput ?? testCases.find((t) => !t.hidden)?.expectedOutput ?? ''),
      referenceAnswer: String(cfg.referenceAnswer || '').trim(),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  if (type === 'file_upload') {
    const preset = FILE_PRESETS[cfg.preset] ? cfg.preset : (FILE_PRESETS[fallbackTrack] ? fallbackTrack : 'all');
    const allowedExtensions = normalizeExtensionList(cfg.allowedExtensions, FILE_PRESETS, preset);
    return {
      preset,
      allowedExtensions,
      maxFiles: Math.min(20, Math.max(1, Number(cfg.maxFiles) || 10)),
      maxFileMb: Math.min(100, Math.max(1, Number(cfg.maxFileMb) || 100)),
      requireNote: Boolean(cfg.requireNote),
      gradingRubric: String(cfg.gradingRubric || '').trim(),
    };
  }
  fail(400, `不支持的题型：${type}`);
}

export function hydrateQuestion(
  row,
  { managerMode = false, revealSolutions = false, graderMode = false, assets = [], assetUrlPrefix = '' } = {},
) {
  const config = parseJson(row.config_json, {}, 'exams.question.config');
  const showSolutions = Boolean(revealSolutions || graderMode);
  const ownerId = row.exam_id ?? row.paper_id ?? '';
  const urlPrefix = assetUrlPrefix || `/api/exams/${encodeURIComponent(ownerId)}/assets`;
  const base = {
    id: row.id,
    ...(row.paper_id !== undefined ? { paperId: row.paper_id } : { examId: row.exam_id }),
    section: row.section,
    sortOrder: row.sort_order,
    type: row.type,
    title: row.title,
    prompt: row.prompt,
    points: roundScore(row.points),
    assets: assets.map((a) => ({
      id: a.id,
      name: a.original_name,
      sizeBytes: a.size_bytes,
      ext: a.ext,
      url: `${urlPrefix}/${encodeURIComponent(a.id)}`,
      createdAt: a.created_at,
    })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (managerMode) {
    return { ...base, config };
  }
  // Candidate / grader projection: NEVER leak hidden testCases inputs/outputs.
  if (row.type === 'single_choice') {
    return {
      ...base,
      config: {
        options: Array.isArray(config.options) ? config.options : [],
        ...(showSolutions ? { correctAnswer: config.correctAnswer, explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'multiple_choice') {
    return {
      ...base,
      config: {
        options: Array.isArray(config.options) ? config.options : [],
        partialCredit: Boolean(config.partialCredit),
        ...(showSolutions ? { correctAnswers: config.correctAnswers || [], explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'true_false') {
    return {
      ...base,
      config: showSolutions ? { correctAnswer: Boolean(config.correctAnswer), explanation: config.explanation || '' } : {},
    };
  }
  if (row.type === 'fill_blank') {
    const blanks = Array.isArray(config.blanks) ? config.blanks : [{ label: '空 1', answers: [] }];
    return {
      ...base,
      config: {
        blanks: blanks.map((b, idx) => ({
          label: b.label || `空 ${idx + 1}`,
          ...(showSolutions ? { answers: b.answers || [] } : {}),
        })),
        caseSensitive: Boolean(config.caseSensitive),
        ...(showSolutions ? { explanation: config.explanation || '' } : {}),
      },
    };
  }
  if (row.type === 'short_answer') {
    return {
      ...base,
      config: {
        placeholder: config.placeholder || '请在此填写你的作答内容…',
        ...(showSolutions ? { referenceAnswer: config.referenceAnswer || '' } : {}),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  if (row.type === 'code') {
    const allCases = Array.isArray(config.testCases) ? config.testCases : [];
    const publicCases = allCases.filter((tc) => !tc.hidden).map((tc) => ({
      id: tc.id,
      label: tc.label,
      input: tc.input,
      expectedOutput: tc.expectedOutput,
      ...(graderMode ? { score: tc.score } : {}),
    }));
    return {
      ...base,
      config: {
        allowedLanguages: config.allowedLanguages || ['c', 'python'],
        starterCode: config.starterCode || {},
        timeLimitMs: config.timeLimitMs || 2000,
        memoryLimitMb: config.memoryLimitMb || 256,
        sampleInput: config.sampleInput ?? '',
        sampleOutput: config.sampleOutput ?? '',
        publicTestCases: publicCases,
        totalTestCaseCount: allCases.length,
        hiddenTestCaseCount: allCases.length - publicCases.length,
        ...(showSolutions ? { referenceAnswer: config.referenceAnswer || '' } : {}),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  if (row.type === 'file_upload') {
    return {
      ...base,
      config: {
        preset: config.preset || 'all',
        allowedExtensions: config.allowedExtensions || FILE_PRESETS.all.extensions,
        maxFiles: config.maxFiles || 10,
        maxFileMb: config.maxFileMb || 100,
        requireNote: Boolean(config.requireNote),
        ...(graderMode ? { gradingRubric: config.gradingRubric || '' } : {}),
      },
    };
  }
  return { ...base, config: {} };
}

export function sanitizeCodeResultForCandidate(result) {
  if (!result || typeof result !== 'object') return null;
  if (!Array.isArray(result.cases)) return result;
  return {
    ...result,
    cases: result.cases.map((c) => {
      if (c.hidden) {
        return {
          id: c.id,
          label: c.label || '隐藏测试点',
          hidden: true,
          status: c.status,
          passed: Boolean(c.passed),
          durationMs: c.durationMs,
        };
      }
      const { score: _omitScore, ...publicCase } = c;
      return publicCase;
    }),
  };
}

export function validateCodeScaffold(cfg, language, code, { allowEmpty = false } = {}) {
  const codeStr = String(code ?? '');
  if (Buffer.byteLength(codeStr, 'utf8') > 128 * 1024) {
    return { valid: false, hasLocks: false, error: '代码体积超过上限（最大 128 KiB）。' };
  }
  const template = typeof cfg?.starterCode?.[language] === 'string' ? cfg.starterCode[language] : '';
  if (!template) return { valid: true, hasLocks: false };
  const parsed = parseScaffold(template);
  if (!parsed.hasLocks) return { valid: true, hasLocks: false };
  if (allowEmpty && !codeStr) return { valid: true, hasLocks: true };
  return validateAgainstScaffold(parsed, codeStr);
}

export function computeCodeSubmissionHash(language, code, cfg) {
  return createHash('sha256')
    .update(String(language || ''))
    .update('\0')
    .update(String(code || ''))
    .update('\0')
    .update(JSON.stringify({
      starterTemplate: typeof cfg?.starterCode?.[language] === 'string' ? cfg.starterCode[language] : '',
      testCases: Array.isArray(cfg?.testCases) ? cfg.testCases : [],
      timeLimitMs: cfg?.timeLimitMs || 2000,
      memoryLimitMb: cfg?.memoryLimitMb || 256,
    }))
    .digest('hex');
}

export function computeCodeScore(question, judgeResult) {
  if (!judgeResult || !judgeResult.ok || !judgeResult.compiled) return 0;
  const cases = Array.isArray(judgeResult.cases) ? judgeResult.cases : [];
  if (!cases.length) return 0;
  const points = roundScore(question.points);
  const weightSum = cases.reduce((acc, c) => acc + (Number(c.score) > 0 ? Number(c.score) : 0), 0);
  if (weightSum > 0) {
    const earned = cases.reduce((acc, c) => acc + (c.status === 'AC' ? (Number(c.score) || 0) : 0), 0);
    return roundScore(Math.min(points, (earned / weightSum) * points));
  }
  const passed = cases.filter((c) => c.status === 'AC').length;
  return roundScore((passed / cases.length) * points);
}

export function gradeObjectiveQuestion(questionRow, answerObj, existingCodeResult) {
  const config = parseJson(questionRow.config_json, {}, 'exams.question.config');
  const points = roundScore(questionRow.points);
  const ans = answerObj && typeof answerObj === 'object' ? answerObj : {};

  if (questionRow.type === 'single_choice') {
    const selected = String(ans.selected ?? '').trim().toUpperCase();
    const expected = String(config.correctAnswer ?? '').trim().toUpperCase();
    return selected && selected === expected ? points : 0;
  }
  if (questionRow.type === 'multiple_choice') {
    const selected = [...new Set((Array.isArray(ans.selected) ? ans.selected : []).map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    const expected = [...new Set((Array.isArray(config.correctAnswers) ? config.correctAnswers : []).map((v) => String(v || '').trim().toUpperCase()).filter(Boolean))].sort();
    if (!selected.length || !expected.length) return 0;
    if (selected.length === expected.length && selected.every((v, i) => v === expected[i])) {
      return points;
    }
    if (config.partialCredit && selected.every((v) => expected.includes(v))) {
      return roundScore(points * 0.5);
    }
    return 0;
  }
  if (questionRow.type === 'true_false') {
    if (ans.selected !== true && ans.selected !== false) return 0;
    return ans.selected === Boolean(config.correctAnswer) ? points : 0;
  }
  if (questionRow.type === 'fill_blank') {
    const blanks = Array.isArray(config.blanks) ? config.blanks : [];
    const values = Array.isArray(ans.blanks) ? ans.blanks : [];
    if (!blanks.length) return 0;
    const caseSensitive = Boolean(config.caseSensitive);
    let matched = 0;
    for (let i = 0; i < blanks.length; i++) {
      const rawVal = String(values[i] ?? '').trim();
      const val = caseSensitive ? rawVal : rawVal.toLowerCase();
      const accepted = (Array.isArray(blanks[i].answers) ? blanks[i].answers : []).map((a) => {
        const s = String(a ?? '').trim();
        return caseSensitive ? s : s.toLowerCase();
      }).filter(Boolean);
      if (val && accepted.includes(val)) matched++;
    }
    return roundScore((matched / blanks.length) * points);
  }
  if (questionRow.type === 'code') {
    const code = typeof ans.code === 'string' ? ans.code : '';
    const lang = normalizeLanguage(ans.language || config.allowedLanguages?.[0] || 'c');
    if (!code.trim() || !lang || !existingCodeResult) return 0;
    const template = typeof config.starterCode?.[lang] === 'string' ? config.starterCode[lang] : '';
    if (!isScaffoldCodeAnswered(template, code)) return 0;
    if (!validateCodeScaffold(config, lang, code).valid) return 0;
    const expectedHash = computeCodeSubmissionHash(lang, code, config);
    if (existingCodeResult.codeHash !== expectedHash) return 0;
    return computeCodeScore(questionRow, existingCodeResult);
  }
  return 0;
}

export function isAutoGradedQuestion(questionRow) {
  if (['single_choice', 'multiple_choice', 'true_false', 'fill_blank'].includes(questionRow.type)) {
    return true;
  }
  if (questionRow.type === 'code') {
    const cfg = parseJson(questionRow.config_json, {}, 'exams.question.config');
    return Array.isArray(cfg.testCases) && cfg.testCases.length > 0;
  }
  return false;
}
