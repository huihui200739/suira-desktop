'use strict';

/**
 * Pure RFC 5545 .ics calendar parser.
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

function localOccurrence(value, zone, options) {
  const plain = parseIcsDateTime(value, options);
  if (!plain?.time || !zone || /Z$/i.test(value)) return plain;
  const format = new Intl.DateTimeFormat('en-GB', {timeZone:zone,year:'numeric',month:'2-digit',
    day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const wall = Date.parse(plain.date+'T'+plain.time+':00Z');
  let instant = wall;
  for (let i=0; i<3; i++) {
    const parts = Object.fromEntries(format.formatToParts(instant).map(p=>[p.type,p.value]));
    const delta = wall-Date.UTC(+parts.year,+parts.month-1,+parts.day,+parts.hour,+parts.minute);
    if (!delta) break;
    instant += delta;
  }
  return parseIcsDateTime(new Date(instant).toISOString().replace(/[-:]/g,'').replace('.000',''), options);
}

function parseIcs(raw, options = {}) {
  const limit = Number(options.limit)>0 ? Number(options.limit) : 1000;
  const records = [], events = [];
  let event, alarm = false;
  for (const line of unfoldIcsLines(raw)) {
    if (line.trim()==='BEGIN:VEVENT') { event={exclude:new Set()}; alarm=false; continue; }
    if (!event) continue;
    if (line.trim()==='END:VEVENT') { records.push(event); event=null; continue; }
    if (line.trim()==='BEGIN:VALARM') alarm=true;
    if (line.trim()==='END:VALARM') alarm=false;
    const colon=line.indexOf(':');
    if (alarm || colon<1) continue;
    const key=line.slice(0,colon), prop=key.split(';')[0].toUpperCase(), value=line.slice(colon+1).trim();
    if (prop==='DTSTART') event.zone=/;TZID="?([^";]+)/i.exec(key)?.[1];
    if (prop==='EXDATE') value.split(',').forEach(v=>event.exclude.add(v));
    else if (['DTSTART','SUMMARY','UID','RRULE','DESCRIPTION','LOCATION','STATUS','RECURRENCE-ID'].includes(prop)) event[prop]=value;
  }
  const overrides=new Set(records.filter(e=>e['RECURRENCE-ID']).map(e=>e.UID+'@'+e['RECURRENCE-ID']));
  const canceled = new Set();
  for (const e of records) {
    if (e.UID) {
      if (e.STATUS==='CANCELLED') canceled.add(e.UID+(e['RECURRENCE-ID']?'@'+e['RECURRENCE-ID']:''));
      for (const date of e.exclude) canceled.add(e.UID+'@'+date);
    }
    if (!e.DTSTART || !e.SUMMARY || e.STATUS==='CANCELLED') continue;
    if (!parseIcsDateTime(e.DTSTART,options)) throw Error('日历包含无效的起始时间');
    const append = value => {
      const instance=e['RECURRENCE-ID'] || value;
      if (e.exclude.has(value) || (!e['RECURRENCE-ID'] && overrides.has(e.UID+'@'+value))) return true;
      const parsed=localOccurrence(value,e.zone,options);
      if (!parsed) return true;
      if (events.length>=limit) { events.truncated=true; return false; }
      const suffix=(e.RRULE || e['RECURRENCE-ID']) && e.UID ? '@'+instance : '';
      events.push({uid:unescapeIcsText(e.UID)+suffix,title:unescapeIcsText(e.SUMMARY).slice(0,120),
        ...parsed,location:unescapeIcsText(e.LOCATION).slice(0,200),notes:unescapeIcsText(e.DESCRIPTION).slice(0,4000),
        category:'work',priority:'normal',done:false});
      return true;
    };
    if (!e.RRULE) append(e.DTSTART);
    else {
      const {RRule}=require('rrule');
      const start=parseIcsDateTime(e.DTSTART.replace(/Z$/,''),options);
      if (!start) continue;
      const opts=RRule.parseString(e.RRULE);
      if (!Number.isInteger(opts.freq) || opts.freq>RRule.DAILY || (opts.interval != null && opts.interval<1)) throw Error('暂不支持该日程重复间隔');
      opts.dtstart=new Date(start.date+'T'+(start.time||'00:00')+':00Z');
      const now=options.now ?? Date.now();
      const horizon=Number(now)+366*86400000;
      const unbounded=!opts.count && !opts.until;
      const rule=new RRule(opts,true);
      rule.all((date,index)=>{
        if (unbounded && date>Math.max(horizon,+opts.dtstart+366*86400000)) return false;
        if (index>=20000) { events.truncated=true; return false; }
        if (unbounded && date<Number(now)-86400000) return true;
        const stamp=date.toISOString().replace(/[-:]/g,'').slice(0,start.time?15:8);
        return append(stamp+(/Z$/.test(e.DTSTART)?'Z':''));
      });
    }
    if (events.truncated) break;
  }
  if (canceled.size) events.canceled = [...canceled];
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
