<!--Login page (/login) — a reserved entry with no login logic yet: the product runs as the local user, and
 this page only states that sign-in is not available. It keeps the product light/dark theme (light = white
 base, dark = black base) and the same flat card shell as the former login form.-->

<template>
  <div class="login-page">
    <div class="login-backdrop" aria-hidden="true"></div>

    <div class="login-inner">
      <div class="brand-mark"><AnywhereLogo :size="44" /><span>{{ t('app.title') }}</span></div>
      <div class="brand-slogan">{{ t("login.brandSlogan") }}</div>

      <el-alert
        class="login-alert"
        type="info"
        :closable="false"
        show-icon
        :title="t('login.notAvailable')"
      />

      <el-button type="primary" size="large" class="login-submit" data-testid="login-back" @click="goHome">
        {{ t("login.backToApp") }}
      </el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import AnywhereLogo from "../components/common/AnywhereLogo.vue";

import { router } from "../router";
import { useLocale } from "../composables/useLocale";

const { t } = useLocale();

function goHome(): void {
  void router.replace({ name: "home" });
}
</script>

<style scoped>
/* The background follows the product light/dark theme: light = white base with a subtle gradient, dark = black base with a subtle gradient;
 * the theme colour is used only on the brand wordmark and the button. */
.login-page {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: var(--color-bg-secondary);
}

.login-backdrop {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(
      680px 680px at 84% 10%,
      color-mix(in srgb, var(--color-primary) 9%, transparent) 0%,
      transparent 70%
    ),
    linear-gradient(
      165deg,
      var(--color-bg-primary) 0%,
      var(--color-bg-secondary) 62%,
      color-mix(in srgb, var(--color-bg-tertiary) 55%, var(--color-bg-secondary)) 100%
    );
}

/* Login module as a flat card: no shadow, only a background, a hairline border and rounded corners. */
.login-inner {
  position: relative;
  z-index: 1;
  box-sizing: border-box;
  width: min(var(--size-100), calc(100vw - var(--size-12)));
  padding: var(--space-11) var(--space-10) var(--space-10);
  display: flex;
  flex-direction: column;
  align-items: center;
  background: var(--color-bg-primary);
  border: 1px solid color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  border-radius: var(--radius-lg);
}

.brand-mark {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  color: var(--color-primary);
  font-size: var(--font-size-display);
  font-weight: 700;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.brand-slogan {
  margin-top: var(--space-2-5);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-md);
  letter-spacing: 0.5px;
}

.login-alert {
  width: 100%;
  margin-top: var(--space-9);
}

.login-submit {
  width: 100%;
  height: var(--size-11-5);
  margin-top: var(--space-6);
  border-radius: var(--radius-medium);
  font-weight: 500;
  letter-spacing: 1px;
}
</style>
