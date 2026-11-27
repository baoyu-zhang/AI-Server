<template>
  <!-- 未登录：整屏登录门，不挂载任何业务组件（也就不会发出任何未鉴权请求） -->
  <LoginGate v-if="!authed" @authenticated="onAuthenticated" />
  <!-- 已登录：路由出口。/chat 是聊天，/console/* 是租户管理后台，两者都共用这一层登录态 -->
  <router-view v-else />
</template>

<script setup lang="ts">
import { MessagePlugin } from 'tdesign-vue-next'
import { useRouter } from 'vue-router'
import LoginGate from './components/LoginGate.vue'
import { authed, setUnauthorizedHandler, clearAuth } from './api/auth'
import { resetChatOnAuthChange } from './store/chat'

const router = useRouter()

// 401：清登录态（clearAuth 内部会把 authed 置 false）→ 卸载所有业务组件 → 回到登录门。
// 聊天状态由 ChatView 在挂载时注册的回调清理；此时 ChatView 可能没挂载（比如在管理页），
// 回调为空也无害——下次进聊天页时是一个全新的引擎。
// 路由也回到 /chat：否则重新登录后会落回刚才的 /console/members，可能已被降权。
setUnauthorizedHandler(() => {
  clearAuth()
  resetChatOnAuthChange()
  void router.push({ name: 'chat' })
  MessagePlugin.warning('登录已失效，请重新登录')
})

function onAuthenticated() {
  authed.value = true
}
</script>
