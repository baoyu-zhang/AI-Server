/**
 * server/agui-tools.js —— 模型可见工具集 + 人工审批协议
 *
 * 从 index.js 抽出（原 301~1014 行）。这里含三类工具：
 *   ① 服务端工具（createTools）：流内立即执行，结果回填给模型继续生成；
 *   ② 前端工具（createFrontendTools）：无 execute，浏览器执行后下一轮带回结果；
 *   ③ 审批工具（createApprovalTools）：无 execute，收尾转 interrupt，用户确认后才执行。
 *
 * 为什么独立成模块：它同时被 /agui 与 /v1 使用，且是 index.js 里最大的纯逻辑块。
 * 留在入口里会让入口同时承担「装配路由」和「定义工具语义」两种职责，
 * 改一个工具描述也要动全项目最大的文件。
 *
 * 依赖全部在本文件顶部 require 一次（不再散落在入口各处），
 * 跨模块共享的状态只有 app 本身，由 registerScenarioRoutes 显式接收。
 */
const { tool, jsonSchema } = require('ai')
const { z } = require('zod')
const { searchVector } = require('./rag-vector')
const { generateImage } = require('./image-gen')
const { searchSessionFiles, getSessionFiles, deleteSessionFile } = require('./session-files')
const { weatherReport } = require('./weather')
const { getMemory, deleteMemory, forgetMemory, listMemories } = require('./memory-store')
const { deleteMemoryVector } = require('./memory-vector')
const { writeFactWithJudgement } = require('./memory-write')
const { loadScenarioPlugin } = require('./scenario-tools')
const { isMcpApprovalTool, getMcpToolInfo, callMcpTool } = require('./mcp-client')
const { recordAudit } = require('./audit')
const { parseToolArguments } = require('./agui-protocol')
const { scanInjection, injectionWarning } = require('./prompt-guard') // 检索片段的注入扫描与就地警告

// 判断用户问题是否在问本次附件；短问题（如“这是什么”）也按附件意图处理
function isAttachmentQuery(query, files) {
  const q = String(query || '').trim()
  if (!q) return false
  if (files.some(file => q.includes(file.fileName) || file.fileName.includes(q))) return true
  if (/附件|文件|文档|发票|这个|这份|这张|上述|它|总结|概括/.test(q)) return true
  return q.length <= 6
}

// 按名次融合多个检索源的结果（RRF）
// 为什么不能直接按 score 排序：知识库走的是"向量 + BM25 融合分"，会话附件走的是纯 cosine，
// 两者的分数量纲不同，直接比较会让一方系统性地碾压另一方（比如附件 cosine 0.6 永远压过融合分 0.4）。
// 排名是唯一可比的信号，所以按 1/(60 + rank) 累加，与 rag-vector.js 内部的融合口径保持一致。
const MERGE_RRF_K = 60
function mergeByRank(lists, topK) {
  const merged = new Map()
  for (const list of lists) {
    list.forEach((item, index) => {
      // 同一片段在不同源里不会重名，用来源 + 文件名 + 正文前缀做 key 即可
      const key = `${item.sourceType}|${item.fileName}|${item.content.slice(0, 40)}`
      const rankScore = 1 / (MERGE_RRF_K + index + 1)
      const current = merged.get(key)
      if (current) {
        current.raw += rankScore // 两源都命中，说明更可信
      } else {
        merged.set(key, { ...item, raw: rankScore })
      }
    })
  }
  // 统一归一化到 0~1：双源都排第 1 得 1.0，单源排第 1 得 0.5
  // 必须是"先累加原始分、最后一次性归一化"；初始值归一化后再累加原始分，两种量纲会混在一起
  const maxRaw = 2 / (MERGE_RRF_K + 1)
  return [...merged.values()]
    .map(({ raw, ...item }) => ({ ...item, score: Number((raw / maxRaw).toFixed(4)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}

/**
 * 把检索结果格式化成给模型读的文本。
 *
 * 踩过的真坑：员工手册 2.5 明写「加班调休 6 个月内逾期作废」，片段已经被检索到，
 * 相关度 0.46~0.50，模型却答「没有全国统一规定，看公司制度」——它把 0.5 当成"低分"，
 * 主动放弃了手里的原文，改用通用知识。根因不是检索没召回，是分数语义没说清：
 * 归一化后的 RRF 分数里，单路命中最高就是 0.5，0.4+ 已经是某路排名靠前的强候选。
 *
 * 所以这里做三件事：① 每条分数后面直接跟候选档位，模型不用自己换算；
 * ② 开头写清"分数不是相似度、0.4~0.5 是强候选"；
 * ③ 回答规则改成"只要片段原文直接回答了问题就必须采信"，不再用模糊的"相关度都很低"。
 * 注意保留「相关度：0.xxx」的字面格式——chat-core.js 的 P2 低分 RAG 裁剪靠它识别。
 */
const DEFAULT_LOW_SCORE = 0.2
function scoreTier(score, lowScore) {
  if (score >= 0.4) return '检索前列命中（强候选，优先核对原文）'
  if (score >= lowScore) return '单路命中（中等候选）'
  return '弱命中（低于阈值，仅作参考）'
}
function formatRetrievalContext(searchResult, lowScore = DEFAULT_LOW_SCORE) {
  const threshold = Number(lowScore) > 0 ? Number(lowScore) : DEFAULT_LOW_SCORE
  const allWeak = searchResult.every(item => item.score < threshold)
  const scans = searchResult.map(item => scanInjection(item.content))
  const baseText = searchResult
    .map((item, i) => `【片段${i + 1}】相关度：${item.score.toFixed(3)}（${scoreTier(item.score, threshold)}）\n来源：${item.fileName}${item.sourceType === 'attachment' ? '（本次会话附件）' : ''}\n${item.content}${injectionWarning(scans[i])}`)
    .join('\n\n')
  const legend = `相关度说明：这是双路检索的归一化融合排名分，不是百分比相似度。单路命中最高 0.5，两路都命中最高 1.0；因此 0.4~0.5 表示该片段在某一路排名靠前，属于强候选，必须认真核对。只有低于 ${threshold} 才算弱相关。分数高低不等于答案可信度，最终只看片段原文是否直接回答了问题。`
  const honestyNote = `\n\n回答规则：先判断片段原文是否真正覆盖了用户的问题。只要片段里明确写了对应条款、数字或结论，就必须依据片段回答，不得因为相关度显示为 0.4~0.5 就改说"知识库中没有找到"或转而使用通用知识。只有片段只是沾边、确实不含答案，或者全部低于 ${threshold}，才说"知识库中没有找到这方面的内容"，不要拼凑或编造。`
  const strongWarning = allWeak ? `\n\n⚠️ 特别提醒：以上所有片段的相关度都低于 ${threshold}，大概率与问题无关，请直接回答知识库中未找到。` : ''
  return { text: legend + '\n\n' + baseText + honestyNote + strongWarning, allWeak, scans }
}

// ========== 多步骤计划（plan）：数据结构与推进规则 ==========
// buildPlan / advancePlan / settlePlan 已抽到 ./plan-core（本文件顶部 require）。
// 为什么整数组 replace 而不做逐项 JSON Patch：
//   ① 计划最多 6 步，全量下发的载荷约 200 字节，比 path 拼接方案更省心；
//   ② server 端 applyStateOps 只实现了 add /sources/- 和 replace /<key> 两种 op，
//      逐项更新会写出 /plan/steps/0/status 这种三段路径，它会把 key 认成 "plan/steps/0/status"；
//   ③ 前端 agui/agentState.ts 的 replace 分支已经支持，不用动。
// 结论：replace /plan 是当前架构下改动面最小的做法。

// ========== 工具集合：按会话构建 ==========
// 工具分三类，差别不在"功能"，而在"谁执行、什么时候执行"：
//   ① 服务端工具（本函数）：有 execute，流内立即执行，结果自动回填给模型继续生成
//   ② 前端工具（createFrontendTools）：无 execute，本轮结束，浏览器执行后下一轮 run 带回结果
//   ③ 审批工具（createApprovalTools）：无 execute，收尾转成 interrupt，用户 resume 后才执行
//
// 为什么用工厂函数而不是模块级常量对象：
// 附件检索需要 sessionId。若做成常量，这个 id 只能靠全局变量传递，
// 多请求并发时会串号（A 用户检索到 B 用户的附件）。工厂函数把状态收进闭包，天然隔离。
// userId 同理：检索、候选人清单、评分都必须圈定在"当前登录用户"的可见范围内。
//
// hooks 是为"工具执行要影响 UI 状态"准备的出口。为什么不在这里直接 send STATE_DELTA：
// 这个函数同时被 /v1（纯 OpenAI 兼容，没有 AG-UI 事件流）和 /agui 使用，
// 把 SSE 编码逻辑塞进工具层会让 /v1 也依赖一套它不需要的东西。
// 端点通过 hooks 注入自己的实现，/v1 不传就是空对象，行为不变。
function createTools(sessionId, userId, hooks = {}) {
  // 容量维护已抽到 memory-write.js（工具与自动抽取共用同一份逻辑）。
  // 这里直接 import 的函数通过闭包捕获 userId 不现实，但因为函数签名本身就是 (uid, protectIds)，
  // 工具内部调用时显式传 userId 即可。

  const tools = {
    // ---- ① 服务端工具：模型调完立刻拿到结果 ----
    getCurrentTime: tool({
      // description 是模型判断"要不要调用"的唯一依据，不是给人看的注释。
      // 写清"用户问现在几点、当前日期时使用"，模型才知道何时触发；
      // 只写"获取当前时间"这种同义反复，会让它在无关问题上也乱调。
      description: '获取服务器当前时间，当用户问现在几点、当前日期时使用',
      inputSchema: z.object({}), // 无参数也要显式声明空对象，等于告诉模型"不要编参数"
      // 返回值直接进模型上下文，所以返回可读文本而不是时间戳
      execute: async () => new Date().toLocaleString('zh-CN')
    }),

    calculator: tool({
      description: '数学计算器，用于计算加减乘除，用户有数学计算时调用',
      // 用 zod 声明入参：AI SDK 会转成 JSON Schema 交给模型。
      // 类型和 enum 约束在这里做，模型就不容易给出 op:'加' 这种非法入参；
      // .describe() 也会一起下发，同样是给模型看的参数说明。
      inputSchema: z.object({
        a: z.number().describe('第一个数字'),
        b: z.number().describe('第二个数字'),
        op: z.enum(['+', '-', '*', '/']).describe('运算符')
      }),
      // 注意这里"返回错误文本"而不是抛异常：
      // execute 抛错会让这一轮对话直接失败；返回错误文本，模型能读到并自己换参数重试。
      execute: async ({ a, b, op }) => {
        let res
        switch (op) {
          case '+': res = a + b; break
          case '-': res = a - b; break
          case '*': res = a * b; break
          case '/':
            if (b === 0) return '错误：除数不能为0'
            res = a / b; break
          default:
            return '错误：运算符仅支持 + - * /'
        }
        return `计算结果：${a} ${op} ${b} = ${res}`
      }
    }),

    // ---- 生成式 UI：让模型"点菜"一个图表 ----
    // 这个工具不产生任何数据、不落库、不查库，它的唯一作用是把模型的意图变成结构化 UI spec。
    // 三个关键设计：
    //   ① spec 就是工具参数（args），不是返回值。
    //      前端读 step.input 渲染组件，所以大 JSON 不必塞回模型上下文（tool-result 会进下一轮），
    //      省 token 也避免模型把同一份数据用表格再复述一遍。
    //   ② 返回值只写"已经画好了 + 别重复"，这是给模型看的一句提示，不是给用户看的。
    //   ③ 为什么走工具而不是让模型直接吐 JSON 到正文：工具参数天然是 JSON、有 inputSchema 约束，
    //      而正文里塞 JSON 会把 markdown 渲染搞乱，还得再写一层解析。
    // 注意：这里只做轻校验，真正的 props 校验在前端 web/src/ui/spec.ts ——
    // 前端必须假设工具参数不可信（模型完全可能给出 "1,234"、"3万"、null 这类值）。
    renderChart: tool({
      description: `把数据画成图表展示给用户。以下情况调用：
            1. 用户明确要求"画个图/做个图表/可视化一下"；
            2. 你的回答里出现可比较的多组数值（如多月营收、各渠道人数、各环节耗时），
               用表格列出来很啰嗦、看图更直观时。
            不要调用：只有单个数值（一句话说清即可）、数据不来自用户提供的内容或检索结果（禁止编数据）。
            调用后不要再用表格或列表重复同样的数字，用一两句话说明结论即可。`,
      inputSchema: z.object({
        title: z.string().min(1).max(30).describe('图表标题，如"近 6 个月营收"'),
        // 用宽松的 string 而不是写死 enum：写死的话模型给个 "line" 会直接让工具调用报错、
        // 整轮回答中断；宽松处理最多是"画成柱状图"，前端只认 bar。
        type: z.string().optional().describe('图表类型，目前仅支持 bar（柱状图），省略即 bar'),
        unit: z.string().max(8).optional().describe('数值单位，如"万元""人"；没有就省略'),
        data: z
          .array(
            z.object({
              label: z.string().min(1).max(20).describe('这一项的名称，如"1月""研发部"'),
              value: z.number().describe('这一项的数值，必须是数字，不要带单位')
            })
          )
          .min(1)
          .max(24)
          .describe('数据项，1~24 条；超出会被截断')
      }),
      async execute({ title, data }) {
        // 只打日志，方便排查"用户说没看到图"到底是模型没调、还是前端没渲染
        console.log(`[chart] 生成图表：${title}，${data.length} 项`)
        return `已生成柱状图「${title}」（${data.length} 项数据）。不要再用表格或列表重复这些数字，用一两句话说明结论。`
      }
    }),

    // ---- 外部数据：天气。真实 HTTP 调用（open-meteo，免费且无需 key）----
    // 存在的意义有两个：① 真实回答"那边天气怎么样"；② 给多步骤计划一个能被推进的实义步骤——
    // 没有这类工具，"查天气"那一步永远等不到 tool-result，进度条就会卡在 running 上。
    //
    // 超时/重试/缓存都收在 weather.js 里（有单测 server/test-weather.cjs）：
    // 旧实现是单次 8 秒硬超时，长跑进程复用坏连接时会干等满 8 秒，模型再重试一次又是 8 秒，
    // 用户体感就是"工具一失败，对话卡十几秒"。现在切成两次 3.5 秒，首次超时换连接重试，
    // 失败文案还会明确告诉模型别再调用，直接把降级结论给用户。
    getWeather: tool({
      description: `查询某个城市未来几天的天气。用户要做出行/活动安排、问"那边天气怎么样""会不会下雨"时调用。
            只支持未来 1~7 天，查不到历史天气。`,
      inputSchema: z.object({
        city: z.string().min(2).max(20).describe('城市名，如"杭州""Beijing"'),
        days: z.number().int().min(1).max(7).optional().describe('查几天，默认 3 天')
      }),
      async execute({ city, days = 3 }, execCtx) {
        // 阶段播报带上 toolCallId：前端靠它把播报挂到对应的工具卡片上。
        // execCtx 由 AI SDK 提供，拿不到 toolCallId 时静默跳过（不影响查询本身）。
        const toolCallId = typeof execCtx?.toolCallId === 'string' ? execCtx.toolCallId : undefined
        // 成功返回可读文本；多次尝试仍失败会抛中文错误，由 ReAct 层转成 tool-error 卡片
        return weatherReport(city, days, {
          onStage: text => toolCallId && hooks.onToolProgress?.({ toolCallId, message: text })
        })
      }
    }),

    // ---- 外网生图：模型说"画一张图"时调用，产出的图片走 CUSTOM 事件进正文 ----
    // 为什么图片不走工具返回值：工具结果只回填给模型当文本、前端显示成工具卡片，
    // 用户看不到真正的图。所以落盘拿签名 URL 后，用 onImagePart 旁路推一条
    // CUSTOM image_part 给前端，由 eventBus 写进当前 AI 消息的 content，PartRenderer 渲染。
    // 工具返回值仍给模型一句可读文本，让它能接着说"图已经画好了"。
    generate_image: tool({
      description: `根据用户描述生成一张图片。用户明确要求"画一张图""生成图片""配一张插图"时调用。
            调用后图片会直接显示在回答里，你只需用一句话说明画了什么，不要把图片 URL 写到正文里。`,
      inputSchema: z.object({
        prompt: z.string().min(2).max(500).describe('画面描述，越具体越好，如"一只戴墨镜的橘猫坐在沙滩上，夕阳，卡通风格"'),
        size: z.enum(['1024x1024', '1024x1792', '1792x1024']).optional().describe('图片尺寸，默认 1024x1024；竖图用 1024x1792，横图用 1792x1024')
      }),
      async execute({ prompt, size }, execCtx) {
        const toolCallId = typeof execCtx?.toolCallId === 'string' ? execCtx.toolCallId : undefined
        try {
          const result = await generateImage({
            prompt,
            userId,
            size,
            onStage: text => toolCallId && hooks.onToolProgress?.({ toolCallId, message: text })
          })
          // 旁路推图：服务端 agui.js 把 onImagePart 接到 CUSTOM 事件。
          // 不传 width/height：生图接口只在 image_size 里给了尺寸字符串，未必等于实际像素，
          // 猜错反而会让 aspect-ratio 占位框和真图不符、产生 CLS；渲染层有 min-height 兜底。
          hooks.onImagePart?.({
            url: result.url,
            alt: prompt,
            fileId: result.fileId
          })
          return `已生成图片并显示在回答中（模型 ${result.model}）。请用一句话向用户说明画面内容，不要重复提示词，也不要编造图片地址。`
        } catch (err) {
          // 返回错误文本而不是抛异常：抛异常会让这一轮对话直接失败，
          // 返回文本模型能读到并自己给用户解释（例如告诉你 key 没配）。
          return `生图失败：${err?.message || String(err)}。请如实告知用户生图不可用，不要编造图片。`
        }
      }
    }),

    // ---- 多步骤计划：把任务拆成步骤，进度通过共享 state 推给前端 ----
    // 为什么做成工具而不是让服务端自动拆分：
    //   拆分依据是"这个任务需要几步"，只有模型知道；服务端拿不到意图，硬拆只能按字数切。
    // 为什么进度不靠模型自己反复上报：
    //   多一次上报就多一次模型幻觉的机会（漏报、重复报）。这里让模型只声明一次，
    //   之后由"工具执行完成"这个客观事件驱动推进，模型无论如何都改不动进度。
    planSteps: tool({
      description: `把需要多步完成的任务拆成 2~6 个步骤，展示在界面上让用户看到进度。以下情况调用：
            1. 用户的任务天然分阶段（如"规划一次三日游""从筛选简历到安排面试""先调研再给方案"）；
            2. 你预计要连续调用 2 个以上工具才能答完。
            不要调用：一句话能答完的问题、单次查询（查时间、算个数、单独画个图）。
            每步的 tool 字段填这一步会用到的工具名（必须与真实工具名完全一致），进度才能自动推进；
            这一步只是纯思考/整理、不调工具，就省略 tool。`,
      inputSchema: z.object({
        goal: z.string().min(2).max(40).describe('整个任务要达成的目标，如"规划杭州三日游"'),
        steps: z
          .array(
            z.object({
              title: z.string().min(2).max(24).describe('这一步做什么，如"查询杭州三天天气"'),
              tool: z.string().optional().describe('这一步将调用的工具名；不调工具则省略')
            })
          )
          .min(2)
          .max(6)
          .describe('步骤列表，按执行顺序排列')
      }),
      async execute({ goal, steps }) {
        // 只声明，不产出内容：真正的推进由 tool-result 事件驱动（见 advancePlan）
        hooks.onPlan?.({ goal, steps })
        console.log(`[plan] 声明计划「${goal}」，${steps.length} 步`)
        return `已向用户展示 ${steps.length} 步计划。请立刻开始执行第一步，不要重复声明计划，也不要在正文里再抄一遍步骤清单。`
      }
    }),

    // ---- 长期记忆：写入/删除。跨会话生效，所以两个端点（/agui、/v1）都能用 ----
    // 为什么做成工具而不是服务端自动提取：让模型自己判断"什么值得记"，规则写在
    // description 里（记稳定事实、不记闲聊）；自动提取要额外跑一次 LLM，成本翻倍还可能记错。
    remember: tool({
      // description 是"记什么"的唯一约束来源，这里刻意做了双向约束：
      //   正向列场景（称呼/偏好/职责），反向禁止（临时信息、对话内容照搬）。
      // 第三条是本次改造新增的：以前要模型自己"先 forget 再 remember"，
      // 现在写入链路会自动做冲突判定并软取代旧记忆，这条约束已不需要模型自觉遵守。
      description: `把关于用户的稳定事实保存为长期记忆（跨会话有效）。以下情况调用：
            1. 用户明确要求"记住……"；
            2. 用户透露了值得长期记住的信息：怎么称呼他/她、职位与工作职责、长期偏好（如"回答要简洁""用表格"）、团队成员等。
            不要调用：临时信息（"今天下午开会"）、一句话闲聊、与用户本人无关的知识。
            如果新事实与已有记忆冲突（比如以前喜欢花生、现在喜欢坚果），直接调用本工具即可，
            系统会自动把旧记忆标记为"已被取代"并停止注入，不需要你手动先删。`,
      inputSchema: z.object({
        fact: z.string().min(2).max(200).describe('一句话事实，如"用户叫小明，希望回答简洁"')
      }),
      execute: async ({ fact }) => {
        // 写入链路已抽到 memory-write.js：精确去重 → 向量粗筛 → LLM 判定 →
        // 落库/软取代 → 补向量 → 容量维护。自动抽取走的是同一个函数，
        // 避免两处逻辑分叉（一个做软取代、另一个不做，很快就会出问题）。
        const result = await writeFactWithJudgement(userId, fact, { source: 'tool' })
        return result.message
      }
    }),

    forget: tool({
      // 与 remember 成对：用户说"忘掉我叫小明"时，模型要能删掉旧记忆，
      // 否则注入的 system 记忆会一直和新说法冲突。
      description: '删除一条长期记忆。当用户明确要求"忘掉……"或更正了此前让你记住的信息时调用',
      inputSchema: z.object({
        fact: z.string().min(2).max(200).describe('要删除的记忆原文（需与保存时一致）'),
        id: z.number().optional().describe('已知记忆 id 时直接传 id，比按原文匹配更可靠')
      }),
      execute: async ({ fact, id }) => {
        // 优先按 id 删：模型从注入的 system 里能看到 id，按 id 删不需要逐字复述原文。
        // 按内容精确匹配是兜底——模型复述稍有出入就删不掉，这是原来最大的操作缺口。
        let removed = false
        let target = fact
        if (id) {
          const row = getMemory(userId, id)
          if (row) {
            target = row.content
            removed = deleteMemory(userId, id)
            // 向量索引也要同步删，否则检索还会召回已删除的记忆
            deleteMemoryVector(userId, id).catch(err => console.warn('[memory] 向量索引删除失败：', err.message))
          }
        }
        if (!removed) {
          removed = forgetMemory(userId, fact)
          if (removed) {
            // 按内容删掉的，把对应 id 找出来同步清向量索引
            const hit = listMemories(userId, { includeSuperseded: true }).find(m => m.content === String(fact || '').trim())
            if (hit) deleteMemoryVector(userId, hit.id).catch(() => { })
          }
        }
        console.log('[memory] forget:', removed ? '已删除' : '未找到', JSON.stringify(target))
        if (removed) return `已忘掉：${target}`
        const rest = listMemories(userId).map(m => `- [id=${m.id}] ${m.content}`).join('\n')
        return rest
          ? `没有找到这条记忆。当前保存的记忆有：\n${rest}\n（请按上面的 id 或原文重新调用）`
          : '没有找到这条记忆，当前没有保存任何记忆。'
      }
    }),

    // ---- ① 里最复杂的一个：双数据源检索 ----
    searchKnowledgeBase: tool({
      // 这段 description 是全项目对效果影响最大的文本，写法上刻意做了"双向约束"：
      //   正向：列出必须调用的场景（附件问题、简历类问题）；
      //   反向：明确"无关时不要调用"。
      // 只写正向会导致模型逢问题必检索——问"你好"也去翻知识库，既慢又容易答偏。
      description: `在知识库文档和本次会话附件中检索原文。以下情况必须调用：
            1. 用户上传了附件，并询问附件内容（如“这是什么”“总结一下”“帮我看看这份文件”“发票金额是多少”）；
            2. 用户询问和简历、个人信息、项目经历、技能、工作年限相关的问题；
            3. 用户询问公司内部制度、规定、流程或内部文档里才有的数字，例如假期、年假、病假、考勤、调休、报销、差旅住宿标准、福利、职级、试用期、员工手册、岗位 JD；
            4. 用户用“我们公司/我们这边/内部规定/按制度”这类说法问问题，或问题答案依赖某份内部文档而你无法凭通用知识确定。
            回答文档内容时不要编造信息；如果问题和文档、附件都无关，不要调用这个工具，直接回答。
            拿不准是否收录在知识库里时，宁可先检索一次再决定，不要凭通用知识替公司编制度或编数字。`,
      inputSchema: z.object({
        query: z.string().describe("用户的检索关键词/问题，用来在知识库做语义检索"),
        // 上限卡在 5 不是随手写的：topK 直接决定回填给模型的文本量，
        // 模型偶尔会贪心地要 20 条，一次就把上下文预算吃光。
        topK: z.number().int().min(1).max(5).default(3).describe("返回几条匹配片段")
      }),
      // 工具执行回调：模型调用工具时执行这里。返回值会作为 tool-result 进入下一轮上下文
      async execute({ query, topK }) {
        console.log(`🔍 Agent调用知识库检索，query：${query}`)
        // 两个数据源互相独立，必须并行：串行会让检索耗时直接翻倍（知识库是磁盘向量库，附件是内存检索）
        // 第三个参数不传业务 filter（全库检索），第四个参数 userId 是数据隔离——
        // 登录用户只能看到自己的文档和鉴权前的公开旧语料
        const [kbResult, sessionResult] = await Promise.all([
          searchVector(query, topK, undefined, userId),
          searchSessionFiles(sessionId, query, topK)
        ])
        // 打上来源标记，前端据此把引用渲染成"本次附件 / 知识库"两种标签
        const knowledge = kbResult.map(item => ({ ...item, sourceType: 'knowledge' }))
        const attachments = sessionResult.map(item => ({ ...item, sourceType: 'attachment' }))
        let searchResult
        // 合并策略分两种，这是本工具最容易被忽略的设计：
        //   附件意图：附件优先占位，不足的再用知识库补。
        //     否则长期知识库的片段永远压过"用户刚上传的那份文件"，用户会觉得"它根本没看我的文件"。
        //   普通意图：按名次融合排序，谁更相关谁在前。
        //     这里不能直接比较两个源的 score——知识库是融合分、附件是 cosine，量纲不同。
        if (attachments.length && isAttachmentQuery(query, getSessionFiles(sessionId))) {
          searchResult = [...attachments.slice(0, topK), ...knowledge].slice(0, topK)
        } else {
          searchResult = mergeByRank([knowledge, attachments], topK)
        }
        // 空结果也必须是合法返回：让模型明确知道"查了但没有"，而不是让它自由发挥编一个答案
        if (!searchResult.length) return { text: '知识库和本次会话附件中都没有检索到相关内容。请直接告诉用户知识库中没有找到相关内容，不要凭记忆猜测。', sources: [] }
        // 无答案兜底②：弱相关命中的防护。检索永远会返回 topK（哪怕全是噪声），
        // 模型看到"有片段"就容易硬答。分数低于阈值时在工具结果里追加诚实约束——
        // 提示写在工具结果里比写在 system 里更有效：模型正在消费这段内容，注意力在这里。
        // 阈值取 0.2：RRF 归一化后单路命中最高 0.5，低于 0.2 基本只有一路弱命中（噪声）。
        // 可用 RAG_LOW_SCORE 环境变量覆盖。
        // 格式化逻辑抽成 formatRetrievalContext（纯函数，可单测），避免提示词语义靠肉眼检查。
        const LOW_SCORE = Number(process.env.RAG_LOW_SCORE) || DEFAULT_LOW_SCORE
        const { text: retrievalText, scans } = formatRetrievalContext(searchResult, LOW_SCORE)
        // 返回值有两个通道，别混：
        //   text   → 拼成一段话给模型读（模型看不到 sources 结构）
        //   sources → 结构化对象给前端渲染【引用来源】，走 JSON 序列化，不会被转义成字面 \n
        return {
          text: retrievalText,
          // ② 给前端渲染的结构化数据。score 用 Number 包一层保持数字类型
          //   （toFixed 返回字符串，前端拿去做排序/阈值判断会变成字符串比较，'0.9' < '0.85' 这种坑）
          // chunkIndex/fileId 给"查看原文上下文"用：点击引用取前后段，核实 AI 有没有断章取义
          // suspicious 给引用卡片打"含可疑指令"角标：把模型层的防护暴露给用户，人也能复核
          sources: searchResult.map((item, index) => ({
            fileName: item.fileName,
            score: Number(item.score.toFixed(3)),
            content: item.content,
            sourceType: item.sourceType,
            chunkIndex: item.chunkIndex,
            fileId: item.fileId,
            suspicious: scans[index].hit,
            suspiciousTags: scans[index].names
          }))
        }
      }
    }),

    // ---- 场景业务工具：由 scenario-tools 插件注入 ----
    // 为什么不在这里直接写：业务工具（候选人清单、岗位清单、简历评分）属于场景层，
    // 和平台底座（多租户、计费、检索、审批）不是一回事。写在这里的话，
    // 每加一个场景就要改这个近 2900 行的大文件——那是全项目风险最高的地方。
    // 抽成插件后：新增场景 = 新增一个 scenario-tools/<id>.js，index.js 一行不动。
    // 插件契约见 scenario-tools/index.js。
  }

  // ===== 内网 / 离线环境的工具裁剪 =====
  // 天气查询依赖公网 open-meteo（api.open-meteo.com）。客户内网完全不出网时它必然失败，
  // 而失败的代价不只是「查不到天气」：weather.js 的重试策略是两次 3.5 秒超时，
  // 于是模型每轮都要多等 7 秒才拿到失败结论，用户体感就是「内网版 AI 响应特别慢」，
  // 日志里还会堆一屏无意义的超时。
  // WEATHER_ENABLED=0 → 这个工具根本不交给模型，模型看不到就不会尝试，也就不会拖慢。
  // 不设该变量时行为与改造前逐字节一致（工具照常挂上），所以公网形态零影响。
  if (process.env.WEATHER_ENABLED === '0') {
    delete tools.getWeather
  }

  // 生图同理：没配 key 就把工具从模型可见集合里摘掉。
  // 留着它但每次调用都返回"未配置"，模型会反复尝试、白白浪费一轮工具调用，
  // 用户也会看到"生图失败"卡片却不知道为什么。看不到就不会调，最干净。
  if (!String(process.env.IMAGE_GEN_API_KEY || '').trim()) {
    delete tools.generate_image
  }

  // ===== 注入当前场景的业务工具 =====
  // 插件按当前场景（SCENARIO 环境变量，默认 recruitment）加载，只加载一个。
  // 为什么要合并而不是替换：通用工具（时间、计算器、渲染图表、规划、记忆、检索附件）
  // 在任何场景下都要用，业务工具是叠加上去的。
  // 同名冲突以通用工具为准——这是安全边界：通用工具是底座保证一定可用的，
  // 场景插件不应该有能力把它顶掉。
  const scenarioPlugin = loadScenarioPlugin()
  if (scenarioPlugin) {
    const ctx = { userId, sessionId, hooks }
    const bizTools = scenarioPlugin.serverTools(ctx) || {}
    let added = 0
    for (const [name, definition] of Object.entries(bizTools)) {
      if (tools[name]) continue // 同名不覆盖通用工具
      tools[name] = definition
      added++
    }
    if (added) {
      console.log(`[scenario] 已加载场景「${scenarioPlugin.label}」业务工具 ${added} 个：${Object.keys(bizTools).join(', ')}`)
    }
  }

  return tools
}

// ========== 前端工具：定义由浏览器下发，执行也在浏览器 ==========
// 关键点：这里构造的 tool 一律不带 execute。
// AI SDK 的语义是——没有 execute 的工具，模型发出 tool-call 后本轮就结束，
// 把"谁来执行"交给外部；客户端执行完，再通过下一轮 run 把 tool 结果带回来继续生成。
// 这正是浏览器侧 Agent loop 的实现方式（对应前端 App.vue 的 driveAgent）。
function createFrontendTools(definitions, serverTools) {
  const tools = {}
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const name = typeof definition?.name === 'string' ? definition.name.trim() : ''
    // 同名一律以服务端工具优先，这是安全边界而不是代码风格：
    // definitions 来自请求体，属于不可信输入。若允许覆盖，
    // 前端就能下发一个同名 searchKnowledgeBase 把服务端检索能力劫持掉。
    if (!name || serverTools[name] || tools[name]) continue
    // 参数结构来自浏览器运行时，是普通 JSON 对象，没有 zod schema 可用，
    // 所以走 jsonSchema() 适配；缺失时给一个空对象结构，某些 provider 不接受 inputSchema 为空。
    const parameters = definition.parameters && typeof definition.parameters === 'object'
      ? definition.parameters
      : { type: 'object', properties: {} }
    tools[name] = tool({
      description: definition.description || name, // 没写描述就退回工具名，至少让模型有个标识
      inputSchema: jsonSchema(parameters)
      // 这里没有 execute —— 见本节开头，不是漏写
    })
  }
  return tools
}

// ========== 需要人工确认的工具（AG-UI interrupt / resume） ==========
// 同样是"故意不提供 execute"，但动机和前端工具不同：
// 前端工具是"执行方在别处"，审批工具是"执行要等一个人点头"。
//
// 为什么不在 execute 里 await 用户点击：
//   ① 会占住这条 HTTP 长连接，用户不急、去吃饭，连接就一直挂着；
//   ② 用户关页面/刷新，Promise 永远不 resolve，这次 run 变成僵尸；
//   ③ 服务端无法水平扩展（哪个实例拿着这个 Promise？）。
// interrupt/resume 把"等待"变成协议状态：本轮正常结束并返回 interrupt，
// 用户决定后用新请求 resume，服务端因此完全无状态。
const INTERRUPT_PREFIX = 'int_' // interrupt id 由服务端自己生成，用它承载 toolCallId

/**
 * 需要人工确认的工具名单。
 * 从单个字符串改成 Set，是因为审批工具从 1 个变成 2 个之后，三处判断（挂载工具、拦 tool-call、resume 白名单）
 * 都靠这个名字；继续用字符串就得写成 `a || b`，漏掉一处就变成"某个工具绕过了审批直接执行"。
 * 用 Set 之后，加新工具只需要往这里加一行。
 */
const APPROVAL_TOOL_NAMES = new Set(['deleteSessionFile'])

/**
 * 这个工具调用是否需要人工确认。
 *
 * 为什么从"查 Set"升级成函数：MCP 工具是运行时才知道的（配置变了集合就变），
 * 没法在启动时写进静态名单。三处判断（拦截 tool-call、恢复未闭环审批、resume 执行白名单）
 * 必须问同一个入口，否则很容易出现"拦截了但恢复不出来"或"恢复了却绕过了白名单"。
 *
 * 场景审批工具（updateCandidateStatus 等）也不在静态名单里：
 * 它们由 scenario-tools 插件提供，换场景时名字不同，写死就等于把场景焊死在底座。
 * 问插件要当前生效场景的审批工具名单。
 */
function needsApproval(toolName) {
  if (!toolName) return false
  if (APPROVAL_TOOL_NAMES.has(toolName)) return true
  if (isMcpApprovalTool(toolName)) return true
  return getScenarioApprovalToolNames().has(toolName)
}

/**
 * 当前场景提供的审批工具名集合。
 * 插件加载失败时返回空集合——宁可少拦也不能误拦（拦错了会卡住正常对话）。
 * @returns {Set<string>}
 */
function getScenarioApprovalToolNames() {
  const plugin = loadScenarioPlugin()
  if (!plugin || typeof plugin.approvalTools !== 'function') return new Set()
  try {
    return new Set(Object.keys(plugin.approvalTools({ userId: '', sessionId: '' }) || {}))
  } catch {
    return new Set()
  }
}

/**
 * 挂载当前场景提供的 HTTP 路由。
 *
 * 为什么需要：候选人和岗位这类数据接口返回的字段是业务概念（candidateId/status/lastScore），
 * 写死在底座路由里就等于底座必须知道每个场景。插件返回路由定义，底座只负责挂载。
 *
 * 挂载时机在 authRouter 之后，所以插件路由和底座路由享受同样的鉴权中间件。
 * app 显式传入而不是在模块内 require 入口——入口是本模块的调用方，反向依赖会成环。
 * @param {object} app Express 实例
 * @param {{userId?: string}} [ctx]
 */
function registerScenarioRoutes(app, ctx = {}) {
  const plugin = loadScenarioPlugin()
  if (!plugin || typeof plugin.routes !== 'function') return
  let routeList = []
  try {
    routeList = plugin.routes({ userId: ctx.userId || '', sessionId: ctx.sessionId || '' }) || []
  } catch (err) {
    console.error(`[scenario] 插件 ${plugin.id} 路由注册失败：`, err.message)
    return
  }
  // 不写 method 的旧插件仍是 GET，保持契约兼容；新插件可显式声明 DELETE。
  const ALLOWED_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete'])
  for (const route of routeList) {
    if (!route?.path || typeof route.handler !== 'function') continue
    const method = String(route.method || 'get').toLowerCase()
    if (!ALLOWED_METHODS.has(method) || typeof app[method] !== 'function') {
      console.warn(`[scenario] 跳过不支持的场景路由 ${method.toUpperCase()} ${route.path}`)
      continue
    }
    app[method](route.path, route.handler)
    console.log(`[scenario] 已挂载场景路由 ${method.toUpperCase()} ${route.path}`)
  }
}

function createApprovalTools() {
  const tools = {
    deleteSessionFile: tool({
      // 描述里"只有在用户明确要求删除附件时才调用"是第二道闸：
      // 第一道是 interrupt（执行前必暂停），这一道降低误触发概率——删除不可恢复，值得写死。
      description: '删除本次会话中已上传的某个附件。删除不可恢复，调用后会暂停并等待用户确认；只有在用户明确要求删除附件时才调用',
      inputSchema: z.object({
        // 强调"必须是清单里的完整文件名"：模型容易把文件名截断或改写成"简历.pdf"，
        // 到 resume 阶段按名字精确匹配时会找不到文件。
        fileName: z.string().describe('要删除的附件文件名，必须是附件清单里出现的完整文件名')
      })
    })
  }

  // 场景审批工具由插件注入（如招聘场景的 updateCandidateStatus）。
  // 为什么要插件化：审批链路有三处耦合——工具定义、是否需要审批的判断、resume 时的执行逻辑。
  // 三处都写死场景名，就等于底座必须知道每个场景的业务。
  const plugin = loadScenarioPlugin()
  if (plugin && typeof plugin.approvalTools === 'function') {
    const bizApprovals = plugin.approvalTools({ userId: '', sessionId: '' }) || {}
    for (const [name, definition] of Object.entries(bizApprovals)) {
      if (tools[name]) continue // 同名不覆盖底座工具
      tools[name] = definition
    }
  }

  return tools
}

/**
 * 在历史消息里找出某个工具调用的名称与入参，供 resume 时执行审批操作。
 *
 * 为什么需要它：resume 请求只带 interruptId，不带原始入参。
 * 服务端无状态，必须从历史消息里把"当时模型想删哪个文件"重新翻出来。
 * 只扫 assistant 消息，因为 tool-call 只会挂在 assistant 上。
 */
function findToolCall(messages, toolCallId) {
  for (const message of messages || []) {
    if (message?.role !== 'assistant') continue
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      if (call?.id === toolCallId) {
        return {
          name: call.function?.name,
          input: parseToolArguments(call.function?.arguments) // AG-UI 里入参是 JSON 字符串，要解析
        }
      }
    }
  }
  return null
}

/**
 * 中断时展示给用户确认的文案。
 * 按工具分支而不是统一写"是否允许执行该操作"：用户要能一眼看出自己将改变什么，
 * 否则确认框就是一个无脑点"同意"的按钮，审批也就失去了意义。
 */
function approvalMessage({ toolName, input }) {
  if (toolName === 'deleteSessionFile') {
    return `即将删除附件「${input?.fileName || ''}」，删除后不可恢复，是否允许？`
  }
  // 场景审批文案由插件提供（招聘场景的候选人状态变更、合同场景的审查结论确认等）。
  // 底座不该知道每个场景的业务措辞。
  const scenarioPlugin = loadScenarioPlugin()
  if (scenarioPlugin && typeof scenarioPlugin.approvalMessage === 'function') {
    const msg = scenarioPlugin.approvalMessage(input)
    if (msg) return msg
  }
  if (toolName.startsWith('mcp__')) {
    // MCP 工具的入参结构是外部定义的，没法像上面两个那样写死一句话；
    // 直接把参数原样摆出来交给用户判断——审批的意义就在于让人看到"到底要传什么"。
    const info = getMcpToolInfo(toolName)
    const from = info ? `（来自 MCP server「${info.serverName}」的 ${info.toolName}）` : ''
    let argText = ''
    try {
      const json = JSON.stringify(input ?? {}, null, 2)
      // 长参数截断：卡片放不下，也没人会读 1000 行的 JSON；截断处说明去哪看完整值
      argText = json.length > 800 ? `${json.slice(0, 800)}\n…（已截断，完整参数见审计日志）` : json
    } catch {
      argText = String(input ?? '')
    }
    return `即将调用外部工具 ${toolName}${from}\n参数：\n${argText}\n是否允许？`
  }
  return `即将执行 ${toolName}，是否允许？`
}

/**
 * 从消息快照里找出未闭环的审批中断。
 *
 * 闭环判据：审批工具的 tool-call 挂在 assistant 上（function.name 在白名单里），
 * 用户决定（同意/拒绝）后 resume 会往历史补一条 role:'tool' 且 toolCallId 相同的结果消息。
 * 有 call 无结果 = 用户还没决定——刷新/切页会丢掉客户端内存里的 interrupt 状态，
 * 恢复会话时靠这里重建确认卡片，resume 走现有链路，服务端不需要额外存储。
 * 注意：附件类审批恢复后执行会因附件不在而安全失败（服务端返回明确错误），
 * 状态类审批（updateCandidateStatus）不受影响。
 */
function findPendingInterrupts(messages) {
  const resolved = new Set(
    (messages || []).filter(m => m?.role === 'tool' && m.toolCallId).map(m => m.toolCallId)
  )
  const out = []
  for (const message of messages || []) {
    if (message?.role !== 'assistant') continue
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      const toolName = call?.function?.name
      if (!isPendingApprovalCall(toolName)) continue
      if (resolved.has(call.id)) continue // 已闭环：结果消息存在
      const input = parseToolArguments(call.function?.arguments)
      out.push({
        id: `${INTERRUPT_PREFIX}${call.id}`,
        toolCallId: call.id,
        toolName,
        input,
        message: approvalMessage({ toolName, input })
      })
    }
  }
  return out
}

/**
 * 恢复会话时判断"这条 tool-call 是否在等审批"。
 *
 * 比 needsApproval 多一条兜底：MCP 工具的审批标记来自连接时发现的 toolIndex，
 * 而服务刚重启、MCP 还没连上（或外部 server 挂了）时 toolIndex 是空的。
 * 这时如果只查标记，待审批的外部调用会被当成普通调用——快照里又没有对应结果，
 * 用户看到的是一个永远卡在"执行中"、也没有确认按钮的步骤，这一轮就死在那里了。
 * 按前缀兜底宁可多恢复一张确认卡片：用户拒绝/批准都会被服务端安全处理。
 *
 * 注意这里不能直接改 needsApproval：拦截 tool-call 时用的是它，
 * 而 AI SDK 对"有 execute 的工具"也会发 tool-call 事件，前缀兜底会让
 * 已自动执行的只读工具被误记成待审批，凭空多出一个 interrupt。
 */
function isPendingApprovalCall(toolName) {
  if (!toolName) return false
  if (needsApproval(toolName)) return true
  return toolName.startsWith('mcp__') && !getMcpToolInfo(toolName)
}

/**
 * 执行用户已确认的审批工具。
 * 三道校验都不是多余的：resume 的 interruptId 来自客户端，属于不可信输入。
 */
async function executeApprovalTool(toolName, input, sessionId, userId, ctx = {}) {
  if (!needsApproval(toolName)) return `操作失败：未知的审批工具 ${toolName}` // 白名单：防止伪造中断去调别的工具

  // 审计要在"执行之后"记：只有真正跑完才知道结果（成功还是"本次会话没有这个附件"）。
  // 目标对象按工具取不同字段，失败也必须留痕——失败的删除尝试同样是安全事件。
  const audit = (target, ok, output) => recordAudit({
    userId,
    ip: ctx.ip,
    action: `tool.${toolName}`,
    target,
    detail: { ok, output: String(output).slice(0, 300) }
  })

  // MCP 外部工具：参数结构由对方的 server 定义，这里不做逐字段校验（也校验不了），
  // 只把调用交给 mcp-client；它内部已有超时、审计、错误翻译。
  // 注意 context 要带 ip：审批后执行的调用同样属"用户操作"，审计要能追溯到来源。
  if (toolName.startsWith('mcp__')) {
    const info = getMcpToolInfo(toolName)
    const output = await callMcpTool(toolName, input || {}, {
      userId,
      recordAudit: entry => recordAudit({ userId, ip: ctx.ip, ...entry })
    })
    audit(info ? `${info.serverName}/${info.toolName}` : toolName, !String(output).startsWith('执行失败'), output)
    return output
  }

  if (toolName === 'deleteSessionFile') {
    const fileName = String(input?.fileName || '').trim()
    if (!fileName) {
      audit('', false, '缺少文件名')
      return '删除失败：缺少文件名'
    }
    // 只在本会话附件里找：防止构造一个别的会话的文件名来越权删除
    const file = getSessionFiles(sessionId).find(item => item.fileName === fileName)
    if (!file) {
      const msg = `删除失败：本次会话中没有名为「${fileName}」的附件`
      audit(fileName, false, msg)
      return msg
    }
    const ok = deleteSessionFile(sessionId, file.fileId)
    const msg = ok ? `已删除附件：${fileName}` : `删除失败：${fileName}`
    audit(fileName, ok, msg)
    return msg
  }

  // 场景审批工具的执行：交给插件。
  // 为什么走插件而不是在底座写 if/else：审批动作是业务语义（改候选人状态、改合同审批结论），
  // 底座不该知道有哪些场景。每个插件自己实现 executeApproval，返回一句话给用户看。
  const plugin = loadScenarioPlugin()
  if (plugin && typeof plugin.executeApproval === 'function') {
    const bizNames = getScenarioApprovalToolNames()
    if (bizNames.has(toolName)) {
      const result = await plugin.executeApproval({ toolName, input, userId, sessionId })
      const msg = typeof result === 'string' ? result : (result?.message || '')
      audit(String(input?.[Object.keys(input || {})[0]] || ''), result?.ok !== false, msg)
      return msg
    }
  }

  const msg = `不支持的审批操作：${toolName}`
  audit('', false, msg)
  return msg
}

module.exports = {
  formatRetrievalContext,
  scoreTier,
  DEFAULT_LOW_SCORE,
  createTools,
  createFrontendTools,
  createApprovalTools,
  needsApproval,
  approvalMessage,
  findToolCall,
  findPendingInterrupts,
  isPendingApprovalCall,
  executeApprovalTool,
  registerScenarioRoutes,
  INTERRUPT_PREFIX,
  APPROVAL_TOOL_NAMES
}
