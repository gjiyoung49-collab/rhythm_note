/**
 * 리듬 노트 (RhythmNote) V3 — Google Apps Script 동기화 백엔드
 *
 * [초기 설정 순서]
 * 1. Google 시트를 새로 만들고 상단 메뉴 [확장 프로그램] > [Apps Script] 열기
 * 2. 기본 코드를 모두 지우고 이 파일(Code.gs) 내용을 통째로 붙여넣기 후 저장(Ctrl+S)
 * 3. 상단 함수 선택 드롭다운에서 `setup` 선택 후 [실행] (최초 권한 승인 진행)
 * 4. 하단 [실행 로그]에 출력된 RN_WRITE_KEY(본인용)와 RN_READ_KEY(파트너 공유용) 메모
 * 5. 우측 상단 [배포] > [새 배포] > 유형 [웹 앱]
 *    - 실행 주체: 나 (Me)
 *    - 액세스 권한: 모든 사용자 (Anyone)
 * 6. 생성된 웹 앱 URL(`/exec`)과 키를 리듬 노트 앱 [알림·공유] 탭에 입력
 *
 * [보안 원칙]
 * - 증상, 기분, 생리량, 기초체온(BBT), 배란 테스트(LH), 개인 메모 등 민감 정보는
 *   서버 허용 목록(화이트리스트)에서 원천 차단되어 시트에 기록되지 않습니다.
 * - 쓰기 키(RN_WRITE_KEY)와 읽기 키(RN_READ_KEY)가 완전히 분리되어 있습니다.
 * - 공유 링크를 무효화하려면 `rotateReadKey` 함수를 실행하세요.
 */

const SHEET_NAME = '리듬노트_동기화';
const PROP_WRITE_KEY = 'RN_WRITE_KEY';
const PROP_READ_KEY = 'RN_READ_KEY';

const MAX_RANGE_ITEMS = 24;
const MAX_NOTE_LEN = 120;

/* ---------------- 1. 관리 / 키 관리 함수 ---------------- */

function setup() {
  ensureSheet_();
  const props = PropertiesService.getScriptProperties();

  let writeKey = props.getProperty(PROP_WRITE_KEY);
  let readKey = props.getProperty(PROP_READ_KEY);

  if (!writeKey) {
    writeKey = generateKey_('rnw');
    props.setProperty(PROP_WRITE_KEY, writeKey);
  }
  if (!readKey) {
    readKey = generateKey_('rnr');
    props.setProperty(PROP_READ_KEY, readKey);
  }

  Logger.log('=== 리듬 노트 V3 초기 설정 완료 ===');
  Logger.log('시트 탭 이름: ' + SHEET_NAME);
  Logger.log('RN_WRITE_KEY (본인 앱 전용, 절대 공유 금지): ' + writeKey);
  Logger.log('RN_READ_KEY  (파트너 읽기 전용 링크용):      ' + readKey);
  Logger.log('이제 [배포] > [새 배포] > [웹 앱]으로 배포하고 /exec 주소를 복사하세요.');
}

function showCurrentKeys() {
  const props = PropertiesService.getScriptProperties();
  Logger.log('RN_WRITE_KEY: ' + (props.getProperty(PROP_WRITE_KEY) || '(미설정 - setup 실행 필요)'));
  Logger.log('RN_READ_KEY : ' + (props.getProperty(PROP_READ_KEY) || '(미설정 - setup 실행 필요)'));
}

function rotateReadKey() {
  const props = PropertiesService.getScriptProperties();
  const newKey = generateKey_('rnr');
  props.setProperty(PROP_READ_KEY, newKey);
  Logger.log('=== RN_READ_KEY 재발급 완료 ===');
  Logger.log('이전 파트너 공유 링크는 즉시 만료되었습니다.');
  Logger.log('새 RN_READ_KEY: ' + newKey);
  Logger.log('본인 앱 [알림·공유] 탭에 새 읽기 키를 입력하고 새 공유 링크를 전달하세요.');
}

function rotateWriteKey() {
  const props = PropertiesService.getScriptProperties();
  const newKey = generateKey_('rnw');
  props.setProperty(PROP_WRITE_KEY, newKey);
  Logger.log('=== RN_WRITE_KEY 재발급 완료 ===');
  Logger.log('새 RN_WRITE_KEY: ' + newKey);
  Logger.log('본인 앱 [알림·공유] 탭의 쓰기 키를 새 값으로 교체하세요.');
}

/* ---------------- 2. 웹 앱 엔드포인트 ---------------- */

function doGet(e) {
  try {
    const params = (e && e.parameter) ? e.parameter : {};
    const action = String(params.action || 'read');
    const key = String(params.key || '');

    const props = PropertiesService.getScriptProperties();
    const readKey = props.getProperty(PROP_READ_KEY) || '';
    const writeKey = props.getProperty(PROP_WRITE_KEY) || '';

    if (action === 'ping') {
      if (!safeEqual_(key, readKey) && !safeEqual_(key, writeKey)) {
        return jsonOut_({ ok: false, error: '인증 키가 올바르지 않습니다.' });
      }
      const role = safeEqual_(key, writeKey) ? 'write' : 'read';
      return jsonOut_({ ok: true, version: 3, role: role, serverTime: new Date().toISOString() });
    }

    if (action === 'read') {
      if (!readKey || !safeEqual_(key, readKey)) {
        return jsonOut_({ ok: false, error: '읽기 키(RN_READ_KEY)가 일치하지 않습니다.' });
      }
      const data = readLatestSnapshot_();
      if (!data) {
        return jsonOut_({ ok: true, hasData: false, payload: null });
      }
      return jsonOut_({ ok: true, hasData: true, payload: data });
    }

    return jsonOut_({ ok: false, error: '지원하지 않는 요청입니다.' });
  } catch (err) {
    return jsonOut_({ ok: false, error: '서버 오류: ' + err.message });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);

    const rawText = (e && e.postData && e.postData.contents) ? e.postData.contents : '';
    if (!rawText) {
      return jsonOut_({ ok: false, error: '요청 본문이 비어 있습니다.' });
    }

    let body;
    try {
      body = JSON.parse(rawText);
    } catch (_) {
      return jsonOut_({ ok: false, error: 'JSON 형식이 올바르지 않습니다.' });
    }

    const props = PropertiesService.getScriptProperties();
    const writeKey = props.getProperty(PROP_WRITE_KEY) || '';
    const incomingKey = String(body.writeKey || '');

    if (!writeKey || !safeEqual_(incomingKey, writeKey)) {
      return jsonOut_({ ok: false, error: '쓰기 키(RN_WRITE_KEY)가 일치하지 않습니다.' });
    }

    const sanitized = sanitizePublicPayload_(body.payload || {});
    saveSnapshot_(sanitized);

    return jsonOut_({
      ok: true,
      version: 3,
      updatedAt: sanitized.updatedAt
    });
  } catch (err) {
    return jsonOut_({ ok: false, error: '동기화 저장 오류: ' + err.message });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

/* ---------------- 3. 민감정보 원천 차단 화이트리스트 ---------------- */

function sanitizePublicPayload_(raw) {
  const nowIso = new Date().toISOString();
  const flags = raw.sharedFlags || {};
  const shareFertile = Boolean(flags.shareFertile !== false);
  const shareStats = Boolean(flags.shareStats !== false);
  const shareMessage = Boolean(flags.shareMessage !== false);

  const out = {
    schema: 'rhythmnote-public-v3',
    updatedAt: cleanStr_(raw.updatedAt, 40) || nowIso,
    currentDate: cleanDate_(raw.currentDate) || '',
    currentCycleDay: cleanNum_(raw.currentCycleDay, 1, 180),
    phase: cleanStr_(raw.phase, 24) || 'unknown',
    phaseLabel: cleanStr_(raw.phaseLabel, 40) || '',
    phaseTip: cleanStr_(raw.phaseTip, 120) || '',
    isPeriodActive: Boolean(raw.isPeriodActive),
    isDelayed: Boolean(raw.isDelayed),
    delayDays: cleanNum_(raw.delayDays, 0, 120) || 0,
    nextPeriodStart: cleanDate_(raw.nextPeriodStart) || '',
    nextPeriodEnd: cleanDate_(raw.nextPeriodEnd) || '',
    dDay: cleanNum_(raw.dDay, -120, 120),
    pmsStart: cleanDate_(raw.pmsStart) || '',
    pmsEnd: cleanDate_(raw.pmsEnd) || '',
    ovulationSource: '',
    avgCycle: shareStats ? cleanNum_(raw.avgCycle, 15, 65) : null,
    avgPeriod: shareStats ? cleanNum_(raw.avgPeriod, 1, 15) : null,
    fertileStart: shareFertile ? (cleanDate_(raw.fertileStart) || '') : '',
    fertileEnd: shareFertile ? (cleanDate_(raw.fertileEnd) || '') : '',
    ovulationDate: shareFertile ? (cleanDate_(raw.ovulationDate) || '') : '',
    statusNote: shareMessage ? cleanStr_(raw.statusNote, MAX_NOTE_LEN) : '',
    periodRanges: cleanRanges_(raw.periodRanges),
    predictedPeriodRanges: cleanRanges_(raw.predictedPeriodRanges),
    fertileRanges: shareFertile ? cleanRanges_(raw.fertileRanges) : [],
    ovulationDates: shareFertile ? cleanDateList_(raw.ovulationDates) : [],
    pmsRanges: cleanRanges_(raw.pmsRanges),
    sharedFlags: {
      shareFertile: shareFertile,
      shareStats: shareStats,
      shareMessage: shareMessage
    }
  };
  return out;
}

/* ---------------- 4. 시트 입출력 ---------------- */

function ensureSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange('A1:C1').setValues([['항목', '값', '수정시각']]);
    sh.getRange('A1:C1').setFontWeight('bold').setBackground('#F7ECE9');
    sh.setColumnWidth(1, 180);
    sh.setColumnWidth(2, 420);
    sh.setColumnWidth(3, 210);
    sh.setFrozenRows(1);
  }
  return sh;
}

function saveSnapshot_(payload) {
  const sh = ensureSheet_();
  const stamp = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');

  const rows = [
    ['항목', '값', '수정시각'],
    ['schema', payload.schema, stamp],
    ['updatedAt', payload.updatedAt, stamp],
    ['phaseLabel', payload.phaseLabel, stamp],
    ['currentCycleDay', payload.currentCycleDay === null ? '' : payload.currentCycleDay, stamp],
    ['nextPeriodStart', payload.nextPeriodStart, stamp],
    ['dDay', payload.dDay === null ? '' : payload.dDay, stamp],
    ['isDelayed', payload.isDelayed ? '예 (' + payload.delayDays + '일)' : '아니오', stamp],
    ['fertileWindow', payload.fertileStart ? (payload.fertileStart + ' ~ ' + payload.fertileEnd) : '(비공유)', stamp],
    ['ovulationDate', payload.ovulationDate || '(비공유)', stamp],
    ['avgCycle_avgPeriod', payload.avgCycle !== null ? (payload.avgCycle + '일 / ' + payload.avgPeriod + '일') : '(비공유)', stamp],
    ['statusNote', payload.statusNote || '', stamp],
    ['payload_json', JSON.stringify(payload), stamp]
  ];

  sh.clearContents();
  sh.getRange(1, 1, rows.length, 3).setValues(rows);
  sh.getRange('A1:C1').setFontWeight('bold').setBackground('#F7ECE9');
}

function readLatestSnapshot_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) return null;

  const lastRow = sh.getLastRow();
  if (lastRow < 2) return null;

  const values = sh.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0]) === 'payload_json' && values[i][1]) {
      return JSON.parse(String(values[i][1]));
    }
  }
  return null;
}

/* ---------------- 5. 유틸리티 ---------------- */

function generateKey_(prefix) {
  return prefix + '_' + Utilities.getUuid().replace(/-/g, '') +
    Utilities.getUuid().replace(/-/g, '').slice(0, 8);
}

function safeEqual_(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function cleanStr_(val, maxLen) {
  if (val === null || val === undefined) return '';
  return String(val).replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function cleanDate_(val) {
  const s = String(val || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function cleanNum_(val, minVal, maxVal) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!isFinite(n)) return null;
  const rounded = Math.round(n);
  if (rounded < minVal || rounded > maxVal) return null;
  return rounded;
}

function cleanRanges_(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < Math.min(arr.length, MAX_RANGE_ITEMS); i++) {
    const item = arr[i];
    if (!item) continue;
    const s = cleanDate_(item.start);
    const e = cleanDate_(item.end);
    if (s && e) out.push({ start: s, end: e });
  }
  return out;
}

function cleanDateList_(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (let i = 0; i < Math.min(arr.length, MAX_RANGE_ITEMS); i++) {
    const d = cleanDate_(arr[i]);
    if (d) out.push(d);
  }
  return out;
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
