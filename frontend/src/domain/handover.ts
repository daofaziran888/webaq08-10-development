import type { EntryRow } from '@/data/types'

export const MODULE = 'handover'
export const ENTITY = '编务交接'
export const NAME = '编务交接'
export const OPERATION_TERM = "接办理校对"
export const FIELDS = ["交出编辑", "接手编辑", "交接文稿", "交来校对结论", "交来意见", "交接标识", "关联校对回执", "经手编辑", "登记日期", "备注"]
export const REQUIRED_FIELDS = ["交出编辑", "接手编辑", "交接文稿"]
export const STATUS_ORDER = ["拟稿", "待审读", "已核准", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"接办": "待审读", "办结校对": "已核准", "送交审读": "待审读", "申请撤回": "已撤回"}

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}
