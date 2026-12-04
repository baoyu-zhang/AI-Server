#!/usr/bin/env node
'use strict'
/**
 * 生成自包含的离线盲测页 blind-screen.html。
 * 数据从 pilot-screening-set.json 内联进 HTML，双击即可打开，不需要服务器。
 * 关键：只内联简历与岗位，答案字段（expectedTier/expectedVerdict/rationale）一律剥离。
 */
const fs = require('node:fs')
const path = require('node:path')

const DATA_DIR = path.join(__dirname, 'data')
const SET_FILE = path.join(DATA_DIR, 'pilot-screening-set.json')
const OUT_FILE = path.join(__dirname, 'blind-screen.html')

const set = JSON.parse(fs.readFileSync(SET_FILE, 'utf8'))
const payload = {
  job: { id: set.job.id, title: set.job.title, jd: set.job.jd },
  candidates: set.candidates.map(c => ({
    id: c.id, name: c.name, years: c.years, education: c.education,
    skills: c.skills, resume: c.resume
  }))
}

// 断言：答案字段绝不进入盲测页
const serialized = JSON.stringify(payload)
for (const key of ['expectedTier', 'expectedVerdict', 'rationale']) {
  if (serialized.includes(key)) throw new Error(`答案字段 ${key} 泄漏到盲测页，已中止`)
}

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>简历初筛 · 人工独立盲测</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#f5f6f8;color:#1f2329;line-height:1.6;font-size:14px}
.wrap{max-width:1080px;margin:0 auto;padding:20px}
h1{font-size:20px;font-weight:600;margin-bottom:4px}
h2{font-size:16px;font-weight:600;margin:0 0 8px}
.sub{color:#646a73;font-size:13px;margin-bottom:16px}
.card{background:#fff;border:1px solid #e5e6eb;border-radius:10px;padding:18px;margin-bottom:16px}
.jd{white-space:pre-wrap;background:#f7f8fa;border:1px solid #e5e6eb;border-radius:6px;padding:14px;font-size:13px;line-height:1.75}
.jd-toggle{cursor:pointer;color:#1456f0;font-size:13px;background:none;border:none;padding:0}
.bar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.progress{flex:1;min-width:160px;height:8px;background:#e5e6eb;border-radius:4px;overflow:hidden}
.progress>i{display:block;height:100%;background:#1456f0;width:0;transition:width .2s}
.btn{border:1px solid #dee0e3;background:#fff;border-radius:6px;padding:8px 14px;cursor:pointer;font-size:13px;color:#1f2329}
.btn:hover{border-color:#1456f0;color:#1456f0}
.btn-primary{background:#1456f0;color:#fff;border-color:#1456f0}
.btn-primary:hover{background:#0f47cc;color:#fff}
.row{display:flex;gap:16px;align-items:flex-start}
.left{width:220px;flex-shrink:0}
.right{flex:1;min-width:0}
.cand{padding:12px;border:1px solid #e5e6eb;border-radius:6px;margin-bottom:8px;cursor:pointer;background:#fff}
.cand:hover{border-color:#1456f0}
.cand.done{background:#f0f7ff;border-color:#1456f0}
.cand .nm{font-weight:600}
.cand .meta{color:#646a73;font-size:12px;margin-top:2px}
.cand .tag{float:right;font-size:12px;padding:1px 7px;border-radius:10px}
.tag-a{background:#e8f7ee;color:#1a7f37}.tag-h{background:#fff4e0;color:#a85c00}.tag-r{background:#fdecec;color:#c0392b}
.resume{white-space:pre-wrap;background:#fafbfc;border:1px solid #e5e6eb;border-radius:6px;padding:14px;font-size:13px;line-height:1.8;max-height:520px;overflow:auto}
.info{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px}
.info>div{background:#f7f8fa;border-radius:6px;padding:8px 10px}
.info .k{font-size:12px;color:#646a73}
.info .v{font-size:13px;font-weight:500;margin-top:2px}
.verdict{display:flex;gap:8px;margin:14px 0}
.verdict button{flex:1;padding:10px;font-size:14px;font-weight:500}
.verdict .a.sel{background:#e8f7ee;border-color:#1a7f37;color:#1a7f37}
.verdict .h.sel{background:#fff4e0;border-color:#a85c00;color:#a85c00}
.verdict .r.sel{background:#fdecec;border-color:#c0392b;color:#c0392b}
textarea{width:100%;min-height:72px;border:1px solid #dee0e3;border-radius:6px;padding:10px;font-family:inherit;font-size:13px;resize:vertical}
.hint{color:#8f959e;font-size:12px;margin-top:6px}
.hidden{display:none}
.empty{padding:40px;text-align:center;color:#8f959e}
.export{position:sticky;bottom:0;background:#fff;border-top:1px solid #e5e6eb;padding:12px 0;margin-top:16px;display:flex;justify-content:space-between;align-items:center}
</style>
</head>
<body>
<div class="wrap">
  <h1>简历初筛 · 人工独立盲测</h1>
  <div class="sub">阶段一：不借助任何 AI 辅助，仅依据岗位要求与简历原文做判断。判断结果保存在本机浏览器，不会上传。</div>

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <h2>岗位要求 · <span id="jobTitle"></span></h2>
      <button class="jd-toggle" id="jdToggle">收起</button>
    </div>
    <div class="jd" id="jdBox"></div>
  </div>

  <div class="bar">
    <span>进度 <b id="doneCount">0</b> / 30</span>
    <div class="progress"><i id="progressBar"></i></div>
    <button class="btn" id="resetBtn">清空重做</button>
    <button class="btn btn-primary" id="exportBtn">导出结果 CSV</button>
  </div>

  <div class="row">
    <div class="card left">
      <h2>候选人</h2>
      <div id="candList"></div>
    </div>
    <div class="card right" id="detailBox">
      <div class="empty">从左侧选一位候选人开始</div>
    </div>
  </div>

  <div class="export">
    <span class="hint" id="saveHint">判断自动保存在本机浏览器</span>
    <span class="hint">全部完成后点「导出结果 CSV」交给主持人</span>
  </div>
</div>

<script>
const DATA = ${JSON.stringify(payload)};
const KEY = 'blind-screen-v1';
let state = JSON.parse(localStorage.getItem(KEY) || '{}');
let current = null;
let jdOpen = true;

document.getElementById('jobTitle').textContent = DATA.job.title;
document.getElementById('jdBox').textContent = DATA.job.jd;

function save(){ localStorage.setItem(KEY, JSON.stringify(state)); document.getElementById('saveHint').textContent='已保存 ' + new Date().toLocaleTimeString('zh-CN'); }
function verdictTag(v){ return v==='advance'?'<span class="tag tag-a">进面试</span>':v==='hold'?'<span class="tag tag-h">待定</span>':v==='reject'?'<span class="tag tag-r">淘汰</span>':''; }
function renderList(){
  document.getElementById('candList').innerHTML = DATA.candidates.map(c=>{
    const s=state[c.id];
    return '<div class="cand '+(s?'done':'')+'" data-id="'+c.id+'"><span class="nm">'+c.name+'</span>'+verdictTag(s?.verdict)+'<div class="meta">'+c.id+' · '+c.years+' 年 · '+c.education+'</div></div>';
  }).join('');
  const n=Object.values(state).filter(s=>s.verdict).length;
  document.getElementById('doneCount').textContent=n;
  document.getElementById('progressBar').style.width=(n/DATA.candidates.length*100)+'%';
}
function renderDetail(){
  const c=DATA.candidates.find(x=>x.id===current);
  if(!c) return;
  const s=state[c.id]||{};
  document.getElementById('detailBox').innerHTML=
    '<h2>'+c.name+' · '+c.id+'</h2>'+
    '<div class="info"><div><div class="k">工作年限</div><div class="v">'+c.years+' 年</div></div>'+
    '<div><div class="k">学历</div><div class="v">'+c.education+'</div></div>'+
    '<div><div class="k">技能标签</div><div class="v">'+c.skills.join('、')+'</div></div></div>'+
    '<div class="resume">'+c.resume+'</div>'+
    '<div class="verdict">'+
      '<button class="a '+(s.verdict==='advance'?'sel':'')+'" data-v="advance">进面试</button>'+
      '<button class="h '+(s.verdict==='hold'?'sel':'')+'" data-v="hold">待定</button>'+
      '<button class="r '+(s.verdict==='reject'?'sel':'')+'" data-v="reject">淘汰</button>'+
    '</div>'+
    '<textarea id="reasonBox" placeholder="一句话理由（必填）">'+ (s.reason||'') +'</textarea>'+
    '<div class="hint">只依据岗位要求和简历原文判断；不确定的选「待定」并写明疑点。</div>';
}
document.getElementById('candList').addEventListener('click',e=>{
  const el=e.target.closest('.cand'); if(!el) return;
  if(current && document.getElementById('reasonBox') && (state[current]?.reason||'')!==document.getElementById('reasonBox').value){ state[current]=state[current]||{}; state[current].reason=document.getElementById('reasonBox').value; save(); }
  current=el.dataset.id; renderDetail(); renderList();
});
document.getElementById('detailBox').addEventListener('click',e=>{
  const b=e.target.closest('[data-v]'); if(!b) return;
  if(!current) return;
  const reason=document.getElementById('reasonBox')?.value.trim();
  if(!reason){ alert('请填一句话理由再选判定'); return; }
  state[current]={verdict:b.dataset.v,reason,at:Date.now()};
  save(); renderDetail(); renderList();
});
document.getElementById('detailBox').addEventListener('input',e=>{
  if(e.target.id==='reasonBox' && current){ state[current]=state[current]||{}; state[current].reason=e.target.value; save(); }
});
document.getElementById('jdToggle').addEventListener('click',e=>{
  jdOpen=!jdOpen; document.getElementById('jdBox').classList.toggle('hidden',!jdOpen); e.target.textContent=jdOpen?'收起':'展开';
});
document.getElementById('resetBtn').addEventListener('click',()=>{
  if(!confirm('清空全部人工判断？此操作不可撤销。')) return;
  state={}; current=null; save(); renderList(); document.getElementById('detailBox').innerHTML='<div class="empty">从左侧选一位候选人开始</div>';
});
document.getElementById('exportBtn').addEventListener('click',()=>{
  const miss=DATA.candidates.filter(c=>!state[c.id]?.verdict);
  if(miss.length){ alert('还有 '+miss.length+' 人未判定：'+miss.slice(0,5).map(c=>c.name).join('、')+(miss.length>5?'…':'')); return; }
  const cell=v=>'"'+String(v??'').replace(/"/g,'""')+'"';
  const lines=['候选人ID,姓名,人工判定,理由,判定时点'];
  DATA.candidates.forEach(c=>{ const s=state[c.id]; lines.push([c.id,c.name,s.verdict,s.reason,new Date(s.at||Date.now()).toLocaleString('zh-CN')].map(cell).join(',')); });
  const blob=new Blob(['\\ufeff'+lines.join('\\n')],{type:'text/csv;charset=utf-8'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='人工盲测结果.csv'; a.click();
  URL.revokeObjectURL(a.href);
});
renderList();
</script>
</body>
</html>
`

fs.writeFileSync(OUT_FILE, html, 'utf8')
console.log(`已生成: ${OUT_FILE}`)
console.log(`岗位: ${payload.job.title} | 候选人: ${payload.candidates.length}`)
console.log('答案字段已剥离，双击 HTML 即可离线使用')
