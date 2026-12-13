import type { Env } from "./env";
import { readLegacySettings } from "./data";

/** Sending identity and policy, read from the settings table with vars as defaults. */
export interface MailConfig {
  fromName: string;
  fromAddress: string;
  replyTo: string;
  footerAddress: string;
  dailySendLimit: number;
  publicSignup: boolean;
}

export async function mailConfig(env: Env): Promise<MailConfig> {
  const values = await readLegacySettings(env);

  const limit = Number.parseInt(
    values.daily_send_limit ?? env.DAILY_SEND_LIMIT ?? "90",
    10,
  );

  return {
    fromName: (values.from_name ?? "Bydel").trim() || "Bydel",
    fromAddress: (values.from_address ?? "news@example.com").trim() || "news@example.com",
    replyTo: (values.reply_to ?? "hello@example.com").trim() || "hello@example.com",
    footerAddress:
      (values.footer_address ?? env.MAIL_FOOTER_ADDRESS ?? "Example Ltd, City, Country").trim() ||
      "Example Ltd, City, Country",
    dailySendLimit: Number.isFinite(limit) && limit > 0 ? limit : 90,
    publicSignup: (values.public_signup ?? env.PUBLIC_SIGNUP ?? "on") === "on",
  };
}
