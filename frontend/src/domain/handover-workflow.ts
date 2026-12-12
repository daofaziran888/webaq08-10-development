// 编务交接 → 接办理校对 → 按实际校对结论签发 → 补档核对。
//
// 核心约束：
// 1. 交接台的两条待办（接办 / 办结校对）各自关联原指派稿件。
// 2. 签发按「签发那一刻」该稿实际有效的校对结论执行：已办结的交接回执优先于
//    尚未提交的夹带结论；已有的实际退稿意见永远优先于迟到的通过意见。
// 3. 被拒签的那一笔签发尝试冻结当时的办理依据，之后的迟到材料不能改写它。
// 4. 补档核对只认真正参加这次补核的人提交的回执，历史待办里的旧回执不算数。

import type { EntryRow } from '@/data/types'
import { createEntry, runAction } from '@/api/local-service'
import { allRows, listRows, saveRows } from '@/data/local-store'
import { readFlow, writeFlow, FLOW_KEYS } from '@/data/flow-store'
import { appendEvent } from '@/data/event-log'

type Json = Record<string, unknown>

export interface SignAttempt {
  id: number
  article: string
  approvalId: number
  signer: string
  result: 'signed' | 'rejected'
  decidedAt: string
  basis: SignBasis[]
  copyAtSign: { handover: Json[]; proofing: Json[] }
  reason: string
}

export interface ArchiveSupplement {
  id: number
  article: string
  approvalId: number
  consequenceId: number
  signAttemptId: number
  reason: string
  basis: SignBasis[]
  status: '待补核' | '已结案'
  checkBy: string
  checker: string
  handedFrom: string
  transferFrom: string
  transferTo: string
  pendingSince: string
  result: string
  actualChecker: string
  closedBy: string
  closedAt: string
}

export interface ArchiveLedgerEntry {
  id: number
  article: string
  supplementId: number
  basis: string
  basisType: string
  checker: string
  conclusion: string
  recordedAt: string
}

export interface WorkflowState {
  signAttempts: SignAttempt[]
  supplements: ArchiveSupplement[]
  archiveLedger: ArchiveLedgerEntry[]
  /** 材料放行：校对记录 id → 放行后重新参与判定的时间。 */
  proofingReleased: Record<string, string>
  materials: HandoverMaterial[]
}

/** 交接材料的元数据：正文单独存放，待办列表从不携带正文。 */
export interface HandoverMaterial {
  id: number
  article: string
  handoverId: number
  editor: string
  opinion: string
  status: '取件中' | '已放行'
  /** 材料正文的字节数，仅用于展示，不含正文。 */
  size: number
  createdAt: string
  releasedAt: string
}

/** 交接台「暂缓材料」列表的轻量视图：只带摘要，不带正文。 */
export interface HeldMaterialView {
  id: number
  article: string
  editor: string
  opinion: string
  status: string
  size: number
}

export interface SignBasis {
  source: '交接回执' | '实际退稿'
  recordId: number
  handoverId: number
  proofingId: number
  editor: string
  opinion: string
  completedAt: string
  status: '通过' | '退稿'
  effective: boolean
}

export interface SignDecision {
  allowed: boolean
  conclusion: '通过' | '退稿' | '无'
  reason: string
  basis: SignBasis[]
  copy: { handover: EntryRow[]; proofing: EntryRow[] }
}

const UNFINISHED_STATUSES = new Set(['拟稿', '待审读'])

function blankState(): WorkflowState {
  return { signAttempts: [], supplements: [], archiveLedger: [], proofingReleased: {}, materials: [] }
}

export function loadWorkflow(): WorkflowState {
  const raw = readFlow<Partial<WorkflowState>>(FLOW_KEYS.workflow, blankState())
  return {
    signAttempts: raw.signAttempts ?? [],
    supplements: raw.supplements ?? [],
    archiveLedger: raw.archiveLedger ?? [],
    proofingReleased: raw.proofingReleased ?? {},
    materials: raw.materials ?? [],
  }
}

export function saveWorkflow(state: WorkflowState): void {
  writeFlow(FLOW_KEYS.workflow, state)
}

export function newWorkflowState(): WorkflowState {
  return blankState()
}

function nextId(rows: { id: number }[]): number {
  return Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
}

function now(): string {
  return new Date().toISOString()
}

function text(value: unknown): string {
  return String(value ?? '')
}

function clause(opinion: string, type: '通过' | '退稿' | '无'): string {
  if (type === '退稿') return opinion.includes('不通过') ? '不通过' : '退稿'
  if (type === '通过') return opinion
  return ''
}

// ---------------------------------------------------------------------------
// 交接台
// ---------------------------------------------------------------------------

export interface HandoverItem {
  /** 接办待办（status = 拟稿）。 */
  accept: EntryRow | null
  /** 校对办结待办（已接办、待办结）。 */
  complete: EntryRow | null
  handover: EntryRow
  article: EntryRow | null
  carryOpinion: string
  carryConclusion: '通过' | '退稿' | ''
  completedProofing: EntryRow | null
}

export function handoverArticleCode(handover: EntryRow): string {
  const item = text(handover['交接文稿']).trim()
  if (!item) return ''
  const article = listRows('article').find((row) => {
    const code = text(row['公报编号'])
    const tag = text(row['文稿标识'])
    return code === item || tag === item || text(row['文稿标题']) === item
  })
  if (article) return text(article['公报编号']) || item
  return item
}

function linkedProofing(handover: EntryRow): EntryRow | null {
  const link = text(handover['关联校对回执'])
  if (!link) return null
  return listRows('proofing').find((row) => String(row.id) === link) ?? null
}

function latestHandoverFor(code: string): EntryRow | null {
  const matches = listRows('handover')
    .filter((row) => handoverArticleCode(row) === code && row.status !== '已撤回')
    .sort((a, b) => Number(a.id) - Number(b.id))
  return matches.length ? matches[matches.length - 1] : null
}

/**
 * 编务交接台账：两条待办（接办、办结校对）都带着原指派稿件，
 * 办结后回执通过「关联校对回执」指回同一条交接与原稿件。
 */
export function handoverLedger(): HandoverItem[] {
  return listRows('handover').map((handover) => {
    const article = listRows('article').find((row) => {
      const code = text(row['公报编号'])
      const tag = text(row['文稿标识'])
      const item = text(handover['交接文稿'])
      return item === code || item === tag
    })
    return {
      handover,
      article: article ?? null,
      accept: handover.status === '拟稿' ? handover : null,
      complete: handover.status === '待审读' ? handover : null,
      carryOpinion: text(handover['交来意见']),
      carryConclusion: text(handover['交来校对结论']) === '退稿' ? '退稿' : text(handover['交来校对结论']) === '通过' ? '通过' : '',
      completedProofing: linkedProofing(handover),
    }
  })
}

export function listHandoverPending(): { accept: HandoverItem[]; complete: HandoverItem[] } {
  const ledger = handoverLedger()
  return {
    accept: ledger.filter((item) => item.accept),
    complete: ledger.filter((item) => item.complete),
  }
}

/**
 * 冷打开后的两个传输窗口。payload 只带待办/回执需要的字段，
 * 不含暂缓材料的正文或字节数：乙稿材料再大，这两段也不会变大。
 */
export function handoverPendingPayload(): string {
  const pending = listHandoverPending()
  const view = (items: HandoverItem[]) => items.map((item) => ({
    handoverId: item.handover.id,
    article: handoverArticleCode(item.handover),
    from: text(item.handover['交出编辑']),
    to: text(item.handover['接手编辑']),
    status: text(item.handover.status),
    carryConclusion: item.carryConclusion,
    carryOpinion: item.carryOpinion,
    // 备注是这条记录自身的载荷对照：长短备注会改变这段传输。
    note: text(item.handover['备注']),
    receiptId: item.completedProofing ? Number(item.completedProofing.id) : null,
  }))
  return JSON.stringify({ accept: view(pending.accept), complete: view(pending.complete) })
}

/** 首次接办到两份回执出现之间的传输：同样只看交接与回执，不碰材料正文。 */
export function handoverReceiptPayload(): string {
  const rows = handoverLedger().map((item) => ({
    handoverId: item.handover.id,
    article: handoverArticleCode(item.handover),
    from: text(item.handover['交出编辑']),
    to: text(item.handover['接手编辑']),
    status: text(item.handover.status),
    note: text(item.handover['备注']),
    receiptId: text(item.handover['关联校对回执']),
    opinion: item.completedProofing ? text(item.completedProofing['校对意见']) : '',
    conclusion: item.carryConclusion,
  }))
  return JSON.stringify(rows)
}

export function signerOpinions(handoverId: number): EntryRow[] {
  const handover = listRows('handover').find((row) => Number(row.id) === handoverId)
  if (!handover) return []
  const link = text(handover['关联校对回执'])
  return listRows('proofing').filter((row) =>
    String(row.id) === link || text(row['关联交接']) === String(handoverId),
  )
}

// ---------------------------------------------------------------------------
// 接手人：接办与办结
// ---------------------------------------------------------------------------

/** 接办：把「接办」待办转成「办结校对」待办，两条待办指向同一条交接和原稿件。 */
export function acceptHandover(handoverId: number): { ok: boolean; message: string } {
  const handover = listRows('handover').find((row) => Number(row.id) === handoverId)
  if (!handover) return { ok: false, message: `没有找到编号为 ${handoverId} 的编务交接` }
  const articleCode = handoverArticleCode(handover)
  if (!articleCode) return { ok: false, message: '这条交接没有写明交接文稿，无法接办' }
  if (handover.status === '待审读') return { ok: true, message: `${articleCode} 的交接已接办，等待办结交来的校对结论` }
  if (handover.status !== '拟稿') return { ok: false, message: `这条交接当前为${handover.status}，不可接办` }
  const result = runAction('handover', handoverId, '接办')
  if (!result.ok) return result
  return { ok: true, message: `已接办 ${articleCode} 的交接，两条待办均指向该稿` }
}

/**
 * 办结交来的校对结论：为原指派稿件补一条已核准的校对回执，
 * 再把交接本身办结，回执与交接互相指向。
 */
export function completeHandoverProofing(
  handoverId: number,
  values: { opinion?: string; conclusion?: string; checker?: string } = {},
): { ok: boolean; message: string; proofingId?: number } {
  const handover = listRows('handover').find((row) => Number(row.id) === handoverId)
  if (!handover) return { ok: false, message: `没有找到编号为 ${handoverId} 的编务交接` }
  const articleCode = handoverArticleCode(handover)
  if (!articleCode) return { ok: false, message: '这条交接没有写明交接文稿，无法办结' }
  if (handover.status === '已核准') {
    const existing = linkedProofing(handover)
    return { ok: true, message: `${articleCode} 的校对回执已办结`, proofingId: existing ? Number(existing.id) : undefined }
  }
  if (handover.status !== '待审读') return { ok: false, message: `这条交接当前为${handover.status}，需先接办` }

  const conclusion = values.conclusion === '退稿' ? '退稿' : values.conclusion === '通过' ? '通过' : text(handover['交来校对结论']) === '退稿' ? '退稿' : '通过'
  const opinion = (values.opinion ?? text(handover['交来意见'])).trim()
    || (conclusion === '退稿' ? '交接复核退稿' : '交接复核通过')
  const checker = (values.checker ?? text(handover['接手编辑'])).trim() || '接手编辑'
  const stamped = now()

  const created = createEntry('proofing', {
    文稿编号: articleCode,
    校对人: checker,
    校对意见: opinion,
    校对标识: `交接回执-${handover.id}`,
    关联交接: String(handover.id),
    经手编辑: checker,
    登记日期: stamped.slice(0, 10),
    备注: `由编务交接 ${handover.id} 办结`,
  })
  if (!created.ok || created.id === undefined) return { ok: false, message: created.message }

  runAction('proofing', created.id, '提交校对')
  const rows = listRows('handover')
  const index = rows.findIndex((row) => Number(row.id) === handoverId)
  if (index >= 0) {
    const next = [...rows]
    next[index] = {
      ...rows[index],
      关联校对回执: String(created.id),
      交来校对结论: conclusion,
      交来意见: opinion,
    }
    saveRows('handover', next)
  }
  runAction('handover', handoverId, '办结校对')
  return {
    ok: true,
    message: `${articleCode} 的校对回执已办结（${conclusion}），签发人可在刊发办理核对`,
    proofingId: created.id,
  }
}

/** 签发人当场核对交接台已经提交的意见。 */
export function verifySubmittedOpinions(handoverId: number): { handover: EntryRow | null; receipts: EntryRow[]; message: string } {
  const handover = listRows('handover').find((row) => Number(row.id) === handoverId) ?? null
  if (!handover) return { handover: null, receipts: [], message: `没有找到编号为 ${handoverId} 的编务交接` }
  const receipts = signerOpinions(handoverId)
  if (receipts.length === 0) {
    return { handover, receipts, message: `交接 ${handoverId} 尚无已提交的意见` }
  }
  const detail = receipts
    .map((row) => `${text(row['校对人'])}：${text(row['校对意见'])}`)
    .join('；')
  return { handover, receipts, message: `交接 ${handoverId} 已提交意见：${detail}` }
}

// ---------------------------------------------------------------------------
// 材料放行（生产浏览器里暂缓的完整交接材料到齐）
// ---------------------------------------------------------------------------

export function listHeldMaterials(): HeldMaterialView[] {
  return listHeldView()
}

export function listHeldView(): HeldMaterialView[] {
  const state = loadWorkflow()
  const views: HeldMaterialView[] = state.materials
    .filter((item) => item.status === '取件中')
    .map((item) => ({
      id: item.id,
      article: item.article,
      editor: item.editor,
      opinion: item.opinion,
      status: item.status,
      size: item.size,
    }))
  // 兼容不经过材料表、直接落进校对记录的暂缓项。
  for (const row of listRows('proofing')) {
    if (!UNFINISHED_STATUSES.has(text(row.status))) continue
    // 材料表登记的暂缓项已在上方出现，对应的校对记录不重复列出。
    if (text(row['校对标识']).startsWith('暂缓材料-')) continue
    if (views.some((item) => item.id === Number(row.id))) continue
    views.push({
      id: Number(row.id),
      article: text(row['文稿编号']),
      editor: text(row['校对人']),
      opinion: text(row['校对意见']),
      status: text(row.status),
      size: 0,
    })
  }
  return views
}

/**
 * 放行一份暂缓的完整交接材料：只把它标成已送达（已核准），
 * 不改动任何已经冻结的签发依据，也不覆盖既有回执。
 */
export function releaseMaterial(materialId: number): { ok: boolean; message: string } {
  const state = loadWorkflow()
  const material = state.materials.find((item) => item.id === materialId)
  if (material) {
    if (material.status === '已放行') {
      return { ok: true, message: `材料 ${materialId} 已放行：${material.opinion}` }
    }
    const releasedAt = now()
    // 对应的校对记录到此刻才真正提交（已核准）并记录放行时间；
    // 迟到意见从此可查、可展示，但不会改写此前冻结的拒签依据。
    const row = listRows('proofing').find(
      (item) => text(item['校对标识']) === `暂缓材料-${material.article}-${material.editor}`,
    )
    if (row) {
      if (UNFINISHED_STATUSES.has(text(row.status))) {
        runAction('proofing', Number(row.id), '提交校对')
      }
      state.proofingReleased[String(row.id)] = releasedAt
      const items = listRows('proofing')
      const index = items.findIndex((item) => Number(item.id) === Number(row.id))
      if (index >= 0) {
        const next = [...items]
        next[index] = { ...items[index], 备注: `${text(items[index]['备注'])}；放行时间 ${releasedAt}` }
        saveRows('proofing', next)
      }
    }
    material.status = '已放行'
    material.releasedAt = releasedAt
    state.proofingReleased[`material:${materialId}`] = releasedAt
    saveWorkflow(state)
    appendEvent({
      kind: 'material-release',
      module: 'handover',
      recordId: materialId,
      article: material.article,
      action: '材料放行',
      detail: `迟到意见「${material.opinion}」放行，不改写已冻结的签发依据`,
    })
    return { ok: true, message: `材料 ${materialId} 已放行：${material.opinion}` }
  }
  // 兼容直接登记进校对记录的暂缓项。
  const row = listRows('proofing').find((item) => Number(item.id) === materialId)
  if (!row) return { ok: false, message: `没有找到编号为 ${materialId} 的交接材料` }
  if (!UNFINISHED_STATUSES.has(text(row.status))) {
    return { ok: true, message: `校对材料 ${materialId} 已经送达（${text(row['校对意见'])}）` }
  }
  const items = listRows('proofing')
  const index = items.findIndex((item) => Number(item.id) === materialId)
  const next = [...items]
  next[index] = { ...items[index], status: '已核准' }
  saveRows('proofing', next)
  state.proofingReleased[String(materialId)] = now()
  saveWorkflow(state)
  return { ok: true, message: `校对材料 ${materialId} 已放行：${text(row['校对意见'])}` }
}

// ---------------------------------------------------------------------------
// 签发人：按当时有效的校对结论实际签发
// ---------------------------------------------------------------------------

function publishedBasis(articleCode: string, handoverId: number): SignBasis[] {
  const handover = listRows('handover').find((row) => Number(row.id) === handoverId)
  if (!handover || handover.status !== '已核准') return []
  const proofing = linkedProofing(handover)
  if (!proofing || text(proofing.status) !== '已核准') return []
  const opinion = text(proofing['校对意见'])
  const type: '通过' | '退稿' = opinion.includes('不通过') || opinion.includes('退稿') ? '退稿' : '通过'
  return [{
    source: '交接回执',
    recordId: Number(proofing.id),
    handoverId,
    proofingId: Number(proofing.id),
    editor: text(proofing['校对人']),
    opinion,
    completedAt: text(proofing['登记日期']),
    status: type,
    effective: true,
  }]
}

function effectiveProofings(articleCode: string): EntryRow[] {
  return listRows('proofing').filter((row) =>
    text(row['文稿编号']) === articleCode
    && text(row.status) === '已核准'
    // 补核回执是事后核查记录，不参与签发判定。
    && !text(row['校对标识']).startsWith('补核回执-'),
  )
}

/**
 * 计算某一稿在某一轮审签时实际有效的校对结论。
 * - 同一稿有多轮交接时，只认最新一轮已经办结的回执。
 * - 已提交的实际退稿优先于任何通过意见（含稍后放行的交接材料）。
 * - 仍被暂缓、尚未提交的结论不参与本次判定。
 * - 已经用于拒签某一轮的实际退稿，只冻结在那一轮里；下一轮审签是新的一轮，
 *   不能永远被旧退稿卡住（历史退稿仍保留给补档核对）。
 */
export function resolveSignDecision(articleCode: string, approvalId?: number): SignDecision {
  const state = loadWorkflow()
  const frozen = approvalId === undefined
    ? undefined
    : state.signAttempts.find((item) => item.article === articleCode && item.approvalId === approvalId && item.result === 'rejected')
  if (frozen) {
    return {
      allowed: false,
      conclusion: '退稿',
      reason: frozen.reason,
      basis: frozen.basis,
      copy: frozen.copyAtSign as { handover: EntryRow[]; proofing: EntryRow[] },
    }
  }

  const consumed = new Set<number>()
  for (const attempt of state.signAttempts) {
    if (attempt.result !== 'rejected') continue
    for (const item of attempt.basis) consumed.add(item.recordId)
  }

  const proofings = effectiveProofings(articleCode)
  const handover = latestHandoverFor(articleCode)
  const latestReceipt = handover && handover.status === '已核准' ? publishedBasis(articleCode, Number(handover.id)) : []

  const basisList: SignBasis[] = []
  const seen = new Set<number>()
  for (const receipt of latestReceipt) {
    basisList.push(receipt)
    seen.add(receipt.proofingId)
  }
  for (const row of proofings) {
    if (seen.has(Number(row.id))) continue
    const opinion = text(row['校对意见'])
    const type: '通过' | '退稿' = opinion.includes('不通过') || opinion.includes('退稿') ? '退稿' : '通过'
    basisList.push({
      source: type === '退稿' ? '实际退稿' : '交接回执',
      recordId: Number(row.id),
      handoverId: Number(text(row['关联交接']) || 0),
      proofingId: Number(row.id),
      editor: text(row['校对人']),
      opinion,
      completedAt: text(row['登记日期']),
      status: type,
      effective: true,
    })
  }
  for (const [id, releasedAt] of Object.entries(state.proofingReleased)) {
    const row = listRows('proofing').find((item) => String(item.id) === id)
    if (!row || text(row['文稿编号']) !== articleCode) continue
    if (text(row['校对标识']).startsWith('补核回执-')) continue
    const opinion = text(row['校对意见'])
    const type: '通过' | '退稿' = opinion.includes('不通过') || opinion.includes('退稿') ? '退稿' : '通过'
    const existing = basisList.find((item) => item.proofingId === Number(id))
    if (existing) {
      existing.completedAt = releasedAt.slice(0, 10)
      continue
    }
    basisList.push({
      source: type === '退稿' ? '实际退稿' : '交接回执',
      recordId: Number(row.id),
      handoverId: Number(text(row['关联交接']) || 0),
      proofingId: Number(row.id),
      editor: text(row['校对人']),
      opinion,
      completedAt: releasedAt.slice(0, 10),
      status: type,
      effective: true,
    })
  }

  const usable = basisList.filter((item) => !consumed.has(item.recordId))
  const rejects = usable
    .filter((item) => item.status === '退稿')
    .sort((a, b) => Number(a.recordId) - Number(b.recordId))
  const passes = usable
    .filter((item) => item.status === '通过')
    .sort((a, b) => Number(a.recordId) - Number(b.recordId))

  const copy = {
    handover: listRows('handover').filter((row) => handoverArticleCode(row) === articleCode),
    proofing: proofings,
  }

  if (rejects.length > 0) {
    const basis = rejects.map((item) => ({ ...item, effective: true }))
    return {
      allowed: false,
      conclusion: '退稿',
      reason: `实际退稿：${basis.map((item) => `${item.editor}「${item.opinion}」`).join('；')}`,
      basis,
      copy,
    }
  }
  if (passes.length > 0) {
    const basis = passes.map((item) => ({ ...item, effective: true }))
    return {
      allowed: true,
      conclusion: '通过',
      reason: `有效校对结论为通过：${basis.map((item) => `${item.editor}「${item.opinion}」`).join('；')}`,
      basis,
      copy,
    }
  }
  return {
    allowed: false,
    conclusion: '无',
    reason: `文稿 ${articleCode} 尚无已提交的有效校对结论`,
    basis: [],
    copy,
  }
}

/** 签发页/页头读取：已拒签的历史依据优先保留，其次是实际签发依据，否则按现时结论计算。 */
export function signBasisFor(code: string): SignBasis[] {
  const state = loadWorkflow()
  const rejected = state.signAttempts
    .filter((item) => item.article === code && item.result === 'rejected')
    .sort((a, b) => a.id - b.id)[0]
  if (rejected) return rejected.basis
  const signed = latestSignedAttempt(code)
  if (signed) return signed.basis
  return resolveSignDecision(code).basis
}

/** 已经实际签发并生效的尝试（签发人重查依据时以它为准）。 */
export function latestSignedAttempt(code: string): SignAttempt | null {
  const state = loadWorkflow()
  return state.signAttempts
    .filter((item) => item.article === code && item.result === 'signed')
    .sort((a, b) => b.id - a.id)[0] ?? null
}

export interface SignOutcome {
  ok: boolean
  applied: boolean
  result: 'signed' | 'rejected' | 'already-signed' | 'missing'
  message: string
  basis: SignBasis[]
  attempt?: SignAttempt
}

/**
 * 签发人在刊发办理按该稿当时有效的校对结论签发；不可签发时当场拒签，
 * 并把拒绝原因与当时的依据冻结下来。
 */
export function signApproval(code: string, approvalId: number, signer = ''): SignOutcome {
  const articleCode = code.trim()
  if (!articleCode) return { ok: false, applied: false, result: 'missing', message: '请填写公报编号', basis: [] }
  const approval = listRows('approval').find((row) => Number(row.id) === Number(approvalId))
  if (!approval || text(approval['文稿编号']) !== articleCode) {
    return { ok: false, applied: false, result: 'missing', message: `找不到 ${articleCode} 的审签记录 ${approvalId}`, basis: [] }
  }
  if (text(approval.status) === '已核准') {
    return { ok: true, applied: false, result: 'already-signed', message: '这条审签记录已签发', basis: signBasisFor(articleCode) }
  }
  if (text(approval.status) === '已撤回') {
    return { ok: false, applied: false, result: 'missing', message: '这条审签记录已撤回，不能签发', basis: [] }
  }

  const decision = resolveSignDecision(articleCode, Number(approvalId))
  const signerName = signer.trim() || text(approval['签发人'])
  const state = loadWorkflow()

  if (!decision.allowed) {
    const basis = decision.basis.map((item) => ({
      ...item,
      opinion: `${item.opinion}（${clause(item.opinion, item.status)}，本次拒签依据）`,
    }))
    const attempt: SignAttempt = {
      id: nextId(state.signAttempts),
      article: articleCode,
      approvalId: Number(approvalId),
      signer: signerName,
      result: 'rejected',
      decidedAt: now(),
      basis,
      copyAtSign: decision.copy,
      reason: decision.reason,
    }
    state.signAttempts.push(attempt)
    saveWorkflow(state)
    appendEvent({
      kind: 'sign-reject',
      module: 'approval',
      recordId: Number(approvalId),
      article: articleCode,
      action: '拒签',
      detail: decision.reason,
    })
    // 拒签当场留下必须补核的退稿后果；档案员随后从这笔实际依据接手。
    ensureSupplement(articleCode, attempt)
    return {
      ok: false,
      applied: false,
      result: 'rejected',
      message: `已按实际退稿当场拒签：${decision.reason}`,
      basis,
      attempt,
    }
  }

  const applied = runAction('approval', Number(approvalId), '签发')
  if (!applied.ok) {
    return { ok: false, applied: false, result: 'missing', message: applied.message, basis: decision.basis }
  }
  const attempt: SignAttempt = {
    id: nextId(state.signAttempts),
    article: articleCode,
    approvalId: Number(approvalId),
    signer: signerName,
    result: 'signed',
    decidedAt: now(),
    basis: decision.basis,
    copyAtSign: decision.copy,
    reason: decision.reason,
  }
  state.signAttempts.push(attempt)
  saveWorkflow(state)
  appendEvent({
    kind: 'sign',
    module: 'approval',
    recordId: Number(approvalId),
    article: articleCode,
    action: '签发',
    detail: decision.reason,
  })

  return {
    ok: true,
    applied: true,
    result: 'signed',
    message: `${articleCode} 已按当时有效的校对结论实际签发`,
    basis: decision.basis,
    attempt,
  }
}

// ---------------------------------------------------------------------------
// 补档核对（档案台账）
// ---------------------------------------------------------------------------

/** 拒签留下的退稿后果必须先补核；签发人后续轮次签发的通过不能拿来顶替这笔历史补档。 */
function ensureSupplement(articleCode: string, rejected: SignAttempt): void {
  const state = loadWorkflow()
  if (state.supplements.some((item) => item.article === articleCode && item.signAttemptId === rejected.id)) return
  if (state.supplements.some((item) => item.article === articleCode && item.status === '待补核')) return
  const supplement: ArchiveSupplement = {
    id: nextId(state.supplements),
    article: articleCode,
    approvalId: rejected.approvalId,
    consequenceId: rejected.approvalId,
    signAttemptId: rejected.id,
    reason: rejected.reason,
    basis: rejected.basis,
    status: '待补核',
    checkBy: '',
    checker: '',
    handedFrom: '',
    transferFrom: '',
    transferTo: '',
    pendingSince: now(),
    result: '',
    actualChecker: '',
    closedBy: '',
    closedAt: '',
  }
  state.supplements.push(supplement)
  saveWorkflow(state)
}

export function listSupplements(): ArchiveSupplement[] {
  return loadWorkflow().supplements
}

export function getSupplement(supplementId: number): ArchiveSupplement | null {
  return loadWorkflow().supplements.find((item) => item.id === supplementId) ?? null
}

/**
 * 接手补核：档案员从被拒签的实际办理依据接手，打开并登记原经手人提交的退稿记录。
 */
export function takeSupplement(supplementId: number, checker: string): { ok: boolean; message: string; record: EntryRow | null; supplement: ArchiveSupplement | null } {
  const state = loadWorkflow()
  const index = state.supplements.findIndex((item) => item.id === supplementId)
  if (index < 0) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办`, record: null, supplement: null }
  const supplement = state.supplements[index]
  if (supplement.status === '已结案') return { ok: false, message: '这笔补档已经结案', record: null, supplement }
  if (!supplement.checker) {
    const name = checker.trim() || '档案员'
    // 接手人只登记为档案员；实际办理人留空，等这次补核真正提交的人。
    state.supplements[index] = {
      ...supplement,
      checker: name,
      handedFrom: now(),
    }
    saveWorkflow(state)
  }
  const basis = supplement.basis.find((item) => item.source === '实际退稿' && item.status === '退稿')
    ?? supplement.basis.find((item) => item.status === '退稿')
    ?? supplement.basis[0]
  const record = basis
    ? listRows('proofing').find((row) => Number(row.id) === basis.recordId) ?? null
    : null
  saveWorkflow(state)
  appendEvent({
    kind: 'supplement-open',
    module: 'archive',
    recordId: supplementId,
    article: state.supplements[index].article,
    action: '补档接手',
    detail: `档案员 ${state.supplements[index].checker} 接手，打开原退稿记录 ${basis ? basis.recordId : '—'}`,
  })
  return {
    ok: true,
    message: record ? `已从实际办理依据接手：${text(record['校对人'])} 的「${text(record['校对意见'])}」` : '已接手补核，但原退稿记录不存在',
    record,
    supplement: state.supplements[index],
  }
}

/**
 * 归档补核必须打开原经手人确实提交的退稿记录；历史交接回执不能代替。
 */
export function openSupplementBasis(supplementId: number): { ok: boolean; message: string; record: EntryRow | null } {
  const supplement = getSupplement(supplementId)
  if (!supplement) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办`, record: null }
  // 优先按原经手人另行提交的实际退稿记录打开；交接回执里的退稿只作兜底。
  const basis = supplement.basis.find((item) => item.source === '实际退稿' && item.status === '退稿')
    ?? supplement.basis.find((item) => item.status === '退稿')
  if (!basis) return { ok: false, message: '这笔补档没有退稿依据', record: null }
  const record = listRows('proofing').find((row) => Number(row.id) === basis.recordId) ?? null
  if (!record) return { ok: false, message: `原退稿记录 ${basis.recordId} 不存在`, record: null }
  const opinion = text(record['校对意见'])
  if (!opinion.includes('退稿') && !opinion.includes('不通过')) {
    return { ok: false, message: `记录 ${basis.recordId} 不是退稿记录，不能作为补核依据`, record }
  }
  return { ok: true, message: `原退稿依据：${text(record['校对人'])}「${opinion}」`, record }
}

/**
 * 代核：档案员把补核转给负责该条意见的原经手人亲办。
 * 转交会清掉转交前档案员的结论与经办身份：那份额外回执不能当作
 * 原经手人这次的补核结果，否则会把未完成的补核提前办结。
 */
export function delegateSupplement(supplementId: number, to: string): { ok: boolean; message: string } {
  const state = loadWorkflow()
  const index = state.supplements.findIndex((item) => item.id === supplementId)
  if (index < 0) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办` }
  const supplement = state.supplements[index]
  if (supplement.status === '已结案') return { ok: false, message: '这笔补档已经结案' }
  const assignee = to.trim()
  if (!assignee) return { ok: false, message: '请填写接手人' }
  // 待办本身已有历史经办人（原经手人），转交不是一次新的接办：
  // 绝不能因此把任何旧回执当成这次补核的回执。
  state.supplements[index] = {
    ...supplement,
    transferFrom: supplement.checker || supplement.transferTo,
    transferTo: assignee,
    result: supplement.transferTo ? supplement.result : '',
    actualChecker: supplement.transferTo ? supplement.actualChecker : '',
  }
  saveWorkflow(state)
  return { ok: true, message: `补核待办 ${supplementId} 已转交 ${assignee} 亲办，需其本人重新提交` }
}

/**
 * 原经手人以接手身份实际提交补核结论。必须是对应这条补档待办生成的
 * 一份新回执（会写入补档编号与退稿依据），而不是历史交接回执。
 */
export function submitSupplementResult(
  supplementId: number,
  checker: string,
  conclusion: string,
): { ok: boolean; message: string; receiptId?: number } {
  const state = loadWorkflow()
  const index = state.supplements.findIndex((item) => item.id === supplementId)
  if (index < 0) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办` }
  const supplement = state.supplements[index]
  if (supplement.status === '已结案') return { ok: false, message: '这笔补档已经结案' }
  const name = checker.trim()
  if (!name) return { ok: false, message: '请填写实际办理人' }
  if (!supplement.checker) return { ok: false, message: '请先由档案员接手补核' }
  const basis = supplement.basis.find((item) => item.source === '实际退稿' && item.status === '退稿')
    ?? supplement.basis.find((item) => item.status === '退稿')
  if (!basis) return { ok: false, message: '这笔补档没有退稿依据' }
  const record = listRows('proofing').find((row) => Number(row.id) === basis.recordId)
  if (!record) return { ok: false, message: `原退稿记录 ${basis.recordId} 不存在` }
  const conclusionText = conclusion.trim()
  if (!conclusionText) return { ok: false, message: '请填写补核结论' }
  const created = createEntry('proofing', {
    文稿编号: supplement.article,
    校对人: name,
    校对意见: conclusionText,
    校对标识: `补核回执-${supplement.id}-${name}`,
    关联交接: '',
    经手编辑: name,
    登记日期: now().slice(0, 10),
    备注: `补档 ${supplement.id} 补核；依据退稿记录 ${basis.recordId}`,
  })
  if (!created.ok || created.id === undefined) return { ok: false, message: created.message }
  runAction('proofing', created.id, '提交校对')
  const nextState = loadWorkflow()
  const target = nextState.supplements.find((item) => item.id === supplementId)
  if (!target) return { ok: false, message: '补档待办不存在' }
  target.result = conclusionText
  target.actualChecker = name
  target.closedAt = ''
  saveWorkflow(nextState)
  return { ok: true, message: `${name} 已提交本次补核结论`, receiptId: created.id }
}

/**
 * 确认补档：采用本次拒签依据与实际补核人的回执，写进档案台账。
 * 没有这次实际提交的回执不能结案，历史待办里的旧回执不算。
 */
export function confirmSupplement(supplementId: number, confirmedBy: string): {
  ok: boolean
  message: string
  ledger?: ArchiveLedgerEntry
  supplement?: ArchiveSupplement
} {
  const state = loadWorkflow()
  const index = state.supplements.findIndex((item) => item.id === supplementId)
  if (index < 0) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办` }
  const supplement = state.supplements[index]
  if (supplement.status === '已结案') return { ok: false, message: '这笔补档已经结案', supplement }
  if (!supplement.result.trim() || !supplement.actualChecker) {
    return { ok: false, message: '本次补核尚未由实际办理人提交结论，不能结案', supplement }
  }
  const basis = supplement.basis.find((item) => item.source === '实际退稿' && item.status === '退稿')
    ?? supplement.basis.find((item) => item.status === '退稿')
  if (!basis) return { ok: false, message: '这笔补档没有退稿依据', supplement }
  const record = listRows('proofing').find((row) => Number(row.id) === basis.recordId)
  if (!record) return { ok: false, message: `原退稿记录 ${basis.recordId} 不存在`, supplement }

  const receiptId = `补核回执-${supplement.id}-${supplement.actualChecker}`
  const receipt = listRows('proofing').find((row) => text(row['校对标识']) === receiptId)
  if (!receipt) {
    return { ok: false, message: '没有找到本次补核回执，不能沿用历史回执结案', supplement }
  }
  if (text(receipt['校对人']) !== supplement.actualChecker || text(receipt['校对意见']) !== supplement.result) {
    return { ok: false, message: '本次补核回执与实际办理人不一致', supplement }
  }

  const ledger: ArchiveLedgerEntry = {
    id: nextId(state.archiveLedger),
    article: supplement.article,
    supplementId: supplement.id,
    basis: `退稿记录 ${basis.recordId}：${text(record['校对人'])}「${text(record['校对意见'])}」`,
    basisType: '实际退稿',
    checker: supplement.actualChecker,
    conclusion: supplement.result,
    recordedAt: now(),
  }
  state.archiveLedger.push(ledger)
  state.supplements[index] = {
    ...supplement,
    status: '已结案',
    closedBy: confirmedBy.trim() || supplement.checker || supplement.actualChecker,
    closedAt: now(),
  }
  saveWorkflow(state)
  return {
    ok: true,
    message: `补档 ${supplement.id} 已确认：依据退稿记录 ${basis.recordId}，实际补核人 ${supplement.actualChecker}`,
    ledger,
    supplement: state.supplements[index],
  }
}

/** 原经手人复核后交还档案员确认：可附复核结论（视为本次实际提交），不结案。 */
export function returnSupplement(
  supplementId: number,
  reviewer: string,
  note: string,
  conclusion = '',
): { ok: boolean; message: string; receiptId?: number } {
  const state = loadWorkflow()
  const index = state.supplements.findIndex((item) => item.id === supplementId)
  if (index < 0) return { ok: false, message: `没有找到编号 ${supplementId} 的补档待办` }
  const supplement = state.supplements[index]
  if (supplement.status === '已结案') return { ok: false, message: '这笔补档已经结案' }
  if (!supplement.transferTo) return { ok: false, message: '这笔补档尚未转交，无法交还' }

  const actor = reviewer.trim() || supplement.transferTo
  let receiptId: number | undefined
  if (conclusion.trim()) {
    // 复核结论就是原经手人这次的实办结果，写入本次补核回执。
    const submitted = submitSupplementResult(supplementId, actor, conclusion)
    if (!submitted.ok) return { ok: false, message: submitted.message }
    receiptId = submitted.receiptId
  }
  const nextState = loadWorkflow()
  const target = nextState.supplements.find((item) => item.id === supplementId)
  if (!target) return { ok: false, message: '补档待办不存在' }
  target.transferFrom = actor
  target.transferTo = supplement.checker
  saveWorkflow(nextState)
  return {
    ok: true,
    message: `${actor} 已复核${note ? `「${note}」` : ''}并交还 ${supplement.checker} 确认`,
    receiptId,
  }
}

/**
 * 原经手人以接手身份办完、档案员再读取实际结案结果：
 * 读到的必须是这次实际提交的结论和实际办理人。
 */
export function readSupplementOutcome(supplementId: number): {
  ok: boolean
  conclusion: string
  actualChecker: string
  status: string
  message: string
} {
  const supplement = getSupplement(supplementId)
  if (!supplement) {
    return { ok: false, conclusion: '', actualChecker: '', status: '', message: `没有找到编号 ${supplementId} 的补档待办` }
  }
  // 已结案：直接读这次实际结案时写进台账的结果。
  if (supplement.status === '已结案') {
    const ledger = loadWorkflow().archiveLedger.find((item) => item.supplementId === supplementId)
    if (ledger) {
      return {
        ok: true,
        conclusion: ledger.conclusion,
        actualChecker: ledger.checker,
        status: supplement.status,
        message: `本次补核由 ${ledger.checker} 提交并已结案：${ledger.conclusion}`,
      }
    }
  }
  if (!supplement.result || !supplement.actualChecker) {
    return {
      ok: false,
      conclusion: '',
      actualChecker: supplement.actualChecker,
      status: supplement.status,
      message: '原经手人这次尚未提交，不能按历史待办提前办结',
    }
  }
  const receipt = listRows('proofing').find(
    (row) => text(row['校对标识']) === `补核回执-${supplement.id}-${supplement.actualChecker}`,
  )
  if (!receipt) {
    return {
      ok: false,
      conclusion: supplement.result,
      actualChecker: supplement.actualChecker,
      status: supplement.status,
      message: '没有找到本次补核回执，不能沿用历史回执',
    }
  }
  return {
    ok: true,
    conclusion: supplement.result,
    actualChecker: supplement.actualChecker,
    status: supplement.status,
    message: `本次补核由 ${supplement.actualChecker} 提交：${supplement.result}`,
  }
}

export function listArchiveLedger(): ArchiveLedgerEntry[] {
  return loadWorkflow().archiveLedger
}

export function hasLedgerFor(articleCode: string): boolean {
  return loadWorkflow().archiveLedger.some((item) => item.article === articleCode)
}

/** 刊发办理里的一稿全貌：校对结论、签发依据、补档状态。 */
export function publicationDetail(code: string) {
  const decision = resolveSignDecision(code)
  const state = loadWorkflow()
  const handovers = handoverLedger().filter((item) => handoverArticleCode(item.handover) === code)
  return {
    decision,
    attempts: state.signAttempts.filter((item) => item.article === code),
    supplements: state.supplements.filter((item) => item.article === code),
    ledgers: state.archiveLedger.filter((item) => item.article === code),
    handovers,
    proofings: listRows('proofing').filter((row) => text(row['文稿编号']) === code),
    held: listHeldView().filter((row) => row.article === code),
  }
}

/** 试点用：登记一条暂缓送达的完整校对材料（仍为未提交状态）。 */
export function registerHeldMaterial(values: {
  article: string
  editor: string
  opinion: string
  handoverId?: number
  body?: string
}): { ok: boolean; id?: number; message: string; proofingId?: number } {
  const body = values.body ?? ''
  const state = loadWorkflow()
  const id = nextId(state.materials)
  state.materials.push({
    id,
    article: values.article,
    handoverId: values.handoverId ?? 0,
    editor: values.editor,
    opinion: values.opinion,
    status: '取件中',
    size: byteLength(body),
    createdAt: now(),
    releasedAt: '',
  })
  saveWorkflow(state)
  if (body) writeFlow(`material-body:${id}`, body)
  appendEvent({
    kind: 'material-request',
    module: 'handover',
    recordId: id,
    article: values.article,
    action: '材料请求',
    detail: `暂缓完整材料 ${id}（${byteLength(body)} 字节，未提交）`,
  })

  // 完整材料也作为这条稿的校对记录存在，但保持未提交，签发判定不会采用。
  const created = createEntry('proofing', {
    文稿编号: values.article,
    校对人: values.editor,
    校对意见: values.opinion,
    校对标识: `暂缓材料-${values.article}-${values.editor}`,
    关联交接: values.handoverId ? String(values.handoverId) : '',
    经手编辑: values.editor,
    登记日期: now().slice(0, 10),
    备注: `完整交接材料 ${id}（${byteLength(body)} 字节），送达暂缓`,
  })
  return {
    ok: true,
    id,
    proofingId: created.id,
    message: `暂缓材料 ${id} 已登记（${byteLength(body)} 字节），两条待办与回执不携带正文`,
  }
}

export function byteLength(textValue: string): number {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(textValue).length
  return unescape(encodeURIComponent(textValue)).length
}

/** 放行后读取材料正文；未放行前读不到，说明它没有提前进入待办/回执。 */
export function materialBody(materialId: number): string | null {
  const material = loadWorkflow().materials.find((item) => item.id === materialId)
  if (!material || material.status !== '已放行') return null
  return readFlow<string | null>(`material-body:${materialId}`, null)
}

/** 试点/测试用：直接写入两条交接待办，两条都关联原指派稿件。 */
export function seedHandoverTrial(values: {
  article: string
  title: string
  from: string
  to: string
  carryOpinion: string
  carryConclusion: '通过' | '退稿'
  note: string
  approvalId: number
}): { articleId: number; handoverId: number } {
  const articles = listRows('article')
  const existing = articles.find((row) => text(row['公报编号']) === values.article)
  let articleId: number
  if (existing) {
    articleId = Number(existing.id)
  } else {
    const created = createEntry('article', {
      文稿标题: values.title,
      发文单位: '交接试点',
      公报编号: values.article,
      文稿标识: values.article,
      经手编辑: values.from,
      登记日期: now().slice(0, 10),
      备注: values.note,
    })
    articleId = created.id ?? 0
  }
  const created = createEntry('handover', {
    交出编辑: values.from,
    接手编辑: values.to,
    交接文稿: values.article,
    交来校对结论: values.carryConclusion,
    交来意见: values.carryOpinion,
    交接标识: `交接-${values.article}-${values.note}`,
    关联校对回执: '',
    经手编辑: values.from,
    登记日期: now().slice(0, 10),
    备注: values.note,
  })
  return { articleId, handoverId: created.id ?? 0 }
}

export function totalPendingCount(): number {
  const rows = allRows()
  return (rows['handover'] ?? []).filter((row) => row.pending).length
}
