/**
 * event-bus.js —— 手写 EventEmitter + 进程内事件总线（单例 bus）
 *
 * ===== 为什么自己写一个，而不是 require('node:events') =====
 * node:events 的 EventEmitter 当然能用，但「面试问 EventEMitter 是什么、如何实现」
 * 这类问题只有亲手实现一遍才能答出内部结构；而项目里确实需要一个进程内事件总线
 * （见下方「解耦」），两件事合成一件：这里手写一个够用的实现并真的用在主链路上。
 *
 * ===== 解耦：谁发布、谁订阅，互不认识 =====
 * 之前 routes/agui.js 在 run 结束 / 审批挂起时直接调用 webhook-store 的 dispatchWebhook，
 * 「聊天主链路」从此必须知道「事件有哪些出口」。改成 bus.emit 之后：
 *   - agui 只发领域事件（run.finished / approval.pending），不 require webhook-store；
 *   - webhook-store 在模块加载时订阅这两个事件，把投递逻辑收在自己内部；
 *   - 将来加新的订阅者（比如把事件写进审计、推给运维通道），零改动业务代码。
 * 这是观察者模式的标准收益：发布方与订阅方通过事件名这一层间接接口通信，
 * 任何一侧改动都不需要改另一侧。
 *
 * ===== 与 node:events 的刻意差异 =====
 * 1. 监听器异常彼此隔离：emit 时逐个 try/catch，一个订阅者抛错不影响其余订阅者，
 *    也不把异常抛回发布方——主流程（对话收尾）绝不能因为「通知挂了」而失败。
 *    这条来自项目里两次真实的 unhandledRejection 事故（webhook / ops-alert 注释里都记了）。
 * 2. 没实现 prependListener / setMaxListeners 动态调整等冷门 API：够用即可，
 *    多余的 API 是维护负担。
 * 3. maxListeners 上限只警告不报错：订阅者数量正常个位数，超限几乎必然是
 *    「重复订阅」的 bug（比如模块被热重载了两次），warn 出来让人能定位。
 */

/** 默认监听器上限，与 node:events 保持一致 */
const DEFAULT_MAX_LISTENERS = 10

class EventEmitter {
  constructor() {
    // Map<事件名, 处理函数数组>。用 Map 而不是普通对象：避免原型链上的属性名
    // （'constructor'、'toString'）被当成事件名，也免去 hasOwnProperty 判断
    this._events = new Map()
    this._maxListeners = DEFAULT_MAX_LISTENERS
  }

  /** 注册监听器。返回 this，支持链式注册 */
  on(event, listener) {
    this._add(event, listener, false)
    return this
  }

  /** 一次性监听器：触发一次后自动移除。用包装函数实现，off 时要能按包装体匹配 */
  once(event, listener) {
    this._add(event, listener, true)
    return this
  }

  /**
   * 内部注册。once 的实现要点：包装函数上挂 original 引用，
   * off(event, 原函数) 也要能把 once 包装体摘掉，否则「注册时 once、之后想取消」会失败。
   */
  _add(event, listener, once) {
    if (typeof listener !== 'function') {
      throw new TypeError(`listener 必须是函数，收到 ${typeof listener}`)
    }
    if (!this._events.has(event)) this._events.set(event, [])
    const list = this._events.get(event)

    const wrapped = once
      ? (...args) => {
          // 先移除再执行：监听器内部再 emit 同一事件不会递归到自己
          this.off(event, listener)
          listener.apply(null, args)
        }
      : listener
    if (once) wrapped._original = listener
    // 给每个包装体唯一标记，off 时按「原函数或包装体」双口径匹配
    wrapped._isWrapper = once

    list.push(wrapped)
    if (list.length > this._maxListeners) {
      console.warn(
        `[event-bus] 事件「${event}」已有 ${list.length} 个监听器（上限 ${this._maxListeners}），` +
        '大概率是重复订阅，请检查是否在热重载路径上反复注册'
      )
    }
  }

  /** 移除监听器。传入原函数也能匹配到 once 包装体 */
  off(event, listener) {
    const list = this._events.get(event)
    if (!list) return this
    const idx = list.findIndex(fn => fn === listener || fn._original === listener)
    if (idx !== -1) list.splice(idx, 1)
    if (!list.length) this._events.delete(event) // 空数组也清掉，防 Map 无谓膨胀
    return this
  }

  /**
   * 同步触发事件。返回是否有监听器被调用（与 node:events 语义一致）。
   *
   * 异常隔离是本实现最重要的行为：监听器列表先拷贝一份再遍历——
   * 某个监听器执行中 off 自己或注册新监听器时，不会因为数组被改而跳过/重复执行
   * （node:events 同样拷贝快照，这是实际会踩的并发细节，不是理论问题）。
   */
  emit(event, ...args) {
    const list = this._events.get(event)
    if (!list || !list.length) return false
    const snapshot = list.slice()
    let called = false
    for (const fn of snapshot) {
      try {
        fn(...args)
        called = true
      } catch (err) {
        // 隔离：一个订阅者挂了，其余订阅者照常执行，发布方也感知不到异常。
        // 记日志不抛——调用方（如对话收尾路径）没有任何「通知失败要回滚」的语义
        console.error(`[event-bus] 事件「${event}」的监听器执行失败：`, err?.message || err)
      }
    }
    return called
  }

  /** 某事件的监听器数量（运维/测试断言用） */
  listenerCount(event) {
    return this._events.get(event)?.length || 0
  }

  /** 当前注册过的全部事件名 */
  eventNames() {
    return [...this._events.keys()]
  }
}

/**
 * 进程内共享总线（单例）。
 * 各模块 require 同一个实例：发布方 bus.emit(...)，订阅方 bus.on(...)。
 * 注意作用域是「进程」——pm2 cluster 多进程下事件不会跨进程传播，
 * 本项目事件的消费方（webhook 投递）就发生在处理请求的那个进程里，语义正好成立。
 */
const bus = new EventEmitter()

module.exports = { EventEmitter, bus }
