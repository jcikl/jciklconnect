# WhatsApp × Whapi × YCloud implementation setup

## Included server endpoints

| Endpoint | Configure it in | Purpose |
| --- | --- | --- |
| `/.netlify/functions/whatsapp-command-webhook` | Whapi inbound webhook | Verifies the webhook HMAC, identifies the active member by phone, then sends the requested Flow through YCloud. |
| `/.netlify/functions/whatsapp-flow-data` | YCloud Flow `endpointUri` | Supplies Flow data and performs a confirmed allow-listed Flow action. |
| `/.netlify/functions/whatsapp-flow-response` | Optional YCloud Flow-response webhook | Handles providers that post final Flow results separately. |

All endpoints require HTTPS after deployment. Do not point any provider at localhost.

## Netlify environment variables

Set these in Netlify's server-side environment only. Never create `VITE_*` versions and never paste values into source control.

| Variable | Required | Purpose |
| --- | :---: | --- |
| `FIREBASE_ADMIN_PROJECT_ID` / `FIREBASE_ADMIN_CLIENT_EMAIL` / `FIREBASE_ADMIN_PRIVATE_KEY` | Yes | Existing Admin SDK credentials. |
| `WHAPI_WEBHOOK_SECRET` | Yes | Random server-only secret used to authenticate the Whapi callback URL. The webhook also supports a SHA-256 HMAC signature or `X-Whapi-Secret` when a provider supplies one. |
| `WHATSAPP_FLOW_TOKEN_SECRET` | Yes | Random server-only secret used to bind Flow sessions to a verified member. |
| `WHATSAPP_FLOW_PRIVATE_KEY` | Yes for a Meta-hosted Flow endpoint | Private PEM matching the public key uploaded in WhatsApp Manager. Store escaped newlines as `\n`; never expose this value to the browser or source control. |
| `YCLOUD_API_KEY` | Yes | YCloud server API key. |
| `YCLOUD_WHATSAPP_FROM` | Yes | YCloud business sender phone in E.164 format. |
| `YCLOUD_WEBHOOK_SECRET` | Optional | HMAC secret for the optional final-response webhook. |
| `YCLOUD_FLOW_ID_ZOOM_CREATE_V1` | Yes for `/zoom` | Published YCloud Flow ID: `1128846136167458`. |
| `YCLOUD_FLOW_ID_PROFILE_ENTRY_V1` | Yes for `/profile` | Published YCloud Flow ID: `4607856459528083`. |
| `YCLOUD_FLOW_ID_EVENT_SEARCH_V1` | Yes for `/event` | Published YCloud Flow ID: `1484989573581258`. |
| `ZOOM_CLIENT_ID` / `ZOOM_CLIENT_SECRET` / `ZOOM_ACCOUNT_ID` / `ZOOM_HOST_USER_ID` | Yes for `/zoom` writes | Existing server-side Zoom account credentials and host. |

`zoom-manage-v1`, `profile-personal-v1` and `profile-business-v1` are normally navigated inside their parent Flow. If they are instead sent directly, set their matching `YCLOUD_FLOW_ID_*` variables too.

## Flow publication sequence

1. Create each Flow as a draft in YCloud with `publish: false`, its endpoint URI set to `whatsapp-flow-data`, and the screens from [the Flow draft](whatsapp-ycloud-flow-drafts.md).
   Import the matching JSON from [`ycloud-flow-json/`](ycloud-flow-json/) (`zoom-booking.json`, `profile.json`, or `event-search.json`).
2. For a Meta-hosted endpoint, upload the matching public key in WhatsApp Manager and set `WHATSAPP_FLOW_PRIVATE_KEY` in Netlify. The endpoint decrypts each request and returns an AES-GCM, Base64-encoded response using the inverted request IV.
3. Use the YCloud preview / test recipient to confirm `ping`, `INIT`, back navigation and error state.
4. Publish the Flow only after test messages confirm the token and endpoint setup.
5. Set the returned Flow IDs in Netlify environment variables, deploy, then send `/zoom`, `/profile` and `/event` from a test member number.

Outbound Flow messages use `navigate` to the `WELCOME` entry screen. Do not send an empty `flow_action_payload.data` object: WhatsApp/YCloud accepts optional initial data only when that object contains at least one value.

### Whapi inbound command settings

Set the Whapi channel webhook URL to `https://jciklconnect.netlify.app/api/whatsapp/<URL-encoded-WHAPI_WEBHOOK_SECRET>`, use **Body** mode and enable incoming **Messages** events. The final path segment must exactly match Netlify's `WHAPI_WEBHOOK_SECRET`; this avoids providers that strip URL query parameters. Do not commit, share or paste the resulting URL outside Whapi; rotate the secret if it is exposed. Use Whapi's **Check webhook** control after saving.

The Flow endpoint response target is under 15 seconds; it performs only a bounded member lookup, one action and a minimal audit write. Error logs intentionally omit message body, phone number, provider request body and secrets.

## Acceptance checks

- `/zoom`: a member can create, list, edit and cancel only a meeting whose `createdByMemberId` equals their verified member ID. A second member cannot read or modify it through the Flow endpoint.
- `/profile`: personal updates are limited to English name, mobile, address, biography, hobbies, skills, apparel cut, T-shirt / jacket size and embroidered name. Business Connect shows a read-only current listing and offers summary; members may update the allow-listed company, position, management level, logo URL, website, industry, description, categories, products/services, referral industries/types and international-business preference. The server commits `members` first, then refreshes `memberCards` and `publicBusinessListings`. Verify identity, role, dues, listing visibility and offer records remain unchanged.
- `/event`: sends no more than ten eligible active-event result cards; every CTA goes to the JCI Malaysia Roadmap and creates no registration in Firestore.
- Retry one completed Flow delivery and confirm the same signed Flow nonce/action does not execute twice. The server stores a server-only idempotency record before any Zoom call; start a new command after a failed action.

## Known operational decision

Member phone values are not stored in a normalized indexed field today. The server therefore projects and checks active members on receipt, normalizes the phone in memory, and accepts exactly one match. This is safe for the current chapter size but should be replaced by a server-maintained `whatsappPhoneE164` field plus unique-index / collision handling before substantially increasing membership volume.
