<script setup lang="ts">
import { ref, onMounted, onUnmounted,computed } from 'vue'
import {
  collection,
  getDocs,
  onSnapshot,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  orderBy,
  query,
  serverTimestamp
} from 'firebase/firestore'
import { httpsCallable } from 'firebase/functions'
import { db, functions } from '@/firebase'
import {useAuthStore} from '@/stores/authStore'
import Navbar from '@/components/Navbar.vue'

interface Challenge {
  id: string
  day: number
  title: string
  description: string
  startTime?: string
  endTime?: string
  status: 'pending' | 'active' | 'completed'
  winnerUid?: string
}

interface UserActiveBonuses {
  doublePoints?: boolean
  antiTheft?: boolean
  slipstream?: boolean
  hasSentFreeze?: boolean
  frozenCount?: number
  frozenBy?: string[]
  lastMysteryBoxDate?: string
}

interface Participant {
  uid: string
  firstName: string
  lastName: string
  email: string
  points: number
  isAdmin?: boolean
  preferences?: any[]
  activeBonuses?: UserActiveBonuses
}

const authStore = useAuthStore()

const challenges = ref<Challenge[]>([])
const participants = ref<Participant[]>([])
const loading = ref(true)
const feedback = ref<{ type: 'success' | 'danger'; text: string } | null>(null)

// Form CRUD sfida (Default intervallo: 09:00 - 19:00)
const editingId = ref<string | null>(null)
const formDay = ref(1)
const formTitle = ref('')
const formDescription = ref('')
const formStartTime = ref('')
const formEndTime = ref('')
const savingChallenge = ref(false)

// Form Classifica Sfida
const selectedChallengeId = ref('')
const rankingSlots = ref<string[]>(['', '', '', '', '', '']) // Posizioni dalla 1ª alla 6ª
const validating = ref(false)

// Gestione manuale punti partecipanti
const customDeltas = ref<Record<string, number>>({})
const adjustingUid = ref<string | null>(null)

// Form Email Invito
const appUrl = ref(window.location.origin)
const emailSubject = ref('')
const customLaunchMsg = ref('')
const sendingLaunchEmail = ref(false)

// Stato Formattazione Pre-Lancio
const resettingGame = ref(false)

const activeChallenges = computed(() =>
  challenges.value.filter((c) => c.status === 'active' || c.status === 'pending')
)

const RANK_LABELS = [
  { pos: '1° Posto', pts: '10 pt', badge: 'bg-warning text-dark' },
  { pos: '2° Posto', pts: '8 pt', badge: 'bg-light text-dark' },
  { pos: '3° Posto', pts: '6 pt', badge: 'bg-danger' },
  { pos: '4° Posto', pts: '4 pt', badge: 'bg-secondary' },
  { pos: '5° Posto', pts: '3 pt', badge: 'bg-secondary' },
  { pos: '6° Posto', pts: '2 pt', badge: 'bg-secondary' }
]

let unsubUsers: (() => void) | null = null

onMounted(() => {
  loadData()
  unsubUsers = onSnapshot(collection(db, 'users'), (uSnap) => {
    participants.value = uSnap.docs
      .map((d) => ({
        uid: d.id,
        firstName: d.data().firstName,
        lastName: d.data().lastName,
        email: d.data().email,
        points: d.data().points || 0,
        activeBonuses: d.data().activeBonuses || {}
      }))
      .sort((a, b) => a.firstName.localeCompare(b.firstName))
  })
})

onUnmounted(() => {
  if (unsubUsers) unsubUsers()
})

async function loadData() {
  loading.value = true
  try {
    const q = query(collection(db, 'challenges'), orderBy('day', 'asc'))
    const cSnap = await getDocs(q)
    challenges.value = cSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Challenge))

    const currentActive = challenges.value.find((c) => c.status === 'active')
    if (currentActive) {
      selectedChallengeId.value = currentActive.id
    }
  } finally {
    loading.value = false
  }
}

// --- 1. MODIFICA MANUALE PUNTEGGI PARTECIPANTI ---
async function handleAdjustPoints(targetUid: string, delta: number) {
  if (!delta || delta === 0) return
  adjustingUid.value = targetUid
  feedback.value = null
  try {
    const adjustFn = httpsCallable(functions, 'adjustUserPoints')
    await adjustFn({ targetUid, delta })
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  } finally {
    adjustingUid.value = null
  }
}

// Gestione manuale bonus partecipanti
const managingBonusUid = ref<string | null>(null)

function getTodayRomeStr(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Rome' })
}

function isMysteryBoxUsedToday(p: Participant): boolean {
  return p.activeBonuses?.lastMysteryBoxDate === getTodayRomeStr()
}

async function handleManageBonus(
  targetUid: string,
  action: 'set' | 'clear_all',
  bonusKey?: 'doublePoints' | 'antiTheft' | 'slipstream' | 'hasSentFreeze' | 'frozen' | 'mysteryBox'
) {
  managingBonusUid.value = targetUid
  feedback.value = null
  try {
    const manageFn = httpsCallable(functions, 'adminManageUserBonuses')
    const adminName = authStore.profile?.firstName || 'Admin'
    const res = await manageFn({
      targetUid,
      action,
      bonusKey,
      frozenByName: adminName
    })
    const data = res.data as { message: string }
    feedback.value = { type: 'success', text: data.message }
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message || 'Errore nella gestione bonus.' }
  } finally {
    managingBonusUid.value = null
  }
}

// --- 2. CRUD SFIDE CON INTERVALLO ORARIO ---
function startEdit(c: Challenge) {
  editingId.value = c.id
  formDay.value = c.day
  formTitle.value = c.title
  formDescription.value = c.description
  formStartTime.value = c.startTime || ''
  formEndTime.value = c.endTime || ''
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

function resetForm() {
  editingId.value = null
  formDay.value = challenges.value.length < 24 ? challenges.value.length + 1 : 1
  formTitle.value = ''
  formDescription.value = ''
  formStartTime.value = ''
  formEndTime.value = ''
}

async function saveChallenge() {
  if (!formTitle.value.trim() || !formDescription.value.trim()) return
  savingChallenge.value = true
  feedback.value = null

  const startTime = formStartTime.value.trim() || '09:00'
  const endTime = formEndTime.value.trim() || '19:00'

  try {
    if (editingId.value) {
      await updateDoc(doc(db, 'challenges', editingId.value), {
        day: Number(formDay.value),
        title: formTitle.value.trim(),
        description: formDescription.value.trim(),
        startTime,
        endTime
      })
      feedback.value = { type: 'success', text: 'Sfida aggiornata con successo!' }
    } else {
      await addDoc(collection(db, 'challenges'), {
        day: Number(formDay.value),
        title: formTitle.value.trim(),
        description: formDescription.value.trim(),
        startTime,
        endTime,
        status: 'pending',
        createdAt: serverTimestamp()
      })
      feedback.value = { type: 'success', text: 'Nuova sfida aggiunta al calendario!' }
    }
    resetForm()
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  } finally {
    savingChallenge.value = false
  }
}

async function deleteChallenge(id: string) {
  if (!confirm('Vuoi davvero eliminare questa sfida?')) return
  try {
    await deleteDoc(doc(db, 'challenges', id))
    feedback.value = { type: 'success', text: 'Sfida eliminata.' }
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  }
}

async function handleTriggerNow(challengeId: string) {
  if (!confirm('Vuoi attivare subito questa sfida e inviare l’email di notifica a tutti?')) return
  feedback.value = null
  try {
    const triggerFn = httpsCallable(functions, 'triggerChallengeNow')
    const res = await triggerFn({ challengeId, appUrl: appUrl.value })
    const data = res.data as { message: string }
    feedback.value = { type: 'success', text: data.message }
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  }
}

// --- 3. VALIDAZIONE CLASSIFICA SFIDA ---
async function handleAwardRanking() {
  if (!selectedChallengeId.value) return
  const filledRanking = rankingSlots.value.filter((uid) => uid !== '')

  if (filledRanking.length === 0) {
    feedback.value = { type: 'danger', text: 'Inserisci almeno il 1° classificato!' }
    return
  }

  // Controlla duplicati nella classifica
  if (new Set(filledRanking).size !== filledRanking.length) {
    feedback.value = { type: 'danger', text: 'Non puoi inserire lo stesso partecipante due volte in classifica!' }
    return
  }

  validating.value = true
  feedback.value = null
  try {
    const awardFn = httpsCallable(functions, 'awardChallengeRanking')
    await awardFn({
      challengeId: selectedChallengeId.value,
      ranking: filledRanking
    })

    feedback.value = {
      type: 'success',
      text: 'Classifica registrata e punti assegnati (con eventuale bonus Punti Doppi)!'
    }
    rankingSlots.value = ['', '', '', '', '', '']
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  } finally {
    validating.value = false
  }
}

// --- 4. INVIO EMAIL A TUTTI I PARTECIPANTI ---
async function handleSendLaunchEmail() {
  if (!confirm(`Inviare questa comunicazione email a tutti i ${participants.value.length} partecipanti registrati?`)) return

  sendingLaunchEmail.value = true
  feedback.value = null
  try {
    const launchFn = httpsCallable(functions, 'sendAppLaunchEmail')
    const res = await launchFn({
      appUrl: appUrl.value,
      subject: emailSubject.value.trim(),
      customMessage: customLaunchMsg.value.trim()
    })
    const data = res.data as { message: string }
    feedback.value = { type: 'success', text: data.message }
    emailSubject.value = ''
    customLaunchMsg.value = ''
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  } finally {
    sendingLaunchEmail.value = false
  }
}

// --- 5. FORMATTAZIONE PRE-LANCIO ---
async function handleResetForLaunch() {
  const check = prompt(
    'ATTENZIONE: Questa azione eliminerà gli utenti fittizi, azzererà tutti i punti, cancellerà l’estrazione di prova e riporterà le sfide a "In attesa".\n\nScrivi CONFERMA per procedere:'
  )
  if (check !== 'CONFERMA') return

  resettingGame.value = true
  feedback.value = null
  try {
    const resetFn = httpsCallable(functions, 'resetGameForLaunch')
    const res = await resetFn()
    const data = res.data as { message: string }
    feedback.value = { type: 'success', text: data.message }
    await loadData()
  } catch (err: any) {
    feedback.value = { type: 'danger', text: err.message }
  } finally {
    resettingGame.value = false
  }
}

function getParticipantName(uid?: string) {
  if (!uid) return ''
  const p = participants.value.find((u) => u.uid === uid)
  return p ? `${p.firstName} ${p.lastName}` : uid
}

onMounted(loadData)
</script>

<template>
  <div class="min-vh-100 text-light pb-5">
    <Navbar />

    <div class="container py-4" style="max-width: 960px;">
      <div class="d-flex align-items-center gap-2 mb-4">
        <span class="fs-2">🛡️</span>
        <div>
          <h2 class="font-christmas display-5 text-warning mb-0">Pannello Regia & Validazione</h2>
          <p class="text-white-50 small mb-0">Area riservata all'amministratore</p>
        </div>
      </div>

      <div v-if="feedback" :class="`alert alert-${feedback.type} alert-dismissible fade show rounded-4`">
        {{ feedback.text }}
        <button type="button" class="btn-close" @click="feedback = null"></button>
      </div>

      <!-- 1. INSERISCI CLASSIFICA SFIDA -->
      <div class="xmas-card border-warning p-4 mb-4">
        <h5 class="fw-bold text-warning mb-3">
          <i class="bi bi-trophy-fill me-2"></i>Registra Classifica della Sfida
        </h5>
        <form @submit.prevent="handleAwardRanking">
          <div class="mb-3">
            <label class="form-label small fw-semibold">Seleziona Sfida</label>
            <select v-model="selectedChallengeId" class="form-select bg-dark text-light border-secondary" required>
              <option value="" disabled>-- Scegli la sfida da chiudere --</option>
              <option v-for="c in activeChallenges" :key="c.id" :value="c.id">
                {{ c.day }} Dicembre - {{ c.title }} [{{ c.status }}]
              </option>
            </select>
          </div>

          <div class="row g-2 mb-3">
            <div v-for="(slot, idx) in RANK_LABELS" :key="idx" class="col-12 col-md-6">
              <div class="input-group input-group-sm">
                <span class="input-group-text fw-bold" :class="slot.badge" style="min-width: 115px;">
                  {{ slot.pos }} ({{ slot.pts }})
                </span>
                <select v-model="rankingSlots[idx]" class="form-select bg-dark text-light border-secondary">
                  <option value="">-- Nessuno --</option>
                  <option v-for="p in participants" :key="p.uid" :value="p.uid">
                    {{ p.firstName }} {{ p.lastName }}
                  </option>
                </select>
              </div>
            </div>
          </div>
          <p class="small text-white-50 mb-3">
            * Dal 7° posto in poi vengono assegnati automaticamente 0 pt. Il 1° classificato apparirà nell'Albo d'Oro.
          </p>

          <button type="submit" class="btn btn-success fw-bold px-4" :disabled="validating">
            <span v-if="validating" class="spinner-border spinner-border-sm me-1"></span>
            Conferma Classifica e Assegna Punti
          </button>
        </form>
      </div>

      <!-- 2. GESTIONE PUNTEGGI E BONUS PARTECIPANTI -->
      <div class="xmas-card p-4 mb-4">
        <h5 class="fw-bold text-info mb-1">
          <i class="bi bi-coin me-2"></i>Gestione Manuale Punti e Bonus Partecipanti
        </h5>
        <p class="small text-white-50 mb-3">
          Legenda icone: ⚡ Doppi Punti · 🛡️ Anti-Furto · 🚀 Scia · 🥶 Ha lanciato congelamento · 🧊 Bersaglio congelato
        </p>

        <div class="table-responsive">
          <table class="table table-dark table-hover align-middle mb-0">
            <thead>
              <tr class="text-white-50 small">
                <th>Partecipante & Bonus Attivi</th>
                <th>Saldo</th>
                <th class="text-end">Punti & Gestione Bonus</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in participants" :key="p.uid">
                <td>
                  <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
                    <span class="fw-semibold">{{ p.firstName }} {{ p.lastName }}</span>

                    <!-- Icone Bonus Accese -->
                    <span
                      v-if="p.activeBonuses?.doublePoints"
                      class="badge bg-warning text-dark rounded-pill"
                      title="Doppi Punti attivi"
                    >
                      ⚡ x2
                    </span>
                    <span
                      v-if="p.activeBonuses?.antiTheft"
                      class="badge bg-primary rounded-pill"
                      title="Scudo Anti-Furto attivo"
                    >
                      🛡️ Scudo
                    </span>
                    <span
                      v-if="p.activeBonuses?.slipstream"
                      class="badge bg-success rounded-pill"
                      title="Scia Natalizia attiva"
                    >
                      🚀 Scia
                    </span>
                    <span
                      v-if="p.activeBonuses?.hasSentFreeze"
                      class="badge bg-info text-dark rounded-pill"
                      title="Ha lanciato un Congelamento per la prossima sfida"
                    >
                      🥶 Attaccante
                    </span>
                    <span
                      v-if="(p.activeBonuses?.frozenCount || 0) > 0"
                      class="badge bg-danger rounded-pill"
                      :title="`Congelato da: ${(p.activeBonuses?.frozenBy || []).join(', ')}`"
                    >
                      🧊 -{{ (p.activeBonuses?.frozenCount || 0) * 5 }} pt (da: {{ (p.activeBonuses?.frozenBy || []).join(', ') }})
                    </span>
                  </div>

                  <!-- Pulsanti rapidi Admin per attivare/rimuovere i singoli bonus -->
                  <div class="d-flex flex-wrap align-items-center gap-1">
                    <button
                      type="button"
                      class="btn btn-sm rounded-pill py-0 px-2"
                      :class="p.activeBonuses?.doublePoints ? 'btn-warning text-dark fw-bold' : 'btn-outline-secondary'"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'set', 'doublePoints')"
                    >
                      ⚡ Doppi
                    </button>

                    <button
                      type="button"
                      class="btn btn-sm rounded-pill py-0 px-2"
                      :class="p.activeBonuses?.antiTheft ? 'btn-primary fw-bold' : 'btn-outline-secondary'"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'set', 'antiTheft')"
                    >
                      🛡️ Scudo
                    </button>

                    <button
                      type="button"
                      class="btn btn-sm rounded-pill py-0 px-2"
                      :class="p.activeBonuses?.slipstream ? 'btn-success fw-bold' : 'btn-outline-secondary'"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'set', 'slipstream')"
                    >
                      🚀 Scia
                    </button>

                    <button
                      type="button"
                      class="btn btn-sm rounded-pill py-0 px-2"
                      :class="(p.activeBonuses?.frozenCount || 0) > 0 ? 'btn-danger fw-bold' : 'btn-outline-secondary'"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'set', 'frozen')"
                    >
                      🧊 Congelato
                    </button>

                    <button
                      type="button"
                      class="btn btn-sm rounded-pill py-0 px-2"
                      :class="isMysteryBoxUsedToday(p) ? 'btn-info text-dark fw-bold' : 'btn-outline-secondary'"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'set', 'mysteryBox')"
                    >
                      🎲 Pacco Misterioso
                    </button>

                    <button
                      v-if="
                        p.activeBonuses?.doublePoints ||
                        p.activeBonuses?.antiTheft ||
                        p.activeBonuses?.slipstream ||
                        p.activeBonuses?.hasSentFreeze ||
                        (p.activeBonuses?.frozenCount || 0) > 0 ||
                        isMysteryBoxUsedToday(p)
                      "
                      type="button"
                      class="btn btn-sm btn-outline-danger rounded-pill py-0 px-2"
                      :disabled="managingBonusUid === p.uid"
                      @click="handleManageBonus(p.uid, 'clear_all')"
                    >
                      Azzera bonus
                    </button>
                  </div>
                </td>

                <td>
                  <span class="badge bg-warning text-dark fs-6">{{ p.points }} pt</span>
                </td>

                <td class="text-end">
                  <div class="d-inline-flex align-items-center gap-1">
                    <button
                      class="btn btn-outline-danger btn-sm"
                      :disabled="adjustingUid === p.uid || p.points <= 0"
                      @click="handleAdjustPoints(p.uid, -1)"
                    >
                      -1
                    </button>
                    <button
                      class="btn btn-outline-success btn-sm"
                      :disabled="adjustingUid === p.uid"
                      @click="handleAdjustPoints(p.uid, 1)"
                    >
                      +1
                    </button>
                    <input
                      v-model.number="customDeltas[p.uid]"
                      type="number"
                      class="form-control form-control-sm bg-dark text-light border-secondary text-center"
                      style="width: 65px;"
                      placeholder="±pt"
                    />
                    <button
                      class="btn btn-info btn-sm text-dark fw-bold"
                      :disabled="adjustingUid === p.uid || !customDeltas[p.uid]"
                      @click="handleAdjustPoints(p.uid, customDeltas[p.uid] || 0); customDeltas[p.uid] = 0"
                    >
                      Applica
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 3. INSERIMENTO / MODIFICA SFIDA CON INTERVALLO ORARIO -->
      <div class="xmas-card p-4 mb-4">
        <div class="d-flex justify-content-between align-items-center mb-3">
          <h5 class="fw-bold text-success mb-0">
            <i class="bi bi-calendar-plus me-2"></i>
            {{ editingId ? 'Modifica Sfida' : 'Aggiungi Nuova Sfida (1 - 24 Dicembre)' }}
          </h5>
          <button v-if="editingId" class="btn btn-sm btn-outline-light" @click="resetForm">
            Annulla modifica
          </button>
        </div>

        <form @submit.prevent="saveChallenge" class="row g-3">
          <div class="col-4 col-md-2">
            <label class="form-label small fw-semibold">Giorno (Dic)</label>
            <input
              v-model.number="formDay"
              type="number"
              min="1"
              max="24"
              class="form-control bg-dark text-light border-secondary"
              required
            />
          </div>

          <div class="col-8 col-md-6">
            <label class="form-label small fw-semibold">Titolo Sfida</label>
            <input
              v-model="formTitle"
              type="text"
              class="form-control bg-dark text-light border-secondary"
              placeholder="Es. Il maglione più brutto"
              required
            />
          </div>

          <div class="col-6 col-md-2">
            <label class="form-label small fw-semibold">Dalle ore</label>
            <input
              v-model="formStartTime"
              type="text"
              pattern="^([01]\d|2[0-3]):([0-5]\d)$"
              class="form-control bg-dark text-light border-secondary"
              placeholder="09:00"
            />
          </div>

          <div class="col-6 col-md-2">
            <label class="form-label small fw-semibold">Alle ore</label>
            <input
              v-model="formEndTime"
              type="text"
              pattern="^([01]\d|2[0-3]):([0-5]\d)$"
              class="form-control bg-dark text-light border-secondary"
              placeholder="19:00"
            />
          </div>

          <div class="col-12">
            <label class="form-label small fw-semibold">Descrizione / Regole della sfida</label>
            <textarea
              v-model="formDescription"
              rows="2"
              class="form-control bg-dark text-light border-secondary"
              placeholder="Spiega cosa devono fare i partecipanti..."
              required
            ></textarea>
          </div>

          <div class="col-12">
            <button type="submit" class="btn btn-success fw-bold px-4" :disabled="savingChallenge">
              <span v-if="savingChallenge" class="spinner-border spinner-border-sm me-1"></span>
              {{ editingId ? 'Salva Modifiche' : 'Aggiungi al Calendario' }}
            </button>
          </div>
        </form>
      </div>

      <!-- 4. LISTA CALENDARIO SFIDE -->
      <div class="xmas-card overflow-hidden mb-4">
        <div class="p-3 px-4 border-bottom border-secondary fw-bold">
          <i class="bi bi-list-ol me-2"></i>Calendario Sfide Caricate ({{ challenges.length }} / 24)
        </div>
        <div v-if="loading" class="p-4 text-center">
          <div class="spinner-border text-light"></div>
        </div>
        <div v-else-if="challenges.length === 0" class="p-4 text-center text-white-50">
          Nessuna sfida inserita.
        </div>
        <div v-else class="list-group list-group-flush">
          <div
            v-for="c in challenges"
            :key="c.id"
            class="list-group-item bg-transparent text-light border-secondary p-3 px-4 d-flex flex-wrap justify-content-between align-items-center gap-3"
          >
            <div style="max-width: 550px;">
              <div class="d-flex flex-wrap align-items-center gap-2 mb-1">
                <span class="badge bg-danger">{{ c.day }} Dicembre</span>
                <span class="badge bg-dark border border-secondary text-white-50">
                  ⏰ {{ c.startTime || '10:00' }} – {{ c.endTime || '19:30' }}
                </span>
                <span
                  class="badge"
                  :class="{
                    'bg-secondary': c.status === 'pending',
                    'bg-success': c.status === 'active',
                    'bg-info text-dark': c.status === 'completed'
                  }"
                >
                  {{ c.status === 'pending' ? 'In attesa' : c.status === 'active' ? 'Attiva ora' : 'Completata' }}
                </span>
              </div>
              <h6 class="fw-bold mb-1">{{ c.title }}</h6>
              <p class="small text-white-50 mb-0">{{ c.description }}</p>
              <p v-if="c.winnerUid" class="small text-warning fw-semibold mt-1 mb-0">
                🏆 1° Classificato: {{ getParticipantName(c.winnerUid) }}
              </p>
            </div>

            <div class="d-flex gap-2">
              <button
                v-if="c.status === 'pending'"
                class="btn btn-outline-success btn-sm"
                @click="handleTriggerNow(c.id)"
              >
                <i class="bi bi-send-fill me-1"></i> Attiva Ora
              </button>
              <button class="btn btn-outline-light btn-sm" @click="startEdit(c)">
                <i class="bi bi-pencil"></i>
              </button>
              <button class="btn btn-outline-danger btn-sm" @click="deleteChallenge(c.id)">
                <i class="bi bi-trash"></i>
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 5. INVIO COMUNICAZIONE EMAIL A TUTTI I PARTECIPANTI REGISTRATI -->
      <div class="xmas-card p-4 mb-4">
        <h5 class="fw-bold text-info mb-1">
          <i class="bi bi-envelope-paper-fill me-2"></i>Invia Comunicazione a Tutti i Partecipanti
        </h5>
        <p class="small text-white-50 mb-3">
          L'email verrà inviata automaticamente a tutti i <strong>{{ participants.length }}</strong> utenti registrati nel database.
        </p>

        <div class="mb-3">
          <label class="form-label small fw-semibold">Oggetto dell'email (opzionale)</label>
          <input
            v-model="emailSubject"
            type="text"
            class="form-control bg-dark text-light border-secondary"
            placeholder="Es. 🎪 Apertura Mercatino di Natale / Avviso importante..."
          />
        </div>

        <div class="mb-3">
          <label class="form-label small fw-semibold">Messaggio</label>
          <textarea
            v-model="customLaunchMsg"
            rows="3"
            class="form-control bg-dark text-light border-secondary"
            placeholder="Scrivi qui l'annuncio per tutti i partecipanti (es. apertura Mercatino il 6 dicembre, aggiornamento regole, ecc.)..."
          ></textarea>
        </div>

        <div class="mb-3">
          <label class="form-label small fw-semibold">Link della Web App</label>
          <input v-model="appUrl" type="url" class="form-control bg-dark text-light border-secondary" />
        </div>

        <button
          class="btn btn-info text-dark fw-bold"
          :disabled="sendingLaunchEmail"
          @click="handleSendLaunchEmail"
        >
          <span v-if="sendingLaunchEmail" class="spinner-border spinner-border-sm me-1"></span>
          Invia Email a Tutti ({{ participants.length }})
        </button>
      </div>

      <!-- 6. ZONA PERICOLO: FORMATTAZIONE PRE-LANCIO -->
      <div class="xmas-card border-danger p-4">
        <h5 class="fw-bold text-danger mb-2">
          <i class="bi bi-exclamation-octagon-fill me-2"></i>Formattazione Dati di Test (Pre-Lancio Ufficiale)
        </h5>
        <p class="small text-white-50 mb-3">
          Pulisce tutti i dati creati durante le prove (elimina gli utenti fittizi <code>mock_user_*</code>, azzera i punti e i bonus, rimuove l'estrazione di test e riporta le sfide caricate allo stato "In attesa").
        </p>
        <button class="btn btn-outline-danger fw-bold" :disabled="resettingGame" @click="handleResetForLaunch">
          <span v-if="resettingGame" class="spinner-border spinner-border-sm me-1"></span>
          Formatta Tutto per il Lancio Ufficiale
        </button>
      </div>
    </div>
  </div>
</template>