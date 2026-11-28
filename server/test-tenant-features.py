#!/usr/bin/env python3
"""
test-tenant-features.py —— 租户运营三件套端到端测试：用量报表 / 导出 / 删除 / 模型白名单 / 自带 Key

跑法：先起隔离实例（无需真实模型 Key——白名单闸门在调用模型之前），再执行
    BASE_URL=http://127.0.0.1:3199 ADMIN_USERNAME=admin ADMIN_PASSWORD=<强口令> \
      APP_DATA_DIR=<实例的数据目录> python3 server/test-tenant-features.py

前置：默认库 admin 由 ADMIN_USERNAME/ADMIN_PASSWORD 播种。
用量种子直接写进租户库的 model_usage 表（python3 内置 sqlite3）。

覆盖：
  1. 模型白名单：设置后租户用户 /api/models 只见白名单内模型；
  2. /agui 传白名单外模型 → 400 且 available 限定在白名单内（前端绕过也拿不到）；
  3. /v1 传白名单外模型 → 400 OpenAI 风格错误码 model_not_allowed；
  4. 清除白名单后恢复全量；默认租户不受其他租户白名单影响（零回归）；
  5. 自带 Key：设置后列表 hasProviderKey=true 且响应不回明文/密文；
  6. 用量总览 /usage：种子 token 数在对应租户行精确出现，租户间不串账；
  7. 单租户明细 /:id/usage：byModel 拆分正确；
  8. 导出 /:id/export：SQLite 快照可直接打开（魔数校验 + sqlite3 连接成功）；
  9. 删除 /:id：无 confirm 拒绝；带 confirm 后注册表移除、目录改名 .deleted-*、
     后续管理接口 404；默认租户拒绝删除。
"""
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:3000').rstrip('/')
ADMIN_USER = os.environ.get('ADMIN_USERNAME', 'admin')
ADMIN_PASS = os.environ.get('ADMIN_PASSWORD', '123456')
APP_DATA_DIR = os.environ.get('APP_DATA_DIR', '')
SUFFIX = uuid.uuid4().hex[:6]
T_WL = f'wl-{SUFFIX}'       # 白名单 + 自带 Key
T_USAGE = f'usage-{SUFFIX}' # 用量报表 + 导出
T_DEL = f'del-{SUFFIX}'     # 删除
CODE = 'invite-code-7777'
ALLOWED = ['deepseek-chat']

_pass, _fail = 0, 0


def check(name, ok, detail=''):
    global _pass, _fail
    if ok:
        _pass += 1
        print(f'  ✅ {name}')
    else:
        _fail += 1
        print(f'  ❌ {name}' + (f' — {detail}' if detail else ''))


def call(method, path, token=None, tenant=None, body=None, raw=False):
    h = {}
    if token:
        h['Authorization'] = f'Bearer {token}'
    if tenant:
        h['X-Tenant-Id'] = tenant
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        h['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=data, headers=h, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw_bytes = r.read()
    except urllib.error.HTTPError as e:
        raw_bytes = e.read()
        try:
            return e.code, json.loads(raw_bytes.decode('utf-8', 'replace'))
        except Exception:
            return e.code, {}
    if raw:
        return 200, raw_bytes
    try:
        return 200, json.loads(raw_bytes.decode('utf-8', 'replace'))
    except Exception:
        return 200, {}


def register(tenant_id, username, invite=None):
    body = {'username': username, 'password': 'Test123456'}
    if invite:
        body['inviteCode'] = invite
    return call('POST', '/api/auth/register', tenant=tenant_id, body=body)


def tenant_db_path(tenant_id):
    return os.path.join(APP_DATA_DIR, 'tenants', tenant_id, 'app.db')


def seed_usage(tenant_id, total_tokens, model='test-model'):
    conn = sqlite3.connect(tenant_db_path(tenant_id))
    try:
        conn.execute(
            'INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens,'
            ' output_tokens, total_tokens, steps, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            (f't-seed-{SUFFIX}', f'r-seed-{SUFFIX}', 'seed-user', model,
             total_tokens, 0, total_tokens, 0, int(time.time() * 1000))
        )
        conn.commit()
    finally:
        conn.close()


def main():
    if not APP_DATA_DIR:
        print('缺少 APP_DATA_DIR 环境变量')
        sys.exit(2)

    code, body = call('POST', '/api/auth/login',
                      body={'username': ADMIN_USER, 'password': ADMIN_PASS})
    if code != 200 or not body.get('token'):
        print(f'默认库 admin 登录失败（HTTP {code}）')
        sys.exit(2)
    admin_token = body['token']

    # ===== 1) 三个测试租户 =====
    for tid, name in [(T_WL, '白名单测试'), (T_USAGE, '用量测试'), (T_DEL, '删除测试')]:
        code, body = call('POST', '/api/admin/tenants', token=admin_token,
                          body={'id': tid, 'name': name, 'inviteCode': CODE})
        check(f'创建租户 {tid}', code == 200 and body.get('inviteCode') == CODE, f'HTTP {code}')
    # 各注册一个用户（顺带触发租户库创建，给种子用量做准备）
    ok_wl = register(T_WL, 'owner', CODE)
    check('白名单租户注册首用户 admin', ok_wl[0] == 200 and ok_wl[1].get('user', {}).get('role') == 'admin')
    check('自带 Key 用量租户注册首用户', register(T_USAGE, 'owner', CODE)[0] == 200)
    check('删除用租户注册首用户', register(T_DEL, 'owner', CODE)[0] == 200)

    wl_token_code, wl_login = call('POST', '/api/auth/login', tenant=T_WL,
                                   body={'username': 'owner', 'password': 'Test123456'})
    wl_token = wl_login.get('token', '')

    # ===== 2) 模型白名单 =====
    print('\n—— 模型白名单 ——')
    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/models', token=admin_token,
                      body={'allowedModels': ALLOWED})
    check('设置白名单成功', code == 200 and body.get('tenant', {}).get('allowedModels') == ALLOWED,
          f'HTTP {code} {body}')
    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/models', token=admin_token,
                      body={'allowedModels': ['no-such-model']})
    check('白名单含未知模型被 400 拒绝', code == 400, f'HTTP {code}')
    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/models', token=wl_token, tenant=T_WL,
                      body={'allowedModels': []})
    check('租户内非平台 admin 不能改白名单（403）', code == 403, f'HTTP {code}')

    code, body = call('GET', '/api/models', token=wl_token, tenant=T_WL)
    ids = [m['id'] for m in body.get('data', [])]
    check('租户用户 /api/models 只见白名单模型', code == 200 and ids == ALLOWED, f'{ids}')
    code, body = call('GET', '/api/models', token=admin_token)
    ids_default = [m['id'] for m in body.get('data', [])]
    check('默认租户不受影响（全量模型）', code == 200 and len(ids_default) >= 3, f'{len(ids_default)} 个')

    code, body = call('POST', '/agui', token=wl_token, tenant=T_WL,
                      body={'messages': [{'role': 'user', 'content': 'hi'}], 'model': 'deepseek-reasoner'})
    check('/agui 白名单外模型 400', code == 400 and '未开通' in str(body.get('error', '')), f'HTTP {code} {body}')
    check('/agui 错误里 available 限定白名单', body.get('available') == ALLOWED, str(body.get('available')))
    code, body = call('POST', '/v1/chat/completions', token=wl_token, tenant=T_WL,
                      body={'model': 'deepseek-reasoner', 'messages': [{'role': 'user', 'content': 'hi'}]})
    err = body.get('error', {})
    check('/v1 白名单外模型 400', code == 400 and err.get('code') == 'model_not_allowed',
          f'HTTP {code} {json.dumps(err, ensure_ascii=False)[:120]}')
    check('/v1 错误是 OpenAI 风格 type', err.get('type') == 'invalid_request_error', str(err.get('type')))

    code, body = call('POST', '/agui', token=wl_token, tenant=T_WL,
                      body={'messages': [{'role': 'user', 'content': 'hi'}], 'model': 'deepseek-chat'})
    check('/agui 白名单内模型不再被白名单拦截（进入后续流程，无 DEEPSEEK_API_KEY 时报模型层错误）',
          not (code == 400 and '未开通' in str(body.get('error', ''))),
          f'HTTP {code} {str(body)[:120]}')

    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/models', token=admin_token,
                      body={'allowedModels': []})
    check('清除白名单恢复全量', code == 200 and 'allowedModels' not in body.get('tenant', {}))
    code, body = call('GET', '/api/models', token=wl_token, tenant=T_WL)
    check('清除后租户用户看到全量模型', code == 200 and len(body.get('data', [])) >= 3)

    # ===== 3) 自带 Key =====
    print('\n—— 自带 Key（BYOK）——')
    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/provider-key', token=admin_token,
                      body={'apiKey': 'sk-tenant-own-key-xyz'})
    check('设置自带 Key 成功', code == 200 and body.get('hasKey') is True, f'HTTP {code} {body}')
    check('响应不带明文 Key', 'sk-tenant-own-key' not in json.dumps(body), '')
    code, body = call('GET', '/api/admin/tenants', token=admin_token)
    row = next((t for t in body.get('data', []) if t['id'] == T_WL), {})
    check('列表标记 hasProviderKey 且无明文/密文泄漏',
          row.get('hasProviderKey') is True and 'providerKey' not in json.dumps(row), str(row)[:150])
    code, body = call('PATCH', f'/api/admin/tenants/{T_WL}/provider-key', token=admin_token,
                      body={'apiKey': ''})
    check('清除自带 Key', code == 200 and body.get('hasKey') is False)

    # ===== 4) 用量报表 =====
    print('\n—— 用量报表 ——')
    seed_usage(T_USAGE, 1234, model='test-model-a')
    seed_usage(T_USAGE, 100, model='test-model-b')
    code, body = call('GET', '/api/admin/tenants/usage?days=7', token=admin_token)
    rows = {r['tenantId']: r for r in body.get('data', [])}
    check('总览包含默认租户且无错误', code == 200 and 'error' not in rows.get('default', {}), '')
    check('总览包含三个测试租户', all(t in rows for t in [T_WL, T_USAGE, T_DEL]), str(list(rows)))
    u = rows.get(T_USAGE, {})
    check('用量聚合精确（1234+100）', u.get('tokens') == 1334 and u.get('runs') == 2, str(u)[:150])
    check('今日用量精确', u.get('todayTokens') == 1334, str(u.get('todayTokens')))
    check('其他租户不串账（种子数只出现在 usage 租户行）',
          all(rows[t].get('tokens') != 1334 for t in rows if t != T_USAGE),
          str({t: r.get('tokens') for t, r in rows.items()}))

    code, body = call('GET', f'/api/admin/tenants/{T_USAGE}/usage?days=7', token=admin_token)
    by_model = {m['model']: m['tokens'] for m in body.get('byModel', [])}
    check('单租户明细 byModel 拆分正确',
          by_model.get('test-model-a') == 1234 and by_model.get('test-model-b') == 100,
          str(by_model))
    check('单租户明细 byDay 有数据', len(body.get('byDay', [])) >= 1, str(body.get('byDay'))[:100])

    # ===== 5) 导出 =====
    print('\n—— 导出快照 ——')
    code, raw = call('GET', f'/api/admin/tenants/{T_USAGE}/export', token=admin_token, raw=True)
    is_sqlite = raw[:16] == b'SQLite format 3\x00'
    check('导出是 SQLite 文件', code == 200 and is_sqlite, f'HTTP {code} magic={raw[:16]!r}')
    if is_sqlite:
        tmp = f'/tmp/export-check-{SUFFIX}.db'
        with open(tmp, 'wb') as f:
            f.write(raw)
        try:
            conn = sqlite3.connect(tmp)
            tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
            conn.close()
            check('快照可直接打开且含业务表', 'model_usage' in tables, f'{tables[:8]}')
        finally:
            os.unlink(tmp)
    code, body = call('GET', '/api/admin/tenants/no-such/export', token=admin_token)
    check('导出不存在租户 404', code == 404, f'HTTP {code}')

    # ===== 6) 删除租户 =====
    print('\n—— 删除租户 ——')
    code, body = call('DELETE', f'/api/admin/tenants/{T_DEL}', token=admin_token, body={})
    check('无 confirm 拒绝删除', code == 400, f'HTTP {code}')
    code, body = call('DELETE', '/api/admin/tenants/default', token=admin_token,
                      body={'confirm': 'default'})
    check('默认租户拒绝删除', code == 400, f'HTTP {code}')
    code, body = call('DELETE', f'/api/admin/tenants/{T_DEL}', token=admin_token,
                      body={'confirm': T_DEL})
    check('带 confirm 删除成功', code == 200 and body.get('deleted') == T_DEL, f'HTTP {code} {body}')
    archived = body.get('archived')
    check('库目录改名归档（.deleted-*）', archived and 'deleted' in archived and os.path.exists(archived),
          str(archived))
    check('原目录已移走', not os.path.exists(tenant_db_path(T_DEL)), '')
    code, body = call('GET', '/api/admin/tenants', token=admin_token)
    check('注册表已移除该租户', all(t['id'] != T_DEL for t in body.get('data', [])), '')
    code, body = call('GET', f'/api/admin/tenants/{T_DEL}/usage', token=admin_token)
    check('删除后管理接口 404', code == 404, f'HTTP {code}')

    # ===== 7) 默认租户 /agui 零回归（无白名单无 Key，走平台配置）=====
    print('\n—— 零回归 ——')
    code, body = call('GET', '/api/models', token=admin_token)
    check('默认租户 /api/models 正常', code == 200 and len(body.get('data', [])) >= 3, '')

    print(f'\n通过 {_pass} / 失败 {_fail}')
    sys.exit(1 if _fail else 0)


if __name__ == '__main__':
    main()
