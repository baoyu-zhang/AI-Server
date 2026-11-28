#!/usr/bin/env python3
"""
test-login-lockout.py —— 登录失败锁定端到端测试（防 admin 爆破）

跑法：先起隔离实例，再执行。实例需带小参数便于测试：
    LOGIN_MAX_FAILS=3 LOGIN_LOCK_MS=3000 LOGIN_WINDOW_MS=60000

覆盖：
  1. 连续错密码达到上限（3 次）→ 第 4 次即使密码正确也被 429 锁定；
  2. 锁定响应带 Retry-After 头；
  3. 锁定是「IP+用户名」维度：同 IP 换个用户名不受影响；
  4. 锁定到期后正确密码可正常登录（锁不是永久的）；
  5. 失败计数被成功登录清零：错 2 次 → 成功 → 再错 2 次（没到上限）→ 仍可登录；
  6. 用户不存在与密码错误返回同一句提示（不暴露用户名是否存在）。
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

BASE = os.environ.get('BASE_URL', 'http://127.0.0.1:3199').rstrip('/')
ADMIN_USER = os.environ.get('ADMIN_USERNAME', 'admin')
ADMIN_PASS = os.environ.get('ADMIN_PASSWORD', 'TestAdmin123')

_pass, _fail = 0, 0


def check(name, ok, detail=''):
    global _pass, _fail
    if ok:
        _pass += 1
        print(f'  ✅ {name}')
    else:
        _fail += 1
        print(f'  ❌ {name}' + (f' — {detail}' if detail else ''))


def login(username, password):
    """返回 (status, body, headers)"""
    req = urllib.request.Request(
        BASE + '/api/auth/login',
        data=json.dumps({'username': username, 'password': password}).encode(),
        headers={'Content-Type': 'application/json'}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read().decode()), dict(r.headers)
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        try:
            return e.code, json.loads(raw), dict(e.headers)
        except Exception:
            return e.code, {}, dict(e.headers)


def main():
    print('—— 1) 连续失败到上限，正确密码也被锁 ——')
    for i in range(3):
        code, body, _ = login(ADMIN_USER, 'wrong-pass-' + str(i))
        check(f'第 {i + 1} 次错密码 → 401', code == 401 and '用户名或密码错误' in body.get('error', ''),
              f'HTTP {code} {body}')
    code, body, headers = login(ADMIN_USER, ADMIN_PASS)  # 正确密码
    check('达到上限后正确密码也被 429', code == 429, f'HTTP {code} {body}')
    check('429 带 Retry-After 头', 'Retry-After' in headers, str(headers.get('Retry-After')))
    check('锁定提示与普通 401 可区分', '尝试次数过多' in body.get('error', ''), str(body))

    print('—— 2) 锁定是 IP+用户名 维度 ——')
    code, body, _ = login('nobody-' + str(int(time.time())), 'whatever123')
    check('同 IP 换用户名不受锁定影响（401 而非 429）', code == 401, f'HTTP {code} {body}')
    check('不存在的用户名与错密码提示一致', body.get('error') == '用户名或密码错误', str(body))

    print('—— 3) 锁定到期自动解锁 ——')
    lock_ms = int(os.environ.get('LOGIN_LOCK_MS', '3000'))
    time.sleep(lock_ms / 1000 + 1)
    code, body, _ = login(ADMIN_USER, ADMIN_PASS)
    check('锁到期后正确密码登录成功', code == 200 and body.get('token'), f'HTTP {code}')

    print('—— 4) 成功登录清零失败计数 ——')
    login(ADMIN_USER, 'wrong-1')
    login(ADMIN_USER, 'wrong-2')
    code, body, _ = login(ADMIN_USER, ADMIN_PASS)
    check('错 2 次后正确密码仍可登录（未到上限）', code == 200, f'HTTP {code}')
    login(ADMIN_USER, 'wrong-3')
    login(ADMIN_USER, 'wrong-4')
    code, body, _ = login(ADMIN_USER, ADMIN_PASS)
    check('新窗口里错 2 次（不足上限 3）仍可登录 → 计数确实被清过零', code == 200, f'HTTP {code} {body}')

    print(f'\n通过 {_pass} / 失败 {_fail}')
    sys.exit(1 if _fail else 0)


if __name__ == '__main__':
    main()
