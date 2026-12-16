#!/usr/bin/env node
/**
 * dev-pass.test.js — 开发通行证「无时间有效期」语义锁定
 *
 * 覆盖 2026-12 去掉 dev-pass 时长限制后的契约:
 *   1. 签发的凭证不含 expiresAt 字段，保留 issuedAt / reason
 *   2. 第二参数语义变更：现在是 reason（字符串），不再是 ttl 数值
 *   3. checkDevPass 只看凭证文件是否存在且可解析，不看任何时间字段
 *   4. 损坏的凭证文件被幂等清理
 *   5. 撤销后返回 invalid（可写性仍由相位决定，见 enforce-dev-pass.js）
 *
 * 注意: checkDevPass 扫描全部 Story 目录并返回第一个有效凭证（既有语义），
 * 因此每个 section 前清空沙箱中的 dev-pass，确保断言不依赖遍历顺序。
 *
 * 用法:
 *   node scripts/__tests__/dev-pass.test.js
 *   npm test            （在 plugins/harness 下，run-all.js 自动发现）
 */

const fs = require('fs')
const path = require('path')
const { makeSandbox, ok, section, summarize } = require('./_helpers')

// 沙箱必须在 require dev-pass.js 之前建好：paths.js 的 PROJECT_ROOT / PLANS_DIR
// 在模块加载期求值，晚设环境变量会读到真实项目目录。
const sandbox = makeSandbox('harness-dev-pass-')
const { issueDevPass, revokeDevPass, checkDevPass } = require('../lib/dev-pass')
const { ARTIFACT } = require('../lib/artifacts')
const { listStoryDirs } = require('../lib/paths')

const passPath = id => path.join(sandbox.storyDir(id), ARTIFACT.DEV_PASS)

/** 清空沙箱中所有 Story 的 dev-pass，保证单凭证场景 */
function clearAllPasses () {
  for (const dir of listStoryDirs()) {
    const fp = path.join(sandbox.plansDir, dir, ARTIFACT.DEV_PASS)
    if (fs.existsSync(fp)) fs.unlinkSync(fp)
  }
}

section('1. 签发凭证无时间字段')
clearAllPasses()
const pass = issueDevPass('STORY-T1')
ok('不含 expiresAt', !('expiresAt' in pass), JSON.stringify(pass))
ok('含 issuedAt', typeof pass.issuedAt === 'string' && !Number.isNaN(Date.parse(pass.issuedAt)))
ok('含 reason，默认值为 Phase 2 development', pass.reason === 'Phase 2 development')
ok('phase 固定为 2', pass.phase === 2)

section('2. 第二参数是 reason 而非 ttl')
clearAllPasses()
const pass2 = issueDevPass('STORY-T2', 'Fix loop round 1/2')
ok('reason 被写入凭证', pass2.reason === 'Fix loop round 1/2', pass2.reason)
ok('仍不含 expiresAt', !('expiresAt' in pass2))

section('3. 凭证存在即有效（无时长判定）')
const checked = checkDevPass()
ok('checkDevPass 返回 valid', checked.valid === true)
ok('storyId 为签发凭证的 Story', checked.storyId === 'STORY-T2', checked.storyId)
// 人为把 issuedAt 改成很旧的时间，凭证仍应有效（证明不看任何时间字段）
const fp = passPath('STORY-T2')
const passObj = JSON.parse(fs.readFileSync(fp, 'utf-8'))
passObj.issuedAt = '2000-01-01T00:00:00.000Z'
fs.writeFileSync(fp, JSON.stringify(passObj, null, 2))
ok('旧签发时间仍判定有效', checkDevPass().valid === true)

section('4. 损坏文件被清理')
clearAllPasses()
fs.mkdirSync(sandbox.storyDir('STORY-BAD'), { recursive: true })
fs.writeFileSync(passPath('STORY-BAD'), '{ not json')
const afterBad = checkDevPass()
ok('损坏文件被清理后返回 invalid', afterBad.valid === false && afterBad.storyId === null, JSON.stringify(afterBad))
ok('损坏文件已从磁盘删除', !fs.existsSync(passPath('STORY-BAD')))

section('5. 撤销后不可写')
clearAllPasses()
issueDevPass('STORY-GONE')
ok('撤销前 valid', checkDevPass().valid === true)
revokeDevPass('STORY-GONE')
ok('撤销后 invalid', checkDevPass().valid === false)

summarize(sandbox)
