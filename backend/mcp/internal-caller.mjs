/**
 * @file       internal-caller.mjs
 * @brief      个人工作区 MCP（/mcp）共享内部能力调用器实例。
 * @note       1. 基于 backend/core/internal-call.mjs 的显式「路径 + 方法 + 载荷谓词」白名单网关；
 *             2. 导出共享单例 mcpInternalCaller，支持后续拆分模块（如 examsService / homeworkService）
 *                直接通过 mcpInternalCaller.registerDirectService(...) 或全局 registerDirectService(...) 注册零流直调。
 */

import {
  DIRECT_PASS_THROUGH,
  createInternalApiCaller,
  registerDirectService,
} from '../core/internal-call.mjs';

export const USER_MCP_MAX_INTERNAL_RESPONSE_BYTES = 4 * 1024 * 1024;

export const mcpInternalCaller = createInternalApiCaller({
  maxResponseBytes: USER_MCP_MAX_INTERNAL_RESPONSE_BYTES,
});

export { DIRECT_PASS_THROUGH, registerDirectService };
