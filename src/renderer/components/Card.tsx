// 카드 = 칸 1개: [헤더 40: @라벨·상태·⋮][본문 xterm][툴바 52: 첨부·입력창·Send].
// 입력창은 위쪽으로 커져 터미널 영역 크기는 바뀌지 않는다. 설정에서 입력 막대를 끄면 툴바 없이 본문만(터미널에 직접 입력). 레이아웃 선택은 탭 바 선택기가 맡는다(카드에는 레이아웃 버튼·최대화 없음).

import { useEffect, useRef, useState } from 'preact/hooks';

import type { PaneViewDto } from '../../shared/api';
import { INSERT_EVENT, insertAt, mentionsFor, type InsertDetail } from '../../shared/attach';
import { inputHeight } from '../composer';
import { t } from '../i18n';
import { safeIpc } from '../ipc';
import { SPLIT_END_EVENT } from '../layout';
import { attachTerminal, FONT_EVENT, getTerminal, SEARCH_DECORATIONS } from '../terminals';
import { StatusDot, statusLabel } from './StatusDot';

interface CardProps {
  tabId: string;
  pane: PaneViewDto;
  active: boolean;
  disconnected: boolean;
  /** 입력 막기(종료 처리 중). 끊김 오버레이는 띄우지 않는다. */
  locked: boolean;
  onActivate: () => void;
  onInfo: (pane: string) => void;
  onReconnect: () => void;
  /** 리드 카드 배너 문구(없으면 null): 이어가기 안내(-r 로 시작했고 팀원 카드가 아직 없을 때), 로그인 실패 안내. */
  banner: string | null;
  onDismissBanner: () => void;
  /** 파일 드래그 중 이 카드가 놓을 대상(드롭 표시). */
  dropTarget: boolean;
  /** 사용자에게 보일 오류(현재 언어). */
  onError: (msg: string) => void;
  /** 입력 막대(툴바) 표시. false면 툴바를 그리지 않고 카드를 누르면 터미널에 포커스. */
  showInputBar: boolean;
  /** ⋮ "폴더 추가…": 리드 카드 입력창에 /add-dir. 리드 카드가 없으면 null(비활성). */
  onAddDir: (() => void) | null;
  /** 다시 시작 칩: 리드 카드이고 리드 프로그램이 끝났을 때만(팀원 카드는 항상 null). resume=true면 -r로 이어서. */
  onRestartLead: ((resume: boolean) => void) | null;
}

/** 크기 변경이 끝난 뒤 cols·rows 계산까지 기다리는 시간. */
const RESIZE_DEBOUNCE_MS = 150;
/** 검색 애드온이 세는 일치 수 상한(highlightLimit 기본값). 이 수에 닿으면 "+"를 붙인다. */
const FIND_LIMIT = 1000;

/**
 * ⋮ 메뉴가 열린 동안만 창에 듣는다(탭 바 ▾ 메뉴와 같은 방식): 메뉴(⋮ 버튼 포함) 밖을 누르면 닫고, Esc는 닫고 ⋮ 버튼으로
 * 포커스를 돌려주고(메뉴 항목이 사라지며 포커스가 body로 떨어지지 않게), 창이 포커스를 잃으면 닫는다.
 * 바깥 누름은 막지 않아 누른 곳(터미널·입력창·다른 카드)의 동작은 그대로다. ⋮ 버튼 누름은 메뉴 안이라 버튼의 토글이 닫는다(닫혔다 다시 열리지 않게).
 *
 * Args:
 *   win: 듣는 곳(window).
 *   wrap: 메뉴와 ⋮ 버튼을 감싼 요소(지금 값).
 *   close: 닫기. refocus가 true면 ⋮ 버튼으로 포커스를 돌려준다.
 *
 * Returns:
 *   해제 함수(메뉴가 닫히거나 카드가 사라질 때 effect 정리로 부른다).
 */
export function watchMenuClose(win: Pick<Window, 'addEventListener' | 'removeEventListener'>, wrap: () => Node | null, close: (refocus: boolean) => void): () => void {
  const onDown = (e: PointerEvent): void => { if (!wrap()?.contains(e.target as Node)) close(false); };
  const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') close(true); };
  const onBlur = (): void => close(false);
  win.addEventListener('pointerdown', onDown);
  win.addEventListener('keydown', onKey);
  win.addEventListener('blur', onBlur);
  return () => {
    win.removeEventListener('pointerdown', onDown);
    win.removeEventListener('keydown', onKey);
    win.removeEventListener('blur', onBlur);
  };
}

/** 팀원 카드. */
export function Card(props: CardProps) {
  const { tabId, pane, active, disconnected, showInputBar } = props;
  const noInput = disconnected || props.locked;
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const menuBtnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  // 입력 막대를 숨기면 ⋮ 메뉴를 닫는다(키보드로 연 메뉴가 다시 켤 때 열린 채로 나타나지 않게)
  useEffect(() => { if (!showInputBar) setMenuOpen(false); }, [showInputBar]);
  // 바깥 누름·Esc·창 포커스 잃음에 닫는다. 열린 동안만 듣는다(카드가 많아도 듣는 곳은 열린 메뉴 하나뿐)
  useEffect(() => {
    if (!menuOpen) return;
    return watchMenuClose(window, () => menuRef.current, (refocus) => {
      setMenuOpen(false);
      if (refocus) menuBtnRef.current?.focus();
    });
  }, [menuOpen]);
  const [sending, setSending] = useState(false);
  const paneId = pane.paneId;
  // 이벤트·비동기 경로에서 최신 값을 쓰기 위한 참조
  const textRef = useRef(text);
  textRef.current = text;
  const caretAfter = useRef<number | null>(null);
  const noInputRef = useRef(noInput);
  noInputRef.current = noInput;
  const propsRef = useRef(props);
  propsRef.current = props;
  // 스크롤백 검색 막대(Ctrl+Shift+F). 막대에 포커스가 있을 때만 키를 가로챈다
  const findRef = useRef<HTMLInputElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [found, setFound] = useState<{ index: number; count: number } | null>(null);

  /** 입력창 커서(선택) 위치에 글을 넣고 그 뒤로 커서를 옮긴다(전송은 사용자가). */
  const insertSnippet = (snippet: string): void => {
    if (!snippet) return;
    const ta = inputRef.current;
    const cur = textRef.current;
    const r = insertAt(cur, ta?.selectionStart ?? cur.length, ta?.selectionEnd ?? cur.length, snippet);
    textRef.current = r.value;
    caretAfter.current = r.caret;
    setText(r.value);
  };
  // 값이 반영된 뒤 커서·포커스 복원(자동 높이는 아래 fitInput 효과가 다시 잼)
  useEffect(() => {
    const ta = inputRef.current;
    const c = caretAfter.current;
    if (c === null) return;
    // 입력창이 없을 때(입력 막대 숨김) 남은 커서 위치가 다시 켠 뒤에 적용되지 않게 먼저 비운다
    caretAfter.current = null;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(c, c);
  }, [text]);

  // 창 전체 드롭·폴더 추가 등 바깥에서 오는 삽입 요청
  useEffect(() => {
    const onInsert = (e: Event): void => {
      const d = (e as CustomEvent<InsertDetail>).detail;
      if (d.tabId !== tabId || d.pane !== paneId) return;
      if (noInputRef.current) {
        propsRef.current.onError(t('card.noInput'));
        return;
      }
      if (d.command && textRef.current.trim()) {
        propsRef.current.onError(t('card.clearLeadFirst'));
        return;
      }
      insertSnippet(d.text);
    };
    window.addEventListener(INSERT_EVENT, onInsert);
    return () => window.removeEventListener(INSERT_EVENT, onInsert);
  }, [tabId, paneId]);

  const attach = async (kind: 'image' | 'any'): Promise<void> => {
    const paths = await safeIpc(() => window.ctd.pickFiles(kind), [] as string[], props.onError, t('action.pickFiles'));
    if (!paths.length) {
      inputRef.current?.focus();
      return;
    }
    const m = mentionsFor(paths);
    if (m.rejected.length) props.onError(m.rejected.join('\n'));
    if (m.text) insertSnippet(m.text);
    else inputRef.current?.focus();
  };

  // Ctrl+V: 클립보드에 글 없이 이미지만 있으면 PNG로 저장해 경로를 넣는다. 글이 있으면 기본 붙여넣기(엑셀 셀 복사 등은 글+이미지)
  const onPaste = (e: ClipboardEvent): void => {
    const dt = e.clipboardData;
    if (!dt || dt.getData('text/plain')) return;
    // Chromium은 비트맵이 있을 때만 image 파일 항목을 만든다. 항목이 없어도(JFIF만 등) main에 묻고, 이미지가 없으면 조용히 무시.
    // 글이 없으면 textarea 기본 붙여넣기는 아무것도 넣지 않으므로 기본 동작은 그대로 둬도 된다
    const hasImage = [...dt.items].some((i) => i.kind === 'file' && i.type.startsWith('image/'));
    if (hasImage) e.preventDefault();
    void safeIpc(() => window.ctd.saveClipboardImage(), { ok: false, error: t('clip.saveFailed') }).then((r) => {
      if (!r.ok || !r.path) {
        if (hasImage || !r.noImage) props.onError(r.error ?? t('clip.saveFailed'));
        return;
      }
      const m = mentionsFor([r.path]);
      if (m.rejected.length) props.onError(m.rejected.join('\n'));
      insertSnippet(m.text);
    });
  };

  // 터미널 부착 + 카드 크기 → fit 계산 → psmux 칸 크기(resize-window) 동기화
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    // 재동기화는 터미널을 새로 만들 때만(기존 터미널은 화면을 이미 갖고 있음). 터미널은 칸의 현재 크기로 만들고,
    // 보이는 카드면 먼저 카드 크기에 맞춘(fit → resize-window) 뒤 캡처를 요청한다. 같은 control mode 큐라
    // resize-window가 capture-pane보다 먼저 실행돼 캡처 줄 수 = 터미널 행 수. 숨겨진 탭은 칸 크기 그대로 캡처
    const created = !getTerminal(tabId, paneId);
    const pt = attachTerminal(tabId, paneId, el, pane.cols, pane.rows);
    let timer: number | undefined;
    const sync = (): void => {
      // 분할 경계선 드래그 중에는 CSS만 바뀐다. 칸 크기는 드래그가 끝난 뒤(SPLIT_END_EVENT) 한 번에 맞춘다
      if (el.closest('[data-splitting]')) return;
      if (el.clientWidth < 50 || el.clientHeight < 50) return; // 숨겨진 탭의 카드는 마지막 크기 유지
      const d = pt.fit.proposeDimensions();
      if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return;
      const cols = Math.max(20, d.cols);
      const rows = Math.max(5, d.rows);
      if (pt.term.cols !== cols || pt.term.rows !== rows) pt.term.resize(cols, rows);
      if (!pt.lastSent || pt.lastSent.cols !== cols || pt.lastSent.rows !== rows) {
        pt.lastSent = { cols, rows };
        window.ctd.resizePane(tabId, paneId, cols, rows);
      }
    };
    const schedule = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(sync, RESIZE_DEBOUNCE_MS);
    };
    // detail = 탭 ID(카드 분할선) 또는 null(사이드바 폭 조절: 모든 탭)
    const onSplitEnd = (e: Event): void => {
      const d = (e as CustomEvent<string | null>).detail;
      if (d === tabId || d === null) schedule();
    };
    if (created) {
      sync();
      window.ctd.requestResync(tabId, paneId);
    }
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    window.addEventListener(SPLIT_END_EVENT, onSplitEnd);
    window.addEventListener(FONT_EVENT, schedule);
    return () => {
      ro.disconnect();
      window.removeEventListener(SPLIT_END_EVENT, onSplitEnd);
      window.removeEventListener(FONT_EVENT, schedule);
      window.clearTimeout(timer);
    };
  }, [tabId, paneId]);

  // 입력창 자동 높이(1줄 → 최대 약 6줄 132, 그 이상은 입력창 안에서 스크롤). 여러 줄일 때만 툴바 위로 겹쳐 커진다.
  // 줄바꿈은 폭에 따라 달라지므로 값이 바뀔 때뿐 아니라 입력창 폭이 바뀔 때(카드 크기·레이아웃·탭 전환)도 다시 잰다
  const fitInput = (): void => {
    const ta = inputRef.current;
    if (!ta) return;
    if (ta.value === '') {
      ta.style.height = '';
      return;
    }
    ta.style.height = 'auto';
    const h = inputHeight(ta.value, ta.scrollHeight);
    ta.style.height = h === null ? '' : `${h}px`;
  };
  useEffect(fitInput, [text]);
  useEffect(() => {
    const slot = inputRef.current?.closest('.composer-slot');
    if (!slot) return;
    // 슬롯 높이는 36 고정이라 입력창 높이를 바꿔도 다시 호출되지 않는다. 입력 막대를 다시 켜면 새 슬롯을 관찰
    const ro = new ResizeObserver(fitInput);
    ro.observe(slot);
    return () => ro.disconnect();
  }, [showInputBar]);

  /** 검색: 'type'은 입력 중(현재 일치에 머무름), 'next'·'prev'는 다음·이전 일치로 이동하며 스크롤한다. */
  const runFind = (dir: 'type' | 'next' | 'prev', q = query, cs = matchCase): void => {
    const s = getTerminal(tabId, paneId)?.search;
    if (!s) return;
    if (!q) {
      s.clearDecorations();
      setFound(null);
      return;
    }
    const opts = { caseSensitive: cs, incremental: dir === 'type', decorations: SEARCH_DECORATIONS };
    const hit = dir === 'prev' ? s.findPrevious(q, opts) : s.findNext(q, opts);
    if (!hit) setFound({ index: -1, count: 0 });
  };
  const openFind = (): void => {
    if (!findRef.current) setFindOpen(true);
    findRef.current?.focus();
    findRef.current?.select();
  };
  /** 막대를 닫고 강조를 지운 뒤(아래 효과 정리) 맨 아래로 돌아가 터미널에 포커스. */
  const closeFind = (): void => {
    setFindOpen(false);
    setFound(null);
    const term = getTerminal(tabId, paneId)?.term;
    // 애드온이 현재 일치를 선택해 둔다: 남기면 다음 Ctrl+C가 C-c 대신 그 글을 복사한다
    term?.clearSelection();
    term?.scrollToBottom();
    term?.focus();
  };
  useEffect(() => {
    if (!findOpen) return;
    const s = getTerminal(tabId, paneId)?.search;
    const sub = s?.onDidChangeResults((r) => setFound({ index: r.resultIndex, count: r.resultCount }));
    findRef.current?.focus();
    findRef.current?.select();
    if (query) runFind('type');
    return () => {
      sub?.dispose();
      s?.clearDecorations();
    };
  }, [findOpen, tabId, paneId]);
  const onFindKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    runFind(e.shiftKey ? 'prev' : 'next');
  };
  const findCount = !found ? '' : found.count === 0 ? t('card.findNone')
    : `${found.index >= 0 ? `${found.index + 1}/` : ''}${found.count}${found.count >= FIND_LIMIT ? '+' : ''}`;

  const empty = !text.trim();
  const send = async (): Promise<void> => {
    if (empty || sending || noInput) return; // 빈 입력 무시(빈 Enter가 프롬프트 제안을 전송할 수 있음)
    setSending(true);
    const ok = await safeIpc(() => window.ctd.sendInput(tabId, paneId, text), false, props.onError, t('action.sendMessage'));
    setSending(false);
    if (ok) setText('');
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    // 한글 IME 조합 중 Enter는 조합 확정용이므로 전송하지 않음
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void send();
    }
  };

  const label = pane.label;
  const temp = label.source === 'fallback';
  // 팀원 탭은 팀 색으로 채우고 테두리도 같은 색(CSS 변수로 넘겨 입력 포커스 때 테두리만 accent로 바뀔 수 있게)
  const tagStyle = label.isLead ? { color: label.color } : temp ? undefined : { '--tag-bg': label.color, '--tag-fg': label.textColor };
  const status = pane.waiting ? 'approval' : pane.working ? 'working' : null;
  const menuItem = (text: string, onClick: () => void, disabled = false) => (
    // 메뉴 항목은 닫히면서 사라지므로 ⋮ 버튼에 먼저 포커스를 둔다: 칸 정보 창이 닫힌 뒤 이 버튼으로 돌아온다(계정 메뉴와 같은 방식)
    <button role="menuitem" disabled={disabled} onClick={() => { setMenuOpen(false); menuBtnRef.current?.focus(); onClick(); }}>{text}</button>
  );

  // 이름표 태그는 aria-hidden이라 상태(승인 대기·작업 중)는 카드 이름에 붙여 읽힌다(헤더의 상태 점이 하던 역할)
  const cardName = `${temp ? paneId : `@${label.name}`}${status ? `, ${statusLabel(status)}` : ''}`;

  // 입력 막대가 없으면 카드 어디를 눌러도 바로 터미널에 입력되게 한다. pointerdown 뒤 mousedown 기본 동작이
  // 포커스를 다시 정하므로(빈 곳은 포커스 해제) 그 뒤에 맞춘다. 버튼(배너 ×·다시 연결)은 그 버튼의 동작을 따른다
  const activate = (e: PointerEvent): void => {
    props.onActivate();
    if (showInputBar || (e.target as Element | null)?.closest('button, .card__find')) return;
    window.setTimeout(() => getTerminal(tabId, paneId)?.term.focus(), 0);
  };

  return (
    <section class={`card${active ? ' is-active' : ''}${pane.waiting ? ' card--waiting' : ''}${showInputBar ? '' : ' card--bare'}${props.locked ? ' card--locked' : ''}${props.dropTarget ? ' is-drop-target' : ''}`} data-pane={paneId} onPointerDown={activate} aria-label={cardName}
      onKeyDown={(e) => {
        if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          openFind();
        }
      }}>
      {props.banner && (
        <div class="card__banner" role="note">
          <span class="card__banner-icon" aria-hidden="true">ℹ</span>
          <span class="card__banner-text">{props.banner}</span>
          <button class="icon-btn icon-btn--24" title={t('common.close')} aria-label={t('common.close')} onClick={props.onDismissBanner}>×</button>
        </div>
      )}
      {props.onRestartLead && (
        <div class="card__banner" role="status">
          <span class="card__banner-icon" aria-hidden="true">ℹ</span>
          <span class="card__banner-text">{t('card.leadExited')}</span>
          <button class="btn-secondary card__banner-btn" onClick={() => props.onRestartLead?.(false)}>{t('card.restartLead')}</button>
          <button class="btn-secondary card__banner-btn" onClick={() => props.onRestartLead?.(true)}>{t('card.resumeLead')}</button>
        </div>
      )}
      <div class="card__body" onMouseDown={() => getTerminal(tabId, paneId)?.term.focus()}>
        <div class="card__term" ref={bodyRef} />
        {findOpen && (
          // 막대 클릭이 위 onMouseDown(터미널 포커스)으로 가지 않게 막는다. Esc는 입력창·버튼 어디서든 닫기
          <div class="search card__find" role="search" onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => { if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); closeFind(); } }}>
            <input ref={findRef} type="text" value={query} placeholder={t('card.find')} aria-label={t('card.find')} onKeyDown={onFindKeyDown}
              onInput={(e) => { const q = (e.target as HTMLInputElement).value; setQuery(q); runFind('type', q); }} />
            <span class="card__find-count" aria-live="polite">{findCount}</span>
            <button class="icon-btn icon-btn--24 card__find-case" title={t('card.findMatchCase')} aria-label={t('card.findMatchCase')} aria-pressed={matchCase}
              onClick={() => { setMatchCase(!matchCase); runFind('type', query, !matchCase); }}>Aa</button>
            <button class="icon-btn icon-btn--24" title={t('card.findPrev')} aria-label={t('card.findPrev')} disabled={!query} onClick={() => runFind('prev')}><Icon d="M18 15l-6-6-6 6" /></button>
            <button class="icon-btn icon-btn--24" title={t('card.findNext')} aria-label={t('card.findNext')} disabled={!query} onClick={() => runFind('next')}><Icon d="M6 9l6 6 6-6" /></button>
            <button class="icon-btn icon-btn--24" title={t('common.close')} aria-label={t('common.close')} onClick={closeFind}>×</button>
          </div>
        )}
        {disconnected && (
          <div class="overlay" role="status">
            <span class="overlay__icon" aria-hidden="true">✕</span>
            <span class="overlay__text">{t('card.disconnected')}</span>
            <button class="btn-secondary" onClick={props.onReconnect}>{t('card.reconnect')}</button>
          </div>
        )}
      </div>
      {showInputBar && (
        <footer class="card__toolbar">
          <div class="composer-slot">
            <div class="composer">
              <button class="icon-btn icon-btn--32" title={t('card.attachImage')} aria-label={t('card.attachImage')} disabled={noInput} onClick={() => void attach('image')}><Icon d="M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15 9h.01" /></button>
              <button class="icon-btn icon-btn--32" title={t('card.attachFile')} aria-label={t('card.attachFile')} disabled={noInput} onClick={() => void attach('any')}><Icon d="M20 11.5l-7.8 7.8a5 5 0 01-7-7l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8" /></button>
              <textarea ref={inputRef} rows={1} placeholder="Use Shift+Enter to add new line" value={text} disabled={noInput}
                onFocus={props.onActivate} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} onKeyDown={onKeyDown} onPaste={onPaste} />
              {/* 이름표: 입력 박스 윗선 위로 솟은 탭(오른쪽 끝에서 20 안쪽, psmux 칸 라벨처럼). 입력 박스가 위로 커지면 함께 올라간다.
                  클릭은 아래 터미널로 통과(pointer-events: none), 터미널 hover 중엔 반투명 */}
              <div class={`card__tag${label.isLead ? ' card__tag--lead' : temp ? ' card__tag--temp' : ' card__tag--mate'}`} style={tagStyle} aria-hidden="true">
                {status && <StatusDot kind={status} />}
                <span class="card__tag-name">{temp ? paneId : `@${label.name}`}</span>
              </div>
            </div>
          </div>
          <button class="send-btn" disabled={sending || empty || noInput} onClick={() => void send()}>Send <span class="send-btn__key" aria-hidden="true">↵</span></button>
          <div class="menu" ref={menuRef}>
            <button ref={menuBtnRef} class="icon-btn" title={t('card.menu')} aria-label={t('card.menu')} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>
              <Icon d="M12 5h.01M12 12h.01M12 19h.01" width={3} />
            </button>
            {menuOpen && (
              <div class="menu__list" role="menu" onMouseLeave={() => setMenuOpen(false)}>
                {menuItem(t('card.stopMate'), () => void safeIpc(() => window.ctd.requestStop(tabId, paneId, label.name), false, props.onError, t('action.requestStop')), label.isLead || temp || disconnected)}
                {menuItem(t('card.clearOutput'), () => getTerminal(tabId, paneId)?.term.clear())}
                {menuItem(t('info.title'), () => props.onInfo(paneId))}
                {menuItem(t('card.addDir'), () => props.onAddDir?.(), !props.onAddDir)}
              </div>
            )}
          </div>
        </footer>
      )}
      {props.dropTarget && <div class="drop-hint" aria-hidden="true">{t('card.dropHint')}</div>}
    </section>
  );
}

function Icon({ d, width = 1.8 }: { d: string; width?: number }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={width} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

