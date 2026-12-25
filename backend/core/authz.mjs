/**
 * @file       authz.mjs
 * @brief      站点角色与受限账号纯谓词唯一事实源（零业务模块依赖）。
 */

/**
 * @brief      判断账号是否为完整站点管理员：
 *             - 北理学习队员（bitLearner）与公司代理账号（agency）绝对不是站点管理员；
 *             - 个人工作区访客（personalOnly）仅在显式 superAdmin 任命时具备完整管理员权限。
 */
export function isFullSiteAdmin(user) {
  if (!user || typeof user !== 'object') return false;
  if (user.bitLearner || user.agency) return false;
  return Boolean(user.superAdmin || (user.role === 'admin' && !user.personalOnly));
}

/**
 * @brief      判断账号是否属于队内成员视图（非个人访客且非外部公司代理）。
 */
export function isTeamMember(user) {
  if (!user || typeof user !== 'object') return false;
  return Boolean(!user.personalOnly && !user.agency);
}

/**
 * @brief      判断账号是否为受限账号（未登录、个人访客、代理公司或北理学习队员）。
 */
export function isRestrictedAccount(user) {
  if (!user || typeof user !== 'object') return true;
  return Boolean(user.personalOnly || user.agency || user.bitLearner);
}
