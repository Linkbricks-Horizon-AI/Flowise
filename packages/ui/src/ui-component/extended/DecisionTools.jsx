import { useEffect, useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { Alert, Box, FormControlLabel, Stack, Switch, TextField, Typography } from '@mui/material'
import { StyledButton } from '@/ui-component/button/StyledButton'
import CredentialInputHandler from '@/views/canvas/CredentialInputHandler'
import chatflowsApi from '@/api/chatflows'
import { SET_CHATFLOW } from '@/store/actions'

const DEFAULT_MODEL = 'openai/gpt-6-luna-decisions'
const credentialInput = {
    label: 'Connect Credential',
    name: 'credential',
    type: 'credential',
    credentialNames: ['openRouterApi']
}

const readSettings = (chatflow) => {
    try {
        return JSON.parse(chatflow.apiConfig || '{}')?.decisionTools || {}
    } catch {
        return {}
    }
}

const DecisionTools = () => {
    const dispatch = useDispatch()
    const chatflow = useSelector((state) => state.canvas.chatflow)
    const [enabled, setEnabled] = useState(false)
    const [modelName, setModelName] = useState(DEFAULT_MODEL)
    const [credentialId, setCredentialId] = useState('')
    const [revision, setRevision] = useState(0)
    const [saving, setSaving] = useState(false)
    const [notice, setNotice] = useState(null)
    const stored = readSettings(chatflow)

    useEffect(() => {
        const config = readSettings(chatflow)
        setEnabled(config.enabled === true)
        setModelName(config.modelName || DEFAULT_MODEL)
        setCredentialId(config.credentialId || '')
        setRevision(Number.isSafeInteger(config.revision) ? config.revision : 0)
        // Editing other settings must not reset unsaved input here.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatflow.id, stored.revision])

    const save = async () => {
        setSaving(true)
        setNotice(null)
        try {
            const response = await chatflowsApi.updateDecisionTools(chatflow.id, {
                enabled,
                modelName: modelName.trim(),
                credentialId,
                expectedRevision: revision
            })
            dispatch({ type: SET_CHATFLOW, chatflow: response.data })
            setNotice({ severity: 'success', text: 'Decision Tools configuration saved.' })
        } catch (error) {
            if (error.response?.status === 409) {
                try {
                    const response = await chatflowsApi.getSpecificChatflow(chatflow.id)
                    dispatch({ type: SET_CHATFLOW, chatflow: response.data })
                } catch {
                    /* Keep the current values if reloading fails. */
                }
                setNotice({ severity: 'warning', text: 'The configuration changed elsewhere. Review the latest settings and save again.' })
            } else {
                setNotice({ severity: 'error', text: error.response?.data?.message || 'Unable to save Decision Tools configuration.' })
            }
        } finally {
            setSaving(false)
        }
    }

    return (
        <Stack spacing={3}>
            <FormControlLabel
                control={<Switch checked={enabled} onChange={(event) => setEnabled(event.target.checked)} disabled={saving} />}
                label='Enable Decision Tools'
            />
            {enabled && (
                <>
                    <Box>
                        <Typography sx={{ mb: 1 }}>Connect Credential *</Typography>
                        <CredentialInputHandler
                            key={chatflow.id}
                            data={{ credential: credentialId }}
                            inputParam={credentialInput}
                            onSelect={setCredentialId}
                        />
                    </Box>
                    <TextField
                        fullWidth
                        required
                        label='OpenRouter Model Name'
                        value={modelName}
                        onChange={(event) => setModelName(event.target.value)}
                        disabled={saving}
                        helperText='Enter one OpenRouter Decisions model name.'
                    />
                    <Typography variant='body2' color='text.secondary'>
                        Applies only to this workflow. Enabled personal-folder RAG remains available. Sub-workflows use their own settings.
                    </Typography>
                </>
            )}
            {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}
            <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
                <StyledButton
                    variant='contained'
                    onClick={save}
                    disabled={saving || (enabled && (!modelName.trim() || /[,\s]/.test(modelName.trim()) || !credentialId))}
                >
                    {saving ? 'Saving…' : 'Save'}
                </StyledButton>
            </Box>
        </Stack>
    )
}

export default DecisionTools
