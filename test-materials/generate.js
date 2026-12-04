/**
 * 生成 10 份模拟简历 + 1 份员工手册（docx），用于 AI-Server RAG 检索测试
 * 简历画像刻意不同：有命中目标、有部分命中、有完全不命中的
 */
const fs = require('fs');
const path = require('path');
const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType } = require('docx');

const OUT = path.join(__dirname);

// 字体配置（macOS 用 PingFang SC）
const CJK = 'PingFang SC';
const makeRun = (text, opts = {}) => new TextRun({
  text,
  font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK },
  size: opts.size || 22,
  bold: opts.bold || false,
  color: opts.color,
  italics: opts.italics || false,
});

const makeHeading = (text, level = 1) => new Paragraph({
  heading: level === 1 ? HeadingLevel.HEADING_1 : level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3,
  children: [makeRun(text, { bold: true, size: level === 1 ? 32 : level === 2 ? 28 : 24 })],
  spacing: { before: 200, after: 120 },
});

const makePara = (runs, opts = {}) => new Paragraph({
  children: Array.isArray(runs) ? runs : [makeRun(runs)],
  spacing: { after: opts.after || 80 },
  alignment: opts.alignment || AlignmentType.LEFT,
});

// ========== 简历内容（10 份，覆盖不同画像）==========

const RESUMES = [
  // --- 简历 1：全栈 AI 工程师（★★★ 完全命中目标）---
  {
    filename: 'resume-01-全栈AI工程师-张三.docx',
    name: '张三', age: 29, phone: '138****1234', email: 'zhangsan@example.com',
    education: '2017-2021 浙江大学 计算机科学与技术 本科',
    selfIntro: '5年后端 + 3年前端全栈经验，专注 AI Agent 与 RAG 应用开发。主导过两个私有化 AI Agent 平台从 0 到 1 的落地，熟悉 Node.js 后端架构、Vue3 前端、向量检索链路、Function Calling 工具调用等完整技术栈。',
    skills: [
      '后端：Node.js 22 / Express 5 / Koa / Fastify / Python FastAPI',
      '前端：Vue 3.5 / TypeScript 6 / Vite 8 / Pinia 4 / TDesign / React 18',
      'AI：LangChain / AI SDK / Function Calling / Prompt Engineering / RAG 检索增强',
      '数据库：PostgreSQL / pgvector / SQLite / Redis / MongoDB',
      '向量：Vectra / ChromaDB / pgvector / BM25 自研实现',
      '工具：Docker / pm2 / Git / Linux / nginx',
    ],
    experience: [
      {
        company: '某 AI 公司', period: '2023.06 - 至今', role: '全栈 AI 高级工程师',
        items: [
          '主导公司私有化 AI Agent 平台从 0 到 1 开发，后端 64 文件 14479 行，前端 Vue3 + TDesign',
          '设计完整 RAG 链路：自研 BM25 + Vectra 向量 + RRF 融合 + cross-encoder rerank 可选，Golden Set 36 条检索 hit@1=75%, hit@3=95%, MRR=0.850',
          '实现多租户物理分库隔离（AsyncLocalStorage + Proxy），支持 40+ 租户独立运行',
          '解决 SQLite 文件锁导致 pm2 cluster 无法开启的问题，迁移到 PostgreSQL + Redis 后扛住 100 并发',
          '设计 Function Calling + planSteps 规划机制，支持工具失败重试、HITL 中断审批',
        ],
      },
      {
        company: '某互联网公司', period: '2021.07 - 2023.05', role: 'Node.js 后端工程师',
        items: [
          '负责用户中心服务开发，Express + MySQL + Redis，日活 50 万',
          '设计基于 Kafka 的异步消息队列，削峰填谷提升接口稳定性从 99.5% 到 99.99%',
          '编写单元测试 200+ 条，核心模块覆盖率 80%',
        ],
      },
    ],
    projects: [
      { name: '企业知识管理 AI Agent 平台', tech: 'Node.js + Vue3 + PostgreSQL + pgvector', desc: '私有化部署，支持文档智能问答、简历筛选、制度查询，已服务 5 家客户' },
      { name: '智能客服系统', tech: 'Python FastAPI + LangChain + React', desc: '接入 3 家业务线，日均对话 1 万次，意图识别准确率 92%' },
    ],
  },

  // --- 简历 2：纯前端 Vue 工程师（★★ 命中 Vue，没 AI 经验）---
  {
    filename: 'resume-02-纯前端Vue-李四.docx',
    name: '李四', age: 27, phone: '139****5678', email: 'lisi@example.com',
    education: '2018-2022 同济大学 软件工程 本科',
    selfIntro: '5 年 Vue 前端开发经验，精通 Vue3 + TypeScript + Vite 技术栈，做过 3 个大型企业后台管理系统，没有 AI 相关开发经验。',
    skills: [
      'Vue 3 / Vue 2 / TypeScript / Vite / Webpack / Pinia / Vuex',
      'Element Plus / Ant Design Vue / TDesign / Naive UI',
      'Node.js（写过简单的 BFF 层） / Express',
      'HTML5 / CSS3 / SCSS / 响应式布局',
      'WebSocket / SSE / 流式数据处理',
      'Git / Jenkins / Docker（基础使用）',
    ],
    experience: [
      { company: '某电商公司', period: '2022.03 - 至今', role: '前端高级工程师',
        items: ['负责电商中台管理系统前端架构，Vue3 + TypeScript + Vite，代码量 3 万行',
          '设计组件库（20+ 通用组件），提升业务开发效率 40%',
          '优化首屏加载时间从 3.2s 降到 1.1s（代码分割 + 路由懒加载 + CDN）'] },
      { company: '某 SaaS 公司', period: '2020.07 - 2022.02', role: 'Vue 前端工程师',
        items: ['开发 SaaS 产品前端，Vue2 + Element UI', '实现拖拽表单编辑器，支持自定义表单设计'] },
    ],
    projects: [
      { name: '电商中台管理系统', tech: 'Vue3 + TS + Vite + Element Plus', desc: '日活 10 万 +' },
      { name: '低代码表单编辑器', tech: 'Vue3 + dnd-kit', desc: '支持拖拽设计表单，已接入 3 条业务线' },
    ],
  },

  // --- 简历 3：Node 后端工程师（★★ 命中 Node，没 Vue 也没 AI）---
  {
    filename: 'resume-03-Node后端-王五.docx',
    name: '王五', age: 30, phone: '137****9012', email: 'wangwu@example.com',
    education: '2015-2019 北京大学 计算机科学与技术 本科',
    selfIntro: '7 年 Node.js 后端经验，做过高并发网关、微服务改造、数据库优化。前端主要用 HTML + jQuery，没写过 Vue/React。AI 方面只调过 OpenAI API 做过一个简单聊天 Demo。',
    skills: [
      'Node.js / Express / Koa / NestJS / Fastify',
      'PostgreSQL / MySQL / Redis / MongoDB / Elasticsearch',
      'RabbitMQ / Kafka / 消息队列',
      'Docker / Kubernetes / pm2 / Nginx',
      'Jest / Mocha / 单元测试',
      'HTML / jQuery（前端）',
    ],
    experience: [
      { company: '某金融公司', period: '2021.06 - 至今', role: 'Node 后端技术负责人',
        items: ['负责支付网关开发，Express + PostgreSQL + Redis，QPS 峰值 5000',
          '将单体应用拆成 8 个微服务，Kubernetes 部署',
          '主导数据库性能优化，慢查询从 200+ 降到 <10'] },
      { company: '某创业公司', period: '2019.07 - 2021.05', role: 'Node.js 全栈工程师',
        items: ['开发 SaaS 产品，后端 Express + MySQL，前端 jQuery',
          '用 OpenAI API 做过一个内部问答小工具'] },
    ],
    projects: [
      { name: '支付网关', tech: 'Node.js + Express + PostgreSQL + Redis', desc: 'QPS 5000，日交易 100 万笔' },
    ],
  },

  // --- 简历 4：AI 算法工程师（★★ 命中 AI，没全栈也没 Vue）---
  {
    filename: 'resume-04-AI算法-赵六.docx',
    name: '赵六', age: 28, phone: '136****3456', email: 'zhaoliu@example.com',
    education: '2018-2023 上海交通大学 计算机科学 博士',
    selfIntro: 'NLP 算法方向，5 年模型训练与 RAG 优化经验。Python 为主，前端只会 Streamlit/Gradio 做 Demo，不会 Vue/React。',
    skills: [
      'Python / PyTorch / TensorFlow / Hugging Face Transformers',
      'LangChain / LlamaIndex / RAG 检索增强',
      'BGE / bge-reranker / Embedding 模型微调',
      'Pinecone / Weaviate / pgvector / Milvus 向量数据库',
      'FastAPI（写过 API 层）',
      'Streamlit / Gradio（Demo 展示用）',
    ],
    experience: [
      { company: '某 AI 实验室', period: '2023.04 - 至今', role: 'NLP 算法工程师',
        items: ['负责企业知识问答系统的 RAG 模型优化，hit@1 从 65% 提升到 78%',
          '微调 bge-large-zh-v1.5 适配领域语料',
          '用 FastAPI 封装模型推理服务'] },
      { company: '某互联网公司', period: '2022.06 - 2023.03', role: '算法实习生',
        items: ['参与多模态模型训练', '写了 3 篇 NLP 论文'] },
    ],
    projects: [
      { name: '领域知识问答系统', tech: 'Python + LangChain + Pinecone', desc: '领域评测 hit@1=78%' },
    ],
  },

  // --- 简历 5：Java 后端（☆ 完全不命中）---
  {
    filename: 'resume-05-Java后端-孙七.docx',
    name: '孙七', age: 32, phone: '135****7890', email: 'sunqi@example.com',
    education: '2013-2017 复旦大学 软件工程 本科',
    selfIntro: '9 年 Java 后端开发经验，一直做传统金融系统。没接触过 Node.js、Vue、AI 相关技术。',
    skills: ['Java / Spring Boot / Spring Cloud / MyBatis', 'MySQL / Oracle / Redis', 'Kafka / RocketMQ', 'Docker / Kubernetes', '前端：HTML + Thymeleaf'],
    experience: [
      { company: '某银行', period: '2020.03 - 至今', role: 'Java 技术专家',
        items: ['负责核心账务系统，Spring Boot + Oracle，日交易 500 万笔'] },
    ],
  },

  // --- 简历 6：应届毕业生（☆ 完全不命中）---
  {
    filename: 'resume-06-应届生-周八.docx',
    name: '周八', age: 22, phone: '134****2345', email: 'zhouba@example.com',
    education: '2021-2025 华东师范大学 计算机科学 本科（应届）',
    selfIntro: '应届毕业生，只有课程设计和实习经验。',
    skills: ['Java 基础 / C++ 基础', 'MySQL 基础', 'HTML + CSS'],
    experience: [
      { company: '某小公司实习', period: '2024.07 - 2024.12', role: 'Java 实习生',
        items: ['写了一些 CRUD 接口'] },
    ],
  },

  // --- 简历 7：全栈但只有 1 年经验（★ 经验不足）---
  {
    filename: 'resume-07-全栈1年-吴九.docx',
    name: '吴九', age: 24, phone: '133****6789', email: 'wujiu@example.com',
    education: '2020-2024 南京大学 软件工程 本科',
    selfIntro: '毕业 1 年，做过一个完整项目。Vue3 + Express，但没接触过 AI 技术。',
    skills: ['Vue3 / Vite / Pinia', 'Express / Node.js', 'MySQL / SQLite', '没做过 AI / RAG / Agent'],
    experience: [
      { company: '某创业公司', period: '2024.06 - 至今', role: '全栈工程师',
        items: ['开发内部管理系统，Vue3 + Express + SQLite'] },
    ],
  },

  // --- 简历 8：全栈 AI 架构师但没 Vue（★★ 超配 5 年+，但前端是 React）---
  {
    filename: 'resume-08-AI架构师-郑十.docx',
    name: '郑十', age: 35, phone: '132****0123', email: 'zhengshi@example.com',
    education: '2011-2015 清华大学 计算机科学 本科',
    selfIntro: '12 年全栈经验，AI 应用架构师。前端是 React 生态，后端 Node.js + Go。主导过 5 个 AI Agent 平台落地。',
    skills: [
      '架构：微服务 / 分布式系统 / 高并发',
      '前端：React 18 / Next.js / TypeScript / Tailwind',
      '后端：Node.js / Express / Go / gRPC',
      'AI：LangChain / AI SDK / RAG / Agent 架构设计',
      '向量：pgvector / Pinecone / 自研向量库',
      '没做过 Vue 3',
    ],
    experience: [
      { company: '某大厂 AI 部门', period: '2022.01 - 至今', role: 'AI 应用架构师',
        items: ['主导企业 AI 助手平台架构设计，微服务 + pgvector + 多租户',
          '设计 RAG 链路：多路召回 + Cross-Encoder 精排 + Query 改写',
          '50 人团队技术负责人'] },
    ],
  },

  // --- 简历 9：React 前端（☆ 不命中 Vue）---
  {
    filename: 'resume-09-React前端-陈十一.docx',
    name: '陈十一', age: 26, phone: '131****4567', email: 'chen11@example.com',
    education: '2019-2023 武汉大学 软件工程 本科',
    selfIntro: '3 年 React 前端经验，做过两个 SaaS 产品。没接触过 Vue。',
    skills: ['React 18 / Next.js / TypeScript / Redux / Zustand', 'Ant Design / Material UI', 'Node.js（写过 SSR BFF）', '没做过 Vue'],
    experience: [
      { company: '某 SaaS 公司', period: '2023.02 - 至今', role: 'React 前端工程师',
        items: ['开发 SaaS 产品前端，React + Next.js + TypeScript'] },
    ],
  },

  // --- 简历 10：运维工程师（☆ 完全不命中）---
  {
    filename: 'resume-10-运维-刘十二.docx',
    name: '刘十二', age: 28, phone: '130****8901', email: 'liu12@example.com',
    education: '2018-2022 西安交通大学 计算机科学 本科',
    selfIntro: '3 年运维经验，Kubernetes + 监控告警。不写业务代码。',
    skills: ['Kubernetes / Docker / Helm', 'Prometheus / Grafana / ELK', 'Ansible / Terraform', 'Shell / Python（脚本）'],
    experience: [
      { company: '某云公司', period: '2022.07 - 至今', role: 'SRE 工程师',
        items: ['负责 K8s 集群运维，500 台节点', '搭建全链路监控'] },
    ],
  },
];

// ========== 员工手册 ==========

const HANDBOOK = {
  filename: 'handbook-员工手册.docx',
  title: '某某科技有限公司员工手册（2025 版）',
  sections: [
    { heading: '第一章 总则', paras: [
      '1.1 本手册适用于公司全体正式员工、实习生及劳务派遣人员。',
      '1.2 员工入职即视为已阅读并同意遵守本手册所有条款。',
      '1.3 本手册最终解释权归公司人力资源部所有。',
    ]},
    { heading: '第二章 考勤制度', paras: [
      '2.1 工作时间：标准工作日为周一至周五，上午 9:00 至 12:00，下午 13:30 至 18:00。弹性工作制岗位经审批可灵活安排工作时间，但每日工作时长不得少于 8 小时。',
      '2.2 打卡方式：公司采用指纹打卡 + 企业微信定位双重验证。每月允许三次迟到 10 分钟以内，超过部分按事假扣除。',
      '2.3 加班定义：工作日延长工作时间超过 1 小时、休息日工作、法定节假日工作均视为加班。',
      '2.4 加班调休规则：',
      '    - 工作日加班：1.5 倍工时（加班 2 小时可换 3 小时调休）',
      '    - 休息日加班：2 倍工时（加班 1 天可换 2 天调休）',
      '    - 法定节假日加班：3 倍工资，不支持调休',
      '2.5 加班调休有效期为加班发生后 6 个月内，逾期自动作废。',
    ]},
    { heading: '第三章 假期制度', paras: [
      '3.1 年假：',
      '    - 入职满 1 年不满 10 年：每年 5 天带薪年假',
      '    - 入职满 10 年不满 20 年：每年 10 天带薪年假',
      '    - 入职满 20 年以上：每年 15 天带薪年假',
      '    - 年假最低单位为半天，原则上当年必须休完，未休完的年假不折现工资（法定应休未休部分除外）。',
      '3.2 病假：',
      '    - 每月最多允许 2 天无薪病假（需提供三甲医院诊断证明）',
      '    - 试用期员工病假按实际天数发放 80% 基本工资',
      '    - 全年病假累计超过 30 天，公司有权启动医疗期满解除劳动合同流程。',
      '3.3 婚假：3 天带薪婚假（晚婚 7 天，男 25 岁/女 23 岁以上），需提供结婚证。',
      '3.4 产假：女员工 98 天基础产假 + 60 天奖励假（总计 158 天），其中产前可休 15 天。',
      '3.5 陪产假：男员工 15 天带薪陪产假，需提供出生证明。',
      '3.6 丧假：直系亲属（父母、配偶、子女）去世，3 天带薪丧假；祖父母/外祖父母去世，1 天。',
    ]},
    { heading: '第四章 薪资与福利', paras: [
      '4.1 薪资构成：基本工资（70%） + 绩效奖金（20%） + 岗位津贴（10%）。',
      '4.2 发放时间：每月 15 日发放上月薪资，遇节假日提前。',
      '4.3 绩效考核：季度考核一次，A 级（前 10%）绩效奖金 ×1.5，B 级（10-30%）×1.2，C 级（30-70%）×1.0，D 级（后 30%）×0.8，E 级（末位淘汰候选）×0。',
      '4.4 五险一金：公司按员工实际薪资基数缴纳，养老 16% + 医疗 10% + 失业 0.5% + 工伤 0.2% + 公积金 12%（员工个人各缴对应比例）。',
      '4.5 补充福利：年度体检、生日礼品、每月 200 元书报补贴、每年 500 元团建经费。',
    ]},
    { heading: '第五章 报销制度', paras: [
      '5.1 差旅报销标准：',
      '    - 住宿：经理级及以下 500 元/天，总监级 700 元/天，VP 及以上实报实销',
      '    - 餐饮：80 元/天（包干，凭发票报销）',
      '    - 交通：高铁二等座/经济舱（特殊情况需事先报批）',
      '5.2 报销要求：所有费用必须提供正规增值税发票。电子发票需验证真伪。发票日期距离报销日期不得超过 60 天。',
      '5.3 报销流程：企业微信提交报销申请 → 直属领导审批（24 小时内）→ 财务审核（3 个工作日）→ 打款。',
      '5.4 预借差旅费：出差前可预借不超过预计金额 80% 的差旅费，出差结束后 7 天内结清。',
    ]},
    { heading: '第六章 试用期与离职', paras: [
      '6.1 试用期期限：劳动合同期限 1 年以下，试用期不超过 1 个月；1-3 年，不超过 2 个月；3 年以上及无固定期限，不超过 6 个月。',
      '6.2 试用期工资：不低于转正工资的 80%，且不低于当地最低工资标准。',
      '6.3 试用期考核：试用期结束前 10 天进行转正考核，不合格者延长试用期（最多一次）或解除劳动合同。',
      '6.4 离职流程：正式员工提前 30 天书面通知，试用期提前 3 天。办理完工作交接、办公用品归还、保密协议签署后，薪资结算至离职当日。',
      '6.5 竞业限制：离职后 1 年内不得入职与公司有竞争关系的企业，公司按月支付竞业限制补偿金（离职前 12 个月平均工资的 30%）。',
    ]},
    { heading: '第七章 保密与知识产权', paras: [
      '7.1 员工在职期间接触的所有公司商业秘密（包括但不限于技术方案、客户信息、财务数据、产品规划）均属公司机密，不得向任何第三方泄露。',
      '7.2 员工在职期间利用公司资源（时间、设备、数据、技术）做出的所有发明创造、软件代码、文档资料，知识产权均归公司所有。',
      '7.3 员工离职后仍需遵守保密义务，期限为离职后 3 年。',
      '7.4 违反保密义务的，公司有权解除劳动合同并追究法律责任。',
    ]},
    { heading: '第八章 晋升与发展', paras: [
      '8.1 晋升通道：',
      '    - 技术序列：P1 实习 → P2 初级 → P3 中级 → P4 高级 → P5 资深 → P6 专家 → P7 首席',
      '    - 管理序列：M1 组长 → M2 经理 → M3 总监 → M4 VP → M5 CEO',
      '8.2 晋升评估：每年 4 月和 10 月各一次晋升窗口，由部门负责人提名，HRBP 审核，晋升委员会评审。',
      '8.3 外部培训：公司鼓励员工参加外部培训和技术会议，每年每人最高可报销 5000 元培训费（需事先审批）。',
      '8.4 内部培训：公司每月组织至少 2 次内部技术分享会，员工需积极参与。',
    ]},
    { heading: '第九章 附则', paras: [
      '9.1 本手册自发布之日起生效，人力资源部负责每年审核修订一次。',
      '9.2 本手册与国家法律法规冲突的，以法律法规为准。',
      '9.3 员工对本手册有任何疑问，可随时向人力资源部咨询。',
    ]},
  ],
};

// ========== 构建文档 ==========

function buildResume(res) {
  const children = [];
  children.push(makeHeading(res.name, 1));
  children.push(makePara([
    makeRun(`${res.age} 岁 | ${res.phone} | ${res.email}`, { color: '666666', size: 20 }),
  ], { alignment: AlignmentType.CENTER }));
  children.push(makePara(''));

  // 教育
  children.push(makeHeading('教育背景', 2));
  children.push(makePara(res.education));

  // 自我介绍
  children.push(makeHeading('自我介绍', 2));
  children.push(makePara(res.selfIntro));

  // 技能
  children.push(makeHeading('专业技能', 2));
  res.skills.forEach(s => children.push(makePara(`• ${s}`)));

  // 工作经历
  if (res.experience) {
    children.push(makeHeading('工作经历', 2));
    res.experience.forEach(exp => {
      children.push(makePara([
        makeRun(`${exp.company}  |  ${exp.role}  |  ${exp.period}`, { bold: true }),
      ]));
      exp.items.forEach(item => children.push(makePara(`    • ${item}`)));
      children.push(makePara(''));
    });
  }

  // 项目经历
  if (res.projects) {
    children.push(makeHeading('项目经历', 2));
    res.projects.forEach(p => {
      children.push(makePara([makeRun(`${p.name}`, { bold: true })]));
      children.push(makePara(`    技术栈：${p.tech}`));
      children.push(makePara(`    描述：${p.desc}`));
      children.push(makePara(''));
    });
  }

  return new Document({
    styles: {
      default: { document: { run: { font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK }, size: 22 } } },
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 36, bold: true, font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK } },
          paragraph: { spacing: { before: 0, after: 160 }, outlineLevel: 0, keepNext: false, keepLines: false } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 26, bold: true, font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK } },
          paragraph: { spacing: { before: 200, after: 120 }, outlineLevel: 1, keepNext: false, keepLines: false } },
      ],
    },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      children,
    }],
  });
}

function buildHandbook(hb) {
  const children = [];
  children.push(makeHeading(hb.title, 1));
  children.push(makePara([makeRun('某某科技有限公司人力资源部  2025 年 1 月发布', { color: '666666', size: 20 })]));
  children.push(makePara(''));

  hb.sections.forEach(sec => {
    children.push(makeHeading(sec.heading, 2));
    sec.paras.forEach(p => children.push(makePara(p)));
    children.push(makePara(''));
  });

  return new Document({
    styles: {
      default: { document: { run: { font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK }, size: 22 } } },
      paragraphStyles: [
        { id: 'Heading1', name: 'Heading 1', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 36, bold: true, font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK } },
          paragraph: { spacing: { before: 0, after: 200 }, outlineLevel: 0, keepNext: false, keepLines: false } },
        { id: 'Heading2', name: 'Heading 2', basedOn: 'Normal', next: 'Normal', quickFormat: true,
          run: { size: 26, bold: true, font: { ascii: 'Arial', hAnsi: 'Arial', eastAsia: CJK } },
          paragraph: { spacing: { before: 240, after: 120 }, outlineLevel: 1, keepNext: false, keepLines: false } },
      ],
    },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      children,
    }],
  });
}

// ========== 批量生成 ==========

async function main() {
  // 简历
  for (const res of RESUMES) {
    const doc = buildResume(res);
    const buf = await Packer.toBuffer(doc);
    const fp = path.join(OUT, res.filename);
    fs.writeFileSync(fp, buf);
    console.log(`✅ ${res.filename}  (${buf.length} bytes)`);
  }
  // 员工手册
  const hbDoc = buildHandbook(HANDBOOK);
  const hbBuf = await Packer.toBuffer(hbDoc);
  const hbFp = path.join(OUT, HANDBOOK.filename);
  fs.writeFileSync(hbFp, hbBuf);
  console.log(`✅ ${HANDBOOK.filename}  (${hbBuf.length} bytes)`);

  console.log('\n全部完成！共 11 个文件。');
}

main().catch(e => { console.error(e); process.exit(1); });
