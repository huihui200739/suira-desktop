'use strict';

/**
 * Pure RFC 5545 .ics calendar parser (zero external dependencies).
 * Extracts VEVENT entries into Suira calendar event objects.
 */

function unfoldIcsLines(raw) {
  const text = String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = text.split('\n');
  const lines = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else {
      lines.push(line);
    }
  }
  return lines;
}

function unescapeIcsText(value) {
  return String(value || '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function parseIcsDateTime(rawValue, options = {}) {
  const value = String(rawValue || '').trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (dateOnly) {
    return { date: `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}`, time: '' };
  }
  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(value);
  if (!dateTime) return null;
  const [, y, mo, d, h, mi, s = '00', utcFlag] = dateTime;
  if (utcFlag) {
    const utcMs = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    if (Number.isNaN(utcMs)) return null;
    const offsetMin = Number.isFinite(options.tzOffsetMinutes)
      ? Number(options.tzOffsetMinutes)
      : -new Date(utcMs).getTimezoneOffset();
    const shifted = new Date(utcMs + offsetMin * 60000);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      date: `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`,
      time: `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`
    };
  }
  return {
    date: `${y}-${mo}-${d}`,
    time: `${h}:${mi}`
  };
}

function parseIcs(raw, options = {}) {
  const maxEvents = Number(options.limit) > 0 ? Number(options.limit) : 500;
  const lines = unfoldIcsLines(raw);
  const events = [];
  let current = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === 'BEGIN:VEVENT') {
      current = {};
      continue;
    }
    if (trimmed === 'END:VEVENT') {
      if (current && current.title && current.date) {
        events.push({
          uid: current.uid || '',
          title: current.title.slice(0, 120),
          date: current.date,
          time: current.time || '',
          location: (current.location || '').slice(0, 200),
          notes: (current.notes || '').slice(0, 4000),
          category: 'work',
          priority: 'normal',
          done: false
        });
        if (events.length >= maxEvents) break;
      }
      current = null;
      continue;
    }
    if (!current) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const keyPart = line.slice(0, colon);
    const valPart = line.slice(colon + 1);
    const prop = keyPart.split(';')[0].trim().toUpperCase();
    if (prop === 'SUMMARY') current.title = unescapeIcsText(valPart);
    else if (prop === 'UID') current.uid = unescapeIcsText(valPart);
    else if (prop === 'LOCATION') current.location = unescapeIcsText(valPart);
    else if (prop === 'DESCRIPTION') current.notes = unescapeIcsText(valPart);
    else if (prop === 'DTSTART') {
      const parsed = parseIcsDateTime(valPart, options);
      if (parsed) {
        current.date = parsed.date;
        current.time = parsed.time;
      }
    }
  }
  return events;
}

function findNextUpcomingEvent(events, now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const candidates = [];
  for (const item of events || []) {
    if (!item || item.done || item.meta?.done) continue;
    const date = item.date || item.meta?.date || '';
    const time = item.time || item.meta?.time || '';
    if (date !== today) continue;
    if (!time) {
      candidates.push({ id: item.id, title: item.title, date, time: '', minutesUntil: 9999 });
      continue;
    }
    const m = /^(\d{2}):(\d{2})/.exec(time);
    if (!m) continue;
    const eventMin = Number(m[1]) * 60 + Number(m[2]);
    const diff = eventMin - nowMin;
    if (diff >= -15) {
      candidates.push({ id: item.id, title: item.title, date, time: `${m[1]}:${m[2]}`, minutesUntil: diff });
    }
  }
  candidates.sort((a, b) => a.minutesUntil - b.minutesUntil);
  return candidates[0] || null;
}

module.exports = {
  parseIcs,
  parseIcsDateTime,
  unfoldIcsLines,
  findNextUpcomingEvent
};
