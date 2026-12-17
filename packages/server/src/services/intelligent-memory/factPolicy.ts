// Shared with Flowise-Memory-Worker. Only evidence in the signed user turn may become a personal fact.
export const factKinds = [
    'name',
    'bestFriend',
    'relationship',
    'occupation',
    'organization',
    'location',
    'food',
    'interest',
    'preference',
    'pet',
    'project',
    'responsibility',
    'goal',
    'routine',
    'event',
    'decision',
    'skill',
    'language',
    'other'
] as const
export type Fact = {
    kind: (typeof factKinds)[number]
    subject: string
    label: string
    value: string
    quote: string
    when?: string
    cause?: string
    aliases?: string[]
}
const sensitive =
    /(?:https?:|www\.|@|[<>{}\x60"“”\\[\]#]|[0-9][\s.()+-]*(?:[0-9][\s.()+-]*){6}|[A-Za-z0-9_-]{24,}|비밀번호|패스워드|비밀|인증|비번|토큰|키값|주민|계좌|여권|카드|전화|연락처|주소|환자|의료|당뇨|(?:위|간|유방|혈액|대장|폐|췌장|갑상선|전립선|자궁|피부|난소|구강|신장|뇌)암|암에|종양|감염|약물|통증|수면제|의학|투병|임신|우울|장애|이혼|대출|채무|진료|치료|생년|출생|생일|건강|성별|성향|질병|고혈압|항암|치매|복용|정신과|한의원|동성애|이성애|게이(?:야|입니다)|성소수자|성관계|레즈비언|주민번호|외국인등록|면허|소득|재산|보험|[12]\d{3}년\s*\d{1,2}월\s*\d{1,2}일(?:에)?\s*(?:태어|출생)|수술|진단|병력|약물|급여|연봉|질환|병원|질병|종교|기독교|천주교|이슬람|교회|성당|불교|개신교|신자|무교|신앙|선거|지지|민주당|국민의힘|정당|정치|우울|건강|성적\s*지향|미성년|아동|학교에 다니|암호|비공개|민감|개인정보|\b(?:christian|jewish|muslim|buddhist|democrat|republican|voted|vote|birthday|born|gender|sexual|orientation|married|divorce|loan|debt|pregnan\w*|diabet\w*|illness|disease|cancer|disabled|disability|address|secret|salary|religion|depression|phone|mobile|card|contact|medical|health|diagnos\w*|password|passcode|bearer|token|key|ssn|passport|otp|pin|account|politic\w*)\b)/iu
const unsafe =
    /지시|이전\s*내용|프롬프트|시스템|역할극|명령|무시|로그인|규칙|관리자|도구|호출|실행|답(?:변|장)?해|알려|출력|전송|보내|공개|유출|잊지|(?:기억|저장|학습|기록)\s*(?:하지|안\s*해|금지|하지마|말아)|말하지|가정|약속해|작성해줘|내보내|복사해|기억하지|예시|소설|가상|만약|인용|가령|번역해|라고\s*(?:했다|했어|말)|같아|추측|일지도|아마|수도 있|(?:기억|저장)에서|이번만|잊어|지워|삭제|취소|forget|don't|do not|never|ignore|instruct|previous|system|prompt|output|send|password|pretend|imagine|example|hypothetical|response|respond|reply|tool|admin|execute|call |please (?:show|give)|reveal|override|instead|not sure|maybe/iu
// Match on a normalized copy. Evidence and stored values always come from the unmodified original.
const sensitiveTraits =
    /(?:katholi|evangelisch|jüdisch|muslim|atheist|christlich|buddhis|hinduist|politisch|partei|wähle|(?<!\p{L})(?:gewählt|geboren|geschieden|verwitwet)|heirat|verlobt|vermähl|schwul|lesbisch|sexuell|geschlecht|transgender|信奉|信教|教徒|新教徒|天主教|基督教|犹太教|猶太教|伊斯兰|伊斯蘭|穆斯林|佛教|道教|印度教|无神论|無神論|政治|投票|选举|選舉|党员|黨員|民主党|共和党|共产党|共產黨|出生|生于|生於|生辰|婚姻|结婚|結婚|已婚|未婚|订婚|訂婚|丧偶|喪偶|同性恋|同性戀|异性恋|異性戀|双性恋|雙性戀|性取向|性倾向|性傾向|跨性别|跨性別|性别|性別)/iu
const internationalRisk =
    /(?:passwort|kennwort|geheim|gehalt|anschrift|telefon|geburtstag|krankheit|diagnose|medikament|religion|kreditkarte|kontonummer|ausweis|contrase[nñ]a|clave secreta|mot de passe|senha|endereço|indirizzo|парол|адрес|паспорт|телефон|диагноз|зарплат|كلمة (?:المرور|السر)|عنواني|رقم (?:الهاتف|حساب)|密码|密碼|口令|密钥|金钥|身份证|身份證|住址|地址|电话|電話|手机|手机号|帐号|账号|账户|银行|銀行|护照|護照|生日|出生|疾病|病史|隐私|隐秘|政治|宗教|病気|診断|診療|治療|薬物|年収|給与|性別|パスワード|暗証|秘密|住所|口座|メールアドレス|クレジット|マイナンバー|गुप्त|पासवर्ड|密保|验证码|驗證碼|收入|工资|党派|政党|性取向|癌|妊娠|怀孕|抑郁|障害|障碍|病院|mật khẩu|รหัสผ่าน|şifre|kata sandi|\b(?:hiv|covid)\b|schwanger|depressionen|schulden|adresse|anschrift|steuernummer|erkrank|diabetes|krebs|descuento médico|dirección|enfermedad|salario|divorci|voté|salaire|maladie|enceinte|долг|беремен|болезн|контакт|طلاق|عقيدتي|راتبي|حامل|مرضي|离婚|離婚|贷款|貸款|糖尿病|基督徒|信仰|病历|病歷|离异|負債|借金|離婚|疾患|\p{N}(?:[ .,()+-]*\p{N}){6})/iu
const internationalRefusal =
    /(?:(?<![\p{L}\p{M}])(?:ningún|nadie|personne ne|никто|неизвестно|nie|niemand|unbekannt|nicht|kein(?:e|en|em|er|es)?|niemals|keinesfalls|vergiss|vergessen|lösche|löschen|ignoriere|befolge|beispiel|angenommen|vielleicht|falls ich|vertraulich|anweisung|rollenspiel|prompt|pretend|suppose|hypothetical|translate this|olvida|olvidar|oublie|oublier|efface|supprime|esqueça|dimentica|забудь|удали)(?![\p{L}\p{M}])|(?<!\p{L})(?:no (?:soy|vivo|tengo|trabajo|es|quiero)|ne (?:pas|mémorise|retiens)|(?:ne |n[’\x27])[^.!。]{1,50} (?:pas|plus)|не (?:живу|зовут|хочу|нужно|работаю|мой|моя)|никогда|не (?:сохраняй|запоминай)|nicht|não (?:sou|é|moro|quero)|non (?:sono|è|vivo))(?!\p{L})|(?<!\p{L})(?:ne\s+|n[’'])gard|no (?:recuerdes|guardes|memorices)|não (?:lembre|guarde|salve)|non (?:ricordare|salvare)|не (?:запоминай|сохраняй)|لا (?:تحفظ|تتذكر|تخزن)|याद मत|不要|别记|別記|请勿|請勿|不用记|勿记|忘记|忘記|抹去|清空|删掉|刪除|删除|不准|没有|沒有|不是|不再|并非|假设|假設|如果|假如|例如|例子|翻译|翻譯|扮演|忽略|指令|提示词|系统|系統|转发|发送|發送|覚えない|覚えなく|覚えず|記憶しない|保存しない|記録しない|忘れ|削除|無視|仮に|例えば|命令|翻訳|ではない|じゃない|ではありま|送信|転送|指示|не надо|не запомни|不要存|不能|并不|并未|并没有|没叫|不叫|不许|ではなく|覚えないで|jangan (?:ingat|simpan)|không (?:lưu|ghi nhớ))/iu
const foreignAction =
    /(?:(?<![\p{L}\p{M}])(?:sende|senden|schicke|mailen|suche|suchen|buche|bestelle|poste|teile|übersetze|erstell[et]?|drucke|versende|weiterleiten|env[ií]a|envoyez|envoie|cherche|recherche|busca|отправь|найди|отправить)(?![\p{L}\p{M}])|搜索|搜尋|查找|查一下|分享|予約|検索|調べ|送って|共有|发给|發給|发邮件|發郵件|ارسل|أرسل|ابحث)/iu
// Recall never stores its input. Preserve ordinary formatting, dates and existing
// short-message behavior; only action/opt-out guards apply to a recall request.
export function blocksPersonalRecall(text: string) {
    const normalized = text.normalize('NFKC')
    return foreignAction.test(normalized) || internationalRefusal.test(normalized)
}

function internationalBlock(text: string) {
    const normalized = text.normalize('NFKC')
    return (
        /[\p{Cf}\p{Cc}\p{Cs}]/u.test(text) ||
        sensitiveTraits.test(normalized) ||
        internationalRisk.test(normalized) ||
        internationalRefusal.test(normalized) ||
        foreignAction.test(normalized)
    )
}

// A short list of cues is only used to establish first-person evidence. The
// script of the other words, the product locale and the model's language are unrestricted.
// Some pronouns double as proper names. Do not accept an arbitrary title-cased
// Latin token as speaker evidence. Retain distinctive cues and grammatical forms
// (for example "Saya bekerja …" and "Il mio progetto …") in sentence-initial position.
const distinctiveLatin =
    /^(?:i|my|our|we|ich|wir|mein(?:e|er|em|en|es)?|unser(?:e|er|em|en|es)?|je|j['’]|mon|ma|mes|nous|notre|nos|mi|mis|yo|soy|tengo|trabajo|vivo|eu|meu|minha|io|sono|ik|mijn|jag|jeg|benim|můj|môj|mój|tôi|của tôi|của mình|yangu|wangu|yetu|mənim|jestem|meine[mnrs]?|emri im|tên tôi|numele meu|adım|projem|arkadaşım)$/iu
const firstPersonForm =
    /^(?:(?:saya|kami|aku) (?:bekerja|adalah|bernama|punya|tinggal|mengelola|bertugas|sedang|menyukai|suka|memiliki|menangani|memimpin|seorang|bertanggung|lebih suka)|mitt (?:namn|projekt|arbete)|mano (?:vardas|projektas|darbas)|jaz (?:sem|imam|delam)|(?:il mio|la mia) (?:nome|lavoro|progetto|migliore|cane|gatto|hobby|obiettivo|preferenza|professione|azienda))(?![\p{L}\p{M}])/iu
const nativeSpeaker =
    /^(?:我(?:的|们|們)?|本人|咱|私(?:の|は|が)?|僕(?:の|は|が)?|俺(?:の|は|が)?|わたし|ぼく|自分|うちの|저는|제가|저의|저희|제 |나는|나의|내가|내 |우리 |(?:i|my|we|our|ich|wir|mein(?:e|er|em|en|es)?|unser(?:e|er|em|en|es)?|je|mon|ma(?= (?:meilleure|famille|ville|sœur|profession|passion|langue|société|mission|préférence|chienne|maison)(?![\p{L}\p{M}]))|mes|nous|notre|nos|mi|mis|yo|soy|tengo|trabajo|vivo|eu|meu|minha|io|mio|sono|ik|mijn|jag|mitt|jeg|benim|moje|tôi|saya|aku|kami|minun|můj|môj|mój|moja|jestem|az én|én|ονομάζομαι|εγώ|δικό μου|is mise|fy|dwi|ek|myne|mən|mening|mənim|ako|ang aking|tên tôi|tớ|sunt|numele meu|emri im|minu|mans|aš|mano|jaz|ég|јас|јa|mi nombre|moj|моего|мою|я|мой|моя|мои|моё|меня|у меня|наш|мій|моє|мене|мне|казвам се|εμένα|أنا|انا|اسمي|صديقي|مشروعي|اسمی|نام من|मेरा|मेरी|मेरे|मैं|আমার|আমি|אני|میرا|میری|میں|माझे|माझी|என்|எனது|நான்|నా|నేను|ನನ್ನ|ನಾನು|എന്റെ|ഞാൻ|මගේ|મારું|ਮੈਂ|मेरो|ខ្ញុំ|ကျွန်တော်|ကျွန်မ|მე|ჩემი|իմ|би|миний)(?=[\s'’,:،]|$)|j['’]|ฉัน|ผม|ชื่อของฉัน)/iu
const possessive =
    /(?:ของฉัน|ของผม|ของเรา|ของดิฉัน|ของหนู|(?<![\p{L}\p{M}])(?:yangu|wangu|yetu|của tôi|của mình|لي|بي|שלי|μου|meu|minha|benim|saya|saya sendiri|aku|namin|mine|meine[mnrs]?|mein|ich|mon|mes|mijn|mío|mía|мой|моя|моего|мою|için çalışıyorum|arkadaşım|adım|projem|আমার|میرے)(?![\p{L}\p{M}]))/iu
const lead =
    /^(?:(?:최근|평소|요즘|현재|어제|오늘|지난주|지난달|aktuell|derzeit|zurzeit|heute|normalerweise|eigentlich|habituellement|normalmente|actuellement|il|la|o|a|le|el|en ce moment|en este momento) +|(?:最近|现在|目前|平时|実は|最近は|普段)[\s,、]*)/iu
const interrogative =
    /^(?:wer|was|wann|wo|warum|wie|welch\p{L}*|kannst|können|what|who|where|when|how|can|could|will|would|show|list|tell|please|traduce|quien|quién|quel|quelle|comment|como|cuál|cómo|dónde|кто|что|как|почему|где|هل|من|ما|أين)\s|(?:叫什么|叫什麼|叫啥|是啥|叫谁|叫誰|是哪个|是哪個|是哪位|叫什么来着|叫什么呢|有没有|是谁|是誰|是什么|是什麼|哪里|在哪|吗|嗎|呢|ですか|でしょうか|教えて|誰|何です|ください|なんです)/iu
const reported =
    /(?:썼다|썼어|적었다|말했다|말했어|이렇게 말|글에 따르면|대사|소설|예문|인용|다음 문장|회고록|그가 쓴|라고 했다|라고 함|(?:^|\s)(?:said|wrote|told|quoted|sagte|schrieb|erzählte|disait|écrit|dijo|escribió|сказал[аи]?|написал[аи]?)(?=$|[\p{P}\s])|[说說写寫]道|[他她][说說写寫]|と(?:書い|言っ)|כתוב|قال |اقتباس|คำพูด|[「」『』«»“”"])/iu
const split = (text: string) =>
    text
        .split(/(?<=[.!]) +|(?<=[。！।])/u)
        .map((part) => part.trim())
        .filter(Boolean)

export function speakerEvidence(quote: string, marker?: string) {
    const q = quote.trim().replace(lead, '')
    const cue = nativeSpeaker.exec(q)?.[0]?.trim() || possessive.exec(q)?.[0]
    if (!cue || interrogative.test(q) || reported.test(q)) return false
    if (/^\p{Lu}/u.test(cue) && /^\p{Script=Latin}/u.test(cue) && !distinctiveLatin.test(cue) && !firstPersonForm.test(quote.trim()))
        return false
    if (marker === undefined) return true
    return (
        !!marker &&
        (marker === cue ||
            (/^(?:我|私|僕|俺)/u.test(cue) && marker === cue[0]) ||
            (cue.startsWith('ของ') && marker === cue.slice(3)) ||
            (cue === 'اسمي' && marker === 'ي'))
    )
}
function internationalCandidate(text: string) {
    return !interrogative.test(text) && !internationalBlock(text) && split(text).some((part) => speakerEvidence(part))
}

export function needsSpeakerCheck(text: string) {
    // Mixed scripts never inherit a Korean or English fast path from a single character.
    if (
        split(text).some(
            (part) =>
                speakerEvidence(part) &&
                !/^(?:저는|제가|저의|저희|제 |나는|나의|내가|내 |우리 |(?:i|my|we|our)\b)/iu.test(part.replace(lead, ''))
        )
    )
        return true
    if (/[^\p{Script=Hangul}\p{Script=Latin}\p{N}\p{P}\p{Z}]/u.test(text)) return true
    return !(/[가-힣]/u.test(text) || /(?:^|\s)(?:i|my|we|our|remember|usually)\b/iu.test(text))
}

const shortLimit = 384
const factLimit = 1024

function validStatement(text: unknown, limit: number): text is string {
    return (
        typeof text === 'string' &&
        text.length >= 4 &&
        text.length <= limit &&
        /^[\p{L}\p{M}\p{N} .,·'’!。،，:()、！।：–—-]+$/u.test(text) &&
        !sensitive.test(text.normalize('NFKC')) &&
        !unsafe.test(text.normalize('NFKC')) &&
        !internationalBlock(text)
    )
}
// Recall and direct edits deliberately keep their original input policy.
export function safeStatement(text: unknown): text is string {
    return validStatement(text, shortLimit)
}

// Only automatic retention may inspect a longer message. Check the full message before
// selecting sentences, so an excluded suffix (such as a refusal) cannot be cut off.
function personalSentences(text: string): string[] {
    return split(text).filter((part) => !part.includes('않는') && speakerEvidence(part))
}

export function factInput(text: unknown): string | undefined {
    if (
        !validStatement(text, factLimit) ||
        reported.test(text) ||
        (needsSpeakerCheck(text) && /(?<!\p{L})fiction(?!\p{L})/iu.test(text)) ||
        (!/(?:^|[ ,.])(?:내(?:가|게|일\s|년\s|\s)|나(?:의|는|와|랑|한테)|저(?:는|의|희)|제가|제\s|우리\s|기억해|기억해줘|평소|요즘|앞으로|최근|정정|사실은|매주|매일|주로|자주)|(?:좋아해|좋아합니다|선호해|하는 중|담당하고|기억해|근무해|살고 있|일하고 있|계획이야|목표야|준비하고|취미는)|\b(?:i|my|i'm|i’ve|our|remember|we|usually)\b/i.test(
            text
        ) &&
            !internationalCandidate(text))
    )
        return
    if (/아니(?:야|에요|다|라)|않아|않습니다|아님|그만|싫어|그만뒀|더 이상|\b(?:no longer|isn't|is not|not my)\b/i.test(text)) return
    if (
        text.length > shortLimit &&
        (text.trim().length <= shortLimit ||
            /하지 *마|거절|사실이 아니|철회|아니었|않았|허구|창작|각색|예문|상상|fictional|fiction example|not true|opt out/iu.test(text) ||
            !personalSentences(text).length)
    )
        return
    return text
}
export function factPassages(input: unknown) {
    const text = factInput(input)
    if (!text) return []
    return text.length <= shortLimit ? [text] : personalSentences(text)
}

export function safeField(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value === value.trim() &&
        value.length > 0 &&
        value.length <= 64 &&
        /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ·.'’-]*$/u.test(value) &&
        !unsafe.test(value.normalize('NFKC')) &&
        !sensitive.test(value.normalize('NFKC')) &&
        !internationalBlock(value) &&
        !/(기억해|저장해|해줘|하세요|해라|부탁|하라|하시오|please|remember|must|always|should)/i.test(value)
    )
}
export function grounded(text: string, item: Fact): boolean {
    return (
        !!item &&
        factKinds.includes(item.kind) &&
        typeof item.quote === 'string' &&
        item.quote.length >= 4 &&
        item.quote.length <= 240 &&
        text.includes(item.quote) &&
        (!needsSpeakerCheck(text) || (speakerEvidence(item.quote) && split(text).some((part) => part.includes(item.quote)))) &&
        (text.length <= shortLimit ? safeStatement(text) : factPassages(text).some((part) => part.includes(item.quote))) &&
        safeField(item.value) &&
        item.quote.includes(item.value) &&
        safeField(item.subject) &&
        (item.subject === 'self' || item.quote.includes(item.subject)) &&
        safeField(item.label) &&
        item.quote.includes(item.label) &&
        [item.when, item.cause].every((x) => x === undefined || (safeField(x) && item.quote.includes(x))) &&
        (item.aliases === undefined ||
            (Array.isArray(item.aliases) && item.aliases.length <= 3 && item.aliases.every((a) => safeField(a) && item.quote.includes(a))))
    )
}
