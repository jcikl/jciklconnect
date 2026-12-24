# WhatsApp × YCloud Flow 草稿

> 状态：待审核，未发布，未连接 YCloud / Whapi / Zoom 生产凭据。
> 版本：2026-12-01
> 适用入口：已由 Whapi 验证为有效会员的 WhatsApp 对话。

## 范围与边界

| 指令 | 可做 | 不可做 |
| --- | --- | --- |
| `/zoom` | 建立、查看、更新自己建立的 Zoom 会议；以取消取代删除 | 查看 / 更新其他会员会议；物理删除会议 |
| `/profile` | 更新自己的个人资料或商业资料 | 新建 / 删除会员资料；改角色、会籍、NRIC、出生日期、权限、财务资料 |
| `/event` | 筛选有效活动，取得 Roadmap 报名链接 | 直接在 WhatsApp 写入活动报名 |

每次提交均由服务端以 `whapiSender` 映射到 `memberId`，而不是相信 Flow 回传的会员编号。所有写入保留 command audit；Flow 的 payload 不包含 Firebase、Zoom、Whapi 或 YCloud 密钥。

## 总入口：Whapi 指令 → YCloud Flow / Carousel

```text
会员发送 /zoom、/profile 或 /event
        ↓
Whapi webhook：验证签名、号码、会员状态
        ↓
Command router
  /zoom    → 发送 Zoom Flow
  /profile → 发送 Personal / Business 选择 Flow
  /event   → 发送 Event filter Flow
        ↓
YCloud Flow 完成回调 → 服务端重新授权、验证 payload
        ↓
Zoom / members / projects 读取或写入，或 YCloud Event Carousel
```

## 共享 Flow 契约

Flow 以动态 data endpoint 取得选项，也以 data endpoint 或完成回调提交结果。实际 YCloud API 的 Flow JSON 版本与 Flow ID 在发布时注入，不写入本草稿。

```json
{
  "context": {
    "command": "zoom.create | zoom.manage | profile.personal | profile.business | event.search",
    "memberId": "server-resolved only",
    "locale": "en-MY",
    "timezone": "Asia/Kuala_Lumpur"
  },
  "complete": {
    "flowKey": "draft key below",
    "action": "server allow-listed action",
    "payload": "only visible form values"
  }
}
```

Shared server responses:

- **Success**: brief confirmation and, when applicable, a Zoom join link or Roadmap registration URL.
- **Validation error**: keep the Flow open with field-level message; never expose provider errors or secrets.
- **Expired/unauthorized**: end the Flow and request the member to resend the command.
- **Audit**: store command, member ID, result, timestamp and opaque provider request ID; do not store full WhatsApp content or tokens.

---

## Flow A — `/zoom`: new Zoom booking

**Draft key:** `zoom-create-v1`
**Trigger:** validated member sends `/zoom`, then chooses **New meeting**.
**Final operation:** `zoom.create`; server sets `createdByMemberId` from verified sender.

### Screens

| Screen | Components | Dynamic data / validation | Primary action |
| --- | --- | --- | --- |
| `ZOOM_HOME` | Navigation list: New meeting, My upcoming meetings | count and next meeting summary, if any | New → `MEETING_DETAILS`; My → Flow B |
| `MEETING_DETAILS` | Topic text input; date picker; start-time dropdown; duration dropdown | date ≥ today, start-time slots in Kuala Lumpur time, duration allow-list 30/45/60/90/120 min | Continue |
| `MEETING_REVIEW` | Read-only topic/date/time/duration and notice “Only you can manage this meeting” | confirm checkbox required | Create meeting |
| `ZOOM_RESULT` | Meeting confirmed; date/time; join link; “Manage my meetings” | only rendered after server success | Done |

### Completion payload

```json
{
  "flowKey": "zoom-create-v1",
  "action": "zoom.create",
  "payload": {
    "topic": "Board meeting",
    "startDate": "2026-12-05",
    "startTime": "19:00",
    "durationMinutes": 60,
    "timezone": "Asia/Kuala_Lumpur",
    "confirmed": true
  }
}
```

### Server-only controls

1. Resolve the sender to an active member; do not accept `memberId` from payload.
2. Create the actual Zoom meeting, then persist its `zoomMeetingId`, status and `createdByMemberId` in `zoomBookings`.
3. Return the join URL only to the creating member in the Flow / follow-up message.

---

## Flow B — `/zoom`: manage my meeting

**Draft key:** `zoom-manage-v1`
**Trigger:** “My upcoming meetings” from Flow A.
**Final operations:** `zoom.update` or `zoom.cancel`.

### Screens

| Screen | Components | Dynamic data / validation | Primary action |
| --- | --- | --- | --- |
| `MY_MEETINGS` | Navigation list of upcoming meetings: topic, date/time, duration, status | endpoint returns only `zoomBookings` where `createdByMemberId` equals verified member | Select meeting |
| `MEETING_ACTION` | Selected meeting summary; radio group: Edit / Cancel | endpoint re-checks ownership and active status | Continue |
| `EDIT_MEETING` | Topic, date, time and duration fields | same validation as Flow A; must remain future meeting | Save changes |
| `CANCEL_CONFIRM` | Read-only summary; required checkbox explaining cancellation | cancellation reason optional, max 240 chars | Cancel meeting |
| `ACTION_RESULT` | Updated / cancelled message and one return action | provider response summary only | Done |

### Update payload

```json
{
  "flowKey": "zoom-manage-v1",
  "action": "zoom.update",
  "payload": {
    "bookingId": "opaque-server-issued-id",
    "topic": "Board meeting — revised",
    "startDate": "2026-12-06",
    "startTime": "19:30",
    "durationMinutes": 90
  }
}
```

### Cancel payload

```json
{
  "flowKey": "zoom-manage-v1",
  "action": "zoom.cancel",
  "payload": {
    "bookingId": "opaque-server-issued-id",
    "confirmed": true,
    "reason": "Schedule changed"
  }
}
```

The server must query ownership itself for every screen request and completion. Cancellation updates the Zoom meeting and booking status; it does not physically erase either record.

---

## Flow C — `/profile`: choose profile type

**Draft key:** `profile-entry-v1`
**Trigger:** validated member sends `/profile`.

### Screen

`PROFILE_HOME` is a navigation list with:

1. **Personal profile** — English name, phone, address, biography, interests and skills.
2. **Business profile** — company and Business Connect profile details.

The option text reflects whether the verified member has a business profile, but never creates a second member record.

---

## Flow D — `/profile`: personal profile update

**Draft key:** `profile-personal-v1`
**Final operation:** `member.updatePersonalSelf`.

### Screens

| Screen | Components | Editable fields | Primary action |
| --- | --- | --- | --- |
| `PERSONAL_BASICS` | Text inputs and address multi-line input | English/display name, phone, address | Continue |
| `PERSONAL_ABOUT` | Multi-line bio; multi-select chips / checkbox groups | biography, hobbies, skills | Review |
| `PERSONAL_REVIEW` | Changed-field summary only | none | Save profile |
| `PERSONAL_RESULT` | success message | none | Done |

### Payload allow-list

```json
{
  "flowKey": "profile-personal-v1",
  "action": "member.updatePersonalSelf",
  "payload": {
    "englishName": "Example member",
    "phone": "+60XXXXXXXXX",
    "address": "Member-provided address",
    "bio": "Short biography",
    "hobbies": ["Hiking"],
    "skills": ["Public speaking"],
  }
}
```

Locked values are intentionally absent: legal / ID name, NRIC, date of birth, nationality, gender, role, board status, membership type, dues, attendance, introducer, privacy security settings and all financial fields.

---

## Flow E — `/profile`: business profile update

**Draft key:** `profile-business-v1`
**Final operation:** `member.updateBusinessSelf`.

### Screens

| Screen | Components | Dynamic data / validation | Primary action |
| --- | --- | --- | --- |
| `BUSINESS_CORE` | Text inputs, company description multi-line input, industry dropdown | industry choices supplied by the canonical referral options list | Continue |
| `BUSINESS_OFFERING` | Products/services and business-category inputs; separate free-text What I have and What I need | resource fields represent connections/resources and desired collaboration, not products/services | Continue |
| `BUSINESS_CONNECT` | International-business radio group; website input | URL validation | Review |
| `BUSINESS_REVIEW` | Changed-field summary and Business Connect publication notice | required consent only if changing public visibility | Save business profile |
| `BUSINESS_RESULT` | success / pending-review status | none | Done |

### Payload allow-list

```json
{
  "flowKey": "profile-business-v1",
  "action": "member.updateBusinessSelf",
  "payload": {
    "companyName": "Example company",
    "positionTitle": "Director",
    "website": "https://example.org",
    "companyDescription": "Business description",
    "industry": "Travel & Tourism",
    "businessCategories": ["Service Provider"],
    "productsAndServices": "Services offered",
    "whatIHave": "A network of event organizers",
    "whatINeed": "Technology partners",
    "openToInternationalBusiness": true,
  }
}
```

The server updates the verified member document first, then invokes the existing public Business Connect projection / sync route. It must never accept a public directory identity, chapter membership, role or approval flag from the Flow.

---

## Flow F — `/event`: search active events

**Draft key:** `event-search-v1`
**Final operation:** `event.search`; it is read-only.

### Screens

| Screen | Components | Dynamic data / validation | Primary action |
| --- | --- | --- | --- |
| `EVENT_FILTER` | keyword input, event-type dropdown, date-range selector | active / future event types and permitted dates | Find events |
| `EVENT_EMPTY` | empty illustration / text and “Change filters” action | only when no active result | Back |
| `EVENT_RESULT` | “Results sent in chat” confirmation | server sends the matching carousel separately | Done |

### Search payload

```json
{
  "flowKey": "event-search-v1",
  "action": "event.search",
  "payload": {
    "keyword": "leadership",
    "eventType": "training",
    "dateFrom": "2026-12-01",
    "dateTo": "2027-03-31"
  }
}
```

### Follow-up YCloud carousel

The Flow does not itself render results. After server-side search, YCloud sends a WhatsApp carousel, one card per allowed event:

| Card element | Source | Rule |
| --- | --- | --- |
| Poster image | existing public event poster | use a carousel only when every returned event has a public image; otherwise send a text list |
| Title | event title | text escaped and truncated safely |
| Date + location | event schedule / venue | Kuala Lumpur date formatting |
| Price + status | event registration data | show “Registration open / closed” |
| CTA | JCI Malaysia Roadmap registration URL | external link only; no Firestore registration write |

The carousel result must preserve the original filter values in the audit record but not send the member’s phone number or unrelated private event data to YCloud.

## Dynamic endpoint routes to implement after approval

| Flow data need | Proposed server endpoint | Required server enforcement |
| --- | --- | --- |
| Zoom slots + own meetings | `/.netlify/functions/whatsapp-flow-data?flow=zoom-*` | verified sender and `createdByMemberId` ownership |
| Personal/business initial values + option lists | `/.netlify/functions/whatsapp-flow-data?flow=profile-*` | verified sender; output only allow-listed fields |
| Event filter values + carousel results | `/.netlify/functions/whatsapp-flow-data?flow=event-search-v1` | active / publicly eligible events only |
| Completed Flow operation | `/.netlify/functions/whatsapp-flow-response` | verify provider request, replay protection, allow-list action, audit |

## Approval checklist before implementation

- [ ] Confirm the visible copy / field labels and the member-facing languages (English only or English + BM / Chinese).
- [ ] Create the first published Flow set without media upload fields. Photo/logo editing is deliberately out of this release until an authenticated upload design is approved.
- [ ] Confirm the exact member phone identity field that Whapi validates against.
- [ ] Confirm Zoom cancellation semantics and whether cancelled meetings remain visible in the member’s history.
- [ ] Approve server-side endpoints, audit retention and Firestore schema additions before any production write is enabled.
