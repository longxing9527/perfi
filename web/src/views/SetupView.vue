<script setup lang="ts">
import { reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { auth, refreshMe } from '../store.ts';

const router = useRouter();
const form = reactive({
  orgName: '我的组织',
  timezone: 'Asia/Shanghai',
  username: '',
  displayName: '',
  password: '',
  confirm: '',
});
const busy = ref(false);
const error = ref('');

const timezones = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Asia/Bangkok',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
];

async function submit() {
  error.value = '';
  if (!form.username.trim()) {
    error.value = '请填写管理员账号';
    return;
  }
  if (form.password.length < 8) {
    error.value = '密码至少 8 位';
    return;
  }
  if (form.password !== form.confirm) {
    error.value = '两次输入的密码不一致';
    return;
  }
  busy.value = true;
  try {
    await api('/setup', {
      method: 'POST',
      body: {
        orgName: form.orgName.trim() || '我的组织',
        timezone: form.timezone.trim() || 'Asia/Shanghai',
        username: form.username.trim(),
        displayName: form.displayName.trim() || form.username.trim(),
        password: form.password,
      },
    });
    auth.initialized = true;
    await refreshMe();
    router.push('/');
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="auth-wrap">
    <div class="auth-card" style="max-width: 520px">
      <div class="auth-logo">
        <div class="brand-mark"><img src="/icon.svg" alt="Perfi 图标" /></div>
        <div>
          <div class="auth-title">初始化 Perfi</div>
          <div class="small muted">让每次会议都闭环 · 首次使用设置</div>
        </div>
      </div>
      <p class="auth-sub">创建组织与首位管理员账号。所有数据保存在本机，之后可在「组织与系统设置」中继续添加成员、配置模型与通知渠道。</p>
      <form @submit.prevent="submit">
        <div class="form-grid">
          <div class="field">
            <label class="field-label" for="setup-org">组织名称</label>
            <input id="setup-org" v-model="form.orgName" class="input" maxlength="80" placeholder="例如：星海科技" />
          </div>
          <div class="field">
            <label class="field-label" for="setup-tz">组织时区</label>
            <input id="setup-tz" v-model="form.timezone" class="input" list="tz-list" placeholder="Asia/Shanghai" />
            <datalist id="tz-list">
              <option v-for="z in timezones" :key="z" :value="z" />
            </datalist>
            <div class="hint">到期日、逾期与提醒按组织时区计算</div>
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label class="field-label" for="setup-username">管理员账号</label>
            <input id="setup-username" v-model="form.username" class="input" autocomplete="username" placeholder="2-32 位字母、数字、._-" />
          </div>
          <div class="field">
            <label class="field-label" for="setup-name">显示姓名</label>
            <input id="setup-name" v-model="form.displayName" class="input" placeholder="例如：张敏" />
          </div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label class="field-label" for="setup-password">管理员密码</label>
            <input id="setup-password" v-model="form.password" class="input" type="password" autocomplete="new-password" placeholder="至少 8 位" />
          </div>
          <div class="field">
            <label class="field-label" for="setup-confirm">确认密码</label>
            <input id="setup-confirm" v-model="form.confirm" class="input" type="password" autocomplete="new-password" placeholder="再次输入密码" />
          </div>
        </div>
        <div v-if="error" class="banner banner-danger mb-2">{{ error }}</div>
        <button class="btn btn-primary btn-lg" type="submit" style="width: 100%" :disabled="busy">
          {{ busy ? '正在初始化…' : '完成初始化并进入 Perfi' }}
        </button>
      </form>
    </div>
  </div>
</template>
