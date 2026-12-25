// @ts-check
import js from '@eslint/js'
import pluginVue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'public/**',
      '.vite/**',
      'tests/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,vue}'],
    languageOptions: {
      // 浏览器 + ES 全局（console/document/window/setInterval 等）
      globals: {
        ...globals.browser,
        ...globals.es2022,
      },
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...pluginVue.configs['flat/essential'],
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.vue'],
      },
    },
  },
  {
    files: ['**/*.{ts,vue}'],
    rules: {
      // TS 已通过 vue-tsc strict 处理类型与未定义符号，关闭 no-undef 避免误报
      'no-undef': 'off',
      // 未使用变量降为 warn（strict 编译已拦截，这里仅提示）
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    // 既有单字组件 Sidebar（经 import 局部使用，非全局注册），豁免 multi-word 规则
    files: ['src/components/sidebar/Sidebar.vue'],
    rules: {
      'vue/multi-word-component-names': 'off',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs,ts,vue}'],
    rules: {
      // 关闭与 Prettier 冲突的格式规则（由 prettier --check 负责格式）
      ...prettier.rules,
    },
  },
)
