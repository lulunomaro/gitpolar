/* 仅在显示时翻译服务端状态和内置名称，表单和接口继续使用原值。 */
(() => {
  const labels = new Map(Object.entries({
    open: '未关闭', closed: '已关闭', merged: '已合并', fixed: '已修复',
    resolved: '已解决', dismissed: '已忽略', queued: '排队中', running: '运行中',
    success: '成功', failure: '失败', skipped: '已跳过', cancelled: '已取消',
    comment: '发表了评论', edited: '编辑了内容', reopened: '重新打开',
    reopen: '重新打开', close: '关闭了请求', merge: '合并了请求',
    resolve: '提交了冲突解决结果', approve: '评审通过', changes: '要求修改',
    'updated metadata': '更新了标签或负责人',
    completion: '更新了完成情况',
    todo: '待处理', in_progress: '处理中', done: '已完成', deferred: '暂不处理',
    watching: '我关注的仓库', participating: '我参与的讨论', mention: '有人提及我',
    draft: '草稿', issues: '问题', pulls: '合并请求',
    Todo: '待处理', 'In progress': '进行中', Done: '已完成',
    High: '高', Medium: '中', Low: '低',
    board: '看板', table: '表格', roadmap: '路线图',
    date: '日期', text: '文本', number: '数字',
    'Repository integrity': '仓库完整性检查', 'Code scanning': '代码扫描',
    'Private key material': '疑似私钥内容', 'Potential access token': '疑似访问令牌',
    'Unresolved merge conflict marker': '未清理的合并冲突标记',
    Public: '公开', Internal: '内部可见', Private: '私有', Files: '文件', Photos: '照片',
    admin: '管理员', writer: '读写成员', reader: '只读成员',
    A: '新增', M: '修改', D: '删除', R: '重命名', T: '类型变更', C: '复制',
  }));
  window.GitpolarLabel = value => labels.get(value) ?? value;
})();
