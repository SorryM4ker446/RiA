import { z } from "zod";
import { t } from "@/lib/locale";
import { projectChangeItemsSchema } from "@/lib/project-files/changes";
import { DiffText } from "./diff-text";

export function ProjectChangeResult({ output }: { output: unknown }) {
  const items = projectChangeItemsSchema.safeParse((output as { items?: unknown } | null)?.items).data;
  if (!items?.length) return null;
  return <section className="flex min-w-0 flex-col gap-1 text-xs" aria-label={t("chat.projectChanges.items")}>
    <ul className="flex min-w-0 flex-col gap-1">
      {items.map((item, index) => <li key={index} className="flex min-w-0 flex-wrap gap-x-2 gap-y-1">
        {item.action ? <span>{t(`chat.projectChanges.${item.action}`)}</span> : null}
        <span className="break-all font-medium">{item.path}</span>
        <span className={item.outcome === "needs-check" ? "text-warning" : "text-muted-foreground"}>{t(`chat.projectChanges.${item.outcome}`)}</span>
        {item.detail ? <p className="basis-full break-words text-muted-foreground">{item.detail}</p> : null}
      </li>)}
    </ul>
  </section>;
}

const detail = z.object({ status: z.enum(["text", "too-large", "unavailable", "unchanged", "metadata-or-line-endings", "binary-or-unsupported"]), diff: z.string().optional() });
const fileStatus = z.enum(["added", "modified", "created", "deleted", "unmerged", "unchecked"]);
const diffResult = z.object({
  complete: z.boolean(),
  files: z.array(z.object({
    path: z.string(), staged: fileStatus.nullable().optional(), unstaged: fileStatus.nullable().optional(), untracked: z.boolean().optional(),
    diffs: z.object({ staged: detail.optional(), unstaged: detail.optional(), untracked: detail.optional() }).optional(), diff: detail.optional(),
    current: z.boolean().optional(), kind: fileStatus.optional(),
  })).max(100),
});

export function ProjectDiffResult({ output }: { output: unknown }) {
  const result = diffResult.safeParse(output).data;
  if (!result) {
    const status = z.enum(["git-unavailable", "not-a-repository", "outside-workspace", "git-read-incomplete", "run-unavailable"])
      .safeParse((output as { status?: unknown } | null)?.status).data;
    return status ? <p className="text-muted-foreground" role="status">{t(`chat.projectChanges.${status}`)}</p> : null;
  }
  return <div className="flex min-w-0 flex-col gap-2">
    {!result.complete ? <p role="status" className="text-muted-foreground">{t("chat.projectChanges.incomplete")}</p> : null}
    {result.files.length === 0 ? <p className="text-muted-foreground">{t("chat.projectChanges.empty")}</p> : null}
    {result.files.map(file => <div key={file.path} className="flex min-w-0 flex-col gap-1">
      <p className="break-all font-medium">{file.path}</p>
      <p className="text-muted-foreground">{[
        file.staged && `${t("chat.projectChanges.staged")} · ${t(`chat.projectChanges.${file.staged}`)}`,
        file.unstaged && `${t("chat.projectChanges.unstaged")} · ${t(`chat.projectChanges.${file.unstaged}`)}`,
        file.untracked && t("chat.projectChanges.untracked"),
        file.kind && t(`chat.projectChanges.${file.kind}`), file.current === false && t("chat.projectChanges.needs-check"),
      ].filter(Boolean).join(" / ")}</p>
      {(["written", "staged", "unstaged", "untracked"] as const).map(key => {
        const diff = key === "written" ? file.diff : file.diffs?.[key];
        if (!diff) return null;
        const label = t(`chat.projectChanges.${key}`);
        return diff.diff ? <pre key={key} className="execution-code chat-list-scroll" aria-label={label}><DiffText diff={diff.diff} /></pre>
          : <p key={key} className="text-muted-foreground">{label} · {t(`chat.projectChanges.${diff.status}`)}</p>;
      })}
    </div>)}
  </div>;
}
