<script setup lang="ts">
import { ref, computed } from 'vue'
import { httpsCallable } from 'firebase/functions'
import { functions } from '@/firebase'
import { useAuthStore } from '@/stores/authStore'
import Navbar from '@/components/Navbar.vue'

const authStore = useAuthStore()
const buyingId = ref<string | null>(null)
const feedback = ref<{ type: 'success' | 'danger'; text: string } | null>(null)

// Data di apertura ufficiale: 6 Dicembre 2026
const SHOP_OPEN_DATE = new Date('2026-12-06T00:00:00+01:00')

const isShopOpen = computed(() => {
  if (authStore.profile?.isAdmin) return true
  return new Date() >= SHOP_OPEN_DATE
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

      <!-- Stato Chiuso (prima del 06/12/2026 per utenti normali) -->
      <div v-if="!isShopOpen" class="xmas-card-red p-5 text-center">
        <div class="display-1 mb-3">🔒🎄</div>
        <h2 class="font-christmas fs-1 text-warning mb-2">Bancarelle in allestimento!</h2>
        <p class="text-white-50 fs-5 mb-0">
          Il Mercatino di Natale aprirà ufficialmente le porte il <strong>6 Dicembre 2026</strong>.
          Continua ad accumulare punti nelle prime sfide!
        </p>
      </div>

      <!-- Negozio Aperto -->
      <div v-else>
        <div v-if="authStore.profile?.isAdmin && new Date() < SHOP_OPEN_DATE" class="alert alert-info rounded-4">
          <i class="bi bi-eye-fill me-2"></i>
          <strong>Modalità Anteprima Admin:</strong> Gli altri partecipanti vedranno il mercatino a partire dal <strong>06/12/2026</strong>.
        </div>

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
                  class="btn btn-success w-100 fw-bold rounded-pill"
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