// @ts-check
import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettier from 'eslint-config-prettier'
import globals from 'globals'

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**'],
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      // TS 已通过 strict 编译处理类型与未定义符号，关闭 no-undef 避免误报
      'no-undef': 'off',
      // 未使用变量降为 warn（strict 编译已拦截，这里仅提示）
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
  {
    files: ['**/*.ts'],
    rules: {
      // 关闭与 Prettier 冲突的格式规则（由 prettier --check 负责格式）
      ...prettier.rules,
    },
  },
)
