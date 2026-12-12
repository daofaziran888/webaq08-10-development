// 流程侧数据（签发尝试、补档待办、档案台账）单独存放。
// 这些数据不属于任何一张业务清单，但要在刷新、重开页面后保留。
const PREFIX = 'gazette-edit-desk:flow:'

const memory = new Map<string, unknown>()

function canUseStorage(): boolean {
  return typeof window !== 'undefined' && Boolean(window.localStorage)
}

function read<T>(name: string, fallback: T): T {
  if (memory.has(name)) return JSON.parse(JSON.stringify(memory.get(name))) as T
  if (canUseStorage()) {
    const raw = window.localStorage.getItem(`${PREFIX}${name}`)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as T
        memory.set(name, parsed)
        return JSON.parse(JSON.stringify(parsed)) as T
      } catch {
        // 坏数据按空流程处理，避免整个工作台打不开。
      }
    }
  }
  memory.set(name, fallback)
  return JSON.parse(JSON.stringify(fallback)) as T
}

function write<T>(name: string, value: T): void {
  memory.set(name, JSON.parse(JSON.stringify(value)))
  if (canUseStorage()) {
    window.localStorage.setItem(`${PREFIX}${name}`, JSON.stringify(value))
  }
}

export const FLOW_KEYS = {
  workflow: 'workflow-state',
} as const

export function readFlow<T>(name: string, fallback: T): T {
  return read(name, fallback)
}

export function writeFlow<T>(name: string, value: T): void {
  write(name, value)
}

export function nextFlowId(rows: { id: number }[]): number {
  return Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
}

/** 测试和重置用：清掉流程数据，业务清单不受影响。 */
export function resetFlowState(): void {
  memory.clear()
  if (canUseStorage()) {
    for (const name of Object.values(FLOW_KEYS)) {
      window.localStorage.removeItem(`${PREFIX}${name}`)
    }
  }
}

// 同一个浏览器里多个页面/标签页共享同一份流程数据：另一个页面写入时让内存缓存失效。
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (event) => {
    const key = (event as StorageEvent).key
    if (!key || !key.startsWith(PREFIX)) return
    memory.delete(key.slice(PREFIX.length))
  })
}
