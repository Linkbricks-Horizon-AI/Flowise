import { resetConfigState } from './config'
import type { MeteringRuntimeContext } from './context'
import { runWithRecorder } from './langchainScope'
import { createRecorder } from './recorder'
import { admit, closeRedis, lookupChild, recordCall, resetCounters } from './redis'

// FK-U13 (components 쪽): 어떤 실패 경로에서도 비밀(cap·사용자 id·헤더 JSON·키 해시·METERING_CLIENTS·Redis 자격증명)이 로그에 안 남는다.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const HASH = `sha256:${'b'.repeat(64)}`
const CAP = 'f0e1d2c3b4a5968778695a4b3c2d1e0f'
const USER = 'user-secret-123'
const PASSWORD = 's3cretpw'
const CLIENTS = JSON.stringify({ vora: { keyHashes: [HASH], metered: true } })
const HEADER_JSON = JSON.stringify({
    v: 1,
    u: USER,
    s: 'chat:s1',
    a: 'att-1',
    d: '2026-12-14',
    f: 'CHAT',
    p: 'USER',
    fx: '1380',
    m: 1000,
    r: 0,
    k: 'm:stg'
})

const ctx: MeteringRuntimeContext = {
    v: 1,
    client: 'vora',
    step: 'chat:s1',
    attempt: 'att-1',
    nonce: 'abcdef012345',
    user: USER,
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG',
    cap: CAP,
    child: false,
    ns: 'm:stg'
}
const admitArgs = {
    ns: 'm:stg',
    step: 'chat:s1',
    user: USER,
    date: '2026-12-14',
    client: 'vora' as const,
    metered: true,
    mode: 'CHG' as const,
    fx: '1380',
    mult: 1000,
    feature: 'CHAT',
    retry: true,
    cap: CAP
}
const callArgs = {
    ns: 'm:stg',
    step: 'chat:s1',
    attempt: 'att-1.abcdef012345',
    callId: 'call-1',
    costNano: '100',
    status: 'OK' as const,
    model: 'm',
    tokens: '',
    ts: 1
}

const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
let spies: jest.SpyInstance[] = []
const logged = () =>
    spies
        .flatMap((s) => s.mock.calls)
        .map((args) =>
            args
                .map((a: unknown) =>
                    a instanceof Error ? `${a.name}: ${a.message}\n${a.stack ?? ''}` : typeof a === 'string' ? a : JSON.stringify(a)
                )
                .join(' ')
        )
        .join('\n')

const setUrl = (url: string, clients = CLIENTS) => {
    Object.assign(process.env, {
        ENABLE_METERING: 'true',
        METERING_STAGE: 'HOLD',
        METERING_REDIS_URL_STG: url,
        METERING_REDIS_URL_PRD: url,
        METERING_CLIENTS: clients
    })
    resetConfigState()
    closeRedis()
}

beforeEach(() => {
    spies = methods.map((m) => jest.spyOn(console, m).mockImplementation(() => undefined))
    resetCounters()
})
afterEach(() => {
    closeRedis()
    spies.forEach((s) => s.mockRestore())
    for (const k of ['ENABLE_METERING', 'METERING_STAGE', 'METERING_REDIS_URL_STG', 'METERING_REDIS_URL_PRD', 'METERING_CLIENTS'])
        delete process.env[k]
})

const drive = async () => {
    await admit(admitArgs)
    await recordCall(callArgs)
    await lookupChild('m:stg', 'chat:s1', CAP)
    const recorder = createRecorder(ctx)
    await recorder.handleLLMStart({} as never, ['p'], 'run-1', undefined, { invocation_params: { model: 'm' } }, [], {})
    await recorder.handleLLMEnd({ generations: [[{ message: { response_metadata: { usage: { cost: 0.1 } } } }]] } as never, 'run-1')
    await sleep(400)
}

const expectClean = (text: string) => {
    for (const secret of [CAP, USER, HEADER_JSON, CLIENTS, HASH, PASSWORD, 'redis://', 'rediss://']) expect(text).not.toContain(secret)
}

describe('FK-U13: no secrets in logs', () => {
    it('unresolvable host (ENOTFOUND) with credentials in the URL', async () => {
        setUrl(`redis://user:${PASSWORD}@nonexistent-host.invalid:6399`)
        await drive()
        expect(logged()).toContain('ENOTFOUND') // 로그가 실제로 나왔음을 보장 (빈 로그로 통과하지 않게)
        expectClean(logged())
    })

    it('connection refused with credentials in the URL', async () => {
        setUrl(`redis://user:${PASSWORD}@127.0.0.1:6399`)
        await drive()
        expect(logged()).toContain('ECONNREFUSED')
        expectClean(logged())
    })

    it('invalid METERING_CLIENTS (which contains the key hash) is reported without its content', () => {
        setUrl('redis://127.0.0.1:6399', `{"vora":{"keyHashes":["${HASH}"],"metered":"yes"}}`)
        void admit(admitArgs)
        expect(logged()).toContain('METERING_CLIENTS')
        expectClean(logged())
        setUrl('redis://127.0.0.1:6399', `${CLIENTS}garbage`)
        void admit(admitArgs)
        expectClean(logged())
    })

    it('missing global LangChain ALS warning carries no execution data', async () => {
        setUrl(`redis://user:${PASSWORD}@127.0.0.1:6399`)
        await runWithRecorder({ ...ctx }, async () => 1)
        expect(logged()).toContain('AsyncLocalStorage')
        expectClean(logged())
    })
})
