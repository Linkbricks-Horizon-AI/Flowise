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
export function safeStatement(text: unknown): text is string {
    return (
        typeof text === 'string' &&
        text.length >= 4 &&
        text.length <= 384 &&
        /^[\p{L}\p{M}\p{N} .,·'’!。،，:()-]+$/u.test(text) &&
        !sensitive.test(text) &&
        !unsafe.test(text)
    )
}
export function factInput(text: unknown): string | undefined {
    if (
        !safeStatement(text) ||
        !/(?:^|[ ,.])(?:내(?:가|게|일\s|년\s|\s)|나(?:의|는|와|랑|한테)|저(?:는|의|희)|제가|제\s|우리\s|기억해|기억해줘|평소|요즘|앞으로|최근|정정|사실은|매주|매일|주로|자주)|(?:좋아해|좋아합니다|선호해|하는 중|담당하고|기억해|근무해|살고 있|일하고 있|계획이야|목표야|준비하고|취미는)|\b(?:i|my|i'm|i’ve|our|remember|we|usually)\b/i.test(
            text
        )
    )
        return
    if (/아니(?:야|에요|다|라)|않아|않습니다|아님|그만|싫어|그만뒀|더 이상|\b(?:no longer|isn't|is not|not my)\b/i.test(text)) return
    return text
}
export function safeField(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value === value.trim() &&
        value.length > 0 &&
        value.length <= 64 &&
        /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ·.'’-]*$/u.test(value) &&
        !unsafe.test(value) &&
        !sensitive.test(value) &&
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
        safeStatement(text) &&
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
