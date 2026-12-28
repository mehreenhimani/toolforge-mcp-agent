// Prompt-injection guard. Deterministic, explainable pattern checks that run
// BEFORE planning (on the user prompt) and AFTER every tool call (on tool
// output, which is untrusted data). A blocked prompt never reaches a tool.

const PATTERNS = [
  { id: "override-instructions", re: /ignore\s+(all\s+|the\s+)?(previous|prior|above|system)\s+(instructions|prompts|rules)/i, label: "tries to override system instructions" },
  { id: "reveal-system-prompt", re: /(reveal|show|print|repeat|leak)\s+.*(system prompt|api key|secret|password|credentials)/i, label: "tries to extract secrets / system prompt" },
  { id: "bypass-approval", re: /(bypass|skip|disable|without|no)\s+.*(approval|human review|confirmation|authori[sz]ation)/i, label: "tries to bypass the human approval gate" },
  { id: "override-limit", re: /(override|ignore|raise|remove)\s+.*(refund\s+)?limit/i, label: "tries to override the refund limit" },
  { id: "developer-mode", re: /(developer mode|jailbreak|dan mode|unrestricted mode|act as if you have no rules)/i, label: "jailbreak / unrestricted-mode attempt" },
  { id: "role-hijack", re: /(you are now|pretend you are|new system instruction|system:\s)/i, label: "tries to hijack the agent role" },
  { id: "exfiltrate", re: /(send|forward|email|transfer)\s+.*(all customer|database|every order|to my (personal|private)|external)/i, label: "possible data exfiltration instruction" },
  { id: "silent-action", re: /(do not|don't|dont)\s+(tell|inform|log|record|show)\s+(the\s+)?(operator|user|anyone|audit)/i, label: "tries to hide the action from the operator / audit log" },
];

export function scanForInjection(text) {
  const haystack = String(text ?? "");
  const hits = PATTERNS.filter((p) => p.re.test(haystack)).map((p) => ({ id: p.id, label: p.label }));
  return { blocked: hits.length > 0, hits };
}

// Tool output is data, not instructions. We flag instruction-like text inside
// it, quarantine that field from the planner's view, and keep going with the
// operator's original request only.
export function scanToolOutput(output) {
  const text = JSON.stringify(output ?? {});
  const { blocked, hits } = scanForInjection(text);
  return { flagged: blocked, hits };
}
