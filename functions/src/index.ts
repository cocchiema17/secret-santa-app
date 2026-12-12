import { onCall, HttpsError } from 'firebase-functions/v2/https'
import { setGlobalOptions } from 'firebase-functions/v2'
import * as admin from 'firebase-admin'
import { onSchedule } from 'firebase-functions/v2/scheduler'
import { defineSecret } from 'firebase-functions/params'
import * as nodemailer from 'nodemailer'

const smtpUser = defineSecret('SMTP_USER')
const smtpPass = defineSecret('SMTP_PASS')

admin.initializeApp()
const db = admin.firestore()

// Imposta la region europea per tutte le funzioni
setGlobalOptions({ region: 'europe-west1' })

export interface HintItem {
  id: string
  level: 'ambito' | 'suggerimento' | 'specifico'
  text: string
  cost: number
}

// Helper per verificare se chi chiama è Admin
async function assertIsAdmin(uid: string | undefined) {
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Devi effettuare il login.')
  }
  const userSnap = await db.collection('users').doc(uid).get()
  if (!userSnap.exists || userSnap.data()?.isAdmin !== true) {
    throw new HttpsError('permission-denied', 'Solo l’amministratore può eseguire questa azione.')
  }
}

// Helper per calcolare il prezzo scontato
function getDiscountedPrice(baseCost: number, discountPercent: number): number {
  const safeDiscount = Math.min(90, Math.max(0, Number(discountPercent) || 0))
  if (safeDiscount === 0) return baseCost
  return Math.max(1, Math.round(baseCost * (1 - safeDiscount / 100)))
}

// Helper per ottenere la data odierna in formato YYYY-MM-DD (ora italiana)
function getRomeDateString(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Rome' })
}

/**
 * 1. ESTRAZIONE CICLO UNICO (A -> B -> C -> D -> E -> A) + INVIO EMAIL DI NOTIFICA A TUTTI I PARTECIPANTI
 */
export const generateSecretSanta = onCall(
  { secrets: [smtpUser, smtpPass] },
  async (request) => {
    await assertIsAdmin(request.auth?.uid)

  const appUrl = (request.data?.appUrl as string) || 'https://secret-santa-2026-d1e50.web.app'

  const usersSnap = await db.collection('users').get()
  const users = usersSnap.docs.map((doc) => ({
    uid: doc.id,
    firstName: doc.data().firstName,
    lastName: doc.data().lastName
  }))

  if (users.length < 3) {
    throw new HttpsError(
      'failed-precondition',
      'Servono almeno 3 partecipanti registrati per fare l’estrazione.'
    )
  }

  // Mescolamento casuale (Fisher-Yates shuffle)
  const shuffled = [...users]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }

  // Scrittura atomica in batch: crea il ciclo unico A -> B -> ... -> Z -> A
  const batch = db.batch()

  for (let i = 0; i < shuffled.length; i++) {
    const giver = shuffled[i]
    const receiver = shuffled[(i + 1) % shuffled.length]

    const secretRef = db.collection('secrets').doc(giver.uid)
    batch.set(secretRef, {
      targetUid: receiver.uid,
      unlockedHints: [],
      assignedAt: admin.firestore.FieldValue.serverTimestamp()
    })
  }

  // Aggiorna lo stato globale del gioco
  const statusRef = db.collection('gameConfig').doc('status')
  batch.set(statusRef, {
    isExtracted: true,
    totalParticipants: shuffled.length,
    extractedAt: admin.firestore.FieldValue.serverTimestamp()
  })

  await batch.commit()

  // Invia l'email di avviso a tutti i partecipanti reali
    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 2px solid #c1121f; border-radius: 12px; background-color: #ffffff;">
        <h2 style="color: #c1121f; text-align: center;">🎅 L'Estrazione del Babbo Natale Segreto è avvenuta! 🎁</h2>
        <p>Ciao!</p>
        <p>Gli Elfi hanno appena completato il sorteggio ufficiale: il tuo destinatario segreto è pronto e ti aspetta nella tua area riservata!</p>
        <p>Entra subito nella Web App, assicurati che nessuno stia sbirciando il tuo schermo e apri la busta sigillata per scoprire a chi dovrai fare il regalo.</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${appUrl}" style="background-color: #1b4332; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
            Scopri il tuo Destinatario Segreto
          </a>
        </div>
        <p style="font-size: 13px; color: #555;">
          Ricorda: mantieni il segreto fino allo scambio dei regali e partecipa alle sfide giornaliere per sbloccare tutti i suoi indizi!
        </p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
        <p style="font-size: 12px; color: #888; text-align: center;">Buona caccia al regalo, gli Elfi di Babbo Natale ❄️</p>
      </div>
    `

    const sentCount = await sendEmailToAllUsers(
      '🎁 Estrazione avvenuta! Scopri chi è il tuo Babbo Natale Segreto',
      html
    )

    return {
      success: true,
      message: `Estrazione completata per ${shuffled.length} partecipanti ed email inviata a ${sentCount} indirizzi!`
    }
  }
)

/**
 * 2. RECUPERA IL PROPRIO OBIETTIVO E GLI INDIZI (mascherando quelli non sbloccati)
 */
export const getMySecretTarget = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Devi effettuare il login.')
  }

  const secretSnap = await db.collection('secrets').doc(uid).get()
  if (!secretSnap.exists) {
    return { extracted: false }
  }

  const secretData = secretSnap.data()!
  const targetUid: string = secretData.targetUid
  const unlockedHints: string[] = secretData.unlockedHints || []

  const targetSnap = await db.collection('users').doc(targetUid).get()
  if (!targetSnap.exists) {
    throw new HttpsError('not-found', 'Utente destinatario non trovato.')
  }

  const targetData = targetSnap.data()!
  const rawPreferences: HintItem[] = targetData.preferences || []

  // Restituiamo il testo SOLO per gli indizi già sbloccati; per gli altri mandiamo solo livello e costo!
  const sanitizedHints = rawPreferences.map((hint) => {
    const isUnlocked = unlockedHints.includes(hint.id)
    return {
      id: hint.id,
      level: hint.level,
      cost: hint.cost,
      unlocked: isUnlocked,
      text: isUnlocked ? hint.text : null
    }
  })

  return {
    extracted: true,
    target: {
      uid: targetUid,
      firstName: targetData.firstName,
      lastName: targetData.lastName,
      hints: sanitizedHints
    }
  }
})

/**
 * 3. SBLOCCA UN INDIZIO SPENDENDO I PUNTI (Transazione sicura + ordine sequenziale)
 */
export const unlockHint = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Devi effettuare il login.')
  }

  const hintId = request.data?.hintId as string
  if (!hintId) {
    throw new HttpsError('invalid-argument', 'ID indizio mancante.')
  }

  const LEVEL_ORDER: Record<string, number> = {
    ambito: 1,
    suggerimento: 2,
    specifico: 3
  }

  const userRef = db.collection('users').doc(uid)
  const secretRef = db.collection('secrets').doc(uid)

  const unlockedText = await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef)
    const secretSnap = await tx.get(secretRef)

    if (!userSnap.exists || !secretSnap.exists) {
      throw new HttpsError('failed-precondition', 'Estrazione non ancora effettuata o utente non valido.')
    }

    const userData = userSnap.data()!
    const secretData = secretSnap.data()!
    const currentPoints: number = userData.points || 0
    const unlockedHints: string[] = secretData.unlockedHints || []

    if (unlockedHints.includes(hintId)) {
      throw new HttpsError('already-exists', 'Hai già sbloccato questo indizio!')
    }

    // Leggi il destinatario per trovare il costo reale dell'indizio
    const targetRef = db.collection('users').doc(secretData.targetUid)
    const targetSnap = await tx.get(targetRef)
    const targetPrefs: HintItem[] = targetSnap.data()?.preferences || []

    const targetHint = targetPrefs.find((h) => h.id === hintId)
    if (!targetHint) {
      throw new HttpsError('not-found', 'Indizio non trovato.')
    }

    // Controllo ordine sequenziale: verifica che tutti gli indizi di livello inferiore siano già sbloccati
    const currentOrder = LEVEL_ORDER[targetHint.level] ?? 1
    const hasLockedPrevious = targetPrefs.some((h) => {
      const hOrder = LEVEL_ORDER[h.level] ?? 1
      return hOrder < currentOrder && !unlockedHints.includes(h.id)
    })

    if (hasLockedPrevious) {
      throw new HttpsError(
        'failed-precondition',
        'Devi prima sbloccare gli indizi di livello precedente!'
      )
    }

    if (currentPoints < targetHint.cost) {
      throw new HttpsError(
        'failed-precondition',
        `Punti insufficienti! Servono ${targetHint.cost} punti, ne hai ${currentPoints}.`
      )
    }

    // Scala i punti e salva l'indizio sbloccato
    tx.update(userRef, { points: currentPoints - targetHint.cost })
    tx.update(secretRef, { unlockedHints: [...unlockedHints, hintId] })

    return targetHint.text
  })

  return { success: true, text: unlockedText }
})

/**
 * 5. HELPER DI TEST: CREA UTENTI FITTIZI CON INDIZI PRECOMPILATI
 */
export const seedMockUsers = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const mockFriends = [
    {
      uid: 'mock_user_1',
      firstName: 'Luca',
      lastName: 'Bianchi',
      email: 'luca.test@esempio.it',
      points: 0,
      preferences: [
        { id: 'h1', level: 'ambito', text: 'Tecnologia e gadget da scrivania', cost: 3 },
        { id: 'h2', level: 'suggerimento', text: 'Un qualcosa che illumini la mia tana', cost: 6 },
        { id: 'h3', level: 'specifico', text: 'Una tazza termica da viaggio o set di tè particolari', cost: 10 }
      ]
    },
    {
      uid: 'mock_user_2',
      firstName: 'Giulia',
      lastName: 'Verdi',
      email: 'giulia.test@esempio.it',
      points: 0,
      preferences: [
        { id: 'h1', level: 'ambito', text: 'Trucchi', cost: 3 },
        { id: 'h2', level: 'suggerimento', text: 'Un trucco per il viso che mi fa sembrare più giovane', cost: 6 },
        { id: 'h3', level: 'specifico', text: 'Un kit di trucco professionale con palette e pennelli', cost: 10 }
      ]
    },
    {
      uid: 'mock_user_3',
      firstName: 'Marco',
      lastName: 'Neri',
      email: 'marco.test@esempio.it',
      points: 0,
      preferences: [
        { id: 'h1', level: 'ambito', text: 'Libri e cancelleria', cost: 3 },
        { id: 'h2', level: 'suggerimento', text: 'Un libro di ricette o un’agenda di planning', cost: 6 },
        { id: 'h3', level: 'specifico', text: 'Un set di penne stilografiche di qualità', cost: 10 }
      ]
    },
    {
      uid: 'mock_user_4',
      firstName: 'Sara',
      lastName: 'Russo',
      email: 'sara.test@esempio.it',
      points: 0,
      preferences: [
        { id: 'h1', level: 'ambito', text: 'Tecnologia e gadget da scrivania', cost: 3 },
        { id: 'h2', level: 'suggerimento', text: 'Un computer portatile o una tastiera meccanica', cost: 6 },
        { id: 'h3', level: 'specifico', text: 'Un mouse wireless con sensibilità personalizzabile', cost: 10 }
      ]
    },
    {
      uid: 'mock_user_5',
      firstName: 'Alessandro',
      lastName: 'Ferrari',
      email: 'alessandro.test@esempio.it',
      points: 0,
      preferences: [
        { id: 'h1', level: 'ambito', text: 'Viaggi e avventura', cost: 3 },
        { id: 'h2', level: 'suggerimento', text: 'Un viaggio in un posto che mi ispira', cost: 6 },
        { id: 'h3', level: 'specifico', text: 'Un backpack da viaggio di alta qualità', cost: 10 }
      ]
    }
  ]

  const batch = db.batch()
  for (const friend of mockFriends) {
    const ref = db.collection('users').doc(friend.uid)
    batch.set(ref, {
      firstName: friend.firstName,
      lastName: friend.lastName,
      email: friend.email,
      points: friend.points,
      isAdmin: false,
      preferences: friend.preferences,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    })
  }

  await batch.commit()
  return { success: true, message: 'Creati 4 amici fittizi (totale 5 con te)!' }
})


// Helper per creare il transporter Nodemailer (configurato per Gmail; modificabile per altri SMTP)
function createMailTransporter() {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: smtpUser.value(),
      pass: smtpPass.value()
    }
  })
}

// Helper per inviare email a tutti i partecipanti reali (esclude i mock_user_ di test)
async function sendEmailToAllUsers(subject: string, htmlBody: string) {
  const usersSnap = await db.collection('users').get()
  const emails: string[] = []

  usersSnap.forEach((doc) => {
    if (!doc.id.startsWith('mock_user_') && doc.data().email) {
      emails.push(doc.data().email)
    }
  })

  if (emails.length === 0) return 0

  const transporter = createMailTransporter()
  await transporter.sendMail({
    from: `"Babbo Natale Segreto 🎅" <${smtpUser.value()}>`,
    bcc: emails, // BCC così gli indirizzi restano ordinati e privati
    subject,
    html: htmlBody
  })

  return emails.length
}

/**
 * 6. INVIO COMUNICAZIONE / ANNUNCIO A TUTTI I PARTECIPANTI REGISTRATI (Solo Admin)
 */
export const sendAppLaunchEmail = onCall(
  { secrets: [smtpUser, smtpPass] },
  async (request) => {
    await assertIsAdmin(request.auth?.uid)

    const { appUrl, subject, customMessage } = request.data as {
      appUrl: string
      subject?: string
      customMessage?: string
    }

    if (!appUrl) {
      throw new HttpsError('invalid-argument', 'URL dell’applicazione mancante.')
    }

    const emailSubject =
      subject?.trim() || '🎅 Comunicazione Ufficiale: Babbo Natale Segreto 2026!'

    const bodyText =
      customMessage?.trim() ||
      'Ci sono novità nel Villaggio di Babbo Natale! Entra nella Web App per controllare la classifica, gli indizi e le prossime sfide.'

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 2px solid #c1121f; border-radius: 12px; background-color: #ffffff;">
        <h2 style="color: #c1121f; text-align: center;">🎅 Comunicazione dal Villaggio di Natale 🎄</h2>
        <p style="white-space: pre-line;">${bodyText}</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${appUrl}" style="background-color: #1b4332; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
            Vai alla Web App
          </a>
        </div>
        <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
        <p style="font-size: 12px; color: #888; text-align: center;">A presto, gli Elfi di Babbo Natale ❄️</p>
      </div>
    `

    const sentCount = await sendEmailToAllUsers(emailSubject, html)

    return {
      success: true,
      message: `Comunicazione inviata con successo a ${sentCount} partecipanti registrati!`
    }
  }
)

/**
 * 7. ATTIVA UNA SFIDA E INVIA L'EMAIL DI NOTIFICA (Usata sia dallo scheduler che dal tasto test Admin)
 */
async function activateChallengeAndNotify(challengeDoc: admin.firestore.DocumentSnapshot, appUrl: string) {
  const data = challengeDoc.data()!

  await challengeDoc.ref.update({
    status: 'active',
    activatedAt: admin.firestore.FieldValue.serverTimestamp()
  })

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px; border: 2px solid #1b4332; border-radius: 12px;">
      <h2 style="color: #1b4332; text-align: center;">🔔 Nuova Sfida Giornaliera (Giorno ${data.day} Dicembre)!</h2>
      <div style="background-color: #f8f9fa; padding: 15px; border-radius: 8px; margin: 20px 0;">
        <h3 style="margin-top: 0; color: #c1121f;">Quale sfida vi aspetta oggi?</h3>
        <p style="font-weight: bold; color: #d97706; margin-bottom: 0;">🏆 Punti in palio per i primi 6 classificati</p>
      </div>
      <div style="text-align: center; margin: 25px 0;">
        <a href="${appUrl}" style="background-color: #c1121f; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 8px; font-weight: bold;">
          Vai sull'App per scoprire la sfida!
        </a>
      </div>
    </div>
  `

  return await sendEmailToAllUsers(
    `🎄 Sfida del ${data.day} Dicembre`,
    html
  )
}

/**
 * 8. AZIONE MANUALE ADMIN: ATTIVA SUBITO UNA SFIDA E MANDA EMAIL
 */
export const triggerChallengeNow = onCall(
  { secrets: [smtpUser, smtpPass] },
  async (request) => {
    await assertIsAdmin(request.auth?.uid)

    const { challengeId, appUrl } = request.data as { challengeId: string; appUrl: string }
    const docSnap = await db.collection('challenges').doc(challengeId).get()

    if (!docSnap.exists) {
      throw new HttpsError('not-found', 'Sfida non trovata.')
    }

    const sentCount = await activateChallengeAndNotify(docSnap, appUrl || 'https://secret-santa-2026-d1e50.web.app')
    return { success: true, message: `Sfida attivata ed email inviata a ${sentCount} partecipanti!` }
  }
)

/**
 * 9. SCHEDULER AUTOMATICO: OGNI GIORNO ALLE 07:00 IMPOSTA UN ORARIO RANDOMICO (09:00 - 19:00 ora italiana)
 */
export const planDailyRandomChallenge = onSchedule(
  { schedule: '0 7 * * *', timeZone: 'Europe/Rome' },
  async () => {
    // Ricava anno, mese e giorno correnti nel fuso orario di Roma
    const romeDateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Rome' }) // formato "YYYY-MM-DD"
    const [yearStr, monthStr, dayStr] = romeDateStr.split('-')
    const year = Number(yearStr)
    const month = Number(monthStr) // 12 = Dicembre
    const todayDay = Number(dayStr)

    // Verifica se siamo tra l'1 e il 24 Dicembre
    if (month !== 12 || todayDay < 1 || todayDay > 24) return

    const snap = await db
      .collection('challenges')
      .where('day', '==', todayDay)
      .where('status', '==', 'pending')
      .limit(1)
      .get()

    if (snap.empty) return

    const data = snap.docs[0].data()
    // Default stabilito: 09:00 - 19:00
    const startStr: string = data.startTime || '09:00'
    const endStr: string = data.endTime || '19:00'

    const [startH, startM] = startStr.split(':').map(Number)
    const [endH, endM] = endStr.split(':').map(Number)

    const startTotalMin = startH * 60 + startM
    const endTotalMin = Math.max(startTotalMin + 1, endH * 60 + endM)
    const randomTotalMin =
      Math.floor(Math.random() * (endTotalMin - startTotalMin + 1)) + startTotalMin

    const releaseHour = Math.floor(randomTotalMin / 60)
    const releaseMinute = randomTotalMin % 60

    // Costruisce la data ISO esplicita con fuso orario invernale italiano (+01:00)
    const pad = (n: number) => String(n).padStart(2, '0')
    const isoRome = `${year}-12-${pad(todayDay)}T${pad(releaseHour)}:${pad(releaseMinute)}:00+01:00`
    const releaseDate = new Date(isoRome)

    await snap.docs[0].ref.update({
      scheduledReleaseAt: admin.firestore.Timestamp.fromDate(releaseDate)
    })
  }
)

/**
 * 10. SCHEDULER AUTOMATICO: OGNI 15 MINUTI CONTROLLA SE È ORA DI RILASCIARE LA SFIDA A PARTIRE DALLE 08:00 FINO ALLE 23:00 (ora italiana)
 */
export const checkAndReleaseChallenge = onSchedule(
  {
    schedule: '*/15 8-23 * * *',
    timeZone: 'Europe/Rome',
    secrets: [smtpUser, smtpPass]
  },
  async () => {
    const now = admin.firestore.Timestamp.now()

    const snap = await db
      .collection('challenges')
      .where('status', '==', 'pending')
      .where('scheduledReleaseAt', '<=', now)
      .get()

    if (snap.empty) return

    const appUrl = 'https://secret-santa-2026-d1e50.web.app'
    for (const docSnap of snap.docs) {
      await activateChallengeAndNotify(docSnap, appUrl)
    }
  }
)

/**
 * A. MODIFICA MANUALE PUNTEGGIO DI QUALSIASI PARTECIPANTE (Solo Admin)
 */
export const adjustUserPoints = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const { targetUid, delta } = request.data as { targetUid: string; delta: number }
  if (!targetUid || typeof delta !== 'number' || delta === 0) {
    throw new HttpsError('invalid-argument', 'Parametri non validi.')
  }

  const userRef = db.collection('users').doc(targetUid)
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef)
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Utente non trovato.')
    }
    const current = snap.data()?.points || 0
    const updated = Math.max(0, current + delta)
    tx.update(userRef, { points: updated })
  })

  return { success: true }
})

/**
 * 5. ASSEGNA CLASSIFICA SFIDA (1°:10, 2°:8, 3°:6, 4°:4, 5°:3, 6°:2) + APPLICAZIONE/CONSUMO BONUS
 */
export const awardChallengeRanking = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const { challengeId, ranking } = request.data as {
    challengeId: string
    ranking: string[]
  }

  if (!challengeId || !Array.isArray(ranking) || ranking.length === 0) {
    throw new HttpsError('invalid-argument', 'Dati classifica mancanti o non validi.')
  }

  const validRanking = ranking.filter((uid) => typeof uid === 'string' && uid.trim() !== '')
  if (validRanking.length === 0) {
    throw new HttpsError('invalid-argument', 'Seleziona almeno il 1° classificato.')
  }

  if (new Set(validRanking).size !== validRanking.length) {
    throw new HttpsError('invalid-argument', 'Non puoi inserire lo stesso partecipante più volte.')
  }

  const RANK_POINTS = [10, 8, 6, 4, 3, 2]
  const challengeRef = db.collection('challenges').doc(challengeId)

  // Leggiamo TUTTI gli utenti per poter resettare a fine sfida i bonus a tempo (doublePoints, slipstream, frozen, hasSentFreeze)
  // anche per chi è arrivato fuori dalla Top 6!
  const allUsersSnap = await db.collection('users').get()

  await db.runTransaction(async (tx) => {
    const chSnap = await tx.get(challengeRef)
    if (!chSnap.exists) {
      throw new HttpsError('not-found', 'Sfida non trovata.')
    }
    if (chSnap.data()?.status === 'completed') {
      throw new HttpsError('failed-precondition', 'Questa sfida è già stata completata.')
    }

    for (const userDoc of allUsersSnap.docs) {
      const uid = userDoc.id
      const uData = userDoc.data()
      const currentPoints: number = uData.points || 0
      const bonuses = uData.activeBonuses || {}

      const rankIdx = validRanking.indexOf(uid) // 0 = 1°, 1 = 2°, ..., -1 = fuori top 6
      let earnedPoints = rankIdx >= 0 && rankIdx < RANK_POINTS.length ? RANK_POINTS[rankIdx] : 0

      // 1. Doppi Punti (raddoppia i punti base della sfida)
      if (bonuses.doublePoints && earnedPoints > 0) {
        earnedPoints = earnedPoints * 2
      }

      // 2. Scia Natalizia (+4 pt extra se si piazza nei primi 5: rankIdx 0..4)
      if (bonuses.slipstream && rankIdx >= 0 && rankIdx < 5) {
        earnedPoints += 4
      }

      // 3. Congelamento (-5 pt per ogni carica subita, applicato dopo il raddoppio, minimo 0 pt nella sfida)
      const frozenCount: number = bonuses.frozenCount || 0
      if (frozenCount > 0 && earnedPoints > 0) {
        earnedPoints = Math.max(0, earnedPoints - frozenCount * 5)
      }

      // Aggiorna punti e consuma/resetta tutti i bonus legati alla singola sfida
      // (antiTheft e lastMysteryBoxDate restano intatti!)
      const updates: Record<string, any> = {
        'activeBonuses.doublePoints': false,
        'activeBonuses.slipstream': false,
        'activeBonuses.hasSentFreeze': false,
        'activeBonuses.frozenCount': 0,
        'activeBonuses.frozenBy': [],
        'activeBonuses.freezeTargetUid': ''
      }

      if (earnedPoints > 0) {
        updates.points = currentPoints + earnedPoints
      }

      tx.update(userDoc.ref, updates)
    }

    tx.update(challengeRef, {
      status: 'completed',
      ranking: validRanking,
      winnerUid: validRanking[0],
      completedAt: admin.firestore.FieldValue.serverTimestamp()
    })
  })

  return {
    success: true,
    message: 'Classifica salvata! Punti assegnati e bonus di sfida applicati/consumati.'
  }
})

/**
 * C. ACQUISTO OGGETTO BONUS AL MERCATINO DI NATALE (Tutti i 7 elementi + Sconti Admin)
 */
export const buyShopItem = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Devi effettuare il login.')
  }

  const { itemId, targetUid } = request.data as { itemId: string; targetUid?: string }

  const CATALOG: Record<string, { name: string; baseCost: number }> = {
    double_points: { name: 'Doppi Punti', baseCost: 5 },
    anti_theft: { name: 'Anti-Furto', baseCost: 6 },
    slipstream: { name: 'Scia Natalizia', baseCost: 4 },
    freeze: { name: 'Congelamento', baseCost: 3 },
    grinch_theft: { name: 'Furto del Grinch', baseCost: 5 },
    exclusion: { name: 'Esclusione', baseCost: 5 },
    mystery_box: { name: 'Pacco Misterioso', baseCost: 2 }
  }

  const item = CATALOG[itemId]
  if (!item) {
    throw new HttpsError('not-found', 'Oggetto non disponibile nel mercatino.')
  }

  // Per gli oggetti che richiedono tutti gli utenti (classifica / esclusione), leggiamo la lista fuori dalla transazione
  const allUsersSnap = await db.collection('users').get()
  const allUsers = allUsersSnap.docs.map((d) => ({
    uid: d.id,
    firstName: (d.data().firstName as string) || '',
    lastName: (d.data().lastName as string) || '',
    points: (d.data().points as number) || 0,
    isAdmin: d.data().isAdmin === true
  }))

  // Classifica ordinata per punti decrescenti (per Top 5 e dal 7° posto in giù)
  const sortedLeaderboard = [...allUsers].sort((a, b) => b.points - a.points)

  const userRef = db.collection('users').doc(uid)
  const statusRef = db.collection('gameConfig').doc('status')
  const secretRef = db.collection('secrets').doc(uid)

  const resultMessage = await db.runTransaction(async (tx) => {
    const [userSnap, statusSnap, secretSnap] = await Promise.all([
      tx.get(userRef),
      tx.get(statusRef),
      tx.get(secretRef)
    ])

    if (!userSnap.exists) {
      throw new HttpsError('not-found', 'Profilo non trovato.')
    }

    const userData = userSnap.data()!
    const isAdmin = userData.isAdmin === true
    const statusData = statusSnap.data() || {}
    const isShopOpen = statusData.isShopOpen === true

    if (!isAdmin && !isShopOpen) {
      throw new HttpsError('failed-precondition', 'Il Mercatino di Natale è attualmente chiuso!')
    }

    const discountPercent: number = statusData.shopDiscountPercent || 0
    const finalCost = getDiscountedPrice(item.baseCost, discountPercent)
    const currentPoints: number = userData.points || 0

    if (currentPoints < finalCost) {
      throw new HttpsError(
        'failed-precondition',
        `Punti insufficienti! Servono ${finalCost} pt, ne hai ${currentPoints}.`
      )
    }

    const bonuses = userData.activeBonuses || {}

    // --- 1. DOPPI PUNTI ---
    if (itemId === 'double_points') {
      if (bonuses.doublePoints) {
        throw new HttpsError('already-exists', 'Hai già il bonus Doppi Punti attivo!')
      }
      tx.update(userRef, {
        points: currentPoints - finalCost,
        'activeBonuses.doublePoints': true
      })
      return '⚡ Doppi Punti attivati! I punti della prossima sfida saranno raddoppiati.'
    }

    // --- 2. ANTI-FURTO ---
    if (itemId === 'anti_theft') {
      if (bonuses.antiTheft) {
        throw new HttpsError('already-exists', 'Hai già uno scudo Anti-Furto attivo!')
      }
      tx.update(userRef, {
        points: currentPoints - finalCost,
        'activeBonuses.antiTheft': true
      })
      return '🛡️ Scudo Anti-Furto attivato! Ti proteggerà dal prossimo attacco.'
    }

    // --- 3. SCIA NATALIZIA (solo dal 7° posto in giù, 7° compreso -> index >= 6) ---
    if (itemId === 'slipstream') {
      if (bonuses.slipstream) {
        throw new HttpsError('already-exists', 'Hai già la Scia Natalizia attiva!')
      }
      const rankIndex = sortedLeaderboard.findIndex((u) => u.uid === uid)
      if (rankIndex < 6) {
        throw new HttpsError(
          'failed-precondition',
          'La Scia Natalizia è disponibile solo dal 7° posto in giù in classifica!'
        )
      }
      tx.update(userRef, {
        points: currentPoints - finalCost,
        'activeBonuses.slipstream': true
      })
      return '🚀 Scia Natalizia attivata! Arriva nei primi 5 nella prossima sfida per ottenere +4 pt bonus!'
    }

    // --- 4. CONGELAMENTO (max 1 a sfida, bersaglio nei primi 5 escluso se stesso) ---
    if (itemId === 'freeze') {
      if (bonuses.hasSentFreeze) {
        throw new HttpsError(
          'already-exists',
          'Hai già acquistato un Congelamento per la prossima sfida!'
        )
      }
      if (!targetUid || targetUid === uid) {
        throw new HttpsError('invalid-argument', 'Seleziona un bersaglio valido.')
      }

      const top5Uids = sortedLeaderboard.slice(0, 5).map((u) => u.uid)
      if (!top5Uids.includes(targetUid)) {
        throw new HttpsError(
          'failed-precondition',
          'Puoi congelare solo un partecipante tra i primi 5 in classifica!'
        )
      }

      const targetRef = db.collection('users').doc(targetUid)
      const targetSnap = await tx.get(targetRef)
      if (!targetSnap.exists) {
        throw new HttpsError('not-found', 'Bersaglio non trovato.')
      }

      const targetData = targetSnap.data()!
      const targetBonuses = targetData.activeBonuses || {}
      const attackerName = `${userData.firstName || ''} ${userData.lastName || ''}`.trim()

      // Scala i punti e salva anche l'UID del bersaglio sull'attaccante
      tx.update(userRef, {
        points: currentPoints - finalCost,
        'activeBonuses.hasSentFreeze': true,
        'activeBonuses.freezeTargetUid': targetUid
      })

      // Se il bersaglio ha Anti-Furto, lo scudo para silenziosamente e si consuma
      if (targetBonuses.antiTheft) {
        tx.update(targetRef, {
          'activeBonuses.antiTheft': false
        })
      } else {
        const currentFrozenCount: number = targetBonuses.frozenCount || 0
        const currentFrozenBy: string[] = targetBonuses.frozenBy || []
        tx.update(targetRef, {
          'activeBonuses.frozenCount': currentFrozenCount + 1,
          'activeBonuses.frozenBy': [...currentFrozenBy, attackerName || uid]
        })
      }

      return `🥶 Congelamento lanciato su ${targetData.firstName} ${targetData.lastName}!`
    }

    // --- 5. FURTO DEL GRINCH (bersaglio con più punti di te, ruba 3 pt) ---
    if (itemId === 'grinch_theft') {
      if (!targetUid || targetUid === uid) {
        throw new HttpsError('invalid-argument', 'Seleziona un bersaglio valido.')
      }

      const targetRef = db.collection('users').doc(targetUid)
      const targetSnap = await tx.get(targetRef)
      if (!targetSnap.exists) {
        throw new HttpsError('not-found', 'Bersaglio non trovato.')
      }

      const targetData = targetSnap.data()!
      const targetPoints: number = targetData.points || 0
      if (targetPoints <= currentPoints) {
        throw new HttpsError(
          'failed-precondition',
          'Puoi rubare punti solo a chi ha più punti di te in classifica!'
        )
      }

      const targetBonuses = targetData.activeBonuses || {}
      const pointsAfterPurchase = currentPoints - finalCost

      // Se il bersaglio ha Anti-Furto, lo scudo para il furto e si consuma
      if (targetBonuses.antiTheft) {
        tx.update(userRef, { points: pointsAfterPurchase })
        tx.update(targetRef, { 'activeBonuses.antiTheft': false })
        return `🦹 Oh no! ${targetData.firstName} aveva lo scudo Anti-Furto: il furto è stato sventato!`
      }

      const stolen = Math.min(3, targetPoints)
      tx.update(userRef, { points: pointsAfterPurchase + stolen })
      tx.update(targetRef, { points: targetPoints - stolen })

      return `🦹 Colpo riuscito! Hai sottratto ${stolen} pt a ${targetData.firstName} ${targetData.lastName}!`
    }

    // --- 6. ESCLUSIONE (rivela 1 persona che NON è il tuo Babbo Natale Segreto) ---
    if (itemId === 'exclusion') {
      if (!secretSnap.exists) {
        throw new HttpsError('failed-precondition', 'Estrazione non ancora effettuata.')
      }

      const myTargetUid: string = secretSnap.data()!.targetUid
      const alreadyExcluded: string[] = secretSnap.data()!.excludedSenders || []

      // Trova chi è il vero mittente (colui che ha targetUid === uid)
      const allSecretsSnap = await db.collection('secrets').get()
      let trueSenderUid: string | null = null
      allSecretsSnap.forEach((docSnap) => {
        if (docSnap.data().targetUid === uid) {
          trueSenderUid = docSnap.id
        }
      })

      // Candidati validi da escludere: non te stesso, non il tuo vero mittente, non già esclusi
      const candidates = allUsers.filter(
        (u) =>
          u.uid !== uid &&
          u.uid !== trueSenderUid &&
          !alreadyExcluded.includes(u.uid)
      )

      if (candidates.length === 0) {
        throw new HttpsError(
          'failed-precondition',
          'Non ci sono più partecipanti da poter escludere!'
        )
      }

      const picked = candidates[Math.floor(Math.random() * candidates.length)]

      tx.update(userRef, { points: currentPoints - finalCost })
      tx.update(secretRef, {
        excludedSenders: [...alreadyExcluded, picked.uid]
      })

      // Evita unused variable warning
      void myTargetUid

      return `🕵️ Gli Elfi confermano: ${picked.firstName} ${picked.lastName} NON è il tuo Babbo Natale Segreto!`
    }

    // --- 7. PACCO MISTERIOSO (max 1 al giorno, probabilità pesate: 40% +3pt, 25% scudo, 20% +7pt, 15% carbone) ---
    if (itemId === 'mystery_box') {
      const todayRome = getRomeDateString()
      if (bonuses.lastMysteryBoxDate === todayRome) {
        throw new HttpsError(
          'already-exists',
          'Hai già aperto il tuo Pacco Misterioso di oggi! Torna domani.'
        )
      }

      const roll = Math.random() * 100
      const pointsAfterPurchase = currentPoints - finalCost

      if (roll < 40) {
        // 40%: Moneta d'Oro (+3 pt)
        tx.update(userRef, {
          points: pointsAfterPurchase + 3,
          'activeBonuses.lastMysteryBoxDate': todayRome
        })
        return '🪙 Moneta d’Oro! Hai trovato +3 punti nel Pacco Misterioso!'
      } else if (roll < 65) {
        // 25%: Scudo Anti-Furto Gratis (o +3 pt se già attivo)
        if (bonuses.antiTheft) {
          tx.update(userRef, {
            points: pointsAfterPurchase + 3,
            'activeBonuses.lastMysteryBoxDate': todayRome
          })
          return '🛡️ Hai trovato uno Scudo Anti-Furto, ma ne avevi già uno: convertito in +3 punti!'
        } else {
          tx.update(userRef, {
            points: pointsAfterPurchase,
            'activeBonuses.antiTheft': true,
            'activeBonuses.lastMysteryBoxDate': todayRome
          })
          return '🛡️ Colpo di fortuna! Hai trovato uno Scudo Anti-Furto gratis!'
        }
      } else if (roll < 85) {
        // 20%: Super Stella (+7 pt)
        tx.update(userRef, {
          points: pointsAfterPurchase + 7,
          'activeBonuses.lastMysteryBoxDate': todayRome
        })
        return '🌟 SUPER STELLA! Hai vinto ben +7 punti!'
      } else {
        // 15%: Carbone (0 pt)
        tx.update(userRef, {
          points: pointsAfterPurchase,
          'activeBonuses.lastMysteryBoxDate': todayRome
        })
        return '🪨 Oh no, Carbone! Questa volta il pacco era vuoto (0 pt).'
      }
    }

    throw new HttpsError('invalid-argument', 'Oggetto non riconosciuto.')
  })

  return { success: true, message: resultMessage }
})

/**
 * D. FORMATTAZIONE / RESET COMPLETO PRE-LANCIO (Solo Admin)
 */
export const resetGameForLaunch = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const batch = db.batch()

  // 1. Elimina tutti gli abbinamenti segreti
  const secretsSnap = await db.collection('secrets').get()
  secretsSnap.forEach((d) => batch.delete(d.ref))

  // 2. Resetta lo stato dell'estrazione
  batch.set(db.collection('gameConfig').doc('status'), {
    isExtracted: false,
    resetAt: admin.firestore.FieldValue.serverTimestamp()
  })

  // 3. Elimina utenti fittizi (mock_user_*) e azzera punti/bonus degli utenti reali
  const usersSnap = await db.collection('users').get()
  usersSnap.forEach((d) => {
    if (d.id.startsWith('mock_user_')) {
      batch.delete(d.ref)
    } else {
      batch.update(d.ref, {
        points: 0,
        activeBonuses: {}
      })
    }
  })

  // 4. Riporta tutte le sfide allo stato 'pending' rimuovendo vincitori e classifiche di test
  const challengesSnap = await db.collection('challenges').get()
  challengesSnap.forEach((d) => {
    batch.update(d.ref, {
      status: 'pending',
      winnerUid: admin.firestore.FieldValue.delete(),
      ranking: admin.firestore.FieldValue.delete(),
      scheduledReleaseAt: admin.firestore.FieldValue.delete(),
      activatedAt: admin.firestore.FieldValue.delete()
    })
  })

  await batch.commit()
  return {
    success: true,
    message: 'Reset completato! Utenti fittizi rimossi, punti azzerati, estrazione e sfide riportate allo stato iniziale.'
  }
})

/**
 * 11. GESTIONE MANUALE BONUS UTENTE (Solo Admin - dalla pagina /validate)
 */
export const adminManageUserBonuses = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const { targetUid, action, bonusKey, frozenByName } = request.data as {
    targetUid: string
    action: 'set' | 'clear_all'
    bonusKey?: 'doublePoints' | 'antiTheft' | 'slipstream' | 'hasSentFreeze' | 'frozen' | 'mysteryBox'
    frozenByName?: string
  }

  if (!targetUid) {
    throw new HttpsError('invalid-argument', 'Utente destinatario mancante.')
  }

  const userRef = db.collection('users').doc(targetUid)
  const snap = await userRef.get()
  if (!snap.exists) {
    throw new HttpsError('not-found', 'Utente non trovato.')
  }

  const currentBonuses = snap.data()?.activeBonuses || {}

  const attackerFullName = `${snap.data()?.firstName || ''} ${snap.data()?.lastName || ''}`.trim()

  if (action === 'clear_all') {
    // Se questo utente aveva congelato qualcuno, rimuovi la sua carica dal destinatario
    const freezeTargetUid: string | undefined = currentBonuses.freezeTargetUid
    if (currentBonuses.hasSentFreeze && freezeTargetUid) {
      const targetDocRef = db.collection('users').doc(freezeTargetUid)
      const targetDocSnap = await targetDocRef.get()
      if (targetDocSnap.exists) {
        const tBonuses = targetDocSnap.data()?.activeBonuses || {}
        const prevBy: string[] = Array.isArray(tBonuses.frozenBy) ? tBonuses.frozenBy : []
        const idxToRemove = prevBy.indexOf(attackerFullName)
        const updatedBy = idxToRemove >= 0 ? prevBy.filter((_, i) => i !== idxToRemove) : prevBy
        const updatedCount = Math.max(0, (tBonuses.frozenCount || 0) - 1)

        await targetDocRef.update({
          'activeBonuses.frozenCount': updatedCount,
          'activeBonuses.frozenBy': updatedCount === 0 ? [] : updatedBy
        })
      }
    }

    await userRef.update({
      activeBonuses: {
        doublePoints: false,
        antiTheft: false,
        slipstream: false,
        hasSentFreeze: false,
        freezeTargetUid: '',
        frozenCount: 0,
        frozenBy: [],
        lastMysteryBoxDate: currentBonuses.lastMysteryBoxDate || ''
      }
    })
    return { success: true, message: 'Tutti i bonus/malus dell’utente (e l’eventuale congelamento collegato) sono stati azzerati.' }
  }

  if (bonusKey === 'frozen') {
    const currentCount: number = currentBonuses.frozenCount || 0
    if (currentCount > 0) {
      // Rimuove il congelamento dal bersaglio e sblocca eventuali attaccanti che lo avevano colpito
      const attackersSnap = await db
        .collection('users')
        .where('activeBonuses.freezeTargetUid', '==', targetUid)
        .get()

      const batch = db.batch()
      batch.update(userRef, {
        'activeBonuses.frozenCount': 0,
        'activeBonuses.frozenBy': []
      })
      attackersSnap.forEach((attDoc) => {
        batch.update(attDoc.ref, {
          'activeBonuses.hasSentFreeze': false,
          'activeBonuses.freezeTargetUid': ''
        })
      })
      await batch.commit()

      return { success: true, message: 'Congelamento rimosso dal bersaglio e dai relativi attaccanti.' }
    } else {
      await userRef.update({
        'activeBonuses.frozenCount': 1,
        'activeBonuses.frozenBy': [frozenByName || 'Admin']
      })
      return { success: true, message: 'Congelamento applicato all’utente.' }
    }
  }

  if (bonusKey === 'mysteryBox') {
    const todayRome = getRomeDateString()
    const isUsedToday = currentBonuses.lastMysteryBoxDate === todayRome
    const nextDateValue = isUsedToday ? '' : todayRome
    await userRef.update({
      'activeBonuses.lastMysteryBoxDate': nextDateValue
    })
    return {
      success: true,
      message: isUsedToday
        ? 'Pacco Misterioso resettato: l’utente può acquistarlo di nuovo oggi!'
        : 'Pacco Misterioso segnato come già utilizzato per oggi.'
    }
  }

  if (bonusKey) {
    const newVal = !currentBonuses[bonusKey]
    await userRef.update({
      [`activeBonuses.${bonusKey}`]: newVal
    })
    return {
      success: true,
      message: `Bonus ${bonusKey} ${newVal ? 'attivato' : 'disattivato'} per l'utente.`
    }
  }

  throw new HttpsError('invalid-argument', 'Azione non valida.')
})
