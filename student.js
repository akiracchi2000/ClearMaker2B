// Configuration
const GAS_API_URL = 'https://script.google.com/macros/s/AKfycbwU-nJJ30L4LKQmazH7dNsXzuvc4JfyetCZ-Q-BTDmTMlCjYZLPIoRGFtvI5tt3OmfP/exec';

const APP_VERSION = '1.4.93';

// 通信まわりの設定
const GRADE_TIMEOUT_MS = 150000;        // 添削: 2分30秒で打ち切り
const DEFAULT_TIMEOUT_MS = 45000;       // 問題一覧・画像・保存
const GRADE_START_JITTER_MS = 800;      // 一斉送信を少しだけずらす（旧版は最大5秒待っていた）
const PROBLEM_LIST_CACHE_KEY = 'cm2b_problem_list_cache_v1';
const TEACHER_CODE_KEY = 'cm2b_teacher_code';
const PENDING_SAVES_KEY = 'cm2b_pending_saves_v1';
const PENDING_SAVES_MAX = 30;
const IMAGE_CACHE_NAME = 'cm2b-problem-images-v1';
const IMAGE_MEMORY_CACHE_MAX = 12;

// State
let state = {
    studentId: '',
    studentName: '',
    images: [],
    gradedProblem: null,
    isGrading: false,
};
let problemData = {};
const PROGRESS_STORAGE_PREFIX = 'student_problem_progress_';
const ACHIEVEMENT_STORAGE_PREFIX = 'student_achievement_stars_';

/* ------------------------------------------------------------------ */
/* 通信                                                                */
/* ------------------------------------------------------------------ */

class GasRequestError extends Error {
    constructor(message, options = {}) {
        super(message);
        this.name = 'GasRequestError';
        this.retryable = !!options.retryable;
        this.code = options.code || '';
        this.data = options.data || null;
    }
}

// 先生のテスト利用：管理者モードのときだけ、保存した管理者確認コードを送る（公開前・時間外でも使える）
function getTeacherCode() {
    if (!isAdminMode()) return '';
    try { return (localStorage.getItem(TEACHER_CODE_KEY) || '').trim(); } catch (error) { return ''; }
}

function askTeacherCode(message) {
    const input = window.prompt(message || '先生用のテストモードです。管理者確認コードを入力してください。\n（この端末に保存され、生徒への公開前や時間外でも使えるようになります）');
    if (input == null) return '';
    const code = String(input).trim();
    try {
        if (code) localStorage.setItem(TEACHER_CODE_KEY, code);
        else localStorage.removeItem(TEACHER_CODE_KEY);
    } catch (error) { /* noop */ }
    return code;
}

// GAS へ POST して JSON を受け取る。タイムアウト・HTMLエラーページ・通信断を分かりやすいエラーにする。
async function postToGas(body, options = {}) {
    const teacherCode = getTeacherCode();
    if (teacherCode && body && !body.teacherCode) body = Object.assign({}, body, { teacherCode });
    const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    let response;
    try {
        response = await fetch(GAS_API_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify(body),
            signal: controller ? controller.signal : undefined,
        });
    } catch (error) {
        if (error && error.name === 'AbortError') {
            throw new GasRequestError('サーバーからの応答が時間内に返ってきませんでした。通信状況を確認して、もう一度試してください。', { code: 'timeout' });
        }
        throw new GasRequestError('サーバーに接続できませんでした。通信状況を確認してください。', { retryable: true, code: 'network' });
    } finally {
        if (timer) clearTimeout(timer);
    }

    const text = await response.text();
    let json = null;
    try {
        json = JSON.parse(text);
    } catch (error) {
        // GAS が混雑時に返すHTMLのエラーページなど
        throw new GasRequestError(`サーバーが混み合っているか、一時的なエラーが起きました。(HTTP ${response.status})`, {
            retryable: true,
            code: 'invalid_response',
        });
    }

    if (!response.ok && !json.error) {
        throw new GasRequestError(`サーバーでエラーが発生しました。(HTTP ${response.status})`, {
            retryable: response.status >= 500 || response.status === 429,
            code: `http_${response.status}`,
            data: json,
        });
    }
    return json;
}

// 失敗したら少し待ってやり直す（retryable なエラーのときだけ）
async function postToGasWithRetry(body, options = {}) {
    const retries = options.retries == null ? 2 : options.retries;
    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            return await postToGas(body, options);
        } catch (error) {
            lastError = error;
            if (!error.retryable || attempt >= retries) break;
            if (typeof options.onRetry === 'function') options.onRetry(attempt + 1, error);
            await wait(1500 * (attempt + 1) + Math.floor(Math.random() * 1500));
        }
    }
    throw lastError;
}

// DOM Elements
const els = {
    appContent: document.querySelector('.app-content'),
    setupModal: document.getElementById('setup-modal'),
    studentIdInput: document.getElementById('student-id'),
    studentNameInput: document.getElementById('student-name'),
    problemPicker: document.getElementById('problem-picker'),
    problemAccordion: document.getElementById('problem-accordion'),
    problemSection: document.getElementById('problem-section'),
    roundSelect: document.getElementById('round-select'),
    problemSelect: document.getElementById('problem-select'),
    problemLoadStatus: document.getElementById('problem-load-status'),
    loadingText: document.getElementById('loading-text'),
    updateBanner: document.getElementById('update-banner'),
    updateReloadBtn: document.getElementById('update-reload-btn'),
    problemDisplay: document.getElementById('problem-display'),
    problemDisplayLabel: document.getElementById('problem-display-label'),
    problemDisplayImage: document.getElementById('problem-display-image'),
    problemDisplayMessage: document.getElementById('problem-display-message'),
    problemFitBtn: document.getElementById('problem-fit-btn'),
    startOtherTestBtn: document.getElementById('start-other-test-btn'),
    uraModeBanner: document.getElementById('ura-mode-banner'),
    achievementStars: document.getElementById('achievement-stars'),
    saveSetupBtn: document.getElementById('save-setup-btn'),
    userInfo: document.getElementById('user-info'),
    displayStudentId: document.getElementById('display-student-id'),
    settingsBtn: document.getElementById('settings-btn'),
    adminCheckBtn: document.getElementById('admin-check-btn'),

    cameraInput: document.getElementById('camera-input'),
    libraryInput: document.getElementById('library-input'),
    libraryBtn: document.getElementById('library-btn'),
    libraryHint: document.getElementById('library-hint'),
    addLibraryBtn: document.getElementById('add-library-btn'),
    cameraLibraryBtn: document.getElementById('camera-library-btn'),
    cameraHint: document.getElementById('camera-hint'),
    uploadBtn: document.getElementById('upload-btn'),
    previewContainer: document.getElementById('preview-container'),
    imagePreviewList: document.getElementById('image-preview-list'),
    addMoreBtn: document.getElementById('add-more-btn'),
    clearAllBtn: document.getElementById('clear-all-btn'),

    evaluateBtn: document.getElementById('evaluate-btn'),
    mismatchMessage: document.getElementById('mismatch-message'),
    loadingIndicator: document.getElementById('loading-indicator'),

    resultSection: document.getElementById('result-section'),
    resultBadge: document.getElementById('result-badge'),
    resultContent: document.getElementById('result-content'),
    toggleProblemBtn: document.getElementById('toggle-problem-btn'),
    gradedProblemDisplay: document.getElementById('graded-problem-display'),
    gradedProblemLabel: document.getElementById('graded-problem-label'),
    gradedProblemImage: document.getElementById('graded-problem-image'),
    gradedProblemMessage: document.getElementById('graded-problem-message'),
    gradedProblemFitBtn: document.getElementById('graded-problem-fit-btn'),
    screenshotBtn: document.getElementById('screenshot-btn'),
    newQuestionBtn: document.getElementById('new-question-btn'),

    cameraModal: document.getElementById('camera-modal'),
    cameraVideo: document.getElementById('camera-video'),
    cameraCanvas: document.getElementById('camera-canvas'),
    cameraShutterBtn: document.getElementById('camera-shutter-btn'),
    cameraSwitchBtn: document.getElementById('camera-switch-btn'),
    cameraCloseBtn: document.getElementById('camera-close-btn'),
};

let cameraState = {
    stream: null,
    facingMode: 'environment',
    hintTimer: null,
};

function init() {
    state.studentId = formatStudentId(localStorage.getItem('student_id') || '');
    state.studentName = localStorage.getItem('student_name') || '';

    if (state.studentId) localStorage.setItem('student_id', state.studentId);
    if (els.studentIdInput) els.studentIdInput.value = state.studentId;
    if (els.studentNameInput) els.studentNameInput.value = state.studentName;

    if (!state.studentId || !state.studentName) {
        els.setupModal.classList.remove('hidden');
    } else {
        updateUserInfo();
    }

    setupEventListeners();
    updateAdminCheckButton();
    fetchAndSetupProblems();
    // 前回保存できなかった添削結果があれば、少し待ってから送り直す
    setTimeout(() => flushPendingSaves().catch(error => console.error('Pending save flush failed', error)), 3000);
}

/* ------------------------------------------------------------------ */
/* 問題一覧（前回の一覧をすぐ表示し、裏で最新に更新する）                  */
/* ------------------------------------------------------------------ */

function readProblemListCache() {
    try {
        const cached = JSON.parse(localStorage.getItem(PROBLEM_LIST_CACHE_KEY) || 'null');
        if (cached && cached.data && typeof cached.data === 'object') return cached;
    } catch (error) {
        console.warn('Problem list cache is broken', error);
    }
    return null;
}

function writeProblemListCache(data) {
    try {
        localStorage.setItem(PROBLEM_LIST_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), data }));
    } catch (error) {
        console.warn('Problem list cache write failed', error);
    }
}

function setProblemLoadStatus(message, options = {}) {
    if (!els.problemLoadStatus) return;
    els.problemLoadStatus.textContent = '';
    if (!message) {
        els.problemLoadStatus.classList.add('hidden');
        return;
    }
    els.problemLoadStatus.className = `problem-load-status${options.isError ? ' is-error' : ''}`;
    const text = document.createElement('span');
    text.textContent = message;
    els.problemLoadStatus.appendChild(text);
    if (options.showRetry) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'secondary-btn problem-load-retry';
        retry.textContent = 'もう一度読み込む';
        retry.addEventListener('click', () => fetchAndSetupProblems());
        els.problemLoadStatus.appendChild(retry);
    }
}

function applyProblemData(rawData) {
    const currentRound = els.roundSelect.value;
    const currentProblemId = els.problemSelect.value;

    problemData = normalizeProblemData(rawData);
    renderProblemAccordion();
    const visibleRounds = getRoundSelectKeys();
    els.roundSelect.innerHTML = '<option value="">-- 回を選択 --</option>';
    visibleRounds.forEach(round => {
        const opt = document.createElement('option');
        opt.value = round;
        opt.textContent = round;
        els.roundSelect.appendChild(opt);
    });
    els.roundSelect.disabled = !els.uraModeBanner.classList.contains('hidden');

    // 表示中の回・問題があれば、そのまま選択を保つ
    if (currentRound && problemData[currentRound] && visibleRounds.includes(currentRound)) {
        els.roundSelect.value = currentRound;
        populateProblemSelect(currentRound);
        if (currentProblemId && problemData[currentRound].some(problem => problem.id === currentProblemId)) {
            els.problemSelect.value = currentProblemId;
        }
    } else if (!currentRound) {
        setProblemPickerVisible(true);
    }
}

let teacherCodeAskedOnce = false;

async function fetchAndSetupProblems() {
    // 管理者モードで初めて開いたときは、先生用のコードを聞いておく（キャンセルしたら生徒と同じ扱い）
    if (isAdminMode() && !getTeacherCode() && !teacherCodeAskedOnce) {
        teacherCodeAskedOnce = true;
        askTeacherCode();
    }
    const cached = readProblemListCache();
    const hasCached = !!(cached && Object.keys(cached.data).length);

    if (hasCached && !Object.keys(problemData).length) {
        applyProblemData(cached.data);
        setProblemLoadStatus('');
    } else if (!hasCached) {
        els.roundSelect.innerHTML = '<option value="">-- データ読込中... --</option>';
        els.roundSelect.disabled = true;
        els.problemSelect.disabled = true;
        setProblemLoadStatus('問題の一覧を読み込んでいます...');
    }

    try {
        const json = await postToGasWithRetry({ action: 'getProblems' }, { retries: 2 });
        if (json.status !== 'success' || !json.data) {
            throw new GasRequestError(json.error || '問題の一覧を取得できませんでした。', { code: json.errorCode || '' });
        }

        const changed = !hasCached || JSON.stringify(cached.data) !== JSON.stringify(json.data);
        writeProblemListCache(json.data);
        if (changed) applyProblemData(json.data);
        setProblemLoadStatus('');
    } catch (e) {
        console.error(e);
        const message = e && e.message ? e.message : '問題の一覧を取得できませんでした。';
        // 先生なのに止められた＝コードが違う。1回だけ聞き直してやり直す
        if (isAdminMode() && (e.code === 'not_open' || e.code === 'outside_hours') && !fetchAndSetupProblems.retriedWithCode) {
            fetchAndSetupProblems.retriedWithCode = true;
            if (askTeacherCode('管理者確認コードが違うか、まだ入力されていません。もう一度入力してください。\n（キャンセルすると生徒と同じ扱いになります）')) {
                return fetchAndSetupProblems();
            }
        }
        if (e.code === 'not_open') {
            // 生徒への公開前：前回の一覧（夏期など）も出さない
            try { localStorage.removeItem(PROBLEM_LIST_CACHE_KEY); } catch (error) { /* noop */ }
            applyProblemData({});
            els.roundSelect.innerHTML = '<option value="">-- まだ使えません --</option>';
            els.roundSelect.disabled = true;
            els.problemSelect.disabled = true;
            if (els.problemAccordion) els.problemAccordion.innerHTML = `<div class="problem-accordion-empty">${escapeHtml(message)}</div>`;
            setProblemLoadStatus(message, { isError: true, showRetry: false });
            return;
        }
        if (hasCached) {
            // 前回の一覧で続行できる。時間外などの理由だけ控えめに出す。
            setProblemLoadStatus(e.code === 'outside_hours' ? message : `最新の問題一覧を確認できませんでした（前回の一覧を表示しています）。${message}`, {
                isError: e.code === 'outside_hours',
                showRetry: e.code !== 'outside_hours',
            });
        } else {
            els.roundSelect.innerHTML = '<option value="">-- 読み込みに失敗しました --</option>';
            els.roundSelect.disabled = true;
            if (els.problemAccordion) els.problemAccordion.innerHTML = `<div class="problem-accordion-empty">${escapeHtml(message)}</div>`;
            setProblemLoadStatus(message, { isError: true, showRetry: e.code !== 'outside_hours' });
        }
    }
}
function updateUserInfo() {
    if (!state.studentId || !state.studentName) return;
    updateAchievementStars();
    els.displayStudentId.textContent = state.studentId + ' / ' + state.studentName;
    els.userInfo.classList.remove('hidden');
    updateAdminCheckButton();
}

function formatStudentId(value) {
    const text = String(value || '').trim();
    if (/^\d{1,4}$/.test(text)) return text.padStart(4, '0');
    return text;
}
function isAdminMode() {
    const params = new URLSearchParams(window.location.search);
    const id = String(state.studentId || "").trim().toLowerCase();
    return params.get('admin') === '1' || ['admin', 'teacher', 'sensei', '管理者', '先生'].includes(id);
}

function updateAdminCheckButton() {
    if (!els.adminCheckBtn) return;
    els.adminCheckBtn.classList.toggle('hidden', !isAdminMode());
}

async function validateSpreadsheetFromAdminButton() {
    if (!isAdminMode()) return;

    const adminCode = getTeacherCode() || askTeacherCode('管理者確認コードを入力してください。');
    if (!adminCode) return;

    const originalText = els.adminCheckBtn.textContent;
    els.adminCheckBtn.disabled = true;
    els.adminCheckBtn.textContent = '確認中';

    try {
        const json = await postToGas({ action: 'validateSpreadsheet', adminCode }, { timeoutMs: 90000 });
        const validation = json.validation || {};
        const errors = validation.errors || [];
        const warnings = validation.warnings || [];

        if (json.status === 'success') {
            const message = [
                'チェックOKです。（サーバーのキャッシュも更新しました）',
                `問題リスト: ${validation.problemSheetName || '一番左のシート'}`,
                `有効な問題数: ${validation.problemCount || 0}`,
                json.studentAccess ? `生徒への公開: ${json.studentAccess}` : '',
                validation.model ? `AIモデル: ${validation.model}（思考レベル: ${validation.thinkingLevel || '-'}）` : '',
                warnings.length ? `注意:\n${warnings.join('\n')}` : ''
            ].filter(Boolean).join('\n');
            alert(message);
            // 生徒画面の一覧も最新にしておく
            try { localStorage.removeItem(PROBLEM_LIST_CACHE_KEY); } catch (error) { /* noop */ }
            fetchAndSetupProblems();
        } else {
            if (/管理者確認コード/.test(json.error || '')) {
                try { localStorage.removeItem(TEACHER_CODE_KEY); } catch (error) { /* noop */ }
            }
            const message = json.error || (errors.length ? errors.join('\n') : 'チェックに失敗しました。');
            alert(message);
        }
    } catch (e) {
        console.error(e);
        alert(`チェックに失敗しました。通信状況やGASの設定を確認してください。\n${e.message || e}`);
    } finally {
        els.adminCheckBtn.disabled = false;
        els.adminCheckBtn.textContent = originalText;
    }
}

function getAchievementStorageKey() {
    if (!state.studentId) return '';
    return `${ACHIEVEMENT_STORAGE_PREFIX}${state.studentId}`;
}

function getAchievementStarCount() {
    const key = getAchievementStorageKey();
    if (!key) return 0;
    return Math.max(0, Number(localStorage.getItem(key) || 0) || 0);
}

function updateAchievementStars() {
    if (!els.achievementStars) return;
    const count = getAchievementStarCount();
    els.achievementStars.textContent = count > 0 ? '⭐'.repeat(count) : '';
}

function addAchievementStar() {
    const key = getAchievementStorageKey();
    if (!key) return;
    localStorage.setItem(key, String(getAchievementStarCount() + 1));
    updateAchievementStars();
}

function getRoundKeys() {
    return Object.keys(problemData);
}

/* ------------------------------------------------------------------ */
/* 学年の出し分け                                                       */
/*  生徒番号（4桁）の先頭1桁で学年を決め、回の名前が「中1」「中2」で始まる回は */
/*  その学年の生徒にだけ表示する。学年の付いていない回（登録回など）は全員に表示。 */
/*  学年が決まらない番号の生徒と、管理者モードでは全部の回を表示する。         */
/*  ※ 年度が替わって番号の付け方が変わったら、ここを書き換える。             */
/* ------------------------------------------------------------------ */
const GRADE_BY_STUDENT_ID_PREFIX = {
    '1': '中1', // 例: 1組5番 → 1105
    '0': '中2', // 例: 1組5番 → 0105（夏期講習から使っている番号）
};

function toHalfWidthDigits(value) {
    return String(value || '').replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));
}

function getStudentGrade(studentId = state.studentId) {
    const id = toHalfWidthDigits(studentId).trim();
    if (!/^\d{4}$/.test(id)) return '';
    return GRADE_BY_STUDENT_ID_PREFIX[id[0]] || '';
}

function getRoundGrade(round) {
    const match = toHalfWidthDigits(round).trim().match(/^中\s*(\d)/);
    return match ? `中${match[1]}` : '';
}

function isRoundVisibleForStudent(round) {
    if (isAdminMode()) return true;
    const roundGrade = getRoundGrade(round);
    if (!roundGrade) return true;
    const studentGrade = getStudentGrade();
    if (!studentGrade) return true;
    return roundGrade === studentGrade;
}

function getRoundSelectKeys() {
    return Object.keys(problemData).filter(isRoundVisibleForStudent);
}

function refreshRoundListForStudent() {
    const currentRound = els.roundSelect.value;
    applyProblemData(problemData);
    if (currentRound && !getRoundSelectKeys().includes(currentRound)) {
        // 別の学年の回を表示していたら、表示を消して選び直してもらう
        exitReviewMode();
        setUraModeVisible(false);
        clearProblemDisplay();
        resetImagesForNextProblem();
        els.resultSection.classList.add('hidden');
        clearMismatchMessage();
        els.roundSelect.value = '';
        populateProblemSelect('');
        setProblemPickerVisible(true);
        updateProblemAccordionActive('', '');
    }
}

function compareRoundDesc(a, b) {
    const aNumber = extractRoundNumber(a);
    const bNumber = extractRoundNumber(b);
    if (aNumber !== bNumber) return bNumber - aNumber;
    return String(b).localeCompare(String(a), 'ja', { numeric: true });
}

function extractRoundNumber(value) {
    const match = String(value || '').match(/\d+/);
    return match ? Number(match[0]) : -1;
}

function normalizeProblemData(data) {
    const normalized = {};
    Object.entries(data || {}).forEach(([round, problems]) => {
        normalized[round] = (Array.isArray(problems) ? problems : [])
            .map(problem => ({
                ...problem,
                id: normalizeProblemId(problem.id),
            }))
            .filter(problem => problem.id);
    });
    return normalized;
}

function normalizeProblemId(value) {
    return String(value || '')
        .trim()
        .replace(/[０-９]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
        .replace(/[^\dA-Za-z_-]/g, '');
}

function getSelectedProblem() {
    const round = els.roundSelect.value;
    const problemId = els.problemSelect.value;
    if (!round || !problemId || !problemData[round]) return null;
    return problemData[round].find(problem => problem.id === problemId) || null;
}

async function renderSelectedProblem() {
    const problem = getSelectedProblem();
    if (!problem) {
        clearProblemDisplay();
        return;
    }

    els.problemDisplayLabel.textContent = `${problem.label} (${problem.id})`;
    els.problemDisplay.classList.remove('hidden');
    els.problemDisplayImage.removeAttribute('src');
    setProblemImageFitMode(els.problemDisplayImage, els.problemFitBtn, false);
    els.problemFitBtn.classList.add('hidden');
    els.problemDisplayImage.alt = `${problem.label} の問題画像`;
    els.problemDisplayMessage.textContent = '問題画像を読み込んでいます...';

    try {
        const imageData = await getProblemImageData(problem);
        if (els.problemSelect.value !== problem.id) return;

        if (imageData) {
            els.problemDisplayImage.src = imageData;
            els.problemFitBtn.classList.remove('hidden');
            els.problemDisplayMessage.textContent = '';
        } else if (problem.imageUrl) {
            els.problemDisplayImage.src = problem.imageUrl;
            els.problemFitBtn.classList.remove('hidden');
            els.problemDisplayMessage.textContent = '';
        } else {
            els.problemDisplayImage.alt = '問題画像が見つかりません';
            els.problemDisplayMessage.textContent = '問題画像が見つかりません。';
        }
    } catch (e) {
        console.error(e);
        if (problem.imageUrl) {
            els.problemDisplayImage.src = problem.imageUrl;
            els.problemFitBtn.classList.remove('hidden');
            els.problemDisplayMessage.textContent = '';
        } else {
            els.problemDisplayImage.alt = '問題画像を読み込めませんでした';
            els.problemDisplayMessage.textContent = `問題画像を読み込めませんでした。${e.message ? ` (${e.message})` : ''}`;
        }
    }
}

async function fetchProblemImage(problemId) {
    const json = await postToGasWithRetry({ action: 'getProblemImage', problemId }, { retries: 2 });
    if (json.error) throw new GasRequestError(json.error, { code: json.errorCode || '' });
    return json.status === 'success' ? json.imageData : '';
}

/* ------------------------------------------------------------------ */
/* 問題画像のキャッシュ（同じ画像は2回目以降、端末から即表示）              */
/* ------------------------------------------------------------------ */

const problemImageMemory = new Map();
const problemImageInflight = new Map();

function getProblemImageCacheKey(problem) {
    const id = encodeURIComponent(problem.id);
    const version = encodeURIComponent(problem.imageVersion || 'v0');
    return `./__problem_image__/${id}?v=${version}`;
}

function rememberProblemImage(key, dataUrl) {
    problemImageMemory.delete(key);
    problemImageMemory.set(key, dataUrl);
    while (problemImageMemory.size > IMAGE_MEMORY_CACHE_MAX) {
        problemImageMemory.delete(problemImageMemory.keys().next().value);
    }
}

async function readProblemImageFromDevice(key) {
    if (!('caches' in window)) return '';
    try {
        const cache = await caches.open(IMAGE_CACHE_NAME);
        const response = await cache.match(key);
        return response ? await response.text() : '';
    } catch (error) {
        return '';
    }
}

async function writeProblemImageToDevice(problem, key, dataUrl) {
    if (!('caches' in window)) return;
    try {
        const cache = await caches.open(IMAGE_CACHE_NAME);
        // 同じ問題の古い版の画像を消してから保存する
        const prefix = new URL(`./__problem_image__/${encodeURIComponent(problem.id)}?`, window.location.href).href;
        const keys = await cache.keys();
        await Promise.all(keys
            .filter(request => request.url.startsWith(prefix))
            .map(request => cache.delete(request)));
        await cache.put(key, new Response(dataUrl, { headers: { 'Content-Type': 'text/plain' } }));
    } catch (error) {
        console.warn('Problem image device cache failed', error);
    }
}

async function getProblemImageData(problem) {
    if (!problem || !problem.id) return '';
    const key = getProblemImageCacheKey(problem);
    if (problemImageMemory.has(key)) {
        const dataUrl = problemImageMemory.get(key);
        rememberProblemImage(key, dataUrl);
        return dataUrl;
    }
    if (problemImageInflight.has(key)) return problemImageInflight.get(key);

    const task = (async () => {
        // バージョン情報がある画像だけ端末に保存する（差し替え時に古い画像が残らないように）
        if (problem.imageVersion) {
            const fromDevice = await readProblemImageFromDevice(key);
            if (fromDevice) {
                rememberProblemImage(key, fromDevice);
                return fromDevice;
            }
        }
        const dataUrl = await fetchProblemImage(problem.id);
        if (dataUrl) {
            rememberProblemImage(key, dataUrl);
            if (problem.imageVersion) writeProblemImageToDevice(problem, key, dataUrl);
        }
        return dataUrl;
    })();

    problemImageInflight.set(key, task);
    try {
        return await task;
    } finally {
        problemImageInflight.delete(key);
    }
}

function clearProblemDisplay() {
    els.problemDisplay.classList.add('hidden');
    els.problemDisplay.classList.remove('congratulations');
    els.problemDisplayLabel.textContent = '';
    els.problemDisplayImage.removeAttribute('src');
    setProblemImageFitMode(els.problemDisplayImage, els.problemFitBtn, false);
    els.problemFitBtn.classList.add('hidden');
    els.problemDisplayImage.alt = '問題画像';
    els.problemDisplayMessage.textContent = '';
}

function setProblemImageFitMode(image, button, fitPage) {
    if (!image || !button) return;
    image.classList.toggle('fit-page', fitPage);
    button.setAttribute('aria-pressed', fitPage ? 'true' : 'false');
    button.textContent = fitPage ? '横幅に合わせる' : '1ページ全体を表示する';
}

function toggleProblemImageFit(image, button) {
    if (!image || !button) return;
    setProblemImageFitMode(image, button, !image.classList.contains('fit-page'));
}

function setProblemPickerVisible(isVisible) {
    if (!els.problemPicker) return;
    const isUraMode = !els.uraModeBanner.classList.contains('hidden');
    els.problemPicker.classList.toggle('hidden', !isVisible);
    els.startOtherTestBtn.classList.toggle('hidden', isVisible && !isUraMode);
}

function setUraModeVisible(isVisible) {
    els.uraModeBanner.classList.toggle('hidden', !isVisible);
    if (!isVisible) {
        els.uraModeBanner.classList.remove('congratulations');
        els.uraModeBanner.textContent = '裏モード開放！';
    }
    els.roundSelect.disabled = isVisible;
}

function setupEventListeners() {
    els.roundSelect.addEventListener('change', (e) => {
        const round = e.target.value;
        setUraModeVisible(false);
        clearProblemDisplay();
        if (round) {
            selectStartProblemForRound(round);
        } else {
            populateProblemSelect('');
            setProblemPickerVisible(true);
            updateProblemAccordionActive('', '');
        }
    });

    if (els.problemAccordion) {
        els.problemAccordion.addEventListener('click', event => {
            const button = event.target.closest('[data-round]');
            if (!button || button.disabled) return;
            const round = button.getAttribute('data-round');
            const problemId = button.getAttribute('data-problem-id');
            if (problemId) {
                selectProblem(round, problemId);
            } else {
                selectStartProblemForRound(round);
            }
        });
    }

    els.problemSelect.addEventListener('change', () => {
        exitReviewMode();
        clearProblemDisplay();
        resetImagesForNextProblem();
        els.resultSection.classList.add('hidden');
        clearMismatchMessage();
        setProblemPickerVisible(false);
        renderSelectedProblem();
    });

    els.saveSetupBtn.addEventListener('click', () => {
        const rawId = els.studentIdInput.value.trim();
        const id = formatStudentId(rawId);
        const name = els.studentNameInput.value.trim();
        if (!rawId) {
            alert('生徒番号を入力してください。');
            return;
        }
        if (!name) {
            alert('氏名を入力してください。');
            return;
        }

        const previousRounds = getRoundSelectKeys().join('\n');
        els.studentIdInput.value = id;
        state.studentId = id;
        state.studentName = name;
        localStorage.setItem('student_id', id);
        localStorage.setItem('student_name', name);
        updateUserInfo();
        updateAdminCheckButton();
        els.setupModal.classList.add('hidden');
        // 生徒番号が変わって表示する学年が変わったら、回の一覧を作り直す
        if (Object.keys(problemData).length && getRoundSelectKeys().join('\n') !== previousRounds) {
            refreshRoundListForStudent();
        }
    });

    els.settingsBtn.addEventListener('click', () => {
        els.studentIdInput.value = state.studentId;
        els.studentNameInput.value = state.studentName;
        els.setupModal.classList.remove('hidden');
    });

    els.setupModal.addEventListener('click', (e) => {
        if (e.target === els.setupModal && state.studentId && state.studentName) {
            els.setupModal.classList.add('hidden');
        }
    });

    els.uploadBtn.addEventListener('click', openCamera);
    els.addMoreBtn.addEventListener('click', openCamera);
    // カメラの許可画面が出ない端末でも使えるように、画像フォルダ（写真）から選べるようにする
    const openLibrary = () => els.libraryInput.click();
    if (els.libraryBtn) els.libraryBtn.addEventListener('click', openLibrary);
    if (els.addLibraryBtn) els.addLibraryBtn.addEventListener('click', openLibrary);
    if (els.cameraLibraryBtn) {
        els.cameraLibraryBtn.addEventListener('click', () => {
            stopCamera();
            openLibrary();
        });
    }
    els.cameraShutterBtn.addEventListener('click', takePhoto);
    els.cameraSwitchBtn.addEventListener('click', switchCamera);
    els.cameraCloseBtn.addEventListener('click', stopCamera);
    els.evaluateBtn.addEventListener('click', evaluateAnswer);
    if (els.toggleProblemBtn) {
        els.toggleProblemBtn.addEventListener('click', toggleProblemFromResult);
    }
    if (els.problemFitBtn) {
        els.problemFitBtn.addEventListener('click', () => toggleProblemImageFit(els.problemDisplayImage, els.problemFitBtn));
    }
    if (els.gradedProblemFitBtn) {
        els.gradedProblemFitBtn.addEventListener('click', () => toggleProblemImageFit(els.gradedProblemImage, els.gradedProblemFitBtn));
    }
    if (els.adminCheckBtn) {
        els.adminCheckBtn.addEventListener('click', validateSpreadsheetFromAdminButton);
    }

    els.clearAllBtn.addEventListener('click', () => {
        state.images = [];
        els.cameraInput.value = '';
        if (els.libraryInput) els.libraryInput.value = '';
        renderThumbnails();
    });

    els.cameraInput.addEventListener('change', () => addImagesFromInput(els.cameraInput));
    if (els.libraryInput) els.libraryInput.addEventListener('change', () => addImagesFromInput(els.libraryInput));

    if (els.screenshotBtn) {
        els.screenshotBtn.addEventListener('click', saveReviewScreenshot);
    }

    els.newQuestionBtn.addEventListener('click', () => {
        exitReviewMode();
        clearProblemDisplay();
        state.images = [];
        els.cameraInput.value = '';
        renderThumbnails();
        els.resultSection.classList.add('hidden');
        hideGradedProblem();
        setProblemPickerVisible(true);
        applyPendingAppUpdate();
    });

    els.startOtherTestBtn.addEventListener('click', startOtherTest);

    if (els.updateReloadBtn) {
        els.updateReloadBtn.addEventListener('click', () => window.location.reload());
    }

    // 画面に戻ってきたときに、保存できていない結果があれば送り直す
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            flushPendingSaves().catch(error => console.error('Pending save flush failed', error));
        }
    });
}

/* ------------------------------------------------------------------ */
/* アプリの更新（授業中に勝手に再読み込みして撮影済みの写真を消さない）      */
/* ------------------------------------------------------------------ */

let pendingAppUpdate = false;

function isAppBusy() {
    return state.isGrading ||
        state.images.length > 0 ||
        !els.resultSection.classList.contains('hidden') ||
        !els.cameraModal.classList.contains('hidden');
}

function requestAppUpdate() {
    if (!isAppBusy()) {
        window.location.reload();
        return;
    }
    pendingAppUpdate = true;
    if (els.updateBanner) els.updateBanner.classList.remove('hidden');
}

function applyPendingAppUpdate() {
    if (pendingAppUpdate && !isAppBusy()) window.location.reload();
}

window.cm2bRequestAppUpdate = requestAppUpdate;

const HTML2CANVAS_URL = 'https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js';
let html2canvasLoader = null;

// 画像保存ボタンを押したときだけ html2canvas を読み込む（起動を軽くするため）
function loadHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve(window.html2canvas);
    if (html2canvasLoader) return html2canvasLoader;
    html2canvasLoader = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = HTML2CANVAS_URL;
        script.crossOrigin = 'anonymous';
        script.onload = () => window.html2canvas ? resolve(window.html2canvas) : reject(new Error('html2canvas not available'));
        script.onerror = () => reject(new Error('html2canvas load failed'));
        document.head.appendChild(script);
    }).catch(error => {
        html2canvasLoader = null;
        throw error;
    });
    return html2canvasLoader;
}

async function saveReviewScreenshot() {
    if (!els.resultSection || els.resultSection.classList.contains('hidden')) return;

    const originalText = els.screenshotBtn ? els.screenshotBtn.textContent : '';
    if (els.screenshotBtn) {
        els.screenshotBtn.disabled = true;
        els.screenshotBtn.textContent = '画像を作成中...';
    }

    try {
        try {
            await loadHtml2Canvas();
        } catch (loadError) {
            console.error(loadError);
            alert('画像保存の準備ができませんでした。通信状況を確認して、もう一度押してください。');
            return;
        }
        const canvas = await html2canvas(els.resultSection, {
            backgroundColor: '#ffffff',
            scale: Math.min(2, window.devicePixelRatio || 1),
            useCORS: true,
            removeContainer: true,
            onclone: clonedDoc => {
                clonedDoc.querySelectorAll('.screenshot-exclude').forEach(node => {
                    node.style.display = 'none';
                });
                const style = clonedDoc.createElement('style');
                style.textContent = `
                    *, *::before, *::after {
                        animation: none !important;
                        transition: none !important;
                        filter: none !important;
                        backdrop-filter: none !important;
                    }
                    #result-section,
                    #result-section * {
                        opacity: 1 !important;
                    }
                    #result-section {
                        background: #ffffff !important;
                        box-shadow: none !important;
                    }
                    .result-details,
                    .graded-problem-display,
                    .problem-display-image {
                        background: #ffffff !important;
                    }
                `;
                clonedDoc.head.appendChild(style);
            },
        });
        const link = document.createElement('a');
        const problem = state.gradedProblem || getSelectedProblem() || {};
        const safeId = String(problem.id || 'review').replace(/[^a-zA-Z0-9_-]/g, '_');
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        link.download = `clear-maker-review-${safeId}-${timestamp}.png`;
        link.href = canvas.toDataURL('image/png');
        link.click();
    } catch (error) {
        console.error(error);
        alert('添削画面の画像保存に失敗しました。もう一度試してください。');
    } finally {
        if (els.screenshotBtn) {
            els.screenshotBtn.disabled = false;
            els.screenshotBtn.textContent = originalText || '📷添削画面を画像で保存📷';
        }
    }
}
// 撮影・画像フォルダから選んだ画像を読み込んで追加する（読めない画像は飛ばして知らせる）
async function addImagesFromInput(inputEl) {
    const files = Array.from(inputEl.files || []);
    inputEl.value = '';
    if (!files.length) return;

    const buttons = [els.uploadBtn, els.libraryBtn, els.addMoreBtn, els.addLibraryBtn].filter(Boolean);
    const originalText = els.uploadBtn.innerHTML;
    let failed = 0;
    try {
        buttons.forEach(btn => { btn.disabled = true; });
        els.uploadBtn.innerHTML = '画像を処理中...';
        for (const file of files) {
            try {
                state.images.push(await readFile(file));
            } catch (error) {
                failed++;
                console.error('Image read failed', file && file.name, error);
            }
        }
        renderThumbnails();
        if (failed) {
            alert(failed === files.length
                ? '画像を読み込めませんでした。JPEG や PNG の写真を選んでください。'
                : `${files.length}枚のうち${failed}枚は読み込めませんでした。読み込めた画像だけ追加しています。`);
        }
    } finally {
        buttons.forEach(btn => { btn.disabled = false; });
        els.uploadBtn.innerHTML = originalText;
    }
}

function setLibraryButtonVisible(isVisible) {
    if (els.libraryBtn) els.libraryBtn.classList.toggle('hidden', !isVisible);
    if (els.libraryHint) els.libraryHint.classList.toggle('hidden', !isVisible);
}

function renderThumbnails() {
    els.imagePreviewList.innerHTML = '';

    if (state.images.length === 0) {
        els.previewContainer.classList.add('hidden');
        els.evaluateBtn.classList.add('hidden');
        els.uploadBtn.classList.remove('hidden');
        setLibraryButtonVisible(true);
        return;
    }

    state.images.forEach((img, index) => {
        const wrapper = document.createElement('div');
        wrapper.className = 'thumbnail-wrapper';

        const imgEl = document.createElement('img');
        imgEl.src = `data:${img.mimeType};base64,${img.data}`;

        const removeBtn = document.createElement('button');
        removeBtn.className = 'remove-thumb-btn';
        removeBtn.type = 'button';
        removeBtn.textContent = '×';
        removeBtn.onclick = () => {
            state.images.splice(index, 1);
            renderThumbnails();
        };

        wrapper.appendChild(imgEl);
        wrapper.appendChild(removeBtn);
        els.imagePreviewList.appendChild(wrapper);
    });

    els.uploadBtn.classList.add('hidden');
    setLibraryButtonVisible(false);
    els.previewContainer.classList.remove('hidden');
    els.evaluateBtn.classList.remove('hidden');
    els.resultSection.classList.add('hidden');
    exitReviewMode();
}

async function readFile(file) {
    const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
    return processImage(dataUrl);
}

function processImage(dataUrl, maxWidth = 1000, quality = 0.7) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            let width = img.width;
            let height = img.height;

            if (width > maxWidth) {
                height = Math.round((height * maxWidth) / width);
                width = maxWidth;
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, width, height);

            const resultDataUrl = canvas.toDataURL('image/jpeg', quality);
            const splitIndex = resultDataUrl.indexOf(',');
            const mimeType = resultDataUrl.substring(5, splitIndex).split(';')[0];
            const base64Data = resultDataUrl.substring(splitIndex + 1);

            resolve({ mimeType, data: base64Data });
        };
        img.onerror = reject;
        img.src = dataUrl;
    });
}

async function openCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        els.cameraInput.click();
        return;
    }

    try {
        els.cameraModal.classList.remove('hidden');
        // 許可画面が出ないなどでカメラが映らないときは、画像フォルダから選べることを知らせる
        if (els.cameraHint) {
            els.cameraHint.classList.add('hidden');
            clearTimeout(cameraState.hintTimer);
            cameraState.hintTimer = setTimeout(() => {
                const isShowing = !els.cameraModal.classList.contains('hidden');
                if (isShowing && !(els.cameraVideo.videoWidth > 0)) els.cameraHint.classList.remove('hidden');
            }, 5000);
        }
        await startStream();
    } catch (err) {
        console.error('Error opening camera:', err);
        els.cameraModal.classList.add('hidden');
        els.cameraInput.click();
    }
}

async function startStream() {
    if (cameraState.stream) {
        els.cameraVideo.srcObject = cameraState.stream;
        return;
    }

    const constraints = {
        video: {
            facingMode: cameraState.facingMode,
            width: { ideal: 1920 },
            height: { ideal: 1080 },
        },
        audio: false,
    };

    cameraState.stream = await navigator.mediaDevices.getUserMedia(constraints);
    els.cameraVideo.srcObject = cameraState.stream;
}

function stopCamera() {
    clearTimeout(cameraState.hintTimer);
    if (els.cameraHint) els.cameraHint.classList.add('hidden');
    els.cameraModal.classList.add('hidden');
}

async function switchCamera() {
    if (cameraState.stream) {
        cameraState.stream.getTracks().forEach(track => track.stop());
        cameraState.stream = null;
    }

    cameraState.facingMode = cameraState.facingMode === 'user' ? 'environment' : 'user';

    try {
        await startStream();
    } catch (err) {
        console.error('Error switching camera:', err);
        alert('カメラの切り替えに失敗しました。');
    }
}

function takePhoto() {
    const video = els.cameraVideo;
    const canvas = els.cameraCanvas;
    let width = video.videoWidth;
    let height = video.videoHeight;
    const maxWidth = 1000;

    // カメラの準備ができる前にシャッターを押すと、真っ白な画像が送られてしまうのを防ぐ
    if (!width || !height || video.readyState < 2) {
        alert('カメラの準備中です。画面に映ってから、もう一度シャッターを押してください。');
        return;
    }

    if (width > maxWidth) {
        height = Math.round((height * maxWidth) / width);
        width = maxWidth;
    }

    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(video, 0, 0, width, height);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
    const splitIndex = dataUrl.indexOf(',');
    const base64Data = dataUrl.substring(splitIndex + 1);

    state.images.push({
        mimeType: 'image/jpeg',
        data: base64Data,
    });

    renderThumbnails();
    stopCamera();
}

async function evaluateAnswer() {
    if (state.images.length === 0) return;

    if (!state.studentId) {
        alert('生徒番号の登録が必要です。');
        els.setupModal.classList.remove('hidden');
        return;
    }

    const problemId = els.problemSelect.value;
    const gradedProblem = getSelectedProblem();
    if (!problemId) {
        alert('回と問題を選択してください。');
        return;
    }

    if (state.isGrading) return;
    state.isGrading = true;
    els.evaluateBtn.disabled = true;
    els.evaluateBtn.classList.add('hidden');
    clearMismatchMessage();
    els.loadingIndicator.classList.remove('hidden');
    els.resultSection.classList.add('hidden');
    const stopProgress = startLoadingProgress();

    // 一斉に押されたときに少しだけ分散させる（旧版の最大5秒待ちを短縮）
    await wait(Math.floor(Math.random() * GRADE_START_JITTER_MS));

    try {
        const prompt = `
【重要】
最初に、指定された問題番号と画像内の問題が一致しているか確認してください。
もし全く異なる問題の解答であると判断した場合は、添削やフォーマット出力は行わず、次の文字列のみを出力してください。
指定した問題が間違っています

問題が一致している場合は、生徒の解答を添削してください。
判定は、解答した問題数の8割以上が正解なら「合格」、それ以外なら「再チャレンジ」としてください。
未回答・空欄・答えが書かれていない小問・読み取れない小問は、すべて不正解として総問題数に含めてください。例えば5問中2問正解で3問未回答なら、2問中2問正解ではなく5問中2問正解として不合格です。
生徒が途中式から書き始めている場合も、計算過程として正しければ正解として扱ってください。
雑談や無関係な話題は省略してください。

以下のフォーマットで出力してください。
[判定]
「合格」または「再チャレンジ」のどちらかのみ

[詳細]
結果: 例 5問中4問正解
読み取った解答と正誤:
各問題について、途中式や解説は省き、答えと正誤のみを書いてください。
未回答の小問も省略せず、「未回答設問: 不正解」と書いてください。
形式例:
(1) 正解: [答え]
(2) 不正解: [答え]

フィードバック:
不正解の問題がある場合のみ、問題番号、間違えた原因、正答、簡単な解法を必ず書いてください。
正答は、GASから渡される【登録済み正答】または【登録済み模範解答】の該当部分を使ってください。
簡単な解法は、GASから渡される【登録済み解説】または【登録済み模範解答】の該当部分を短く引用・要約してください。
登録済み情報がある場合、正答や解説を推測で新しく作らないでください。登録済み情報で判断できない場合だけ「登録済み解説を確認してください」と短く書いてください。
各不正解について、次の形を守ってください。
(問題番号) **原因:** [短く]
**正答:** [正しい答え]
**簡単な解法:** [2〜5文または短い式で、方針、途中の要点、最後の確認が分かる説明]
原因には、可能なら「たすき掛け」「因数分解」「平方完成」「判別式」「場合分け」など、復習すべきテーマ名を必ず含めてください。
全問正解の場合は、短いお祝いの言葉のみで構いません。
数式はKaTeX形式で書いてください。
不等号は \\le や \\ge、\\leq や \\geq ではなく、必ず2本線の \\leqq と \\geqq に統一してください。
分数は (11)/(3) のように書かず、必ず \\frac{11}{3} の形で書き、数式部分は $...$ で囲んでください。

[躓き明細]
不正解の小問のうち、生徒が何らかの回答・途中式・記述をしていて躓き原因を特定できるものだけ、「小問番号 | 躓き大分類 | 躓き小分類 | 原因詳細」の1行で出力してください。
未回答・空欄・読み取れないだけの小問は、躓き明細には出力しないでください。躓き明細に出力できる行がない場合は「なし」のみ。
大分類は「計算・式変形」「知識・解法」「問題の読み取り」「記述・提出」「その他」から1つ。小分類は、計算・式変形: 符号/計算/展開・因数分解/分数・約分/代入/その他、知識・解法: 公式/定義・性質/解法方針/場合分け/その他、問題の読み取り: 条件の見落とし/図表・グラフ/単位・範囲/その他、記述・提出: 答えの書き忘れ/途中式不足/判読不能/その他。`;

        const payload = {
            apiKey: 'server',
            isStudentApp: true,
            subject: 'other',
            problemId,
            userPrompt: prompt,
            images: {
                student: state.images,
            },
        };

        // GAS が混雑していた場合だけ自動で送り直す（AIの混雑はGAS側で再試行済み）
        const data = await postToGasWithRetry(payload, {
            timeoutMs: GRADE_TIMEOUT_MS,
            retries: 2,
            onRetry: () => setLoadingMessage('混み合っているため、自動で送り直しています...'),
        });
        els.loadingIndicator.classList.add('hidden');

        if (data.error) {
            throw new GasRequestError(data.error, { code: data.errorCode || '' });
        }

        const aiResponse = getAiResponseText(data);
        state.gradedProblem = gradedProblem;
        const badgeText = displayResult(aiResponse);
        if (badgeText) {
            saveResultWithRetry(aiResponse, problemId, gradedProblem).catch(error => {
                console.error('Failed to save result after grading', error);
                showSaveWarning(error);
            });
        }
    } catch (err) {
        console.error(err);
        alert('エラーが発生しました: ' + err.message);
        els.evaluateBtn.classList.remove('hidden');
    } finally {
        stopProgress();
        state.isGrading = false;
        els.loadingIndicator.classList.add('hidden');
        els.evaluateBtn.disabled = false;
        applyPendingAppUpdate();
    }
}

const DEFAULT_LOADING_MESSAGE = 'カガワ先生が添削中...';

function setLoadingMessage(message) {
    if (!els.loadingText) return;
    els.loadingText.dataset.message = message;
}

// 待ち時間の目安を表示する（何秒待っているか分かると、押し直しが減る）
function startLoadingProgress() {
    const started = Date.now();
    setLoadingMessage(DEFAULT_LOADING_MESSAGE);
    const render = () => {
        if (!els.loadingText) return;
        const seconds = Math.floor((Date.now() - started) / 1000);
        const message = els.loadingText.dataset.message || DEFAULT_LOADING_MESSAGE;
        const hint = seconds >= 40 ? '混み合っています。画面を閉じずにお待ちください' : '少しお待ちください';
        els.loadingText.textContent = '';
        els.loadingText.append(message, document.createElement('br'), `${hint}（${seconds}秒）`);
    };
    render();
    const timer = setInterval(render, 1000);
    return () => {
        clearInterval(timer);
        setLoadingMessage(DEFAULT_LOADING_MESSAGE);
    };
}

function getAiResponseText(data) {
    const parts = (data &&
        data.candidates &&
        data.candidates[0] &&
        data.candidates[0].content &&
        data.candidates[0].content.parts) || [];
    // 思考パートを除き、本文が複数パートに分かれていてもすべてつなげる
    const text = parts
        .filter(part => part && typeof part.text === 'string' && !part.thought)
        .map(part => part.text)
        .join('');

    if (text) return text;

    const finishReason = data &&
        data.candidates &&
        data.candidates[0] &&
        data.candidates[0].finishReason;
    throw new Error(finishReason
        ? `AIの添削結果を取得できませんでした。理由: ${finishReason}`
        : 'AIの添削結果を取得できませんでした。');
}

function displayResult(text) {
    if (text.includes('指定した問題が間違っています')) {
        showMismatchMessage('アップロードした画像と現在の問題が一致していないようです。問題番号と画像を確認して、もう一度添削してください。');
        els.evaluateBtn.classList.remove('hidden');
        return '';
    }

    let badgeText = '判定不明';
    let detailText = text;

    const badgeMatch = text.match(/\[判定\]\s*([^\n]+)/);
    if (badgeMatch) {
        badgeText = badgeMatch[1].trim();
        const detailSplit = text.split(/\[詳細\]/);
        if (detailSplit.length > 1) {
            detailText = detailSplit[1].trim();
        }
    } else if (text.includes("合格")) {
        badgeText = "合格";
    } else if (text.includes("再チャレンジ") || text.includes("見直し")) {
        badgeText = "再チャレンジ";
    }

    if (badgeText.includes("合格")) {
        els.resultBadge.className = "result-badge pass";
        els.resultBadge.textContent = "合格";
    } else {
        els.resultBadge.className = "result-badge retry";
        els.resultBadge.textContent = "再チャレンジ";
    }

    const resultHtml = processResultMarkdownToHtml(detailText);
    els.resultContent.innerHTML = resultHtml;
    renderMath(els.resultContent);

    els.resultSection.classList.remove("hidden");
    enterReviewMode();
    showGradedProblem().catch(error => console.error("Failed to show graded problem", error));
    clearMismatchMessage();
    return badgeText;
}

async function toggleProblemFromResult() {
    if (!els.gradedProblemDisplay) return;
    const shouldShow = els.gradedProblemDisplay.classList.contains("hidden");
    if (!shouldShow) {
        hideGradedProblem();
        return;
    }
    await showGradedProblem();
}

function enterReviewMode() {
    if (els.appContent) els.appContent.classList.add("review-mode");
}

function exitReviewMode() {
    if (els.appContent) els.appContent.classList.remove('review-mode');
}

function hideGradedProblem() {
    if (!els.gradedProblemDisplay || !els.toggleProblemBtn) return;
    els.gradedProblemDisplay.classList.add('hidden');
    els.toggleProblemBtn.setAttribute('aria-expanded', 'false');
    els.toggleProblemBtn.textContent = '問題を表示する';
}

async function showGradedProblem() {
    const problem = state.gradedProblem;
    if (
        !problem ||
        !els.gradedProblemDisplay ||
        !els.toggleProblemBtn ||
        !els.gradedProblemLabel ||
        !els.gradedProblemImage ||
        !els.gradedProblemMessage
    ) return;

    els.gradedProblemDisplay.classList.remove('hidden');
    els.toggleProblemBtn.setAttribute('aria-expanded', 'true');
    els.toggleProblemBtn.textContent = '問題を隠す';
    els.gradedProblemLabel.textContent = `${problem.label} (${problem.id})`;
    els.gradedProblemImage.removeAttribute('src');
    setProblemImageFitMode(els.gradedProblemImage, els.gradedProblemFitBtn, false);
    els.gradedProblemFitBtn.classList.add('hidden');
    els.gradedProblemMessage.textContent = '問題画像を読み込んでいます...';

    try {
        const imageData = await getProblemImageData(problem);
        if (els.gradedProblemDisplay.classList.contains('hidden')) return;
        if (imageData) {
            els.gradedProblemImage.src = imageData;
            els.gradedProblemFitBtn.classList.remove('hidden');
            els.gradedProblemMessage.textContent = '';
        } else if (problem.imageUrl) {
            els.gradedProblemImage.src = problem.imageUrl;
            els.gradedProblemFitBtn.classList.remove('hidden');
            els.gradedProblemMessage.textContent = '';
        } else {
            els.gradedProblemMessage.textContent = '問題画像が見つかりません。';
        }
    } catch (error) {
        console.error(error);
        if (problem.imageUrl) {
            els.gradedProblemImage.src = problem.imageUrl;
            els.gradedProblemFitBtn.classList.remove('hidden');
            els.gradedProblemMessage.textContent = '';
        } else {
            els.gradedProblemMessage.textContent = '問題画像を読み込めませんでした。';
        }
    }
}

function showSaveWarning(error) {
    if (!els.resultContent) return;
    const warning = document.createElement('div');
    warning.className = 'save-warning';
    warning.textContent = `添削結果の表示は完了しましたが、添削結果ログへの保存に失敗しました。先生にこの画面を見せてください。${error && error.message ? ` (${error.message})` : ''}`;
    els.resultContent.prepend(warning);
}

function processResultMarkdownToHtml(text) {
    const mathBlocks = [];
    const normalizeMathCommands = value => value
        .replace(/\\leq\b|\\le\b/g, '\\leqq')
        .replace(/\\geq\b|\\ge\b/g, '\\geqq');
    const storeMath = match => {
        const key = `MATHPLACEHOLDER${mathBlocks.length}END`;
        mathBlocks.push(normalizeMathCommands(match));
        return key;
    };

    let normalized = text
        .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$[^$\n]+?\$/g, storeMath)
        .replace(/\*{2}\s*(原因|正答|簡単な解法)\s*[:：]\s*\*{2}/g, '**$1:**')
        .replace(/(^|\n)(\s*(?:\(\d+\)\s*)?)(?:\*\*)?(原因|正答|簡単な解法)\s*[:：](?:\*\*)?\s*/g, '$1$2**$3:** ')
        .replace(/\\leqq\b/g, '≦')
        .replace(/\\geqq\b/g, '≧')
        .replace(/\\leq\b/g, '≦')
        .replace(/\\geq\b/g, '≧')
        .replace(/\\le\b/g, '≦')
        .replace(/\\ge\b/g, '≧')
        .replace(/\\lt\b/g, '<')
        .replace(/\\gt\b/g, '>')
        .replace(/(-?)\\frac\{([^{}]+)\}\{([^{}]+)\}/g, (_, sign, num, den) => storeMath(`$${sign}\\frac{${num}}{${den}}$`))
        .replace(/(-?)\s*\((-?\d+)\)\/\((-?\d+)\)/g, (_, sign, num, den) => storeMath(`$${sign}\\frac{${num}}{${den}}$`));

    let html = window.marked && typeof marked.parse === 'function'
        ? marked.parse(normalized, { breaks: true })
        : plainTextToHtml(normalized);

    html = html.replace(/\*\*(原因|正答|簡単な解法):\*\*/g, '<strong>$1:</strong>');

    // 数式は HTML として解釈されないようエスケープして戻す（$a<b$ などで表示が崩れるのを防ぐ）
    html = html.replace(/MATHPLACEHOLDER(\d+)END/g, (_, index) => escapeHtml(mathBlocks[Number(index)] || ''));
    return html;
}

// Markdownライブラリが読み込めなかったときの予備表示
function plainTextToHtml(text) {
    return escapeHtml(text)
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\n/g, '<br>');
}

function showMismatchMessage(message) {
    if (!els.mismatchMessage) return;
    els.mismatchMessage.textContent = message;
    els.mismatchMessage.classList.remove('hidden');
}

function clearMismatchMessage() {
    if (!els.mismatchMessage) return;
    els.mismatchMessage.textContent = '';
    els.mismatchMessage.classList.add('hidden');
}

function startOtherTest() {
    exitReviewMode();
    setUraModeVisible(false);
    clearProblemDisplay();
    resetImagesForNextProblem();
    clearMismatchMessage();
    els.resultSection.classList.add('hidden');
    els.roundSelect.value = '';
    populateProblemSelect('');
    setProblemPickerVisible(true);
    applyPendingAppUpdate();
}

function selectStartProblemForRound(round) {
    if (!round || !problemData[round] || problemData[round].length === 0) return;

    const startProblem = getStartProblemForRound(round) || problemData[round][0];
    selectProblem(round, startProblem.id);
}

function getStartProblemForRound(round) {
    const roundNumber = extractRoundNumber(round);
    const roundPart = roundNumber >= 0 ? String(roundNumber).padStart(2, '0') : '';
    if (roundPart) {
        const expectedEnd = `${roundPart}011`;
        const roundMatchedProblem = problemData[round].find(problem => normalizeProblemId(problem.id).endsWith(expectedEnd));
        if (roundMatchedProblem) return roundMatchedProblem;
    }
    return getProblemBySuffix(round, '011');
}

function getProblemBySuffix(round, suffix) {
    if (!round || !problemData[round]) return null;
    return problemData[round].find(problem => normalizeProblemId(problem.id).endsWith(suffix)) || null;
}

function selectProblem(round, problemId) {
    if (!round || !problemId || !problemData[round]) return;

    els.loadingIndicator.classList.add('hidden');
    setUraModeVisible(false);
    resetImagesForNextProblem();
    els.roundSelect.value = round;
    populateProblemSelect(round);
    els.problemSelect.value = problemId;
    setProblemPickerVisible(true);
    renderSelectedProblem();
    updateProblemAccordionActive(round, problemId);
}

function renderProblemAccordion() {
    if (!els.problemAccordion) return;
    const rounds = getRoundSelectKeys();
    if (rounds.length === 0) {
        els.problemAccordion.innerHTML = '<div class="problem-accordion-empty">表示できる問題がありません。</div>';
        return;
    }

    els.problemAccordion.innerHTML = rounds.map(round => {
        const problems = problemData[round] || [];
        const startProblem = getStartProblemForRound(round) || problems[0];
        const problemLabel = startProblem ? (startProblem.label || startProblem.id) : '問題がありません';
        const problemIdAttr = startProblem ? ` data-problem-id="${escapeHtml(startProblem.id)}"` : '';
        return `
            <button class="problem-round-button" type="button" data-round="${escapeHtml(round)}"${problemIdAttr} ${startProblem ? '' : 'disabled'}>
                <span class="problem-round-name">${escapeHtml(round)}</span>
                <span class="problem-round-meta">${escapeHtml(problemLabel)}</span>
            </button>
        `;
    }).join('');
}

function updateProblemAccordionActive(round, problemId) {
    if (!els.problemAccordion) return;
    els.problemAccordion.querySelectorAll('[data-round]').forEach(button => {
        const buttonProblemId = button.getAttribute('data-problem-id') || '';
        const isActive = button.getAttribute('data-round') === round && (!problemId || !buttonProblemId || buttonProblemId === problemId);
        button.classList.toggle('active', isActive);
    });
}

function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function populateProblemSelect(round) {
    els.problemSelect.innerHTML = '<option value="">-- 問題を選択 --</option>';
    if (round && problemData[round]) {
        problemData[round].forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.label;
            els.problemSelect.appendChild(opt);
        });
        els.problemSelect.disabled = false;
    } else {
        els.problemSelect.disabled = true;
    }
}

function resetImagesForNextProblem() {
    state.images = [];
    els.cameraInput.value = '';
    if (els.libraryInput) els.libraryInput.value = '';
    els.imagePreviewList.innerHTML = '';
    els.previewContainer.classList.add('hidden');
    els.evaluateBtn.classList.add('hidden');
    els.uploadBtn.classList.remove('hidden');
    setLibraryButtonVisible(true);
}

async function sendSavePayload(payload) {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const json = await postToGas(payload, { timeoutMs: DEFAULT_TIMEOUT_MS });
            if (json.error || json.status !== 'success') {
                throw new GasRequestError(json.error || '保存APIエラー', { retryable: true });
            }
            return json;
        } catch (e) {
            lastError = e;
            console.error(`Failed to save result to GAS (attempt ${attempt})`, e);
            if (attempt < 3) {
                await wait(1000 * attempt + Math.floor(Math.random() * 1000));
            }
        }
    }
    throw lastError || new Error('保存に失敗しました');
}

async function saveResultWithRetry(resultText, problemId, problem) {
    const payload = {
        action: 'saveResult',
        studentId: state.studentId,
        studentName: state.studentName,
        problemId: problemId || els.problemSelect.value || '',
        problemLabel: problem && problem.label ? problem.label : '',
        problemRound: problem ? findRoundForProblem(problem.id) : '',
        resultText,
        clientSavedAt: new Date().toISOString(),
    };

    try {
        const json = await sendSavePayload(payload);
        // つながったついでに、前に保存できなかった分も送る
        flushPendingSaves().catch(error => console.error('Pending save flush failed', error));
        return json;
    } catch (lastError) {
        const queued = addPendingSave(payload);
        const suffix = queued
            ? 'この端末に一時保存したので、次にアプリを開いたときに自動で送り直します。'
            : '通信状況を確認してもう一度試してください。';
        throw new Error(`添削結果ログへの保存に失敗しました。${suffix}${lastError && lastError.message ? ` (${lastError.message})` : ''}`);
    }
}

function findRoundForProblem(problemId) {
    return Object.keys(problemData).find(round => (problemData[round] || []).some(problem => problem.id === problemId)) || '';
}

function readPendingSaves() {
    try {
        const items = JSON.parse(localStorage.getItem(PENDING_SAVES_KEY) || '[]');
        return Array.isArray(items) ? items : [];
    } catch (error) {
        return [];
    }
}

function writePendingSaves(items) {
    try {
        if (items.length) localStorage.setItem(PENDING_SAVES_KEY, JSON.stringify(items));
        else localStorage.removeItem(PENDING_SAVES_KEY);
        return true;
    } catch (error) {
        console.warn('Pending save write failed', error);
        return false;
    }
}

function addPendingSave(payload) {
    const items = readPendingSaves();
    items.push(payload);
    return writePendingSaves(items.slice(-PENDING_SAVES_MAX));
}

let flushingPendingSaves = false;

async function flushPendingSaves() {
    if (flushingPendingSaves) return;
    const items = readPendingSaves();
    if (!items.length) return;
    flushingPendingSaves = true;
    try {
        const remaining = [];
        for (const item of items) {
            try {
                await sendSavePayload(item);
            } catch (error) {
                remaining.push(item);
            }
        }
        // 送っている間に増えた分も残す
        const isSameSave = (a, b) => a.clientSavedAt === b.clientSavedAt && a.problemId === b.problemId && a.studentId === b.studentId;
        const added = readPendingSaves().filter(item => !items.some(old => isSameSave(old, item)));
        writePendingSaves(remaining.concat(added));
    } finally {
        flushingPendingSaves = false;
    }
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function renderMath(element, attempt = 0) {
    if (typeof renderMathInElement !== 'function') {
        // KaTeX の読み込みを最大15秒待つ（読み込めない場合も無限に待ち続けない）
        if (attempt < 150) setTimeout(() => renderMath(element, attempt + 1), 100);
        return;
    }

    try {
        renderMathInElement(element, {
            delimiters: [
                { left: '$$', right: '$$', display: true },
                { left: '\\[', right: '\\]', display: true },
                { left: '$', right: '$', display: false },
                { left: '\\(', right: '\\)', display: false },
            ],
            throwOnError: false,
        });
    } catch (e) {
        console.error('KaTeX rendering error:', e);
    }
}


init();














