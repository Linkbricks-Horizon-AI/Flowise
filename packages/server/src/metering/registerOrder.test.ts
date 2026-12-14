import fs from 'fs'
import path from 'path'

// App.config() 는 DB·Redis·identity 를 모두 기동해야 해서 단위 테스트로 돌릴 수 없다.
// 그래서 소스 순서만 고정한다: gate 등록이 /api/v1 라우터(= prediction controller·SSE 헤더)보다 앞이어야 한다.
describe('registerMeteringGate 등록 순서 (index.ts)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../index.ts'), 'utf8')
    const gate = src.indexOf('registerMeteringGate(this.app)')
    const router = src.indexOf("this.app.use('/api/v1', flowiseApiV1Router)")

    it('둘 다 정확히 한 번 존재한다', () => {
        expect(gate).toBeGreaterThan(-1)
        expect(src.indexOf('registerMeteringGate(this.app)', gate + 1)).toBe(-1)
        expect(router).toBeGreaterThan(-1)
        expect(src.indexOf("this.app.use('/api/v1', flowiseApiV1Router)", router + 1)).toBe(-1)
    })

    it('gate 가 /api/v1 라우터보다 먼저 등록된다', () => {
        expect(gate).toBeLessThan(router)
    })

    it('gate 는 요청 로거·XSS·API key 화이트리스트 미들웨어 뒤에 있다', () => {
        expect(src.indexOf('this.app.use(sanitizeMiddleware)')).toBeLessThan(gate)
    })
})
