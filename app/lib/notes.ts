import { z } from "zod";

export const MAX_NOTE_LENGTH = 2000;

// Browsers submit textarea newlines as CRLF, so normalise them first: a line
// break then counts as one character towards the cap.
export const saveNoteSchema = z.object({
  intent: z.literal("save-note"),
  body: z
    .string()
    .transform((body) => body.replace(/\r\n/g, "\n").trim())
    .pipe(
      z
        .string()
        .max(
          MAX_NOTE_LENGTH,
          `A note must be ${MAX_NOTE_LENGTH.toLocaleString("en-US")} characters or fewer.`
        )
    ),
});
