<template>
  <section class="page" data-module="handover">
    <header class="page-head">
      <div>
        <h2>编务交接</h2>
        <p class="page-desc">
          接办与办结校对两条待办都关联原指派稿件；暂缓材料可单独放行，不影响待办与回执的传输。
        </p>
        <p class="pending-summary" data-testid="pending-summary">
          待处理汇总：待接办 {{ pending.accept.length }} 条 · 待办结校对 {{ pending.complete.length }} 条
        </p>
      </div>
      <div class="page-actions">
        <button class="btn" type="button" data-testid="refresh" @click="reload">刷新交接台</button>
      </div>
    </header>

    <p class="workflow-message" role="status" data-testid="handover-message">{{ message }}</p>

    <section class="handover-columns">
      <article class="handover-panel" aria-label="接办待办">
        <h3>待接办 <span class="count">{{ pending.accept.length }}</span></h3>
        <p v-if="!pending.accept.length" class="stage-empty">没有待接办的交接</p>
        <div v-for="item in pending.accept" :key="`accept-${item.handover.id}`" class="handover-card" :data-testid="`accept-${item.handover.id}`">
          <h4>{{ item.handover['交接文稿'] }} · 交接 {{ item.handover.id }}</h4>
          <dl class="handover-meta">
            <dt>原指派稿件</dt>
            <dd data-testid="accept-article">{{ item.handover['交接文稿'] }}<template v-if="item.article">（{{ item.article['文稿标题'] }}）</template></dd>
            <dt>交出 → 接手</dt>
            <dd>{{ item.handover['交出编辑'] }} → {{ item.handover['接手编辑'] }}</dd>
            <dt>交来结论</dt>
            <dd data-testid="accept-carry">{{ item.carryConclusion || '未提交' }}：{{ item.carryOpinion }}</dd>
          </dl>
          <button class="btn primary" type="button" data-testid="accept-button" @click="accept(item.handover.id)">
            接办
          </button>
        </div>
      </article>

      <article class="handover-panel" aria-label="校对办结待办">
        <h3>待办结校对 <span class="count">{{ pending.complete.length }}</span></h3>
        <p v-if="!pending.complete.length" class="stage-empty">没有待办结校对的交接</p>
        <div v-for="item in pending.complete" :key="`complete-${item.handover.id}`" class="handover-card" :data-testid="`complete-${item.handover.id}`">
          <h4>{{ item.handover['交接文稿'] }} · 交接 {{ item.handover.id }}</h4>
          <dl class="handover-meta">
            <dt>原指派稿件</dt>
            <dd data-testid="complete-article">{{ item.handover['交接文稿'] }}<template v-if="item.article">（{{ item.article['文稿标题'] }}）</template></dd>
            <dt>交来结论</dt>
            <dd data-testid="complete-carry">{{ item.carryConclusion || '未提交' }}：{{ item.carryOpinion }}</dd>
            <dt>关联回执</dt>
            <dd data-testid="complete-receipt">{{ item.completedProofing ? `校对回执 ${item.completedProofing.id}` : '尚未办结' }}</dd>
          </dl>
          <form class="opinion-form" @submit.prevent="complete(item.handover.id, item.carryConclusion, item.carryOpinion)">
            <label>
              <span>办结意见（签发人可见）</span>
              <input :value="opinionDraft(item.handover.id, item.carryOpinion)" data-testid="complete-opinion" @input="setDraft(opinions, item.handover.id, ($event.target as HTMLInputElement).value)" />
            </label>
            <label class="inline">
              <span>结论</span>
              <select :value="conclusionDraft(item.handover.id, item.carryConclusion === '退稿' ? '退稿' : '通过')" data-testid="complete-conclusion" @change="setDraft(conclusions, item.handover.id, ($event.target as HTMLSelectElement).value)">
                <option value="通过">通过</option>
                <option value="退稿">退稿</option>
              </select>
            </label>
            <button class="btn primary" type="submit" data-testid="complete-button">办结校对</button>
          </form>
        </div>
      </article>

      <article class="handover-panel" aria-label="暂缓送达的材料">
        <h3>暂缓材料 <span class="count">{{ held.length }}</span></h3>
        <p class="stage-empty" v-if="!held.length">没有暂缓送达的完整交接材料</p>
        <p class="transfer-note">
          两段传输：待办可办理 {{ pendingBytes }} 字节 · 到两份回执 {{ receiptBytes }} 字节（不含材料正文）。
        </p>
        <div v-for="row in held" :key="`held-${row.id}`" class="handover-card" :data-testid="`held-${row.id}`">
          <h4>{{ row.article }} · 材料 {{ row.id }}</h4>
          <p>校对人 {{ row.editor }}：{{ row.opinion }}（{{ row.status }}，尚未提交）</p>
          <button class="btn" type="button" data-testid="release-button" @click="release(row.id)">放行材料</button>
        </div>
        <form class="trial-form" @submit.prevent="registerMaterial">
          <h4>登记暂缓材料（试点）</h4>
          <label><span>文稿编号</span><input v-model="material.article" data-testid="material-article" /></label>
          <label><span>校对人</span><input v-model="material.editor" data-testid="material-editor" /></label>
          <label><span>校对意见</span><input v-model="material.opinion" data-testid="material-opinion" /></label>
          <label class="wide"><span>完整材料正文（仅暂缓保存，不进待办/回执）</span><textarea v-model="material.body" data-testid="material-body" rows="2"></textarea></label>
          <button class="btn" type="submit" data-testid="material-submit">登记暂缓</button>
        </form>
      </article>
    </section>

    <article class="handover-panel" aria-label="办结回执">
      <h3>办结回执与归属</h3>
      <table class="data-table" data-testid="handover-ledger">
        <thead>
          <tr>
            <th>交接</th><th>原指派稿件</th><th>交出 → 接手</th><th>交接状态</th>
            <th>交来结论</th><th>关联校对回执</th><th>回执意见</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in ledger" :key="`ledger-${item.handover.id}`" :data-testid="`ledger-${item.handover.id}`">
            <td>{{ item.handover.id }}</td>
            <td>{{ item.handover['交接文稿'] }}</td>
            <td>{{ item.handover['交出编辑'] }} → {{ item.handover['接手编辑'] }}</td>
            <td>{{ item.handover.status }}</td>
            <td>{{ item.carryConclusion || '—' }}</td>
            <td>{{ item.handover['关联校对回执'] || '—' }}</td>
            <td>{{ item.completedProofing ? item.completedProofing['校对意见'] : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </article>

    <p class="page-foot">
      <span>签发人可在刊发办理按这些回执核对归属与办理依据</span>
      <RouterLink to="/publication-workflow">打开刊发办理</RouterLink>
    </p>

    <details class="event-log" data-testid="event-log">
      <summary>现场记录（{{ events.length }} 条）</summary>
      <ol>
        <li v-for="event in events" :key="event.seq" :data-kind="event.kind">
          <span class="event-seq">#{{ event.seq }}</span>
          <span class="event-time">{{ event.at.slice(11, 19) }}</span>
          <strong>{{ event.article || '—' }}</strong>
          {{ event.action }}：{{ event.detail }}
        </li>
      </ol>
    </details>
  </section>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { listEvents, type FlowEvent } from '@/data/event-log'

import {
  acceptHandover,
  byteLength,
  completeHandoverProofing,
  handoverLedger,
  handoverPendingPayload,
  handoverReceiptPayload,
  listHandoverPending,
  listHeldMaterials,
  releaseMaterial,
  registerHeldMaterial,
  type HeldMaterialView,
} from '@/domain/handover-workflow'

const message = ref('')
const ledger = ref<ReturnType<typeof handoverLedger>>([])
const pending = ref<ReturnType<typeof listHandoverPending>>({ accept: [], complete: [] })
const held = ref<HeldMaterialView[]>([])
const events = ref<FlowEvent[]>([])
const opinions = reactive<Record<number, string>>({})
const conclusions = reactive<Record<number, string>>({})
const material = reactive({ article: '', editor: '', opinion: '', body: '' })
const pendingBytes = ref(0)
const receiptBytes = ref(0)

// 输入框首次出现时带出交来的结论，之后由接手人决定改不改。
function opinionDraft(id: number, fallback: string): string {
  if (!(id in opinions)) opinions[id] = fallback
  return opinions[id]
}

function conclusionDraft(id: number, fallback: string): string {
  if (!(id in conclusions)) conclusions[id] = fallback
  return conclusions[id]
}

function setDraft<T extends Record<number, string>>(store: T, id: number, value: string) {
  store[id] = value
}

function reload() {
  ledger.value = handoverLedger()
  pending.value = listHandoverPending()
  held.value = listHeldMaterials()
  pendingBytes.value = byteLength(handoverPendingPayload())
  receiptBytes.value = byteLength(handoverReceiptPayload())
  // 实际先后以事件日志为准：材料请求、校对提交、签发尝试、材料放行。
  events.value = listEvents().slice(-50).reverse()
}

function accept(id: number) {
  const outcome = acceptHandover(id)
  message.value = outcome.message
  reload()
}

function complete(id: number, carryConclusion: string, carryOpinion: string) {
  const outcome = completeHandoverProofing(id, {
    opinion: opinions[id] ?? carryOpinion,
    conclusion: conclusions[id] ?? carryConclusion,
  })
  message.value = outcome.message
  reload()
}

function release(id: number) {
  const outcome = releaseMaterial(id)
  message.value = outcome.message
  reload()
}

function registerMaterial() {
  if (!material.article.trim() || !material.opinion.trim()) {
    message.value = '请填写文稿编号与校对意见'
    return
  }
  const outcome = registerHeldMaterial({
    article: material.article.trim(),
    editor: material.editor.trim() || '材校员',
    opinion: material.opinion.trim(),
    body: material.body,
  })
  message.value = outcome.message
  material.article = ''
  material.editor = ''
  material.opinion = ''
  material.body = ''
  reload()
}

onMounted(reload)
</script>

<style scoped>
.handover-columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr));
  gap: 1rem;
  margin-bottom: 1rem;
}
.handover-panel {
  border: 1px solid #d7e0ea;
  border-radius: .5rem;
  padding: 1rem;
  background: #fff;
  min-width: 0;
}
.handover-panel h3 {
  margin: 0 0 .75rem;
}
.count {
  display: inline-block;
  min-width: 1.5em;
  padding: 0 .4em;
  border-radius: 999px;
  background: #e6ede7;
  font-size: 12px;
  text-align: center;
}
.handover-card {
  border-top: 1px solid #eef2f6;
  padding: .75rem 0;
}
.handover-card h4 {
  margin: 0 0 .5rem;
}
.handover-meta {
  display: grid;
  grid-template-columns: 7em 1fr;
  gap: .25rem .75rem;
  font-size: 13px;
  margin: 0 0 .5rem;
}
.handover-meta dt {
  color: #50665e;
}
.handover-meta dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.opinion-form,
.trial-form {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
  align-items: flex-end;
}
.opinion-form label,
.trial-form label {
  display: flex;
  flex-direction: column;
  font-size: 12px;
  color: #50665e;
  flex: 1 1 8rem;
}
.opinion-form label.inline {
  flex: 0 0 6rem;
}
.opinion-form input,
.trial-form input {
  font: inherit;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  padding: 6px 8px;
  max-width: 100%;
}
.trial-form {
  margin-top: .75rem;
  border-top: 1px solid #eef2f6;
  padding-top: .75rem;
}
.trial-form h4 {
  flex: 1 1 100%;
  margin: 0 0 .25rem;
}
.material-size {
  font-size: 12px;
  color: #64748b;
}
.workflow-message {
  min-height: 1.5em;
}
.stage-empty {
  color: #64748b;
  font-size: 13px;
}
.event-log {
  margin-top: 1.5rem;
  border: 1px solid #d7e0ea;
  border-radius: .5rem;
  background: #fff;
  padding: .75rem 1rem;
}
.event-log summary {
  cursor: pointer;
  font-weight: 600;
}
.event-log ol {
  margin: .75rem 0 0;
  padding-left: 1.25rem;
  font-size: 13px;
}
.event-log li {
  margin-bottom: .35rem;
}
.event-seq {
  display: inline-block;
  min-width: 2.5em;
  color: #64748b;
}
.event-time {
  color: #64748b;
  margin-right: .5rem;
}
.pending-summary {
  margin: .4rem 0 0;
  font-size: 13px;
  color: #1f6feb;
}
</style>
