export type ZoomBookingStatus = 'confirmed' | 'cancelled';

export interface ZoomBooking {
  id: string;
  memberId: string;
  memberName: string;
  memberEmail: string;
  topic: string;
  startTime: string;   // ISO 8601
  duration: number;    // minutes
  zoomMeetingId: number;
  zoomJoinUrl: string;
  zoomPassword: string;
  status: ZoomBookingStatus;
  createdAt: string;
  /** Immutable creator recorded for WhatsApp ownership checks. */
  createdByMemberId?: string;
  /** Present when Zoom created the record through its signed webhook. */
  source?: 'zoom-webhook' | 'zoom-sync' | 'whatsapp-flow';
  zoomHostId?: string;
  zoomHostEmail?: string;
  lastSyncedAt?: string;
}

export interface ZoomBookingCreateInput {
  topic: string;
  startTime: string;
  duration: number;
}
