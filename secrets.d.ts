// Runtime secrets configured through Cloudflare; never commit their values.
interface Env {
 BRIDGE_TOKEN: string;
 /** Optional. https:// URL of the Grok Bot webhook trigger. Wake-up is disabled unless both are set. */
 GROK_WEBHOOK_URL?: string;
 /** Optional. Sent as `Authorization: Bearer <value>` to GROK_WEBHOOK_URL. */
 GROK_WEBHOOK_SECRET?: string;
}
