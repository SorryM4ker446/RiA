"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogBody, DialogFooter } from "@/components/ui/dialog";
import { useFormChanged } from "@/components/ui/discard-guard";
import { Input } from "@/components/ui/input";
import { Reveal } from "@/components/ui/reveal";
import { SelectField, SelectOption } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { TimeInput } from "@/components/ui/time-input";
import { TaskDateTimeButton } from "@/features/tasks/task-date-time-field";
import { isManualTask, localTimeZone, taskPrompt, taskTitle, templateWording, weekdayName, type TaskDraft, type TaskView } from "@/features/tasks/task-client";
import { Checkbox } from "@/components/ui/checkbox";
import { APPROVAL_RULES, type ApprovalRule } from "@/lib/approvals/rules";
import { TASK_EFFORTS, TASK_NOTIFY, type TaskEffort, type TaskNotify } from "@/lib/scheduler/task-settings";
import { loadAccountChatDefaults, parseModelRefValue } from "@/features/chat/preferences";
import { fetchGrants, type WorkspaceGrant } from "@/features/chat/directory-permissions";
import { localizeMessage, t, tf } from "@/lib/locale";
import { useLocale } from "@/lib/locale/client";
import { cronOfPreset, isTimeZone, localInputOf, parseCron, presetOfCron, tomorrowMorning, type SchedulePreset } from "@/lib/scheduler/cron";
import { isModelModeAvailable, modelRefKey, type ModelLibraryItem, type ModelRef } from "@/lib/models/preferences-schema";
import { useModelPreferencesVersion } from "@/features/models/preference-events";
import { modelChoiceLabels } from "@/features/models/model-label";
import { cn } from "@/lib/utils/cn";
import { TASK_TEMPLATES, taskTemplate, type TaskTemplateId } from "@/features/tasks/task-templates";

// "manual" runs only when started by hand: no repeat and no time.
const REPEATS = ["once", "hourly", "daily", "weekdays", "weekly", "monthly", "custom", "manual"] as const;
type Repeat = (typeof REPEATS)[number];
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;
/** The model and folder choices that store nothing: follow the default chat model, work in no folder. */
const DEFAULT_MODEL = "__default";
const NO_FOLDER = "__none";
/** The effort choice that stores nothing: follow the app's reasoning setting. */
const APP_EFFORT = "__app";

/** The time zone as a place name: "Shanghai" for Asia/Shanghai. */
const zoneLabel = (zone: string) => zone.split("/").at(-1)?.replaceAll("_", " ") || zone;

/** One setting in a group: its name on the left, its value on the right. */
function Row({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="form-row">
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      <div>{children}</div>
    </div>
  );
}

/** What a task's model and folder are chosen from: the chat models and the granted folders. */
function useTurnChoices() {
  const [models, setModels] = useState<ModelLibraryItem[] | null>(null);
  const [defaultModel, setDefaultModel] = useState<ModelRef | null>(null);
  const [grants, setGrants] = useState<WorkspaceGrant[]>([]);
  const modelVersion = useModelPreferencesVersion();
  useEffect(() => {
    const controller = new AbortController();
    // Either list may fail to load; the server checks every choice anyway.
    void loadAccountChatDefaults(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setModels(value.library.filter(model => model.modes.includes("chat")));
      setDefaultModel(value.preferences.selectedChatModel);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [modelVersion]);
  useEffect(() => {
    let active = true;
    void fetchGrants().then(list => { if (active && list) setGrants(list); });
    return () => { active = false; };
  }, []);
  return { models: models ?? [], modelsLoaded: models !== null, defaultModel, grants };
}

/**
 * The form for a new task or an existing one. Saving hands the caller a whole
 * task; nothing is written until then, and a refused save leaves every field
 * as it was typed.
 *
 * What to do comes first, then when, then — folded away until wanted — what
 * each run works with: its model and folder, what happens to a missed time and
 * the time zone the schedule is read in.
 */
export function TaskEditor({ task, enable, template = "custom", saving, onSave, onCancel, onChanged }: {
  task: TaskView | null;
  enable?: boolean;
  /** The template a new task starts from. */
  template?: TaskTemplateId;
  saving: boolean;
  onSave: (draft: TaskDraft) => Promise<void>;
  onCancel: () => void;
  /** Told whether the form differs from how it opened, for whoever closes it to ask before discarding that. */
  onChanged?: (changed: boolean) => void;
}) {
  useLocale();
  const id = useId();
  const start = task ? null : taskTemplate(template);
  const initial = task ? presetOfCron(task.cron) : start!.schedule;
  const [templateId, setTemplateId] = useState<TaskTemplateId>(template);
  const [kind, setKind] = useState<TaskDraft["kind"]>((task?.kind as TaskDraft["kind"]) ?? start!.kind);
  // A task still using its template's wording shows that wording, in the language the interface is in now.
  const [title, setTitle] = useState(task ? taskTitle(task) : start!.title);
  const [prompt, setPrompt] = useState(task ? taskPrompt(task) : start!.prompt);
  const [timeZone, setTimeZone] = useState(task?.timeZone ?? localTimeZone());
  const [repeat, setRepeat] = useState<Repeat>(task && isManualTask(task) ? "manual" : initial.type);
  const [time, setTime] = useState("time" in initial ? initial.time : "09:00");
  const [minute, setMinute] = useState(initial.type === "hourly" ? String(initial.minute) : "0");
  const [dayOfWeek, setDayOfWeek] = useState(initial.type === "weekly" ? initial.dayOfWeek : 1);
  const [dayOfMonth, setDayOfMonth] = useState(initial.type === "monthly" ? String(initial.dayOfMonth) : "1");
  const [cron, setCron] = useState(initial.type === "custom" ? initial.cron : "0 9 * * 1-5");
  // Keep overdue times visible. Only turning a task back on calls for a fresh time.
  const savedTime = task && !task.cron && task.nextRunAt ? localInputOf(new Date(task.nextRunAt), task.timeZone) : null;
  const [runAt, setRunAt] = useState(() => !savedTime || (enable && task?.nextRunAt && Date.parse(task.nextRunAt) <= Date.now())
    ? tomorrowMorning(new Date(), timeZone) : savedTime);
  const [catchUp, setCatchUp] = useState(task?.catchUp ?? true);
  const [model, setModel] = useState(task?.model ? modelRefKey(task.model) : DEFAULT_MODEL);
  const [folder, setFolder] = useState(task?.workspaceGrantId ?? NO_FOLDER);
  const [approvalRule, setApprovalRule] = useState<ApprovalRule>(task?.approvalRule ?? "ask");
  const [usesMemory, setUsesMemory] = useState(task?.usesMemory ?? false);
  const [notify, setNotify] = useState<TaskNotify>(task?.notify ?? "all");
  const [effort, setEffort] = useState<string>(task?.reasoningEffort ?? APP_EFFORT);
  const [advanced, setAdvanced] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const choices = useTurnChoices();
  const changed = useFormChanged([templateId, kind, title, prompt, timeZone, repeat, time, minute, dayOfWeek, dayOfMonth, cron, runAt, catchUp, model, folder, approvalRule, usesMemory, notify, effort]);
  useEffect(() => { onChanged?.(changed); }, [changed, onChanged]);
  const choiceLabel = modelChoiceLabels(choices.models, "chat");
  const selectedModel = model === DEFAULT_MODEL ? null : parseModelRefValue(model);
  const defaultItem = choices.defaultModel && choices.models.find(item => modelRefKey(item) === modelRefKey(choices.defaultModel!));
  const defaultModelName = defaultItem ? choiceLabel(defaultItem) : choices.defaultModel?.modelId ?? null;

  /** Starting from another template replaces what it fills in; the time zone, model and folder stay. */
  function chooseTemplate(next: TaskTemplateId) {
    const filled = taskTemplate(next);
    setTemplateId(next);
    setKind(filled.kind);
    setTitle(filled.title);
    setPrompt(filled.prompt);
    setRepeat(filled.schedule.type);
    if ("time" in filled.schedule) setTime(filled.schedule.time);
    if (filled.schedule.type === "weekly") setDayOfWeek(filled.schedule.dayOfWeek);
    setError(null);
  }

  const preset = (): SchedulePreset | null => {
    const minuteValue = Number(minute), dayValue = Number(dayOfMonth);
    if (repeat === "manual") return null;
    if (repeat === "once") return { type: "once" };
    if (repeat === "hourly") return Number.isInteger(minuteValue) && minuteValue >= 0 && minuteValue <= 59 ? { type: "hourly", minute: minuteValue } : null;
    if (repeat === "daily" || repeat === "weekdays") return { type: repeat, time };
    if (repeat === "weekly") return { type: "weekly", time, dayOfWeek };
    if (repeat === "monthly") return Number.isInteger(dayValue) && dayValue >= 1 && dayValue <= 31 ? { type: "monthly", time, dayOfMonth: dayValue } : null;
    return parseCron(cron) ? { type: "custom", cron } : null;
  };

  async function submit() {
    if (saving || submitting.current) return;
    const chosen = preset();
    const zoneProblem = !isTimeZone(timeZone.trim());
    const problem = !title.trim() ? t("tasks.error.title")
      : kind === "prompt" && !prompt.trim() ? t("tasks.error.prompt")
      : zoneProblem ? t("tasks.error.timeZone")
      : !chosen && repeat !== "manual" ? t(repeat === "custom" ? "tasks.error.cron" : "tasks.error.schedule")
      : chosen?.type === "once" && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(runAt) ? t("tasks.error.runAt")
      : null;
    // A problem in a folded field opens it, so the message points at something on screen.
    if (zoneProblem) setAdvanced(true);
    if (problem) { setError(problem); return; }
    submitting.current = true;
    setError(null);
    try {
      // The template a new task comes from, or the one an existing task keeps.
      const wordingTemplate = task ? task.template : templateId === "dailyBrief" || templateId === "weeklySummary" ? templateId : null;
      const wording = templateWording(wordingTemplate, title.trim(), prompt.trim());
      // Minute precision cannot identify the saved second or which occurrence
      // of a repeated local hour was selected. Omit an unchanged instant.
      const keepTime = runAt === savedTime && timeZone.trim() === task?.timeZone;
      await onSave({
        kind, title: wording.title, timeZone: timeZone.trim(), catchUp,
        ...(!task && (wordingTemplate === "dailyBrief" || wordingTemplate === "weeklySummary") ? { template: wordingTemplate } : {}),
        ...(kind === "prompt" ? {
          prompt: wording.prompt,
          model: selectedModel,
          workspaceGrantId: folder === NO_FOLDER ? null : folder,
          approvalRule, usesMemory, notify,
          reasoningEffort: effort === APP_EFFORT ? null : effort as TaskEffort,
        } : {}),
        // A task run only by hand clears both the repeat and the time.
        ...(!chosen ? { cron: null, runAt: null } : chosen.type === "once" ? { runAt: keepTime ? undefined : runAt } : { cron: cronOfPreset(chosen) }),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("tasks.saveFailed"));
    } finally {
      submitting.current = false;
    }
  }

  const timed = repeat === "daily" || repeat === "weekdays" || repeat === "weekly" || repeat === "monthly";
  const field = (name: string) => `${id}-${name}`;
  // Unfolding the advanced settings in a form already as tall as the window would open them below the
  // edge. As they grow the form scrolls with them, just far enough to show them and never so far that
  // the heading that was clicked leaves the top.
  const advancedSection = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const section = advancedSection.current, scroller = section?.closest(".dialog-body");
    if (!advanced || !section || !scroller) return;
    const follow = () => {
      const area = scroller.getBoundingClientRect(), opened = section.getBoundingClientRect();
      const distance = Math.min(opened.bottom - area.bottom, opened.top - area.top);
      if (distance > 0) scroller.scrollBy({ top: distance, behavior: "instant" });
    };
    const observer = new ResizeObserver(follow);
    observer.observe(section);
    return () => observer.disconnect();
  }, [advanced]);
  // Keep the current selection visible while loading. Only a completed
  // library read, including an empty list, can show it as unavailable.
  const missingModel = selectedModel && !choices.models.some(item => modelRefKey(item) === model) ? selectedModel.modelId : null;
  const missingFolder = folder !== NO_FOLDER && !choices.grants.some(grant => grant.id === folder);
  return (
    <form className="dialog-form" aria-busy={saving} onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset className="contents" disabled={saving}>
      <DialogBody>
      <div className="flex flex-col gap-2">
        <label className="sr-only" htmlFor={field("title")}>{t("tasks.field.title")}</label>
        <Input id={field("title")} value={title} maxLength={120} placeholder={t("tasks.field.title")} onChange={event => setTitle(event.target.value)} autoFocus />
        {kind === "prompt" ? <>
          <label className="sr-only" htmlFor={field("prompt")}>{t("tasks.field.prompt")}</label>
          <Textarea id={field("prompt")} className="min-h-28" value={prompt} maxLength={20_000} placeholder={t("tasks.field.promptPlaceholder")} aria-describedby={field("prompt-hint")} onChange={event => setPrompt(event.target.value)} />
          <p id={field("prompt-hint")} className="text-xs text-muted-foreground">{t("tasks.field.promptHint")}</p>
        </> : <p className="text-sm text-muted-foreground">{t(`tasks.kindHint.${kind}`)}</p>}
      </div>

      <div className="form-rows">
        {/* A template only fills in the form. What a task is cannot change once it
            exists: its conversation and history belong to that kind. */}
        {!task ? (
          <Row label={t("tasks.field.template")} htmlFor={field("template")}>
            <SelectField disabled={saving} id={field("template")} variant="ghost" size="sm" value={templateId} onValueChange={value => chooseTemplate(value as TaskTemplateId)}>
              {TASK_TEMPLATES.map(value => <SelectOption key={value} value={value}>{t(`tasks.template.${value}`)}</SelectOption>)}
            </SelectField>
          </Row>
        ) : null}
        <Row label={t("tasks.field.repeat")} htmlFor={field("repeat")}>
          <SelectField disabled={saving} id={field("repeat")} variant="ghost" size="sm" value={repeat} onValueChange={value => setRepeat(value as Repeat)}>
            {REPEATS.map(value => <SelectOption key={value} value={value}>{t(`tasks.repeat.${value}`)}</SelectOption>)}
          </SelectField>
        </Row>
        {repeat === "once" ? (
          <Row label={t("tasks.field.runAt")}>
            <span className="text-xs text-muted-foreground">{zoneLabel(timeZone)}</span>
            <TaskDateTimeButton disabled={saving} label={t("tasks.field.runAt")} value={runAt} onChange={setRunAt} />
          </Row>
        ) : null}
        {repeat === "hourly" ? (
          <Row label={t("tasks.field.minute")} htmlFor={field("minute")}>
            <Input id={field("minute")} inputMode="numeric" className="h-8 w-16 text-right" value={minute} onChange={event => setMinute(event.target.value.replace(/\D/g, "").slice(0, 2))} />
          </Row>
        ) : null}
        {repeat === "weekly" ? (
          <Row label={t("tasks.field.dayOfWeek")} htmlFor={field("weekday")}>
            <SelectField disabled={saving} id={field("weekday")} variant="ghost" size="sm" value={dayOfWeek} onValueChange={value => setDayOfWeek(Number(value))}>
              {WEEKDAYS.map(day => <SelectOption key={day} value={String(day)}>{weekdayName(day)}</SelectOption>)}
            </SelectField>
          </Row>
        ) : null}
        {repeat === "monthly" ? (
          <Row label={t("tasks.field.dayOfMonth")} htmlFor={field("day")}>
            <Input id={field("day")} inputMode="numeric" className="h-8 w-16 text-right" value={dayOfMonth} title={t("tasks.field.dayOfMonthHint")} onChange={event => setDayOfMonth(event.target.value.replace(/\D/g, "").slice(0, 2))} />
          </Row>
        ) : null}
        {timed ? (
          <Row label={t("tasks.time")} htmlFor={field("time")}>
            <span className="text-xs text-muted-foreground">{zoneLabel(timeZone)}</span>
            <TimeInput id={field("time")} className="h-8 w-20" value={time} onChange={setTime} />
          </Row>
        ) : null}
        {repeat === "custom" ? (
          <Row label={t("tasks.field.cron")} htmlFor={field("cron")}>
            <Input id={field("cron")} className="h-8 w-44 font-mono" value={cron} maxLength={200} title={t("tasks.field.cronHint")} onChange={event => setCron(event.target.value)} spellCheck={false} />
          </Row>
        ) : null}
      </div>
      {repeat === "custom" ? <p className="-mt-2 text-xs text-muted-foreground">{t("tasks.field.cronHint")}</p> : null}

      <div ref={advancedSection} className="flex flex-col gap-3">
        <button type="button" className="settings-disclosure-trigger flex w-fit items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground" aria-expanded={advanced} aria-controls={field("advanced")} onClick={() => setAdvanced(open => !open)}>
          {t("tasks.field.advanced")}
          <ChevronDown aria-hidden="true" className={cn("size-4 transition-transform", advanced && "rotate-180")} />
        </button>
        {/* Folded, it keeps its place in the form and closes to nothing, so opening and closing both glide; while folded nothing in it can be reached.
            The box that clips it reaches into the room the form leaves for focus rings, and no further: any wider and the form scrolls sideways. */}
        <div className="reveal -mt-3" data-state={advanced ? "open" : "closed"} aria-hidden={!advanced || undefined} inert={!advanced}>
          <div className="-mx-[3px] min-h-0 overflow-hidden px-[3px] pb-[3px]">
          <div id={field("advanced")} className="mt-3 flex flex-col gap-2">
            <div className="form-rows">
              {kind === "prompt" ? <>
                <Row label={t("tasks.field.model")} htmlFor={field("model")}>
                  <SelectField disabled={saving} id={field("model")} variant="ghost" size="sm" fluid className="max-w-60" value={model} onValueChange={setModel}>
                    <SelectOption value={DEFAULT_MODEL} disabled={!!defaultItem && !isModelModeAvailable(defaultItem, "chat")}>{defaultModelName ? `${t("tasks.model.default")} · ${defaultModelName}` : t("tasks.model.default")}</SelectOption>
                    {missingModel ? <SelectOption value={model} disabled>{choices.modelsLoaded ? tf("tasks.model.unavailable", { modelId: missingModel }) : missingModel}</SelectOption> : null}
                    {choices.models.map(item => <SelectOption key={modelRefKey(item)} value={modelRefKey(item)} disabled={!isModelModeAvailable(item, "chat")}>{choiceLabel(item)}</SelectOption>)}
                  </SelectField>
                </Row>
                <Row label={t("tasks.field.folder")} htmlFor={field("folder")}>
                  <SelectField disabled={saving} id={field("folder")} variant="ghost" size="sm" fluid className="max-w-60" value={folder} onValueChange={setFolder}>
                    <SelectOption value={NO_FOLDER}>{t("tasks.folder.none")}</SelectOption>
                    {missingFolder ? <SelectOption value={folder}>{t("tasks.folder.revoked")}</SelectOption> : null}
                    {choices.grants.map(grant => <SelectOption key={grant.id} value={grant.id} title={grant.realPath}>{grant.label}</SelectOption>)}
                  </SelectField>
                </Row>
                <Row label={t("tasks.field.approval")} htmlFor={field("approval")}>
                  <SelectField disabled={saving} id={field("approval")} variant="ghost" size="sm" value={approvalRule} onValueChange={value => setApprovalRule(value as ApprovalRule)}>
                    {APPROVAL_RULES.map(rule => <SelectOption key={rule} value={rule}>{t(`approval.rule.${rule}`)}</SelectOption>)}
                  </SelectField>
                </Row>
                <Row label={t("tasks.field.memory")} htmlFor={field("memory")}>
                  <Checkbox disabled={saving} id={field("memory")} checked={usesMemory} onCheckedChange={value => setUsesMemory(value === true)} />
                </Row>
                <Row label={t("tasks.field.effort")} htmlFor={field("effort")}>
                  <SelectField disabled={saving} id={field("effort")} variant="ghost" size="sm" value={effort} onValueChange={setEffort}>
                    <SelectOption value={APP_EFFORT}>{t("tasks.effort.default")}</SelectOption>
                    {TASK_EFFORTS.map(value => <SelectOption key={value} value={value}>{t(`tasks.effort.${value}`)}</SelectOption>)}
                  </SelectField>
                </Row>
                <Row label={t("tasks.field.notify")} htmlFor={field("notify")}>
                  <SelectField disabled={saving} id={field("notify")} variant="ghost" size="sm" value={notify} onValueChange={value => setNotify(value as TaskNotify)}>
                    {TASK_NOTIFY.map(value => <SelectOption key={value} value={value}>{t(`tasks.notifyLevel.${value}`)}</SelectOption>)}
                  </SelectField>
                </Row>
              </> : null}
              {repeat !== "manual" ? <>
                <Row label={t("tasks.field.missed")} htmlFor={field("missed")}>
                  <SelectField disabled={saving} id={field("missed")} variant="ghost" size="sm" value={catchUp ? "catchUp" : "skip"} onValueChange={value => setCatchUp(value === "catchUp")}>
                    <SelectOption value="catchUp">{t("tasks.missed.catchUp")}</SelectOption>
                    <SelectOption value="skip">{t("tasks.missed.skip")}</SelectOption>
                  </SelectField>
                </Row>
                <Row label={t("tasks.field.timeZone")} htmlFor={field("zone")}>
                  <Input id={field("zone")} className="h-8 w-44 text-right" value={timeZone} maxLength={100} onChange={event => setTimeZone(event.target.value)} spellCheck={false} />
                </Row>
              </> : null}
            </div>
            {kind === "prompt" ? <p className="text-xs text-muted-foreground">{t(`approval.ruleHint.${approvalRule}`)} {t("tasks.field.approvalHint")}</p> : null}
            {repeat !== "manual" ? <p className="text-xs text-muted-foreground">{t("tasks.field.missedHint")}</p> : null}
          </div>
          </div>
        </div>
      </div>

      </DialogBody>
      </fieldset>
      {/* Outside what scrolls, so a refusal is read wherever the form was scrolled to. */}
      <Reveal className="-mt-4">{error ? <Alert variant="destructive" className="mt-4"><AlertDescription>{localizeMessage(error)}</AlertDescription></Alert> : null}</Reveal>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>{t("chat.common.cancel")}</Button>
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner data-icon="inline-start" aria-hidden="true" /> : null}
          {task ? t("chat.common.save") : t("tasks.createAction")}
        </Button>
      </DialogFooter>
    </form>
  );
}
