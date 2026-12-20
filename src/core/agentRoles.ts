interface AgentRole {
  focus: string;
  instructions: string;
}

const roles = new Map<string, AgentRole>([
  ["claude", {
    focus: "설계 검토와 복잡한 코드 읽기",
    instructions: "관련 코드와 문서를 먼저 읽고 현재 설계를 설명해 주세요. 바꿀 수 있는 접근을 비교하고, 부작용과 유지보수 비용을 근거로 권장안을 정리해 주세요.",
  }],
  ["codex", {
    focus: "구현과 테스트",
    instructions: "현재 코드와 테스트에서 작업 범위를 확인하고 필요한 변경을 구현해 주세요. 관련 테스트를 실행하고 변경점, 검증 결과, 남은 문제를 알려 주세요.",
  }],
  ["antigravity", {
    focus: "UI 흐름과 화면 점검",
    instructions: "사용자의 관점에서 화면을 따라가며 조작이 막히는 구간, 가독성, 키보드 접근성을 확인해 주세요. 재현 조건과 개선 순서를 제시해 주세요.",
  }],
  ["gemini", {
    focus: "자료 조사와 선택지 비교",
    instructions: "관련 자료와 코드에서 근거를 찾아 선택지별 장단점을 비교해 주세요. 확인한 사실에 출처를 붙이고 불확실하거나 확인이 필요한 부분을 표시해 주세요.",
  }],
  ["kiro", {
    focus: "요구사항과 작업 계획",
    instructions: "목표를 사용자 시나리오와 완료 기준으로 나눠 주세요. 작업을 의존 순서대로 정리하고 빠지기 쉬운 예외와 검증 방법을 알려 주세요.",
  }],
]);

const general: AgentRole = {
  focus: "맥락 파악과 작업 진행",
  instructions: "관련 자료를 읽고 목표와 제약을 정리한 다음 필요한 작업을 진행해 주세요. 확인한 결과와 다음에 확인할 점도 알려 주세요.",
};

export function agentRole(id: string): AgentRole {
  return roles.get(id) ?? general;
}
