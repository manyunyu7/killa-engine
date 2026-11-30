import { beforeAll, describe, expect, it, vi } from 'vitest'
import { buildPrompt, canonicalizeKeys, chatKey, deliver, dispatch, elevatedEnvFor, NO_REMINDERS, senderOf } from '../src/core/dispatch.ts'
import { fakeChat, flush, makeDeps, testConfig } from './helpers.ts'
import type { Deps } from '../src/core/ports.ts'

const DM_KEY = '628111@s.whatsapp.net#628111'
beforeAll(() => { process.env.TZ = 'Asia/Jakarta' })

const msg = (text: string) => ({ text, hasFile: false, file: null })
const CHAT = { account: 'main', jid: '628111@s.whatsapp.net', number: '628111' }
const ctx = { now: 0, briefing: [] }

describe('slash commands', () => {
    it('/new clears the session and says so', async () => {
        const deps = makeDeps()
        deps.sessions.remember(DM_KEY, 'sess-1', CHAT)
        const chat = fakeChat()

        expect(await dispatch(chat, msg('/new'), deps)).toBe(true)
        await flush()
        expect(deps.sessions.get(DM_KEY)).toBeNull()
        expect(chat.texts[0]).toContain('sesi baru')
    })

    it('/new waits for a running turn, so the turn cannot resurrect the session', async () => {
        let release!: () => void
        const runAgent: Deps['runAgent'] = () => new Promise(r => { release = () => r({ reply: 'ok', sessionId: 'sess-1' }) })
        const deps = makeDeps({ runAgent: vi.fn(runAgent) })
        const chat = fakeChat()

        await dispatch(chat, msg('halo'), deps)
        await flush()
        await dispatch(chat, msg('/new'), deps)
        release()
        await flush(); await flush()

        expect(chat.texts).toEqual(['ok', expect.stringContaining('sesi baru')])
        expect(deps.sessions.get(DM_KEY)).toBeNull()
    })

    it('/new flushes a session worth flushing before dropping it', async () => {
        const deps = makeDeps()
        for (let i = 0; i < 4; i++) deps.sessions.remember(DM_KEY, 'sess-1', CHAT)
        await dispatch(fakeChat(), msg('/new'), deps)
        await flush()
        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1', model: 'haiku' }))
    })

    it('/reminders lists nothing helpfully when empty', async () => {
        const chat = fakeChat()
        await dispatch(chat, msg('/reminders'), makeDeps())
        expect(chat.texts[0]).toBe(NO_REMINDERS)
    })

    it('/reminders shows only this chat’s reminders with cancel help', async () => {
        const deps = makeDeps()
        deps.reminders.add({ spec: 'daily 07:00', text: 'bangunn', number: '628111', account: 'main', jid: 'j' })
        deps.reminders.add({ spec: 'daily 08:00', text: 'punya orang lain', number: '628999', account: 'main', jid: 'j' })
        const chat = fakeChat()

        await dispatch(chat, msg('/reminders'), deps)
        expect(chat.texts[0]).toContain('bangunn')
        expect(chat.texts[0]).not.toContain('punya orang lain')
        expect(chat.texts[0]).toContain('/cancel')
    })

    it('/cancel removes the reminder and confirms', async () => {
        const deps = makeDeps()
        const r = deps.reminders.add({ spec: 'daily 07:00', text: 'bangunn', number: '628111', account: 'main', jid: 'j' })!
        const chat = fakeChat()

        await dispatch(chat, msg(`/cancel ${r.id}`), deps)
        expect(chat.texts[0]).toContain('Dibatalkan')
        expect(deps.reminders.list('628111')).toHaveLength(0)
    })

    it.each(['/cancel', '/cancel abc', '/cancel 999'])('%s reports a miss instead of throwing', async cmd => {
        const chat = fakeChat()
        await dispatch(chat, msg(cmd), makeDeps())
        expect(chat.texts[0]).toContain('tidak ketemu')
    })

    it('/model with no argument shows the current choice and the aliases', async () => {
        const chat = fakeChat()
        await dispatch(chat, msg('/model'), makeDeps())
        expect(chat.texts[0]).toContain('default')
        expect(chat.texts[0]).toContain('opus | sonnet')
    })

    it('/model <name> probes claude before saving', async () => {
        const deps = makeDeps()
        const chat = fakeChat()

        await dispatch(chat, msg('/model opus'), deps)
        expect(deps.probeModel).toHaveBeenCalledWith('opus', '/ws')
        expect(deps.models.get(DM_KEY)).toBe('opus')
        expect(chat.texts.at(-1)).toContain('pakai opus')
    })

    it('/model <name> relays claude’s rejection and keeps the old model', async () => {
        const deps = makeDeps({ probeModel: vi.fn(async () => ({ ok: false, message: 'no such model' })) })
        deps.models.set(DM_KEY, 'opus')
        const chat = fakeChat()

        await dispatch(chat, msg('/model bogus'), deps)
        expect(chat.texts.at(-1)).toContain('no such model')
        expect(deps.models.get(DM_KEY)).toBe('opus')
    })

    it('/model default clears the choice without probing', async () => {
        const deps = makeDeps()
        deps.models.set(DM_KEY, 'opus')
        const chat = fakeChat()

        await dispatch(chat, msg('/model default'), deps)
        expect(deps.models.get(DM_KEY)).toBeUndefined()
        expect(deps.probeModel).not.toHaveBeenCalled()
    })

    it('ignores surrounding whitespace on commands', async () => {
        const chat = fakeChat()
        expect(await dispatch(chat, msg('  /new  '), makeDeps())).toBe(true)
    })

    it('treats a message that merely mentions a command as chat', async () => {
        const deps = makeDeps()
        expect(await dispatch(fakeChat(), msg('gimana cara pakai /new ya'), deps)).toBe(false)
        await flush()
        expect(deps.runAgent).toHaveBeenCalled()
    })
})

describe('agent turn', () => {
    it('runs the agent, replies, and remembers the session', async () => {
        const deps = makeDeps()
        const chat = fakeChat()

        await dispatch(chat, msg('halo'), deps)
        await flush()

        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({
            text: expect.stringMatching(/^\[.+WIB\] halo$/), sessionId: null, workspace: '/ws', timeoutMs: 300_000,
        }))
        expect(chat.texts).toEqual(['halo'])
        expect(deps.sessions.get(DM_KEY)).toBe('sess-1')
        expect(chat.presences).toEqual(['composing', 'paused'])
    })

    it('runs a mapped contact in their own workspace', async () => {
        const deps = makeDeps({ config: testConfig({ contactWorkspaces: { '6285647281472': '/ws/mybabygurll' } }) })

        await dispatch(fakeChat({ number: '6285647281472' }), msg('halo'), deps)
        await flush()

        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({ workspace: '/ws/mybabygurll' }))
    })

    it('leaves an unmapped contact in the account workspace', async () => {
        const deps = makeDeps({ config: testConfig({ contactWorkspaces: { '6285647281472': '/ws/mybabygurll' } }) })

        await dispatch(fakeChat(), msg('halo'), deps)
        await flush()

        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({ workspace: '/ws' }))
    })

    it('lets a group route beat a contact mapping', async () => {
        // The same person in the routed group must land in the group workspace,
        // not their private one — otherwise a DM persona leaks into the group.
        const deps = makeDeps({ config: testConfig({
            contactWorkspaces: { '6285647281472': '/ws/mybabygurll' },
            groups: [{ name: 'railway', jid: '12345@g.us', workspaceDir: '/rw',
                       trigger: 'meii', runAs: 'killa-rw', elevated: [], elevatedEnv: {} }],
        }) })

        await dispatch(fakeChat({ jid: '12345@g.us', number: '6285647281472' }), msg('halo'), deps)
        await flush()

        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({ workspace: '/rw' }))
    })

    it('resumes an existing session and passes the chosen model', async () => {
        const deps = makeDeps()
        deps.sessions.remember(DM_KEY, 'sess-9')
        deps.models.set(DM_KEY, 'opus')

        await dispatch(fakeChat(), msg('halo'), deps)
        await flush()

        expect(deps.runAgent).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-9', model: 'opus' }))
    })

    it('serializes turns per chat', async () => {
        const order: string[] = []
        const deps = makeDeps({
            runAgent: vi.fn(async ({ text: stamped }) => {
                const text = stamped.replace(/^\[.*?\] /, '')
                order.push(`start:${text}`)
                await new Promise(r => setTimeout(r, 5))
                order.push(`end:${text}`)
                return { reply: text, sessionId: 's' }
            }),
        })
        const chat = fakeChat()

        await dispatch(chat, msg('satu'), deps)
        await dispatch(chat, msg('dua'), deps)
        await new Promise(r => setTimeout(r, 40))

        expect(order).toEqual(['start:satu', 'end:satu', 'start:dua', 'end:dua'])
    })

    it('survives a chat that cannot show presence', async () => {
        const chat = fakeChat({ presence: async () => { throw new Error('no presence') } })
        const deps = makeDeps()

        await dispatch(chat, msg('halo'), deps)
        await flush()
        expect(chat.texts).toEqual(['halo'])
    })
})

describe('buildPrompt', () => {
    it('stamps the time in front of plain text', () => {
        expect(buildPrompt(msg('halo'), { now: Date.UTC(2026, 8, 16, 12, 5), briefing: [] })).toBe('[Rab 16 Sep 2026, 19:05 WIB] halo')
    })

    it('briefs a fresh session with the recent lines, in order, then the message', () => {
        const p = buildPrompt(msg('lanjut'), { now: 0, briefing: [
            { at: Date.UTC(2026, 8, 16, 11, 0), who: 'user', text: 'aku mau resign' },
            { at: Date.UTC(2026, 8, 16, 11, 1), who: 'agent', text: 'serius sayanggg?' },
        ] })
        expect(p).toContain('sesi baru')
        expect(p).toContain('baca file memori')
        expect(p.indexOf('User: aku mau resign')).toBeLessThan(p.indexOf('Kamu: serius sayanggg?'))
        expect(p.endsWith('] lanjut')).toBe(true)
    })

    it('tells the agent where a downloaded image is', () => {
        const p = buildPrompt({ text: 'lucu kan', hasFile: true, file: { path: '/tmp/a.jpg', kind: 'image' as const, name: 'gambar' } }, ctx)
        expect(p).toContain('lucu kan')
        expect(p).toContain('/tmp/a.jpg')
    })

    it('marks a captionless image', () => {
        expect(buildPrompt({ text: '', hasFile: true, file: { path: '/tmp/a.jpg', kind: 'image' as const, name: 'gambar' } }, ctx)).toContain('(tanpa caption)')
    })

    it('admits a failed download instead of pretending', () => {
        expect(buildPrompt({ text: 'nih', hasFile: true, file: null }, ctx)).toContain('gagal diunduh')
    })

    it('names every attachment when there are several, audio included', () => {
        const p = buildPrompt({ text: 'cek', hasFile: true,
            file: { path: '/m/a.png', kind: 'image', name: 'a.png' },
            moreFiles: [{ path: '/m/b.ogg', kind: 'audio', name: 'b.ogg' }] }, ctx)
        expect(p).toMatch(/cek\n\n\[User mengirim sebuah gambar\. File-nya ada di \/m\/a\.png[^\n]*\]\n\[User mengirim audio "b\.ogg"/)
    })

    it('tells the agent to READ a document, and how', () => {
        // Without the pandoc hint the agent asks the user to retype the file.
        const p = buildPrompt({ text: 'ini makalahnya',
            hasFile: true, file: { path: '/tmp/in-1-makalah.docx', kind: 'document', name: 'makalah.docx' } }, ctx)
        expect(p).toContain('makalah.docx')
        expect(p).toContain('/tmp/in-1-makalah.docx')
        expect(p).toContain('BACA ISINYA')
        expect(p).toContain('pandoc')
    })
})

describe('deliver', () => {
    it('splits a long reply into chunks', async () => {
        const chat = fakeChat()
        await deliver(chat, 'a'.repeat(8000), makeDeps())
        expect(chat.texts).toHaveLength(3)
    })

    it('sends images named by a marker', async () => {
        const chat = fakeChat()
        await deliver(chat, 'nih [[send:/tmp/a.png]]', makeDeps())
        expect(chat.texts).toEqual(['nih'])
        expect(chat.imagesSent).toEqual(['/tmp/a.png'])
    })

    it('sends a docx as a document, not as an image', async () => {
        // The same marker carries both; sent as an image a .docx arrives broken.
        const chat = fakeChat()
        await deliver(chat, 'ini laporannya sayang [[send:/tmp/laprak.docx]]', makeDeps())
        expect(chat.docsSent).toEqual(['/tmp/laprak.docx'])
        expect(chat.imagesSent).toEqual([])
        expect(chat.texts).toEqual(['ini laporannya sayang'])
    })

    it('sorts a mixed batch by kind', async () => {
        const chat = fakeChat()
        await deliver(chat, '[[send:/tmp/a.png]] [[send:/tmp/b.pdf]]', makeDeps())
        expect(chat.imagesSent).toEqual(['/tmp/a.png'])
        expect(chat.docsSent).toEqual(['/tmp/b.pdf'])
    })

    it('says "file" not "gambar" when a document fails', async () => {
        const chat = fakeChat({ sendDocument: async () => { throw new Error('boom') } })
        await deliver(chat, '[[send:/tmp/laprak.docx]]', makeDeps())
        expect(chat.texts.join()).toContain('Gagal mengirim file laprak.docx')
    })

    it('skips an image the agent hallucinated', async () => {
        const chat = fakeChat()
        await deliver(chat, 'nih [[send:/nope.png]]', makeDeps({ fileExists: () => false }))
        expect(chat.imagesSent).toEqual([])
        expect(chat.texts).toEqual(['nih'])
    })

    it('tells the user when an image fails to send', async () => {
        const chat = fakeChat({ sendImage: async () => { throw new Error('too big') } })
        await deliver(chat, '[[send:/tmp/a.png]]', makeDeps())
        expect(chat.texts.at(-1)).toContain('Gagal mengirim gambar a.png')
    })

    it('schedules a reminder marker and confirms it', async () => {
        const deps = makeDeps()
        const chat = fakeChat()

        await deliver(chat, 'okee [[remind:daily 07:00|bangunn]]', deps)

        const saved = deps.reminders.list('628111')
        expect(saved).toHaveLength(1)
        expect(saved[0]!.jid).toBe(chat.jid)
        expect(chat.texts[0]).toBe('okee')
        expect(chat.texts[1]).toContain('Diingetin')
    })

    it('ignores an unparseable reminder spec but still sends the chat text', async () => {
        const logs: string[] = []
        const deps = makeDeps({ log: (_a, m) => logs.push(m) })
        const chat = fakeChat()

        await deliver(chat, 'okee [[remind:besok pagi|bangunn]]', deps)

        expect(deps.reminders.list('628111')).toHaveLength(0)
        expect(chat.texts).toEqual(['okee'])
        expect(logs.join()).toContain('tidak dikenal')
    })

    it('never leaves the user staring at silence', async () => {
        const chat = fakeChat()
        await deliver(chat, '', makeDeps())
        expect(chat.texts).toEqual(['(kosong)'])
    })

    it('says nothing extra when only a reminder was scheduled', async () => {
        const chat = fakeChat()
        await deliver(chat, '[[remind:in 5m|x]]', makeDeps())
        expect(chat.texts).toHaveLength(1)
        expect(chat.texts[0]).toContain('Diingetin')
    })
})

describe('elevated credential', () => {
    const route = {
        name: 'railway', jid: '12345@g.us', workspaceDir: '/rw',
        trigger: 'meii', runAs: 'killa-rw',
        elevated: ['6282113530950'],
        elevatedEnv: { KILLA_DB_USER: 'killa_owner', KILLA_DB_PASS: 'rahasia' },
    }
    const config = testConfig({ groups: [route] })

    it('hands the wider credential to a listed sender', () => {
        expect(elevatedEnvFor(config, { jid: '12345@g.us', number: '6282113530950' }))
            .toEqual({ KILLA_DB_USER: 'killa_owner', KILLA_DB_PASS: 'rahasia' })
    })

    it('gives everyone else nothing — not a narrower one, nothing', () => {
        expect(elevatedEnvFor(config, { jid: '12345@g.us', number: '628999' })).toEqual({})
    })

    it('does not leak into a chat that is not the routed group', () => {
        expect(elevatedEnvFor(config, { jid: '628111@s.whatsapp.net', number: '6282113530950' })).toEqual({})
    })
})

describe('sender line', () => {
    const route = {
        name: 'railway', jid: '12345@g.us', workspaceDir: '/rw',
        trigger: 'meii', runAs: 'killa-rw',
        elevated: ['6282113530950'],
        elevatedEnv: { KILLA_DB_USER: 'killa_owner', KILLA_DB_PASS: 'rahasia' },
    }
    const config = testConfig({ groups: [route] })

    it('names the caller in a group, marking the elevated list', () => {
        expect(senderOf(config, { jid: '12345@g.us', number: '6282113530950' })).toBe('6282113530950 (nomor ber-akses penuh)')
        expect(senderOf(config, { jid: '12345@g.us', number: '628999' })).toBe('628999 (anggota grup)')
    })

    it('says nothing in a DM', () => {
        expect(senderOf(config, { jid: '628111@s.whatsapp.net', number: '628111' })).toBeUndefined()
    })

    it('puts the sender before the message', () => {
        const p = buildPrompt({ text: 'meii cek KA 7' } as any, { now: 0, briefing: [], sender: '628999 (anggota grup)' })
        expect(p).toContain('[Pengirim: 628999 (anggota grup)] meii cek KA 7')
    })
})

describe('per-conversation state', () => {
    it('keeps a DM and a group apart for the same person', () => {
        // The bug this exists to prevent: one number talking to two workspaces
        // shared a session id, and resuming it in the other one failed with
        // "sesi agent bermasalah".
        const dm = chatKey({ jid: '628111@s.whatsapp.net', number: '628111' })
        const group = chatKey({ jid: '12345@g.us', number: '628111' })
        expect(dm).not.toBe(group)
    })

    it('keeps two people in one group apart', () => {
        expect(chatKey({ jid: '12345@g.us', number: '628111' }))
            .not.toBe(chatKey({ jid: '12345@g.us', number: '628222' }))
    })

    it('is stable for the same conversation', () => {
        expect(chatKey({ jid: '12345@g.us', number: '628111' }))
            .toBe(chatKey({ jid: '12345@g.us', number: '628111' }))
    })

    it('files a DM under the phone-number jid whether it arrived on @lid or @s.whatsapp.net', () => {
        expect(chatKey({ jid: '99887766@lid', number: '628111' })).toBe(DM_KEY)
        expect(chatKey({ jid: '628111@s.whatsapp.net', number: '628111' })).toBe(DM_KEY)
        expect(chatKey({ jid: 'http:u1', number: 'http:u1' })).toBe('http:u1#http:u1')
    })

    it('migrates old @lid DM keys once, keeping an existing canonical entry', () => {
        expect(canonicalizeKeys({ '99@lid#628111': 'a', '12@g.us#628111': 'g', 'http:u#http:u': 'h', '628333': 'legacy' }))
            .toEqual({ [DM_KEY]: 'a', '12@g.us#628111': 'g', 'http:u#http:u': 'h', '628333': 'legacy' })
        expect(canonicalizeKeys({ '99@lid#628111': 'old', [DM_KEY]: 'new' })).toEqual({ [DM_KEY]: 'new' })
        expect(canonicalizeKeys({ [DM_KEY]: 'x', '12@g.us#628111': 'g' })).toBeNull()
    })

    it('a LID DM resumes the session started on the PN jid, and replies on the jid it came in on', async () => {
        const deps = makeDeps()
        await dispatch(fakeChat(), msg('satu'), deps)
        await flush()
        const lid = fakeChat({ jid: '99887766@lid' })
        await dispatch(lid, msg('dua'), deps)
        await flush()
        expect(vi.mocked(deps.runAgent).mock.calls.map(c => c[0].sessionId)).toEqual([null, 'sess-1'])
        expect(lid.texts).toEqual(['halo'])
    })
})
