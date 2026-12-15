// 冷启动上下文预热（回复速度优化）
//
// 机器人端（TG / 微信）处理一条消息时，入口先要并行读「模型选择 / Agent 开关 / 会话历史」，
// 之后 tgAgentChat 再并行读「三层记忆 / 知识库注册表 / 人格存档 / 进化配置」。
// 这两批读取互不依赖，却因为代码顺序被串成两个 R2 往返波次（冷缓存时各 ~50~150ms）。
//
// 在入口读完第一批的同时调用这里提前发起第二批（只暖缓存 / 共享在飞请求，不 await），
// tgAgentChat 里的 Promise.all 随后直接命中内存缓存或 store/r2 的单飞表，冷启动少等一个波次。
// 全部吞错：预热失败不影响主流程，tgAgentChat 会按原逻辑重新读取。
import { wmGet } from '../memory/index.js';
import { kbGetRegistry } from '../kb/registry.js';
import { agentGetPersona } from './mode.js';
import { loadEvolveConfig } from '../evolve/store.js';

function prefetchAgentContext(env, chatId) {
  if (!env || !env.R2 || !chatId) return;
  // wmGet 会触发 kb/mem3/<chatId>.json 的统一快照加载并写入共享缓存；
  // 这里只读不写、不调用 ltTouch，命中计数仍由 tgAgentChat 的 memoryLoad 记一次。
  try { Promise.resolve(wmGet(env, chatId)).catch(() => {}); } catch (e) {}
  try { Promise.resolve(kbGetRegistry(env)).catch(() => {}); } catch (e) {}
  try { Promise.resolve(agentGetPersona(env, chatId)).catch(() => {}); } catch (e) {}
  try { Promise.resolve(loadEvolveConfig(env)).catch(() => {}); } catch (e) {}
}

export { prefetchAgentContext };
