import { z } from "zod";

export const scheduledInputRequestSchema = z.looseObject({
  interactionId: z.string().min(1),
  request: z.looseObject({
    kind: z.string().min(1),
    options: z
      .array(z.looseObject({ id: z.string(), label: z.string() }))
      .optional(),
    prompt: z.string(),
    allowFreeform: z.boolean().optional(),
  }),
});

export const pendingScheduledInputSchema = z
  .array(scheduledInputRequestSchema)
  .min(1);
