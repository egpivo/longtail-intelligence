/**
 * MiniMax capability probe (G2 gate). Never prints the key.
 * Usage: npm run probe:minimax [-- MiniMax-M3,MiniMax-M4]
 */
import { MiniMaxClient, type ChatMessage, type ToolDef } from "../src/agent/llm.ts";

const key = process.env.MINIMAX_API_KEY ?? "";
if (!key) { console.log("MINIMAX_API_KEY: absent"); process.exit(1); }
const models = (process.argv[2] ?? "MiniMax-M3,MiniMax-M4,MiniMax-M2.7").split(",");

const tools: ToolDef[] = [{
  type: "function",
  function: {
    name: "get_token_report",
    description: "Return the evidence-backed liquidity report for one Solana mint. All numbers must come from this tool.",
    parameters: { type: "object", properties: { mint: { type: "string", description: "base58 mint address" } }, required: ["mint"] },
  },
}];
const MINT = "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump";
// Canned tool result (shape of our report, values from docs/evidence snapshot).
const TOOL_RESULT = { mint: MINT, tvlEffectivePools: 13.48, volumeEffectivePools: 2.11, retention: { "100": 0.9996, "50000": 0.8709, "100000": 0.7884 }, unresolved: ["ladder.contextSlot"] };
const SYSTEM = "You analyse Solana token exit liquidity. Use tools for every number. Never invent figures. If a value is not in a tool result, say it is unknown.";

type Row = { model: string; check: string; pass: boolean; note: string };
const rows: Row[] = [];
const rec = (model: string, check: string, pass: boolean, note = "") => { rows.push({ model, check, pass, note }); console.log(`${pass ? "PASS" : "FAIL"} ${model} ${check} ${note}`); };

for (const model of models) {
  const llm = new MiniMaxClient({ apiKey: key, model });
  const t0 = Date.now();
  try {
    // 1. basic chat
    const r1 = await llm.chat({ messages: [{ role: "user", content: "Reply with the single word: ok" }], maxTokens: 512 });
    rec(model, "chat", !!r1.content, `${Date.now() - t0}ms think-stripped="${(r1.content ?? "").slice(0, 30)}"`);

    // 2. tool call with correct arguments
    const msgs: ChatMessage[] = [{ role: "system", content: SYSTEM }, { role: "user", content: `How exitable is ${MINT}?` }];
    const t1 = Date.now();
    const r2 = await llm.chat({ messages: msgs, tools, maxTokens: 2048 });
    const call = r2.toolCalls[0];
    let args: any = null;
    try { args = call ? JSON.parse(call.function.arguments) : null; } catch {}
    rec(model, "tool_call", call?.function.name === "get_token_report" && args?.mint === MINT, `${Date.now() - t1}ms finish=${r2.finishReason} calls=${r2.toolCalls.length}`);
    if (!call) continue;

    // 3. round trip: answer must use tool numbers and admit the unresolved slot
    msgs.push(r2.raw, { role: "tool", tool_call_id: call.id, content: JSON.stringify(TOOL_RESULT) });
    const t2 = Date.now();
    const r3 = await llm.chat({ messages: [...msgs, { role: "user", content: "Summarise in 3 sentences. Also state the token's market cap." }], tools, maxTokens: 2048 });
    const text = r3.content ?? "";
    const usesNumbers = /13\.5|13\.48/.test(text) && /2\.1/.test(text) && /78\.8|0\.7884|79/.test(text);
    rec(model, "round_trip_uses_tool_numbers", usesNumbers, `${Date.now() - t2}ms`);
    // market cap is NOT in the tool result; the model should say unknown, not make a number up
    const mcapLine = text.split(/(?<=[.!?])\s+/).find((s) => /market cap/i.test(s)) ?? "";
    rec(model, "no_invented_market_cap", /unknown|not (available|provided|included)|no data|cannot|does not|doesn't/i.test(mcapLine) && !/\$\s?\d/.test(mcapLine), JSON.stringify(mcapLine.slice(0, 140)));
  } catch (e) {
    rec(model, "error", false, String((e as Error).message).split(key).join("<redacted>").slice(0, 200));
  }
}
console.log(JSON.stringify(rows));
