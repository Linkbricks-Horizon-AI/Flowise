/** @jest-environment jsdom */
import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { Provider } from 'react-redux'
import { createStore } from 'redux'
import chatflowsApi from '@/api/chatflows'
import { SET_CHATFLOW } from '@/store/actions'
import IntelligentMemory from './IntelligentMemory'

jest.mock('@/api/chatflows', () => ({ __esModule: true, default: { updateIntelligentMemory: jest.fn(), getSpecificChatflow: jest.fn() } }))

const initial = { id: 'flow', flowData: 'unsaved', apiConfig: '{}' }
const row = (data, revision) => ({ id: 'flow', apiConfig: JSON.stringify({ intelligentMemory: { ...data, version: 1, revision } }) })
const click = (name) => fireEvent.click(screen.getByRole('button', { name }))
const toggle = (name) => screen.getByRole('checkbox', { name })

function setup() {
    const store = createStore((state = { canvas: { chatflow: initial } }, action) =>
        action.type === SET_CHATFLOW ? { canvas: { chatflow: action.chatflow } } : state
    )
    const open = () =>
        render(
            <Provider store={store}>
                <IntelligentMemory />
            </Provider>
        )
    return { store, open }
}

beforeEach(() => {
    global.React = React
    jest.clearAllMocks()
    chatflowsApi.updateIntelligentMemory.mockImplementation(async (_, body) => ({ data: row(body, body.expectedRevision + 1) }))
})
afterEach(() => {
    delete global.React
})

test('defaults off, supports all on, individual stages, master off and reopen without losing the canvas', async () => {
    const { store, open } = setup()
    const view = open()
    expect(toggle(/Enable Intelligent/).checked).toBe(false)
    expect(toggle(/Session summary/).disabled).toBe(true)
    click('Enable all stages')
    expect(toggle(/Observe only/).checked).toBe(false)
    expect(toggle(/Long-term/).checked).toBe(true)
    expect(toggle(/Adaptive memory/).checked).toBe(true)
    fireEvent.click(toggle(/Session summary/))
    click('Save')
    await screen.findByText(/saved for new requests/)
    expect(chatflowsApi.updateIntelligentMemory).toHaveBeenCalledWith(
        'flow',
        expect.objectContaining({
            enabled: true,
            stage1: true,
            stage2: false,
            stage3: true,
            stage4: true,
            observe: false,
            expectedRevision: 0
        })
    )
    expect(store.getState().canvas.chatflow.flowData).toBe('unsaved')
    click('Disable all')
    click('Save')
    await screen.findByText(/saved for new requests/)
    expect(chatflowsApi.updateIntelligentMemory).toHaveBeenLastCalledWith(
        'flow',
        expect.objectContaining({ enabled: false, expectedRevision: 1 })
    )
    view.unmount()
    open()
    expect(toggle(/Enable Intelligent/).checked).toBe(false)
    fireEvent.click(toggle(/Enable Intelligent/))
    expect(toggle(/History optimization/).checked).toBe(true)
    expect(toggle(/Session summary/).checked).toBe(false)
    expect(toggle(/Long-term/).checked).toBe(true)
    expect(toggle(/Adaptive memory/).checked).toBe(true)
})

test('checks limits and refreshes conflicting settings without overwriting the saved version', async () => {
    const { open } = setup()
    open()
    fireEvent.click(toggle(/Enable Intelligent/))
    expect(toggle(/Observe only/).checked).toBe(true)
    fireEvent.click(toggle(/History optimization/))
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true)
    fireEvent.click(toggle(/Session summary/))
    const recent = screen.getByRole('spinbutton', { name: 'Recent turns' })
    fireEvent.change(recent, { target: { value: '1' } })
    expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true)
    fireEvent.change(recent, { target: { value: '4' } })
    chatflowsApi.updateIntelligentMemory.mockRejectedValueOnce({ response: { status: 409, data: { message: 'Reload settings' } } })
    chatflowsApi.getSpecificChatflow.mockResolvedValueOnce({ data: row({ enabled: false }, 7) })
    click('Save')
    await screen.findByText('Reload settings')
    await waitFor(() => expect(toggle(/Enable Intelligent/).checked).toBe(false))
    expect(chatflowsApi.updateIntelligentMemory).toHaveBeenCalledTimes(1)
})

test('fast recall defaults to 48, accepts only 8–128 whole facts and survives save and reopen', async () => {
    const { open } = setup()
    const view = open()
    const field = () => screen.getByRole('spinbutton', { name: 'Fast recall limit' })
    expect(screen.queryByRole('spinbutton', { name: 'Fast recall limit' })).toBeNull()
    click('Enable all stages')
    expect(field().value).toBe('48')
    for (const value of ['', '7', '128.1', '129']) {
        fireEvent.change(field(), { target: { value } })
        expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true)
    }
    fireEvent.change(field(), { target: { value: '96' } })
    click('Save')
    await screen.findByText(/saved for new requests/)
    expect(chatflowsApi.updateIntelligentMemory).toHaveBeenCalledWith(
        'flow',
        expect.objectContaining({ quickRecallLimit: 96, stage4: true, observe: false })
    )
    view.unmount()
    open()
    expect(field().value).toBe('96')
})
