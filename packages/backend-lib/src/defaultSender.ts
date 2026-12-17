import { and, eq } from "drizzle-orm";
import { parseDefaultSender } from "isomorphic-lib/src/defaultSender";
import { FeatureNamesEnum } from "isomorphic-lib/src/types";

import { db } from "./db";
import {
  defaultEmailProvider as dbDefaultEmailProvider,
  feature as dbFeature,
} from "./db/schema";
import { getFeatureConfig } from "./features";

export class DefaultSenderError extends Error {
  statusCode = 400;

  code = "invalid_default_sender";

  constructor() {
    super("invalid default sender");
    Object.setPrototypeOf(this, DefaultSenderError.prototype);
  }
}

export async function getDefaultSender(
  workspaceId: string,
): Promise<string | null> {
  const stored = await getFeatureConfig({
    name: FeatureNamesEnum.DefaultSender,
    workspaceId,
  });
  const sender = stored?.sender.trim();
  if (sender) {
    return sender;
  }
  // legacy fallback
  const legacy = await db().query.defaultEmailProvider.findFirst({
    where: eq(dbDefaultEmailProvider.workspaceId, workspaceId),
    columns: { fromAddress: true },
  });
  const legacyFrom = legacy?.fromAddress?.trim() ?? "";
  return legacyFrom.length > 0 ? legacyFrom : null;
}

export async function setDefaultSender({
  workspaceId,
  sender,
}: {
  workspaceId: string;
  sender: string | null;
}): Promise<string | null> {
  const trimmed = sender?.trim() ?? "";
  const parsed = trimmed.length > 0 ? parseDefaultSender(trimmed) : null;
  if (trimmed.length > 0 && !parsed) {
    throw new DefaultSenderError();
  }
  await db().transaction(async (tx) => {
    if (parsed) {
      await tx
        .insert(dbFeature)
        .values({
          workspaceId,
          name: FeatureNamesEnum.DefaultSender,
          enabled: true,
          config: {
            type: FeatureNamesEnum.DefaultSender,
            sender: parsed.sender,
          },
        })
        .onConflictDoUpdate({
          target: [dbFeature.workspaceId, dbFeature.name],
          set: {
            enabled: true,
            config: {
              type: FeatureNamesEnum.DefaultSender,
              sender: parsed.sender,
            },
          },
        });
    } else {
      await tx
        .delete(dbFeature)
        .where(
          and(
            eq(dbFeature.workspaceId, workspaceId),
            eq(dbFeature.name, FeatureNamesEnum.DefaultSender),
          ),
        );
    }
    // legacy value retired
    await tx
      .update(dbDefaultEmailProvider)
      .set({ fromAddress: null })
      .where(eq(dbDefaultEmailProvider.workspaceId, workspaceId));
  });
  return parsed?.sender ?? null;
}
