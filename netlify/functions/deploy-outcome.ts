// Runs when Netlify finishes or fails a deploy. Netlify signs these events and
// rejects outside calls, so there is no URL to protect.
//
// Records the outcome for Studio, and emails the administrator when a production
// deploy fails. A failure is otherwise silent: the previous site stays up, and
// nobody learns that new content is not reaching it.

import { createClient } from "@supabase/supabase-js";
import { deployFailedEmail, sendMail } from "../../src/lib/mailer";

interface DeployEvent {
  deploy: { context?: string; errorMessage?: string | null; adminUrl?: string };
  site: { name?: string };
}

async function record(ok: boolean, error?: string) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
  const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const { error: rpcError } = await db.rpc("finish_deploy", { p_ok: ok, p_error: error ?? null });
  if (rpcError) console.error(`[deploy-outcome] ${rpcError.message}`);
}

export default {
  async deploySucceeded(event: DeployEvent) {
    if (event.deploy.context === "production") await record(true);
  },

  async deployFailed(event: DeployEvent) {
    if (event.deploy.context !== "production") return;
    const reason = event.deploy.errorMessage || "Unknown error";
    // A push skipped by the `ignore` rule, or stopped by hand, is not a failure.
    if (/cancel|skipped/i.test(reason)) return;
    await record(false, reason);
    const to = process.env.ADMIN_NOTIFY_ADDRESS;
    if (!to) return;
    await sendMail({ to, ...deployFailedEmail({
      siteName: process.env.ORG_NAME || event.site.name || "your website",
      reason, logUrl: event.deploy.adminUrl,
    }) });
  },
};
