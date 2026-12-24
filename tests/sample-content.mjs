// A small, believable site for the code gate: every collection, every state.
// Dates are relative to now, so the sample never goes stale.

const day = (n) => new Date(Date.now() + n * 86400_000).toISOString();
const md = (front, body = '') =>
  `---\n${Object.entries(front).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n\n${body}\n`;

export const sampleContent = () => ({
  'announcements/pinned.md': md({ title: 'Office closed Friday', publish_date: day(-1).slice(0, 10), pinned: true },
    'The office is closed Friday.\n\n- Call **555-0100** for emergencies\n- See [all events](/events) or [the agenda](/documents/file/june-agenda)'),
  'announcements/plain.md': md({ title: 'Volunteers needed', publish_date: day(-3).slice(0, 10), expires_on: day(20).slice(0, 10) },
    '## How to help\n\n1. Read the [parking answer](/faq/parking)\n2. Email us\n\n> Every hour helps.'),
  'announcements/expired.md': md({ title: 'SAMPLE-EXPIRED', expires_on: day(-3).slice(0, 10) }, 'Must not show.'),
  'announcements/future.md': md({ title: 'SAMPLE-FUTURE', publish_date: day(30).slice(0, 10) }, 'Must not show.'),
  'announcements/unsafe.md': md({ title: 'Hostile text', publish_date: day(-4).slice(0, 10) },
    'Safe words. <script>document.title = "SAMPLE-SCRIPT"</script>\n\n<div onclick="SAMPLE-HANDLER">block</div>\n\n<iframe src="https://SAMPLE-FRAME.example"></iframe>\n\nPlain [link](javascript:SAMPLE-LINK) and ![pic](data:text/html,SAMPLE-DATA).'),
  'events/picnic.md': md({ title: 'Picnic', starts_at: day(9), ends_at: day(9.1), location: 'Village green' }, 'Bring a dish.'),
  'events/cancelled.md': md({ title: 'Choir practice', starts_at: day(5), status: 'cancelled' }, 'Back next week.'),
  'events/moved.md': md({ title: 'Board meeting', starts_at: day(12), status: 'rescheduled' }, 'New date.'),
  'events/past.md': md({ title: 'Winter supper', starts_at: day(-20) }, 'Thank you all.'),
  'documents/june-agenda.md': md({ title: 'June agenda', category: 'Agendas & Minutes', adopted_on: '2026-06-01', accessibility_checked: 'has_text' }),
  'documents/old-scan.md': md({ title: '1998 minutes', category: 'Agendas & Minutes', accessibility_checked: 'image_only' }),
  'documents/unsorted.md': md({ title: 'Unsorted form', accessibility_checked: 'not_checked' }),
  'groups/choir.md': md({ name: 'Choir', schedule: 'Thursdays, 7 PM', contact_name: 'Pat Doe', contact_email: 'choir@example.org' }, 'All voices welcome.'),
  'faqs/parking.md': md({ question: 'Is there parking?', sort_order: 1 }, 'Yes, out back.'),
  'faqs/rental.md': md({ question: 'Can I rent the hall?', sort_order: 2 }, 'Yes. The hall seats 80 people and has a full kitchen and step-free access from the street.'),
});
