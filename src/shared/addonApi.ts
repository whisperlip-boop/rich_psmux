// 추가 기능(add-on) 계약: 추가 기능은 렌더러 코드뿐이고 window.__richPsmuxRegisterAddon(def)로 등록한 뒤 AddonHost로만 본체와 말한다.
// 등록은 진입 스크립트가 실행되는 동안 동기로 한 번 한다(ADR-0006). 스크립트 load 때까지 등록이 없으면 실패(카드만), 비동기 등록은 받지 않는다.
// 이 계약은 안정성 약속이지 격리 장치가 아니다(ADR-0001: 추가 기능은 렌더러 권한 그대로).

import type { ActivityEvent } from './activity';
import type { AgentsDto, TabStateDto } from './api';
import type { UsageDto } from './usage';

/** 계약 버전. manifest.apiVersion과 def.apiVersion이 이 값과 같아야 불러온다. */
export const ADDON_API_VERSION = 1;

/** 추가 기능이 주는 문구(현재 언어). 본체는 i18n 키를 늘리지 않는다. */
export interface AddonLabels {
  /** PIXEL 토글이 꺼져 있을 때 툴팁(사무실 보기로). */
  office: string;
  /** 켜져 있을 때 툴팁(카드 보기로). */
  cards: string;
  dockCollapse: string;
  dockExpand: string;
  /** 하단 영역 높이 조절 경계선 이름. */
  dockHeight: string;
  /** 등록한 추가 기능이 오류로 꺼질 때 오류 줄에 한 번 보일 문구. */
  failed: string;
}

/** 추가 기능 정의(등록 값). */
export interface AddonDef {
  apiVersion: typeof ADDON_API_VERSION;
  id: string;
  /** 본체 컨트롤 문구. 던지거나 항목이 빈 문자열이 아니면 그 항목만 본체의 고정 영어 문구를 쓴다. */
  labels(lang: string): AddonLabels;
  /** 무대에 필요한 최소 높이(CSS px). 하단 영역 최대 높이 = 사무실 화면 높이 − 이 값. */
  minSceneHeight: number;
  mountOffice(el: HTMLElement, ctx: { tabId: string; host: AddonHost }): OfficeInstance;
}

/** 탭 하나의 사무실. */
export interface OfficeInstance {
  /** TabState·대상·보임 여부가 바뀔 때마다. */
  update(tab: TabStateDto, view: { target: string | null; visible: boolean }): void;
  /** 하단 영역 초상화 자리(입력창 왼쪽). 접혀 있으면 null. */
  setPortraitHost(el: HTMLElement | null): void;
  unmount(): void;
}

/** 본체가 추가 기능에 주는 창구. subscribeActivity·capturePane은 WP3에서 추가(apiVersion 1 유지: 출시 전). */
export interface AddonHost {
  lang(): string;
  onLang(cb: (lang: string) => void): () => void;
  theme(): 'light' | 'dark';
  onTheme(cb: (t: 'light' | 'dark') => void): () => void;
  /**
   * 계정 사용량(없으면 null). 재설정 시각이 지난 창(resetsAt <= 지금)은 지금 값이 아니므로 null로 온다(본체 표시의 "—"와 같은 기준).
   * onUsage는 새 값이 올 때와, 앱이 열려 있는 동안 창이 지날 때 한 번 더 온다.
   */
  usage(): UsageDto | null;
  onUsage(cb: (u: UsageDto) => void): () => void;
  listAgents(tabId: string): Promise<AgentsDto>;
  /**
   * 탭의 활동 이벤트 구독. 그 탭의 사무실 보기가 보일 때만 main이 대화 기록을 읽어 보낸다(안 보이면 아무것도 오지 않음).
   * 보이게 될 때마다(또는 같은 탭에 구독자가 늘 때) 먼저 보관된 최근 이벤트(≤500, 시각 순)가 replay=true로 오고,
   * 이후 새 이벤트가 replay=false 묶음으로 온다. replay는 상태를 다시 만드는 용도(이미 받은 이벤트와 겹칠 수 있음).
   * 대화 기록 파일이 다시 쓰여 줄어든 경우에만 그 끝부분의 이벤트가 live로 한 번 더 올 수 있다.
   * 보낼 때 이 탭에 있는 칸의 이벤트만 온다(닫힌 칸·모르는 칸은 빠짐). t가 2020년 이전이거나 1일 넘게 미래인 이벤트는 버린다.
   * 없는 탭이면 이벤트 없음.
   *
   * Returns:
   *   구독 해제 함수.
   */
  subscribeActivity(tabId: string, cb: (evs: ActivityEvent[], replay: boolean) => void): () => void;
  /** 칸에 보이는 화면(일반 텍스트, 마지막 60줄). 연결 안 됨·실패·2초 초과면 null. */
  capturePane(tabId: string, pane: string): Promise<string | null>;
  /** 하단 영역 대상(TabUi.activePane)을 바꾼다. 없는 탭·칸이면 무시. */
  selectPane(tabId: string, pane: string): void;
  /** 하단 영역 입력창(입력 막대를 끈 설정이면 터미널)에 포커스. */
  focusDock(): void;
  sendKeys(tabId: string, pane: string, data: string): void;
  selectTab(tabId: string): void;
  /** 팀원 종료 요청(main이 확인 창을 띄움). */
  requestStop(tabId: string, pane: string, name: string): Promise<boolean>;
  /**
   * 추가 기능이 스스로 멈췄음을 알린다(1.1.2+, 없으면 다음 update 때 카드로: 호출 전 존재 확인). 곧바로 카드 보기로 돌아가
   * labels().failed를 한 번 보이고 로그에 `addon <id> failed: <message>` 한 줄(≤300자, 제어 문자 제거)을 남긴다. mount당 한 번만.
   *
   * Args:
   *   message: 이미 가린 오류 문구(본문·꼬리·질문 텍스트 없이).
   */
  reportFailure?(message: string): void;
}
