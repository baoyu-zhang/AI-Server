<template>
  <div class="console">
    <aside class="console__nav">
      <div class="console__brand">
        <span class="console__brand-name">{{ branding.shortName || '工作助手' }}</span>
        <span class="console__tenant">租户 {{ currentTenantId() || 'default' }}</span>
      </div>
      <t-menu :value="currentKey" theme="light" @change="onMenuChange">
        <t-menu-item value="usage"><template #icon><ChartIcon /></template>模型用量</t-menu-item>
        <t-menu-item value="keys"><template #icon><KeyIcon /></template>API 密钥</t-menu-item>
        <t-menu-item value="webhooks"><template #icon><NotificationIcon /></template>Webhook 通知</t-menu-item>
        <t-menu-item value="account"><template #icon><UserIcon /></template>我的账号</t-menu-item>
        <t-menu-item v-if="isAdmin" value="members"><template #icon><UsergroupIcon /></template>成员管理</t-menu-item>
        <!-- 平台租户管理：只有默认租户 admin 可见（租户 admin 进来也会被路由守卫弹回） -->
        <t-menu-item v-if="isPlatformAdmin" value="tenants"><template #icon><BuildingIcon /></template>平台租户</t-menu-item>
      </t-menu>
      <div class="console__nav-foot">
        <t-button variant="text" block @click="backToChat">← 返回聊天</t-button>
      </div>
    </aside>

    <main class="console__main">
      <div class="console__topbar">
        <span class="console__crumb">控制台 / {{ currentLabel }}</span>
        <span class="console__user">{{ currentUser?.username }}</span>
      </div>
      <div class="console__content">
        <router-view @logout="onLogout" />
      </div>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { BuildingIcon, ChartIcon, KeyIcon, NotificationIcon, UserIcon, UsergroupIcon } from 'tdesign-icons-vue-next'
import { currentUser, logout as apiLogout } from '../../api/auth'
import { currentTenantId } from '../../api/tenant'
import { branding } from '../../config/branding'

const route = useRoute()
const router = useRouter()
const isAdmin = computed(() => currentUser.value?.role === 'admin')
/** 平台 admin = 默认租户（无子域名）里的 admin。租户自己的 admin 管不到平台租户表。 */
const isPlatformAdmin = computed(() => isAdmin.value && !currentTenantId())
const labels: Record<string, string> = {
  usage: '模型用量', keys: 'API 密钥', webhooks: 'Webhook 通知', account: '我的账号', members: '成员管理', tenants: '平台租户'
}
const currentKey = computed(() => String(route.name || 'usage'))
const currentLabel = computed(() => labels[currentKey.value] || '控制台')

function onMenuChange(value: string | number) {
  void router.push({ name: String(value) })
}
function backToChat() {
  void router.push({ name: 'chat' })
}
async function onLogout() {
  await apiLogout()
  // 从控制台登出后回聊天页：下次登录落在主场景，而不是刚才的 /console/members
  await router.push({ name: 'chat' })
}
</script>

<style scoped lang="scss">
.console {
  display: flex;
  height: 100vh;
  background: var(--td-bg-color-page);

  &__nav {
    width: 220px;
    flex: none;
    display: flex;
    flex-direction: column;
    background: var(--td-bg-color-container);
    border-right: 1px solid var(--td-component-stroke);
  }

  &__brand {
    padding: 20px 16px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  &__brand-name { font-size: 15px; font-weight: 500; color: var(--td-text-color-primary); }
  &__tenant { font-size: 12px; color: var(--td-text-color-placeholder); }

  &__nav-foot { margin-top: auto; padding: 12px 8px; }

  &__main { flex: 1; min-width: 0; display: flex; flex-direction: column; }

  &__topbar {
    height: 56px;
    flex: none;
    padding: 0 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    background: var(--td-bg-color-container);
    border-bottom: 1px solid var(--td-component-stroke);
  }

  &__crumb { font-size: 13px; color: var(--td-text-color-secondary); }
  &__user { font-size: 13px; color: var(--td-text-color-primary); }

  &__content {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 24px;
  }
}
</style>
