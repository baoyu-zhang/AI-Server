#!/usr/bin/env python3
"""
test-tenant-invite.py —— 租户邀请码端到端测试（防首用户抢注）

跑法：先起隔离实例，再执行（自动发码用例需服务带 TENANT_INVITE_REQUIRED=1）
    BASE_URL=http://127.0.0.1:3199 ADMIN_USERNAME=admin ADMIN_PASSWORD=<强口令> \
      python3 server/test-tenant-invite.py

前置：默认库 admin 由 ADMIN_USERNAME/ADMIN_PASSWORD 播种。
用随机后缀建租户，不清理（实例本身用临时 APP_DATA_DIR，进程停掉即消失）。

覆盖：
  1. 创建租户时设置邀请码 / 自动生成邀请码，列表不泄漏 inviteHash；
  2. 不带码、带错码注册被拒（403 且 inviteRequired=true）；
  3. 正确码注册首个用户成为 admin，后续用户是 user；
  4. 轮换邀请码后旧码失效、新码可用；
  5. 清除邀请码后恢复开放注册；
  6. 连续猜错码触发 429 爆破保护；
  7. 默认租户不受影响，新注册仍是 user。
"""
import json
import os
import sys
import urllib.error
import urllib.request
import uuid

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:3000').rstrip('/')
ADMIN_USER = os.environ.get('ADMIN_USERNAME', 'admin')
ADMIN_PASS = os.environ.get('ADMIN_PASSWORD', '123456')
SUFFIX = uuid.uuid4().hex[:6]
T_INV = f'invite-{SUFFIX}'
T_AUTO = f'auto-{SUFFIX}'
T_BRUTE = f'brute-{SUFFIX}'
CODE = 'invite-code-1234'
ROTATED = 'rotated-code-5678'

_pass, _fail = 0, 0


def check(name, ok, detail=''):
    global _pass, _fail
    if ok:
        _pass += 1
        print(f'  ✅ {name}')
    else:
        _fail += 1
        print(f'  ❌ {name}' + (f' — {detail}' if detail else ''))


def call(method, path, token=None, tenant=None, body=None, headers=None):
    h = dict(headers or {})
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
        with urllib.request.urlopen(req, timeout=20) as r:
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


def register(tenant, username, invite=None):
    body = {'username': username, 'password': 'Test123456'}
    if invite:
        body['inviteCode'] = invite
    return call('POST', '/api/auth/register', tenant=tenant, body=body)


def main():
    code, body = call('POST', '/api/auth/login',
                      body={'username': ADMIN_USER, 'password': ADMIN_PASS})
    if code != 200 or not body.get('token'):
        print(f'默认库 admin 登录失败（HTTP {code}），无法继续')
        sys.exit(2)
    admin_token = body['token']

    # 1) 创建带邀请码的租户
    code, body = call('POST', '/api/admin/tenants', token=admin_token,
                      body={'id': T_INV, 'name': 'Invite Test', 'inviteCode': CODE})
    check('创建租户返回明文邀请码一次', code == 200 and body.get('inviteCode') == CODE, f'HTTP {code}')
    check('租户记录标记 hasInvite 且不泄漏哈希',
          body.get('tenant', {}).get('hasInvite') is True
          and 'inviteHash' not in json.dumps(body), str(body)[:200])

    code, body = call('GET', '/api/admin/tenants', token=admin_token)
    listed = next((t for t in body.get('data', []) if t['id'] == T_INV), {})
    check('租户列表不泄漏 inviteHash', code == 200 and 'inviteHash' not in json.dumps(listed)
          and listed.get('hasInvite') is True, str(listed)[:200])

    # 2) 无码 / 错码被拒
    for label, prefix, invite in [
        ('不带邀请码', 'nocode', None),
        ('带错误邀请码', 'wrongcode', 'wrong-code-9999')
    ]:
        code, body = register(T_INV, f'{prefix}-{SUFFIX}', invite)
        check(f'{label}注册被 403', code == 403 and body.get('inviteRequired') is True,
              f'HTTP {code} body={body}')

    # 3) 正确码：首用户 admin、第二用户 user
    code, body = register(T_INV, 'owner', CODE)
    check('正确邀请码注册首用户成功', code == 200, f'HTTP {code} {body}')
    check('首用户角色是 admin', code == 200 and body.get('user', {}).get('role') == 'admin',
          str(body.get('user')))
    code, body = register(T_INV, 'member', CODE)
    check('第二用户角色是 user', code == 200 and body.get('user', {}).get('role') == 'user',
          str(body.get('user')))

    # 4) 轮换邀请码：旧码失效、新码可用
    code, body = call('PATCH', f'/api/admin/tenants/{T_INV}/invite', token=admin_token,
                      body={'inviteCode': ROTATED})
    check('轮换邀请码成功', code == 200 and body.get('inviteCode') == ROTATED
          and body.get('tenant', {}).get('hasInvite') is True, f'HTTP {code} {body}')
    code, body = register(T_INV, f'old-code-{SUFFIX}', CODE)
    check('旧邀请码轮换后失效', code == 403, f'HTTP {code} {body}')
    code, body = register(T_INV, f'new-code-{SUFFIX}', ROTATED)
    check('新邀请码可用', code == 200, f'HTTP {code} {body}')

    # 5) 清除邀请码：恢复开放注册
    code, body = call('PATCH', f'/api/admin/tenants/{T_INV}/invite', token=admin_token,
                      body={'inviteCode': ''})
    check('清除邀请码成功', code == 200 and body.get('tenant', {}).get('hasInvite') is False,
          f'HTTP {code} {body}')
    code, body = register(T_INV, f'open-{SUFFIX}')
    check('清除后不带码也能注册', code == 200 and body.get('user', {}).get('role') == 'user',
          f'HTTP {code} {body}')

    # 6) 没指定邀请码时自动生成（避免「注册了但没设码」）
    code, body = call('POST', '/api/admin/tenants', token=admin_token,
                      body={'id': T_AUTO, 'name': 'Auto Invite'})
    auto_code = body.get('inviteCode') or ''
    check('自动生成邀请码', code == 200 and len(auto_code) >= 8, f'HTTP {code} {body}')
    code, _ = register(T_AUTO, 'no-code')
    check('自动码租户无码注册被拒', code == 403, f'HTTP {code}')
    code, body = register(T_AUTO, 'owner', auto_code)
    check('自动码租户首用户成为 admin', code == 200
          and body.get('user', {}).get('role') == 'admin', f'HTTP {code} {body}')

    # 7) 连续猜错码触发爆破保护
    code, body = call('POST', '/api/admin/tenants', token=admin_token,
                      body={'id': T_BRUTE, 'name': 'Brute Test', 'inviteCode': CODE})
    check('爆破测试租户创建成功', code == 200, f'HTTP {code} {body}')
    statuses = []
    for i in range(10):
        s, _ = register(T_BRUTE, f'guess-{i}-{SUFFIX}', 'wrong-code-0000')
        statuses.append(s)
    check('前 10 次错码都是 403', all(s == 403 for s in statuses), str(statuses))
    code, body = register(T_BRUTE, f'guess-11-{SUFFIX}', 'wrong-code-0000')
    check('第 11 次错码触发 429', code == 429, f'HTTP {code} {body}')

    # 8) 默认租户零回归
    code, body = register(None, f'def-{SUFFIX}')
    check('默认租户新注册仍是 user', code == 200 and body.get('user', {}).get('role') == 'user',
          f'HTTP {code} {body}')

    print(f'\n结果：{_pass} 通过 / {_fail} 失败')
    sys.exit(0 if _fail == 0 else 1)


if __name__ == '__main__':
    main()
