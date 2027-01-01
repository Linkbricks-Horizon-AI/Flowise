import type { Request, Response } from 'express'

const mockGetChatflowById = jest.fn()
const mockConvert = jest.fn()
const mockFindCredential = jest.fn()
const mockCountShared = jest.fn()

jest.mock('flowise-components', () => ({ convertTextToSpeechStream: mockConvert }))
jest.mock('../../database/entities/Credential', () => ({ Credential: class Credential {} }))
jest.mock('../../enterprise/database/entities/EnterpriseEntities', () => ({ WorkspaceShared: class WorkspaceShared {} }))
jest.mock('../../enterprise/services/workspace.service', () => ({ WorkspaceService: class WorkspaceService {} }))
jest.mock('../../enterprise/utils/ControllerServiceUtils', () => ({ getWorkspaceSearchOptions: jest.fn() }))
jest.mock('../../services/chatflows', () => ({ __esModule: true, default: { getChatflowById: mockGetChatflowById } }))
jest.mock('../../services/text-to-speech', () => ({ __esModule: true, default: {} }))
jest.mock('../../utils', () => ({ databaseEntities: {} }))
jest.mock('../../utils/getRunningExpressApp', () => ({
    getRunningExpressApp: () => ({
        AppDataSource: { getRepository: () => ({ findOneBy: mockFindCredential, count: mockCountShared }) },
        abortControllerPool: { add: jest.fn(), remove: jest.fn() }
    })
}))

import textToSpeechController from './index'

const generate = async (body: Record<string, unknown>, activeWorkspaceId?: string) => {
    const res = { headersSent: false, setHeader: jest.fn(), write: jest.fn(), end: jest.fn() }
    const user = activeWorkspaceId ? { activeWorkspaceId } : undefined
    await textToSpeechController.generateTextToSpeech(
        { body: { text: 'hello', ...body }, user } as unknown as Request,
        res as unknown as Response
    )
    return res.write.mock.calls.flat().join('')
}

describe('generateTextToSpeech credential access', () => {
    const body = { provider: 'openai', credentialId: 'cred-1' }

    beforeEach(() => {
        jest.resetAllMocks()
        mockFindCredential.mockImplementation(async ({ id, workspaceId }) =>
            id === 'cred-1' && workspaceId === 'workspace-1' ? { id } : null
        )
        mockCountShared.mockResolvedValue(0)
    })

    it('rejects an anonymous request that names a credential', async () => {
        expect(await generate(body)).toContain('tts_error')
        expect(mockConvert).not.toHaveBeenCalled()
    })

    it.each([
        ['a credential from another workspace', 'cred-1', 'workspace-2'],
        ['an unknown credential', 'missing', 'workspace-1']
    ])('rejects %s', async (_name, credentialId, workspaceId) => {
        expect(await generate({ ...body, credentialId }, workspaceId)).toContain('tts_error')
        expect(mockConvert).not.toHaveBeenCalled()
    })

    it('allows the settings page to test a credential from its own workspace', async () => {
        expect(await generate(body, 'workspace-1')).not.toContain('tts_error')
        expect(mockConvert).toHaveBeenCalledTimes(1)
    })

    it('allows a credential shared with the workspace', async () => {
        mockCountShared.mockResolvedValue(1)
        expect(await generate(body, 'workspace-2')).not.toContain('tts_error')
        expect(mockConvert).toHaveBeenCalledTimes(1)
    })

    it('keeps anonymous speech for public flows on the saved settings, ignoring the body credential', async () => {
        mockGetChatflowById.mockResolvedValue({
            isPublic: true,
            workspaceId: 'workspace-1',
            textToSpeech: JSON.stringify({ openai: { status: true, credentialId: 'saved-cred' } })
        })
        expect(await generate({ ...body, chatflowId: 'flow-1' })).not.toContain('tts_error')
        expect(mockConvert.mock.calls[0][1]).toMatchObject({ credentialId: 'saved-cred' })
    })
})
