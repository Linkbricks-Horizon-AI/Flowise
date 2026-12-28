// 테스트 전용: flowise-components 의 metering 을 소스에서 직접 불러와 spy 가능한 객체로 만든다.
// (components dist 는 jest 에서 무겁고, TS re-export getter 는 spyOn 이 안 된다.)
export function createMeteringMock() {
    const real = require('../../../components/src/metering')
    return {
        ...real,
        getConfig: jest.fn(real.getConfig),
        admit: jest.fn(real.admit),
        lookupChild: jest.fn(real.lookupChild),
        recordCall: jest.fn(real.recordCall),
        pushExternalEvent: jest.fn(real.pushExternalEvent),
        incrCounter: jest.fn(real.incrCounter),
        runWithContext: jest.fn(real.runWithContext),
        // 시작 시 실제 연결을 열지 않는다 — 호출 여부만 확인한다.
        warmUp: jest.fn()
    }
}
