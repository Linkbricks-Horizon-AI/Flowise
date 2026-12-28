import { useEffect, useState } from 'react'
import { useDispatch, useSelector, useStore } from 'react-redux'
import { Alert, Box, Button, Chip, Divider, FormControlLabel, Stack, Switch, TextField, Typography } from '@mui/material'
import { StyledButton } from '@/ui-component/button/StyledButton'
import chatflowsApi from '@/api/chatflows'
import { SET_CHATFLOW } from '@/store/actions'

const stages = [
    ['stage1', '1. History optimization', 'Compact eligible consecutive repeats. Keep recent turns and the original Redis history.'],
    ['stage2', '2. Session summary', 'Select relevant excerpts from older replies in this session. No extra model calls.'],
    [
        'stage3',
        '3. Long-term preferences',
        'Use explicitly saved writing preferences across private VORA chats. Requires a verified user and the same Upstash connection.'
    ],
    [
        'stage4',
        '4. Adaptive memory',
        'Remember personal facts, relationships, projects and preferences in verified private MAIN chats. Eligible statements can be analyzed by an external model.'
    ]
]

function settings(flow) {
    let value
    try {
        value = JSON.parse(flow.apiConfig || '{}')?.intelligentMemory
    } catch {
        value = undefined
    }
    return {
        enabled: value?.enabled === true,
        stage1: value?.stage1 ?? true,
        stage2: value?.stage2 ?? false,
        stage3: value?.stage3 ?? false,
        stage4: value?.stage4 ?? false,
        observe: value?.observe ?? true,
        quickRecallLimit: value?.quickRecallLimit ?? 48,
        recentTurns: value?.recentTurns ?? 6,
        minTokens: value?.minTokens ?? 8192,
        expectedRevision: value?.revision ?? 0
    }
}

export default function IntelligentMemory() {
    const flow = useSelector((s) => s.canvas.chatflow)
    const dispatch = useDispatch()
    const store = useStore()
    const apply = (value) => {
        const current = store.getState().canvas.chatflow
        if (current?.id !== value?.id) return false
        // A settings save must not replace unsaved graph changes or a different open canvas.
        dispatch({ type: SET_CHATFLOW, chatflow: { ...current, apiConfig: value.apiConfig } })
        setDraft(settings(value))
        return true
    }
    const [draft, setDraft] = useState(() => settings(flow))
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const revision = settings(flow).expectedRevision
    useEffect(() => setNotice(null), [flow.id])
    useEffect(() => {
        setDraft(settings(flow))
        // Keep local edits when an unrelated section is saved.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [flow.id, revision])
    const patch = (values) => {
        setNotice(null)
        setDraft((d) => ({ ...d, ...values }))
    }
    const active = stages.filter(([key]) => draft[key]).length
    const invalid =
        draft.enabled &&
        (!active ||
            (draft.stage4 &&
                (!Number.isInteger(+draft.quickRecallLimit) || +draft.quickRecallLimit < 8 || +draft.quickRecallLimit > 128)) ||
            !Number.isInteger(+draft.recentTurns) ||
            +draft.recentTurns < 2 ||
            +draft.recentTurns > 24 ||
            !Number.isInteger(+draft.minTokens) ||
            +draft.minTokens < 512 ||
            +draft.minTokens > 65536)
    const save = async () => {
        setBusy(true)
        try {
            const next = draft.enabled
                ? {
                      ...draft,
                      quickRecallLimit: draft.stage4 ? +draft.quickRecallLimit : settings(flow).quickRecallLimit,
                      recentTurns: +draft.recentTurns,
                      minTokens: +draft.minTokens
                  }
                : { ...settings(flow), enabled: false }
            const res = await chatflowsApi.updateIntelligentMemory(flow.id, next)
            if (!apply(res.data)) return
            setNotice({ severity: 'success', text: 'Memory settings saved for new requests.' })
        } catch (e) {
            if (e.response?.status === 409) {
                try {
                    const fresh = await chatflowsApi.getSpecificChatflow(flow.id)
                    if (!apply(fresh.data)) return
                } catch {
                    // Leave the previous revision in place. It cannot overwrite a newer save.
                }
            }
            setNotice({ severity: 'error', text: e.response?.data?.message || 'Unable to save settings. Reload and try again.' })
        } finally {
            setBusy(false)
        }
    }
    return (
        <Stack spacing={2}>
            <Stack direction='row' alignItems='center' justifyContent='space-between'>
                <FormControlLabel
                    label='Enable Intelligent Memory'
                    control={<Switch checked={draft.enabled} disabled={busy} onChange={(e) => patch({ enabled: e.target.checked })} />}
                />
                <Chip size='small' label={!draft.enabled ? 'Off' : draft.observe ? 'Observe only' : `${active} of 4 enabled`} />
            </Stack>
            <Typography variant='body2' color='text.secondary'>
                Uses the Upstash memory connected to this chatflow. Turning it off keeps saved settings and bypasses all stages.
            </Typography>
            <Stack direction='row' spacing={1}>
                <Button
                    size='small'
                    variant='outlined'
                    disabled={busy}
                    onClick={() => patch({ enabled: true, stage1: true, stage2: true, stage3: true, stage4: true, observe: false })}
                >
                    Enable all stages
                </Button>
                <Button size='small' disabled={busy} onClick={() => patch({ enabled: false })}>
                    Disable all
                </Button>
            </Stack>
            {draft.enabled && !draft.observe && (
                <Alert severity='info'>
                    Applies to signed private VORA chats only. Configure the same VORA_MEMORY_SIGNING_SECRET on VORA, Flowise Web and
                    Worker. Other requests keep their original history.
                </Alert>
            )}
            <Divider />
            {stages.map(([key, label, help]) => (
                <Box key={key}>
                    <FormControlLabel
                        label={label}
                        control={
                            <Switch
                                checked={draft.enabled && draft[key]}
                                disabled={busy || !draft.enabled}
                                onChange={(e) => patch({ [key]: e.target.checked })}
                            />
                        }
                    />
                    <Typography variant='body2' color='text.secondary'>
                        {help}
                    </Typography>
                </Box>
            ))}
            {draft.enabled && draft.stage4 && (
                <Stack spacing={1.5}>
                    <TextField
                        type='number'
                        label='Fast recall limit'
                        inputProps={{ min: 8, max: 128, step: 1 }}
                        helperText='8–128 facts per user across private MAIN chats. Default 48. This does not limit total Vector storage or change the answer context budget.'
                        disabled={busy}
                        value={draft.quickRecallLimit}
                        onChange={(e) => patch({ quickRecallLimit: e.target.value })}
                    />
                    <Alert severity='info'>
                        An external model may analyze eligible messages up to 1,024 characters. Above 384 characters, only first-person
                        statements are sent. Saved facts stay in Vector while the account is active, even after chat history expires. Use
                        “Forget my best friend” or “Forget all memories” to remove facts. Inferred writing preferences need three examples
                        in two chats.
                    </Alert>
                </Stack>
            )}
            {draft.enabled && draft.stage3 && (
                <Alert severity='info'>
                    Stores one explicit response preference for up to 30 days. A later preference replaces it. Say “Forget my response
                    style” to clear it. Changing only stage 4 preserves this preference.
                </Alert>
            )}
            <Divider />
            <FormControlLabel
                label='Observe only'
                control={
                    <Switch
                        checked={draft.enabled && draft.observe}
                        disabled={busy || !draft.enabled}
                        onChange={(e) => patch({ observe: e.target.checked })}
                    />
                }
            />
            {draft.enabled && draft.observe && (
                <Alert severity='info'>Preview eligibility in diagnostic logs. No prompt changes or saved preferences.</Alert>
            )}
            <Stack spacing={2} direction='row'>
                <TextField
                    fullWidth
                    type='number'
                    label='Recent turns'
                    helperText='2–24, kept verbatim'
                    inputProps={{ min: 2, max: 24 }}
                    disabled={busy || !draft.enabled}
                    value={draft.recentTurns}
                    onChange={(e) => patch({ recentTurns: e.target.value })}
                />
                <TextField
                    fullWidth
                    type='number'
                    label='History threshold'
                    helperText='512–65,536 estimated tokens'
                    inputProps={{ min: 512, max: 65536 }}
                    disabled={busy || !draft.enabled}
                    value={draft.minTokens}
                    onChange={(e) => patch({ minTokens: e.target.value })}
                />
            </Stack>
            {invalid && <Alert severity='warning'>Select a stage and check the memory limits.</Alert>}
            {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
            <Box>
                <StyledButton variant='contained' disabled={busy || !!invalid} onClick={save}>
                    {busy ? 'Saving…' : 'Save'}
                </StyledButton>
            </Box>
        </Stack>
    )
}
