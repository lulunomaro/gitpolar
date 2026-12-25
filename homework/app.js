/**
 * Homework workbench ES Module entry: wires acyclic view modules, hash router,
 * lifecycle listeners, and session bootstrap.
 */

import { createScope } from '../ui/core/lifecycle.js';
import {
  esc,
  getAppRoot,
  registerNav,
  state,
} from './modules/state.js';
import { runSafeNav } from './modules/workspace-shell.js';
import {
  clearSaveTimers,
  openLobby,
  openWork,
} from './modules/view-lobby-work.js';
import {
  confirmDeleteHomework,
  openPublish,
  showCreateHomeworkModal,
} from './modules/view-publish.js';
import { openApproval } from './modules/view-approval.js';
import {
  openGrade,
  openGrading,
  openGradingTask,
} from './modules/view-grading.js';
import { openStats } from './modules/view-stats.js';

registerNav({
  openLobby,
  openWork,
  openPublish,
  openApproval,
  openGrading,
  openStats,
  openGrade,
  openGradingTask,
  showCreateHomeworkModal,
  confirmDeleteHomework,
  clearSaveTimers,
});

const appScope = createScope();

const HASH_ROUTE_PATTERNS = [
  {
    kind: 'work',
    pattern: /^#\/work\/([a-f0-9-]+)$/,
    extract: (m) => ({ homeworkId: decodeURIComponent(m[1]) }),
  },
  {
    kind: 'publish',
    pattern: /^#\/publish(?:\/([a-f0-9-]+))?$/,
    extract: (m) => ({ homeworkId: m[1] ? decodeURIComponent(m[1]) : '' }),
  },
  {
    kind: 'approval',
    pattern: /^#\/approval(?:\/([a-f0-9-]+))?$/,
    extract: (m) => ({ homeworkId: m[1] ? decodeURIComponent(m[1]) : '' }),
  },
  {
    kind: 'gradingTask',
    pattern: /^#\/grading-task\/([a-f0-9-]+)$/,
    extract: (m) => ({ assignmentId: decodeURIComponent(m[1]) }),
  },
  {
    kind: 'grading',
    pattern: /^#\/grading(?:\/([a-f0-9-]+))?$/,
    extract: (m) => ({ homeworkId: m[1] ? decodeURIComponent(m[1]) : '' }),
  },
  {
    kind: 'stats',
    pattern: /^#\/stats(?:\/([a-f0-9-]+))?$/,
    extract: (m) => ({ homeworkId: m[1] ? decodeURIComponent(m[1]) : '' }),
  },
  {
    kind: 'grade',
    pattern: /^#\/grade\/([a-f0-9-]+)\/([a-f0-9-]+)$/,
    extract: (m) => ({
      homeworkId: decodeURIComponent(m[1]),
      submissionId: decodeURIComponent(m[2]),
    }),
  },
];

export function parseHomeworkHash(rawHash = '#/list') {
  const hash = String(rawHash || '#/list');
  for (const entry of HASH_ROUTE_PATTERNS) {
    const matched = hash.match(entry.pattern);
    if (matched) {
      return { kind: entry.kind, params: entry.extract(matched) };
    }
  }
  return { kind: 'list', params: {} };
}

export async function routeFromHash(rawHash = globalThis.location?.hash) {
  const route = parseHomeworkHash(rawHash || '#/list');
  switch (route.kind) {
    case 'work':
      await openWork(route.params.homeworkId);
      break;
    case 'publish':
      await openPublish(route.params.homeworkId);
      break;
    case 'approval':
      await openApproval(route.params.homeworkId);
      break;
    case 'gradingTask':
      await openGradingTask(route.params.assignmentId);
      break;
    case 'grading':
      await openGrading(route.params.homeworkId);
      break;
    case 'stats':
      await openStats(route.params.homeworkId);
      break;
    case 'grade':
      await openGrade(route.params.homeworkId, route.params.submissionId, 'stats');
      break;
    default:
      await openLobby();
      break;
  }
}

function renderUnauthenticatedState(app, loc = globalThis.location) {
  const returnPath = `${loc?.pathname || '/homework/'}${loc?.search || ''}${loc?.hash || ''}`;
  const loginHref = '/login/?returnTo=' + encodeURIComponent(returnPath);
  app.innerHTML = `
    <div class="hw-empty">
      <p><strong>请先登录 gitpolar</strong></p>
      <p class="hw-muted">登录后即可按组别查看作业、提交成果或开展审批与批改工作。</p>
      <a class="hw-btn hw-btn-primary" href="${esc(loginHref)}">前往登录</a>
    </div>
  `;
}

export async function bootstrap() {
  const app = getAppRoot();
  if (!app) return;
  try {
    const res = await fetch('/api/session', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`会话服务暂时不可用（HTTP ${res.status}），请稍后刷新重试`);
    state.session = await res.json();
    if (!state.session?.user) {
      renderUnauthenticatedState(app);
      return;
    }
    if (typeof globalThis.window !== 'undefined') {
      appScope.on(globalThis.window, 'hashchange', () => {
        void runSafeNav(() => routeFromHash());
      });
    }
    await routeFromHash();
  } catch (err) {
    app.innerHTML = `<div class="hw-empty"><p>初始化失败：${esc(err.message)}</p></div>`;
  }
}

if (typeof globalThis.window !== 'undefined' && typeof globalThis.document !== 'undefined' && getAppRoot()) {
  void bootstrap();
}
