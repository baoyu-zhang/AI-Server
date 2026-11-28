import { createRouter, createWebHistory } from 'vue-router'
import ChatView from '../views/ChatView.vue'
import ConsoleLayout from '../views/console/ConsoleLayout.vue'
import UsagePanel from '../components/UsagePanel.vue'
import KeyPanel from '../components/KeyPanel.vue'
import WebhookPanel from '../components/WebhookPanel.vue'
import AccountPanel from '../components/AccountPanel.vue'
import AdminPanel from '../components/AdminPanel.vue'
import TenantPanel from '../components/TenantPanel.vue'
import { currentUser } from '../api/auth'
import { currentTenantId } from '../api/tenant'

/**
 * history 模式：后端 server/index.js 已有 SPA fallback（非 /api 的 GET 全回 index.html），
 * 所以 /chat、/console/members 这类深链在浏览器直接刷新也不会 404。
 *
 * 聊天与管理分家：/chat 是日常主场景（聊天 + 文档/候选人/记忆轻面板）；
 * /console/* 是租户管理后台，全宽展示表格，普通用户也能进用量/密钥/通知/账号，
 * 成员管理只有 admin 能看。
 */
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', redirect: '/chat' },
    { path: '/chat', name: 'chat', component: ChatView },
    {
      path: '/console',
      name: 'console',
      component: ConsoleLayout,
      redirect: '/console/usage',
      children: [
        { path: 'usage', name: 'usage', component: UsagePanel },
        { path: 'keys', name: 'keys', component: KeyPanel },
        { path: 'webhooks', name: 'webhooks', component: WebhookPanel },
        { path: 'account', name: 'account', component: AccountPanel },
        { path: 'members', name: 'members', component: AdminPanel, meta: { requiresAdmin: true } },
        // 平台租户管理：管全部租户的开通/停用/限额，只有默认租户 admin 有权限
        { path: 'tenants', name: 'tenants', component: TenantPanel, meta: { requiresAdmin: true, requiresPlatform: true } }
      ]
    },
    { path: '/:pathMatch(.*)*', redirect: '/chat' }
  ]
})

router.beforeEach(to => {
  const isAdmin = currentUser.value?.role === 'admin'
  // 前端隐藏只是体验：真防线是服务端 requireAdmin + requireDefaultTenant，
  // 普通用户 / 租户 admin curl /api/admin/* 依然是 403
  if (to.meta.requiresAdmin && !isAdmin) return { name: 'console' }
  if (to.meta.requiresPlatform && currentTenantId()) return { name: 'console' }
  return true
})

export default router
