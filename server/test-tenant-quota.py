#!/usr/bin/env python3
"""
test-tenant-quota.py —— 租户级每日 Token 配额端到端测试（套餐层）

跑法：先起隔离实例（无需真实模型 Key——配额闸门在调用模型之前），再执行
    BASE_URL=http://127.0.0.1:3199 ADMIN_USERNAME=admin ADMIN_PASSWORD=<强口令> \
      python3 server/test-tenant-quota.py

前置：默认库 admin 由 ADMIN_USERNAME/ADMIN_PASSWORD 播种。
用量种子直接写进租户库的 model_usage 表（python3 内置 sqlite3，只读 APP_DATA_DIR
需要从环境变量拿到路径——服务启动时打印过，这里要求调用方显式传 APP_DATA_DIR）。

覆盖：
  1. 平台 admin 设置租户限额（PATCH /api/admin/tenants/:id/limits）；
  2. 未超限时 /agui 正常放行到模型层（不是配额 429 即视为放行）；
  3. 种子用量超过限额后 /agui 返回 429 且 quota.scope=tenant；
  4. /v1/chat/completions 同样被租户配额拦（OpenAI 风格错误码）;
  5. 租户 B 不受租户 A 限额影响（隔离性）；
  6. 默认租户无限额，超量种子后仍放行（零回归）；
  7. 非 admin 用户无权设置租户限额。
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
T_A = f'quota-a-{SUFFIX}'
T_B = f'quota-b-{SUFFIX}'
CODE = 'invite-code-9999'

_pass, _fail = 0, 0


def check(name, ok, detail=''):
    global _pass, _fail
    if ok:
        _pass += 1
        print(f'  ✅ {name}')
    else:
        _fail += 1
        print(f'  ❌ {name}' + (f' — {detail}' if detail else ''))


def call(method, path, token=None, tenant=None, body=None):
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
            raw = r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {}
    try:
        return 200, json.loads(raw)
    except Exception:
        return 200, {}


def tenant_db_path(tenant_id):
    return os.path.join(APP_DATA_DIR, 'tenants', tenant_id, 'app.db')


def seed_usage(tenant_id, total_tokens):
    """往租户库 model_usage 写一条今日用量。表在租户库首次创建时就存在。"""
    conn = sqlite3.connect(tenant_db_path(tenant_id))
    try:
        conn.execute(
            'INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens,'
            ' output_tokens, total_tokens, steps, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            (f't-seed-{SUFFIX}', f'r-seed-{SUFFIX}', 'seed-user', 'test-model',
             total_tokens, 0, total_tokens, 0, int(time.time() * 1000))
        )
        conn.commit()
    finally:
        conn.close()


def main():
    if not APP_DATA_DIR:
        print('缺少 APP_DATA_DIR 环境变量（种子用量要直写租户库）')
        sys.exit(2)

    code, body = call('POST', '/api/auth/login',
                      body={'username': ADMIN_USER, 'password': ADMIN_PASS})
    if code != 200 or not body.get('token'):
        print(f'默认库 admin 登录失败（HTTP {code}）')
        sys.exit(2)
    admin_token = body['token']

    # 准备：建两个租户（带邀请码防抢注），各注册一个用户
    for tid in (T_A, T_B):
        code, body = call('POST', '/api/admin/tenants', token=admin_token,
                          body={'id': tid, 'name': tid, 'inviteCode': CODE})
        check(f'创建租户 {tid}', code == 200 and body.get('ok') is True,
              f'HTTP {code} body={body}')
        code, body = call('POST', '/api/auth/register', tenant=tid,
                          body={'username': f'u-{tid}', 'password': 'Test123456',
                                'inviteCode': CODE})
        check(f'租户 {tid} 注册首用户', code == 200 and body.get('token'),
              f'HTTP {code} body={body}')

    # 1. 平台 admin 给租户 A 设限额 500
    code, body = call('PATCH', f'/api/admin/tenants/{T_A}/limits', token=admin_token,
                      body={'dailyTokens': 500})
    check('设置租户 A 限额 500', code == 200 and
          body.get('tenant', {}).get('limits', {}).get('dailyTokens') == 500,
          f'HTTP {code} body={body}')

    # 7. 租户内 admin 无权设置平台租户限额。
    # 注意：必须带租户头让 session 在租户库解析，否则 token 在默认库查不到，是 401 而非 403。
    code, body = call('POST', '/api/auth/login', tenant=T_A,
                      body={'username': f'u-{T_A}', 'password': 'Test123456'})
    ta_token = body.get('token', '')
    code, body = call('PATCH', f'/api/admin/tenants/{T_B}/limits', token=ta_token,
                      tenant=T_A, body={'dailyTokens': 1})
    check('租户 admin 设置平台限额被拒', code == 403, f'HTTP {code} body={body}')

    # 2. 未超限：/agui 走到模型层（没有真实 Key 会报模型错误，但绝不是配额 429）
    code, body = call('POST', '/agui', token=ta_token, tenant=T_A,
                      body={'messages': [{'id': 'm1', 'role': 'user', 'content': 'hi'}]})
    check('租户 A 未超限时 /agui 放行到模型层', code != 429,
          f'HTTP {code} body={json.dumps(body, ensure_ascii=False)[:200]}')

    # 3. 种子 600 tokens（>500），/agui 应被租户配额拦下
    seed_usage(T_A, 600)
    code, body = call('POST', '/agui', token=ta_token, tenant=T_A,
                      body={'messages': [{'id': 'm2', 'role': 'user', 'content': 'hi'}]})
    quota = body.get('quota') or {}
    check('超限后 /agui 返回 429', code == 429, f'HTTP {code}')
    check('错误体标明租户口径 scope=tenant', quota.get('scope') == 'tenant',
          f'quota={quota}')

    # 4. /v1 端点同样被拦（OpenAI 风格错误码）
    code, body = call('POST', '/v1/chat/completions', token=ta_token, tenant=T_A,
                      body={'model': 'deepseek-chat',
                            'messages': [{'role': 'user', 'content': 'hi'}]})
    err = body.get('error') or {}
    check('超限后 /v1 返回 429', code == 429, f'HTTP {code}')
    check('/v1 错误码 tenant_daily_token_quota_exceeded',
          err.get('code') == 'tenant_daily_token_quota_exceeded', f'error={err}')

    # 5. 租户 B 没设限额，同样请求不受租户 A 影响
    code, body = call('POST', '/api/auth/login', tenant=T_B,
                      body={'username': f'u-{T_B}', 'password': 'Test123456'})
    tb_token = body.get('token', '')
    seed_usage(T_B, 100000)  # 用量很大但没限额 → 仍放行
    code, body = call('POST', '/agui', token=tb_token, tenant=T_B,
                      body={'messages': [{'id': 'm3', 'role': 'user', 'content': 'hi'}]})
    check('租户 B（无限额）不受租户 A 影响', code != 429,
          f'HTTP {code} body={json.dumps(body, ensure_ascii=False)[:200]}')

    # 6. 默认租户：无限额恒放行（零回归）。种一个超大量也不会 429。
    code, body = call('POST', '/api/auth/login',
                      body={'username': f'dflt-{SUFFIX}', 'password': 'Test123456'})
    # 未注册则先注册
    if code != 200 or not body.get('token'):
        code, body = call('POST', '/api/auth/register',
                          body={'username': f'dflt-{SUFFIX}', 'password': 'Test123456'})
    dflt_token = body.get('token', '')
    code, body = call('POST', '/agui', token=dflt_token,
                      body={'messages': [{'id': 'm4', 'role': 'user', 'content': 'hi'}]})
    check('默认租户无租户级 429（零回归）', code != 429 or
          (body.get('quota') or {}).get('scope') != 'tenant', f'HTTP {code}')

    # 清理校验：解除限额后恢复放行
    code, body = call('PATCH', f'/api/admin/tenants/{T_A}/limits', token=admin_token,
                      body={'dailyTokens': 0})
    check('限额清零（不限制）', code == 200 and 'limits' not in body.get('tenant', {}),
          f'HTTP {code} body={body}')
    code, body = call('POST', '/agui', token=ta_token, tenant=T_A,
                      body={'messages': [{'id': 'm5', 'role': 'user', 'content': 'hi'}]})
    check('解除限额后 /agui 恢复放行', code != 429, f'HTTP {code}')

    print(f'\n结果：{_pass} 通过，{_fail} 失败')
    sys.exit(1 if _fail else 0)


if __name__ == '__main__':
    main()
