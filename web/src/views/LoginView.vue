<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { refreshMe } from '../store.ts';

const route = useRoute();
const router = useRouter();
const form = reactive({ username: '', password: '' });
const busy = ref(false);
const error = ref('');

async function submit() {
  error.value = '';
  if (!form.username.trim() || !form.password) {
    error.value = '请输入账号和密码';
    return;
  }
  busy.value = true;
  try {
    await api('/auth/login', { method: 'POST', body: { username: form.username.trim(), password: form.password } });
    const ok = await refreshMe();
    if (!ok) {
      error.value = '登录状态未生效，请检查浏览器 Cookie 设置';
      return;
    }
    const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') ? route.query.redirect : '/';
    router.push(redirect);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="auth-wrap">
    <div class="auth-card">
      <div class="auth-logo">
        <div class="brand-mark"><img src="/icon.svg" alt="Perfi 图标" /></div>
        <div>
          <div class="auth-title">Perfi · 会议智能督办</div>
          <div class="small muted">让每次会议都闭环</div>
        </div>
      </div>
      <p class="auth-sub">使用管理员或团队成员账号登录。</p>
      <form @submit.prevent="submit">
        <div class="field">
          <label class="field-label" for="login-username">账号</label>
          <input id="login-username" v-model="form.username" class="input" autocomplete="username" autofocus placeholder="用户名" />
        </div>
        <div class="field">
          <label class="field-label" for="login-password">密码</label>
          <input id="login-password" v-model="form.password" class="input" type="password" autocomplete="current-password" placeholder="密码" />
        </div>
        <div v-if="error" class="banner banner-danger mb-2">{{ error }}</div>
        <button class="btn btn-primary btn-lg" type="submit" style="width: 100%" :disabled="busy">
          {{ busy ? '正在登录…' : '登录' }}
        </button>
      </form>
    </div>
    <div class="lx-foot">LongXing出品</div>
  </div>
</template>

<style scoped>
.lx-foot { position: fixed; bottom: 10px; left: 0; right: 0; text-align: center; font-size: 10px; color: #ccd6e0; letter-spacing: 0.08em; pointer-events: none; }
</style>
