<template>
  <section class="page">
    <header class="page-head">
      <div>
        <h2>刊发办理</h2>
        <p class="page-desc">按公报编号核对校对、审签、发布和归档登记。</p>
      </div>
    </header>
    <form class="filter-bar" @submit.prevent="search">
      <label class="filter-item">
        <span>公报编号</span>
        <input v-model="query" required />
      </label>
      <button class="btn" type="submit">查找公报</button>
    </form>
    <p class="workflow-message" role="status">{{ message }}</p>
    <template v-if="result">
      <h3>{{ result.code }}</h3>
      <p class="workflow-decision" :data-result="headDecision.conclusion">
        {{ headDecision.allowed ? '可签发' : '不可签发' }}：{{ headDecision.reason }}
      </p>
      <p v-if="latestOutcome" class="workflow-outcome" :data-result="latestOutcome.result" data-testid="sign-outcome">
        本次签发结果：{{ latestOutcome.result === 'signed' ? '实际签发' : '当场拒签' }} — {{ latestOutcome.reason }}
      </p>
      <button
        v-for="item in unresolvedHandovers"
        :key="`verify-${item}`"
        class="btn ghost"
        type="button"
        data-testid="verify-opinions"
        @click="verify(item)"
      >
        核对交接 {{ item }} 已提交意见
      </button>
      <div class="workflow-stages">
        <section class="workflow-stage" aria-label="校对记录">
          <h4>校对记录</h4>
          <p>{{ result.proofingResult.message }}</p>
          <ul v-if="result.proofing.length">
            <li v-for="row in visibleProofings" :key="row.id">
              <strong>{{ row['校对人'] }}</strong> {{ row['校对意见'] }}（{{ row.status }}）
              <em v-if="isHeld(row)" class="superseded" data-testid="proofing-held">暂缓中，尚未提交</em>
              <em v-else-if="supersededReason(row)" data-testid="superseded-receipt" class="superseded">
                已被 {{ supersededReason(row) }} 取代，仅作历史意见
              </em>
            </li>
          </ul>
          <RouterLink to="/proofing">打开校对记录</RouterLink>
        </section>
        <section class="workflow-stage" aria-label="审签记录">
          <h4>审签记录</h4>
          <p v-if="!result.approval.length">暂无该公报的审签记录</p>
          <ul v-else>
            <li v-for="row in result.approval" :key="row.id">
              <strong>{{ row['签发人'] }}</strong> {{ row['签发日期'] }}（{{ row.status }}）
              <button v-if="canOperate(row.status)" class="link" type="button" @click="execute('sign', row.id)">签发</button>
            </li>
          </ul>
          <RouterLink to="/approval">打开审签记录</RouterLink>
        </section>
        <section class="workflow-stage" aria-label="发布登记">
          <h4>发布登记</h4>
          <p>{{ result.approvalResult.reason }}</p>
          <p v-if="!result.publication.length">暂无该公报的发布登记</p>
          <ul v-else>
            <li v-for="row in result.publication" :key="row.id">
              <strong>{{ row['发布渠道'] }}</strong> {{ row['发布日期'] }}（{{ row.status }}）
              <button v-if="canOperate(row.status)" class="link" type="button" @click="execute('publish', row.id)">登记发布</button>
              <button v-if="row.status === '已核准' && !row.abnormal && !result.archive.length" class="link" type="button" @click="execute('create-archive', row.id)">创建归档登记</button>
            </li>
          </ul>
          <RouterLink to="/publish">打开发布登记</RouterLink>
        </section>
        <section class="workflow-stage" aria-label="办理依据">
          <h4>办理依据</h4>
          <p v-if="!basisVisible.length" class="stage-empty">暂无已生效的办理依据</p>
          <ul v-else class="basis-list" data-testid="sign-basis">
            <li v-for="(item, index) in basisVisible" :key="`${item.source}-${item.recordId}-${index}`" :data-source="item.source">
              <strong>{{ item.source }}</strong>（记录 {{ item.recordId }}，交接 {{ item.handoverId || '—' }}）：
              {{ item.editor }}「{{ item.opinion }}」— {{ item.completedAt }}
            </li>
          </ul>
          <ul v-if="detail.handovers.length" class="handover-list" data-testid="handover-links">
            <li v-for="item in detail.handovers" :key="item.handover.id">
              交接 {{ item.handover.id }}：{{ item.handover['交出编辑'] }} → {{ item.handover['接手编辑'] }}
              （{{ item.handover.status }}）
              <span v-if="item.completedProofing" data-testid="handover-receipt">
                回执 {{ item.completedProofing.id }}：{{ item.completedProofing['校对意见'] }}
              </span>
              <span v-else-if="item.carryOpinion" data-testid="handover-carry">
                交来意见：{{ item.carryOpinion }}（{{ item.carryConclusion || '未提交' }}）
              </span>
            </li>
          </ul>
          <p v-if="detail.held.length" class="held-note" data-testid="held-materials">
            暂缓材料：{{ detail.held.map((row) => `${row.id}（${row.editor}）`).join('、') }} 尚未提交
          </p>
          <div v-if="detail.supplements.length" class="supplement-inline" data-testid="inline-supplement">
            <h5>补档核对</h5>
            <div v-for="item in detail.supplements" :key="item.id" :data-status="item.status" class="supplement-inline-item">
              <span>补档 {{ item.id }}（{{ item.status }}）{{ item.reason }}</span>
              <button class="link" type="button" data-testid="inline-take" @click="takeSupplement(item.id)">接手补核</button>
              <button class="link" type="button" data-testid="inline-open-basis" @click="openSupplementBasisFrom(item.id)">查看原退稿依据</button>
              <button class="link" type="button" data-testid="inline-confirm" @click="confirmSupplementFrom(item.id)">确认结案</button>
            </div>
          </div>
          <ul v-if="detail.attempts.length" class="attempt-list" data-testid="sign-attempts">
            <li v-for="attempt in detail.attempts" :key="attempt.id" :data-result="attempt.result">
              尝试 {{ attempt.id }}：{{ attempt.result === 'signed' ? '实际签发' : '当场拒签' }} — {{ attempt.reason }}
            </li>
          </ul>
          <p class="stage-note">
            已生效的退稿会作为本次拒签依据保留；迟到的通过意见只作历史意见展示，并标明已被退稿取代。
          </p>
        </section>
        <section class="workflow-stage" aria-label="补档核对">
          <h4>补档核对</h4>
          <p v-if="!detail.supplements.length" class="stage-empty">暂无补档待办</p>
          <ul v-else data-testid="supplement-list">
            <li v-for="item in detail.supplements" :key="item.id" :data-status="item.status">
              补档 {{ item.id }}（{{ item.status }}）：{{ item.reason }}
              <span v-if="item.actualChecker" data-testid="supplement-checker">实际补核人 {{ item.actualChecker }}</span>
              <RouterLink to="/archive">到归档管理补核</RouterLink>
            </li>
          </ul>
          <ul v-if="detail.ledgers.length" data-testid="ledger-list">
            <li v-for="item in detail.ledgers" :key="item.id">
              台账 {{ item.id }}：{{ item.basis }}；结论 {{ item.conclusion }}（{{ item.checker }}）
            </li>
          </ul>
        </section>
        <section class="workflow-stage" aria-label="归档管理">
          <h4>归档管理</h4>
          <p v-if="!result.archive.length">暂无该公报的归档登记</p>
          <ul v-else>
            <li v-for="row in result.archive" :key="row.id">
              <strong>{{ row['档案位置'] }}</strong> {{ row['保存份数'] }} 份（{{ row.status }}）
              <button v-if="canOperate(row.status)" class="link" type="button" @click="execute('confirm-archive', row.id)">确认归档</button>
            </li>
          </ul>
          <RouterLink to="/archive">打开归档管理</RouterLink>
        </section>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { lookupPublication, runPublicationOperation, type WorkflowOperation } from '@/domain/publication-workflow'
import {
  confirmSupplement as confirmSupplementFromDomain,
  openSupplementBasis,
  publicationDetail,
  resolveSignDecision,
  signBasisFor,
  takeSupplement as takeSupplementFrom,
  verifySubmittedOpinions,
  type SignAttempt,
  type SignBasis,
} from '@/domain/handover-workflow'
import type { EntryRow } from '@/data/types'

const query = ref('')
const result = ref<ReturnType<typeof lookupPublication>>()
const message = ref('')
const basisVisible = ref<SignBasis[]>([])
const latestOutcome = ref<SignAttempt | null>(null)

const detail = computed(() => {
  const code = result.value?.code ?? ''
  return publicationDetail(code)
})

// 页头结论针对「下一条要签发的审签记录」：已拒签的那一轮保留冻结依据，
// 下一轮才是新的一轮判定。
const nextApproval = computed(() =>
  (result.value?.approval ?? [])
    .filter((row) => canOperate(row.status))
    .sort((a, b) => Number(a.id) - Number(b.id))[0],
)

const headDecision = computed(() => {
  const code = result.value?.code ?? ''
  return nextApproval.value
    ? resolveSignDecision(code, Number(nextApproval.value.id))
    : resolveSignDecision(code)
})

const unresolvedHandovers = computed(() =>
  detail.value.handovers
    .filter((item) => item.handover.status !== '已撤回')
    .map((item) => Number(item.handover.id)),
)

function refresh(code: string) {
  result.value = lookupPublication(code)
  // 「已拒签的实际办理依据」一旦冻结就优先展示，其次才是实际签发时的依据。
  basisVisible.value = signBasisFor(code)
  latestOutcome.value = null
}

function search() {
  const code = query.value.trim()
  if (!code) return
  message.value = ''
  refresh(code)
}

function canOperate(status: string) {
  return status === '拟稿' || status === '待审读'
}

function execute(operation: WorkflowOperation, rowId: number) {
  if (!result.value) return
  const code = result.value.code
  const outcome = runPublicationOperation(code, operation, rowId)
  refresh(code)
  message.value = outcome.message
  if (operation === 'sign') {
    const attempt = detail.value.attempts
      .slice()
      .sort((a, b) => b.id - a.id)[0]
    latestOutcome.value = attempt ?? null
  }
}

function verify(handoverId: number) {
  message.value = verifySubmittedOpinions(handoverId).message
}

// 迟到的通过意见仍可查看，但明确标出它已被生效的退稿取代。
function supersededReason(row: EntryRow): string {
  if (isHeldRow(row)) return ''
  const opinion = String(row['校对意见'] ?? '')
  const isPass = !opinion.includes('退稿') && !opinion.includes('不通过')
  if (!isPass) return ''
  const rejected = detail.value.attempts.find((attempt) => attempt.result === 'rejected')
  if (!rejected) return ''
  if (rejected.basis.some((item) => item.recordId === Number(row.id))) return ''
  const rejectEntry = rejected.basis.find((item) => item.status === '退稿')
  return rejectEntry ? `退稿记录 ${rejectEntry.recordId}` : '生效退稿'
}

function isHeldRow(row: EntryRow): boolean {
  if (!String(row['校对标识'] ?? '').startsWith('暂缓材料-')) return false
  // 备注里写了放行时间就不再算暂缓。
  return !String(row['备注'] ?? '').includes('放行时间')
}

function isHeld(row: EntryRow): boolean {
  return isHeldRow(row)
}

// 补档也可以直接从这条稿的办理依据里接手和确认。
function takeSupplement(id: number) {
  message.value = takeSupplementFrom(id, '档案员').message
}

function openSupplementBasisFrom(id: number) {
  message.value = openSupplementBasis(id).message
}

function confirmSupplementFrom(id: number) {
  message.value = confirmSupplementFromDomain(id, '档案员').message
}

const visibleProofings = computed(() =>
  (result.value?.proofing ?? []).filter((row) => !String(row['校对标识'] ?? '').startsWith('补核回执-')),
)
</script>

<style scoped>
.workflow-stages {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 19rem), 1fr));
  gap: 1rem;
}
.workflow-stage {
  min-width: 0;
  padding: 1rem;
  border: 1px solid #d7e0ea;
  border-radius: .5rem;
  overflow-wrap: anywhere;
}
.workflow-stage h4 {
  margin: 0 0 .75rem;
}
.workflow-stage li {
  margin-bottom: .5rem;
}
.workflow-message {
  min-height: 1.5em;
}
.workflow-decision {
  padding: .6rem .8rem;
  border-radius: .4rem;
  background: #eef6ee;
  font-size: 14px;
}
.workflow-decision[data-result="退稿"],
.workflow-decision[data-result="无"] {
  background: #fdecec;
  color: #8a1c1c;
}
.workflow-outcome {
  font-size: 13px;
}
.workflow-outcome[data-result="rejected"] {
  color: #8a1c1c;
}
.superseded {
  display: block;
  font-size: 12px;
  color: #8a5a00;
}
.stage-note {
  font-size: 12px;
  color: #64748b;
}
.supplement-inline {
  margin-top: .75rem;
  border-top: 1px solid #eef2f6;
  padding-top: .5rem;
}
.supplement-inline h5 {
  margin: 0 0 .35rem;
  font-size: 13px;
}
.supplement-inline-item {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem;
  font-size: 12px;
  margin-bottom: .35rem;
}
.supplement-inline-item .link {
  min-height: 0;
  padding: 0;
}
</style>
