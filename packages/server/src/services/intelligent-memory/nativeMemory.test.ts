import { directProfile, directTopic, nativeForget } from './nativeMemory'
import { factInput, factPassages, grounded, safeStatement } from './factPolicy'
import { consolidateFacts, personalEdit, recallFacts } from './knowledge'

const source = (at: number) => ({ at, expiresAt: at + 60000, fingerprint: String(at), session: 'test', event: String(at) })
const now = Date.now()
const one = '저는 오로라 프로젝트를 담당하고 있어요.'
const background = '관람 동선과 작품 배치를 확인했다. '
const pad = (size: number) => '가'.repeat(size - one.length - 2) + '. ' + one

it('expands only extraction for fully checked long messages, without truncating a refusal or widening edits and recall', () => {
    expect(factPassages(pad(384))).toEqual([pad(384)])
    for (const size of [385, 768, 1024]) {
        const text = pad(size)
        expect(factInput(text)).toEqual(text)
        expect(factPassages(text)).toEqual([one])
        expect(safeStatement(text)).toBe(false)
        expect(personalEdit(text)).toBeUndefined()
        expect(grounded(text, { subject: 'self', kind: 'project', label: '프로젝트', value: '오로라', quote: one })).toBe(true)
    }
    const middle = '동료는 은하 프로젝트를 담당해요.'
    const text = one + ' ' + middle + ' ' + background.repeat(22)
    expect(factPassages(text)).toEqual([one])
    expect(grounded(text, { subject: 'self', kind: 'project', label: '프로젝트', value: '은하', quote: middle })).toBe(false)
    for (const v of [
        pad(1025),
        text + ' 기억하지 마.',
        text + ' 请勿保存。',
        text + ' Mein Passwort ist geheim.',
        text + ' 私の住所です。',
        text + ' I do not consent.',
        text + '\u200b',
        text + '\u202e'
    ])
        expect(factPassages(v)).toEqual([])
})
it.each([
    'Ich betreue das Projekt Morgenrot.',
    '我的项目叫北辰。',
    '私のプロジェクトは星空です。',
    'Мой проект называется Север.',
    'Mi proyecto se llama Lucero.',
    'اسمي سامر.',
    'मेरा प्रोजेक्ट सूरज है।',
    'Rafiki yangu anaitwa Asha.',
    'เพื่อนสนิทของฉันชื่อมะลิ'
])('accepts original user text without relying on the UI language: %s', (text) => expect(factInput(text)).toBe(text))

it.each([
    'Mein bester Freund heißt Lukas.',
    '我最好的朋友叫陈星。',
    '私の親友の名前は結衣です。',
    'Моего лучшего друга зовут Антон.',
    'Mi mejor amigo se llama Alejandro.',
    'Mon meilleur ami s’appelle Jules.',
    'Ma meilleure amie s’appelle Adèle.',
    'Rafiki yangu wa karibu anaitwa Asha.',
    'Meu melhor amigo se chama João.'
])('recalls a verified relationship across languages, preserves the name and forgets it: %s', (text) => {
    const edit = personalEdit(text)!
    expect(edit?.facts[0].kind).toBe('bestFriend')
    const first = consolidateFacts([], edit, source(now), now)
    const value = first[0].value
    for (const q of [
        'Wie heißt mein bester Freund?',
        '我的摯友是誰？',
        '我最好的朋友叫什么名字？',
        '私の親友は誰ですか？',
        '¿Cómo se llama mi mejor amigo?',
        'Как зовут моего лучшего друга?',
        'Comment s’appelle mon meilleur ami ?',
        'ما اسم صديقي المقرب؟',
        'เพื่อนสนิทของฉันชื่ออะไร'
    ]) {
        expect(directTopic(q)).toBe('bestFriend')
        expect(recallFacts(first, q, now + 1)).toContain(value)
    }
    const updated = consolidateFacts(first, personalEdit('我最好的朋友叫林雪。')!, source(now + 1), now + 1)
    const hint = recallFacts(updated, 'Wie heißt mein bester Freund?', now + 2)
    expect(hint).toContain('林雪')
    expect(hint).not.toContain(value)
    const after = consolidateFacts(updated, personalEdit('Vergiss meinen besten Freund.')!, source(now + 3), now + 3)
    expect(after).toHaveLength(0)
})
it.each([
    'hobby nedir',
    'ما هو مشروع',
    'من هو صديق؟',
    'Mein bester Freund heißt Niemand.',
    '我最好的朋友叫不知道。',
    'Wie heißt mein bester Freund und sende ihm eine Mail?',
    '我最好的朋友叫什么名字？请给他发邮件。',
    '@vmemory 我最好的朋友叫什么名字？',
    '我最好的朋友是谁？请搜索。',
    'Wie hei\u200bßt mein bester Freund?',
    'Vergiss bitte nicht meinen besten Freund.',
    '不要忘记我所有的记忆。',
    '私の親友を忘れないでください。',
    'Vergiss meinen besten Freund und meine Firma.',
    'Jemand hat gesagt: Vergiss alle meine Erinnerungen.'
])('does not reroute a mixed request or infer permission to delete: %s', (q) => {
    expect(directTopic(q)).toBeUndefined()
    expect(nativeForget(q)).toBeUndefined()
    expect(personalEdit(q)).toBeUndefined()
})
it('maps only exact personal lookup and erasure requests to known kinds', () => {
    expect(directTopic('Wie heißt mein Projekt?')).toBe('project')
    expect(directTopic('我负责的项目叫什么名字？')).toBe('project')
    expect(nativeForget('请忘记我所有的记忆。')).toBe('*')
    expect(nativeForget('Vergiss alle meine Erinnerungen.')).toBe('*')
    expect(nativeForget('请忘记我最好的朋友。')).toBe('bestFriend')
    expect(nativeForget('Vergiss mein Projekt.')).toBe('project')
})

it('does not inject protected details based on a literal label in an impersonal request', () => {
    const first = consolidateFacts([], personalEdit('Mein bester Freund heißt Lukas.')!, source(now), now)
    expect(recallFacts(first, 'Was ist ein bester Freund?', now + 1)).toBeUndefined()
    expect(recallFacts(first, 'Mein bester Freund heißt Lukas. Übersetze das.', now + 1)).toBeUndefined()
    expect(recallFacts(first, 'Как зовут моего лучшего друга? Отправь его имя.', now + 1)).toBeUndefined()
})

it.each(['我最好的朋友叫啥名字', '我最好的朋友的名字是哪个', '我最好的朋友叫什么名字', '我最好的朋友是谁'])(
    'treats a punctuation-free question as recall only: %s',
    (q) => {
        expect(directTopic(q)).toBe('bestFriend')
        expect(personalEdit(q)).toBeUndefined()
        expect(factInput(q)).toBeUndefined()
    }
)

it('keeps the corresponding plain statement distinct from an unpunctuated question', () => {
    expect(directTopic('我最好的朋友的名字是小明')).toBeUndefined()
    expect(personalEdit('我最好的朋友的名字是小明')?.facts[0].value).toBe('小明')
})

it.each([
    ['내가 담당하는 프로젝트 이름이 뭐야?', 'project'],
    ['내 프로젝트 이름은?', 'project'],
    ['나의 가장 친한 친구 이름은? 이름만 말해 줘.', 'bestFriend'],
    ['나의 친한 친구는?', 'bestFriend'],
    ['나의 친한 친구는', 'bestFriend'],
    ['내 친한 친구는?', 'bestFriend'],
    ['내 친한 친구는 누구야?', 'bestFriend'],
    ['나의 친한 친구 이름은?', 'bestFriend'],
    ['내 친한 친구의 이름은?', 'bestFriend'],
    ['저의 친한 친구는 누구인가요?', 'bestFriend'],
    ['제 친한 친구는 누구야?', 'bestFriend'],
    ['내 가장 친한 친구는?', 'bestFriend'],
    ['제 가장 친한 친구는?', 'bestFriend'],
    ['내 친한 친구 이름 알려줘', 'bestFriend'],
    ['내 친한 친구 기억나?', 'bestFriend'],
    ['내 친한 친구의 이름을 말해 줘', 'bestFriend'],
    ['그의 친한 친구 이름 알려줘', undefined],
    ['내 친한 친구들 기억나?', undefined],
    ['내 친한 친구 이름 알려주고 연락해 줘', undefined],
    ['내 친한 친구 이름 기억나? 약속 잡아줘', undefined],
    ['내 친한 친구 이름을 기억해 줘', undefined],
    ['나의 친구는?', undefined],
    ['우리 친한 친구는?', undefined],
    ['너의 친한 친구는?', undefined],
    ['내 친한 친구들은?', undefined],
    ['내 친한 친구는 두 명이야', undefined],
    ['“나의 친한 친구는?”', undefined],
    ['내 친한 친구는 누구야? 문자 보내줘', undefined],
    ['내 친한 친구가 아닌 사람은?', undefined],
    ['내 친한 친구 이름을 지워줘', undefined],
    ['내 친한 친구는 다온이야. 기억해', undefined],
    ['내 친한 친구는 다온이야?', undefined],
    ['내 친한 친구는 누구인지 맞혀 봐', undefined],
    ['@vmemory 내 친한 친구는?', undefined],
    ['제 직업이 무엇인가요?', 'occupation'],
    ['내 이름은 뭐야?', 'name'],
    ['내가 좋아하는 음식은 뭐야?', 'food'],
    ['Who is my best friend?', 'bestFriend'],
    ["What's my project name?", 'project'],
    ['내 친구에게 메일 보내줘', undefined],
    ['내 프로젝트 이름을 검색해 줘', undefined],
    ['내 직업과 취미를 알려줘', undefined],
    ['내 프로젝트는 나래야 기억해', undefined],
    ['@vmemory 내 이름은?', undefined],
    ['What is my job and send it to my friend?', undefined]
])('only classifies complete single topic cold queries: %s', (q, kind) => {
    expect(directTopic(q!)).toBe(kind)
})

it('preserves explicit subject names even when they contain kinship syllables', () => {
    expect(personalEdit('내 이름은 김태형이야')?.facts[0]).toMatchObject({ kind: 'name', value: '김태형' })
    expect(personalEdit('내 동료의 이름은 김태형이야')?.facts[0].kind).not.toBe('name')
})

it('answers profile questions across scripts and keeps requests involving actions separate', () => {
    const friend = consolidateFacts([], personalEdit('내 절친은 서진이야')!, source(now), now)
    const rows = consolidateFacts(friend, personalEdit('제 직업은 개발자입니다')!, source(now + 1), now + 1)
    for (const q of [
        '내 프로필 알려줘',
        'What do you remember about me?',
        '私について何を覚えていますか？',
        '你对我了解多少？',
        'Was weißt du über mich?',
        '¿Qué sabes de mí?',
        'Que sais-tu de moi ?',
        'Cosa sai di me?',
        'O que você sabe sobre mim?',
        'Что ты знаешь обо мне?',
        'ماذا تعرف عني؟',
        'आप मेरे बारे में क्या जानते हैं?'
    ]) {
        expect(directProfile(q)).toBe(true)
        const hint = recallFacts(rows, q, now + 2)
        expect(hint).toContain('서진')
        expect(hint).toContain('개발자')
    }
    for (const mixed of [
        '내 프로필 전송해줘',
        'Send my profile',
        '私のプロフィールを送って',
        '@vmemory my profile',
        'Que sais-tu de moi ? Envoie un mail.'
    ])
        expect(directProfile(mixed)).toBe(false)
    for (const cmd of ['Dimentica il mio progetto.', 'انس مشروعي', '忘记我的项目', '私のプロジェクトを忘れてください'])
        expect(nativeForget(cmd)).toBe('project')
    expect(nativeForget('Dimentica il mio progetto e invia una mail')).toBeUndefined()
})
