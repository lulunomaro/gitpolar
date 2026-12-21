import {
  isDialogBackdropClick,
  markDialogOpened,
  trackDialogBackdropPointer,
} from './navigation.js';

const topics = [
  {
    id: 'start', title: '搜索与导航', symbol: 'search', team: true,
    intro: '记得名称时可以从搜索直达目标，也可以从导航菜单按功能浏览。',
    steps: [
      ['搜索工作区', '在工作台或仓库页按 <kbd>/</kbd> 打开搜索，输入仓库名、问题标题或合并请求标题，点击结果即可跳转。'],
      ['查找仓库文件', '进入仓库，在「代码」页按 <kbd>t</kbd>，输入当前分支的文件名或路径。'],
      ['切换工作区', '打开左上角的导航菜单，可以前往仓库、活动相册、采购与库存和个人文件。'],
    ],
    links: [['浏览仓库', '/#/repos']],
  },
  {
    id: 'repos', title: '仓库与分支', symbol: 'repo', team: true,
    intro: '一个仓库保存一套工程及其历史。分支让你在独立的版本上工作。',
    steps: [
      ['浏览代码', '从仓库列表选择工程，在「代码」页进入目录，点击文件名查看内容。'],
      ['切换分支', '点击文件列表上方的分支名，选择分支或标签。切换后，文件列表会显示相应版本。'],
      ['追溯修改', '打开「提交图」，选择一次提交，查看修改记录和涉及的文件。'],
    ],
    links: [['浏览仓库', '/#/repos']],
  },
  {
    id: 'issues', title: 'Issue 中心', symbol: 'issue-opened', team: false,
    intro: '独立 Issue 中心支持所有成员给网站本体（gitpolar）或任意代码仓库提交 Issue、反馈 Bug 与参与讨论。',
    steps: [
      ['给网站或仓库提 Issue', '在顶部导航进入「Issue」，点「新建 Issue」或「给网站提 Issue」，选择目标为网站本体或具体仓库后填写标题和描述。'],
      ['跟进与讨论', '任意成员都可在 Issue 详情下发表评论；提交人、团队协作者或管理员可编辑内容、关闭或重新打开。'],
      ['仓库双向同步', '提交到具体仓库的 Issue 会同步显示在该仓库的「问题」列表中，并可按需加入项目看板；提交人与管理员还可随时标记「待处理 / 处理中 / 已完成 / 暂不处理」进度。'],
    ],
    links: [['打开 Issue 中心', '/issues/']],
  },
  {
    id: 'collab-docs', title: '协作文档与经验库', symbol: 'book', team: false,
    intro: '面向机械组与全队各组的在线协作文档与结构化经验知识库（融合腾讯文档式富文本协作与轻流式多维参数表），全员可读写与在线协同。',
    steps: [
      ['按组别空间与目录树沉淀经验', '进入「协作文档」可按机械组、硬件组、电控组、算法组、宣运组及跨组通用空间浏览目录树，支持一键套用机械结构避坑、加工工艺规范、装配检查单等模板。'],
      ['富文本协作与轻流结构化表', '既支持标题大纲、经验提示框、可交互勾选清单与 Ctrl+V 粘贴配图，也支持创建轻流式多维经验台账（在线增改字段与记录、即时筛选）。'],
      ['多人在线状态与历史版本回滚', '顶部实时显示当前在线阅读/编辑的协作成员，每次保存自动生成版本快照，支持随时对比与一键恢复历史版本。'],
    ],
    links: [['打开协作文档', '/collab-docs/']],
  },
  {
    id: 'dev-issues', title: '开发问题汇总', symbol: 'light-bulb', team: false,
    intro: '按组别（机械组、硬件组、电控组、算法组、宣运组及跨组通用）沉淀研发踩坑记录、问题截图、解决方案与参考资料，全员可写可查。',
    steps: [
      ['分组别记录开发问题', '进入「开发问题汇总」点击「记录开发问题」，选择组别、遇到时间、问题类型、问题概括与详细现象，并上传或 Ctrl+V 直接粘贴问题截图。'],
      ['跟踪解决状态与怎么解决的', '记录时可选「未解决」求助或「已解决」归档解决方案；队友可在详情页评论补充排查思路与截图，记录人或组长可一键「采纳为解决方案」。'],
      ['参考资料与台账导出', '每条记录可维护多条参考资料链接或手册章节，支持切换「图文卡片」与「台账总表」视图，并可按当前组别筛选一键导出 CSV 汇总表。'],
    ],
    links: [['打开开发问题汇总', '/dev-issues/']],
  },
  {
    id: 'tasks', title: '任务', symbol: 'tasklist', team: false,
    intro: '按个人与组别统筹团队任务与飞书立项，支持组员提任务给组长审、组长下任务、管理员越权调度，并提供列表、日历与甘特图三种视图。',
    steps: [
      ['提任务、下任务与飞书立项同步', '组员可向自己所属组的组长「提任务」，经组长审核通过后正式生效；组长可直接向本组组员「下任务」；管理员与组长支持一键同步飞书立项。'],
      ['人员、内容、优先级与起止周期', '每项任务明确单人或多人执行、任务事项说明、四档优先级以及开始日期与截止时间（DDL）；组长与管理员可随时更改人员、内容、优先级和时间。'],
      ['列表 / 日历 / 甘特图三视图', '任务表支持切换「个人任务表」与「组别任务表」，未完成与已完成分开收录，并可一键切换列表（List）、日历与甘特图显示。'],
    ],
    links: [['打开任务', '/tasks/']],
  },
  {
    id: 'pulls', title: '合并请求', symbol: 'git-pull-request', team: true,
    intro: '把分支上的修改交给队友评审，再合入目标分支。',
    steps: [
      ['发起合并', '先将修改推送到工作分支，再在目标仓库打开「合并请求」，点击「新建合并请求」。'],
      ['核对方向', '目标分支是要更新的分支，源分支包含本次修改。提交前核对两端，并说明改动原因。'],
      ['完成评审', '在请求详情检查文件差异并留言。需要修改时继续推送到源分支，满足仓库的评审条件后再合并。'],
    ],
    links: [['查看合并请求', '/#/pulls']],
  },
  {
    id: 'cad', title: 'CAD 图纸', symbol: 'code-square', team: true,
    intro: '在网页中查找工程图纸、预览模型，并对照不同提交中的版本。',
    steps: [
      ['查找图纸', '打开仓库的「代码」页，从 SolidWorks 面板按文件类型查找装配体、零件或工程图。'],
      ['预览模型', '点开 STEP 或 STL 文件查看三维模型。原生 SolidWorks 文件有配套预览时也可在网页查看。'],
      ['比较版本', '从文件的「比较」入口选择要核对的两个版本。需要修改共享图纸时，先在 SolidWorks 面板检查文件锁。'],
    ],
    links: [['选择工程仓库', '/#/repos']],
  },
  {
    id: 'automation', title: '自动化检查', symbol: 'play', team: true,
    intro: '在仓库里查看某次提交运行了哪些检查，以及检查结果。',
    steps: [
      ['选择检查', '进入仓库的「自动化」。有写入权限的成员可以选择分支，运行完整性检查、代码扫描或仓库工作流。'],
      ['阅读日志', '打开一次运行记录，核对提交和分支，再根据日志定位失败的步骤。'],
      ['查看扫描结果', '在仓库的「安全」页查看扫描告警。仓库负责人可以在「设置」中配置自动运行条件。'],
    ],
    links: [['选择仓库', '/#/repos']],
  },
  {
    id: 'albums', title: '活动相册', symbol: 'book', team: true,
    intro: '活动照片按相册仓库和活动归档，投稿经过审核后进入相册。',
    steps: [
      ['找到活动', '从「相册」选择相册仓库，在活动目录中按年份浏览，也可以在照片搜索框输入活动名或标签。'],
      ['查看照片', '点击缩略图放大照片，使用左右方向键浏览同组照片。'],
      ['提交照片', '点击「投稿」，选择活动、添加照片并填写投稿标题。在「相册投稿」中查看审核进度。'],
    ],
    links: [['打开活动相册', '/albums/']],
  },
  {
    id: 'procurement', title: '采购与入库', symbol: 'project',
    intro: '从选件到入库，同一张申请单会记录每一步的状态。',
    steps: [
      ['准备条目', '标准件填写规格、数量和商品链接。加工件导入 STEP 模型，可点选孔壁标注螺纹。完成后加入购物车。'],
      ['提交申请', '在购物车或批量申请中选择自己的车组，核对审核组长后提交。组长在「我的待办」中审核或退回申请。'],
      ['汇总采购', '通过审核的申请进入采购总负责人的「我的待办」。负责人可在「采购汇总」筛选所有车组的申请，导出 Excel 或 Word 表格。'],
      ['收货入库', '总负责人通过后，物料进入「入库管理」。任何登录成员都可以逐项拍照或上传照片入库，在「已入库」查看经手人和时间。'],
    ],
    links: [['打开采购', '/procurement/'], ['打开入库管理', '/warehouse/']],
  },
  {
    id: 'firmware', title: '上位机', symbol: 'terminal', team: true,
    intro: '选择 C 板或妙板的固件版本，检查功能源码，在自己的 Windows 工位完成编译和下载。',
    steps: [
      ['查看与编辑', '在固件概览中点选功能入口，使用源码编辑器修改 C 或头文件，填写说明后提交到所选分支。'],
      ['编译', '在「编译与烧录」选择在线工位和 Keil 目标。需要从 .ioc 重新生成时，勾选 STM32CubeMX 选项。'],
      ['烧录与核对', '在工位连接目标板和调试器，选择同一版本的成功构建再烧录。打开串口监视器可查看设备回报的版本。'],
    ],
    links: [['打开上位机', '/firmware/']],
  },
  {
    id:'serial', title:'standrobot串口', symbol:'graph', team:true,
    intro:'通过浏览器 Web Serial API 直连本机串口设备，免装工位程序查看 StandardRobot++ 姿态、状态与实时波形。',
    steps:[
      ['直连设备','打开页面后点击左侧「连接设备」，在 Chrome 或 Edge 弹窗中直接选择本机串口并设置波特率。'],
      ['协议与波形','默认启用「StandardRobot++ 协议」，实时展示 IMU 三维姿态、机器人运行信息，并自动生成自定义调试数据绘图通道。'],
      ['录制与收发','支持立即、定时、触发、预设发送，点击顶部 REC 可录制原始时间线并回放或导出 CSV / BIN。'],
    ],links:[['打开 standrobot串口','/serial/']],
  },
  {
    id:'links', title:'网址导航', symbol:'globe',
    intro:'按分类浏览常用网站，也可以按名称、别名或域名搜索。',
    steps:[['查找站点','输入关键词或选择分类，点击站点名称即可在新标签页打开。']],
    links:[['打开网址导航','/links/']],
  },
  {
    id: 'files', title: '个人文件', symbol: 'file',
    intro: '个人工作区用于保存自己的文件和文件夹。',
    steps: [
      ['上传文件', '在「个人文件」中点击「上传文件」。可以一次选取多个文件，页面会显示上传进度。'],
      ['上传文件夹', '需要保留目录结构时，点击「上传文件夹」，选择整个目录。完成后，列表会显示各文件的路径。'],
      ['取回文件', '在「我的文件」列表中按路径找到所需文件，点击文件名即可下载。'],
    ],
    links: [['打开个人文件', '/#/files']],
  },
  {
    id: 'settings', title: '资料与设置', symbol: 'person',
    intro: '从右上角进入个人资料，从左侧导航栏最下方进入系统设置。',
    steps: [
      ['编辑资料', '在「我的个人资料」点击「编辑个人资料」，更新头像或简介。'],
      ['系统设置', '在左侧导航栏最下方点击「设置」，统一管理外观设置、AI / MCP 接入、开发者设置与自动审批。'],
      ['AI / MCP 接入', '在「设置 → AI / MCP 接入」生成个人专属 gpu_mcp_ 令牌并一键复制配置，即可让 AI 助手在本人权限内发任务、发消息、发采购、发考试与读 standrobot串口（物理隔离网站代码与管理后台）。'],
    ],
    links: [['我的个人资料', '/#/profile'], ['打开设置', '/#/settings'], ['AI / MCP 接入', '/#/settings/mcp']],
  },
  {
    id: 'notifications', title: '通知', symbol: 'inbox', team: true,
    intro: '通知汇总你关注的仓库、参与的讨论、任务分配和提及。',
    steps: [
      ['查看动态', '从顶栏打开「通知」，选择一条记录，回到相关的问题或合并请求。'],
      ['整理收件箱', '处理后将通知标为已读，也可以一次将全部通知标为已读。'],
    ],
    links: [['打开通知', '/#/notifications']],
  },
  {
    id: 'admin', title: '管理后台', symbol: 'gear', admin: true,
    intro: '项管在这里查看实例运行情况，并管理团队成员和仓库。',
    steps: [
      ['查看实例', '打开「实例概览」查看仓库与存储情况，也可以从「部署与诊断」查看服务状态。'],
      ['管理成员', '进入「用户」查看成员和角色，在「超级管理员」管理全站权限。各组组长和全队采购总负责人在「采购 → 负责人设置」中任命。'],
      ['查看文件锁', '进入「文件锁」，核对锁定的仓库、路径和持有人。'],
    ],
    links: [['打开管理后台', '/admin/']],
  },
];

function currentTopic() {
  const page = document.body.dataset.uiPage;
  if (page !== 'root') return page;
  const [section, , tab] = location.hash.slice(2).split('?')[0].split('/');
  if (section === 'repos') {
    const related = { issues: 'issues', projects: 'issues', pulls: 'pulls', compare: 'cad', actions: 'automation', security: 'automation' };
    return related[tab] || 'repos';
  }
  return section === 'profile' || section === 'users' ? 'settings' : section || 'start';
}

export function mountGuide(searches, getUser, icon) {
  const dialog = document.createElement('dialog');
  dialog.id = 'gp-guide';
  dialog.setAttribute('aria-labelledby', 'gp-guide-title');
  dialog.innerHTML = `<header class="gp-guide-head"><h2 id="gp-guide-title">${icon('book')}使用指引</h2>
    <button type="button" class="gp-guide-close" data-guide-close aria-label="关闭使用指引" title="关闭使用指引">${icon('x')}</button></header>
    <div class="gp-guide-layout"><div class="gp-guide-index"><span id="gp-guide-index-label">功能目录</span>
      <nav aria-labelledby="gp-guide-index-label"></nav><select aria-labelledby="gp-guide-index-label"></select></div>
      <article class="gp-guide-article" aria-labelledby="gp-guide-topic" tabindex="0"></article></div>`;
  document.body.append(dialog);
  const nav = dialog.querySelector('nav');
  const select = dialog.querySelector('select');
  const article = dialog.querySelector('article');
  let available = [];
  function showTopic(topic) {
    for (const button of nav.children) {
      if (button.dataset.topic === topic.id) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
    select.value = topic.id;
    article.innerHTML = `<h3 id="gp-guide-topic">${topic.title}</h3><p class="gp-guide-intro">${topic.intro}</p>
      <ol>${topic.steps.map(([title, detail]) => `<li><strong>${title}</strong><p>${detail}</p></li>`).join('')}</ol>
      <div class="gp-guide-links">${topic.links.map(([label, href]) => `<a href="${href}">${label}${icon('arrow-right')}</a>`).join('')}</div>`;
    article.scrollTop = 0;
  }
  function openGuide() {
    const user = getUser();
    available = topics.filter(topic => (!topic.team || !user?.personalOnly) && (!topic.admin || user?.role === 'admin'));
    nav.innerHTML = available.map(topic => `<button type="button" data-topic="${topic.id}">${icon(topic.symbol)}${topic.title}</button>`).join('');
    select.innerHTML = available.map(topic => `<option value="${topic.id}">${topic.title}</option>`).join('');
    showTopic(available.find(topic => topic.id === currentTopic()) || available[0]);
    markDialogOpened(dialog);
    nav.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  }
  trackDialogBackdropPointer(dialog);
  for (const search of searches) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'gp-guide-trigger';
    button.setAttribute('aria-label', '使用指引');
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', dialog.id);
    button.title = '使用指引';
    button.innerHTML = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.5" stroke="currentColor" stroke-width="1.5"/><path d="M6.16 6.15a1.85 1.85 0 0 1 3.68.23c0 1.15-.83 1.6-1.4 1.98-.36.25-.48.48-.48.98" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.4" r=".85" fill="currentColor"/></svg>';
    search.before(button);
    button.addEventListener('click', openGuide);
  }
  nav.addEventListener('click', event => {
    const button = event.target.closest('button[data-topic]');
    if (button) showTopic(available.find(topic => topic.id === button.dataset.topic));
  });
  select.addEventListener('change', () => showTopic(available.find(topic => topic.id === select.value)));
  dialog.addEventListener('click', event => {
    if (event.target.closest('[data-guide-close], a') || isDialogBackdropClick(dialog, event)) dialog.close();
  });
  // 保留 Esc 的原生关闭行为，让页面的搜索和相册快捷键只在指引外生效。
  dialog.addEventListener('keydown', event => event.stopPropagation());
  window.addEventListener('hashchange', () => { if (dialog.open) dialog.close(); });
}
