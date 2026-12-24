import { z } from "zod";

/** Identifiers that must survive a round trip through chat requests. */
export const identifierSchema = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
