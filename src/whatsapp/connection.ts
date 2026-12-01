/**
 * Baileys socket lifecycle — inherited from 168Railway's wa-listener, which
 * survived real LID migration, 515 reconnect storms and multi-account
 * operation. Deliberately the only untested file: it is nothing but wiring
 * around a live socket, and everything it calls is covered elsewhere.
 */

import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import QRImage from 'qrcode'
import {
    default as makeWASocket,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    DisconnectReason,
    downloadMediaMessage,
    type WAMessage,
    type WASocket,
} from 'baileys'

import { forAccountConfig, routeForChat } from '../config.ts'
import type { Config, Logger } from '../types.ts'
import { extractText, isGroup, mediaOf, resolveSender, saveIncomingMedia } from './inbound.ts'
import { mimeFor } from '../core/files.ts'
import type { Chat } from '../core/ports.ts'

export interface AccountState {
    connected: boolean
    qr: string | null
    number: string | null
    since: string | null
}

export interface Gateway {
    start(account: string): Promise<void>
    /** Chat handle for an already-known conversation, or null if offline. */
    chatFor(account: string, jid: string, number: string): Chat | null
    state(account: string): AccountState | undefined
    /** One plain text to `jid`, outside any chat flow; null when the account is offline. */
    sendNotice(account: string, jid: string, text: string): Promise<{ id?: string } | null>
}

export interface GatewayOptions {
    config: Config
    log: Logger
    notify(text: string): Promise<void>
    onMessage(chat: Chat, msg: WAMessage): Promise<void>
}

const logger = pino({ level: 'warn' })

export function createGateway({ config, log, notify, onMessage }: GatewayOptions): Gateway {
    const sockets: Record<string, WASocket> = {}
    const states: Record<string, AccountState> = {}
    const generation: Record<string, number> = {}

    function makeChat(account: string, jid: string, number: string): Chat {
        const sock = sockets[account]!
        return {
            account, jid, number,
            sendText: async text => { await sock.sendMessage(jid, { text }) },
            sendImage: async file => { await sock.sendMessage(jid, { image: fs.readFileSync(file) }) },
            sendDocument: async file => {
                await sock.sendMessage(jid, {
                    document: fs.readFileSync(file),
                    // WhatsApp shows the filename, not the path, and needs a
                    // mimetype it recognizes or the file arrives unopenable.
                    fileName: path.basename(file),
                    mimetype: mimeFor(file),
                })
            },
            presence: async state => { await sock.sendPresenceUpdate(state, jid) },
        }
    }

    async function start(account: string): Promise<void> {
        try { sockets[account]?.end?.(undefined) } catch { /* mungkin sudah mati */ }

        // Generation guard: stale sockets keep emitting events after a 515
        // reconnect; without this they'd clobber the new socket's state.
        const myGen = generation[account] = (generation[account] ?? 0) + 1
        const isStale = () => generation[account] !== myGen

        const dir = path.join(config.sessionDir, account)
        fs.mkdirSync(dir, { recursive: true })

        const { state: authState, saveCreds } = await useMultiFileAuthState(dir)
        // Versi dari web.whatsapp.com dulu: daftar versi Baileys bisa basi dan
        // WhatsApp menolak versi lama dengan 405 (1 Des 2026).
        const web = await fetchLatestWaWebVersion().catch(() => null)
        const { version } = web?.isLatest ? web : await fetchLatestBaileysVersion()

        const sock = makeWASocket({ version, auth: authState, logger, syncFullHistory: false })
        states[account] = { connected: false, qr: null, number: null, since: null }
        sockets[account] = sock

        sock.ev.on('creds.update', () => { if (!isStale()) void saveCreds() })

        sock.ev.on('connection.update', update => {
            if (isStale()) return
            const { connection, lastDisconnect, qr } = update
            const st = states[account]!

            if (qr) {
                st.qr = qr
                const png = path.join(config.root, `qr-${account}.png`)
                QRImage.toFile(png, qr, { width: 512, margin: 2 })
                    .then(() => log(account, `Perlu scan QR — gambar: ${png}`))
                    .catch((e: Error) => console.error('gagal tulis QR png:', e.message))
                qrcode.generate(qr, { small: true })
            }

            if (connection === 'open') {
                const number = sock.user?.id?.split(':')[0] ?? null
                fs.rmSync(path.join(config.root, `qr-${account}.png`), { force: true })
                Object.assign(st, { connected: true, qr: null, number, since: new Date().toISOString() })
                log(account, `TERHUBUNG sebagai ${number}`)
            }

            if (connection === 'close') {
                st.connected = false
                const code = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode
                const loggedOut = code === DisconnectReason.loggedOut
                log(account, `terputus (code ${code}), loggedOut=${loggedOut}`)

                if (loggedOut) {
                    void notify(`🚨 killa-engine [${account}] LOGOUT — perlu scan QR ulang.`)
                    fs.rmSync(dir, { recursive: true, force: true })
                }
                setTimeout(() => void start(account), 5000)
            }
        })

        const seenGroups = new Set<string>()
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (isStale() || type !== 'notify') return

            for (const msg of messages) {
                if (msg.key.fromMe) continue
                const jid = msg.key.remoteJid || ''
                const text = extractText(msg) || ''
                // Text, image or document — anything else (sticker, audio,
                // reaction) is still ignored.
                if (!text && !mediaOf(msg)) continue

                const sender = await resolveSender(msg.key, sock.signalRepository?.lidMapping,
                    m => console.error(`[${account}] ${m}`))
                if (!sender) continue

                if (isGroup(jid)) {
                    // A group is other people's conversation. Two gates, both
                    // required: the group is routed, and someone called the
                    // agent by name. Everything else stays silent.
                    const route = routeForChat(config, jid)
                    if (!route) {
                        // Named once per group per process: the JID is
                        // otherwise impossible to find, and an idle group
                        // must not flood the log.
                        if (!seenGroups.has(jid)) {
                            seenGroups.add(jid)
                            log(account, `grup terlihat (belum dirutekan): ${jid}`)
                        }
                        continue
                    }
                    if (!route.trigger || !text.toLowerCase().includes(route.trigger)) continue
                    log(account, `grup ${route.name}: dipanggil ${sender}`)
                } else if (!forAccountConfig(config, account).ownerNumbers.includes(sender)) {
                    log(account, `pesan dari ${sender} diabaikan (bukan owner)`)
                    continue
                }

                // Reply on the JID it came in on (works for @lid and PN alike).
                onMessage(makeChat(account, jid, sender), msg)
                    .catch((e: Error) => console.error(`[${account}] onMessage:`, e.message))
            }
        })
    }

    return {
        start,
        chatFor: (account, jid, number) =>
            sockets[account] && states[account]?.connected ? makeChat(account, jid, number) : null,
        state: account => states[account],
        sendNotice: async (account, jid, text) => {
            const sock = sockets[account]
            if (!sock || !states[account]?.connected) return null
            const sent = await sock.sendMessage(jid, { text })
            return sent?.key.id ? { id: sent.key.id } : {}
        },
    }
}

export const downloadMedia = (msg: WAMessage): Promise<Buffer> =>
    downloadMediaMessage(msg, 'buffer', {}) as Promise<Buffer>

export { mediaOf, saveIncomingMedia }
