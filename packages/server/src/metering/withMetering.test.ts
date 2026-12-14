import { createMeteringMock } from './testSupport'

const mockMetering = createMeteringMock()
jest.mock('flowise-components', () => ({ metering: mockMetering }))

import { withMetering } from './withMetering'

const NS = 'm:stg'
const base = {
    v: 1,
    client: 'vora',
    step: 'chat:abc',
    attempt: 'att-1',
    user: 'u1',
    date: '2026-12-14',
    feature: 'CHAT',
    mode: 'CHG',
    cap: 'a'.repeat(32),
    child: false,
    ns: NS
}
const saved = { ...process.env }
const enable = () => {
    process.env.ENABLE_METERING = 'true'
    process.env.METERING_STAGE = 'HOLD'
    process.env.METERING_REDIS_URL_STG = 'redis://127.0.0.1:1'
    process.env.METERING_REDIS_URL_PRD = process.env.METERING_REDIS_URL_STG
    process.env.METERING_VORA_KEY_HASH_STG = `sha256:${'a'.repeat(64)}`
    process.env.METERING_VORA_KEY_HASH_PRD = `sha256:${'a'.repeat(64)}`
}

beforeEach(() => {
    jest.clearAllMocks()
    enable()
})
afterAll(() => {
    process.env = { ...saved }
})

describe('FK-R04 metering 칸이 없으면 그대로 실행', () => {
    it('결과를 그대로 돌려주고 설정·ALS 에 손대지 않는다', async () => {
        let inside: unknown = 'unset'
        const fn = jest.fn(async () => {
            inside = mockMetering.getContext()
            return { ok: 1 }
        })
        const out = await withMetering({} as any, fn)
        expect(out).toEqual({ ok: 1 })
        expect(inside).toBeUndefined()
        expect(fn).toHaveBeenCalledTimes(1)
        expect(mockMetering.getConfig).not.toHaveBeenCalled()
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
        expect(mockMetering.getContext()).toBeUndefined()
    })

    it('예외도 그대로 전파', async () => {
        const err = new Error('boom')
        await expect(withMetering({} as any, async () => Promise.reject(err))).rejects.toBe(err)
    })
})

describe('설정이 꺼져 있으면(Z9) metering 칸이 있어도 그대로 실행', () => {
    it('fn 만 호출, 문맥 없음', async () => {
        delete process.env.ENABLE_METERING
        let seen: unknown = 'unset'
        await withMetering({ metering: base } as any, async () => {
            seen = mockMetering.getContext()
        })
        expect(seen).toBeUndefined()
        expect(mockMetering.runWithContext).not.toHaveBeenCalled()
    })
})

describe('문맥 있음', () => {
    it('selfOrigin: 이 요청을 받은 baseURL 의 origin 을 문맥에 넣는다(자식 cap 을 이 서버로만 보내는 기준)', async () => {
        let seen: string | undefined
        await withMetering({ metering: base, baseURL: 'https://flowise.example:8443/path' } as any, async () => {
            seen = mockMetering.getContext().selfOrigin
        })
        expect(seen).toBe('https://flowise.example:8443')
    })

    it('selfOrigin: baseURL 이 없거나 틀리면 비워 둔다(자식 cap 을 어디에도 보내지 않는다)', async () => {
        const seen: unknown[] = []
        for (const baseURL of [undefined, 'not a url'])
            await withMetering({ metering: base, baseURL } as any, async () => {
                seen.push(mockMetering.getContext().selfOrigin)
            })
        expect(seen).toEqual([undefined, undefined])
    })

    it('selfOrigin 은 job 데이터(metering 칸)에 쓰지 않는다', async () => {
        const data = { metering: { ...base }, baseURL: 'https://flowise.example' }
        await withMetering(data as any, async () => undefined)
        expect(data.metering).toEqual(base)
    })

    it('최상위: 실행마다 새 12 hex nonce', async () => {
        const nonces: string[] = []
        for (let i = 0; i < 2; i++)
            await withMetering({ metering: base } as any, async () => {
                nonces.push(mockMetering.getContext().nonce)
            })
        expect(nonces[0]).toMatch(/^[0-9a-f]{12}$/)
        expect(nonces[0]).not.toBe(nonces[1])
    })

    it('자식: 부모 nonce 를 그대로 쓴다', async () => {
        let ctx: any
        await withMetering({ metering: { ...base, child: true, nonce: 'abcdef012345' } } as any, async () => {
            ctx = mockMetering.getContext()
        })
        expect(ctx).toMatchObject({ step: 'chat:abc', nonce: 'abcdef012345', child: true, ns: NS })
    })

    it('실행이 끝나면 문맥이 남지 않는다', async () => {
        await withMetering({ metering: base } as any, async () => undefined)
        expect(mockMetering.getContext()).toBeUndefined()
    })

    it('ns 가 틀린 metering 칸은 무시(fail-open)', async () => {
        let ctx: unknown = 'unset'
        await withMetering({ metering: { ...base, ns: 'bad' } } as any, async () => {
            ctx = mockMetering.getContext()
        })
        expect(ctx).toBeUndefined()
    })
})

describe('W2 자식 요청 서명은 실행 문맥에만 둔다', () => {
    it('이 환경 key 해시로 (ns, step, cap) 서명을 만든다', async () => {
        let inside: any
        await withMetering({ metering: base } as any, async () => {
            inside = mockMetering.getContext()
        })
        expect(inside.sig).toBe(mockMetering.childSig('a'.repeat(64), NS, 'chat:abc', 'a'.repeat(32)))
    })

    it('job 데이터(metering 칸)에는 서명을 싣지 않는다', async () => {
        const data = { metering: { ...base } }
        await withMetering(data as any, async () => undefined)
        expect(data.metering).not.toHaveProperty('sig')
    })
})
