/**
 * eslint.config.js — harness 插件的 lint 配置（ESLint flat config）
 *
 * 职责:
 *   - no-undef / no-unused-vars: 基于真实 AST 检查未定义引用与死代码
 *   - 统一代码风格: CommonJS + neostandard（2 空格、单引号、无分号、函数名后空格）
 *
 * 约束:
 *   - 只进 devDependencies。插件被安装后必须 node 直跑、零运行时依赖（dependencies 为空）
 *
 * 用法:
 *   npm run lint        检查
 *   npm run lint:fix    自动修复风格问题
 */

const neostandard = require('neostandard')

module.exports = [
  {
    // node_modules 与 graphify-out 是外部依赖或生成物
    ignores: ['node_modules/**', 'graphify-out/**']
  },

  ...neostandard({
    // 现有代码是 CommonJS + 无分号的 standard 风格，与 neostandard 默认一致
    noStyle: false,
    semi: false,
    globals: ['process', 'console', 'Buffer', '__dirname', '__filename', 'module', 'require', 'exports']
  }),

  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs'
    },
    rules: {
      // ── 核心规则 ──
      'no-undef': 'error',
      'no-unused-vars': ['error', {
        args: 'none', // 大量 JSDoc 化的回调保留形参名做文档，不视为未用
        caughtErrors: 'none' // catch (e) 里静默吞掉是本项目的既定模式（debug 旁路 / 容错降级）
      }],

      // ── 与现有代码风格冲突、暂不强制的项 ──
      // 现有代码大量使用中文标点与长行注释，行宽限制会产出上千条噪音
      '@stylistic/max-len': 'off',
      // 现有 JSON 输出拼接常用多行三元，格式化会改变可读性
      '@stylistic/multiline-ternary': 'off',
      // camelcase: hook 输入契约字段是 tool_name / tool_input / file_path（宿主定义，不能改）
      camelcase: 'off',
      // 大量输出是「给 Agent 照抄的命令模板」，其中的 ${CLAUDE_PLUGIN_ROOT} 必须保持字面量，
      // 改成真插值反而会输出空串 —— 这类字符串是刻意的，规则在此处只有误报
      'no-template-curly-in-string': 'off'
    }
  }
]
