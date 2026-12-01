# ZICB Transaction Outcome Webhook

ZICB uses this webhook to notify the payments portal when a submitted RTGS, DDACC, or internal transfer is disbursed or fails. Send one callback per transaction item to the same channel used for the original submission.

## Connection details

Use the HTTPS base URL and webhook credentials supplied for the relevant environment. The endpoint paths below are relative to that base URL. UAT and production connection details and credentials are supplied separately.

| Channel | Token endpoint | Callback endpoint |
| --- | --- | --- |
| RTGS | `POST /api/v1/bank/other-bank-rtgs-ft/auth/token` | `POST /api/v1/bank/other-bank-rtgs-ft/callback` |
| DDACC | `POST /api/v1/bank/other-bank-ddacc-ft/auth/token` | `POST /api/v1/bank/other-bank-ddacc-ft/callback` |
| Internal transfer | `POST /api/v1/bank/internal-ft/auth/token` | `POST /api/v1/bank/internal-ft/callback` |

## 1. Obtain a token

Send a JSON body with `Content-Type: application/json` to the token endpoint for the payment channel.

```json
{
  "username": "<webhook-username>",
  "password": "<webhook-password>"
}
```

An HTTP `200 OK` response contains the token. It expires after five minutes and can be used only on the channel that issued it.

```json
{
  "token": "<callback-bearer-token>"
}
```

## 2. Submit the outcome

Send the outcome as JSON to the matching callback endpoint with these headers.

```http
Content-Type: application/json
Authorization: Bearer <callback-bearer-token>
```

| Field | Type | Requirement |
| --- | --- | --- |
| `reference` | String | Required. Use the original submitted batch reference. |
| `prcn_number` | String | Required. Use the original PRCN of the submitted item. |
| `status_code` | Number | Required. Use `200` for disbursed or `400` for failed. |
| `bankRef` | String | Required for a disbursed outcome. Use the ZICB-issued settlement reference. |
| `message` | String | Optional. For a failure, provide the specific reason when available. |

The portal matches the transaction using the channel, `reference`, and `prcn_number`. Preserve both identifiers exactly as submitted.

### Disbursed transaction

```json
{
  "reference": "9e3520ee-7aa3-4d95-bd71-e6e7a1f7d002",
  "prcn_number": "IDC-2026-00002",
  "status_code": 200,
  "bankRef": "ZICB-BANK-REF-001",
  "message": "DISBURSED"
}
```

### Failed transaction

```json
{
  "reference": "9e3520ee-7aa3-4d95-bd71-e6e7a1f7d002",
  "prcn_number": "IDC-2026-00002",
  "status_code": 400,
  "message": "Beneficiary account is closed"
}
```

The two examples represent alternative outcomes. Each uses illustrative references.

## 3. Handle the response

The webhook returns HTTP `200 OK` when it records the callback, including when the callback reports a failed payment. The callback request's `status_code` is the transaction outcome. The response confirms receipt.

```json
{
  "status_code": 200,
  "message": "success"
}
```

| HTTP status | Meaning | Action |
| --- | --- | --- |
| `400` | The server rejected the JSON request or callback fields. | Correct the request using the validation message. |
| `401` | The token request credentials or callback bearer token were rejected. | Verify the credentials, or request a fresh token for the same channel. |
| `409` | The portal reported a conflict. The callback may already be recorded or the payment may be in a state that cannot accept the callback. | Pause automatic retries and ask the integration team to confirm whether the callback was recorded. |
| `503` | Token issuance is unavailable or the callback could not be confirmed. | For callbacks, retry with the same payload after a short delay and obtain a fresh token if needed. If the error persists, provide the channel, reference, PRCN, and response message to the integration team. |
