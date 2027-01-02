# Comment delivery retries

A failed API response is not proof that Instagram did not deliver a message.
In particular, Meta error 1 has been observed alongside actual inbox delivery.
Do not retry that outcome as a plain-text fallback or a new polling job.

The comment worker claims each DM/public-reply leg with an atomic DmLog update
before calling Instagram. The existing delivery-unconfirmed flags serve as
in-flight claims. Success replaces a claim with the corresponding sent state.
Only explicit provider rejections release a claim. Network/unknown API errors,
process crashes and failed result writes leave the claim in place. This favors
avoiding duplicate messages; inspect the inbox before manually retrying an
uncertain delivery, including a crash between the claim and the network call.

DM send attempts are incremented in the database, with a limit of three across
all webhook, retry and polling jobs for the campaign/comment pair. New job IDs
cannot reset that limit. Polling skips finished, uncertain or exhausted DM legs
while still allowing an unfinished public reply leg to be handled independently.
Historical Meta code 1/2/5xx failures are treated as uncertain on both paths.

A text fallback requires an explicit Meta code 100 template/button rejection.
If that fallback fails, its own outcome is preserved instead of being replaced
by the earlier template rejection. Meta button-tap jobs also use the existing
durable postback claim so redelivering the same tap cannot send it again.

No campaign is paused by this policy. New comments continue through the normal
flow. No schema migration is required.

## Why a delivery failed

`lib/provider-errors` reads a fixed list of fields from a refused Zernio or Meta
request: HTTP status, Zernio code and type, Meta code and subcode, a short
message, `privateReplyConsumed`, the retry delay and the trace ID. Tokens, keys,
links, email addresses, names and our own message text are removed from the
message. The rest of the answer is dropped. Zernio's v1 API passes Meta's errors
through unfiltered, so do not store any other field without cleaning it, and
never read `error_user_msg`: it can name the person.

`DeliveryLog.failureReason` holds the class and `DeliveryLog.failure` the fields:

| Reason | Meaning |
| --- | --- |
| `CANNOT_MESSAGE` | Instagram does not allow a DM to this person |
| `PRIVATE_REPLY_USED` | The comment's one private reply is spent |
| `RATE_LIMITED` | Too many requests |
| `LOGIN_EXPIRED` | The account or key has to be reconnected |
| `TEMPORARY` | A 5xx, or no answer |
| `UNKNOWN` | Any other refusal |

`NULL` means the failure is from before this was stored, or did not come from a
provider. A later success keeps the reason, so `SENT` with a reason was sent on
a retry. `publicReplyFailure` holds the same for the public reply.

A reason never changes the retries. This includes answers saying that the
comment's private reply is spent (`privateReplyConsumed: true`, or Meta 1545133,
2534023 or 10900): first DMs refused with a 400 have gone out on a later attempt,
perhaps after this same answer.

After a button to a non-follower is refused (1545133), retries fail with other
codes, such as 100/2534025 or 100/2534014. So a stored reason with 1545133 or a
spent private reply is never replaced, and no reason is replaced by
`PRIVATE_REPLY_USED`. The newest attempt is then kept in `failure.latest`, with
its number. Otherwise the last failure is the one stored.
Every attempt, with its number and codes, is in the worker log.

`CANNOT_MESSAGE` and `PRIVATE_REPLY_USED` are expected at volume. They stay
`FAILED` in DM Logs, raise no worker alert, and are counted on their own in
Diagnostics. The worker logs one `delivery_failed` JSON line for every failure.
