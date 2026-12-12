// 现场事件日志：把登记、流转、签发、放行、补核按实际发生顺序记下来，
// 便于对照材料请求、校对提交、签发尝试与材料放行谁先谁后。
import { readFlow, writeFlow } from './flow-store'

export interface FlowEvent {
  seq: number
  at: string
  kind: string
  module: string
  recordId: number
  article: string
  action: string
  detail: string
}

const KEY = 'event-log'

export function listEvents(): FlowEvent[] {
  return readFlow<FlowEvent[]>(KEY, [])
}

export function appendEvent(event: Omit<FlowEvent, 'seq' | 'at'> & { at?: string }): FlowEvent {
  const rows = listEvents()
  const next: FlowEvent = {
    ...event,
    seq: rows.length ? rows[rows.length - 1].seq + 1 : 1,
    at: event.at ?? new Date().toISOString(),
  }
  rows.push(next)
  writeFlow(KEY, rows)
  return next
}

export function eventsForArticle(article: string): FlowEvent[] {
  return listEvents().filter((event) => event.article === article)
}

export function resetEvents(): void {
  writeFlow(KEY, [])
}
