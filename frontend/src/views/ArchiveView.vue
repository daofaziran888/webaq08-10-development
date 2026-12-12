<template>
  <section class="page" data-module="archive">
    <header class="page-head">
      <div>
        <h2>归档管理</h2>
        <p class="page-desc">
          补档待办从被拒签的实际办理依据接手；只认本次补核实际提交的回执，历史回执不能结案。
        </p>
      </div>
      <button class="btn" type="button" data-testid="refresh" @click="reload">刷新补档</button>
    </header>

    <p class="workflow-message" role="status" data-testid="archive-message">{{ message }}</p>

    <section class="archive-columns">
      <article class="archive-panel" aria-label="补档核对">
        <h3>补档核对 <span class="count">{{ supplements.length }}</span></h3>
        <p v-if="!supplements.length" class="stage-empty">暂无补档待办</p>
        <div v-for="item in supplements" :key="item.id" class="supplement-card" :data-testid="`supplement-${item.id}`" :data-status="item.status">
          <h4>补档 {{ item.id }} · {{ item.article }}</h4>
          <dl class="supplement-meta">
            <dt>拒签依据</dt>
            <dd data-testid="supplement-reason">{{ item.reason }}</dd>
            <dt>当前状态</dt>
            <dd data-testid="supplement-status">{{ item.status }}</dd>
            <dt>接手档案员</dt>
            <dd data-testid="supplement-checker">{{ item.checker || '未接手' }}</dd>
            <dt>转交</dt>
            <dd data-testid="supplement-transfer">{{ item.transferFrom ? `${item.transferFrom} → ${item.transferTo || '—'}` : '—' }}</dd>
            <dt>本次结果</dt>
            <dd data-testid="supplement-result">{{ item.result ? `${item.result}（${item.actualChecker}）` : '尚未提交' }}</dd>
          </dl>
          <div class="supplement-actions">
            <button class="btn" type="button" data-testid="take-button" @click="take(item.id)">接手补核</button>
            <button class="btn" type="button" data-testid="open-basis" @click="openBasis(item.id)">查看原退稿依据</button>
          </div>
          <form class="opinion-form" v-if="item.checker" @submit.prevent="transact(item.id)">
            <label>
              <span>转给原经手人</span>
              <input v-model="transfers[item.id]" data-testid="transfer-input" />
            </label>
            <button class="btn" type="submit" data-testid="transfer-button">转交亲办</button>
          </form>
          <form class="opinion-form" v-if="item.checker" @submit.prevent="returnToChecker(item.id)">
            <label>
              <span>原经手人复核意见（交还时可选）</span>
              <input v-model="returns[item.id]" data-testid="return-input" />
            </label>
            <button class="btn" type="submit" data-testid="return-button">复核后交还档案员</button>
          </form>
          <form class="opinion-form" v-if="item.checker" @submit.prevent="submitResult(item.id)">
            <label>
              <span>实际办理人</span>
              <input :value="checkerDraft(item.id, item.transferTo || item.checker)" data-testid="actual-checker" @input="setDraft(checkers, item.id, ($event.target as HTMLInputElement).value)" />
            </label>
            <label>
              <span>补核结论</span>
              <input v-model="results[item.id]" data-testid="check-conclusion" />
            </label>
            <button class="btn primary" type="submit" data-testid="submit-check">提交本次补核</button>
          </form>
          <div class="supplement-actions" v-if="item.checker">
            <button class="btn" type="button" data-testid="read-outcome" @click="readOutcome(item.id)">
              读取实际结案结果
            </button>
            <button class="btn primary" type="button" data-testid="confirm-supplement" @click="confirm(item.id)">
              从同一待办确认结案
            </button>
          </div>
        </div>
      </article>

      <article class="archive-panel" aria-label="档案台账">
        <h3>档案台账 <span class="count">{{ ledger.length }}</span></h3>
        <p v-if="!ledger.length" class="stage-empty">暂无补档结论</p>
        <table v-else class="data-table" data-testid="archive-ledger">
          <thead>
            <tr><th>编号</th><th>文稿</th><th>依据</th><th>实际补核人</th><th>结论</th></tr>
          </thead>
          <tbody>
            <tr v-for="row in ledger" :key="row.id" :data-testid="`ledger-${row.id}`">
              <td>{{ row.id }}</td>
              <td>{{ row.article }}</td>
              <td>{{ row.basis }}</td>
              <td>{{ row.checker }}</td>
              <td>{{ row.conclusion }}</td>
            </tr>
          </tbody>
        </table>
        <p class="hint">
          台账确认后，补档才结案。签发人即使先办完该稿的下一轮签发，也不能拿它顶替这笔历史补档。
        </p>
      </article>
    </section>
  </section>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'

import {
  confirmSupplement,
  delegateSupplement,
  listArchiveLedger,
  listSupplements,
  openSupplementBasis,
  readSupplementOutcome,
  returnSupplement,
  submitSupplementResult,
  takeSupplement,
  type ArchiveLedgerEntry,
  type ArchiveSupplement,
} from '@/domain/handover-workflow'

const message = ref('')
const supplements = ref<ArchiveSupplement[]>([])
const ledger = ref<ArchiveLedgerEntry[]>([])
const checkers = reactive<Record<number, string>>({})
const results = reactive<Record<number, string>>({})
const transfers = reactive<Record<number, string>>({})
const returns = reactive<Record<number, string>>({})

function checkerDraft(id: number, fallback: string): string {
  if (!(id in checkers)) checkers[id] = fallback
  return checkers[id]
}
function setDraft(store: Record<number, string>, id: number, value: string) {
  store[id] = value
}

function reload() {
  supplements.value = listSupplements()
  ledger.value = listArchiveLedger()
}

function take(id: number) {
  const outcome = takeSupplement(id, checkers[id] ?? '')
  message.value = outcome.message
  reload()
}

function openBasis(id: number) {
  const outcome = openSupplementBasis(id)
  message.value = outcome.message
}

function submitResult(id: number) {
  const outcome = submitSupplementResult(id, checkers[id] ?? '', results[id] ?? '')
  message.value = outcome.message
  if (outcome.ok) results[id] = ''
  reload()
}

function confirm(id: number) {
  const outcome = confirmSupplement(id, checkers[id] ?? '')
  message.value = outcome.message
  reload()
}

function readOutcome(id: number) {
  message.value = readSupplementOutcome(id).message
}

function transact(id: number) {
  const outcome = delegateSupplement(id, transfers[id] ?? '')
  message.value = outcome.message
  reload()
}

function returnToChecker(id: number) {  const supplement = supplements.value.find((item) => item.id === id)
  const actor = supplement?.transferTo || checkers[id] || ''
  const outcome = returnSupplement(id, actor, '复核完成', returns[id] ?? '')
  message.value = outcome.message
  if (outcome.ok) returns[id] = ''
  reload()
}

onMounted(reload)
</script>

<style scoped>
.archive-columns {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr));
  gap: 1rem;
}
.archive-panel {
  border: 1px solid #d7e0ea;
  border-radius: .5rem;
  padding: 1rem;
  background: #fff;
  min-width: 0;
}
.archive-panel h3 {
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
.supplement-card {
  border-top: 1px solid #eef2f6;
  padding: .75rem 0;
}
.supplement-card h4 {
  margin: 0 0 .5rem;
}
.supplement-meta {
  display: grid;
  grid-template-columns: 7em 1fr;
  gap: .25rem .75rem;
  font-size: 13px;
  margin: 0 0 .5rem;
}
.supplement-meta dt {
  color: #50665e;
}
.supplement-meta dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.supplement-actions {
  display: flex;
  gap: .5rem;
  flex-wrap: wrap;
}
.opinion-form {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
  align-items: flex-end;
  margin-top: .5rem;
}
.opinion-form label {
  display: flex;
  flex-direction: column;
  font-size: 12px;
  color: #50665e;
  flex: 1 1 8rem;
}
.opinion-form input {
  font: inherit;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  padding: 6px 8px;
  max-width: 100%;
}
.workflow-message {
  min-height: 1.5em;
}
.stage-empty,
.hint {
  color: #64748b;
  font-size: 13px;
}
</style>
