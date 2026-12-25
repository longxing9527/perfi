<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { api, errorMessage } from '../api.ts';
import { auth, refreshMe, toast } from '../store.ts';

const router = useRouter();
const profile = reactive({ displayName: '', email: '' });
const pwd = reactive({ currentPassword: '', newPassword: '', confirm: '' });
const busy = ref('');
const teams = ref<any[]>([]);

async function load() {
  profile.displayName = auth.user?.displayName ?? '';
  profile.email = auth.user?.email ?? '';
  try {
    const res = await api('/teams');
    teams.value = res.teams ?? [];
  } catch {
    teams.value = [];
  }
}

async function saveProfile() {
  if (!profile.displayName.trim()) {
    toast('显示姓名不能为空', 'error');
    return;
  }
  busy.value = 'profile';
  try {
    await api('/me', { method: 'PATCH', body: { displayName: profile.displayName.trim(), email: profile.email.trim() } });
    await refreshMe();
    toast('个人资料已更新');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

async function changePassword() {
  if (!pwd.currentPassword) {
    toast('请输入当前密码', 'error');
    return;
  }
  if (pwd.newPassword.length < 8) {
    toast('新密码至少 8 位', 'error');
    return;
  }
  if (pwd.newPassword !== pwd.confirm) {
    toast('两次输入的新密码不一致', 'error');
    return;
  }
  busy.value = 'password';
  try {
    await api('/me', { method: 'PATCH', body: { currentPassword: pwd.currentPassword, password: pwd.newPassword } });
    toast('密码已修改，请重新登录');
    auth.user = null;
    auth.unreadCount = 0;
    router.push('/login');
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    busy.value = '';
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>个人设置</h1>
        <div class="sub">更新显示姓名、邮箱与登录密码；密码修改后当前会话会失效，需要重新登录。</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>账号信息</h2></div>
      <div class="card-body">
        <div class="kv" style="max-width: 520px">
          <div class="k">账号</div>
          <div class="mono">{{ auth.user?.username }}</div>
          <div class="k">角色</div>
          <div>{{ auth.user?.isAdmin ? '管理员' : '成员' }}</div>
          <div class="k">所属团队</div>
          <div>
            <span v-if="(auth.user?.teamIds ?? []).length === 0" class="muted">暂无</span>
            <span v-for="tid in auth.user?.teamIds ?? []" :key="tid" class="tag" style="margin: 1px 4px 1px 0">
              {{ teams.find((t) => t.id === tid)?.name ?? tid }}
            </span>
          </div>
        </div>
        <div class="divider"></div>
        <div class="form-grid">
          <div class="field">
            <label class="field-label">显示姓名</label>
            <input v-model="profile.displayName" class="input" maxlength="60" />
          </div>
          <div class="field">
            <label class="field-label">邮箱（用于接收邮件通知，可选）</label>
            <input v-model="profile.email" class="input" type="email" placeholder="name@example.com" />
          </div>
        </div>
        <button class="btn btn-primary" :disabled="busy === 'profile'" @click="saveProfile">保存资料</button>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>修改密码</h2></div>
      <div class="card-body">
        <div class="form-grid-3">
          <div class="field">
            <label class="field-label">当前密码</label>
            <input v-model="pwd.currentPassword" class="input" type="password" autocomplete="current-password" />
          </div>
          <div class="field">
            <label class="field-label">新密码（至少 8 位）</label>
            <input v-model="pwd.newPassword" class="input" type="password" autocomplete="new-password" />
          </div>
          <div class="field">
            <label class="field-label">确认新密码</label>
            <input v-model="pwd.confirm" class="input" type="password" autocomplete="new-password" />
          </div>
        </div>
        <button class="btn btn-primary" :disabled="busy === 'password'" @click="changePassword">修改密码</button>
      </div>
    </div>
  </div>
</template>
