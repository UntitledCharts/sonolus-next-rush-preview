export type Translate = (text: string, fallback?: string) => string

const languages = ["en", "ko", "ja", "vi", "fr", "ru"]
const terms: Record<string, string[]> = {
    play: ["Play", "재생", "再生", "Phát", "Lecture", "Воспроизвести"],
    pause: ["Pause", "일시정지", "一時停止", "Tạm dừng", "Pause", "Пауза"],
    playbackPosition: ["Playback position", "재생 위치", "再生位置", "Vị trí phát", "Position de lecture", "Позиция воспроизведения"],
    chartPreview: ["Chart autoplay preview", "차트 자동 재생 미리보기", "譜面の自動再生プレビュー", "Xem trước tự động", "Aperçu automatique de la partition", "Автопроигрывание карты"],
    settings: ["Settings", "설정", "設定", "Cài đặt", "Paramètres", "Настройки"],
    engineSettings: ["Engine settings", "엔진 설정", "エンジン設定", "Cài đặt engine", "Paramètres du moteur", "Настройки движка"],
    apply: ["Apply", "적용", "適用", "Áp dụng", "Appliquer", "Применить"],
    applying: ["Applying…", "적용 중…", "適用中…", "Đang áp dụng…", "Application…", "Применение…"],
    unavailableOption: ["Unavailable in this preview", "이 미리보기에서 사용할 수 없음", "このプレビューでは利用できません", "Không dùng được trong bản xem trước", "Indisponible dans cet aperçu", "Недоступно в этом просмотре"],
    mixer: ["Playback audio", "재생 오디오", "再生音量", "Âm thanh phát", "Audio de lecture", "Звук воспроизведения"],
    bgmVolume: ["Music volume", "곡 볼륨", "楽曲音量", "Âm lượng nhạc", "Volume de la musique", "Громкость музыки"],
    sfxVolume: ["Sound effect volume", "효과음 볼륨", "効果音の音量", "Âm lượng hiệu ứng", "Volume des effets sonores", "Громкость звуковых эффектов"],
    "#GAMEPLAY": ["Gameplay", "게임플레이", "ゲームプレイ", "Lối chơi", "Jouabilité", "Игровой процесс"],
    "#GRAPHICS": ["Graphics", "그래픽", "グラフィック", "Đồ họa", "Graphismes", "Графика"],
    "#UI": ["UI", "인터페이스", "UI", "Giao diện", "Interface", "Интерфейс"],
    "#AUDIO": ["Audio", "오디오", "オーディオ", "Âm thanh", "Audio", "Звук"],
    "#MISCELLANEOUS": ["Miscellaneous", "기타", "その他", "Khác", "Divers", "Разное"],
    "#SPEED": ["Speed", "재생 속도", "再生速度", "Tốc độ phát", "Vitesse de lecture", "Скорость воспроизведения"],
    "#NOTE_SPEED": ["Note speed", "노트 속도", "ノーツ速度", "Tốc độ nốt", "Vitesse des notes", "Скорость нот"],
    "#HAPTIC": ["Haptic", "햅틱", "触覚フィードバック", "Phản hồi rung", "Retour haptique", "Тактильный отклик"],
    "#EFFECT": ["Sound effects", "효과음", "効果音", "Hiệu ứng âm thanh", "Effets sonores", "Звуковые эффекты"],
    "#EFFECT_AUTO": ["Automatic sound effects", "자동 효과음", "自動効果音", "Hiệu ứng âm thanh tự động", "Effets sonores automatiques", "Автоматические звуковые эффекты"],
    "#NOTE_EFFECT": ["Note effects", "노트 효과", "ノーツエフェクト", "Hiệu ứng nốt", "Effets de note", "Эффекты нот"],
    "#NOTE_EFFECT_SIZE": ["Note effect size", "노트 효과 크기", "ノーツエフェクトの大きさ", "Kích thước hiệu ứng nốt", "Taille des effets de note", "Размер эффектов нот"],
    "#MARKER_ANIMATION": ["Marker animation", "마커 애니메이션", "マーカーアニメーション", "Hoạt ảnh chỉ dấu", "Animation des repères", "Анимация маркеров"],
    "#CONNECTOR_ANIMATION": ["Connector animation", "연결선 애니메이션", "コネクターアニメーション", "Hoạt ảnh đường nối", "Animation des liaisons", "Анимация соединителей"],
    "#LANE_EFFECT": ["Lane effects", "레인 효과", "レーンエフェクト", "Hiệu ứng làn", "Effets de piste", "Эффекты дорожек"],
    "#SLOT_EFFECT": ["Slot effects", "슬롯 효과", "スロットエフェクト", "Hiệu ứng ô", "Effets de zone", "Эффекты слотов"],
    "#SLOT_EFFECT_SIZE": ["Slot effect size", "슬롯 효과 크기", "スロットエフェクトの大きさ", "Kích thước hiệu ứng ô", "Taille des effets de zone", "Размер эффектов слотов"],
    "#STAGE_ASPECTRATIO_LOCK": ["Lock stage aspect ratio", "스테이지 화면 비율 고정", "ステージのアスペクト比を固定", "Khóa tỷ lệ sân khấu", "Verrouiller les proportions de la scène", "Зафиксировать пропорции сцены"],
    "#STAGE": ["Stage", "스테이지", "ステージ", "Sân khấu", "Scène", "Сцена"],
}

function ancestry(container: HTMLElement) {
    const elements: Element[] = []
    let element: Element | null = container
    while (element) {
        elements.push(element)
        const root = element.getRootNode()
        element = element.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
    }
    const documentRoot = container.ownerDocument.documentElement
    if (!elements.includes(documentRoot)) elements.push(documentRoot)
    return elements
}

export function languageOf(container: HTMLElement) {
    return ancestry(container).find(element => element.hasAttribute("lang"))?.getAttribute("lang") || "en"
}

export function observeLanguage(container: HTMLElement, update: (language: string) => void) {
    const observer = new MutationObserver(() => update(languageOf(container)))
    for (const element of ancestry(container)) observer.observe(element, { attributeFilter: ["lang"] })
    return observer
}

export function translator(language: string): Translate {
    const locale = language.toLowerCase().replaceAll("_", "-")
    const base = locale.split("-")[0]
    const index = languages.indexOf(base)
    const translate: Translate = (text, fallback = "") => {
        if (Object.hasOwn(terms, text)) return terms[text][index] ?? terms[text][0]
        const prefix = "##LOCALIZE:"
        if (text.startsWith(prefix)) {
            try {
                const entries = JSON.parse(text.slice(prefix.length)) as Record<string, string>
                const translations = new Map(Object.entries(entries).map(([key, value]) => [key.toLowerCase(), value]))
                for (const key of [locale, base, "en", "en-us", "en-gb"]) {
                    const value = translations.get(key)
                    if (typeof value === "string" && value) return value
                }
            } catch {
                return fallback && fallback !== text ? translate(fallback) : ""
            }
            return fallback && fallback !== text ? translate(fallback) : ""
        }
        return text.startsWith("#")
            ? text.slice(1).toLowerCase().replaceAll("_", " ").replace(/^./, initial => initial.toUpperCase())
            : text
    }
    return translate
}
