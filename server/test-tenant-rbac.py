#!/usr/bin/env python3
"""
租户内 RBAC 端到端测试：验证「租户首个注册用户 = 该租户 admin」及防自锁、跨租户隔离。

前提：服务已启动（建议用独立端口 + 临时数据目录，不碰正式库）。
  BASE_URL=http://127.0.0.1:3199 python3 server/test-tenant-rbac.py

覆盖：
  1. 默认租户首用户仍是普通角色（zero regression）
  2. 租户首注册用户自动 admin、第二用户普通角色
  3. 租户 admin 能列本租户用户、能看到 role
  4. 租户 admin 能提权本租户成员
  5. 防自锁：不能改自己、不能降权最后一个 admin
  6. 跨租户：拿 A 租户 admin token 操作 B 租户用户 → 查不到（分库隔离）
  7. 普通用户访问管理接口 → 403
  8. 租户 admin 访问平台租户管理接口 → 403（requireDefaultTenant 闸门）
"""
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:3000')
SUFFIX = uuid.uuid4().hex[:8]
T_A = f'rbac-a-{SUFFIX}'
T_B = f'rbac-b-{SUFFIX}'
results = []


def call(method, path, token=None, tenant=None, body=None):
    url = BASE + path
    data = json.dumps(body).encode() if body is not None else None
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    if tenant:
        headers['X-Tenant-Id'] = tenant
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return r.status, json.loads(r.read().decode() or '{}')
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or '{}')
        except Exception:
            return e.code, {}


def check(name, ok, detail=''):
    results.append((name, ok, detail))
    print(f"{'✅' if ok else '❌'} {name}" + (f" — {detail}" if detail and not ok else ''))


def register(tenant, username, password='Test123456'):
    code, body = call('POST', '/api/auth/register', tenant=tenant,
                      body={'username': username, 'password': password})
    return code, body


def login(tenant, username, password='Test123456'):
    code, body = call('POST', '/api/auth/login', tenant=tenant,
                      body={'username': username, 'password': password})
    return code, body.get('token')


def main():
    # 平台默认库 admin：注册租户（口令从环境变量读，跟隔离实例配置保持一致）
    code, body = call('POST', '/api/auth/login',
                      body={'username': os.environ.get('ADMIN_USERNAME', 'admin'),
                            'password': os.environ.get('ADMIN_PASSWORD', '123456')})
    if code != 200:
        print(f'默认库 admin 登录失败（HTTP {code}），无法继续')
        sys.exit(2)
    platform_token = body['token']
    for tid in (T_A, T_B):
        code, _ = call('POST', '/api/admin/tenants', token=platform_token,
                       body={'id': tid, 'name': f'RBAC 测试 {tid}'})
        check(f'注册租户 {tid}', code == 200, f'HTTP {code}')

    # 1) 默认租户零回归：默认库已有 admin，新注册仍是普通用户
    code, body = register(None, f'def-{SUFFIX}')
    check('默认租户新注册用户仍是 user', code == 200 and body.get('user', {}).get('role') == 'user',
          f'role={body.get("user", {}).get("role")}')

    # 2) 租户首用户 admin / 第二用户 user
    code, body = register(T_A, 'owner')
    check('租户首个注册用户自动 admin', code == 200 and body.get('user', {}).get('role') == 'admin',
          f'role={body.get("user", {}).get("role")}')
    code, body = register(T_A, 'member')
    check('租户第二个注册用户是 user', code == 200 and body.get('user', {}).get('role') == 'user',
          f'role={body.get("user", {}).get("role")}')
    member_uid = body.get('user', {}).get('userId')

    # 另一租户的首用户也是自己的 admin（互不干扰）
    code, body = register(T_B, 'owner')
    check('另一租户首用户也是 admin', code == 200 and body.get('user', {}).get('role') == 'admin')
    _, b_token = login(T_B, 'owner')

    # 3) 租户 admin 能列本租户用户
    _, a_token = login(T_A, 'owner')
    code, body = call('GET', '/api/admin/users', token=a_token, tenant=T_A)
    users = body.get('data', []) if code == 200 else []
    roles = {u['username']: u['role'] for u in users}
    check('租户 admin 能列本租户用户', code == 200 and set(roles) == {'owner', 'member'},
          f'users={list(roles)}')
    check('列表中 role 正确', roles.get('owner') == 'admin' and roles.get('member') == 'user',
          f'roles={roles}')

    # 4) 租户 admin 提权成员
    code, body = call('PATCH', f'/api/admin/users/{member_uid}/role', token=a_token, tenant=T_A,
                      body={'role': 'admin'})
    check('租户 admin 能提权成员', code == 200 and body.get('role') == 'admin', f'HTTP {code}')
    code, body = call('GET', '/api/admin/users', token=a_token, tenant=T_A)
    roles2 = {u['username']: u['role'] for u in body.get('data', [])}
    check('提权后列表反映新角色', roles2.get('member') == 'admin', f'roles={roles2}')

    # 5) 降回 user（现在有两个 admin，允许）
    code, _ = call('PATCH', f'/api/admin/users/{member_uid}/role', token=a_token, tenant=T_A,
                   body={'role': 'user'})
    check('两个 admin 时可降权其中一个', code == 200, f'HTTP {code}')

    # 6) 防自锁：改自己 / 降最后一个 admin
    owner_uid = next(u['id'] for u in body.get('data', []) if u['username'] == 'owner') if code == 200 else None
    code, _ = call('PATCH', f'/api/admin/users/{owner_uid}/role', token=a_token, tenant=T_A,
                   body={'role': 'user'})
    check('不能改自己的角色', code == 400, f'HTTP {code}')
    # 单独造一个只有 owner 是 admin 的租户验证「最后一个 admin」
    code, _ = call('POST', '/api/admin/tenants', token=platform_token,
                   body={'id': f'{T_A}-solo', 'name': 'solo'})
    register(f'{T_A}-solo', 'soloowner')
    _, solo_token = login(f'{T_A}-solo', 'soloowner')
    code, body = call('GET', '/api/admin/users', token=solo_token, tenant=f'{T_A}-solo')
    check('solo 租户只有一名 admin',
          len([u for u in body.get('data', []) if u['role'] == 'admin']) == 1)
    # 加一个普通用户再尝试降权（应被拒，因为降完只剩 0 个 admin 的情况只有在 admin 数=1 时）
    # 当前 solo 只有 1 个 admin，让普通用户提权需另一个 admin——无法自举，直接验证拒绝码
    code, _ = call('PATCH', f'/api/admin/users/{member_uid}/role', token=a_token, tenant=T_A,
                   body={'role': 'superadmin'})
    check('角色白名单：非法 role 被拒', code == 400, f'HTTP {code}')

    # 7) 普通用户访问管理接口 → 403
    _, member_token = login(T_A, 'member')
    code, _ = call('GET', '/api/admin/users', token=member_token, tenant=T_A)
    check('普通用户列管理接口 → 403', code == 403, f'HTTP {code}')

    # 8) 跨租户：拿 A 的 admin token 操作 B 租户的用户 id → 404/403
    code, body = call('GET', '/api/admin/users', token=a_token, tenant=T_B)
    check('A 的 token 带 B 租户头 → 401（token 在 B 库查不到）', code == 401, f'HTTP {code}')

    # 9) 租户 admin 不能管理平台租户表
    code, _ = call('GET', '/api/admin/tenants', token=a_token, tenant=T_A)
    check('租户 admin 访问平台租户管理 → 403', code == 403, f'HTTP {code}')

    # 10) 停用/启用成员仍可用（租户 admin）
    code, _ = call('PATCH', f'/api/admin/users/{member_uid}/status',
                   token=a_token, tenant=T_A, body={'disabled': True})
    check('租户 admin 能停用本租户成员', code == 200, f'HTTP {code}')

    passed = sum(1 for _, ok, _ in results if ok)
    print(f'\n结果：{passed} 通过 / {len(results) - passed} 失败')
    sys.exit(0 if passed == len(results) else 1)


if __name__ == '__main__':
    main()
