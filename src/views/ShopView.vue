<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { collection, doc, onSnapshot, setDoc } from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { db, functions } from '@/firebase'
import { useAuthStore } from '@/stores/authStore'
import Navbar from '@/components/Navbar.vue'

interface ParticipantSummary {
  uid: string
  firstName: string
  lastName: string
  points: number
}

interface ShopCatalogItem {
  id: string
  icon: string
  name: string
  category: string
  description: string
  baseCost: number
  requiresTarget?: 'freeze' | 'grinch_theft'
}

const authStore = useAuthStore()
const buyingId = ref<string | null>(null)
const togglingShop = ref(false)
const savingDiscount = ref(false)
const feedback = ref<{ type: 'success' | 'danger'; text: string } | null>(null)

// Stato globale negozio (aperto/chiuso + sconto percentuale)
const shopPubliclyOpen = ref(false)
const shopDiscountPercent = ref(0)
const discountInput = ref(0)

// Partecipanti e lista esclusi dell'utente
const allParticipants = ref<ParticipantSummary[]>([])
const excludedSenderUids = ref<string[]>([])

// Bersagli selezionati nei menu a tendina
const selectedFreezeTarget = ref('')
const selectedGrinchTarget = ref('')

let unsubConfig: (() => void) | null = null
let unsubUsers: (() => void) | null = null
let unsubSecret: (() => void) | null = null

// Stato Modale Esito Acquisto
const purchaseModal = ref<{
  open: boolean
  icon: string
  title: string
  message: string
} | null>(null)

function closePurchaseModal() {
  purchaseModal.value = null
}

onMounted(() => {
  unsubConfig = onSnapshot(doc(db, 'gameConfig', 'status'), (snap) => {
    const data = snap.data() || {}
    shopPubliclyOpen.value = data.isShopOpen === true
    const disc = Number(data.shopDiscountPercent) || 0
    shopDiscountPercent.value = disc
    discountInput.value = disc
  })

  unsubUsers = onSnapshot(collection(db, 'users'), (snap) => {
    allParticipants.value = snap.docs.map((d) => ({
      uid: d.id,
      firstName: (d.data().firstName as string) || '',
      lastName: (d.data().lastName as string) || '',
      points: (d.data().points as number) || 0
    }))
  })
})

onUnmounted(() => {
  if (unsubConfig) unsubConfig()
  if (unsubUsers) unsubUsers()
  if (unsubSecret) unsubSecret()
})

watch(
  () => authStore.user?.uid,
  (uid) => {
    if (unsubSecret) {
      unsubSecret()
      unsubSecret = null
    }
    if (!uid) {
      excludedSenderUids.value = []
      return
    }
    unsubSecret = onSnapshot(doc(db, 'secrets', uid), (snap) => {
      excludedSenderUids.value = (snap.data()?.excludedSenders as string[]) || []
    })
  },
  { immediate: true }
)

const canAccessShop = computed(() => {
  if (authStore.profile?.isAdmin) return true
  return shopPubliclyOpen.value
})

const myUid = computed(() => authStore.user?.uid || '')
const myPoints = computed(() => authStore.profile?.points ?? 0)
const myBonuses = computed(() => (authStore.profile as any)?.activeBonuses || {})

// Classifica ordinata per punti decrescenti
const sortedLeaderboard = computed(() => {
  return [...allParticipants.value].sort((a, b) => b.points - a.points)
})

// Posizione attuale dell'utente (1-based)
const myRankPosition = computed(() => {
  const idx = sortedLeaderboard.value.findIndex((u) => u.uid === myUid.value)
  return idx >= 0 ? idx + 1 : 1
})

// Bersagli validi per Congelamento: Primi 5 in classifica (escluso se stesso)
const freezeTargets = computed(() => {
  return sortedLeaderboard.value.slice(0, 5).filter((u) => u.uid !== myUid.value)
})

// Bersagli validi per Furto del Grinch: Solo chi ha più punti dell'utente (senza mostrare il saldo)
const grinchTargets = computed(() => {
  return sortedLeaderboard.value.filter((u) => u.uid !== myUid.value && u.points > myPoints.value)
})

// Nomi dei partecipanti già esclusi tramite "Esclusione"
const excludedNames = computed(() => {
  return excludedSenderUids.value.map((uid) => {
    const found = allParticipants.value.find((p) => p.uid === uid)
    return found ? `${found.firstName} ${found.lastName}` : 'Partecipante'
  })
})

const shopItems: ShopCatalogItem[] = [
  {
    id: 'double_points',
    icon: '⚡',
    name: 'Doppi Punti',
    category: 'Potenziamento',
    description:
      'Raddoppia i punti guadagnati nella sfida immediatamente successiva all’acquisto (si consuma a fine sfida anche con 0 pt).',
    baseCost: 10
  },
  {
    id: 'anti_theft',
    icon: '🛡️',
    name: 'Anti-Furto',
    category: 'Difesa',
    description:
      'Scudo passivo: para automaticamente il prossimo Furto del Grinch o Congelamento lanciato contro di te e si consuma.',
    baseCost: 6
  },
  {
    id: 'slipstream',
    icon: '🚀',
    name: 'Scia Natalizia',
    category: 'Rimonta (dal 7° posto)',
    description:
      'Acquistabile solo dal 7° posto in giù. Se nella prossima sfida ti piazzi nei primi 5, guadagni +4 pt bonus extra!',
    baseCost: 4
  },
  {
    id: 'freeze',
    icon: '🥶',
    name: 'Congelamento',
    category: 'Attacco (Top 5)',
    description:
      'Colpisce un giocatore tra i primi 5 in classifica: nella prossima sfida subirà un malus di -1 pt (max 1 acquisto a sfida).',
    baseCost: 7,
    requiresTarget: 'freeze'
  },
  {
    id: 'grinch_theft',
    icon: '🦹',
    name: 'Furto del Grinch',
    category: 'Attacco',
    description:
      'Sottrai istantaneamente 3 punti a un partecipante che ha più punti di te in classifica (bloccabile da Anti-Furto).',
    baseCost: 7,
    requiresTarget: 'grinch_theft'
  },
  {
    id: 'exclusion',
    icon: '🕵️',
    name: 'Esclusione',
    category: 'Investigazione',
    description:
      'Gli Elfi ti rivelano istantaneamente il nome di 1 partecipante che NON è il tuo Babbo Natale Segreto.',
    baseCost: 10
  },
  {
    id: 'mystery_box',
    icon: '🎲',
    name: 'Pacco Misterioso',
    category: 'Fortuna (1 al giorno)',
    description:
      'Tenta la fortuna! Contiene Moneta d’Oro (+3 pt, 40%), Scudo Gratis (25%), Super Stella (+7 pt, 20%) o Carbone (0 pt, 15%).',
    baseCost: 4
  }
]

function getFinalCost(baseCost: number): number {
  const safeDiscount = Math.min(90, Math.max(0, shopDiscountPercent.value))
  if (safeDiscount === 0) return baseCost
  return Math.max(1, Math.round(baseCost * (1 - safeDiscount / 100)))
}

function getTodayRomeStr(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Rome' })
}

// Verifica se il bonus dell'oggetto è già attivo per l'utente (pulsante verde lampeggiante)
function isItemActiveForUser(itemId: string): boolean {
  const b = myBonuses.value
  switch (itemId) {
    case 'double_points':
      return b.doublePoints === true
    case 'anti_theft':
      return b.antiTheft === true
    case 'slipstream':
      return b.slipstream === true
    case 'freeze':
      return b.hasSentFreeze === true
    case 'mystery_box':
      return b.lastMysteryBoxDate === getTodayRomeStr()
    default:
      return false
  }
}

function getActiveLabel(itemId: string): string {
  if (itemId === 'freeze') return 'Già lanciato per la prossima sfida'
  if (itemId === 'mystery_box') return 'Aperto oggi (torna domani)'
  return 'Bonus Attivo'
}

// Messaggio di blocco specifico per requisiti (classifica, bersagli, ecc.)
function getRequirementBlockReason(item: ShopCatalogItem): string | null {
  if (item.id === 'slipstream' && myRankPosition.value < 7) {
    return `Disponibile dal 7° posto in giù (ora sei ${myRankPosition.value}°)`
  }
  if (item.id === 'freeze' && freezeTargets.value.length === 0) {
    return 'Nessun bersaglio disponibile nella Top 5'
  }
  if (item.id === 'grinch_theft' && grinchTargets.value.length === 0) {
    return 'Nessun giocatore ha più punti di te!'
  }
  return null
}

function isPurchaseDisabled(item: ShopCatalogItem): boolean {
  if (buyingId.value === item.id) return true
  if (myPoints.value < getFinalCost(item.baseCost)) return true
  if (getRequirementBlockReason(item) !== null) return true
  if (item.requiresTarget === 'freeze' && !selectedFreezeTarget.value) return true
  if (item.requiresTarget === 'grinch_theft' && !selectedGrinchTarget.value) return true
  return false
}

async function toggleShopVisibility() {
  if (!authStore.profile?.isAdmin) return
  togglingShop.value = true
  feedback.value = null
  try {
    const newState = !shopPubliclyOpen.value
    await setDoc(doc(db, 'gameConfig', 'status'), { isShopOpen: newState }, { merge: true })
    feedback.value = {
      type: 'success',
      text: newState
        ? 'Mercatino messo ONLINE per tutti i partecipanti!'
        : 'Mercatino messo OFFLINE per gli utenti non admin.'
    }
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message || 'Errore durante l’aggiornamento dello stato.' }
  } finally {
    togglingShop.value = false
  }
}

async function applyShopDiscount(percent: number) {
  if (!authStore.profile?.isAdmin) return
  const clamped = Math.min(90, Math.max(0, Math.round(Number(percent) || 0)))
  savingDiscount.value = true
  feedback.value = null
  try {
    await setDoc(
      doc(db, 'gameConfig', 'status'),
      { shopDiscountPercent: clamped },
      { merge: true }
    )
    discountInput.value = clamped
    feedback.value = {
      type: 'success',
      text:
        clamped > 0
          ? `Sconto del ${clamped}% applicato a tutto il Mercatino!`
          : 'Prezzi standard ripristinati (nessuno sconto attivo).'
    }
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message || 'Errore aggiornamento sconto.' }
  } finally {
    savingDiscount.value = false
  }
}

async function handleBuy(item: ShopCatalogItem) {
  let targetUid: string | undefined
  if (item.requiresTarget === 'freeze') {
    targetUid = selectedFreezeTarget.value
  } else if (item.requiresTarget === 'grinch_theft') {
    targetUid = selectedGrinchTarget.value
  }

  buyingId.value = item.id
  feedback.value = null
  try {
    const buyFn = httpsCallable(functions, 'buyShopItem')
    const res = await buyFn({ itemId: item.id, targetUid })
    const data = res.data as { message: string }
    
    // Mostra la modale con l'esito dell'acquisto
    purchaseModal.value = {
      open: true,
      icon: item.icon,
      title: `${item.name} — Esito`,
      message: data.message
    }

    if (item.requiresTarget === 'freeze') selectedFreezeTarget.value = ''
    if (item.requiresTarget === 'grinch_theft') selectedGrinchTarget.value = ''
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message || 'Errore durante l’acquisto.' }
  } finally {
    buyingId.value = null
  }
}
</script>

<template>
  <div class="min-vh-100 text-light pb-5">
    <Navbar />

    <div class="container py-4" style="max-width: 960px;">
      <div class="text-center mb-4">
        <h1 class="font-christmas display-4 text-warning mb-1">
          🎪 Mercatino di Natale 🎁
        </h1>
        <p class="text-white-50 mb-2">
          Investi i tuoi punti per potenziamenti, indagini o colpi di scena in classifica!
        </p>

        <!-- Banner Sconto Attivo visibile a tutti -->
        <div
          v-if="shopDiscountPercent > 0"
          class="d-inline-block badge bg-danger fs-6 px-4 py-2 rounded-pill shadow-sm mt-1"
        >
          🏷️ SALDI NATALIZI ATTIVI: -{{ shopDiscountPercent }}% su tutti gli articoli!
        </div>
      </div>

      <!-- PANNELLO CONTROLLO ADMIN (Visibilità + Sconti) -->
      <div
        v-if="authStore.profile?.isAdmin"
        class="xmas-card p-3 p-md-4 mb-4 border border-warning"
      >
        <div class="d-flex flex-wrap justify-content-between align-items-center gap-3 pb-3 border-bottom border-secondary">
          <div>
            <span class="badge bg-warning text-dark me-2">ADMIN</span>
            <strong>Stato Mercatino:</strong>
            <span :class="shopPubliclyOpen ? 'text-success fw-bold' : 'text-warning fw-bold'">
              {{ shopPubliclyOpen ? ' ONLINE (visibile a tutti)' : ' OFFLINE (solo anteprima Admin)' }}
            </span>
          </div>
          <button
            class="btn btn-sm fw-bold rounded-pill px-3"
            :class="shopPubliclyOpen ? 'btn-outline-danger' : 'btn-success'"
            :disabled="togglingShop"
            @click="toggleShopVisibility"
          >
            <span v-if="togglingShop" class="spinner-border spinner-border-sm me-1"></span>
            {{ shopPubliclyOpen ? 'Metti Offline' : 'Apri Mercatino a Tutti' }}
          </button>
        </div>

        <!-- Controllo Sconti Admin -->
        <div class="d-flex flex-wrap justify-content-between align-items-center gap-3 pt-3">
          <div>
            <strong>🏷️ Sconto Negozio:</strong>
            <span class="text-white-50 small ms-1">
              Attuale: <strong class="text-warning">{{ shopDiscountPercent }}%</strong>
            </span>
          </div>

          <div class="d-flex flex-wrap align-items-center gap-2">
            <button
              v-for="preset in [0, 15, 25, 50]"
              :key="preset"
              type="button"
              class="btn btn-sm rounded-pill"
              :class="shopDiscountPercent === preset ? 'btn-warning text-dark fw-bold' : 'btn-outline-light'"
              :disabled="savingDiscount"
              @click="applyShopDiscount(preset)"
            >
              {{ preset === 0 ? 'Nessuno (0%)' : `-${preset}%` }}
            </button>

            <div class="input-group input-group-sm" style="width: 135px;">
              <input
                v-model.number="discountInput"
                type="number"
                min="0"
                max="90"
                class="form-control bg-dark text-light border-secondary"
                placeholder="%"
              />
              <button
                class="btn btn-warning text-dark fw-bold"
                type="button"
                :disabled="savingDiscount"
                @click="applyShopDiscount(discountInput)"
              >
                OK
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- STATO CHIUSO (per utenti non admin quando isShopOpen è false) -->
      <div v-if="!canAccessShop" class="xmas-card-red p-5 text-center">
        <div class="display-1 mb-3">🔒🎄</div>
        <h2 class="font-christmas fs-1 text-warning mb-2">Bancarelle in allestimento!</h2>
        <p class="text-white-50 fs-5 mb-0">
          Il Mercatino di Natale è momentaneamente chiuso per l'allestimento delle bancarelle.
          Tornerà presto disponibile!
        </p>
      </div>

      <!-- NEGOZIO APERTO -->
      <div v-else>
        <div v-if="feedback" :class="`alert alert-${feedback.type} alert-dismissible fade show rounded-4`">
          {{ feedback.text }}
          <button type="button" class="btn-close" @click="feedback = null"></button>
        </div>

        <div class="row g-4">
          <div v-for="item in shopItems" :key="item.id" class="col-12 col-md-6">
            <div class="xmas-card p-4 h-100 d-flex flex-column justify-content-between">
              <div>
                <div class="d-flex justify-content-between align-items-start mb-2">
                  <span class="fs-1">{{ item.icon }}</span>
                  <span class="badge bg-dark border border-secondary text-white-50 rounded-pill px-3 py-1">
                    {{ item.category }}
                  </span>
                </div>

                <h4 class="fw-bold text-white mb-2">{{ item.name }}</h4>
                <p class="text-white-50 small mb-3">
                  {{ item.description }}
                  <template v-if="item.id === 'exclusion' && excludedNames.length > 0">
                    <span class="d-block mt-2 text-info fw-semibold">
                      Utenti già esclusi: {{ excludedNames.join(', ') }}.
                    </span>
                  </template>
                </p>

                <!-- Selettore Bersaglio: Congelamento (Top 5) -->
                <div v-if="item.requiresTarget === 'freeze' && !isItemActiveForUser('freeze')" class="mb-3">
                  <label class="form-label small text-info fw-semibold mb-1">
                    Scegli bersaglio (Primi 5 in classifica):
                  </label>
                  <select
                    v-model="selectedFreezeTarget"
                    class="form-select form-select-sm bg-dark text-light border-secondary"
                  >
                    <option value="">-- Seleziona un partecipante --</option>
                    <option v-for="t in freezeTargets" :key="t.uid" :value="t.uid">
                      {{ t.firstName }} {{ t.lastName }}
                    </option>
                  </select>
                </div>

                <!-- Selettore Bersaglio: Furto del Grinch (Solo chi ha più punti, SENZA saldo accanto) -->
                <div v-if="item.requiresTarget === 'grinch_theft'" class="mb-3">
                  <label class="form-label small text-warning fw-semibold mb-1">
                    Scegli a chi rubare 3 punti:
                  </label>
                  <select
                    v-model="selectedGrinchTarget"
                    class="form-select form-select-sm bg-dark text-light border-secondary"
                  >
                    <option value="">-- Seleziona un partecipante --</option>
                    <option v-for="t in grinchTargets" :key="t.uid" :value="t.uid">
                      {{ t.firstName }} {{ t.lastName }}
                    </option>
                  </select>
                </div>
              </div>

              <!-- AZIONE / PULSANTE ACQUISTO -->
              <div class="pt-2">
                <!-- 1. Pulsante Verde Lampeggiante quando il Bonus è Attivo -->
                <button
                  v-if="isItemActiveForUser(item.id)"
                  type="button"
                  class="btn btn-success w-100 fw-bold rounded-pill btn-pulse-active"
                  disabled
                >
                  <i class="bi bi-check-circle-fill me-1"></i> {{ getActiveLabel(item.id) }}
                </button>

                <!-- 2. Eventuale vincolo non soddisfatto (es. posizione in classifica) -->
                <button
                  v-else-if="getRequirementBlockReason(item)"
                  type="button"
                  class="btn btn-outline-secondary w-100 rounded-pill small"
                  disabled
                >
                  <i class="bi bi-lock-fill me-1"></i> {{ getRequirementBlockReason(item) }}
                </button>

                <!-- 3. Pulsante Giallo "warning" per l'acquisto (con prezzo ed eventuale sconto) -->
                <button
                  v-else
                  type="button"
                  class="btn btn-warning text-dark w-100 fw-bold rounded-pill shadow-sm"
                  :disabled="isPurchaseDisabled(item)"
                  @click="handleBuy(item)"
                >
                  <span v-if="buyingId === item.id" class="spinner-border spinner-border-sm me-1"></span>
                  Acquista (
                  <template v-if="shopDiscountPercent > 0">
                    <span class="text-decoration-line-through opacity-75 me-1">{{ item.baseCost }}</span>
                    <span>{{ getFinalCost(item.baseCost) }} pt</span>
                  </template>
                  <template v-else>
                    {{ item.baseCost }} pt
                  </template>
                  )
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
    <!-- MODALE ESITO ACQUISTO BONUS -->
    <div
      v-if="purchaseModal?.open"
      class="custom-modal-backdrop d-flex align-items-center justify-content-center p-3"
      @click.self="closePurchaseModal"
    >
      <div class="xmas-card border border-warning p-4 p-md-5 text-center shadow-lg" style="max-width: 460px; width: 100%;">
        <div class="display-2 mb-3">{{ purchaseModal.icon }}</div>
        <h4 class="font-christmas fs-2 text-warning mb-2">{{ purchaseModal.title }}</h4>
        <p class="fs-5 text-white mb-4">{{ purchaseModal.message }}</p>
        <button
          type="button"
          class="btn btn-success btn-lg fw-bold rounded-pill px-5 shadow"
          @click="closePurchaseModal"
        >
          OK
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
@keyframes pulseGreenBonus {
  0% {
    box-shadow: 0 0 0 0 rgba(25, 135, 84, 0.75);
    opacity: 1;
  }
  50% {
    box-shadow: 0 0 14px 4px rgba(25, 135, 84, 0.45);
    opacity: 0.85;
  }
  100% {
    box-shadow: 0 0 0 0 rgba(25, 135, 84, 0);
    opacity: 1;
  }
}

.btn-pulse-active {
  animation: pulseGreenBonus 1.6s infinite ease-in-out;
  opacity: 1 !important;
}

.custom-modal-backdrop {
  position: fixed;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.78);
  backdrop-filter: blur(4px);
  z-index: 1055;
}
</style>