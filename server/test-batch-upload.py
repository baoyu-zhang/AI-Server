# -*- coding: utf-8 -*-
import json, subprocess, os, glob
BASE=os.environ.get('BASE_URL','http://127.0.0.1:3199')
D=os.environ.get('TEST_DOCS_DIR','/tmp/batch-upload-test/docs')
UP=os.environ.get('TEST_UPLOAD_DIR','/tmp/batch-upload-test/data/uploads')

def curl(args):
    r=subprocess.run(['curl','-s','-X','POST',args[0]]+args[1:],capture_output=True,text=True)
    return r.stdout

# 登录
login=json.loads(curl([f'{BASE}/api/auth/login','-H','Content-Type: application/json','-d','{"username":"batch_tester","password":"test-pass-123"}']))
H=f'Authorization: Bearer {login["token"]}'
def post(url, files, extra=()):
    args=[f'{BASE}{url}','-H',H]
    for f in files: args += ['-F', f'files=@{D}/{f}']
    for e in extra: args += ['-F', e]
    return curl(args)

passed=failed=0
def check(name, cond, detail=''):
    global passed, failed
    if cond: passed+=1; print(f'  ✓ {name}')
    else: failed+=1; print(f'  ✗ {name}  {detail}')

print('\n=== 1 正常批量 ===')
d=json.loads(post('/api/upload-docs',['甲文档.md','乙文档.md'],['docType=other']))
check('total=2 succeeded=2', d.get('total')==2 and d.get('succeeded')==2, json.dumps(d,ensure_ascii=False))
check('每项有 chunkCount', all(r.get('ok') and isinstance(r.get('chunkCount'),int) for r in d.get('results',[])))

print('\n=== 2 部分失败（损坏 docx 夹在中间）===')
d=json.loads(post('/api/upload-docs',['甲文档.md','坏文件.docx','乙文档.md'],['docType=other']))
check('succeeded=2 failed=1', d.get('succeeded')==2 and d.get('failed')==1, json.dumps(d,ensure_ascii=False))
bad=[r for r in d.get('results',[]) if not r.get('ok')]
check('坏文件带中文错误原因', len(bad)==1 and '解析失败' in bad[0].get('error',''), json.dumps(bad,ensure_ascii=False))
check('坏文件不影响前后两份', [r['ok'] for r in d['results']]==[True,False,True])

print('\n=== 3 格式拒绝（txt 整批 400）===')
before=set(glob.glob(UP+'/*'))
r=subprocess.run(['curl','-s','-w','\n%{http_code}','-X','POST',f'{BASE}/api/upload-docs','-H',H,'-F',f'files=@{D}/不支持.txt','-F','docType=other'],capture_output=True,text=True)
body,code=r.stdout.rsplit('\n',1)
check('HTTP 400', code.strip()=='400', f'{code} {body}')
check('错误文案含不支持的文件类型', '不支持的文件类型' in body, body)

print('\n=== 4 超限文件数（21 个）===')
args=['curl','-s','-w','\n%{http_code}','-X','POST',f'{BASE}/api/upload-docs','-H',H]
for i in range(21): args += ['-F',f'files=@{D}/甲文档.md']
args += ['-F','docType=other']
r=subprocess.run(args,capture_output=True,text=True)
body,code=r.stdout.rsplit('\n',1)
check('HTTP 400', code.strip()=='400', f'{code} {body}')

print('\n=== 5 孤儿文件清理 ===')
# 先记录当前落盘文件，再发一个"第1个合法、第2个非法格式"的请求（fileFilter 整批拒绝）
before=set(os.path.basename(x) for x in glob.glob(UP+'/*') if os.path.isfile(x))
r=subprocess.run(['curl','-s','-X','POST',f'{BASE}/api/upload-docs','-H',H,'-F',f'files=@{D}/甲文档.md','-F',f'files=@{D}/不支持.txt','-F','docType=other'],capture_output=True,text=True)
after=set(os.path.basename(x) for x in glob.glob(UP+'/*') if os.path.isfile(x))
check('整批拒绝后无新增孤儿文件', before==after, f'before={len(before)} after={len(after)} diff={after-before}')

print('\n=== 6 单文件兼容 ===')
r=subprocess.run(['curl','-s','-X','POST',f'{BASE}/api/upload-doc','-H',H,'-F',f'file=@{D}/甲文档.md','-F','docType=other'],capture_output=True,text=True)
d=json.loads(r.stdout)
check('filename+msg 都在', isinstance(d.get('filename'),str) and isinstance(d.get('msg'),str), r.stdout)

print('\n=== 7 覆盖幂等 ===')
def chunks():
    out=subprocess.run(['curl','-s',f'{BASE}/api/documents','-H',H],capture_output=True,text=True).stdout
    docs=json.loads(out)['data']
    for x in docs:
        if x['fileName']=='甲文档.md': return x['chunkCount']
    return None
b=chunks()
post('/api/upload-docs',['甲文档.md'],['docType=other'])
a=chunks()
check('片段数不翻倍', b==a, f'before={b} after={a}')

print(f'\n=== 结果：{passed} 通过 / {failed} 失败 ===')
raise SystemExit(1 if failed else 0)
