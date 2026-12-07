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
    overrideReplay: ["Use my settings", "내 설정 사용", "自分の設定を使う", "Dùng cài đặt của tôi", "Utiliser mes paramètres", "Мои настройки"],
    overrideReplayHint: ["Watch replays with your own settings instead of the ones recorded in them. The replay keeps its recorded speed, and this choice is remembered for other replays.", "리플레이에 기록된 설정 대신 내 설정으로 리플레이를 봅니다. 재생 속도는 기록된 속도를 유지하며, 이 선택은 다른 리플레이에도 기억됩니다.", "リプレイに記録された設定の代わりに自分の設定でリプレイを見ます。速度は記録されたままで、この選択は他のリプレイにも保存されます。", "Xem bản ghi bằng cài đặt của bạn thay vì cài đặt đã ghi trong đó. Tốc độ đã ghi được giữ nguyên, và lựa chọn này được ghi nhớ cho các bản ghi khác.", "Regardez les rediffusions avec vos propres paramètres au lieu de ceux enregistrés. La vitesse enregistrée est conservée, et ce choix est mémorisé pour les autres rediffusions.", "Смотреть повторы со своими настройками вместо записанных в них. Записанная скорость сохраняется, а выбор запоминается для других повторов."],
    replaySettingsLocked: ["The replay's recorded settings are in use.", "리플레이에 기록된 설정을 사용 중입니다.", "リプレイに記録された設定を使用中です。", "Đang dùng cài đặt đã ghi trong bản ghi.", "Les paramètres enregistrés de la rediffusion sont utilisés.", "Используются записанные настройки повтора."],
    editValue: ["Enter a value", "값 입력", "値を入力", "Nhập giá trị", "Saisir une valeur", "Ввести значение"],
    exportVideo: ["Export video", "동영상 내보내기", "動画を書き出す", "Xuất video", "Exporter la vidéo", "Экспорт видео"],
    exportResolution: ["Resolution", "해상도", "解像度", "Độ phân giải", "Résolution", "Разрешение"],
    exportFrameRate: ["Frame rate", "프레임 레이트", "フレームレート", "Tốc độ khung hình", "Fréquence d'images", "Частота кадров"],
    exportStart: ["Export", "내보내기", "書き出す", "Xuất", "Exporter", "Экспортировать"],
    exportSave: ["Save video", "동영상 저장", "動画を保存", "Lưu video", "Enregistrer la vidéo", "Сохранить видео"],
    exportFailed: ["Could not export the video", "동영상을 내보내지 못했습니다", "動画を書き出せませんでした", "Không xuất được video", "Impossible d'exporter la vidéo", "Не удалось экспортировать видео"],
    fpsCounter: ["FPS counter", "FPS 카운터", "FPS カウンター", "Bộ đếm FPS", "Compteur FPS", "Счётчик FPS"],
    seconds: ["{0} s", "{0}초", "{0}秒", "{0} giây", "{0} s", "{0} с"],
    seekTo: ["Go to time", "시간으로 이동", "時間へ移動", "Đến thời điểm", "Aller à l'instant", "Перейти ко времени"],
    exportCancel: ["Cancel", "취소", "キャンセル", "Hủy", "Annuler", "Отмена"],
    exporting: ["Exporting…", "내보내는 중…", "書き出し中…", "Đang xuất…", "Exportation…", "Экспорт…"],
    exportDone: ["Saved the video", "동영상을 저장했습니다", "動画を保存しました", "Đã lưu video", "Vidéo enregistrée", "Видео сохранено"],
    exportNoAudio: ["This browser cannot encode audio, so the video is silent.", "이 브라우저는 오디오를 인코딩할 수 없어 소리 없이 저장됩니다.", "このブラウザは音声をエンコードできないため、無音で保存されます。", "Trình duyệt này không mã hóa được âm thanh nên video không có tiếng.", "Ce navigateur ne peut pas encoder l'audio : la vidéo sera muette.", "Этот браузер не может кодировать звук, видео будет без звука."],
    exportUnsupported: ["This browser cannot export video.", "이 브라우저는 동영상 내보내기를 지원하지 않습니다.", "このブラウザは動画の書き出しに対応していません。", "Trình duyệt này không hỗ trợ xuất video.", "Ce navigateur ne peut pas exporter de vidéo.", "Этот браузер не поддерживает экспорт видео."],
    tapIndicators: ["Tap indicators", "탭 표시", "タップ表示", "Hiển thị chạm", "Indicateurs de toucher", "Индикаторы касаний"],
    tapShow: ["Show", "표시", "表示", "Hiển thị", "Afficher", "Показывать"],
    tapStyle: ["Style", "스타일", "スタイル", "Kiểu", "Style", "Стиль"],
    tapSize: ["Size", "크기", "サイズ", "Kích thước", "Taille", "Размер"],
    tapOpacity: ["Opacity", "불투명도", "不透明度", "Độ đục", "Opacité", "Непрозрачность"],
    tapColor: ["Color", "색상", "色", "Màu", "Couleur", "Цвет"],
    tapOutline: ["Outline", "외곽선", "縁取り", "Viền", "Contour", "Обводка"],
    tapMotion: ["Movement", "움직임", "動き", "Chuyển động", "Mouvement", "Движение"],
    tapTrail: ["Trail length", "잔상 길이", "軌跡の長さ", "Độ dài vệt", "Longueur de la traînée", "Длина следа"],
    tapTrailStyle: ["Trail style", "잔상 스타일", "軌跡のスタイル", "Kiểu vệt", "Style de traînée", "Стиль следа"],
    tapRelease: ["Release effect", "뗄 때 효과", "離したときの効果", "Hiệu ứng khi nhấc tay", "Effet au relâchement", "Эффект при отпускании"],
    tapLastStep: ["Last step", "마지막 구간", "直前の区間", "Đoạn cuối", "Dernier segment", "Последний отрезок"],
    "skin:sonolus": ["Sonolus", "Sonolus", "Sonolus", "Sonolus", "Sonolus", "Sonolus"],
    "skin:thin": ["Thin", "얇은 링", "細いリング", "Vòng mảnh", "Anneau fin", "Тонкое кольцо"],
    "skin:glow": ["Glow", "발광", "グロー", "Phát sáng", "Lueur", "Свечение"],
    "skin:filled": ["Filled", "채운 원", "塗りつぶし", "Tô màu", "Rempli", "Заливка"],
    "skin:dot": ["Dot", "점", "ドット", "Chấm", "Point", "Точка"],
    "skin:solid": ["Solid", "단색 원", "ソリッド", "Hình tròn đặc", "Disque plein", "Сплошной круг"],
    "motion:recorded": ["Recorded points", "기록된 지점", "記録した点", "Theo điểm ghi", "Points enregistrés", "Записанные точки"],
    "motion:smooth": ["Smooth", "부드럽게", "なめらか", "Mượt", "Fluide", "Плавно"],
    "trailStyle:even": ["Even", "균일", "均一", "Đều", "Uniforme", "Ровный"],
    "trailStyle:taper": ["Taper", "가늘어짐", "先細り", "Thon dần", "Effilé", "Сужение"],
    "trailStyle:fade": ["Fade", "흐려짐", "フェード", "Mờ dần", "Fondu", "Затухание"],
    "trailStyle:taperFade": ["Taper and fade", "가늘어짐과 흐려짐", "先細りとフェード", "Thon và mờ dần", "Effilé et fondu", "Сужение и затухание"],
    "trailStyle:off": ["Off", "끔", "オフ", "Tắt", "Désactivé", "Выкл."],
    "release:none": ["None", "없음", "なし", "Không", "Aucun", "Нет"],
    "release:fade": ["Fade", "흐려짐", "フェード", "Mờ dần", "Fondu", "Затухание"],
    "release:shrink": ["Shrink", "축소", "縮小", "Thu nhỏ", "Rétrécir", "Сжатие"],
    "release:expand": ["Expand", "확대", "拡大", "Phóng to", "Agrandir", "Расширение"],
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

// localizes engine option titles, values and categories the way the built-in settings panel does
export function translateEngineText(text: string, language: string, fallback?: string): string {
    return translator(language)(text, fallback)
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
