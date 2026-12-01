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
 * 6. INVIO EMAIL DI INVITO A REGISTRARSI (Destinatari inseriti manualmente dall'Admin)
 */
export const sendAppLaunchEmail = onCall(
  { secrets: [smtpUser, smtpPass] },
  async (request) => {
    await assertIsAdmin(request.auth?.uid)

    const { appUrl, customMessage, recipientEmails } = request.data as {
      appUrl: string
      customMessage?: string
      recipientEmails: string[]
    }

    if (!appUrl) {
      throw new HttpsError('invalid-argument', 'URL dell’applicazione mancante.')
    }

    if (!Array.isArray(recipientEmails) || recipientEmails.length === 0) {
      throw new HttpsError('invalid-argument', 'Inserisci almeno un indirizzo email destinatario.')
    }

    // Pulisce e valida gli indirizzi email
    const validEmails = recipientEmails
      .map((e) => e.trim().toLowerCase())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))

    if (validEmails.length === 0) {
      throw new HttpsError('invalid-argument', 'Nessun indirizzo email valido trovato.')
    }

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 24px; border: 2px solid #c1121f; border-radius: 12px; background-color: #ffffff;">
        <h2 style="color: #c1121f; text-align: center;">🎅 Sei invitato al Babbo Natale Segreto 2026! 🎄</h2>
        <p>Ciao!</p>
        <p>${
          customMessage ||
          'Il Villaggio di Babbo Natale è ufficialmente aperto! Clicca sul pulsante qui sotto per creare il tuo account, inserire i tuoi indizi regalo e prepararti alle sfide giornaliere di dicembre.'
        }</p>
        <div style="text-align: center; margin: 30px 0;">
          <a href="${appUrl}" style="background-color: #1b4332; color: #ffffff; padding: 14px 28px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
            Registrati nella Web App
          </a>
        </div>
        <p style="font-size: 13px; color: #555;">
          Oppure copia questo link nel browser: <br/>
          <a href="${appUrl}" style="color: #c1121f;">${appUrl}</a>
        </p>
        <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
        <p style="font-size: 12px; color: #888; text-align: center;">A presto, gli Elfi di Babbo Natale ❄️</p>
      </div>
    `

    const transporter = createMailTransporter()
    await transporter.sendMail({
      from: `"Babbo Natale Segreto 🎅" <${smtpUser.value()}>`,
      bcc: validEmails,
      subject: '🎅 Invito Ufficiale: Babbo Natale Segreto 2026!',
      html
    })

    return {
      success: true,
      message: `Email di invito inviata con successo a ${validEmails.length} destinatari!`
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
 * 9. SCHEDULER AUTOMATICO: OGNI GIORNO ALLE 08:00 IMPOSTA UN ORARIO RANDOMICO (09:00 - 19:00 ora italiana)
 */
export const planDailyRandomChallenge = onSchedule(
  { schedule: '0 8 * * *', timeZone: 'Europe/Rome' },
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
 * 10. SCHEDULER AUTOMATICO: OGNI 15 MINUTI CONTROLLA SE È ORA DI RILASCIARE LA SFIDA
 */
export const checkAndReleaseChallenge = onSchedule(
  {
    schedule: '*/15 9-23 * * *',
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
 * B. ASSEGNA PUNTEGGI DA CLASSIFICA SFIDA (1°: 10pt, 2°: 8pt, 3°: 6pt, 4°: 4pt, 5°: 3pt, 6°: 2pt)
 */
export const awardChallengeRanking = onCall(async (request) => {
  await assertIsAdmin(request.auth?.uid)

  const { challengeId, rankedUids } = request.data as {
    challengeId: string
    rankedUids: string[]
  }

  if (!challengeId || !Array.isArray(rankedUids) || rankedUids.length === 0) {
    throw new HttpsError('invalid-argument', 'Classifica non valida.')
  }

  const getPointsForRank = (index: number): number => {
    if (index === 0) return 10
    if (index === 1) return 8
    if (index === 2) return 6
    if (index === 3) return 4
    if (index === 4) return 3
    if (index === 5) return 2
    return 0
  }

  await db.runTransaction(async (tx) => {
    const challengeRef = db.collection('challenges').doc(challengeId)
    const challengeSnap = await tx.get(challengeRef)
    if (!challengeSnap.exists) {
      throw new HttpsError('not-found', 'Sfida non trovata.')
    }

    // Leggi tutti i profili coinvolti nella classifica
    const userRefs = rankedUids.map((uid) => db.collection('users').doc(uid))
    const userSnaps = await Promise.all(userRefs.map((ref) => tx.get(ref)))

    userSnaps.forEach((uSnap, idx) => {
      if (!uSnap.exists) return
      const basePts = getPointsForRank(idx)
      const hasDouble = uSnap.data()?.activeBonuses?.doublePoints === true
      const finalPts = hasDouble && basePts > 0 ? basePts * 2 : basePts

      const updates: Record<string, any> = {}
      if (finalPts > 0) {
        updates.points = admin.firestore.FieldValue.increment(finalPts)
      }
      // Consuma il bonus Punti Doppi se era attivo
      if (hasDouble) {
        updates['activeBonuses.doublePoints'] = false
      }

      if (Object.keys(updates).length > 0) {
        tx.update(uSnap.ref, updates)
      }
    })

    // Chiude la sfida salvando il 1° classificato come winnerUid per l'Albo d'Oro
    tx.update(challengeRef, {
      status: 'completed',
      winnerUid: rankedUids[0],
      ranking: rankedUids
    })
  })

  return { success: true }
})

/**
 * C. ACQUISTO OGGETTO BONUS AL MERCATINO DI NATALE
 */
export const buyShopItem = onCall(async (request) => {
  const uid = request.auth?.uid
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Devi effettuare il login.')
  }

  // Controllo apertura negozio (dal 06/12/2026 per non-admin)
  const { itemId } = request.data as { itemId: string }

  const CATALOG: Record<string, { name: string; cost: number }> = {
    double_points: { name: 'Punti Doppi (Prossima Sfida)', cost: 6 }
  }

  const item = CATALOG[itemId]
  if (!item) {
    throw new HttpsError('not-found', 'Oggetto non disponibile nel mercatino.')
  }

  const userRef = db.collection('users').doc(uid)
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef)
    if (!snap.exists) {
      throw new HttpsError('not-found', 'Profilo non trovato.')
    }

    const data = snap.data()!
    const isAdmin = data.isAdmin === true
    const shopOpenDate = new Date('2026-12-06T00:00:00+01:00')
    if (!isAdmin && new Date() < shopOpenDate) {
      throw new HttpsError('failed-precondition', 'Il Mercatino di Natale apre il 6 Dicembre 2026!')
    }

    const currentPoints = data.points || 0
    if (currentPoints < item.cost) {
      throw new HttpsError('failed-precondition', 'Punti insufficienti per questo acquisto.')
    }

    if (itemId === 'double_points' && data.activeBonuses?.doublePoints) {
      throw new HttpsError('already-exists', 'Hai già il bonus Punti Doppi attivo per la prossima sfida!')
    }

    tx.update(userRef, {
      points: currentPoints - item.cost,
      'activeBonuses.doublePoints': true
    })
  })

  return { success: true, message: `Hai acquistato "${item.name}"!` }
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
