"use client";
import { useLocale } from "@/lib/locale/client";

import { t, formatDateTime } from "@/lib/locale";
import { workspaceFetch } from "@/lib/workspace-client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCheck, Trash2, Inbox } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/features/settings/settings-section";
import { animateRemoval, removalKey } from "@/lib/ui/removal";
import { SettingsLink } from "@/features/settings/settings-context";
import { openConversationFromHref } from "@/features/chat/open-conversation";
import { settingsSectionForHref } from "@/lib/settings/sections";
type Notice = {
  id: string;
  kind: string;
  title: string;
  detail: string | null;
  href: string | null;
  createdAt: string;
  updatedAt: string;
  readAt: string | null;
};

/**
 * What the app wanted to tell you, kept where it can still be found.
 *
 * A system notification can be refused, suppressed, or missed, so it is not
 * treated as the record — this is. A notice that repeats updates the row it
 * already has rather than stacking a new one every morning, so an outstanding
 * reminder stays one item until it is dealt with.
 */
export function NoticeCenter({ onCountChange }: { onCountChange?: (unread: number) => void }) {
  useLocale();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/notices?includeRead=true", { cache: "no-store" });
      if (!response.ok) return;
      const payload = await response.json();
      const rows: Notice[] = payload.data.notices ?? [];
      setNotices(rows);
      onCountChange?.(payload.data.unread ?? 0);
    } catch {
      // A reminder centre that cannot load must not take the page with it; the
      // rest of the app is unaffected by it being empty.
    } finally {
      setLoading(false);
    }
  }, [onCountChange]);

  useEffect(() => { void load(); }, [load]);

  async function send(method: "PATCH" | "DELETE" | "POST", notice?: Notice) {
    const path = notice ? `/api/notices/${encodeURIComponent(notice.id)}` : "/api/notices";
    const headers = notice?.updatedAt ? { "If-Match": JSON.stringify(notice.updatedAt) } : undefined;
    const response = await workspaceFetch(path, { method, headers }).catch(() => null);
    if (method === "DELETE" && notice && response?.ok) await animateRemoval(notice.id, load);
    else await load();
  }

  const unread = notices.filter((notice) => !notice.readAt);

  return (
    <SettingsSection icon={Inbox} title={<>{t("notices.title")}
          {unread.length > 0 ? (
            <Badge variant="secondary">{unread.length} {t("ui.settings.notice-center.unread")}</Badge>
          ) : null}</>} description={t("ui.settings.notice-center.unresolvedTaskAndBackupRemindersRemain")}>
        <div className="flex flex-col gap-4">
        {loading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Spinner aria-hidden="true" className="h-3 w-3" />
            {t("notices.loading")}
          </p>
        ) : notices.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("notices.empty")}</p>
        ) : (
          <>
            <ul className="settings-list">
              {notices.slice(0, 20).map((notice) => (
                <li
                  className="flex items-start justify-between gap-3"
                  key={notice.id}
                  {...removalKey(notice.id)}
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{t(`notices.title_${notice.title}` as never)}</p>
                    {notice.detail ? <p className="truncate text-xs text-muted-foreground">{notice.detail}</p> : null}
                    <p className="text-[11px] text-muted-foreground">{formatDateTime(new Date(notice.createdAt))}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {/* A notice about a part of the settings opens that part here; any other page is navigated to. */}
                    {notice.href ? settingsSectionForHref(notice.href) ? (
                      <SettingsLink
                        className="text-xs underline underline-offset-2"
                        section={settingsSectionForHref(notice.href)!.section ?? undefined}
                        onClick={() => void send("PATCH", notice)}
                      >
                        {t("notices.open")}
                      </SettingsLink>
                    ) : (
                      <Link
                        className="text-xs underline underline-offset-2"
                        href={notice.href}
                        onClick={() => {
                          // Chat may already be the page behind the settings; it switches to the conversation named.
                          openConversationFromHref(notice.href);
                          void send("PATCH", notice);
                        }}
                      >
                        {t("notices.open")}
                      </Link>
                    ) : null}
                    <Button
                      aria-label={t("notices.dismiss")}
                      onClick={() => void send("DELETE", notice)}
                      size="icon"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {unread.length > 0 ? (
              <Button onClick={() => void send("POST")} size="sm" type="button" variant="ghost">
                <CheckCheck aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
                {t("notices.markAllRead")}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </SettingsSection>
  );
}
