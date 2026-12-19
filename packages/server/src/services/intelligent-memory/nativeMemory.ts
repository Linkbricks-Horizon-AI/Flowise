import { grounded, safeStatement, type Fact } from './factPolicy'

type Kind = Fact['kind']

// Local shortcuts for unambiguous single-topic questions. These are not a language
// allowlist for extraction. Neither stored content nor model output can disable tools.
const topics = new Map<string, Kind>()
const fold = (s: string) => s.normalize('NFKC').toLowerCase().trim().replace(/ +/g, ' ')
const add = (kind: Kind, labels: string) => {
    for (const name of labels.split('|')) topics.set(name, kind)
}
add(
    'bestFriend',
    'bester freund|beste freundin|besten freundes|besten freund|besten freundin|engster freund|engste freundin|亲友|摯友|挚友|好朋友|最好的朋友|最好的朋友的名字|最要好的朋友|最亲密的朋友|最好的朋友的姓名|最好的朋友名字|最好的朋友的名称|親友|一番仲のいい友達|mejor amigo|mejor amiga|meilleur ami|meilleure amie|migliore amico|migliore amica|melhor amigo|melhor amiga|beste vriend|beste vriendin|лучший друг|лучшая подруга|лучшего друга|лучшую подругу|أعز صديق|صديقي المقرب|أفضل صديق|सबसे अच्छा दोस्त|सबसे अच्छी दोस्त|เพื่อนสนิท|sahabat|teman terbaik|bạn thân|en iyi arkadaşım|rafiki yangu wa karibu'
)
add('name', 'name|namens|名字|姓名|名前|氏名|nom|nombre|nome|naam|имя|اسم|اسمي|नाम|ชื่อ|tên|nama|adım|jina')
add(
    'project',
    'projekt|projekts|aktuelles projekt|aktuellen projekts|项目|項目|项目名|项目名称|專案|专案|正在做的项目|负责的项目|負責的項目|负责的项目名称|現在のプロジェクト|プロジェクト|担当プロジェクト|担当しているプロジェクト|proyecto|projet|progetto|projeto|project|проект|проекта|مشروع|مشروعي|परियोजना|प्रोजेक्ट|โครงการ|dự án|proyek|projem|mradi'
)
add(
    'occupation',
    'beruf|job|职业|職業|仕事|職種|profesión|profissão|professione|profession|métier|beroep|профессия|وظيفتي|पेशा|อาชีพ|pekerjaan'
)
add('responsibility', 'aufgabe|aufgaben|aufgabenbereich|工作|职责|職責|業務|responsabilidades|responsabilités|обязанности|مسؤولياتي')
add(
    'organization',
    'firma|arbeitgeber|unternehmen|公司|单位|公司名称|雇主|会社|勤務先|empresa|entreprise|società|bedrijf|компания|работодатель|شركتي'
)
add('location', 'wohnort|stadt|heimatstadt|城市|住处|住址所在城市|住んでいる街|住まい|ciudad|ville|città|cidade|город|городе|مدينتي|शहर')
add('interest', 'hobby|hobbys|lieblingshobby|爱好|愛好|兴趣|興趣|興味|趣味|pasatiempo|afición|loisir|passe-temps|хобби|هوايتي|शौक')
add(
    'food',
    'lieblingsessen|lieblingsgericht|最喜欢的食物|最喜歡的食物|好きな食べ物|comida favorita|plat préféré|piatto preferito|comida preferida|любимая еда|طعامي المفضل'
)
add(
    'pet',
    'haustier|hund|katze|宠物|寵物|狗|猫|貓|ペット|犬|mascota|animal de compagnie|animale domestico|huisdier|питомец|кота|собаку|أليفي'
)
add('goal', 'ziel|ziele|目标|目標|objetivo|but|objectif|obiettivo|doel|цель|هدف|هدفي|लक्ष्य')
add('preference', 'vorlieben|präferenz|偏好|喜好|好み|preferencia|préférence|preferência|предпочтения|تفضيلاتي')
add('routine', 'routine|gewohnheit|习惯|習慣|日課|rutina|привычка|روتيني')
add('event', 'erfahrung|经历|經歷|経験|experiencia|expérience|esperienza|опыт')
add('decision', 'entscheidung|决定|決定|decisión|décision|decisione|decisão|решение')
add('language', 'sprache|muttersprache|语言|語言|言語|母語|idioma|lengua|langue|lingua|язык|لغتي|भाषा')
add('skill', 'fähigkeiten|kenntnisse|技能|技术|技術|スキル|habilidades|compétences|навыки')
add('relationship', 'familie|familienmitglieder|家人|家庭成员|家族|familia|famille|famiglia|семья|عائلتي')

const forms = [
    /^(?:wie hei(?:ß|ss)t|wer ist|was ist|was sind|wie lautet|kennst du|erinnerst du dich an|wie ist|wie war|wie ist noch mal) (?:der name |den namen |des )?mein(?:e|en|er|em|es)? (.+)$/,
    /^(?:wie war noch mal der name|was ist der name|wie lautet der name) mein(?:es|er) (.+)$/,
    /^(?:请问|你还记得|你知道|還記得|请告诉我)?我(?:的)?(.+?)(?:的?名字)?(?:叫什么名字|叫什麼名字|叫什么|叫什麼|叫啥|叫什么名|是什么|是什麼|是谁|是誰|有哪些|有哪些呢|是什么名字|是哪个|叫啥名字|是什么来着)(?:呢|吗|嗎|啊|呀)?$/,
    /^(?:私|わたし|僕|俺)(?:の|が)(.+?)(?:の名前)?(?:は|って)(?:誰|だれ|何|なん|どこ|どれ)?(?:ですか|でしたか|ですかね|だっけ|か)?$/,
    /^(?:cómo se llama|cómo se llamaba|quién es|cuál es|cuáles son|cuál es el nombre de|recuerdas|sabes cómo se llama|qué es) mis? (.+)$/,
    /^(?:comment s['’]appelle|qui est|quel est|quelle est|quels sont|quel est le nom de|tu connais|te souviens-tu de) (?:mon|ma|mes) (.+)$/,
    /^(?:come si chiama|chi è|qual è|qual è il nome del|come si chiamano) (?:(?:il|la) )?mi[ao] (.+)$/,
    /^(?:como se chama|como se chama o|quem é|qual é|qual é o nome d[oa]) (?:[oa] )?(?:meu|minha) (.+)$/,
    /^(?:hoe heet|wie is|wat is|wat is de naam van) mijn (.+)$/,
    /^(?:кто|как зовут|какой|какая|как называется|какое у меня|что за) (?:моего|мою|мой|моя|моё|мое|мои) (.+)$/,
    /^(?:ما اسم|ما هو|ما هي|من هو|هل تتذكر|ما|من) (صديقي المقرب|طعامي المفضل|[ء-ي]+ي)$/,
    /^(?:मेरा|मेरी|मेरे) (.+?)(?: का नाम)? (?:क्या|कौन) है$/,
    /^(.+?)ของฉัน(?:คือใคร|คืออะไร|ชื่ออะไร)$/,
    /^(?:siapa|apa) (?:nama )?(.+?) (?:saya|aku)$/,
    /^(?:tên )?(.+?) của tôi (?:là ai|là gì|tên là gì)$/,
    /^(en iyi arkadaşım|adım|projem) (?:kim|ne|nedir|kimdir)$/,
    /^(rafiki yangu wa karibu) anaitwa nani$/
]
const fixed = new Map<string, Kind>([
    ['wie heiße ich', 'name'],
    ['wie heisse ich', 'name'],
    ['我叫什么名字', 'name'],
    ['我叫什么', 'name'],
    ['我叫什麼名字', 'name'],
    ['как меня зовут', 'name'],
    ['comment je m’appelle', 'name'],
    ['cómo me llamo', 'name'],
    ['come mi chiamo', 'name'],
    ['ما اسمي', 'name'],
    ['wo wohne ich', 'location'],
    ['我住在哪里', 'location'],
    ['我住在哪个城市', 'location'],
    ['dónde vivo', 'location'],
    ['où est-ce que j’habite', 'location'],
    ['was mache ich beruflich', 'occupation'],
    ['wo arbeite ich', 'organization'],
    ['我在哪家公司工作', 'organization'],
    ['welches projekt betreue ich', 'project'],
    ['an welchem projekt arbeite ich', 'project'],
    ['我负责哪个项目', 'project'],
    ['我在做什么项目', 'project'],
    ['私が担当しているプロジェクトは何ですか', 'project'],
    ['我最喜欢吃什么', 'food'],
    ['我有什么爱好', 'interest'],
    ['أين أعيش', 'location'],
    ['我的职业是什么', 'occupation'],
    ['en iyi arkadaşımın adı ne', 'bestFriend'],
    ['เพื่อนสนิทของฉันชื่ออะไร', 'bestFriend']
])

// The tool fallback already accepts direct Korean and English lookups. Give these
// unambiguous subjects the same signed topic key and bounded cold lookup as other languages.
const directSubjects: [Kind, RegExp][] = [
    ['bestFriend', /^(?:가장친한친구|제일친한친구|젤ㄹ?친한친구|절친|베프|bestfriend|closestfriend)$/],
    ['name', /^(?:이름|name)$/],
    ['occupation', /^(?:직업|job|profession)$/],
    ['organization', /^(?:직장|회사|company)$/],
    ['location', /^(?:사는곳|거주도시)$/],
    ['project', /^(?:프로젝트|project)$/],
    ['food', /^(?:(?:가장)?좋아하는음식|favoritefood)$/],
    ['interest', /^(?:취미|hobby)$/],
    ['goal', /^목표$/]
]
function singleSubject(q: string): Kind | undefined {
    const compact = q.replace(/ /g, '').replace(/[?!.。]?(?:이름만말해줘|이름만알려줘|단서가없다면모름이라고해줘|간단히답해줘)$/, '')
    // Keep this alias limited to the owner's own friend. Compact "내 가장" otherwise parses as "내가" + "장".
    const closeFriend =
        /^(?:나의|내|저의|제)(?:가장)?친한친구(?:의?이름)?(?:[은는]|[은는이가]?(?:누구(?:야|지|였지|인가요|예요)?|뭐(?:야|지|였지)|무엇인가요|기억나)|을?(?:알려줘|말해줘))$/u
    if (closeFriend.test(compact)) return 'bestFriend'
    const ko =
        /^(?:나의|내가|내|저의|제가|제|우리)(?:말했던|알려준|담당하는|진행중인|담당중인|현재)?(.+?)(?:의?이름)?(?:이|가|은|는)?(?:누구|누구야|누구지|누구였지|뭐야|뭐지|뭐였지|뭐니|무엇인가요|어디야|기억나|알려줘|말해줘|어떻게돼|어떻게되지)?$/u
    const en = /^(?:whois|whatis|what's|who's|doyouremember)my(.+?)(?:'sname|name)?$/
    const subject = (ko.exec(compact) || en.exec(compact))?.[1]
    return subject ? directSubjects.find(([, pattern]) => pattern.test(subject))?.[0] : undefined
}

// Whole questions only. An instruction to send or share a profile must remain on the tool path.
const profiles = new Set([
    '나에 대해 무엇을 기억해',
    '나에 대해 뭘 기억해',
    '나에 대해 알고 있는 걸 알려줘',
    '내 프로필',
    '내 프로필 알려줘',
    'what do you remember about me',
    'what do you know about me',
    'my profile',
    '私について何を覚えていますか',
    '私について何を知っていますか',
    '私のプロフィール',
    '你记得我什么',
    '你对我了解多少',
    '你還記得我什麼',
    'was weißt du über mich',
    'was weisst du über mich',
    'qué sabes de mí',
    'que sais-tu de moi',
    'cosa sai di me',
    'o que você sabe sobre mim',
    'что ты знаешь обо мне',
    'ماذا تعرف عني',
    'आप मेरे बारे में क्या जानते हैं'
])
export function directProfile(question: string): boolean {
    return (
        question.length <= 150 &&
        !/[\p{C}@]/u.test(question) &&
        profiles.has(
            fold(question)
                .replace(/^¿/, '')
                .replace(/[?؟!。.]$/u, '')
                .trim()
        )
    )
}

export function directTopic(question: string): Kind | undefined {
    if (question.length > 150 || /[\p{C}@]/u.test(question)) return
    const q = fold(question)
        .replace(/^[¿]/, '')
        .replace(/[?؟!。.]$/u, '')
        .trim()
    if (fixed.has(q)) return fixed.get(q)
    const subject = singleSubject(q)
    if (subject) return subject
    for (const form of forms) {
        const noun = form.exec(q)?.[1]
        if (noun && topics.has(noun)) return topics.get(noun)
    }
    return
}

export function nativeForget(text: string) {
    if (!text || text.length > 120 || /[\p{C}@?？؟]/u.test(text)) return
    const q = fold(text)
        .replace(/[.!。]$/u, '')
        .trim()
    if (
        /^(?:bitte )?(?:vergiss (?:alles über mich|alle meine (?:persönlichen )?erinnerungen|alle meine gespeicherten informationen)|lösche alle meine (?:persönlichen )?erinnerungen|(?:请|請)?(?:忘记|忘掉|删除|清空|忘記|刪除)我(?:的)?(?:所有|全部)(?:的)?(?:个人|個人)?(?:记忆|記憶)|私の(?:個人)?(?:記憶|メモリ)を(?:すべて|全部|全て)(?:消して|削除して|忘れて)(?:ください)?|olvida todos mis recuerdos|olvida todo sobre mí|oublie tout ce que tu sais sur moi|esqueça tudo sobre mim|dimentica tutto su di me|забудь всё обо мне|انس كل شيء عني)$/u.test(
            q
        )
    )
        return '*'
    for (const command of [
        /^(?:bitte )?vergiss mein(?:e|en|er|es)? (.+)$/,
        /^dimentica (?:il mio|la mia) (.+)$/,
        /^انس (اسمي|صديقي المقرب|مشروعي|هوايتي|مهنتي|شركتي|مدينتي)$/u,
        /^(?:请|請)?(?:忘记|忘記|忘掉)我(?:的)?(.+?)(?:的名字)?$/,
        /^私の(.+?)(?:の名前)?を忘れて(?:ください)?$/,
        /^olvida (?:a )?mi (.+)$/,
        /^oublie (?:mon|ma) (.+)$/,
        /^забудь (?:моего|мою|мой|моя|моё|мое|мои) (.+)$/,
        /^esqueça (?:o |a )?(?:meu|minha) (.+)$/
    ]) {
        const noun = command.exec(q)?.[1]
        if (noun && topics.has(noun)) return topics.get(noun)
    }
    return
}

// Handle unambiguous names even if a provider mistakes a relationship for third-party data.
export function explicitFriend(text: string): Fact | undefined {
    if (text.length > 96 || !safeStatement(text) || directTopic(text)) return
    const q = text.trim().replace(/[.!。！]$/u, '')
    for (const expression of [
        /^(?:(?:[Kk]orrektur|[Rr]ichtigstellung)[:,] )?[Mm]eine? (bester [Ff]reund|beste [Ff]reundin) hei(?:ß|ss)t (\p{Lu}[\p{L}\p{M}’'-]{1,31})$/u,
        /^(?:更正[:：,，]? *)?我(?:的)?(最好的朋友|最要好的朋友|最亲密的朋友|挚友|摯友)(?:叫|的名字(?:叫|是))([\p{Script=Han}]{2,5}|[A-Z][a-z]{1,30})$/u,
        /^(?:私|僕)の(親友)の名前は([\p{L}\p{M}]{1,14}?)です$/u,
        /^(?:Моего|моего) (лучшего друга) зовут (\p{Lu}[\p{L}\p{M}’-]{1,31})$/u,
        /^(?:[Mm]i) (mejor amig[oa]) se llama (\p{Lu}[\p{L}\p{M}’'-]{1,31})$/u,
        /^(?:[Mm]on|[Mm]a) (meilleure? amie?) s['’]appelle (\p{Lu}[\p{L}\p{M}’'-]{1,31})$/u,
        /^(?:[Oo] |[Aa] )?(?:[Mm]eu|[Mm]inha) (melhor amig[oa]) (?:se chama|chama-se) (\p{Lu}[\p{L}\p{M}’'-]{1,31})$/u,
        /^([Rr]afiki yangu wa karibu) anaitwa (\p{Lu}[\p{L}\p{M}’'-]{1,31})$/u,
        /^(?:Мою|мою) (лучшую подругу) зовут (\p{Lu}[\p{L}\p{M}’-]{1,31})$/u
    ]) {
        const match = expression.exec(q)
        if (
            !match ||
            /^(?:谁|什么|什麼|啥|哪|誰|不|没有|我的|一个|老师|同学|没有人|未定|秘密|不明|いない|わかりません|Niemand|Nadie|Nobody|Personne|Unbekannt|Ninguém|Никто)/u.test(
                match[2]
            )
        )
            continue
        const fact: Fact = { kind: 'bestFriend', subject: 'self', label: match[1], value: match[2], quote: q }
        if (grounded(text, fact)) return fact
    }
    return
}
