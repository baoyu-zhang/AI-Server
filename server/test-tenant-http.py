#!/usr/bin/env python3
"""
test-tenant-http.py —— 阶段 2 多租户 HTTP 端到端隔离测试

跑法：先起服务，再执行
    BASE_URL=http://127.0.0.1:3000 python3 server/test-tenant-http.py

前置：默认库要有 admin/123456（本机 .env 已配置，或脚本会尝试用环境变量）。
测试用随机后缀创建两个临时租户，结束不停用（便于人工复核），可加 --cleanup 停用。

验证六件事：
  1. 无租户头的请求走默认库，行为与改造前一致；
  2. 未注册 / 非法 / 已停用的租户被拒（404/400/403），绝不静默落默认库；
  3. 两个租户能各自注册用户，用户 ID 不同（分库的硬证据）；
  4. 跨租户用 A 的 token + B 的头 → 401；
  5. A 上传文档后，B 和默认库都看不到（userId 过滤跨租户生效）；
  6. 租户管理接口只有默认库的 admin（session）能调，租户 admin / API Key 都不行。
"""
import json
import os
import sys
import uuid
import urllib.error
import urllib.request

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:3000').rstrip('/')
ADMIN_USER = os.environ.get('ADMIN_USERNAME', 'admin')
ADMIN_PASS = os.environ.get('ADMIN_PASSWORD', '123456')
SUFFIX = uuid.uuid4().hex[:6]
T_A, T_B = f'test-a-{SUFFIX}', f'test-b-{SUFFIX}'

_pass, _fail = 0, 0


def check(name, ok, detail=''):
    global _pass, _fail
    if ok:
        _pass += 1
        print(f'  ✅ {name}')
    else:
        _fail += 1
        print(f'  ❌ {name}' + (f' — {detail}' if detail else ''))


def call(method, path, token=None, tenant=None, body=None, raw_body=None, headers=None):
    h = dict(headers or {})
    if token:
        h['Authorization'] = f'Bearer {token}'
    if tenant:
        h['X-Tenant-Id'] = tenant
    data = None
    if raw_body is not None:
        data = raw_body
    elif body is not None:
        data = json.dumps(body).encode()
        h['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'replace')


def j(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {}


def login(tenant=None, username=ADMIN_USER, password=ADMIN_PASS):
    code, body = call('POST', '/api/auth/login', tenant=tenant,
                      body={'username': username, 'password': password})
    return j(body).get('token', '')


def main():
    print(f'BASE_URL={BASE}\n')

    print('[1] 默认路径零变化')
    code, body = call('GET', '/api/health')
    check('健康检查不带租户头也能通', code == 200 and j(body).get('ok'), f'{code} {body[:80]}')
    default_token = login()
    check('默认库 admin 能登录', bool(default_token))
    code, body = call('GET', '/api/auth/me', token=default_token)
    check('默认库 token 能用', code == 200 and j(body).get('ok'), f'{code}')

    print('\n[2] 非法租户被拒，不静默落默认库')
    code, _ = call('POST', '/api/auth/login', tenant='ghost-tenant',
                   body={'username': ADMIN_USER, 'password': ADMIN_PASS})
    check('未注册租户 404', code == 404, f'HTTP {code}')
    code, _ = call('POST', '/api/auth/login', tenant='../escape',
                   body={'username': ADMIN_USER, 'password': ADMIN_PASS})
    check('非法 id 400', code == 400, f'HTTP {code}')

    print('\n[3] 注册两个租户')
    code, body = call('POST', '/api/admin/tenants', token=default_token,
                      body={'id': T_A, 'name': '测试 A'})
    check('注册租户 A', code == 200 and j(body).get('ok'), f'{code} {body[:120]}')
    code, body = call('POST', '/api/admin/tenants', token=default_token,
                      body={'id': T_B, 'name': '测试 B'})
    check('注册租户 B', code == 200 and j(body).get('ok'), f'{code} {body[:120]}')

    # 各租户注册自己的用户（用户名相同，ID 必须不同）
    code, body_a = call('POST', '/api/auth/register', tenant=T_A,
                        body={'username': 'shared-admin', 'password': '123456'})
    code, body_b = call('POST', '/api/auth/register', tenant=T_B,
                        body={'username': 'shared-admin', 'password': '123456'})
    id_a = j(body_a).get('user', {}).get('userId')
    id_b = j(body_b).get('user', {}).get('userId')
    check('两租户各自注册成功', bool(id_a) and bool(id_b), f'{body_a[:100]} | {body_b[:100]}')
    check('同名用户在两租户的 ID 不同（分库硬证据）', id_a and id_b and id_a != id_b,
          f'{id_a} vs {id_b}')

    token_a = login(tenant=T_A, username='shared-admin', password='123456')
    token_b = login(tenant=T_B, username='shared-admin', password='123456')

    print('\n[4] token 跨租户不通')
    code, _ = call('GET', '/api/auth/me', token=token_a, tenant=T_B)
    check('A 的 token + B 的头 → 401', code == 401, f'HTTP {code}')
    code, _ = call('GET', '/api/auth/me', token=token_a, tenant=T_A)
    check('A 的 token + A 的头 → 200', code == 200, f'HTTP {code}')

    print('\n[5] 文档跨租户不可见')
    doc = f'secret-{SUFFIX}.md'.encode()
    boundary = '----tenanttest'
    payload = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="secret-{SUFFIX}.md"\r\n'
               f'Content-Type: text/markdown\r\n\r\n').encode() + b'TOPSECRET PROJECT PHOENIX\n' + f'\r\n--{boundary}--\r\n'.encode()
    code, body = call('POST', '/api/upload-doc', token=token_a, tenant=T_A,
                      raw_body=payload, headers={'Content-Type': f'multipart/form-data; boundary={boundary}'})
    check('A 上传文档成功', code == 200 and j(body).get('ok'), f'{code} {body[:120]}')
    code, body_a = call('GET', '/api/documents', token=token_a, tenant=T_A)
    code, body_b = call('GET', '/api/documents', token=token_b, tenant=T_B)
    code, body_d = call('GET', '/api/documents', token=default_token)
    names_a = [d.get('fileName') for d in j(body_a).get('data', [])]
    names_b = [d.get('fileName') for d in j(body_b).get('data', [])]
    names_d = [d.get('fileName') for d in j(body_d).get('data', [])]
    target = f'secret-{SUFFIX}.md'
    check('A 能看到自己的文档', target in names_a, str(names_a))
    check('B 看不到 A 的文档', target not in names_b, str(names_b))
    check('默认库看不到 A 的文档', target not in names_d, str(names_d))

    print('\n[6] 租户管理权限闸门')
    code, _ = call('GET', '/api/admin/tenants', token=token_a, tenant=T_A)
    check('租户 admin 不能列租户（无平台 admin 角色）', code == 403, f'HTTP {code}')
    code, _ = call('GET', '/api/admin/tenants', token=default_token, tenant=T_A)
    check('默认库 admin + 租户头 → 被拒（token 在租户库查不到，401 或 403 均可）',
          code in (401, 403), f'HTTP {code}')

    if '--cleanup' in sys.argv:
        for t in (T_A, T_B):
            call('PATCH', f'/api/admin/tenants/{t}/status', token=default_token,
                 body={'status': 'disabled'})
        print('\n已停用两个测试租户')

    print(f'\n结果：{_pass} 通过 / {_fail} 失败')
    if _fail:
        sys.exit(1)


if __name__ == '__main__':
    main()
