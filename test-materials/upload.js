/**
 * 批量上传 10 份简历 + 1 份员工手册到 AI-Server 知识库
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const BASE = 'http://localhost:3000';
const MATERIALS = path.join(__dirname);

function postForm(endpoint, fields, filePath) {
  return new Promise((resolve, reject) => {
    const boundary = '----FormBoundary' + Date.now();
    const parts = [];

    // 普通字段
    for (const [key, value] of Object.entries(fields)) {
      parts.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`)
      );
    }

    // 文件字段
    const fileStat = fs.statSync(filePath);
    const fileBuf = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n`)
    );
    parts.push(fileBuf);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

    const body = Buffer.concat(parts);

    // 先拿 token
    const loginReq = http.request(BASE + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify({ username: 'admin', password: '123456' })) }
    }, (loginRes) => {
      let loginData = '';
      loginRes.on('data', c => loginData += c);
      loginRes.on('end', () => {
        const token = JSON.parse(loginData).token;

        const req = http.request(BASE + endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
            'Authorization': 'Bearer ' + token
          }
        }, (res) => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            try { resolve(JSON.parse(data)); }
            catch { resolve({ raw: data }); }
          });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
      });
    });
    loginReq.on('error', reject);
    loginReq.write(JSON.stringify({ username: 'admin', password: '123456' }));
    loginReq.end();
  });
}

const RESUMES = [
  { file: 'resume-01-全栈AI工程师-张三.docx', cand: 'cand-001', name: '张三' },
  { file: 'resume-02-纯前端Vue-李四.docx', cand: 'cand-002', name: '李四' },
  { file: 'resume-03-Node后端-王五.docx', cand: 'cand-003', name: '王五' },
  { file: 'resume-04-AI算法-赵六.docx', cand: 'cand-004', name: '赵六' },
  { file: 'resume-05-Java后端-孙七.docx', cand: 'cand-005', name: '孙七' },
  { file: 'resume-06-应届生-周八.docx', cand: 'cand-006', name: '周八' },
  { file: 'resume-07-全栈1年-吴九.docx', cand: 'cand-007', name: '吴九' },
  { file: 'resume-08-AI架构师-郑十.docx', cand: 'cand-008', name: '郑十' },
  { file: 'resume-09-React前端-陈十一.docx', cand: 'cand-009', name: '陈十一' },
  { file: 'resume-10-运维-刘十二.docx', cand: 'cand-010', name: '刘十二' },
];

async function main() {
  // 等 embedding worker 可能需要预热
  for (const r of RESUMES) {
    console.log(`上传简历 ${r.name} (${r.cand})...`);
    const res = await postForm('/api/upload-doc', {
      docType: 'resume',
      candidateId: r.cand,
    }, path.join(MATERIALS, r.file));

    if (res.ok) {
      console.log(`  ✅ ${res.msg}`);
    } else {
      console.log(`  ❌ ${res.error || JSON.stringify(res)}`);
    }
  }

  console.log('\n上传员工手册...');
  const hb = await postForm('/api/upload-doc', {
    docType: 'policy',
  }, path.join(MATERIALS, 'handbook-员工手册.docx'));
  if (hb.ok) {
    console.log(`  ✅ ${hb.msg}`);
  } else {
    console.log(`  ❌ ${hb.error}`);
  }

  console.log('\n全部完成！');
}

main().catch(e => console.error('❌ 脚本失败：', e.message));
