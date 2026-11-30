<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { doc, updateDoc } from 'firebase/firestore'
import { db } from '@/firebase'
import { useAuthStore } from '@/stores/authStore'
import Navbar from '@/components/Navbar.vue'

type HintLevel = 'ambito' | 'suggerimento' | 'specifico'

interface FixedHintSlot {
  id: string
  level: HintLevel
  title: string
  badgeClass: string
  placeholder: string
  cost: number
  text: string
}

const authStore = useAuthStore()
const saving = ref(false)
const savedSuccess = ref(false)
const errorMsg = ref('')

// I 3 slot fissi ordinati per importanza e costo crescente
const slots = ref<FixedHintSlot[]>([
  {
    id: 'hint_ambito',
    level: 'ambito',
    title: '1. Ambito Generale',
    badgeClass: 'bg-info text-dark',
    placeholder: 'Es. Tecnologia, lettura, cucina, sport, giochi da tavolo...',
    cost: 3,
    text: ''
  },
  {
    id: 'hint_suggerimento',
    level: 'suggerimento',
    title: '2. Suggerimento',
    badgeClass: 'bg-light text-dark',
    placeholder: 'Es. Qualcosa di utile per la scrivania o per i miei viaggi...',
    cost: 6,
    text: ''
  },
  {
    id: 'hint_specifico',
    level: 'specifico',
    title: '3. Indizio Specifico',
    badgeClass: 'bg-warning text-dark',
    placeholder: 'Es. Una tazza termica da 500ml oppure il romanzo...',
    cost: 10,
    text: ''
  }
])

onMounted(() => {
  const existing = authStore.profile?.preferences || []
  slots.value.forEach((slot) => {
    const match = existing.find((item) => item.level === slot.level)
    if (match) {
      slot.text = match.text
    }
  })
})

async function savePreferences() {
  if (!authStore.user) return
  errorMsg.value = ''
  savedSuccess.value = false

  // Controlla che tutti e 3 i campi siano stati compilati
  const hasEmpty = slots.value.some((s) => s.text.trim().length === 0)
  if (hasEmpty) {
    errorMsg.value = 'Compila tutti e 3 i campi prima di salvare!'
    return
  }

  saving.value = true
  try {
    const payload = slots.value.map((s) => ({
      id: s.id,
      level: s.level,
      text: s.text.trim(),
      cost: s.cost
    }))

    const userRef = doc(db, 'users', authStore.user.uid)
    await updateDoc(userRef, { preferences: payload })
    savedSuccess.value = true
  } catch (err) {
    errorMsg.value = 'Errore durante il salvataggio delle preferenze.'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="min-vh-100 text-light pb-5">
    <Navbar />

    <div class="container py-4 py-md-5" style="max-width: 720px;">
      <div class="xmas-card p-4 p-md-5">
        <div class="d-flex align-items-center gap-2 mb-2">
          <span class="fs-2">🎁</span>
          <h2 class="font-christmas display-5 text-warning mb-0">I tuoi Indizi Regalo</h2>
        </div>
        <p class="text-white-50 mb-4">
          Compila tutti e 3 i livelli dal più generico al più dettagliato. Chi ti ha pescato potrà sbloccarli
          spendendo i punti guadagnati nelle sfide!
        </p>

        <div v-if="savedSuccess" class="alert alert-success py-2 rounded-4">
          <i class="bi bi-check-circle-fill me-1"></i> Indizi salvati con successo!
        </div>
        <div v-if="errorMsg" class="alert alert-danger py-2 rounded-4">
          <i class="bi bi-exclamation-triangle-fill me-1"></i> {{ errorMsg }}
        </div>

        <form @submit.prevent="savePreferences">
          <div
            v-for="slot in slots"
            :key="slot.id"
            class="p-3 mb-3 rounded-4 border border-secondary bg-black bg-opacity-25"
          >
            <div class="d-flex justify-content-between align-items-center mb-2">
              <span class="badge rounded-pill px-3 py-2 fw-bold" :class="slot.badgeClass">
                {{ slot.title }}
              </span>
              <span class="small text-white-50">
                Costo sblocco: <strong class="text-warning">{{ slot.cost }} pt</strong>
              </span>
            </div>

            <input
              v-model="slot.text"
              type="text"
              class="form-control bg-dark text-light border-secondary"
              :placeholder="slot.placeholder"
              required
            />
          </div>

          <button type="submit" class="btn btn-success w-100 py-2 mt-2 fw-bold rounded-pill" :disabled="saving">
            <span v-if="saving" class="spinner-border spinner-border-sm me-2"></span>
            Salva i miei Indizi
          </button>
        </form>
      </div>
    </div>
  </div>
</template>