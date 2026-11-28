import './DashboardDialogs.css';
import React from 'react';
import { Modal, useToast } from '../ui/Common';
import {
  getMemberDisplayName,
  getMemberDob,
  getMemberInitials,
} from './dashboardHomeUtils';

interface DashboardBirthdayDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  birthdayMembers: any[];
  now: Date;
  currentDay: number;
}

const getMembershipBadge = (type: string) => {
  const normalizedType = (type || '').toLowerCase();
  if (normalizedType.includes('probation')) return { label: 'Probation', cls: 'bg-amber-400/20 text-amber-800 border-amber-400/30' };
  if (normalizedType.includes('associate')) return { label: 'Associate', cls: 'bg-sky-400/20 text-sky-800 border-sky-400/30' };
  if (normalizedType.includes('full') || normalizedType.includes('voting') || normalizedType.includes('member')) return { label: 'Member', cls: 'bg-violet-400/20 text-violet-800 border-violet-400/30' };
  return { label: type || 'Member', cls: 'bg-slate-100 text-slate-600 border-slate-200' };
};

export const DashboardBirthdayDrawer: React.FC<DashboardBirthdayDrawerProps> = ({
  isOpen,
  onClose,
  birthdayMembers,
  now,
  currentDay,
}) => {
  const { showToast } = useToast();
  const birthdayGroups = new Map<number, typeof birthdayMembers>();
  birthdayMembers.forEach(member => {
    const day = new Date(getMemberDob(member)!).getDate();
    if (!Number.isFinite(day)) return;
    const group = birthdayGroups.get(day) ?? [];
    group.push(member);
    birthdayGroups.set(day, group);
  });
  const sortedGroups = [...birthdayGroups.entries()].sort(([first], [second]) => first - second);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={<div className="birthday-heading"><h2>Birthdays this month.</h2><span>{now.toLocaleString('default', { month: 'long' })}</span></div>}
      size="md"
      drawerOnMobile={true}
      bottomSheet={true}
      dragHandleInHeader
      className="chapter-dialog birthday-dialog"
      scrollInBody={false}
    >
      <div className="birthday-list">
        <ol className="birthday-timeline" aria-label="Birthdays by date">
        {sortedGroups.map(([day, members]) => (
          <li key={day} className={`birthday-group ${day === currentDay ? 'birthday-group-today' : ''}`}>
            <h3 className="birthday-group-date">
              <span>{day} {now.toLocaleString('default', { month: 'short' })}</span>
              {day === currentDay && <span className="birthday-today">Today 🎂</span>}
            </h3>
            <ul aria-label={`${day} ${now.toLocaleString('default', { month: 'long' })}`}>
        {members.map(member => {
          const isToday = day === currentDay;
          const name = getMemberDisplayName(member);
          const avatarUrl = member.general?.avatarUrl || member.general?.avatarUrl;
          const badge = getMembershipBadge(member.jciCareer?.membershipType || '');
          const duesPaid = member.jciCareer?.isDuesPaidCurrentYear ?? (member.duesStatus === 'paid');
          const duesLabel = duesPaid ? 'Dues Paid' : 'Dues Pending';
          const duesCls = duesPaid
            ? 'bg-emerald-400/15 text-emerald-800 border-emerald-400/30'
            : 'bg-red-400/15 text-red-800 border-red-400/30';
          const isInWhatsAppGroup = member.contact?.whatsappJoined || member.contact?.whatsappJoined;

          return (
            <li
              key={member.id}
              className={`birthday-row ${isToday ? 'birthday-row-today' : ''}`}
            >
              <div className="relative flex-shrink-0">
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={name}
                    className={`w-9 h-9 rounded-full object-cover shadow-md ${isToday ? 'ring-2 ring-sky-500/70 ring-offset-1 ring-offset-white' : 'ring-1 ring-slate-200'}`}
                  />
                ) : (
                  <div className={`w-9 h-9 rounded-full bg-[#1f4789] flex items-center justify-center text-sm font-bold text-white shadow-md ${isToday ? 'ring-2 ring-sky-500/70 ring-offset-1 ring-offset-white' : 'ring-1 ring-slate-200'}`}>
                    {getMemberInitials(member)}
                  </div>
                )}
                <span
                  className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full flex items-center justify-center shadow-md"
                  style={isInWhatsAppGroup
                    ? { background: '#25d366', border: '1.5px solid rgba(255,255,255,0.25)' }
                    : { background: '#475569', border: '1.5px solid rgba(255,255,255,0.10)' }}
                  title={isInWhatsAppGroup ? 'In WhatsApp group' : 'Not in WhatsApp group'}
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" className={`w-2.5 h-2.5 ${isInWhatsAppGroup ? 'text-slate-900' : 'text-white'}`}>
                    <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z" />
                    <path d="M12 0C5.373 0 0 5.373 0 12c0 2.123.554 4.118 1.528 5.85L.057 23.25a.75.75 0 0 0 .918.919l5.4-1.47A11.95 11.95 0 0 0 12 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 22c-1.88 0-3.638-.502-5.153-1.378l-.37-.213-3.833 1.043 1.044-3.832-.214-.372A9.944 9.944 0 0 1 2 12C2 6.477 6.477 2 12 2s10 4.477 10 10-4.477 10-10 10z" />
                  </svg>
                </span>
                {isToday && (
                  <span className="absolute -top-0.5 -left-0.5 text-xs leading-none">🎉</span>
                )}
              </div>

              <div className="flex-1 min-w-0">
                <h4 className="font-bold text-[#130f2d] text-sm leading-snug break-words">{name}</h4>
                <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                  <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${badge.cls}`}>
                    {badge.label}
                  </span>
                  <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${duesCls}`}>
                    {duesLabel}
                  </span>
                </div>
              </div>

              {isToday && (
                <button
                  className="birthday-copy"
                  aria-label={`Copy birthday wishes for ${name}`}
                  onClick={() => {
                    navigator.clipboard.writeText(`Happy Birthday ${name}! 🎂 Wishing you a wonderful day!`);
                    showToast('Copied wishes to clipboard!', 'success');
                  }}
                >
                  Copy Wishes
                </button>
              )}
            </li>
          );
        })}
            </ul>
          </li>
        ))}
        </ol>
      </div>
    </Modal>
  );
};
