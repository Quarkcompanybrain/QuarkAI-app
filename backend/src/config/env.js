require('dotenv').config();

const required = ['MONGODB_URI', 'JWT_SECRET'];

for (const key of required) {
  if (!process.env[key]) {
    console.warn(`[config] Missing env var ${key} — set it in .env before running real flows.`);
  }
}

module.exports = {
  port: process.env.PORT || 4000,
  nodeEnv: process.env.NODE_ENV || 'development',
  clientUrl: process.env.CLIENT_URL || 'http://localhost:5173',

  mongodbUri: process.env.MONGODB_URI,
  // Renamed from VECTOR_INDEX_NAME when vectors moved to 512 dimensions, so a
  // leftover setting can't point search at the old 1536-dimension index.
  vectorIndexName: process.env.VECTOR_SEARCH_INDEX || 'chunk_vector_index_512',

  jwtSecret: process.env.JWT_SECRET,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

  gmailUser: process.env.GMAIL_USER,
  gmailAppPassword: process.env.GMAIL_APP_PASSWORD,

  awsRegion: process.env.AWS_REGION,
  awsAccessKeyId: process.env.AWS_ACCESS_KEY_ID,
  awsSecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  s3BucketName: process.env.S3_BUCKET_NAME,

  anthropicApiKey: process.env.ANTHROPIC_API_KEY,
  // claude-sonnet-4-5 was retired on 2026-11-30; the chat and report calls are
  // written for Sonnet 5.5 (no forced tool_choice, adaptive thinking).
  anthropicChatModel: process.env.ANTHROPIC_CHAT_MODEL || 'claude-sonnet-5-5',
  anthropicChatEffort: process.env.ANTHROPIC_CHAT_EFFORT || 'low',
  anthropicChatTitleModel: process.env.ANTHROPIC_CHAT_TITLE_MODEL || 'claude-haiku-5-5',
  anthropicReportModel: process.env.ANTHROPIC_REPORT_MODEL || process.env.ANTHROPIC_CHAT_MODEL || 'claude-sonnet-5-5',

  openaiApiKey: process.env.OPENAI_API_KEY,
  openaiEmbeddingModel: process.env.OPENAI_EMBEDDING_MODEL || 'text-embedding-3-small',
  // text-embedding-3 models can return shortened vectors; 512 keeps search
  // quality close to the full 1536 at a third of the size. Changing it means
  // re-embedding every chunk and rebuilding the vector index.
  openaiEmbeddingDimensions: Number(process.env.OPENAI_EMBEDDING_DIMENSIONS) || 512,
  // gpt-5.4-nano resolves context but often credits a reply to the wrong
  // person; mini keeps who-said-what straight in production replays.
  openaiIngestionModel: process.env.OPENAI_INGESTION_MODEL || 'gpt-5.4-mini',
  // Files each message of a WhatsApp group linked to several projects under the
  // one project it is about; nano is not reliable enough for this.
  openaiRoutingModel: process.env.OPENAI_ROUTING_MODEL || 'gpt-5.4-mini',
  whatsappIngestionBatchWindowMs: Number(process.env.WHATSAPP_INGESTION_BATCH_WINDOW_MS) || 300_000,
  whatsappIngestionBatchMaxMessages: Number(process.env.WHATSAPP_INGESTION_BATCH_MAX_MESSAGES) || 30,
  whatsappIngestionBatchMaxChars: Number(process.env.WHATSAPP_INGESTION_BATCH_MAX_CHARS) || 12_000,
  emailSyncPollMs: Number(process.env.EMAIL_SYNC_POLL_MS) || 120_000,
  emailIngestionPollMs: Number(process.env.EMAIL_INGESTION_POLL_MS) || 15_000,
  cheerioIngestionPollMs: Number(process.env.CHEERIO_INGESTION_POLL_MS) || 15_000,
  // Public base URL of this API (ending in /api), used to build the Cheerio
  // webhook URLs shown to users. Without it, the request's own host is used.
  publicApiUrl: process.env.PUBLIC_API_URL ? process.env.PUBLIC_API_URL.replace(/\/+$/, '') : null,
  whatsappIngestionBatchPollMs: Number(process.env.WHATSAPP_INGESTION_BATCH_POLL_MS) || 15_000,
  // Messages from chats that no project uses are deleted after this many days.
  whatsappUnlinkedMessageRetentionDays: Number(process.env.WHATSAPP_UNLINKED_MESSAGE_RETENTION_DAYS) || 30,

  // Daily brief emailed to org admins. Sent once per org per local date, at or
  // after DAILY_REPORT_HOUR in DAILY_REPORT_TIMEZONE.
  dailyReportEnabled: process.env.DAILY_REPORT_ENABLED !== 'false',
  dailyReportHour: process.env.DAILY_REPORT_HOUR ? Number(process.env.DAILY_REPORT_HOUR) : 9,
  dailyReportTimezone: process.env.DAILY_REPORT_TIMEZONE || 'Asia/Kolkata',
  dailyReportPollMs: Number(process.env.DAILY_REPORT_POLL_MS) || 300_000,

  // Base64 of the Google service account's JSON key; enables the chat's
  // Google Sheets/Docs tools. Users share files with that account's email.
  googleServiceAccountKeyBase64: process.env.GOOGLE_SERVICE_ACCOUNT_KEY_BASE64 || null,

  sentryDsn: process.env.SENTRY_DSN,

  integrationEncryptionKey: process.env.INTEGRATION_ENCRYPTION_KEY,
};
