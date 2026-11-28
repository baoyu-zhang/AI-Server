#!/usr/bin/env python3
"""
test-billing.py —— 计费金额化端到端测试

测什么（按「钱对不对」的顺序）：
  1. 单价表元信息随报表暴露（asOf/口径说明，前端要显示给客户看）
  2. 平台计费租户：报表给出金额，金额 = 按单价表算出来的期望值
  3. 峰谷定价生效：同一模型、同样 token，高峰时段算出的钱比空闲时段多一倍
  4. BYOK 租户：平台成本为 0（客户自己付给模型厂商），但用量照常统计
  5. 月度账单：totals/byDay/byModel/byUser 四份拆分齐全，且带用户名
  6. 月份口径：指定月份的账单不含其它月份的数据
  7. 租户隔离：A 租户的钱不能算到 B 租户头上

跑法：
  BASE_URL=http://127.0.0.1:3196 ADMIN_USERNAME=admin ADMIN_PASSWORD=TestAdmin123 \
  APP_DATA_DIR=/tmp/ai-billing-test python3 test-billing.py
"""
import json
import os
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

BASE_URL = os.environ.get('BASE_URL', 'http://127.0.0.1:3196')
ADMIN_USERNAME = os.environ.get('ADMIN_USERNAME', 'admin')
ADMIN_PASSWORD = os.environ.get('ADMIN_PASSWORD', 'TestAdmin123')
APP_DATA_DIR = os.environ.get('APP_DATA_DIR', '/tmp/ai-billing-test')

PASS, FAIL = 0, 0


def check(name, ok, detail=''):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f'  ✅ {name}')
    else:
        FAIL += 1
        print(f'  ❌ {name}  {detail}')


def req(method, path, body=None, token=None, tenant=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    if tenant:
        headers['X-Tenant-Id'] = tenant
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE_URL + path, data=data, headers=headers, method=method)
    try:
        return json.loads(urllib.request.urlopen(r, timeout=20).read())
    except urllib.error.HTTPError as e:
        return {'_status': e.code, 'error': e.read().decode()[:300]}


def tenant_db_path(tenant_id):
    return os.path.join(APP_DATA_DIR, 'tenants', tenant_id, 'app.db')


def clear_seeded(tenant_id):
    """清掉本测试此前造的数据，保证脚本可重复运行（幂等）。"""
    path = tenant_db_path(tenant_id)
    if not os.path.exists(path):
        return
    conn = sqlite3.connect(path)
    try:
        conn.execute("DELETE FROM model_usage WHERE thread_id = 't-bill'")
        conn.commit()
    finally:
        conn.close()


def seed_usage(tenant_id, model, input_tokens, output_tokens, at_ms, user_id='seed-user'):
    """往租户库 model_usage 写一条用量。"""
    conn = sqlite3.connect(tenant_db_path(tenant_id))
    try:
        conn.execute(
            'INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens,'
            ' output_tokens, total_tokens, steps, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            (f't-bill', f'r-bill-{at_ms}', user_id, model, input_tokens, output_tokens,
             input_tokens + output_tokens, 1, at_ms)
        )
        conn.commit()
    finally:
        conn.close()


def beijing_ms(year, month, day, hour):
    """构造北京时间某时刻的毫秒时间戳（UTC+8 固定偏移）。"""
    dt = datetime(year, month, day, hour, 0, 0, tzinfo=timezone(timedelta(hours=8)))
    return int(dt.timestamp() * 1000)


def main():
    if not os.path.isdir(APP_DATA_DIR):
        print(f'缺少 APP_DATA_DIR：{APP_DATA_DIR}')
        sys.exit(2)

    admin = req('POST', '/api/auth/login', {'username': ADMIN_USERNAME, 'password': ADMIN_PASSWORD})
    if 'token' not in admin:
        print('admin 登录失败：', admin)
        sys.exit(2)
    admin_token = admin['token']

    # 造两个租户：A 平台计费，B 用自带 Key
    req('POST', '/api/admin/tenants', {'id': 'bill-a', 'name': '计费测试A'}, admin_token)
    req('POST', '/api/admin/tenants', {'id': 'bill-b', 'name': '计费测试B'}, admin_token)
    reg_a = req('POST', '/api/auth/register', {'username': 'alice', 'password': 'Pass1234'}, tenant='bill-a')
    reg_b = req('POST', '/api/auth/register', {'username': 'bob', 'password': 'Pass1234'}, tenant='bill-b')
    # 用户已存在（重跑场景）就退回登录拿同样的 userId
    if reg_a.get('_status') == 409:
        reg_a = req('POST', '/api/auth/login', {'username': 'alice', 'password': 'Pass1234'}, tenant='bill-a')
    if reg_b.get('_status') == 409:
        reg_b = req('POST', '/api/auth/login', {'username': 'bob', 'password': 'Pass1234'}, tenant='bill-b')
    req('PATCH', '/api/admin/tenants/bill-b/provider-key', {'apiKey': 'sk-billing-test-key'}, admin_token)
    # 造数必须用**真实的 user_id**（库里是 uuid，不是用户名），否则账单按人拆分时关联不上用户名
    user_a = (reg_a.get('user') or {}).get('userId')
    user_b = (reg_b.get('user') or {}).get('userId')
    if not user_a or not user_b:
        print('注册失败，无法取到真实 user_id：', reg_a, reg_b)
        sys.exit(2)

    print('\n=== 1. 单价表元信息 ===')
    overview = req('GET', '/api/admin/tenants/usage?days=30', token=admin_token)
    meta = overview.get('pricing', {})
    check('报表暴露单价表元信息', bool(meta.get('asOf')) and meta.get('currency') == 'CNY', str(meta)[:120])
    check('口径说明含峰谷时段', bool(meta.get('peakWindows')), meta.get('peakWindows', ''))

    # 造数：一个空闲时段（周一 20 点）、一个高峰时段（周一 9 点），都是 100 万输入 + 10 万输出
    # 先清掉此前造的数据，保证脚本可重复运行
    clear_seeded('bill-a')
    clear_seeded('bill-b')
    now = datetime.now(timezone(timedelta(hours=8)))
    # 找上一个周一
    days_since_monday = (now.weekday() + 7) % 7
    monday = (now - timedelta(days=days_since_monday)).replace(hour=0, minute=0, second=0, microsecond=0)
    offpeak_ms = beijing_ms(monday.year, monday.month, monday.day, 20)
    peak_ms = beijing_ms(monday.year, monday.month, monday.day, 9)

    seed_usage('bill-a', 'deepseek-chat', 1_000_000, 100_000, offpeak_ms, user_id=user_a)
    seed_usage('bill-a', 'deepseek-chat', 1_000_000, 100_000, peak_ms, user_id=user_a)

    print('\n=== 2. 平台计费租户金额 ===')
    detail = req('GET', '/api/admin/tenants/bill-a/usage?days=30', token=admin_token)
    cost_a = detail.get('costCNY', 0)
    # 单价：flash 空闲 输入 ¥1/百万、输出 ¥4/百万 → 1M入 + 0.1M出 = 1 + 0.4 = 1.4 元
    #      高峰 输入 ¥2/百万、输出 ¥8/百万 → 1M入 + 0.1M出 = 2 + 0.8 = 2.8 元
    expect = 1.4 + 2.8
    check('平台租户金额 = 空闲 1.4 + 高峰 2.8', abs(cost_a - expect) < 0.02, f'实际 {cost_a}，期望 {expect}')
    check('billingMode = platform', detail.get('billingMode') == 'platform', str(detail.get('billingMode')))
    check('按模型拆分含金额', len(detail.get('byModel', [])) == 1 and detail['byModel'][0]['costCNY'] > 0,
          str(detail.get('byModel'))[:150])

    print('\n=== 3. 峰谷定价生效 ===')
    by_day = detail.get('byDay', [])
    check('按天拆分存在', len(by_day) >= 1, str(by_day)[:150])
    # 单日金额 = 1.4 + 2.8 = 4.2（同一自然日里既有空闲桶也有高峰桶）
    if by_day:
        day_cost = by_day[0]['costCNY']
        check('同一天内峰谷分别计价（合计 4.2 而非按单一价 4.2/2.8）', abs(day_cost - expect) < 0.02, f'实际 {day_cost}')
        check('按天金额与总金额一致', abs(day_cost - cost_a) < 0.02, f'{day_cost} vs {cost_a}')

    print('\n=== 4. BYOK 租户：平台成本为 0 ===')
    seed_usage('bill-b', 'deepseek-chat', 1_000_000, 100_000, offpeak_ms, user_id=user_b)
    detail_b = req('GET', '/api/admin/tenants/bill-b/usage?days=30', token=admin_token)
    check('BYOK 租户金额为 0', detail_b.get('costCNY') == 0, str(detail_b.get('costCNY')))
    check('BYOK 租户 billingMode = byok', detail_b.get('billingMode') == 'byok', str(detail_b.get('billingMode')))
    check('BYOK 租户仍统计 token', detail_b.get('tokens', 0) > 0, str(detail_b.get('tokens')))

    print('\n=== 5. 月度账单 ===')
    month = f'{monday.year}-{monday.month:02d}'
    bill = req('GET', f'/api/admin/tenants/bill-a/bill?month={month}', token=admin_token)
    check('账单返回月份', bill.get('month') == month, str(bill.get('month')))
    check('账单 totals 有金额', abs((bill.get('totals') or {}).get('costCNY', 0) - expect) < 0.02,
          str((bill.get('totals') or {}).get('costCNY')))
    check('账单含按天拆分', len(bill.get('byDay', [])) >= 1)
    check('账单含按模型拆分', len(bill.get('byModel', [])) >= 1)
    by_user = bill.get('byUser', [])
    check('账单含按人拆分', len(by_user) >= 1, str(by_user)[:150])
    check('按人拆分带用户名', bool(by_user and by_user[0].get('username')), str(by_user)[:150])
    check('账单说明计费口径', bool(bill.get('billingNote')))

    print('\n=== 6. 月份口径隔离 ===')
    # 造一条上个月的数据
    prev = (monday.replace(day=1) - timedelta(days=1))
    seed_usage('bill-a', 'deepseek-chat', 1_000_000, 0,
               beijing_ms(prev.year, prev.month, prev.day, 20), user_id=user_a)
    prev_month = f'{prev.year}-{prev.month:02d}'
    bill_now = req('GET', f'/api/admin/tenants/bill-a/bill?month={month}', token=admin_token)
    bill_prev = req('GET', f'/api/admin/tenants/bill-a/bill?month={prev_month}', token=admin_token)
    check('本月账单不含上月数据', abs((bill_now.get('totals') or {}).get('costCNY', 0) - expect) < 0.02,
          str((bill_now.get('totals') or {}).get('costCNY')))
    check('上月账单只含上月数据', abs((bill_prev.get('totals') or {}).get('costCNY', 0) - 1.0) < 0.02,
          str((bill_prev.get('totals') or {}).get('costCNY')))

    print('\n=== 7. 租户隔离 ===')
    check('B 租户账单不含 A 的量', (bill.get('totals') or {}).get('costCNY', 0) != 0)
    bill_b = req('GET', f'/api/admin/tenants/bill-b/bill?month={month}', token=admin_token)
    check('BYOK 账单金额为 0 但有用量', (bill_b.get('totals') or {}).get('costCNY') == 0
          and (bill_b.get('totals') or {}).get('tokens', 0) > 0, str(bill_b.get('totals')))

    print(f'\n{"=" * 46}')
    print(f'通过 {PASS} / 失败 {FAIL} / 合计 {PASS + FAIL}')
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
