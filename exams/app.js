import {
  extractDisplayAndRanges,
  isScaffoldCodeAnswered,
  parseScaffold,
} from './scaffold.js';
import {
  esc,
  getAppEl,
  registerNavHandlers,
  setScaffoldTools,
  state,
} from './modules/state.js';
import { runSafeNav } from './modules/workspace-shell.js';
import { isWrittenGuardArmed } from './modules/room-runtime.js';
import {
  openBrief,
  openLobby,
  renderBrief,
  renderLobby,
  startAndEnterExam,
} from './modules/view-lobby-brief.js';
import { openAttempt, renderRoom } from './modules/view-room.js';
import {
  openBuilder,
  renderBuilder,
  showEditExamEntryWindowModal,
  showPublishFromPaperModal,
} from './modules/view-builder.js';
import {
  openApproval,
  openGrade,
  openGrading,
  openGradingTask,
  openScores,
  renderApproval,
  renderGrade,
  renderGrading,
  renderGradingTask,
  renderScores,
} from './modules/view-manage.js';

setScaffoldTools({
  extractDisplayAndRanges,
  isScaffoldCodeAnswered,
  parseScaffold,
});

function render() {
  const app = getAppEl();
  if (app && state.view !== 'room') {
    app.classList.remove('exam-main-wide');
  }
  if (state.view === 'lobby') renderLobby(false);
  else if (state.view === 'builder') renderBuilder(false);
  else if (state.view === 'approval') renderApproval(false);
  else if (state.view === 'grading') renderGrading(false);
  else if (state.view === 'scores') renderScores(false);
  else if (state.view === 'brief') renderBrief();
  else if (state.view === 'room') renderRoom();
  else if (state.view === 'grade') renderGrade();
  else if (state.view === 'gradingTask') renderGradingTask();
}

registerNavHandlers({
  render,
  openLobby,
  openBrief,
  startAndEnterExam,
  openAttempt,
  openBuilder,
  openApproval,
  openGrading,
  openScores,
  openGrade,
  openGradingTask,
  showPublishFromPaperModal,
  showEditExamEntryWindowModal,
});

async function routeFromHash() {
  const hash = location.hash || '#/lobby';
  if (hash === '#/author') return openBuilder();
  const paperMatch = hash.match(/^#\/paper\/([a-f0-9-]+)$/);
  if (paperMatch) return openBuilder(paperMatch[1]);
  const manageMatch = hash.match(/^#\/manage\/([a-f0-9-]+)$/);
  if (manageMatch) return openBuilder(manageMatch[1], { legacyExamFallback: true });
  if (hash === '#/approval') return openApproval();
  const approvalMatch = hash.match(/^#\/approval\/([a-f0-9-]+)$/);
  if (approvalMatch) return openApproval(approvalMatch[1]);
  if (hash === '#/grading' || hash === '#/review') return openGrading();
  const gradingMatch = hash.match(/^#\/grading\/([a-f0-9-]+)$/);
  if (gradingMatch) return openGrading(gradingMatch[1]);
  if (hash === '#/scores') return openScores();
  const scoresMatch = hash.match(/^#\/scores\/([a-f0-9-]+)$/);
  if (scoresMatch) return openScores(scoresMatch[1]);
  const proctorMatch = hash.match(/^#\/proctor\/([a-f0-9-]+)$/);
  if (proctorMatch) return openApproval(proctorMatch[1]);
  const examMatch = hash.match(/^#\/exam\/([a-f0-9-]+)$/);
  if (examMatch) return openBrief(examMatch[1]);
  const attemptMatch = hash.match(/^#\/attempt\/([a-f0-9-]+)$/);
  if (attemptMatch) return openAttempt(attemptMatch[1]);
  const gradeMatch = hash.match(/^#\/grade\/([a-f0-9-]+)\/([a-f0-9-]+)$/);
  if (gradeMatch) return openGrade(gradeMatch[1], gradeMatch[2]);
  const gradingTaskMatch = hash.match(/^#\/grading-task\/([a-f0-9-]+)$/);
  if (gradingTaskMatch) return openGradingTask(gradingTaskMatch[1]);
  return openLobby();
}

async function bootstrap() {
  const app = getAppEl();
  try {
    const sessRes = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!sessRes.ok) throw new Error(`会话服务暂时不可用（HTTP ${sessRes.status}），请稍后刷新重试`);
    const session = await sessRes.json();
    state.session = session;
    if (!session?.user) {
      location.replace('/login/?returnTo=' + encodeURIComponent(location.pathname + location.search + location.hash));
      return;
    }
    await routeFromHash();
  } catch (err) {
    if (!app) return;
    app.innerHTML = `
      <div class="exam-empty">
        <p><strong>无法加载在线考试系统</strong></p>
        <p class="exam-muted">${esc(err?.message || '网络波动，请稍后重试')}</p>
        <button type="button" class="exam-btn exam-btn-primary" id="exam-bootstrap-retry">重新加载</button>
      </div>
    `;
    app.querySelector('#exam-bootstrap-retry')?.addEventListener('click', () => {
      app.innerHTML = '<p class="exam-loading" role="status">正在重新加载在线考试系统…</p>';
      void bootstrap();
    });
  }
}

window.addEventListener('hashchange', () => {
  if (isWrittenGuardArmed()) return;
  runSafeNav(() => routeFromHash());
});

void bootstrap();
