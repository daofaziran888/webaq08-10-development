// 交接台 → 接办理校对 → 按有效校对结论签发 → 补档核对 的端到端规则测试。
import { beforeEach, describe, expect, it } from 'vitest'

import { resetModule, createEntry, listEntries, runAction } from '@/api/local-service'
import { saveRows } from '@/data/local-store'
import { resetFlowState } from '@/data/flow-store'
import type { EntryRow } from '@/data/types'
import { lookupPublication, runPublicationOperation } from './publication-workflow'
import {
  acceptHandover,
  completeHandoverProofing,
  confirmSupplement,
  delegateSupplement,
  handoverArticleCode,
  handoverLedger,
  handoverPendingPayload,
  handoverReceiptPayload,
  listHandoverPending,
  listHeldMaterials,
  listSupplements,
  materialBody,
  openSupplementBasis,
  readSupplementOutcome,
  registerHeldMaterial,
  releaseMaterial,
  resolveSignDecision,
  returnSupplement,
  signApproval,
  submitSupplementResult,
  takeSupplement,
  verifySubmittedOpinions,
} from './handover-workflow'

const A = 'GB2026-101'
const B = 'GB2026-102'

function reset() {
  resetModule('article')
  resetModule('handover')
  resetModule('proofing')
  resetModule('approval')
  resetModule('publish')
  resetModule('archive')
  saveRows('proofing', [])
  saveRows('handover', [])
  saveRows('approval', [])
  saveRows('article', [])
  resetFlowState()
}

function article(code: string, title: string, owner = '原编辑') {
  saveRows('article', [
    ...listEntries('article').items,
    { id: Math.max(0, ...listEntries('article').items.map((row) => Number(row.id))) + 1, status: '已核准', pending: false, abnormal: false, '文稿标题': title, '发文单位': '试点单位', '公报编号': code, '文稿标识': code, '经手编辑': owner, '登记日期': '2026-12-01', '备注': '' },
  ])
}

function handover(code: string, from: string, to: string, carry: '通过' | '退稿', opinion: string) {
  const created = createEntry('handover', {
    交出编辑: from,
    接手编辑: to,
    交接文稿: code,
    交来校对结论: carry,
    交来意见: opinion,
    交接标识: `交接-${code}`,
    关联校对回执: '',
    经手编辑: from,
    登记日期: '2026-12-01',
    备注: '',
  })
  return created.id!
}

function approval(code: string, signer: string): number {
  const created = createEntry('approval', {
    文稿编号: code,
    签发人: signer,
    签发日期: '2026-12-02',
    审签标识: `APR-${code}`,
    经手编辑: signer,
    登记日期: '2026-12-02',
    备注: '',
  })
  return created.id!
}

function proofing(code: string, editor: string, opinion: string, status = '已核准'): number {
  const created = createEntry('proofing', {
    文稿编号: code,
    校对人: editor,
    校对意见: opinion,
    校对标识: `PRF-${code}-${editor}`,
    关联交接: '',
    经手编辑: editor,
    登记日期: '2026-12-01',
    备注: '',
  })
  runAction('proofing', created.id!, '提交校对')
  if (status !== '已核准') {
    // 暂缓材料保持未提交状态
    const rows = listEntries('proofing').items.map((row) => (row.id === created.id ? { ...row, status } : row))
    saveRows('proofing', rows)
  }
  return created.id!
}

function rowsOf(key: string): EntryRow[] {
  return listEntries(key).items
}

beforeEach(reset)

describe('交接台两条待办与回执归属', () => {
  it('接办与办结两条待办都关联原指派稿件，办结回执指回同一交接', () => {
    article(A, '甲稿')
    article(B, '乙稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿校对通过')
    const hB = handover(B, '原编辑', '接班人', '通过', '乙稿校对通过')

    const pending = listHandoverPending()
    expect(pending.accept.map((item) => item.handover.id)).toEqual([hA, hB])
    expect(pending.accept.every((item) => handoverArticleCode(item.handover) === A || handoverArticleCode(item.handover) === B)).toBe(true)

    expect(acceptHandover(hA).ok).toBe(true)
    expect(acceptHandover(hB).ok).toBe(true)
    const afterAccept = listHandoverPending()
    expect(afterAccept.accept).toHaveLength(0)
    expect(afterAccept.complete.map((item) => item.handover.id)).toEqual([hA, hB])

    const doneA = completeHandoverProofing(hA)
    const doneB = completeHandoverProofing(hB)
    expect(doneA.ok && doneB.ok).toBe(true)
    const ledger = handoverLedger()
    const itemA = ledger.find((item) => item.handover.id === hA)!
    expect(itemA.completedProofing?.id).toBe(doneA.proofingId)
    expect(String(itemA.completedProofing?.['文稿编号'])).toBe(A)
    expect(String(itemA.completedProofing?.['关联交接'])).toBe(String(hA))
    expect(itemA.handover['关联校对回执']).toBe(String(doneA.proofingId))
  })
})

describe('材料暂缓与响应体字节', () => {
  function byteSize(value: string): number {
    return new TextEncoder().encode(value).length
  }

  it('乙稿完整材料变大不会增加待办/回执两段传输', () => {
    article(A, '甲稿')
    article(B, '乙稿')
    handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
    handover(B, '原编辑', '接班人', '通过', '乙稿交接通过')

    const groupSizes: number[] = []
    for (const materialSize of [32, 64000]) {
      reset()
      article(A, '甲稿')
      article(B, '乙稿')
      const hA2 = handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
      const hB2 = handover(B, '原编辑', '接班人', '通过', '乙稿交接通过')
      // 冷打开：先取第一段——两条待办可办理。
      const pendingWindow = byteSize(handoverPendingPayload())
      expect(listHandoverPending().accept).toHaveLength(2)

      registerHeldMaterial({
        article: B,
        editor: '乙校员',
        opinion: '乙稿通过（未提交）',
        body: '乙'.repeat(materialSize),
        handoverId: hB2,
      })

      // 第二段——首次接办到两份回执出现。
      acceptHandover(hA2)
      acceptHandover(hB2)
      const pendingAfter = byteSize(handoverPendingPayload())
      completeHandoverProofing(hA2)
      completeHandoverProofing(hB2)
      const receipts = byteSize(handoverReceiptPayload())
      groupSizes.push(pendingWindow + pendingAfter + receipts)

      expect(listHeldMaterials().some((row) => row.article === B)).toBe(true)
      const pendingText = handoverPendingPayload()
      expect(pendingText.includes('乙乙')).toBe(false)
    }
    // 乙稿材料从 32 字节扩到 64000 字节，两段传输的字节数保持同一量级。
    expect(groupSizes[1] - groupSizes[0]).toBeLessThan(200)
  })

  it('同一条记录的长短备注会改变载荷，可作对照基线', () => {
    article(A, '甲稿')
    handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
    article(B, '乙稿')
    const hB = handover(B, '原编辑', '接班人', '通过', '乙稿交接通过')
    const shortSize = byteSize(handoverPendingPayload())

    // 只改交接备注，不改任何材料。
    const rows = rowsOf('handover').map((row) => (
      Number(row.id) === hB ? { ...row, 备注: '长备注'.repeat(200) } : row
    ))
    saveRows('handover', rows)
    const longSize = byteSize(handoverPendingPayload())
    expect(longSize - shortSize).toBeGreaterThan(1000)
  })

  it('暂缓材料的正文在放行前不可读，放行后才返回', () => {
    article(A, '甲稿')
    const material = registerHeldMaterial({ article: A, editor: '甲校员', opinion: '甲稿通过', body: '正文'.repeat(100) })
    expect(materialBody(material.id!)).toBeNull()
    releaseMaterial(material.id!)
    expect(materialBody(material.id!)).toBe('正文'.repeat(100))
  })
})

describe('签发按当时有效的校对结论执行', () => {
  it('交接回执的退稿会当场拒签，签发人可在办理依据中查到', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '退稿', '甲稿退稿意见')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    const apr = approval(A, '签发人')

    const outcome = runPublicationOperation(A, 'sign', apr)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('拒签')
    expect(resolveSignDecision(A).allowed).toBe(false)
    const publication = lookupPublication(A)
    expect(publication.approval.find((row) => row.id === apr)?.status).not.toBe('已核准')
  })

  it('交接通过的稿允许签发', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    const apr = approval(A, '签发人')

    const outcome = runPublicationOperation(A, 'sign', apr)
    expect(outcome.ok).toBe(true)
    expect(lookupPublication(A).approval.find((row) => row.id === apr)?.status).toBe('已核准')
  })

  it('未提交的暂缓通过材料不影响已办结的退稿回执', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '退稿', '甲稿退稿')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    registerHeldMaterial({ article: A, editor: '原校员', opinion: '甲稿通过（迟到）' })

    expect(resolveSignDecision(A).allowed).toBe(false)
  })
})

describe('迟到材料不改写已冻结的拒签依据', () => {
  it('拒签后放行迟到的通过意见，办理依据仍查到原退稿', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    // 原经手人稍后从校对台为甲稿另行提交退稿意见。
    proofing(A, '原校员', '甲稿退稿')
    const held = registerHeldMaterial({ article: A, editor: '原校员', opinion: '甲稿通过（迟到）', body: '迟到材料正文' })
    const apr = approval(A, '签发人')

    const first = signApproval(A, apr)
    expect(first.result).toBe('rejected')
    expect(first.basis.some((item) => item.source === '实际退稿')).toBe(true)

    releaseMaterial(held.id!)

    // 已冻结的签发尝试依据不变，重新打开甲稿办理依据仍查到原退稿。
    const second = signApproval(A, apr)
    expect(second.result).toBe('rejected')
    expect(second.basis.map((item) => item.opinion).join()).toContain('甲稿退稿')
    // 迟到的通过意见仍可查看，但不能成为本次拒签依据。
    expect(rowsOf('proofing').some((row) => String(row['校对意见']).includes('迟到'))).toBe(true)
  })

  it('放行后补档核对打开的是原经手人提交的退稿记录', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    proofing(A, '原校员', '甲稿退稿')
    const held = registerHeldMaterial({ article: A, editor: '原校员', opinion: '甲稿通过（迟到）' })
    const apr = approval(A, '签发人')
    signApproval(A, apr)
    releaseMaterial(held.id!)

    const supplement = listSupplements()[0]
    expect(supplement.article).toBe(A)
    const opened = openSupplementBasis(supplement.id)
    expect(opened.ok).toBe(true)
    expect(opened.record?.['校对意见']).toBe('甲稿退稿')
    expect(opened.record?.['校对人']).toBe('原校员')
  })
})

describe('补档核对：接手、转交、结案', () => {
  function bootstrap() {
    article(A, '甲稿')
    article(B, '乙稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿交接通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    // 原经手人从校对台另行提交退稿意见，形成实际退稿记录。
    proofing(A, '原校员', '甲稿退稿')
    const apr = approval(A, '签发人')
    expect(signApproval(A, apr).result).toBe('rejected')
    // 乙稿照常签发，便于对照。
    const hB = handover(B, '原编辑', '接班人', '通过', '乙稿通过')
    acceptHandover(hB)
    completeHandoverProofing(hB)
    const aprB = approval(B, '签发人')
    expect(signApproval(B, aprB).result).toBe('signed')
    return listSupplements()[0]
  }

  it('签发人先办完下一轮签发也不能顶替历史补档', () => {
    const supplement = bootstrap()
    const nextApr = approval(A, '签发人')
    // 旧退稿已用于上一轮拒签；下一轮审签是新的一轮，可以按新结论签发。
    const next = signApproval(A, nextApr)
    expect(next.result).toBe('signed')

    const result = takeSupplement(supplement.id, '档案员')
    expect(result.ok).toBe(true)
    expect(result.record?.['校对意见']).toBe('甲稿退稿')

    // 未提交本次补核前不能结案。
    const premature = confirmSupplement(supplement.id, '档案员')
    expect(premature.ok).toBe(false)

    const submitted = submitSupplementResult(supplement.id, '档案员', '原退稿已核查，补档通过')
    expect(submitted.ok).toBe(true)
    const confirmed = confirmSupplement(supplement.id, '档案员')
    expect(confirmed.ok).toBe(true)
    expect(confirmed.ledger?.basisType).toBe('实际退稿')
    expect(confirmed.ledger?.checker).toBe('档案员')
  })

  it('转给原经手人后，只按历史待办旧回执不能提前结案', () => {
    const supplement = bootstrap()
    const oldReceipt = rowsOf('proofing').find((row) => String(row['校对意见']) === '甲稿退稿')!

    takeSupplement(supplement.id, '档案员')
    expect(delegateSupplement(supplement.id, '接班人').ok).toBe(true)

    const early = confirmSupplement(supplement.id, '档案员')
    expect(early.ok).toBe(false)
    expect(early.message).toContain('尚未')

    const read = readSupplementOutcome(supplement.id)
    expect(read.ok).toBe(false)
    expect(read.message).toContain('尚未提交')

    const submitted = submitSupplementResult(supplement.id, '接班人', '原经手人复核：退稿成立')
    expect(submitted.ok).toBe(true)
    // 旧回执不是这次补核的回执。
    expect(String(oldReceipt['校对标识'])).not.toBe(`补核回执-${supplement.id}-接班人`)

    const confirmed = confirmSupplement(supplement.id, '档案员')
    expect(confirmed.ok).toBe(true)
    expect(confirmed.ledger?.checker).toBe('接班人')
    expect(confirmed.ledger?.basis).toContain('甲稿退稿')
  })

  it('原经手人复核后交还档案员确认', () => {
    const supplement = bootstrap()
    takeSupplement(supplement.id, '档案员')
    delegateSupplement(supplement.id, '接班人')
    // 只交还、不带复核结论：本次补核仍未实际提交。
    expect(returnSupplement(supplement.id, '接班人', '退稿属实').ok).toBe(true)
    expect(confirmSupplement(supplement.id, '档案员').ok).toBe(false)
    expect(readSupplementOutcome(supplement.id).ok).toBe(false)

    // 复核结论随交还一并提交，档案员再确认。
    expect(returnSupplement(supplement.id, '接班人', '复核完成', '复核后退稿属实').ok).toBe(true)
    const confirmed = confirmSupplement(supplement.id, '档案员')
    expect(confirmed.ok).toBe(true)
    expect(confirmed.ledger?.checker).toBe('接班人')
  })

  it('原经手人以接手身份办完，档案员读取实际结案结果', () => {
    const supplement = bootstrap()
    takeSupplement(supplement.id, '档案员')
    delegateSupplement(supplement.id, '接班人')
    submitSupplementResult(supplement.id, '接班人', '原经手人亲办：退稿成立')
    const read = readSupplementOutcome(supplement.id)
    expect(read.ok).toBe(true)
    expect(read.conclusion).toContain('原经手人亲办')
    expect(read.actualChecker).toBe('接班人')
    // 档案员在补档确认页实际确认后，读取的是实际结案人。
    confirmSupplement(supplement.id, '档案员')
    const closed = readSupplementOutcome(supplement.id)
    expect(closed.ok).toBe(true)
    expect(closed.actualChecker).toBe('接班人')
  })

  it('档案员已接手后转交，原页仍停在确认页，旧经办回执不能提前办结', () => {
    const supplement = bootstrap()
    takeSupplement(supplement.id, '档案员')
    // 档案员先留下一条“旧经办回执”，随后实际转给原经手人。
    submitSupplementResult(supplement.id, '档案员', '档案员初步意见')
    delegateSupplement(supplement.id, '接班人')

    // 转交后的原页第一次提交：即使有旧经办回执，也应说明原经手人尚未提交。
    const first = confirmSupplement(supplement.id, '档案员')
    expect(first.ok).toBe(false)
    expect(first.message).toContain('尚未')
    expect(readSupplementOutcome(supplement.id).ok).toBe(false)

    // 原经手人实办后，档案员仍从原页确认。
    submitSupplementResult(supplement.id, '接班人', '原经手人接手办结')
    const confirmed = confirmSupplement(supplement.id, '档案员')
    expect(confirmed.ok).toBe(true)
    expect(confirmed.ledger?.checker).toBe('接班人')
    expect(confirmed.ledger?.conclusion).toContain('原经手人接手办结')
  })

  it('签发人当场核对交接台已提交的意见', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    const check = verifySubmittedOpinions(hA)
    expect(check.receipts.length).toBe(1)
    expect(check.message).toContain('甲稿通过')
  })
})

describe('对照：未提交退稿的交接允许签发', () => {
  it('交接夹带通过、实际没有退稿时允许签发', () => {
    article(A, '甲稿')
    const hA = handover(A, '原编辑', '接班人', '通过', '甲稿通过')
    acceptHandover(hA)
    completeHandoverProofing(hA)
    const apr = approval(A, '签发人')
    expect(signApproval(A, apr).result).toBe('signed')
  })
})
