import { randomUUID } from "node:crypto";
import { z } from "zod";

/**
 * Topics are a way to look through MEMORY.md, and only that: they are worked out from
 * the notes, never sent to a model as memory, and joined to the document whenever they
 * are read. So a topic can be out of date, but it cannot show a note that is not there
 * or keep one from view: a note no topic holds is simply not sorted yet.
 */

export type MemoryNote = { line: number; text: string };
export type StoredTopic = { id: string; title: string; summary: string; notes: string[]; lines?: number[]; updatedAt: string };
export type MemoryTopic = { id: string; title: string; summary: string; updatedAt: string; notes: MemoryNote[] };
export type TopicReply = { id?: string; title: string; summary: string; lines: number[] };

export const MAX_TOPIC_TITLE = 60, MAX_TOPIC_SUMMARY = 300;

const storedSchema = z.array(z.object({
  id: z.string(), title: z.string(), summary: z.string(), notes: z.array(z.string()),
  lines: z.array(z.number().int().positive()).optional(), updatedAt: z.string(),
}));

export function readStoredTopics(raw: string | null | undefined): StoredTopic[] {
  try { return storedSchema.parse(JSON.parse(raw ?? "[]")); } catch { return []; }
}

/**
 * The notes as their topics hold them. A topic that lost a note, or whose summary is
 * blank, is not settled: its summary may speak of what has gone, so it is not shown.
 */
export function viewTopics(notes: MemoryNote[], stored: StoredTopic[]) {
  const free = new Map(notes.map(note => [note.line, note]));
  let settled = true;
  const topics = stored.flatMap((topic): MemoryTopic[] => {
    const held = topic.notes.flatMap((text, index) => {
      // Older groups only stored text. Preserve their displayed occurrence
      // order until the next write records the exact lines.
      const note = topic.lines ? free.get(topic.lines[index]) : notes.find(item => item.text === text && free.has(item.line));
      if (!note || note.text !== text) return [];
      free.delete(note.line);
      return [note];
    });
    if (held.length !== topic.notes.length) settled = false;
    if (!held.length) return [];
    const title = held.length === topic.notes.length ? topic.title : "";
    const summary = title ? topic.summary : "";
    if (!summary) settled = false;
    return [{ id: topic.id, title, summary, updatedAt: topic.updatedAt, notes: held }];
  });
  const unsorted = [...free.values()].sort((a, b) => a.line - b.line);
  return { topics, unsorted, settled: settled && !unsorted.length };
}

function storeTopic(topic: MemoryTopic): StoredTopic {
  return { ...topic, notes: topic.notes.map(note => note.text), lines: topic.notes.map(note => note.line) };
}

/** Follow each surviving line through the write, even when two notes say
 * the same thing. A manual edit keeps its group, but invalidates both labels. */
export function topicsAfterWrite(topics: MemoryTopic[], retained: ReadonlyMap<number, MemoryNote>, keepEdits: boolean): StoredTopic[] {
  return topics.flatMap(topic => {
    const notes = topic.notes.flatMap(note => {
      const next = retained.get(note.line);
      return next && (keepEdits || next.text === note.text) ? [next] : [];
    });
    if (!notes.length) return [];
    const unchanged = notes.length === topic.notes.length && notes.every((note, index) => note.text === topic.notes[index].text);
    return [storeTopic({ ...topic, notes, ...(!unchanged && { title: "", summary: "" }) })];
  });
}

/**
 * Turns a model's reply into topics, holding it to the notes that exist. A line it did
 * not know or already placed is ignored, so what it says can only arrange the notes. A
 * topic keeps its date unless what it says or holds changed.
 */
export function topicsFromReply(reply: TopicReply[], notes: MemoryNote[], previous: StoredTopic[], now = new Date()): StoredTopic[] {
  const byLine = new Map(notes.map(note => [note.line, note]));
  const placed = new Set<number>();
  const ids = new Set<string>();
  const current = viewTopics(notes, previous).topics;
  const result = reply.flatMap(item => {
    const title = item.title.replace(/\s+/g, " ").trim().slice(0, MAX_TOPIC_TITLE);
    if (!title) return [];
    const held = item.lines.flatMap(line => {
      const note = byLine.get(line);
      if (!note || placed.has(line)) return [];
      placed.add(line);
      return [note];
    });
    if (!held.length) return [];
    const earlier = item.id && !ids.has(item.id) ? current.find(topic => topic.id === item.id) : undefined;
    const id = earlier?.id ?? randomUUID();
    ids.add(id);
    const summary = item.summary.replace(/\s+/g, " ").trim().slice(0, MAX_TOPIC_SUMMARY);
    const same = earlier && earlier.title === title && earlier.summary === summary && earlier.notes.length === held.length && earlier.notes.every(note => held.includes(note));
    return [storeTopic({ id, title, summary, notes: held, updatedAt: same ? earlier.updatedAt : now.toISOString() })];
  });
  // A partial response can omit whole groups. Keep only those whose identity
  // and complete membership are still available.
  const omitted = current.filter(topic => !ids.has(topic.id) && topic.notes.every(note => !placed.has(note.line)));
  return [...result, ...omitted.map(storeTopic)];
}
