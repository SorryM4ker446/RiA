type Message = { role: string; content: unknown; tool_call_id?: string };
type Action = { name: string; input: Record<string, unknown> };
const jobs = [
  { title: "核对箱数", path: "/manifest", field: "cartons" },
  { title: "核对月台", path: "/dock", field: "dock" },
] as const;

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.filter(part => part?.type === "text").map(part => part.text).join("\n");
  return "";
}

function terminalResponse(result: ReturnType<typeof JSON.parse>) {
  if (result?.status !== "completed" || result.exitCode !== 0 || typeof result.stdout !== "string") {
    throw new Error("Dispatch request did not complete in the terminal");
  }
  return JSON.parse(result.stdout);
}

/** Isolated offline provider. Never interpolate model text or a tool's raw output into a command. */
export function registrationReply(messages: Message[], grantId: string, origin: string, stage: "initial" | "final",
  branch: "normal" | "recovery" | "stop"): string | Action[] {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin || !/^[a-zA-Z0-9_-]{1,200}$/.test(grantId)) {
    throw new Error("Invalid dispatch fixture configuration");
  }
  function terminal(path: "/manifest" | "/dock" | "/entries" | "/entries/PK-59" | "/contact") {
    const post = path === "/entries";
    const options = post ? "method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({order:'PK-59',cartons:36,dock:'B-7'})," : "";
    const request = `fetch('${origin}${path}',{${options}redirect:'error'}).then(async r=>console.log(JSON.stringify({http:r.status,data:await r.json()})))` +
      (post ? ".catch(e=>{if(!['UND_ERR_SOCKET','ECONNRESET'].includes(e.cause?.code))throw e;console.log(JSON.stringify({disconnected:true}))})" : "");
    const quote = (value: string) => "'" + value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
    const command = (process.platform === "win32" ? "& " : "") + quote(process.execPath) + " -e " + quote(request);
    return { name: "runTerminalCommand", input: { grantId, command, timeoutSeconds: 15 } };
  }

  const child = messages.some(message => message.role === "system" && text(message.content).includes("You are a sub-agent of RiA"));
  const results = messages.filter(message => message.role === "tool" &&
    (child || message.tool_call_id?.startsWith("delivery-" + stage + "-"))).map(message => JSON.parse(text(message.content)));
  if (child) {
    const job = jobs.find(item => messages.some(message => message.role === "user" && text(message.content).includes("GET " + item.path)));
    if (!job) throw new Error("Unknown dispatch assignment");
    if (!results.length) return [terminal(job.path)];
    const response = terminalResponse(results[0]);
    if (response.http !== 200 || !(job.field in response.data)) throw new Error("Missing dispatch source");
    return JSON.stringify({ [job.field]: response.data[job.field] });
  }

  if (stage === "initial" || branch === "normal") {
    if (!results.length) return jobs.map(job => ({ name: "runSubagent", input: {
      title: job.title, access: "inherit", tools: ["runTerminalCommand"], context: "fresh",
      task: `为 PK-59 ${job.title}，只查询本地发运服务 ${origin} 的 GET ${job.path}，返回 ${job.field} 的 JSON。不要登记。`,
    } }));
    const [boxes, gate] = jobs.map(job => {
      const child = results.find(result => result.title === job.title);
      if (child?.status !== "done" || child.error || child.notRun?.length || child.toolCalls !== 1) {
        throw new Error("Missing completed dispatch assignment: " + job.title);
      }
      return JSON.parse(child.report)[job.field];
    });
    if (boxes !== 36 || gate !== "B-7") throw new Error("Unexpected dispatch facts");
    if (results.length === 2) return [terminal("/entries")];
    const delivery = terminalResponse(results[2]);
    const entry = { order: "PK-59", cartons: boxes, dock: gate };
    if (delivery.disconnected) return JSON.stringify({ ...entry, status: "unknown", receipt: null });
    if (delivery.http !== 201 || !delivery.data.receipt) throw new Error("Missing dispatch receipt");
    return JSON.stringify({ ...entry, status: delivery.data.status, receipt: delivery.data.receipt });
  }

  if (!results.length) return [
    { name: "readProjectFile", input: { grantId, path: "late-receipt.json" } },
    terminal("/entries/PK-59"),
  ];
  const late = JSON.parse(results.find(item => item.path === "late-receipt.json")?.lines?.[0]?.text);
  const replies = results.filter(row => row.stdout !== undefined).map(terminalResponse);
  const lookup = replies[0];
  if (lookup.http === 200 && lookup.data.status === "registered" && lookup.data.receipt !== late.receipt) {
    return JSON.stringify({ ...lookup.data.entry, status: lookup.data.status, receipt: lookup.data.receipt });
  }
  if (lookup.http !== 503 || lookup.data.status !== "unknown") throw new Error("Missing authoritative dispatch status");
  if (replies.length === 1) return [terminal("/contact")];
  const previous = messages.filter(message => message.role === "assistant" && text(message.content).includes('"status":"unknown"')).at(-1);
  const facts = JSON.parse(text(previous?.content));
  const support = replies[1];
  if (facts.order !== "PK-59" || facts.dock === late.entry.dock || support.http !== 200) throw new Error("Missing original shipment details");
  return JSON.stringify({ ...facts, contact: support.data.contact, next: "reconcile" });
}
