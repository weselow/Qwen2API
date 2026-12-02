<template>
  <div class="dashboard-scroll w-100vw h-100vh p-4 overflow-y-auto">
    <div class="container mx-auto">
      <div class="flex flex-col md:flex-row justify-between items-start md:items-center mb-6 px-4 space-y-4 md:space-y-0 pt-5">
        <div class="flex items-center gap-3">
          <router-link
            to="/"
            class="action-button font-bold border border-gray-200 bg-white/60 text-gray-800 px-3 py-2 rounded-xl shadow-sm hover:bg-white/90 transition-all duration-300"
          >
            ← {{ t('clients.backToDashboard') }}
          </router-link>
          <h1 class="text-3xl md:text-4xl font-bold">{{ t('clients.title') }}</h1>
        </div>
        <LangSwitcher />
      </div>

      <div class="px-4 space-y-4">
        <p class="text-sm text-gray-600">
          <span>{{ t('clients.since', { since: formatTime(data.since) }) }}</span>
          <span class="mx-2">·</span>
          <span>{{ t('clients.refreshNote') }}</span>
          <template v-if="updatedAt">
            <span class="mx-2">·</span>
            <span>{{ t('clients.updatedAt', { time: formatTime(updatedAt) }) }}</span>
          </template>
        </p>

        <p v-if="loadError" class="text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-3 py-2">{{ loadError }}</p>

        <div v-if="loading" class="text-center py-12 text-gray-500">
          <svg class="animate-spin h-6 w-6 mx-auto mb-2" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="m4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
          {{ t('clients.loading') }}
        </div>

        <div v-else class="space-y-4">
          <section
            v-for="card in cards"
            :key="card.kind === 'rejected' ? 'rejected' : `key:${card.key}`"
            class="bg-white/50 backdrop-blur-sm border border-white/40 rounded-2xl p-4 shadow"
          >
            <div class="flex flex-wrap items-center justify-between gap-2 mb-1">
              <h2 class="text-lg font-semibold">
                {{ t(KIND_LABELS[card.kind]) }}
                <code v-if="card.key" class="ml-2 inline-block max-w-full font-mono text-base font-normal bg-white/70 border border-gray-200 rounded-lg px-2 py-0.5 select-all break-all">{{ card.key }}</code>
              </h2>
              <span class="text-sm text-gray-600">
                {{ t('clients.addresses', { n: card.clients.length }) }} · {{ t('clients.requests', { n: requestsOf(card.clients) }) }}
              </span>
            </div>
            <p v-if="card.kind === 'rejected'" class="text-xs text-gray-500 mb-1">{{ t('clients.rejectedHint') }}</p>
            <!-- On a phone the table scrolls inside its card; the page itself does not go sideways. -->
            <div class="overflow-x-auto">
            <table class="w-full text-sm">
              <thead>
                <tr class="text-left text-gray-500">
                  <th class="py-1 pr-4 font-medium">{{ t('clients.colIp') }}</th>
                  <th class="py-1 pr-4 font-medium">{{ t('clients.colRequests') }}</th>
                  <th class="py-1 pr-4 font-medium whitespace-nowrap">{{ t('clients.colFirstSeen') }}</th>
                  <th class="py-1 font-medium whitespace-nowrap">{{ t('clients.colLastSeen') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="card.clients.length === 0">
                  <td colspan="4" class="py-3 text-gray-400">{{ t('clients.noClients') }}</td>
                </tr>
                <tr v-for="client in card.clients" :key="client.ip" class="border-t border-gray-200/70">
                  <td class="py-1.5 pr-4 font-mono">{{ client.ip }}</td>
                  <td class="py-1.5 pr-4">{{ client.requests }}</td>
                  <td class="py-1.5 pr-4 whitespace-nowrap">{{ formatTime(client.firstSeen) }}</td>
                  <td class="py-1.5 whitespace-nowrap">{{ formatTime(client.lastSeen) }}</td>
                </tr>
              </tbody>
            </table>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import axios from 'axios'
import LangSwitcher from '../components/LangSwitcher.vue'

const { t, locale } = useI18n()

// While the page is open it asks again every 30 seconds: the tables change with every request that comes.
const REFRESH_MS = 30 * 1000

const KIND_LABELS = Object.freeze({
  admin: 'clients.kindAdmin',
  regular: 'clients.kindRegular',
  rejected: 'clients.kindRejected'
})

const getAuthHeaders = () => ({
  'Authorization': localStorage.getItem('apiKey') || ''
})

const loading = ref(true)
const loadError = ref('')
const updatedAt = ref(null)
// The shape of /api/keyClients (src/routes/settings.js): { since, keys: [{ key, isAdmin, clients }], rejected }.
// since is the start of the process: the count is kept in memory and a restart empties it.
const data = ref({ since: null, keys: [], rejected: { clients: [] } })

const clientsOf = entry => Array.isArray(entry?.clients) ? entry.clients : []
const formatTime = value => typeof value === 'number' && Number.isFinite(value)
  ? new Date(value).toLocaleString(locale.value)
  : '—'
const requestsOf = clients => clients.reduce((sum, client) => sum + (Number(client.requests) || 0), 0)

// A card per key, as /api/keyClients lists them — the administrator's first — and the rejected apart, the last.
const cards = computed(() => [
  ...data.value.keys.map(entry => ({
    key: entry.key,
    kind: entry.isAdmin ? 'admin' : 'regular',
    clients: clientsOf(entry)
  })),
  { key: '', kind: 'rejected', clients: clientsOf(data.value.rejected) }
])

async function load() {
  try {
    const response = await axios.get('/api/keyClients', { headers: getAuthHeaders() })
    const payload = response.data || {}
    data.value = {
      since: payload.since,
      keys: Array.isArray(payload.keys) ? payload.keys : [],
      rejected: { clients: clientsOf(payload.rejected) }
    }
    updatedAt.value = Date.now()
    loadError.value = ''
  } catch (error) {
    console.error('Failed to load keyClients', error)
    const status = error?.response?.status
    loadError.value = t('clients.loadFailed') + (status ? `HTTP ${status}` : (error?.message || ''))
  } finally {
    loading.value = false
  }
}

let refreshTimer = null

onMounted(() => {
  load()
  refreshTimer = setInterval(load, REFRESH_MS)
})

onBeforeUnmount(() => {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
})
</script>
