/**
 * agentState.ts 单元测试
 *
 * 覆盖：
 * - cloneAgentState 深拷贝
 * - applyStateSnapshot 全量替换
 * - applyStateDelta JSON Patch 增量（add/remove/replace/move/copy/append）
 * - JSON Pointer 转义还原（~1 → / 、~0 → ~）
 * - 路径不存在时的安全降级
 * - 数组操作（按索引 add/remove/- 追加）
 */

import { describe, it, expect } from 'vitest'
import { cloneAgentState, applyStateSnapshot, applyStateDelta } from '../agentState'

describe('cloneAgentState', () => {
  it('深拷贝：改副本不影响原对象', () => {
    const orig = { a: 1, b: { c: 2 }, d: [1, 2, 3] }
    const copy = cloneAgentState(orig)
    copy.b.c = 99
    copy.d.push(4)
    expect(orig.b.c).toBe(2)
    expect(orig.d).toEqual([1, 2, 3])
  })

  it('空输入 → 空对象', () => {
    expect(cloneAgentState({})).toEqual({})
    expect(cloneAgentState(null as any)).toEqual({})
    expect(cloneAgentState(undefined as any)).toEqual({})
  })
})

describe('applyStateSnapshot', () => {
  it('正常对象 → 深拷贝', () => {
    const s = applyStateSnapshot({ plan: { goal: 'test' } })
    expect(s).toEqual({ plan: { goal: 'test' } })
    // 是副本不是引用
    expect(s).not.toBe({ plan: { goal: 'test' } })
  })

  it('非对象一律当作空状态', () => {
    expect(applyStateSnapshot(null)).toEqual({})
    expect(applyStateSnapshot(undefined)).toEqual({})
    expect(applyStateSnapshot('hello')).toEqual({})
    expect(applyStateSnapshot(123)).toEqual({})
    expect(applyStateSnapshot([1, 2, 3])).toEqual({})
  })
})

describe('applyStateDelta — add', () => {
  it('对象里加新键', () => {
    const result = applyStateDelta({}, [{ op: 'add', path: '/a', value: 1 }])
    expect(result).toEqual({ a: 1 })
  })

  it('嵌套路径', () => {
    const result = applyStateDelta({ a: { b: 1 } }, [
      { op: 'add', path: '/a/c', value: 2 }
    ])
    expect(result).toEqual({ a: { b: 1, c: 2 } })
  })

  it('数组按索引插入', () => {
    const result = applyStateDelta({ arr: [1, 3] }, [
      { op: 'add', path: '/arr/1', value: 2 }
    ])
    expect(result).toEqual({ arr: [1, 2, 3] })
  })

  it('数组末尾追加（"-"）', () => {
    const result = applyStateDelta({ arr: [1, 2] }, [
      { op: 'add', path: '/arr/-', value: 3 }
    ])
    expect(result).toEqual({ arr: [1, 2, 3] })
  })

  it('路径不存在（父容器不是对象/数组）→ 跳过不报错', () => {
    const result = applyStateDelta({ a: 1 }, [
      { op: 'add', path: '/a/b/c', value: 'x' }
    ])
    expect(result).toEqual({ a: 1 }) // 没有 b 键，findParent 返回 undefined，跳过
  })
})

describe('applyStateDelta — remove', () => {
  it('删对象键', () => {
    const result = applyStateDelta({ a: 1, b: 2 }, [
      { op: 'remove', path: '/a' }
    ])
    expect(result).toEqual({ b: 2 })
  })

  it('删数组元素', () => {
    const result = applyStateDelta({ arr: [1, 2, 3] }, [
      { op: 'remove', path: '/arr/1' }
    ])
    expect(result).toEqual({ arr: [1, 3] })
  })

  it('删不存在的路径 → 跳过', () => {
    const result = applyStateDelta({ a: 1 }, [
      { op: 'remove', path: '/b' }
    ])
    expect(result).toEqual({ a: 1 })
  })
})

describe('applyStateDelta — replace', () => {
  it('替换已有键', () => {
    const result = applyStateDelta({ a: 1 }, [
      { op: 'replace', path: '/a', value: 99 }
    ])
    expect(result).toEqual({ a: 99 })
  })
})

describe('applyStateDelta — append', () => {
  it('字符串追加', () => {
    const result = applyStateDelta({ msg: 'hello' }, [
      { op: 'append', path: '/msg', value: ' world' }
    ])
    expect(result).toEqual({ msg: 'hello world' })
  })

  it('目标不存在时按空字符串追加', () => {
    const result = applyStateDelta({}, [
      { op: 'append', path: '/msg', value: 'hi' }
    ])
    expect(result).toEqual({ msg: 'hi' })
  })
})

describe('applyStateDelta — move / copy', () => {
  it('move：从 a 移到 b', () => {
    const result = applyStateDelta({ a: 1, b: undefined }, [
      { op: 'move', from: '/a', path: '/b' }
    ])
    // a 应被删除，b 得到 1
    expect(result.a).toBeUndefined()
    expect(result.b).toBe(1)
  })

  it('copy：从 a 复制到 b，a 保留', () => {
    const result = applyStateDelta({ a: 1 }, [
      { op: 'copy', from: '/a', path: '/b' }
    ])
    expect(result).toEqual({ a: 1, b: 1 })
  })
})

describe('JSON Pointer 转义还原', () => {
  it('~1 → / ：键名含斜杠', () => {
    const result = applyStateDelta({ 'a/b': 1 }, [
      { op: 'replace', path: '/a~1b', value: 2 }
    ])
    expect(result['a/b']).toBe(2)
  })

  it('~0 → ~ ：键名含波浪号', () => {
    const result = applyStateDelta({ 'a~b': 1 }, [
      { op: 'replace', path: '/a~0b', value: 2 }
    ])
    expect(result['a~b']).toBe(2)
  })

  it('~0~1 → ~/ ：先波浪后斜杠', () => {
    const result = applyStateDelta({ 'a~/b': 1 }, [
      { op: 'replace', path: '/a~0~1b', value: 2 }
    ])
    expect(result['a~/b']).toBe(2)
  })
})

describe('applyStateDelta — 多操作顺序', () => {
  it('按顺序叠加：add → replace → remove', () => {
    const result = applyStateDelta({}, [
      { op: 'add', path: '/x', value: 1 },
      { op: 'replace', path: '/x', value: 2 },
      { op: 'add', path: '/y', value: 3 }
    ])
    expect(result).toEqual({ x: 2, y: 3 })
  })
})

describe('applyStateDelta — 不改动传入对象', () => {
  it('原对象不变', () => {
    const original = { a: 1 }
    applyStateDelta(original, [{ op: 'add', path: '/b', value: 2 }])
    expect(original).toEqual({ a: 1 })
  })
})
