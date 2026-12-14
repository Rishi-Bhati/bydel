// Outbox delivery adapter (design 7.2).
// Never sends mail over the network and never touches the database directly:
// the delivery core persists outbox messages through src/data/ via its outbox hook.
import { assertSingleRecipientAddress } from "../net";
import type {
  Adapter,
  Capabilities,
  CheckResult,
  Connection,
  ConnectionSecrets,
  ConnectionSettings,
  FieldSpec,
  OutgoingMessage,
  Problem,
  SendResult,
} from "../types";

export const outboxCapabilities: Capabilities = {
  replyTo: true,
  customHeaders: true,
  idempotency: true,
  statusLookup: false,
  webhooks: false,
  bounces: false,
  priority: true,
  queueDepth: false,
  batchSize: 100,
  maxMessageBytes: 40 * 1024 * 1024,
};

export const outboxSettingsSchema: FieldSpec[] = [];

function validate(_settings: ConnectionSettings, _secrets: ConnectionSecrets): Problem[] {
  return [];
}

async function testConnection(_conn: Connection): Promise<CheckResult> {
  return {
    ok: true,
    code: "ok",
    message: "Outbox stores messages locally for testing and previews. Nothing is sent.",
  };
}

async function checkSender(_conn: Connection, _sender: string): Promise<CheckResult> {
  return {
    ok: true,
    code: "ok",
    message: "Outbox accepts any sender address.",
  };
}

async function send(_conn: Connection, msg: OutgoingMessage): Promise<SendResult> {
  assertSingleRecipientAddress(msg.to);
  return {
    ok: true,
    remote_id: crypto.randomUUID(),
  };
}

async function sendBatch(_conn: Connection, msgs: OutgoingMessage[]): Promise<SendResult[]> {
  return msgs.map((msg) => {
    assertSingleRecipientAddress(msg.to);
    return {
      ok: true,
      remote_id: crypto.randomUUID(),
    };
  });
}

export const outboxAdapter: Adapter = {
  kind: "outbox",
  label: "Outbox (test mode)",
  capabilities: outboxCapabilities,
  settingsSchema: outboxSettingsSchema,
  validate,
  testConnection,
  checkSender,
  send,
  sendBatch,
};

export default outboxAdapter;
