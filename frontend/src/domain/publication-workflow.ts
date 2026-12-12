import { createEntry, runAction } from '@/api/local-service'
import { listRows } from '@/data/local-store'
import type { ActionResult, EntryRow } from '@/data/types'
import { canPublishAfterApproval, checkProofingBeforeApproval } from './cross-module'
import { signApproval } from './handover-workflow'

function rowsWithCode(module: string, field: string, code: string): EntryRow[] {
  return listRows(module).filter(row => row[field] === code)
}

function archiveKey(code: string): string {
  return `公报-${code}`
}

export function lookupPublication(value: string) {
  const code = value.trim()
  const proofing = rowsWithCode('proofing', '文稿编号', code)
  const approval = rowsWithCode('approval', '文稿编号', code)
  const publication = rowsWithCode('publish', '公报编号', code)
  const archive = rowsWithCode('archive', '档案标识', archiveKey(code))

  return {
    code,
    proofing,
    approval,
    publication,
    archive,
    proofingResult: checkProofingBeforeApproval(code),
    approvalResult: canPublishAfterApproval(code),
  }
}

export type WorkflowOperation = 'sign' | 'publish' | 'create-archive' | 'confirm-archive'

export function runPublicationOperation(code: string, operation: WorkflowOperation, id: number): ActionResult {
  const state = lookupPublication(code)
  if (!state.code) return { ok: false, message: '请填写公报编号' }

  switch (operation) {
    case 'sign': {
      const record = state.approval.find(row => row.id === id)
      if (!record || record.status === '已撤回') return { ok: false, message: '找不到可签发的审签记录' }
      // 签发按该稿「此刻」实际有效的校对结论执行；不可签发时当场拒签并冻结依据。
      const outcome = signApproval(code, id)
      return { ok: outcome.ok, message: outcome.message }
    }
    case 'publish': {
      const record = state.publication.find(row => row.id === id)
      if (!record || record.status === '已撤回') return { ok: false, message: '找不到可办理的发布登记' }
      if (record.status === '已核准') return { ok: true, message: '这条发布登记已办结' }
      if (!state.approvalResult.allowed) return { ok: false, message: state.approvalResult.reason }
      return runAction('publish', id, '登记发布')
    }
    case 'create-archive': {
      const record = state.publication.find(row => row.id === id)
      if (!record || record.status !== '已核准' || record.abnormal) {
        return { ok: false, message: '请先办结这条发布登记' }
      }
      if (state.archive.length) return { ok: true, message: '这个公报已有归档登记' }
      return createEntry('archive', {
        归档日期: String(record['发布日期']),
        保存份数: '1',
        档案位置: `公报档案-${state.code}`,
        档案标识: archiveKey(state.code),
      })
    }
    case 'confirm-archive': {
      const record = state.archive.find(row => row.id === id)
      if (!record || record.status === '已撤回') return { ok: false, message: '找不到可确认的归档登记' }
      if (record.status === '已核准') return { ok: true, message: '这条归档登记已确认' }
      if (!state.publication.some(row => row.status === '已核准' && !row.abnormal)) {
        return { ok: false, message: '归档确认需要有效的发布登记' }
      }
      return runAction('archive', id, '登记归档')
    }
  }
}
