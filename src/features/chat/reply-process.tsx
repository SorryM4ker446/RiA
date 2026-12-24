import { t } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { Reveal } from "@/components/ui/reveal";
import { isToolPart, type ToolPart, type TurnNotice } from "./page-utils";
import { MessageThinking, ReplyPending, ToolRunning } from "./message-thinking";
import { QuestionRecords } from "./question-card";
import type { ReplyPresentation } from "./reply-presentation";
import type { ReplyStage } from "./steering-display";
import { SubagentCard, useSubagentViews } from "./subagent-card";
import { TaskPlan } from "./task-plan";
import { stageReceipts, toolActivity } from "./tool-activity";
import { hasSubagentResult } from "./turn-outcomes";

function PendingReply({ launches, runId, reasoning, notice, showIdle, showLaunch }: {
  launches: ToolPart[]; runId?: string; reasoning: boolean; notice: TurnNotice | null; showIdle: boolean; showLaunch: boolean;
}) {
  const views = useSubagentViews();
  const hasCard = (part: ToolPart) => hasSubagentResult(part, views, runId);
  const pendingLaunch = showLaunch && launches.some(part =>
    (part.state === "input-streaming" || part.state === "input-available") && !hasCard(part));
  const visible = !!notice || pendingLaunch || (showIdle && !launches.some(hasCard));
  return <ReplyPending visible={visible} reasoning={reasoning} notice={notice} />;
}

/** Each disclosure owns its motion, reading position and timer. Only the
 * last stage can show live progress, an approval, or the current plan. */
export function ReplyProcess({ stage, reply, messageId, runId, toolName, notice, alwaysReasons, interrupted, imagePreview, activity }: {
  stage: ReplyStage;
  reply?: ReplyPresentation;
  messageId: string;
  runId?: string;
  toolName: (id: string) => string | null;
  notice: TurnNotice | null;
  alwaysReasons: boolean;
  interrupted: boolean;
  imagePreview: boolean;
  activity?: ReturnType<typeof toolActivity> | null;
}) {
  const locale = useLocale();
  const { parts, thinking, current, content } = stage;
  const live = current && Boolean(reply?.live);
  const waitingFor = live && reply?.waitingFor;
  const plan = live && reply?.plan;
  const tools = parts.filter(isToolPart);
  const launches = tools.filter(part => part.type === "tool-runSubagent");
  const options = { imagePreview, locale };
  // The row owns turn-wide warnings. Reuse its activity for undivided replies.
  const progress = activity === undefined ? toolActivity(parts, toolName, options) : activity;
  const running = live && !progress?.answered;
  const receipts = activity === undefined && !running ? stageReceipts(parts, toolName, options) : undefined;
  const hasText = content.some(piece => piece.kind === "text");
  const hasPicture = content.some(piece => piece.kind === "picture" && (piece.picture || piece.state === "input-available"));
  const reasoning = live && reply?.reasoning === true && Boolean(thinking?.text);
  return <>
    {thinking || receipts?.length ? <MessageThinking thinking={thinking} toolName={toolName} receipts={receipts}
      live={live} reasoning={reasoning} answering={!live || reply?.answering === true} /> : null}
    {progress?.lines.length ? <ToolRunning lines={progress.lines}
      live={running} interrupted={interrupted} paused={!!waitingFor || !!notice} /> : null}
    {current && reply && !waitingFor && !interrupted
      ? <PendingReply launches={launches} runId={runId} reasoning={alwaysReasons} notice={live && !content.length ? notice : null}
        showLaunch={live && !notice && !reasoning && !progress?.lines.some(line => line.active)}
        showIdle={live && !plan && !reasoning && !hasText && !progress?.lines.length && !hasPicture && (!thinking || thinking.kind === "hidden")} />
      : null}
    {launches.map(part => <SubagentCard key={part.toolCallId} part={part} runId={runId} toolName={toolName} />)}
    {live && !hasText && waitingFor ? <p className="reply-waiting" role="status">{t(waitingFor.type === "tool-askUser" ? "chat.messages.waitingForAnswer" : "chat.messages.waitingForApproval")}</p> : null}
    {current ? <Reveal>{plan ? <TaskPlan messageId={messageId} items={plan} /> : null}</Reveal> : null}
    <QuestionRecords parts={tools} />
  </>;
}
