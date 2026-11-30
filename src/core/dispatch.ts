/**
 * Message dispatch: slash commands, then the agent run.
 *
 * All I/O arrives through ports, so this file — where every user-visible
 * decision actually lives — is exercised end to end by the tests.
 */

import { dmJid, isGroupJid, isHttpJid, routeForChat, targetFor } from '../config.ts'
import { isImageFile } from './files.ts'
import { chunk, parseReply } from './markers.ts'
import { describe } from './schedule.ts'
import { flushSession } from './flush.ts'
import { stamp, stampShort } from './time.ts'
import { shouldMirror } from './mirror.ts'
import { noticeBlock } from './notices.ts'
import { formatUsage, recordUsage, windowStart } from './usage.ts'
import type { Chat, Deps, Incoming, IncomingFile } from './ports.ts'
import type { Config } from '../types.ts'
import type { Line } from '../store/transcript.ts'
import type { Notice } from '../store/notices.ts'

export const NO_REMINDERS = '⏰ Belum ada reminder. Minta saja: "ingetin aku jam 7 minum obat".'

/** Handle one owner message. Returns true if a slash command consumed it. */
export async function dispatch(chat: Chat, incoming: Incoming, deps: Deps): Promise<boolean> {
    const text = incoming.text.trim()

    if (text === '/reminders') { await cmdReminders(chat, deps); return true }
    if (text.startsWith('/cancel')) { await cmdCancel(chat, text, deps); return true }
    if (text === '/new') {
        // Queued, not immediate: a /new that lands mid-run must wait for the
        // run to finish, or the run's remember() would resurrect the session.
        void deps.queue.enqueue(chatKey(chat), () => cmdNew(chat, deps))
        return true
    }
    if (text.startsWith('/model')) { await cmdModel(chat, text, deps); return true }
    if (text === '/usage') {
        const now = deps.now()
        await chat.sendText(formatUsage(deps.usage.since(windowStart(now, 7)), now))
        return true
    }

    // Not a command: one agent run at a time per chat.
    void deps.queue.enqueue(chatKey(chat), () => runTurn(chat, incoming, deps))
    return false
}

async function cmdNew(chat: Chat, deps: Deps): Promise<void> {
    const key = chatKey(chat)
    const old = deps.sessions.peek(key)
    deps.sessions.forget(key)
    if (old) await flushSession(old, deps)
    deps.transcripts.clear(key)
    deps.notices.clear(key)
    await chat.sendText('🆕 Oke, sesi baru dimulai.')
}

async function cmdReminders(chat: Chat, deps: Deps): Promise<void> {
    const mine = deps.reminders.list(chat.number)
    await chat.sendText(mine.length
        ? `⏰ Reminder aktif:\n${mine.map(describe).join('\n')}\n\nBatalkan: /cancel <id>`
        : NO_REMINDERS)
}

async function cmdCancel(chat: Chat, text: string, deps: Deps): Promise<void> {
    const id = parseInt(text.split(/\s+/)[1] ?? '', 10)
    const gone = Number.isInteger(id) ? deps.reminders.cancel(chat.number, id) : null
    await chat.sendText(gone
        ? `🗑️ Dibatalkan: ${gone.text}`
        : `❌ Reminder #${Number.isInteger(id) ? id : '?'} tidak ketemu. Lihat /reminders.`)
}

/** The /model name that clears the per-chat choice. */
export const DEFAULT_MODEL = 'default'

/** What /model offers: `default` plus the aliases this claude install knows. */
export const modelOptions = (deps: Deps): string[] => [DEFAULT_MODEL, ...deps.modelAliases]

export type ModelChoice = { ok: true; model: string | null } | { ok: false; message: string }

/**
 * /model <name>: `default` clears the choice; any other name (alias or full
 * id) is saved only if claude accepts it — claude is the validator.
 */
export async function chooseModel(chat: Chat, name: string, deps: Deps): Promise<ModelChoice> {
    const arg = name.toLowerCase()
    if (arg === DEFAULT_MODEL) {
        deps.models.set(chatKey(chat), null)
        return { ok: true, model: null }
    }
    const probe = await deps.probeModel(arg, targetFor(deps.config, chat).workspace)
    if (!probe.ok) return { ok: false, message: probe.message || 'model ditolak claude' }
    deps.models.set(chatKey(chat), arg)
    return { ok: true, model: arg }
}

async function cmdModel(chat: Chat, text: string, deps: Deps): Promise<void> {
    const arg = text.split(/\s+/)[1]?.toLowerCase()

    if (!arg) {
        await chat.sendText(`🧠 Model sekarang: ${deps.models.get(chatKey(chat)) ?? DEFAULT_MODEL}\n`
            + `Ganti: /model ${deps.modelAliases.join(' | ')}\nBalik ke default: /model ${DEFAULT_MODEL}`)
        return
    }
    if (arg !== DEFAULT_MODEL) await chat.sendText(`⏳ Ngecek ${arg} ke Claude...`)
    const choice = await chooseModel(chat, arg, deps)
    if (!choice.ok) await chat.sendText(`❌ ${choice.message}`)
    else if (choice.model === null) await chat.sendText('🧠 Oke, balik ke model default.')
    else await chat.sendText(`🧠 Oke, pakai ${choice.model} mulai pesan berikutnya.`)
}

/** Every attachment a message carries, in order. */
const filesOf = (incoming: Incoming): IncomingFile[] =>
    incoming.file ? [incoming.file, ...(incoming.moreFiles ?? [])] : []

async function runTurn(chat: Chat, incoming: Incoming, deps: Deps): Promise<void> {
    const files = filesOf(incoming)
    const tag = files.length ? `[${files.map(f => f.kind === 'image' ? 'gambar' : f.name).join(', ')}] ` : ''
    deps.log(chat.account, `agent <- ${chat.number}: ${tag}${incoming.text.slice(0, 80)}`)
    await chat.presence('composing').catch(() => {}) // cosmetic

    const key = chatKey(chat)
    const resume = deps.sessions.get(key)
    // Coming back after the idle window with the old session still unflushed
    // (the timer hasn't got to it yet): flush it now, alongside this turn.
    // Different session id, so the two runs don't interfere.
    const leftover = resume ? null : deps.sessions.peek(key)
    if (leftover) {
        deps.sessions.forget(key)
        void flushSession(leftover, deps).catch((e: Error) => deps.log(chat.account, `flush gagal: ${e.message}`))
    }
    const { workspace, runAs } = targetFor(deps.config, chat)
    const now = deps.now()
    // Remembered notices go in once: dropped only after the run succeeds, so
    // a failed turn hands them to the next one instead of losing them.
    const notices = deps.notices.pending(key)
    const text = buildPrompt(incoming, {
        now,
        briefing: resume ? [] : deps.transcripts.recent(key),
        notices,
        sender: senderOf(deps.config, chat),
    })
    const userText = incoming.text || tag.trim()
    deps.transcripts.append(key, 'user', userText)

    const model = deps.models.get(chatKey(chat))
    const { reply, sessionId, turns, usage } = await deps.runAgent({
        text,
        sessionId: resume,
        workspace, runAs,
        // The wider credential exists only in this spawn's env, and only for
        // a sender on the list. Nothing the agent is told can conjure it.
        extraEnv: elevatedEnvFor(deps.config, chat),
        timeoutMs: deps.config.agentTimeoutMs,
        model,
    })
    deps.sessions.remember(key, sessionId, { account: chat.account, jid: chat.jid, number: chat.number })
    if (notices.length) deps.notices.drop(key, notices.map(n => n.id))
    const replyText = parseReply(reply).text
    deps.transcripts.append(key, 'agent', replyText)
    if (usage) recordUsage(deps, key, usage, model)

    await chat.presence('paused').catch(() => {}) // cosmetic
    await deliver(chat, reply, deps)
    deps.log(chat.account, `agent -> ${chat.number}: ${reply.length} char`
        + (turns !== undefined ? `, ${turns} turn${turns === 1 ? ' (tanpa tool)' : ''}` : ''))

    if (deps.mirror && shouldMirror(deps.config, chat)) {
        try {
            deps.mirror({ channel: 'wa', number: chat.number, messages: [
                { role: 'user', text: userText, at: now },
                { role: 'assistant', text: replyText, at: deps.now() },
            ] })
        } catch (e) {
            // The hook is fire-and-forget; even a broken one must not fail the turn.
            deps.log(chat.account, `mirror gagal: ${(e as Error).message}`)
        }
    }
}


/**
 * The key for per-conversation state.
 *
 * A session belongs to a conversation, not to a person: the same number can be
 * talking to two different workspaces (a DM and a routed group), and those runs
 * may not even share an OS user — so a session id from one is meaningless, and
 * resuming it fails. Including the jid keeps them apart; including the number
 * keeps two people in one group from sharing a thread.
 */
export const chatKey = (chat: { jid: string; number: string }): string => `${conversationJid(chat)}#${chat.number}`

/**
 * The jid a chat's state is filed under. A DM is filed under the owner's
 * phone-number jid whichever jid WhatsApp delivered it on (`@lid` or
 * `@s.whatsapp.net`) — so a LID migration mid-conversation keeps the thread,
 * and the HTTP `wa:<number>` chatKey reaches the very same state. Groups and
 * HTTP chats keep their own jid.
 */
export function conversationJid(chat: { jid: string; number: string }): string {
    return isGroupJid(chat.jid) || isHttpJid(chat.jid) ? chat.jid : dmJid(chat.number)
}

/**
 * One-time migration for state written before DMs were filed canonically:
 * `<lid>@lid#<number>` becomes `<number>@s.whatsapp.net#<number>`. An entry
 * already under the canonical key wins — it is the one the engine has been
 * using. Returns null when nothing needed moving.
 */
export function canonicalizeKeys<T>(data: Record<string, T>): Record<string, T> | null {
    let changed = false
    const out: Record<string, T> = {}
    for (const [key, value] of Object.entries(data)) {
        const cut = key.lastIndexOf('#')
        const canon = cut < 0 ? key : chatKey({ jid: key.slice(0, cut), number: key.slice(cut + 1) })
        if (canon !== key) changed = true
        if (canon === key || !(canon in data)) out[canon] = value
    }
    return changed ? out : null
}

/**
 * The elevated credential for this chat's sender, or nothing.
 *
 * The wider database account never sits in the workspace `.env`; it reaches
 * the agent only through this run's environment, and only when the person who
 * typed is on the route's list. No prompt can talk its way into it.
 */
export function elevatedEnvFor(config: Config, chat: { jid: string; number: string }): Record<string, string> {
    const route = routeForChat(config, chat.jid)
    if (!route || !route.elevated.includes(chat.number)) return {}
    return route.elevatedEnv
}

export interface PromptContext {
    now: number
    /** Recent lines to brief a fresh session with; empty when resuming. */
    briefing: Line[]
    /** Remembered notices since the owner last talked; empty when none. */
    notices?: Notice[]
    /**
     * Who wrote this, for a group message: many people call the agent in one
     * group, and without this every caller reads like the owner.
     */
    sender?: string
}

/**
 * The prompt the agent sees: a timestamp, the message, and — on a fresh
 * session only — what was said just before, so the seam between sessions
 * is invisible to the user.
 */
export function buildPrompt(incoming: Incoming, ctx: PromptContext): string {
    const head = [ctx.briefing.length ? briefingOf(ctx.briefing) : '', noticeBlock(ctx.notices ?? [])]
        .filter(Boolean).map(b => `${b}\n\n`).join('')
    const from = ctx.sender ? `[Pengirim: ${ctx.sender}] ` : ''
    return `${head}[${stamp(ctx.now)}] ${from}${messageOf(incoming)}`
}

/**
 * Sender line for a routed group: the number, and whether it is on the
 * group's elevated list. Null outside groups (a DM is always the owner).
 */
export function senderOf(config: Config, chat: { jid: string; number: string }): string | undefined {
    if (!isGroupJid(chat.jid)) return undefined
    const route = routeForChat(config, chat.jid)
    const elevated = !!route && route.elevated.includes(chat.number)
    return `${chat.number}${elevated ? ' (nomor ber-akses penuh)' : ' (anggota grup)'}`
}

function messageOf(incoming: Incoming): string {
    if (!incoming.hasFile) return incoming.text
    const files = filesOf(incoming)
    if (!files.length) {
        return `${incoming.text}\n\n[User mengirim file tapi gagal diunduh — beri tahu user.]`
    }
    const caption = incoming.text || '(tanpa caption)'
    return `${caption}\n\n${files.map(fileNote).join('\n')}`
}

function fileNote(file: IncomingFile): string {
    if (file.kind === 'image') {
        return `[User mengirim sebuah gambar. File-nya ada di ${file.path} — baca file itu untuk melihat isinya.]`
    }
    if (file.kind === 'audio') {
        return `[User mengirim audio "${file.name}". File-nya ada di ${file.path} — kamu tidak bisa `
            + 'mendengarnya langsung; transkrip dulu kalau ada alatnya (mis. whisper), kalau tidak, bilang ke user.]'
    }
    // The agent can't open a .docx directly; naming the tool here is the
    // difference between it reading the file and it asking the user to retype.
    return `[User mengirim dokumen "${file.name}". File-nya ada di `
        + `${file.path} — BACA ISINYA dulu sebelum menjawab. PDF dan teks bisa dibaca `
        + 'langsung; untuk .docx/.pptx/.xlsx jalankan: pandoc "<path>" -t plain]'
}

export function briefingOf(lines: Line[]): string {
    const body = lines.map(l => `${stampShort(l.at)} ${l.who === 'user' ? 'User' : l.kind === 'notice' ? 'Kamu (notifikasi)' : 'Kamu'}: ${l.text}`).join('\n')
    return '[Catatan dari engine: ini sesi baru, sesi sebelumnya sudah ditutup. Sebelum menjawab, '
        + 'baca file memori workspace sesuai CLAUDE.md. Potongan percakapan terakhir, supaya nyambung '
        + '(jangan diulang ke user):\n' + body + ']'
}

/** Send a reply: text chunks, then attachments, then reminder confirmations. */
export async function deliver(chat: Chat, reply: string, deps: Deps): Promise<void> {
    const parsed = parseReply(reply)

    const scheduled = parsed.reminders.map(r => {
        const saved = deps.reminders.add({ ...r, number: chat.number, account: chat.account, jid: chat.jid })
        if (!saved) deps.log(chat.account, `spec reminder tidak dikenal: ${r.spec}`)
        return saved
    }).filter(r => r !== null)

    const chunks = chat.unchunked ? [parsed.text].filter(Boolean) : chunk(parsed.text)
    for (const part of chunks) await chat.sendText(part)

    const files = parsed.files.filter(f => deps.fileExists(f))
    for (const file of files) {
        const image = isImageFile(file)
        try { await (image ? chat.sendImage(file) : chat.sendDocument(file)) }
        catch (e) {
            const what = image ? 'gambar' : 'file'
            deps.log(chat.account, `gagal kirim ${what}: ${(e as Error).message}`)
            await chat.sendText(`⚠️ Gagal mengirim ${what} ${file.split('/').pop()}`)
        }
    }

    for (const r of scheduled) await chat.sendText(`⏰ Diingetin: ${describe(r)}`)

    if (!chunks.length && !files.length && !scheduled.length) await chat.sendText('(kosong)')
}
