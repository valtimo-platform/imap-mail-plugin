# IMAP mail external plugin (app)

A Valtimo [app](https://docs.valtimo.nl): a small Node + Fastify service that GZAC registers by URL
and treats as one external plugin. It polls a mailbox over IMAP with
[imapflow](https://imapflow.com) and starts a case for each new e-mail. It is an app rather than a
Wasm plugin because the Wasm sandbox cannot open sockets and has no timers.

- Plugin id: `ritense.imap-mail`, version `0.1.0`, minimum GZAC `13.56.0`
- Register in GZAC as an integration of kind `APP` (base URL + the `APP_SECRET`)
- Receive only: no actions, provides no contract (`nl.gzac.mail@1` is about sending)

## Run

```bash
npm ci
npm test
npm run build
APP_SECRET=$(openssl rand -hex 32) npm start
```

Or with Docker:

```bash
docker build -t valtimo/imap-mail-app .
docker run -p 8096:8096 -e APP_SECRET=... valtimo/imap-mail-app
```

| Env var | Default | Meaning |
|---|---|---|
| `APP_SECRET` | required | HMAC secret GZAC signs its requests with; the secret entered when registering the app. At least 16 characters. |
| `PORT` | `8096` | HTTP port. |
| `PUBLIC_BASE_URL` | none | URL GZAC reaches the app on; only logged at startup as a hint. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

GZAC refuses plain HTTP for a remote app (the configuration push carries the mailbox password), so
serve it over HTTPS or loopback. Configurations are kept in memory; GZAC re-pushes every
configuration about every 60 seconds with a fresh service token, so a restart converges. Run **one**
replica: two replicas would poll the same mailbox independently.

## Configuration

Mirrors the classic `imap-mail` plugin configuration plus the link that was a `receive-mail`
process link there (case definition, process and filter).

| Property | Type | Default | Meaning |
|---|---|---|---|
| `host` | string | required | IMAP server host name |
| `protocol` | `imaps` \| `imap` | `imaps` | `imaps`: TLS from the start. `imap`: STARTTLS when `startTlsEnable` is on |
| `port` | integer | `993` / `143` | Standard port of the protocol when empty |
| `username` | string | required | Usually the mailbox address |
| `password` | string, secret | required | `x-secret` |
| `startTlsEnable` | boolean | `true` | `imap` only: STARTTLS is required, never a silent fallback to plaintext. Off logs a warning on every poll |
| `folder` | string | `INBOX` | Folder to read |
| `postProcessAction` | `MARK_READ` \| `MOVE` \| `DELETE` \| `NONE` | `MARK_READ` | What happens to a mail once its case exists. `MARK_READ` only reads unseen mail |
| `targetFolder` | string | | Required for `MOVE`, must differ from `folder`; created when missing |
| `maxMessagesPerPoll` | integer 1-500 | `25` | Mails handled per poll, oldest first; the rest follow next time |
| `pollIntervalSeconds` | integer 30-86400 | `300` | Wait after each poll before the next one (the classic default cron was every 5 minutes) |
| `caseDefinitionKey` | string | required | Case definition the case is created in; its active version is used |
| `processDefinitionKey` | string | required | Process started with the case |
| `senderContains`, `subjectContains`, `recipientContains` | string | | Optional filter: case-insensitive substrings, AND-ed. Recipient means the `To` line only |

The configuration is checked whenever it changes (not only by the form), as the classic plugin
does; an invalid one is logged and not polled.

## What it does

Per configuration one poller runs: poll once at start, then `pollIntervalSeconds` after each poll
finishes, so two polls of one configuration never overlap. A changed configuration stops the old
poller (after its running poll) and starts a new one; a re-push with only a new service token does
not restart it. A deleted configuration stops its poller.

Each poll opens one IMAP session, searches the folder, and per candidate mail:

1. Reads envelope and `BODYSTRUCTURE`; checks the filter.
2. Downloads only the text and HTML body parts (decoded to UTF-8). Attachments are listed, not
   downloaded.
3. Calls GZAC with the latest service token:
   `GET /api/v1/case-definition?caseDefinitionKey=…&active=true` (once per poll), then
   `POST /api/v1/process-document/operation/new-document-and-start-process`.
4. Only after GZAC answered 2xx it marks the mail handled.

The case document content uses the classic plugin's process variable names: `mailIdentity`,
`mailMessageId`, `mailSender`, `mailSenderName`, `mailRecipients`, `mailCcRecipients`,
`mailSubject`, `mailReferences`, `mailReceivedAt`, `mailSentAt`, `mailBody`, `mailBodyIsHtml`,
`mailBodyText`, `mailBodyHtml`, `mailBodyTruncated`, `mailAttachments`
(`{fileName, contentType, sizeInBytes}`) and `mailAttachmentCount`. The document definition must
accept these fields. Body choice follows the classic rule: HTML for `multipart/alternative`, plain
text otherwise.

### Duplicate detection without a database

- Every handled mail gets the IMAP keyword `ValtimoProcessed-<configurationId>`, and the search
  excludes it. It is per configuration, so several configurations can read one folder with
  different filters. `MARK_READ` additionally sets `\Seen` (in the same `STORE`), `MOVE` and
  `DELETE` take the mail out of the folder.
- A mail that does not pass the filter only gets the keyword, so other configurations on the same
  folder still see it.
- A server that does not accept custom keywords (`PERMANENTFLAGS` without `\*`, e.g. Exchange):
  the post-process action alone prevents duplicates, non-matching mail is post-processed as the
  classic plugin does, and `NONE` is refused.
- Within one run of the app, identities (`Message-ID`, or UIDVALIDITY + UID) of started cases are
  remembered, so a mail whose marking failed after its case was created is not started twice.

Failures:

| Situation | Effect |
|---|---|
| GZAC answers 400 for a mail (e.g. document validation) | Logged, mail left untouched, retried next poll; the poll continues |
| GZAC unreachable, 401/403, 5xx, no active case definition version | Logged, poll stops, all remaining mail untouched |
| Body part over 10 MB | Refused for good: logged at error, no case, mail marked handled (as the classic plugin) |
| IMAP connection or login fails | Logged, retried next interval |

Each body variant is stored up to 256 KiB characters in the document; longer bodies are cut off and
`mailBodyTruncated` is `true`.

## Permissions

`gzac_api` with exactly the two endpoints above. No egress is declared: the IMAP host is per
configuration and is not an HTTP origin, and egress is informational for an app anyway (bound it
with a network policy). No `log` capability, so GZAC shows no Logs dialog; the app logs to stdout
without passwords, tokens, addresses or mail content.

## Differences from the classic plugin

- IMAP only. POP3 (`pop3`, `pop3s`) is not supported in this version.
- `BASIC` (password) authentication only. No `XOAUTH2`, so Microsoft 365 mailboxes cannot be used
  yet.
- One configuration starts one case definition / process. The classic plugin could feed several
  process links from one mailbox; here you add a configuration per process.
- The process is started by key via `new-document-and-start-process`, not by correlating its
  message start event. Operaton then enters the process at its initial start event: the only one,
  or the none start event when there are several (the classic plugin avoided exactly that). That
  endpoint takes no process variables, so the mail data is in the case document instead. System
  processes (no case) are not supported.
- Reply correlation (`receive-mail` on a receive task or catch event) and `resume-on-mail` are not
  supported: GZAC has no endpoint an external plugin can use to signal a waiting execution.
- No temporary resource storage: bodies are inline in the document, attachments are metadata only.
- No claim table: duplicate detection relies on IMAP state (keyword, flags, folder) plus memory.
  A case created by GZAC whose response never arrived (timeout) can be created again.
- Polls on an interval after completion instead of a cron; no ShedLock, so run one replica.
- No `debug` property: tracing the IMAP dialogue would log mail content.
