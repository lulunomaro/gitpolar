import {
  applyRoomPayload,
  armWrittenGuard,
  collectSectionDrafts,
  disarmWrittenGuard,
  disposeActiveEditor,
  getActiveEditor,
  isQuestionAnswered,
  loadMonacoModule,
  markAssetDownloadGrace,
  scheduleSaveAnswer,
  setActiveEditor,
  startRoomTimers,
  stopRoomTimers,
  updateNavButtonsAnsweredState,
} from './room-runtime.js';
import {
  api,
  esc,
  formatBytes,
  formatDateTime,
  formatMinuteDateTime,
  getAppEl,
  getScaffoldTools,
  icon,
  nav,
  openConfirmModal,
  QUESTION_TYPE_LABELS,
  REVIEW_STATUS_META,
  state,
  toast,
  VERDICT_META,
} from './state.js';

export async function openAttempt(attemptId) {
  const app = getAppEl();
  ++state.navSeq;
  disarmWrittenGuard();
  stopRoomTimers();
  disposeActiveEditor();
  state.view = 'room';
  history.replaceState(null, '', `#/attempt/${encodeURIComponent(attemptId)}`);
  if (app) app.innerHTML = '<p class="exam-loading" role="status">正在载入考卷…</p>';
  const payload = await api(`/attempts/${encodeURIComponent(attemptId)}`);
  applyRoomPayload(payload);
  state.needsFullscreenGate = payload.attempt.status === 'written' && !document.fullscreenElement;
  nav.render();
  startRoomTimers();
  if (payload.attempt.status === 'written' && !state.needsFullscreenGate) {
    armWrittenGuard(500);
  } else {
    disarmWrittenGuard();
  }
}

export function renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction) {
  const active = lastAction === 'compile'
    ? compileOut
    : (lastAction === 'run' ? runOut : (lastAction === 'judge' ? judgeOut : (judgeOut || runOut || compileOut)));
  if (!active) return '';
  if (active === compileOut && lastAction === 'compile') {
    const ok = Boolean(active.compiled);
    const tone = ok ? 'green' : (active.status === 'CE' || active.status === 'INVALID' ? 'red' : 'amber');
    const label = ok ? (active.language === 'python' ? '语法检查通过' : '编译通过') : (VERDICT_META[active.status]?.label || '编译失败');
    return `
      <span class="exam-badge tone-${tone}">${esc(label)}</span>
      ${active.compileDurationMs ? `<span class="exam-muted">${active.compileDurationMs} ms</span>` : ''}
    `;
  }
  const v = VERDICT_META[active.status] || { label: active.status, tone: 'muted' };
  const ms = active.durationMs || active.compileDurationMs || 0;
  return `
    <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
    ${active.totalCount !== undefined ? `<span class="exam-badge">通过 ${active.passedCount}/${active.totalCount}</span>` : ''}
    ${ms ? `<span class="exam-muted">${ms} ms</span>` : ''}
  `;
}

export function renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction = '') {
  const renderCompileBlock = (res) => {
    const ok = Boolean(res.compiled);
    const tone = ok ? 'green' : (res.status === 'CE' || res.status === 'INVALID' ? 'red' : 'amber');
    const label = ok
      ? (res.language === 'python' ? '语法检查通过' : '编译通过')
      : (VERDICT_META[res.status]?.label || '编译失败');
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>${res.language === 'python' ? '语法检查结果' : '编译结果'}</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${tone}">${esc(label)}</span>
            ${res.compileDurationMs ? `<span class="exam-muted">${res.compileDurationMs} ms</span>` : ''}
          </div>
        </div>
        ${res.compileOutput
          ? `<pre class="exam-pre">${esc(res.compileOutput)}</pre>`
          : `<div class="exam-muted" style="color:var(--ex-green)">${res.language === 'python' ? '✓ 未发现语法错误，可点击「运行」测试输出。' : '✓ 编译成功，无错误或警告，可点击「运行」查看输出。'}</div>`}
      </div>
    `;
  };

  const renderRunBlock = (res) => {
    const v = VERDICT_META[res.status] || { label: res.status, tone: 'muted' };
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>运行结果</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
            ${res.durationMs ? `<span class="exam-muted">${res.durationMs} ms</span>` : ''}
          </div>
        </div>
        ${res.compileOutput ? `<div><div class="exam-muted" style="font-size:12px">编译信息</div><pre class="exam-pre">${esc(res.compileOutput)}</pre></div>` : ''}
        ${res.compiled ? `
          <div><div class="exam-muted" style="font-size:12px">标准输出 (stdout)</div><pre class="exam-pre">${esc(res.stdout || '(无输出)')}</pre></div>
          ${res.stderr ? `<div><div class="exam-muted" style="font-size:12px">标准错误 (stderr)</div><pre class="exam-pre">${esc(res.stderr)}</pre></div>` : ''}
        ` : ''}
      </div>
    `;
  };

  const renderJudgeBlock = (res) => {
    const v = VERDICT_META[res.status] || { label: res.status, tone: 'muted' };
    return `
      <div class="exam-out-block">
        <div class="exam-out-block-head">
          <strong>测试点评测</strong>
          <div style="display:flex;gap:6px;align-items:center">
            <span class="exam-badge tone-${v.tone}">${esc(v.label)}</span>
            ${res.totalCount !== undefined ? `<span class="exam-badge">通过 ${res.passedCount}/${res.totalCount}</span>` : ''}
          </div>
        </div>
        ${res.compileOutput && !res.compiled ? `<pre class="exam-pre">${esc(res.compileOutput)}</pre>` : ''}
        ${Array.isArray(res.cases) && res.cases.length ? `
          <div class="exam-cases-list">
            ${res.cases.map((c) => {
              const cv = VERDICT_META[c.status] || { label: c.status, tone: 'muted' };
              return `
                <div class="exam-case-row">
                  <div class="exam-case-head">
                    <span><strong>${esc(c.label || c.id)}</strong>${c.hidden ? '（隐藏测试点）' : ''}</span>
                    <span><span class="exam-badge tone-${cv.tone}">${esc(c.status)}</span> <span class="exam-muted">${c.durationMs || 0} ms</span></span>
                  </div>
                  ${!c.hidden && c.status !== 'AC' ? `
                    <div class="exam-muted">期望输出：<code>${esc(c.expectedOutput ?? '')}</code> · 实际输出：<code>${esc(c.stdout ?? '')}</code>${c.stderr ? ` · stderr: ${esc(c.stderr)}` : ''}</div>
                  ` : ''}
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    `;
  };

  const parts = [];
  if (lastAction === 'compile' && compileOut) {
    parts.push(renderCompileBlock(compileOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  } else if (lastAction === 'run' && runOut) {
    parts.push(renderRunBlock(runOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  } else if (lastAction === 'judge' && judgeOut) {
    parts.push(renderJudgeBlock(judgeOut));
    if (runOut) parts.push(renderRunBlock(runOut));
  } else {
    if (runOut) parts.push(renderRunBlock(runOut));
    if (compileOut && !runOut) parts.push(renderCompileBlock(compileOut));
    if (judgeOut) parts.push(renderJudgeBlock(judgeOut));
  }

  if (!parts.length) {
    return `<div class="exam-muted" style="padding:10px 0">点击上方「编译」检查语法，点击「运行」配合左下角输入查看运行输出，点击「提交评测」运行全部测试点并计分。</div>`;
  }
  return parts.join('');
}

function buildQuestionFeedbackHtml(q) {
  let feedbackHtml = '';
  if (q.config?.correctAnswer !== undefined || q.config?.correctAnswers || q.config?.referenceAnswer || q.config?.explanation) {
    const refText = q.config.correctAnswer !== undefined
      ? String(q.config.correctAnswer === true ? '正确' : q.config.correctAnswer === false ? '错误' : q.config.correctAnswer)
      : (Array.isArray(q.config.correctAnswers) ? q.config.correctAnswers.join(', ') : (q.config.referenceAnswer || ''));
    feedbackHtml += `
      <div class="exam-stage-box">
        ${refText ? `<div><strong>参考答案：</strong><div style="white-space:pre-wrap;margin-top:4px">${esc(refText)}</div></div>` : ''}
        ${q.config.explanation ? `<div class="exam-muted">解析：${esc(q.config.explanation)}</div>` : ''}
      </div>
    `;
  }
  return feedbackHtml;
}

function renderCodeSplitWorkspace(q, idx, total, frozen, savedRecord) {
  const { parseScaffold } = getScaffoldTools();
  const ans = state.drafts[q.id] || {};
  const langs = q.config?.allowedLanguages || ['c', 'python'];
  const curLang = langs.includes(ans.language) ? ans.language : langs[0];
  const curTemplate = q.config?.starterCode?.[curLang] || '';
  const scaffoldInfo = parseScaffold(curTemplate);
  const stdinVal = state.codeStdin[q.id] ?? q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
  const compileOut = state.lastCompileResult[q.id] || null;
  const runOut = state.lastRunResult[q.id] || null;
  const judgeOut = savedRecord?.codeResult || null;
  const lastAction = state.lastCodeAction[q.id] || (judgeOut ? 'judge' : (runOut ? 'run' : (compileOut ? 'compile' : '')));
  const publicCases = Array.isArray(q.config?.publicTestCases) ? q.config.publicTestCases : [];
  const hasSample = Boolean(q.config?.sampleInput || q.config?.sampleOutput || publicCases.length);
  const sampleInput = q.config?.sampleInput ?? publicCases[0]?.input ?? '';
  const sampleOutput = q.config?.sampleOutput ?? publicCases[0]?.expectedOutput ?? '';
  const extraPublicCases = publicCases.filter((tc, i) => !(i === 0 && tc.input === sampleInput && tc.expectedOutput === sampleOutput));
  const outputMetaHtml = renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction);
  const langLabel = (l) => (l === 'c' ? 'C 代码' : 'Python 代码');

  return `
    <div class="exam-code-split">
      <section class="exam-code-left" aria-label="题目描述与示例">
        <div class="exam-code-left-head">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            <span class="exam-badge tone-blue">第 ${idx + 1} / ${total} 题</span>
            <span class="exam-badge">在线编程题</span>
            <span class="exam-badge tone-purple">${q.points} 分</span>
            ${frozen ? `<span class="exam-badge tone-amber">${icon('lock')}已冻结只读</span>` : ''}
          </div>
          <h2 class="exam-q-title">${esc(q.title)}</h2>
          <div class="exam-code-meta-strip">
            <span>时限 ${q.config?.timeLimitMs || 2000} ms</span>
            <span>内存 ${q.config?.memoryLimitMb || 256} MiB</span>
            ${q.config?.totalTestCaseCount ? `<span>测试点 ${q.config.totalTestCaseCount} 个${q.config.hiddenTestCaseCount ? `（含 ${q.config.hiddenTestCaseCount} 隐藏）` : ''}</span>` : ''}
          </div>
        </div>

        <div class="exam-scaffold-callout" id="exam-scaffold-callout" ${scaffoldInfo.hasLocks ? '' : 'hidden'}>
          <strong class="exam-inline-icon-label">${icon('lock')}框架补全模式（共 ${scaffoldInfo.slotCount} 处可编辑空隙）</strong>
          <span>右侧灰色区域为出题人冻结代码框架，不可修改；请仅在高亮空隙处填写代码，行内空隙按 <code>Tab</code> 可快速跳至下一空隙。</span>
        </div>

        ${q.prompt ? `<div class="exam-q-prompt">${esc(q.prompt)}</div>` : ''}

        ${q.assets?.length ? `
          <div class="exam-assets-list">
            <strong style="font-size:12px">题目参考素材：</strong>
            ${q.assets.map((a) => `
              <a class="exam-btn exam-btn-sm" href="${esc(a.url)}" data-exam-asset="${esc(a.name)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>
            `).join('')}
          </div>
        ` : ''}

        ${hasSample ? `
          <div class="exam-sample-section">
            <div class="exam-sample-section-head">
              <strong>输入 / 输出示例</strong>
              ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" data-fill-sample-input="${esc(sampleInput)}">填入右侧输入</button>` : ''}
            </div>
            <div class="exam-sample-pair">
              <div class="exam-sample-box">
                <div class="exam-muted" style="font-size:12px;margin-bottom:4px">示例输入</div>
                <pre class="exam-pre">${esc(sampleInput || '(无输入)')}</pre>
              </div>
              <div class="exam-sample-box">
                <div class="exam-muted" style="font-size:12px;margin-bottom:4px">示例输出</div>
                <pre class="exam-pre">${esc(sampleOutput || '(无输出)')}</pre>
              </div>
            </div>
            ${extraPublicCases.map((tc, i) => `
              <div class="exam-sample-extra">
                <div class="exam-sample-section-head">
                  <span class="exam-muted" style="font-weight:600">${esc(tc.label || `公开样例 ${i + 2}`)}</span>
                  ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" data-fill-sample-input="${esc(tc.input || '')}">填入此样例</button>` : ''}
                </div>
                <div class="exam-sample-pair">
                  <div class="exam-sample-box">
                    <div class="exam-muted" style="font-size:12px;margin-bottom:4px">输入</div>
                    <pre class="exam-pre">${esc(tc.input || '(无输入)')}</pre>
                  </div>
                  <div class="exam-sample-box">
                    <div class="exam-muted" style="font-size:12px;margin-bottom:4px">输出</div>
                    <pre class="exam-pre">${esc(tc.expectedOutput || '(无输出)')}</pre>
                  </div>
                </div>
              </div>
            `).join('')}
          </div>
        ` : ''}

        ${buildQuestionFeedbackHtml(q, savedRecord)}
      </section>

      <section class="exam-code-right" aria-label="在线代码编辑器与输入输出">
        <div class="exam-ide-bar">
          <div class="exam-ide-bar-left">
            ${langs.length === 1 ? `
              <span class="exam-lang-pill-static">${esc(langLabel(curLang))}</span>
            ` : `
              <div class="exam-lang-group" role="group" aria-label="编程语言">
                ${langs.map((l) => `
                  <button type="button" class="exam-lang-btn" data-code-lang="${esc(l)}" aria-pressed="${String(curLang === l)}" ${frozen ? 'disabled' : ''}>
                    ${esc(langLabel(l))}
                  </button>
                `).join('')}
              </div>
            `}
            <span class="exam-badge tone-amber" id="exam-scaffold-badge" ${scaffoldInfo.hasLocks ? '' : 'hidden'}>🔒 冻结框架 · ${scaffoldInfo.slotCount} 空</span>
          </div>

          <div class="exam-ide-bar-right">
            ${!frozen ? (() => {
              const busyHere = state.codeRunningKey === `${state.room?.attempt?.id || ''}:${q.id}`;
              return `
                <button type="button" class="exam-btn exam-btn-sm" id="exam-code-compile" title="仅编译/语法检查 (Ctrl+Shift+B)" ${busyHere ? 'disabled' : ''}>编译</button>
                <button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-code-run" title="编译并使用左下输入运行 (Ctrl+Enter)" ${busyHere ? 'disabled' : ''}>${icon('play')}运行</button>
                ${q.config?.totalTestCaseCount ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-judge" title="运行全部公开及隐藏测试点并计分" ${busyHere ? 'disabled' : ''}>${icon('check-circle')}提交评测</button>` : ''}
                <button type="button" class="exam-btn exam-btn-sm" id="exam-code-reset" title="重置为初始框架/模板">重置</button>
                <span class="exam-ide-sep" aria-hidden="true"></span>
              `;
            })() : ''}
            <button type="button" class="exam-btn exam-btn-sm" id="exam-prev-q" ${idx <= 0 ? 'disabled' : ''}>${icon('arrow-left')}上一题</button>
            <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-next-q" ${idx >= total - 1 ? 'disabled' : ''}>下一题${icon('arrow-right')}</button>
          </div>
        </div>

        <div id="exam-monaco-host" class="exam-monaco-host exam-monaco-split"></div>

        <div class="exam-ide-io exam-ide-io-split">
          <div class="exam-io-panel exam-io-in">
            <div class="exam-io-head">
              <strong>输入 <span class="exam-muted" style="font-weight:400">(stdin)</span></strong>
              ${!frozen ? `
                <div style="display:flex;gap:4px">
                  ${hasSample ? `<button type="button" class="exam-btn exam-btn-xs" id="exam-fill-sample">填入样例</button>` : ''}
                  <button type="button" class="exam-btn exam-btn-xs" id="exam-clear-stdin">清空</button>
                </div>
              ` : ''}
            </div>
            <textarea id="exam-code-stdin" class="exam-textarea code-font exam-stdin-area" ${frozen ? 'disabled' : ''} placeholder="在此输入程序测试数据（点击上方「运行」时将喂入标准输入）…">${esc(stdinVal)}</textarea>
          </div>

          <div class="exam-io-panel exam-io-out">
            <div class="exam-io-head">
              <strong>输出</strong>
              <div id="exam-code-output-meta" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">${outputMetaHtml}</div>
            </div>
            <div id="exam-code-output-box" class="exam-output-scroll">
              ${renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction)}
            </div>
          </div>
        </div>
      </section>
    </div>
  `;
}

function renderQuestionWorkspace(q, idx, total, frozen, savedRecord, qFiles) {
  const ans = state.drafts[q.id] || {};
  const typeLabel = QUESTION_TYPE_LABELS[q.type] || q.type;

  let bodyHtml = '';

  if (q.type === 'single_choice') {
    const options = q.config?.options || [];
    bodyHtml = `
      <div class="exam-options">
        ${options.map((opt) => {
          const checked = String(ans.selected || '') === String(opt.id);
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="radio" name="q_${esc(q.id)}" value="${esc(opt.id)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span><strong>${esc(opt.id)}.</strong> ${esc(opt.text)}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'multiple_choice') {
    const options = q.config?.options || [];
    const selectedSet = new Set(Array.isArray(ans.selected) ? ans.selected : []);
    bodyHtml = `
      <div class="exam-options">
        ${options.map((opt) => {
          const checked = selectedSet.has(opt.id);
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="checkbox" data-multi-opt value="${esc(opt.id)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span><strong>${esc(opt.id)}.</strong> ${esc(opt.text)}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'true_false') {
    bodyHtml = `
      <div class="exam-options">
        ${[[true, '正确（对）'], [false, '错误（错）']].map(([val, label]) => {
          const checked = ans.selected === val;
          return `
            <label class="exam-option ${checked ? 'selected' : ''} ${frozen ? 'disabled' : ''}">
              <input type="radio" name="tf_${esc(q.id)}" value="${String(val)}" ${checked ? 'checked' : ''} ${frozen ? 'disabled' : ''}>
              <span>${label}</span>
            </label>
          `;
        }).join('')}
      </div>
    `;
  } else if (q.type === 'fill_blank') {
    const blanks = q.config?.blanks || [{ label: '空 1' }];
    const vals = Array.isArray(ans.blanks) ? ans.blanks : [];
    bodyHtml = `
      <div class="exam-blanks">
        ${blanks.map((b, i) => `
          <div class="exam-blank-row">
            <label for="blank_${i}">${esc(b.label || `空 ${i + 1}`)}</label>
            <input id="blank_${i}" class="exam-input" data-blank-idx="${i}" value="${esc(vals[i] ?? '')}" ${frozen ? 'disabled' : ''} placeholder="请输入答案…">
          </div>
        `).join('')}
      </div>
    `;
  } else if (q.type === 'short_answer') {
    bodyHtml = `
      <textarea id="exam-short-answer" class="exam-textarea" ${frozen ? 'disabled' : ''} placeholder="${esc(q.config?.placeholder || '请在此作答…')}">${esc(ans.text || '')}</textarea>
    `;
  } else if (q.type === 'code') {
    const langs = q.config?.allowedLanguages || ['c', 'python'];
    const curLang = langs.includes(ans.language) ? ans.language : langs[0];
    const stdinVal = state.codeStdin[q.id] ?? q.config?.sampleInput ?? '';
    const compileOut = state.lastCompileResult[q.id] || null;
    const runOut = state.lastRunResult[q.id] || null;
    const judgeOut = savedRecord?.codeResult || null;
    const lastAction = state.lastCodeAction[q.id] || '';
    const publicCases = q.config?.publicTestCases || [];

    bodyHtml = `
      ${(q.config?.sampleInput || q.config?.sampleOutput) ? `
        <div class="exam-split" style="gap:10px">
          <div>
            <div class="exam-muted" style="margin-bottom:4px">样例输入</div>
            <pre class="exam-pre">${esc(q.config.sampleInput || '(空)')}</pre>
          </div>
          <div>
            <div class="exam-muted" style="margin-bottom:4px">样例输出</div>
            <pre class="exam-pre">${esc(q.config.sampleOutput || '(空)')}</pre>
          </div>
        </div>
      ` : ''}

      <div class="exam-ide">
        <div class="exam-ide-bar">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <div class="exam-lang-group" role="group" aria-label="编程语言">
              ${langs.map((l) => `
                <button type="button" class="exam-lang-btn" data-code-lang="${esc(l)}" aria-pressed="${String(curLang === l)}" ${frozen ? 'disabled' : ''}>
                  ${l === 'c' ? 'C 语言 (gcc)' : 'Python 3'}
                </button>
              `).join('')}
            </div>
            <span class="exam-muted">时限 ${q.config?.timeLimitMs || 2000} ms · 内存 ${q.config?.memoryLimitMb || 256} MiB</span>
            ${q.config?.totalTestCaseCount ? `<span class="exam-badge">测试点 ${q.config.totalTestCaseCount} 个（含 ${q.config.hiddenTestCaseCount || 0} 个隐藏点）</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-reset">重置模板</button>` : ''}
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-code-run" ${state.codeRunning ? 'disabled' : ''}>${icon('play')}自测运行 (Ctrl+Enter)</button>` : ''}
            ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-primary" id="exam-code-judge" ${state.codeRunning ? 'disabled' : ''}>${icon('check-circle')}提交测试点评测</button>` : ''}
          </div>
        </div>
        <div id="exam-monaco-host" class="exam-monaco-host"></div>
        <div class="exam-ide-io">
          <div class="exam-io-panel">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong style="font-size:13px">自测输入 (stdin)</strong>
              ${publicCases.length && !frozen ? `<button type="button" class="exam-btn exam-btn-sm" id="exam-fill-sample">填入样例</button>` : ''}
            </div>
            <textarea id="exam-code-stdin" class="exam-textarea code-font" style="min-height:110px" ${frozen ? 'disabled' : ''} placeholder="输入自定义测试数据…">${esc(stdinVal)}</textarea>
          </div>
          <div class="exam-io-panel" id="exam-code-output-box">
            ${renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction)}
          </div>
        </div>
      </div>
    `;
  } else if (q.type === 'file_upload') {
    const allowedExt = q.config?.allowedExtensions || [];
    const maxFiles = q.config?.maxFiles || 10;
    const maxFileMb = q.config?.maxFileMb || 100;
    bodyHtml = `
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">
        <span class="exam-muted">允许提交格式：</span>
        ${allowedExt.map((ext) => `<span class="exam-badge">${esc(ext)}</span>`).join('')}
        <span class="exam-muted">（单文件 ≤ ${maxFileMb} MiB，本题最多 ${maxFiles} 个文件）</span>
      </div>

      ${!frozen ? `
        <div class="exam-dropzone" id="exam-dropzone">
          <div><strong>将 SolidWorks / C / Python / 嘉立创 EDA / ZIP 等实机文件拖到此处</strong></div>
          <div class="exam-muted">或点击下方按钮选择多个文件上传（实机阶段允许自由切屏）</div>
          <input type="file" id="exam-file-input" multiple accept="${esc(allowedExt.join(','))}" hidden>
          <button type="button" class="exam-btn exam-btn-blue" id="exam-file-pick">${icon('upload')}选择实机文件上传</button>
          ${state.uploadProgress ? `
            <div style="width:100%;max-width:420px">
              <div class="exam-muted" style="margin-bottom:4px">正在上传 ${esc(state.uploadProgress.name)} (${state.uploadProgress.pct}%)…</div>
              <div class="exam-progress-bar"><div class="exam-progress-fill" style="width:${state.uploadProgress.pct}%"></div></div>
            </div>
          ` : ''}
        </div>
      ` : ''}

      <div class="exam-file-list">
        ${qFiles.length ? qFiles.map((f) => `
          <div class="exam-file-row">
            <div class="exam-file-info">
              <div class="exam-file-name">${icon('file')} ${esc(f.originalName)}</div>
              <div class="exam-muted" style="font-size:12px">${formatBytes(f.sizeBytes)} · SHA-256: ${esc((f.sha256 || '').slice(0, 12))} · 上传于 ${formatDateTime(f.createdAt)}</div>
            </div>
            <div style="display:flex;gap:6px">
              <a class="exam-btn exam-btn-sm" href="${esc(f.url)}" download>${icon('download')}下载</a>
              ${!frozen ? `<button type="button" class="exam-btn exam-btn-sm exam-btn-danger" data-del-file="${esc(f.id)}">删除</button>` : ''}
            </div>
          </div>
        `).join('') : `<p class="exam-muted">暂未上传本题实机文件。</p>`}
      </div>

      <div class="exam-field">
        <label for="exam-file-note">实机补充说明（选填：例如主要思路、SolidWorks 版本、编译说明、测试现象）</label>
        <textarea id="exam-file-note" class="exam-textarea" style="min-height:90px" ${frozen ? 'disabled' : ''} placeholder="填写补充说明…">${esc(ans.note || '')}</textarea>
      </div>
    `;
  }

  // Show reference answer after graded if allowed (scores & grader notes are never shown to candidates)
  let feedbackHtml = '';
  if (q.config?.correctAnswer !== undefined || q.config?.correctAnswers || q.config?.referenceAnswer || q.config?.explanation) {
    const refText = q.config.correctAnswer !== undefined
      ? String(q.config.correctAnswer === true ? '正确' : q.config.correctAnswer === false ? '错误' : q.config.correctAnswer)
      : (Array.isArray(q.config.correctAnswers) ? q.config.correctAnswers.join(', ') : (q.config.referenceAnswer || ''));
    feedbackHtml += `
      <div class="exam-stage-box">
        ${refText ? `<div><strong>参考答案：</strong><span style="white-space:pre-wrap">${esc(refText)}</span></div>` : ''}
        ${q.config.explanation ? `<div class="exam-muted">解析：${esc(q.config.explanation)}</div>` : ''}
      </div>
    `;
  }

  return `
    <div class="exam-q-head">
      <div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px">
          <span class="exam-badge tone-blue">第 ${idx + 1} / ${total} 题</span>
          <span class="exam-badge">${esc(typeLabel)}</span>
          <span class="exam-badge tone-purple">${q.points} 分</span>
          ${frozen ? '<span class="exam-badge tone-amber">🔒 已冻结只读</span>' : ''}
        </div>
        <h2 class="exam-q-title">${esc(q.title)}</h2>
      </div>
      <div class="exam-q-head-actions">
        <button type="button" class="exam-btn exam-btn-sm" id="exam-prev-q" ${idx <= 0 ? 'disabled' : ''}>${icon('arrow-left')}上一题</button>
        <button type="button" class="exam-btn exam-btn-sm exam-btn-blue" id="exam-next-q" ${idx >= total - 1 ? 'disabled' : ''}>下一题${icon('arrow-right')}</button>
      </div>
    </div>

    ${q.prompt ? `<div class="exam-q-prompt">${esc(q.prompt)}</div>` : ''}

    ${q.assets?.length ? `
      <div class="exam-assets-list">
        <strong style="font-size:12px">题目参考素材：</strong>
        ${q.assets.map((a) => `
          <a class="exam-btn exam-btn-sm" href="${esc(a.url)}" data-exam-asset="${esc(a.name)}" download>${icon('download')}${esc(a.name)} (${formatBytes(a.sizeBytes)})</a>
        `).join('')}
      </div>
    ` : ''}

    ${bodyHtml}
    ${feedbackHtml}
  `;
}

export function renderRoom() {
  const app = getAppEl();
  disposeActiveEditor();
  const room = state.room;
  if (!room) return nav.openLobby();
  if (!app) return;
  const { exam, attempt, writtenQuestions, practicalQuestions, answers, files } = room;
  const status = attempt.status;
  const isWritten = status === 'written';
  const isPractical = status === 'practical';
  const isEnded = status === 'submitted' || status === 'terminated_violation';

  const activeList = state.roomTab === 'practical' ? practicalQuestions : writtenQuestions;
  const currentQ = activeList.find((q) => q.id === state.currentQId) || activeList[0] || null;
  if (currentQ) state.currentQId = currentQ.id;

  const isCurrentFrozen = Boolean(
    isEnded
    || (currentQ?.section === 'written' && (attempt.writtenFrozen || !isWritten))
    || (currentQ?.section === 'practical' && !isPractical),
  );

  const barClass = isWritten ? 'phase-written' : isPractical ? 'phase-practical' : status === 'terminated_violation' ? 'phase-violated' : 'phase-submitted';

  const writtenStepCls = isWritten ? 'active-written' : 'done';
  const practicalStepCls = isPractical ? 'active-practical' : (status === 'submitted' ? 'done' : '');
  const endStepCls = isEnded ? (status === 'terminated_violation' ? 'active-written' : 'done') : '';

  let bannerHtml = '';
  if (isWritten) {
    bannerHtml = `
      <div class="exam-phase-banner tone-amber">
        <span><strong class="exam-inline-icon-label">${icon('lock')}笔试防切屏监控已开启</strong>：严禁切标签页、切换窗口或退出全屏，否则将立即结束考试并强制交卷。</span>
        <span>违纪上限：${attempt.violationCount} / ${exam.maxViolations}</span>
      </div>
    `;
  } else if (isPractical) {
    bannerHtml = `
      <div class="exam-phase-banner tone-green">
        <span><strong>✅ 当前已进入实机阶段（考试尚未交卷）</strong>：笔试题目已永久冻结；现在<strong>允许切屏</strong>使用 SolidWorks / Keil / 嘉立创 EDA / 本地编译器，完成后请上传成品文件或提交代码，最后点击「确认最终交卷」。</span>
        <span>笔试冻结于 ${formatDateTime(attempt.writtenSubmittedAt)}</span>
      </div>
    `;
  } else if (status === 'terminated_violation') {
    const revMeta = REVIEW_STATUS_META[attempt.reviewStatus || 'pending_approval'] || REVIEW_STATUS_META.pending_approval;
    bannerHtml = `
      <div class="exam-phase-banner tone-red">
        <span><strong>⛔ 考试已因切屏违纪强制结束并自动交卷</strong>（触发原因：${esc(attempt.terminatedReason || '离开笔试考场')} · 时间：${formatDateTime(attempt.submittedAt)}）</span>
        <span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span>答卷已封存，成绩与排名仅管理员与组长可见</span>
        </span>
      </div>
    `;
  } else {
    const revMeta = REVIEW_STATUS_META[attempt.reviewStatus || 'pending_approval'] || REVIEW_STATUS_META.pending_approval;
    bannerHtml = `
      <div class="exam-phase-banner tone-blue">
        <span><strong>🎉 本场考试已完成交卷</strong>（交卷时间：${formatDateTime(attempt.submittedAt)}）</span>
        <span style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <span class="exam-badge tone-${revMeta.tone}">${esc(revMeta.label)}</span>
          <span>答卷已封存，成绩与排名仅管理员与组长可见</span>
        </span>
      </div>
    `;
  }

  let primaryActionBtn = '';
  if (isWritten) {
    primaryActionBtn = exam.hasPractical
      ? `<button type="button" class="exam-btn exam-btn-primary" id="exam-finish-written">完成笔试，进入实机 →</button>`
      : `<button type="button" class="exam-btn exam-btn-primary" id="exam-final-submit">提交笔试并交卷</button>`;
  } else if (isPractical) {
    primaryActionBtn = `<button type="button" class="exam-btn exam-btn-primary" id="exam-final-submit">确认最终交卷</button>`;
  } else {
    primaryActionBtn = `<button type="button" class="exam-btn" data-back-lobby>${icon('arrow-left')}返回考试大厅</button>`;
  }

  const qIndex = currentQ ? activeList.findIndex((q) => q.id === currentQ.id) : -1;
  const isCodeSplit = currentQ?.type === 'code';
  app.classList.toggle('exam-main-wide', isCodeSplit);

  const navSectionTabsHtml = (isPractical || isEnded) && exam.hasPractical
    ? `
      <div class="exam-section-tabs" role="tablist">
        <button type="button" role="tab" data-room-tab="practical" data-kind="practical" aria-selected="${String(state.roomTab === 'practical')}">实机题 (${practicalQuestions.length})</button>
        <button type="button" role="tab" data-room-tab="written" data-kind="written" aria-selected="${String(state.roomTab === 'written')}">已冻结笔试 (${writtenQuestions.length})</button>
      </div>
    `
    : `<div style="font-weight:600;font-size:13px">${state.roomTab === 'practical' ? '实机题目' : '笔试题目'} (${activeList.length} 题)</div>`;

  const qNumButtonsHtml = activeList.map((q, idx) => `
    <button type="button" class="exam-q-num ${isQuestionAnswered(q) ? 'answered' : ''} ${q.id === currentQ?.id ? 'current' : ''}" data-q-jump="${esc(q.id)}" title="${esc(q.title)}">
      ${idx + 1}
    </button>
  `).join('');

  const roomBodyHtml = isCodeSplit
    ? `
      <div class="exam-code-nav-strip">
        <div class="exam-code-nav-left">
          ${navSectionTabsHtml}
          <div class="exam-q-strip">${qNumButtonsHtml}</div>
        </div>
        <div class="exam-muted" style="font-size:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span>${state.roomTab === 'practical' ? '实机阶段' : '笔试阶段'}${isCurrentFrozen ? ' · 🔒 只读已冻结' : ''}</span>
          ${isPractical ? `<span>已上传文件 <strong>${files.length}</strong> 个</span>` : ''}
        </div>
      </div>
      <div id="exam-question-stage">
        ${renderCodeSplitWorkspace(currentQ, qIndex, activeList.length, isCurrentFrozen, answers[currentQ.id])}
      </div>
    `
    : `
      <div class="exam-room-layout">
        <aside class="exam-nav-panel">
          ${navSectionTabsHtml}
          <div class="exam-q-grid">${qNumButtonsHtml}</div>
          <div class="exam-muted" style="font-size:12px;display:flex;flex-direction:column;gap:4px">
            <div>当前板块：${state.roomTab === 'practical' ? '实机阶段' : '笔试阶段'}${isCurrentFrozen ? ' · 🔒 只读已冻结' : ''}</div>
            ${isPractical ? `<div>已上传实机文件：<strong>${files.length}</strong> 个</div>` : ''}
            ${isWritten && exam.hasPractical ? `<div>实机题目（${room.practicalQuestionCount} 题）将在冻结笔试后解锁</div>` : ''}
          </div>
        </aside>

        <section class="exam-question-card" id="exam-question-stage">
          ${currentQ ? renderQuestionWorkspace(currentQ, qIndex, activeList.length, isCurrentFrozen, answers[currentQ.id], files.filter((f) => f.questionId === currentQ.id)) : '<p class="exam-muted">当前阶段暂无题目。</p>'}
        </section>
      </div>
    `;

  app.innerHTML = `
    <div class="exam-room-bar ${barClass}">
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <strong>${esc(exam.title)}</strong>
        <div class="exam-stepper">
          <span class="exam-step ${writtenStepCls}">1. 笔试${attempt.writtenFrozen ? '（已冻结）' : '（禁切屏）'}</span>
          ${exam.hasPractical ? `<span class="exam-step ${practicalStepCls}">2. 实机（可切屏）</span>` : ''}
          <span class="exam-step ${endStepCls}">${exam.hasPractical ? '3' : '2'}. ${status === 'terminated_violation' ? '违纪终卷' : '已交卷'}</span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
        <span class="exam-muted" id="exam-save-status">${esc(state.saveStatus)}</span>
        ${!isEnded && exam.hasEntryWindow && exam.entryEndAt ? `<span class="exam-badge tone-red" title="到达准入结束时刻将立即强制自动交卷">硬截止 ${esc(formatMinuteDateTime(exam.entryEndAt))}</span>` : ''}
        ${!isEnded ? `<span class="exam-timer" id="exam-countdown" title="本阶段剩余时间">--:--</span>` : ''}
        ${primaryActionBtn}
      </div>
    </div>

    ${bannerHtml}

    ${roomBodyHtml}

    ${state.needsFullscreenGate && isWritten ? `
      <div class="exam-gate-overlay">
        <div class="exam-gate-card">
          <h2>进入全屏继续笔试</h2>
          <p class="exam-muted">当前处于笔试防切屏阶段，点击下方按钮进入全屏模式后恢复答题。</p>
          <button type="button" class="exam-btn exam-btn-primary" id="exam-enter-fs-gate">进入全屏并开启监控</button>
        </div>
      </div>
    ` : ''}
  `;

  bindRoomEvents(currentQ, activeList, qIndex, isCurrentFrozen);
}

function bindRoomEvents(currentQ, activeList, qIndex, frozen) {
  const app = getAppEl();
  if (!app) return;

  app.querySelectorAll('[data-back-lobby]').forEach((btn) => {
    btn.onclick = () => nav.openLobby();
  });
  app.querySelectorAll('[data-exam-asset]').forEach((link) => {
    link.addEventListener('click', () => {
      // Briefly absorb browser download bar/prompt focus blip on legitimate exam asset download.
      markAssetDownloadGrace(2500);
    });
  });
  app.querySelector('#exam-enter-fs-gate')?.addEventListener('click', async () => {
    try {
      await document.documentElement.requestFullscreen?.();
    } catch {
      toast('浏览器阻止了全屏请求，请允许全屏后重试。');
      return;
    }
    state.needsFullscreenGate = false;
    nav.render();
    armWrittenGuard(450);
  });

  app.querySelectorAll('[data-room-tab]').forEach((btn) => {
    btn.onclick = () => {
      state.roomTab = btn.dataset.roomTab;
      const list = state.roomTab === 'practical' ? state.room.practicalQuestions : state.room.writtenQuestions;
      state.currentQId = list[0]?.id || '';
      nav.render();
    };
  });
  app.querySelectorAll('[data-q-jump]').forEach((btn) => {
    btn.onclick = () => {
      state.currentQId = btn.dataset.qJump;
      nav.render();
    };
  });
  app.querySelector('#exam-prev-q')?.addEventListener('click', () => {
    if (qIndex > 0) {
      state.currentQId = activeList[qIndex - 1].id;
      nav.render();
    }
  });
  app.querySelector('#exam-next-q')?.addEventListener('click', () => {
    if (qIndex >= 0 && qIndex < activeList.length - 1) {
      state.currentQId = activeList[qIndex + 1].id;
      nav.render();
    }
  });

  // Finish Written -> Enter Practical (in-DOM modal ONLY — never native confirm!)
  app.querySelector('#exam-finish-written')?.addEventListener('click', () => {
    const writtenQs = state.room.writtenQuestions || [];
    const unanswered = writtenQs
      .map((q, i) => (isQuestionAnswered(q) ? null : i + 1))
      .filter(Boolean);
    openConfirmModal({
      title: '确认完成笔试并进入实机阶段？',
      confirmText: '确认冻结笔试，进入实机',
      messageHtml: `
        <p style="margin-bottom:10px">你已完成笔试 <strong>${writtenQs.length - unanswered.length} / ${writtenQs.length}</strong> 题${unanswered.length ? `（未作答题号：<strong>第 ${unanswered.join('、')} 题</strong>）` : ''}。</p>
        <div class="exam-rules-box">
          <ul>
            <li>确认后，<strong>笔试所有题目答案与代码将立即永久冻结</strong>，不可再修改。</li>
            <li>考试<strong>尚未交卷</strong>：系统将自动退出全屏并<strong>解除切屏限制</strong>，进入第二阶段「实机部分」。</li>
            <li>实机阶段限时 <strong>${state.room.exam.practicalDurationMin} 分钟</strong>，允许切换 SolidWorks / Keil / 嘉立创 EDA / 本地编译器，完成后上传文件并最终交卷。</li>
          </ul>
        </div>
      `,
      async onConfirm() {
        const payload = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/finish-written`, {
          method: 'POST',
          data: { drafts: collectSectionDrafts('written') },
        });
        // Disarm guard ONLY after server confirms written phase is frozen and transitioned.
        disarmWrittenGuard();
        document.exitFullscreen?.().catch(() => {});
        applyRoomPayload(payload);
        nav.render();
        startRoomTimers();
        toast('笔试已冻结！已进入实机阶段，当前允许切屏使用本地软件。', 4500);
      },
    });
  });

  // Final Submit (in-DOM modal ONLY!)
  app.querySelector('#exam-final-submit')?.addEventListener('click', () => {
    const isPractical = state.room.attempt.status === 'practical';
    const sectionQs = isPractical ? state.room.practicalQuestions : state.room.writtenQuestions;
    const unanswered = sectionQs
      .map((q, i) => (isQuestionAnswered(q) ? null : i + 1))
      .filter(Boolean);
    const fileCount = (state.room.files || []).length;
    openConfirmModal({
      title: '确认最终交卷？',
      confirmText: '确认交卷',
      confirmClass: 'exam-btn-primary',
      messageHtml: `
        <p style="margin-bottom:8px">当前${isPractical ? '实机' : '笔试'}已完成 <strong>${sectionQs.length - unanswered.length} / ${sectionQs.length}</strong> 题${isPractical ? `，已上传实机文件 <strong>${fileCount}</strong> 个` : ''}。</p>
        ${unanswered.length ? `<p class="exam-muted" style="color:var(--ex-amber);margin-bottom:8px">提醒：第 ${unanswered.join('、')} 题尚未填写或上传内容。</p>` : ''}
        <p class="exam-muted">最终交卷后整场考试将锁定只读，答卷自动提交给组长审批与阅卷（成绩与排名仅管理员与组长可见）。</p>
      `,
      async onConfirm() {
        const section = isPractical ? 'practical' : 'written';
        const payload = await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/submit`, {
          method: 'POST',
          data: { drafts: collectSectionDrafts(section) },
        });
        disarmWrittenGuard();
        document.exitFullscreen?.().catch(() => {});
        stopRoomTimers();
        applyRoomPayload(payload);
        nav.render();
        toast('交卷成功！');
      },
    });
  });

  if (!currentQ) return;

  // Bind question-type specific controls
  if (!frozen) {
    if (currentQ.type === 'single_choice') {
      app.querySelectorAll(`input[name="q_${CSS.escape(currentQ.id)}"]`).forEach((input) => {
        input.onchange = () => {
          app.querySelectorAll('.exam-option').forEach((el) => el.classList.remove('selected'));
          input.closest('.exam-option')?.classList.add('selected');
          scheduleSaveAnswer(currentQ.id, { selected: input.value });
        };
      });
    } else if (currentQ.type === 'multiple_choice') {
      app.querySelectorAll('[data-multi-opt]').forEach((input) => {
        input.onchange = () => {
          input.closest('.exam-option')?.classList.toggle('selected', input.checked);
          const selected = [...app.querySelectorAll('[data-multi-opt]:checked')].map((el) => el.value);
          scheduleSaveAnswer(currentQ.id, { selected });
        };
      });
    } else if (currentQ.type === 'true_false') {
      app.querySelectorAll(`input[name="tf_${CSS.escape(currentQ.id)}"]`).forEach((input) => {
        input.onchange = () => {
          app.querySelectorAll('.exam-option').forEach((el) => el.classList.remove('selected'));
          input.closest('.exam-option')?.classList.add('selected');
          scheduleSaveAnswer(currentQ.id, { selected: input.value === 'true' });
        };
      });
    } else if (currentQ.type === 'fill_blank') {
      const inputs = [...app.querySelectorAll('[data-blank-idx]')];
      for (const input of inputs) {
        input.oninput = () => {
          const blanks = inputs.map((el) => el.value);
          scheduleSaveAnswer(currentQ.id, { blanks });
        };
      }
    } else if (currentQ.type === 'short_answer') {
      const ta = app.querySelector('#exam-short-answer');
      if (ta) {
        ta.oninput = () => scheduleSaveAnswer(currentQ.id, { text: ta.value });
      }
    } else if (currentQ.type === 'file_upload') {
      const noteEl = app.querySelector('#exam-file-note');
      if (noteEl) {
        noteEl.oninput = () => scheduleSaveAnswer(currentQ.id, { note: noteEl.value });
      }
      const fileInput = app.querySelector('#exam-file-input');
      const dropzone = app.querySelector('#exam-dropzone');
      app.querySelector('#exam-file-pick')?.addEventListener('click', () => fileInput?.click());
      if (fileInput) {
        fileInput.onchange = async () => {
          const selected = [...(fileInput.files || [])];
          fileInput.value = '';
          if (selected.length) await uploadPracticalFiles(currentQ.id, selected);
        };
      }
      if (dropzone) {
        dropzone.ondragover = (e) => {
          e.preventDefault();
          dropzone.classList.add('dragover');
        };
        dropzone.ondragleave = () => dropzone.classList.remove('dragover');
        dropzone.ondrop = async (e) => {
          e.preventDefault();
          dropzone.classList.remove('dragover');
          const dropped = [...(e.dataTransfer?.files || [])];
          if (dropped.length) await uploadPracticalFiles(currentQ.id, dropped);
        };
      }
      app.querySelectorAll('[data-del-file]').forEach((btn) => {
        btn.onclick = () => {
          const fileId = btn.dataset.delFile;
          openConfirmModal({
            title: '删除已上传文件？',
            messageHtml: '<p>删除后可重新上传新文件。</p>',
            confirmText: '确认删除',
            confirmClass: 'exam-btn-danger',
            async onConfirm() {
              await api(`/attempts/${encodeURIComponent(state.room.attempt.id)}/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
              state.room.files = state.room.files.filter((f) => f.id !== fileId);
              nav.render();
              toast('文件已删除');
            },
          });
        };
      });
    }
  }

  // Mount Monaco Editor for code question (even in frozen/readOnly mode!)
  if (currentQ.type === 'code') {
    mountCodeEditorForQuestion(currentQ, frozen);
  }
}

async function mountCodeEditorForQuestion(q, frozen) {
  const { extractDisplayAndRanges, parseScaffold } = getScaffoldTools();
  const host = document.querySelector('#exam-monaco-host');
  if (!host) return;
  const attemptId = state.room?.attempt?.id || '';
  const runKey = `${attemptId}:${q.id}`;
  const ans = state.drafts[q.id];
  const langs = q.config?.allowedLanguages || ['c', 'python'];
  let curLang = ans?.language && langs.includes(ans.language) ? ans.language : langs[0];
  let curTemplate = q.config?.starterCode?.[curLang] || '';
  const savedCode = typeof ans?.code === 'string' ? ans.code : undefined;
  const initialExtracted = extractDisplayAndRanges(curTemplate, savedCode, { allowLegacyFallback: frozen });
  const initialCode = initialExtracted.text;

  const isStillActiveHere = () => (
    state.view === 'room'
    && state.room?.attempt?.id === attemptId
    && state.currentQId === q.id
    && document.body.contains(host)
  );

  const setActionButtonsDisabled = (flag) => {
    if (!isStillActiveHere()) return;
    for (const sel of ['#exam-code-compile', '#exam-code-run', '#exam-code-judge']) {
      const btn = document.querySelector(sel);
      if (btn) btn.disabled = flag;
    }
  };

  const refreshOutputPanel = () => {
    if (!isStillActiveHere()) return;
    const compileOut = state.lastCompileResult[q.id] || null;
    const runOut = state.lastRunResult[q.id] || null;
    const judgeOut = state.room.answers[q.id]?.codeResult || null;
    const lastAction = state.lastCodeAction[q.id] || '';
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = renderCodeOutputHeaderMeta(compileOut, runOut, judgeOut, lastAction);
    if (outBox) outBox.innerHTML = renderCodeOutputPanel(compileOut, runOut, judgeOut, lastAction);
  };

  const clearStaleJudgeLocally = () => {
    if (state.room?.answers?.[q.id]?.codeResult) {
      state.room.answers[q.id] = { ...state.room.answers[q.id], codeResult: null, autoScore: null };
    }
  };

  const syncScaffoldBadges = (templateStr) => {
    const info = parseScaffold(templateStr);
    const badge = document.querySelector('#exam-scaffold-badge');
    if (badge) {
      badge.hidden = !info.hasLocks;
      badge.textContent = `🔒 冻结框架 · ${info.slotCount} 空`;
    }
    const callout = document.querySelector('#exam-scaffold-callout');
    if (callout) {
      callout.hidden = !info.hasLocks;
      const strong = callout.querySelector('strong');
      if (strong) strong.textContent = `🔒 框架补全模式（共 ${info.slotCount} 处可编辑空隙）`;
    }
  };

  const runCompileOnly = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const editor = getActiveEditor();
    const code = editor ? editor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">正在编译…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并检查语法…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/compile`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      state.lastCompileResult[q.id] = res.result;
      state.lastCodeAction[q.id] = 'compile';
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '编译失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  const runSelfTest = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const editor = getActiveEditor();
    const code = editor ? editor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    const stdin = document.querySelector('#exam-code-stdin')?.value ?? '';
    state.codeStdin[q.id] = stdin;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">运行中…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并运行代码…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/run`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code, stdin },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      state.lastRunResult[q.id] = res.result;
      state.lastCodeAction[q.id] = 'run';
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '运行失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  const runJudge = async () => {
    if (frozen || state.codeRunningKey === runKey) return;
    const editor = getActiveEditor();
    const code = editor ? editor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
    const reqLang = curLang;
    state.drafts[q.id] = { language: reqLang, code };
    state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [reqLang]: code };
    state.codeRunningKey = runKey;
    setActionButtonsDisabled(true);
    const outBox = document.querySelector('#exam-code-output-box');
    const outMeta = document.querySelector('#exam-code-output-meta');
    if (outMeta) outMeta.innerHTML = '<span class="exam-badge">评测中…</span>';
    if (outBox) outBox.innerHTML = '<p class="exam-muted">正在编译并运行全部测试点…</p>';
    try {
      const res = await api(`/attempts/${encodeURIComponent(attemptId)}/code/judge`, {
        method: 'POST',
        data: { questionId: q.id, language: reqLang, code },
      });
      if (state.room?.attempt?.id !== attemptId) return;
      // Only attach judge result if candidate hasn't switched code/language since submitting
      const curDraft = state.drafts[q.id];
      if (!curDraft || (curDraft.language === reqLang && curDraft.code === code)) {
        state.room.answers[q.id] = {
          ...(state.room.answers[q.id] || { questionId: q.id, section: q.section }),
          answer: { language: reqLang, code },
          codeResult: res.result,
          autoScore: res.autoScore,
        };
        state.lastCodeAction[q.id] = 'judge';
        refreshOutputPanel();
        updateNavButtonsAnsweredState();
      }
      toast(`评测完成：${res.result.status}${res.result.totalCount ? `（通过 ${res.result.passedCount}/${res.result.totalCount}）` : ''}`);
    } catch (err) {
      if (state.room?.attempt?.id === attemptId) {
        toast(err.message || '评测失败');
        if (isStillActiveHere()) {
          if (outMeta) outMeta.innerHTML = '<span class="exam-badge tone-red">失败</span>';
          if (outBox) outBox.innerHTML = `<p class="exam-muted" style="color:var(--ex-red)">${esc(err.message)}</p>`;
        }
      }
    } finally {
      if (state.codeRunningKey === runKey) state.codeRunningKey = '';
      setActionButtonsDisabled(false);
    }
  };

  try {
    const mod = await loadMonacoModule();
    if (!isStillActiveHere()) return;
    disposeActiveEditor();
    const editor = mod.createExamCodeEditor(host, {
      language: curLang,
      value: savedCode,
      scaffoldTemplate: curTemplate,
      readOnly: frozen,
      onChange(nextCode) {
        if (frozen) return;
        clearStaleJudgeLocally();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: nextCode };
        scheduleSaveAnswer(q.id, { language: curLang, code: nextCode });
      },
      onCompile() {
        void runCompileOnly();
      },
      onRun() {
        void runSelfTest();
      },
      onLockedEditAttempt(msg) {
        toast(msg || '灰色区域为出题人冻结代码框架，请仅在高亮空隙内编写代码。', 2600);
      },
    });
    setActiveEditor(editor);
    if (!frozen && !state.needsFullscreenGate && initialExtracted.hasLocks) {
      editor.focusFirstSlot();
    }
  } catch (err) {
    if (!isStillActiveHere()) return;
    host.innerHTML = `<textarea id="exam-code-fallback" class="exam-textarea code-font" style="height:100%" ${frozen ? 'disabled' : ''}>${esc(initialCode)}</textarea>`;
    const fb = host.querySelector('#exam-code-fallback');
    if (fb && !frozen) {
      fb.oninput = () => {
        clearStaleJudgeLocally();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: fb.value };
        scheduleSaveAnswer(q.id, { language: curLang, code: fb.value });
      };
    }
    setActiveEditor({
      getValue: () => fb?.value ?? '',
      setValue: (next) => { if (fb) fb.value = String(next ?? ''); },
      setScaffold: (tmpl, val) => {
        const ex = extractDisplayAndRanges(tmpl, val, { allowLegacyFallback: frozen });
        if (fb) fb.value = ex.text;
      },
      focusFirstSlot: () => fb?.focus(),
      dispose: () => {},
    });
    toast('Monaco 加载异常，已降级为纯文本代码框：' + err.message);
  }

  document.querySelector('#exam-code-stdin')?.addEventListener('input', (e) => {
    state.codeStdin[q.id] = e.target.value;
  });
  const setStdinText = (val) => {
    state.codeStdin[q.id] = val;
    const el = document.querySelector('#exam-code-stdin');
    if (el) el.value = val;
  };
  document.querySelector('#exam-fill-sample')?.addEventListener('click', () => {
    const sample = q.config?.sampleInput ?? q.config?.publicTestCases?.[0]?.input ?? '';
    setStdinText(sample);
  });
  document.querySelector('#exam-clear-stdin')?.addEventListener('click', () => {
    setStdinText('');
  });
  document.querySelectorAll('[data-fill-sample-input]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setStdinText(btn.dataset.fillSampleInput || '');
      toast('已将示例输入填入右侧输入框', 1800);
    });
  });
  document.querySelector('#exam-code-compile')?.addEventListener('click', runCompileOnly);
  document.querySelector('#exam-code-run')?.addEventListener('click', runSelfTest);
  document.querySelector('#exam-code-judge')?.addEventListener('click', runJudge);
  document.querySelector('#exam-code-reset')?.addEventListener('click', () => {
    const info = parseScaffold(curTemplate);
    openConfirmModal({
      title: info.hasLocks ? '重置可编辑空隙？' : '重置当前代码？',
      messageHtml: info.hasLocks
        ? '<p>将清空你在框架空隙中填写的内容，恢复本题初始锁定框架。</p>'
        : '<p>将恢复本题默认初始代码，当前编辑内容会被覆盖。</p>',
      confirmText: '确认重置',
      confirmClass: 'exam-btn-danger',
      async onConfirm() {
        const cleanInitial = info.initialCode;
        clearStaleJudgeLocally();
        delete state.lastCompileResult[q.id];
        delete state.lastRunResult[q.id];
        delete state.lastCodeAction[q.id];
        const editor = getActiveEditor();
        editor?.setScaffold(curTemplate, cleanInitial, curLang);
        editor?.focusFirstSlot();
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: cleanInitial };
        scheduleSaveAnswer(q.id, { language: curLang, code: cleanInitial });
        refreshOutputPanel();
        updateNavButtonsAnsweredState();
      },
    });
  });

  document.querySelectorAll('[data-code-lang]').forEach((btn) => {
    btn.onclick = () => {
      if (frozen) return;
      const nextLang = btn.dataset.codeLang;
      if (nextLang === curLang) return;
      const editor = getActiveEditor();
      const curText = editor ? editor.getValue() : (state.drafts[q.id]?.code ?? initialCode);
      const prevTemplate = q.config?.starterCode?.[curLang] || '';
      if (state.drafts[q.id] !== undefined || curText !== parseScaffold(prevTemplate).initialCode) {
        state.codeBuffers[q.id] = { ...(state.codeBuffers[q.id] || {}), [curLang]: curText };
      }
      curLang = nextLang;
      curTemplate = q.config?.starterCode?.[nextLang] || '';
      const rawNext = state.codeBuffers[q.id]?.[nextLang];
      const nextExtracted = extractDisplayAndRanges(curTemplate, typeof rawNext === 'string' ? rawNext : undefined, { allowLegacyFallback: false });
      document.querySelectorAll('[data-code-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.codeLang === nextLang)));
      syncScaffoldBadges(curTemplate);
      delete state.lastCompileResult[q.id];
      delete state.lastRunResult[q.id];
      delete state.lastCodeAction[q.id];
      editor?.setScaffold(curTemplate, typeof rawNext === 'string' ? rawNext : undefined, nextLang);
      if (typeof rawNext === 'string') {
        clearStaleJudgeLocally();
        scheduleSaveAnswer(q.id, { language: nextLang, code: nextExtracted.text });
      }
      refreshOutputPanel();
      updateNavButtonsAnsweredState();
    };
  });
}

function uploadSingleFileWithProgress(attemptId, questionId, file, onProgress) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append('questionId', questionId);
    form.append('file', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/exams/attempts/${encodeURIComponent(attemptId)}/files`);
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new Error(data.error || `上传失败（${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error('网络异常，上传中断。'));
    xhr.send(form);
  });
}

async function uploadPracticalFiles(questionId, fileList) {
  const attemptId = state.room.attempt.id;
  for (const file of fileList) {
    state.uploadProgress = { name: file.name, pct: 0 };
    nav.render();
    try {
      const res = await uploadSingleFileWithProgress(attemptId, questionId, file, (pct) => {
        state.uploadProgress = { name: file.name, pct };
        const fill = document.querySelector('.exam-progress-fill');
        if (fill) fill.style.width = `${pct}%`;
      });
      state.room.files.push(res.file);
      toast(`已上传：${file.name}`);
    } catch (err) {
      toast(`${file.name} 上传失败：${err.message}`, 5000);
    }
  }
  state.uploadProgress = null;
  nav.render();
}
