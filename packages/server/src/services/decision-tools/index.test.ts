jest.mock('../../utils', () => ({ decryptCredentialData: jest.fn(async () => ({ openRouterApiKey: 'one,two' })) }))
jest.mock('flowise-components', () => require('../../../../components/src/decisionTools/config'))

import { decisionToolsRunOptions, getDecisionCredential, mutateApiConfig, preserveDecisionTools, updateDecisionTools } from './index'
import { ChatFlow } from '../../database/entities/ChatFlow'
import { Credential } from '../../database/entities/Credential'
import { decryptCredentialData } from '../../utils'

const settings = { version: 1, enabled: true, modelName: 'vendor/free-text-model', credentialId: 'credential', revision: 1 }
const flow = (decisionTools: any = settings) => ({
    id: 'flow',
    workspaceId: 'workspace',
    apiConfig: JSON.stringify({ decisionTools, rateLimit: { status: false } })
})

function database(initial = flow()) {
    let row: any = { ...initial }
    let pending: any
    let expected: any
    let races = 0
    const qb: any = {
        update: jest.fn(() => qb),
        set: jest.fn((value) => {
            pending = value
            return qb
        }),
        where: jest.fn((value) => {
            expected = value
            return qb
        }),
        execute: jest.fn(async () => {
            if (races-- > 0) {
                row.apiConfig = JSON.stringify({ ...JSON.parse(row.apiConfig), concurrent: true })
                return { affected: 0 }
            }
            if (expected.apiConfig !== row.apiConfig) return { affected: 0 }
            row = { ...row, ...pending }
            return { affected: 1 }
        })
    }
    const flows = {
        findOneBy: jest.fn(async (where) => (where.id === row.id && where.workspaceId === row.workspaceId ? { ...row } : null)),
        createQueryBuilder: () => qb
    }
    const credentials = {
        findOneBy: jest.fn(async (_where: any) => ({
            id: 'credential',
            workspaceId: 'workspace',
            credentialName: 'openRouterApi',
            encryptedData: 'encrypted'
        }))
    }
    const shares = { findOneBy: jest.fn(async (_where: any): Promise<any> => null) }
    const getRepository = jest.fn((entity) => (entity === ChatFlow ? flows : entity === Credential ? credentials : shares))
    return {
        source: { getRepository } as any,
        flows,
        credentials,
        shares,
        getRepository,
        qb,
        row: () => row,
        replace: (value: any) => {
            row = value
        },
        race: () => {
            races = 1
        }
    }
}

beforeEach(() => jest.clearAllMocks())

test.each([undefined, false, 'true'])('OFF/unset %p avoids all extra database and credential work', (enabled) => {
    const db = database()
    const accepted = flow({ ...settings, enabled }) as ChatFlow
    expect(decisionToolsRunOptions(db.source, accepted, { overrideConfig: { decisionTools: settings } })).toEqual({})
    expect(db.getRepository).not.toHaveBeenCalled()
    expect(decryptCredentialData).not.toHaveBeenCalled()
})

test('pending ON snapshot is bypassed after OFF or a revision change', async () => {
    for (const changed of [
        { ...settings, enabled: false, revision: 2 },
        { ...settings, revision: 2 }
    ]) {
        const db = database()
        const opts = decisionToolsRunOptions(db.source, flow() as ChatFlow, { chatId: 'provided-session' })
        db.replace(flow(changed))
        expect(await opts.decisionTools!.loadApiKeys()).toBeUndefined()
        expect(db.credentials.findOneBy).not.toHaveBeenCalled()
    }
    expect(decryptCredentialData).not.toHaveBeenCalled()
})

test('trusted accepted config and explicit session survive queue execution; client settings are ignored', async () => {
    const db = database()
    const controller = new AbortController()
    const opts = decisionToolsRunOptions(
        db.source,
        flow() as ChatFlow,
        { overrideConfig: { sessionId: 'session', decisionTools: { credentialId: 'attacker' } } },
        controller
    )
    expect(opts.decisionTools!.config).toEqual(settings)
    expect(opts.decisionTools!.signal).toBe(controller.signal)
    expect(opts.decisionTools!.sessionId).toBe('session')
    expect(await opts.decisionTools!.loadApiKeys()).toBe('one,two')
    expect(decisionToolsRunOptions(db.source, flow() as ChatFlow, {}).decisionTools!.sessionId).toBeUndefined()
})

test('workspace access and credential type are checked before decryption', async () => {
    const db = database()
    db.credentials.findOneBy.mockResolvedValue(null as any)
    expect(await getDecisionCredential(db.source, 'foreign', 'workspace')).toBeUndefined()
    expect(db.credentials.findOneBy).toHaveBeenCalledTimes(1)
    db.shares.findOneBy.mockResolvedValue({ itemType: 'credential' })
    db.credentials.findOneBy.mockImplementation(async (where) =>
        where.workspaceId ? (null as any) : ({ credentialName: 'openRouterApi' } as any)
    )
    expect(await getDecisionCredential(db.source, 'shared', 'workspace')).toBeDefined()
    db.credentials.findOneBy.mockResolvedValue({ credentialName: 'openAIApi' } as any)
    expect(await getDecisionCredential(db.source, 'wrong-type', 'workspace')).toBeUndefined()
})

test('free-text model ON save preserves other apiConfig fields and increments revision', async () => {
    const db = database()
    const result = await updateDecisionTools(db.source, 'flow', 'workspace', {
        enabled: true,
        expectedRevision: 1,
        modelName: ' future/model-v9 ',
        credentialId: 'credential'
    })
    expect(JSON.parse(result.apiConfig!)).toEqual({
        rateLimit: { status: false },
        decisionTools: { ...settings, modelName: 'future/model-v9', revision: 2 }
    })
    expect(decryptCredentialData).not.toHaveBeenCalled()
})

test('OFF save is allowed with a deleted credential and blank input fields', async () => {
    const db = database()
    db.credentials.findOneBy.mockResolvedValue(null as any)
    const result = await updateDecisionTools(db.source, 'flow', 'workspace', {
        enabled: false,
        expectedRevision: 1,
        credentialId: '',
        modelName: ''
    })
    expect(JSON.parse(result.apiConfig!).decisionTools).toEqual({ ...settings, enabled: false, revision: 2 })
    expect(db.credentials.findOneBy).not.toHaveBeenCalled()
})

test('stale settings save conflicts instead of overwriting a newer OFF value', async () => {
    const db = database(flow({ ...settings, enabled: false, revision: 2 }))
    await expect(
        updateDecisionTools(db.source, 'flow', 'workspace', {
            enabled: true,
            expectedRevision: 1,
            modelName: settings.modelName,
            credentialId: settings.credentialId
        })
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(db.qb.execute).not.toHaveBeenCalled()
})

test('concurrent normal apiConfig update retries CAS and preserves latest protected state', async () => {
    const db = database(flow({ ...settings, enabled: false, revision: 2 }))
    db.race()
    const result = await mutateApiConfig(db.source, 'flow', 'workspace', (current) =>
        preserveDecisionTools(current, { rateLimit: { status: true }, decisionTools: settings })
    )
    const parsed = JSON.parse(result.apiConfig!)
    expect(parsed.decisionTools).toEqual({ ...settings, enabled: false, revision: 2 })
    expect(parsed.rateLimit).toEqual({ status: true })
    expect(db.qb.execute).toHaveBeenCalledTimes(2)
})

test('a normal apiConfig save cannot enable Decision Tools for the first time', () => {
    expect(preserveDecisionTools({}, { decisionTools: settings, rateLimit: {} })).toEqual({ rateLimit: {} })
})

test('workflow configuration lookup is scoped and cannot inherit a parent setting', async () => {
    const db = database()
    await expect(updateDecisionTools(db.source, 'other-flow', 'workspace', { enabled: false, expectedRevision: 0 })).rejects.toMatchObject({
        statusCode: 404
    })
    const child = { id: 'child', workspaceId: 'workspace', apiConfig: '{}' } as ChatFlow
    expect(decisionToolsRunOptions(db.source, child, { overrideConfig: { decisionTools: settings } })).toEqual({})
})
