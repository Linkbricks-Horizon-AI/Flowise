import { currentTurnTools } from './legacyTools'
import { setDecisionToolIdentity } from '../decisionTools/config'

it('requires the standalone manual command before binding memory tools, including canonical names behind aliases', () => {
    const manual = ['assign', 'retrieve', 'delete', 'reset'].map((action) => ({
        name: 'vora_tool_operation_' + action + '_personal_memory'
    }))
    const alias = { name: 'aliased' }
    setDecisionToolIdentity(alias, manual[0].name, 'fixture')
    const search = { name: 'vora_tool_knowledge_hub' }
    const tools = Object.freeze([search, ...manual, alias]) as unknown as { name: string }[]
    for (const text of [
        undefined,
        '기억해줘',
        'forget all my memories',
        '请记住这个。',
        'Merk dir das.',
        'user@vmemory.example',
        '@vmemory-other',
        '@vemmory',
        '＠vmemory',
        'VMEMORY'
    ]) {
        expect(currentTurnTools(tools, text)).toEqual([search])
    }
    expect(currentTurnTools(tools, '@vmemory 오늘의 메모')).toBe(tools)
    expect(currentTurnTools(tools, '请帮忙 @vmemory：保存')).toBe(tools)
    expect(currentTurnTools(tools, '@vmemory를 사용해')).toBe(tools)
    expect(currentTurnTools(tools, '@vmemory.')).toBe(tools)
    expect(currentTurnTools(tools, '@vmemory.example')).toEqual([search])
    expect(currentTurnTools(tools, 'next turn')).toEqual([search])
})
