'use strict'

/** 种子客户（星河人才）的试点业务数据：3 个岗位 + 6 份候选人简历 */

const jobs = [
  {
    id: 'JOB-001',
    title: '高级前端工程师',
    dept: '技术中心',
    location: '杭州',
    jd: `岗位：高级前端工程师（3 年以上）
硬性要求：
1. 熟练 JavaScript/TypeScript，精通 Vue3 或 React 之一；
2. 有大型 SPA 工程经验，理解组件化、状态管理、构建优化；
3. 熟悉 HTTP、浏览器缓存、跨域与性能优化；
4. 有 Node.js 服务端或工程化工具链经验优先。
加分项：可视化 / AG-UI / SSE 流式交互经验；有团队带领经验。
职责：负责招聘 AI 助手前端架构与核心模块开发，与后端共建流式事件协议。`
  },
  {
    id: 'JOB-002',
    title: 'AI 产品经理',
    dept: '智能产品部',
    location: '杭州 / 远程',
    jd: `岗位：AI 产品经理
硬性要求：
1. 3 年以上 B 端产品经验，独立负责过完整产品从 0 到 1；
2. 理解大模型应用（RAG、Agent、工具调用、Prompt 设计），能与技术用同一套语言沟通；
3. 能输出清晰 PRD、验收标准与指标口径；
4. 有企业服务 / HR SaaS 经验优先。
职责：负责企业知识库助手的产品规划、客户试点与需求收敛。`
  },
  {
    id: 'JOB-003',
    title: '数据分析师',
    dept: '运营中心',
    location: '上海',
    jd: `岗位：数据分析师
硬性要求：
1. 熟练 SQL，能独立完成取数、清洗、建模与可视化；
2. 掌握 Python（pandas / numpy），至少一种 BI 工具；
3. 有 A/B 实验、指标体系搭建经验；
4. 统计学或计算机相关本科及以上。
加分项：有招聘 / HR 数据分析经验。
职责：搭建招聘漏斗指标体系，输出试点客户效果分析。`
  }
]

const candidates = [
  {
    id: 'C-1001', name: '陈昊', jobId: 'JOB-001', years: 5, education: '本科 · 计算机科学',
    skills: ['TypeScript', 'Vue3', 'Node.js', 'SSE', 'Vite'],
    resume: `陈昊，5 年前端开发经验，本科计算机科学。
2021-至今 杭州某科技公司 高级前端工程师：
- 主导企业知识库助手前端重构，基于 Vue3 + TypeScript 搭建组件体系，承接 SSE 流式事件渲染；
- 自研前端工具链（Vite 插件、构建缓存），首屏时间下降 40%；
- 用 Node.js 写过 BFF 聚合层，负责鉴权转发与事件归一化；
- 带 3 人小组完成 AG-UI 事件协议落地。
熟悉 HTTP 缓存、CORS、性能优化。英语 CET-6。`
  },
  {
    id: 'C-1002', name: '林悦', jobId: 'JOB-001', years: 2, education: '大专 · 软件技术',
    skills: ['JavaScript', 'React', 'CSS'],
    resume: `林悦，2 年前端经验，大专软件技术。
2023-至今 某电商公司 前端开发：
- 负责活动页与后台管理页面开发，主要用 React + JavaScript；
- 参与过一次性能优化，做过图片懒加载。
了解 Git 和基础构建工具，未独立负责过大型 SPA 架构。`
  },
  {
    id: 'C-1003', name: '周敏', jobId: 'JOB-002', years: 4, education: '硕士 · 企业管理',
    skills: ['B端产品', 'RAG', 'PRD', '客户试点', 'HR SaaS'],
    resume: `周敏，4 年 B 端产品经验，硕士企业管理。
2022-至今 某企业服务公司 高级产品经理：
- 负责 AI 知识库助手从 0 到 1，主导 RAG 检索链路与 Agent 工具调用设计；
- 输出 PRD、验收标准与效果指标，推动 3 家种子客户试点；
- 此前在 HR SaaS 公司负责招聘管理系统，熟悉简历筛选、面试流程；
- 能直接读懂接口文档，与工程团队共建事件协议。`
  },
  {
    id: 'C-1004', name: '吴迪', jobId: 'JOB-002', years: 3, education: '本科 · 市场营销',
    skills: ['C端产品', '增长', 'Axure'],
    resume: `吴迪，3 年 C 端产品经验，本科市场营销。
- 负责社区产品增长，做过拉新与留存活动；
- 熟悉 Axure 原型与用户调研；
- 对大模型应用有浓厚兴趣，自学过 Prompt，但没有实际落地项目；
- 无 B 端或企业服务经验。`
  },
  {
    id: 'C-1005', name: '赵晴', jobId: 'JOB-003', years: 3, education: '硕士 · 统计学',
    skills: ['SQL', 'Python', 'Tableau', 'A/B 实验', '指标体系'],
    resume: `赵晴，3 年数据分析经验，硕士统计学。
2022-至今 某互联网平台 数据分析师：
- 搭建业务指标体系与看板，熟练 SQL 与 Python（pandas/numpy）；
- 主导 20+ A/B 实验设计，输出显著性分析与策略建议；
- 用 Tableau 做管理层可视化；
- 参与过招聘漏斗分析项目，熟悉简历-面试-Offer 各环节指标。`
  },
  {
    id: 'C-1006', name: '孙磊', jobId: 'JOB-003', years: 1, education: '本科 · 经济学',
    skills: ['Excel', 'SQL基础'],
    resume: `孙磊，1 年运营支持经验，本科经济学。
- 日常用 Excel 做日报，会写简单 SQL 查询；
- 未参与过建模或实验设计；
- 希望转岗数据分析方向。`
  }
]

function buildInitialStore() {
  const now = Date.now()
  return {
    version: 1,
    createdAt: now,
    webhook: null,
    jobs: jobs.map(j => ({ ...j })),
    candidates: candidates.map(c => ({
      ...c,
      status: 'new',
      screening: null,
      decision: null,
      createdAt: now
    })),
    runs: [],
    webhookEvents: [],
    // 仅保存 AI-Server 记忆条目的业务映射；记忆正文与生效状态以 AI-Server 为准。
    memoryRules: []
  }
}

module.exports = { buildInitialStore, jobs, candidates }
