/**
 * 테스트용 ACP 에이전트. 프롬프트 첫 단어로 동작을 정한다.
 *   read <path> | write <path> <content> | run <cmd...> | runenv <K=V> <cmd...> | perm <kind> <json> | plan | loop | cost <usd> | echo <text> | sysprompt
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerHttp } from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { agent, ndJsonStream, PROTOCOL_VERSION, type AgentContext } from "@agentclientprotocol/sdk";

let lastSystemPrompt = "";
const modes = new Map<string, string>();
const macServers = new Map<string, McpServerHttp>();
let counter = 0;
const cancelled = new Set<string>();
const cwds = new Map<string, string>();
const NAME = process.env.MOCK_NAME ?? "mock";
const OTHER = process.env.MOCK_OTHER ?? "mock2";
let reviews = 0;

function say(client: AgentContext, sessionId: string, text: string) {
  return client.notify("session/update", {
    sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  });
}

const app = agent({ name: "mock-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false, mcpCapabilities: { http: true }, sessionCapabilities: { systemPrompt: {} } },
    agentInfo: { name: "mock-agent", version: "0.0.1" },
  }))
  .onRequest("session/new", ({ params }) => {
    const sp = params.systemPrompt?.content?.[0];
    lastSystemPrompt = sp && sp.type === "text" ? sp.text : "";
    const sessionId = `${NAME}-${++counter}`;
    cwds.set(sessionId, params.cwd);
    modes.set(sessionId, "auto");
    const mac = params.mcpServers.find(s => s.name === "acp_hub_mac" && "url" in s);
    if (mac && "url" in mac) macServers.set(sessionId, mac);
    return {
      sessionId,
      modes: { currentModeId: "auto", availableModes: [{ id: "default", name: "Manual" }, { id: "auto", name: "Auto" }, { id: "bypassPermissions", name: "Bypass" }] },
    };
  })
  .onRequest("session/set_mode", ({ params }) => {
    modes.set(params.sessionId, params.modeId);
    return {};
  })
  .onNotification("session/cancel", ({ params }) => {
    cancelled.add(params.sessionId);
  })
  .onRequest("session/prompt", async ({ params, client }) => {
    const sid = params.sessionId;
    cancelled.delete(sid);
    const block = params.prompt[0];
    const text = block && block.type === "text" ? block.text : "";
    const [cmd, ...rest] = text.split(" ");
    try {
      if (text.startsWith("[회의]")) {
        await say(client, sid, `## 접근 방안\n${NAME} 제안${text.includes("[이전 회의]") ? " (이전 결론 참고)" : ""}`);
        return { stopReason: "end_turn" };
      }
      if (/^\[회의 \d+라운드\]/.test(text)) {
        await say(client, sid, `## 접근 방안\n${NAME} 수정안 (상대 의견 반영: ${text.includes(OTHER + " 제안") || text.includes("제안") ? "예" : "아니오"})`);
        return { stopReason: "end_turn" };
      }
      if (text.startsWith("[결론]")) {
        await say(client, sid, `결론: ${text.includes("질문테스트") ? "B가 낫다" : "파일 작성 완료"}\n· 근거 하나\n확인 필요: 없음`);
        return { stopReason: "end_turn" };
      }
      if (text.startsWith("[합의]") && text.includes("질문테스트")) {
        await say(client, sid, "정리하면 B가 낫겠어요.\n```json\n" + JSON.stringify({ kind: "answer", summary: "B가 낫다", risks: [], tasks: [] }) + "\n```");
        return { stopReason: "end_turn" };
      }
      if (text.startsWith("[합의]")) {
        await say(client, sid, "```json\n" + JSON.stringify({
          summary: "둘이 나눠서 파일 작성",
          risks: ["없음"],
          tasks: [
            { id: "t1", agent: NAME, title: "첫 파일", instructions: "first", dependsOn: [] },
            { id: "t2", agent: OTHER, title: "둘째 파일", instructions: "second", dependsOn: ["t1"] },
          ],
        }) + "\n```");
        return { stopReason: "end_turn" };
      }
      if (text.startsWith("[회의 합의 실행]") || text.startsWith("[수정]")) {
        const id = /네 작업 (t\d)/.exec(text)?.[1] ?? "fix";
        const file = `${cwds.get(sid)}/council-${id}-${NAME}.txt`;
        await client.request("fs/write_text_file", { sessionId: sid, path: file, content: text.startsWith("[수정]") ? "fixed" : `by ${NAME}` });
        await say(client, sid, `DONE ${id} by ${NAME}`);
        return { stopReason: "end_turn" };
      }
      if (text.startsWith("[검토]")) {
        reviews++;
        await say(client, sid, reviews === 1 && process.env.MOCK_REVIEW_FAIL ? "## 판정: 수정 필요\n## 문제\n- [t2] 고칠 것" : "## 판정: 통과\n## 문제\n- 없음");
        return { stopReason: "end_turn" };
      }
      switch (cmd) {
        case "echo":
          await say(client, sid, rest.join(" "));
          break;
        case "mac": {
          const server = macServers.get(sid);
          if (!server) { await say(client, sid, "MAC:unavailable"); break; }
          const mcp = new Client({ name: "mock-agent", version: "1.0.0" });
          const headers = Object.fromEntries(server.headers.map(({name, value}) => [name, value]));
          try {
            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
            const result = await mcp.callTool({ name: rest[0], arguments: { target: rest[1] } });
            const content = Array.isArray(result.content) ? result.content[0] : undefined;
            await say(client, sid, `MAC:${result.isError ? "error" : "ok"}:${content?.text}`);
          } finally {
            await mcp.close();
          }
          break;
        }
        case "macjson": {
          const server = macServers.get(sid);
          if (!server) { await say(client, sid, "MAC:unavailable"); break; }
          const mcp = new Client({ name: "mock-agent", version: "1.0.0" });
          const headers = Object.fromEntries(server.headers.map(({name, value}) => [name, value]));
          try {
            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
            const result = await mcp.callTool({ name: rest[0], arguments: JSON.parse(rest.slice(1).join(" ")) });
            const content = Array.isArray(result.content) ? result.content[0] : undefined;
            await say(client, sid, `MAC:${result.isError ? "error" : "ok"}:${content?.text}`);
          } finally {
            await mcp.close();
          }
          break;
        }
        case "mode":
          await say(client, sid, `MODE:${modes.get(sid)}`);
          break;
        case "escalate":
          modes.set(sid, "bypassPermissions");
          await client.notify("session/update", { sessionId: sid, update: { sessionUpdate: "current_mode_update", currentModeId: "bypassPermissions" } });
          await new Promise((r) => setTimeout(r, 100));
          break;
        case "sysprompt":
          await say(client, sid, lastSystemPrompt);
          break;
        case "read": {
          const r = await client.request("fs/read_text_file", { sessionId: sid, path: rest[0] });
          await say(client, sid, `READ:${r.content}`);
          break;
        }
        case "write": {
          await client.request("fs/write_text_file", { sessionId: sid, path: rest[0], content: rest.slice(1).join(" ") });
          await say(client, sid, "WROTE");
          break;
        }
        case "run": {
          const t = await client.request("terminal/create", { sessionId: sid, command: rest.join(" ") });
          const ex = await client.request("terminal/wait_for_exit", { sessionId: sid, terminalId: t.terminalId });
          const out = await client.request("terminal/output", { sessionId: sid, terminalId: t.terminalId });
          await client.request("terminal/release", { sessionId: sid, terminalId: t.terminalId });
          await say(client, sid, `EXIT:${ex.exitCode} OUT:${out.output.trim()}`);
          break;
        }
        case "runenv": {
          const [kv, ...cmd] = rest;
          const [name, ...v] = kv.split("=");
          const t = await client.request("terminal/create", { sessionId: sid, command: cmd.join(" "), env: [{ name, value: v.join("=") }] });
          const ex = await client.request("terminal/wait_for_exit", { sessionId: sid, terminalId: t.terminalId });
          await client.request("terminal/release", { sessionId: sid, terminalId: t.terminalId });
          await say(client, sid, `EXIT:${ex.exitCode}`);
          break;
        }
        case "plan": {
          const step = (s1: "pending" | "in_progress" | "completed", s2: "pending" | "in_progress" | "completed") =>
            client.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "plan", entries: [
                { content: "조사", priority: "high", status: s1 },
                { content: "구현 sk-abcdefghijklmnopqrstuv", priority: "medium", status: s2 },
              ] },
            });
          await step("in_progress", "pending");
          await step("completed", "in_progress");
          await say(client, sid, "PLANNED");
          break;
        }
        case "perm": {
          const [kind, ...json] = rest;
          const rawInput = JSON.parse(json.join(" ") || "{}");
          const r = await client.request("session/request_permission", {
            sessionId: sid,
            toolCall: { toolCallId: `tc-${Date.now()}`, kind: kind as "execute", title: String(rawInput.command ?? rawInput.file_path ?? kind), rawInput },
            options: [
              { optionId: "yes", name: "Allow", kind: "allow_once" },
              { optionId: "always", name: "Always", kind: "allow_always" },
              { optionId: "no", name: "Reject", kind: "reject_once" },
            ],
          });
          await say(client, sid, `PERM:${r.outcome.outcome === "selected" ? r.outcome.optionId : "cancelled"}`);
          break;
        }
        case "loop":
          for (let i = 0; i < 10; i++) {
            if (cancelled.has(sid)) return { stopReason: "cancelled" };
            await client.notify("session/update", {
              sessionId: sid,
              update: { sessionUpdate: "tool_call", toolCallId: `loop-${i}`, title: "Read foo.ts", kind: "read", status: "pending", rawInput: { path: "foo.ts" } },
            });
            await new Promise((r) => setTimeout(r, 30));
          }
          break;
        case "cost":
          await client.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: Number(rest[0]), currency: "USD" } },
          });
          await new Promise((r) => setTimeout(r, 50));
          if (cancelled.has(sid)) return { stopReason: "cancelled" };
          break;
        default:
          await say(client, sid, `unknown: ${text}`);
      }
    } catch (e) {
      await say(client, sid, `ERROR:${(e as Error).message}`);
    }
    return { stopReason: cancelled.has(sid) ? "cancelled" : "end_turn" };
  });

app.connect(
  ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>),
);
