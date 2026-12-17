import { createHash } from "crypto";

export function newsletterMailboxHash(mailbox: string): string {
  return createHash("sha256")
    .update(mailbox.trim().toLowerCase())
    .digest("hex");
}
