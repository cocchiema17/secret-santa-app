<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { doc, onSnapshot, setDoc } from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { db, functions } from '@/firebase'
import { useAuthStore } from '@/stores/authStore'
import Navbar from '@/components/Navbar.vue'

const authStore = useAuthStore()
const buyingId = ref<string | null>(null)
const togglingShop = ref(false)
const feedback = ref<{ type: 'success' | 'danger'; text: string } | null>(null)

const shopPubliclyOpen = ref(false)
let unsubConfig: (() => void) | null = null

onMounted(() => {
  unsubConfig = onSnapshot(doc(db, 'gameConfig', 'status'), (snap) => {
    shopPubliclyOpen.value = snap.data()?.isShopOpen === true
  })
})

onUnmounted(() => {
  if (unsubConfig) unsubConfig()
})

const canAccessShop = computed(() => {
  if (authStore.profile?.isAdmin) return true
  return shopPubliclyOpen.value
})

const hasDoublePoints = computed(() => {
  return (authStore.profile as any)?.activeBonuses?.doublePoints === true
})

const shopItems = [
  {
    id: 'double_points',
    icon: '⚡',
    name: 'Punti Doppi',
    description:
      'Raddoppia automaticamente i punti che guadagnerai nella prossima sfida giornaliera in cui ti piazzerai a punti!',
    cost: 6
  }
]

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

async function handleBuy(itemId: string) {
  buyingId.value = itemId
  feedback.value = null
  try {
    const buyFn = httpsCallable(functions, 'buyShopItem')
    const res = await buyFn({ itemId })
    const data = res.data as { message: string }
    feedback.value = { type: 'success', text: data.message }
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

    <div class="container py-4" style="max-width: 850px;">
      <div class="text-center mb-4">
        <h1 class="font-christmas display-4 text-warning mb-1">
          🎪 Mercatino di Natale 🎁
        </h1>
        <p class="text-white-50 mb-0">
          Investi i punti guadagnati nelle sfide per ottenere potenziamenti strategici!
        </p>
      </div>

      <!-- Controllo Admin per aprire/chiudere il Mercatino -->
      <div
        v-if="authStore.profile?.isAdmin"
        class="alert rounded-4 d-flex flex-wrap justify-content-between align-items-center gap-3 mb-4"
        :class="shopPubliclyOpen ? 'alert-success' : 'alert-warning'"
      >
        <div>
          <i class="bi me-2" :class="shopPubliclyOpen ? 'bi-broadcast' : 'bi-eye-slash-fill'"></i>
          <strong>Stato Mercatino:</strong>
          {{ shopPubliclyOpen ? 'ONLINE (visibile a tutti)' : 'OFFLINE (visibile solo a te in anteprima)' }}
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

      <!-- Stato Chiuso (per utenti normali quando isShopOpen è false) -->
      <div v-if="!canAccessShop" class="xmas-card-red p-5 text-center">
        <div class="display-1 mb-3">🔒🎄</div>
        <h2 class="font-christmas fs-1 text-warning mb-2">Bancarelle in allestimento!</h2>
        <p class="text-white-50 fs-5 mb-0">
          Il Mercatino di Natale è momentaneamente chiuso per l'allestimento delle bancarelle.
          Tornerà presto disponibile!
        </p>
      </div>

      <!-- Negozio Aperto -->
      <div v-else>
        <div v-if="feedback" :class="`alert alert-${feedback.type} alert-dismissible fade show rounded-4`">
          {{ feedback.text }}
          <button type="button" class="btn-close" @click="feedback = null"></button>
        </div>

        <div class="row g-4">
          <div v-for="item in shopItems" :key="item.id" class="col-12 col-md-6">
            <div class="xmas-card p-4 h-100 d-flex flex-column justify-content-between">
              <div>
                <div class="d-flex justify-content-between align-items-center mb-3">
                  <span class="fs-1">{{ item.icon }}</span>
                  <span class="badge bg-warning text-dark fs-6 px-3 py-2 rounded-pill fw-bold">
                    {{ item.cost }} pt
                  </span>
                </div>
                <h4 class="fw-bold text-white mb-2">{{ item.name }}</h4>
                <p class="text-white-50 small mb-4">{{ item.description }}</p>
              </div>

              <div>
                <div
                  v-if="item.id === 'double_points' && hasDoublePoints"
                  class="alert alert-success py-2 px-3 mb-0 text-center fw-semibold rounded-pill"
                >
                  <i class="bi bi-check-circle-fill me-1"></i> Bonus Attivo per la prossima sfida!
                </div>
                <button
                  v-else
                  class="btn btn-danger w-100 fw-bold rounded-pill"
                  :disabled="buyingId === item.id || (authStore.profile?.points ?? 0) < item.cost"
                  @click="handleBuy(item.id)"
                >
                  <span v-if="buyingId === item.id" class="spinner-border spinner-border-sm me-1"></span>
                  Acquista Bonus ({{ item.cost }} pt)
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>