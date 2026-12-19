// JobPilot Assist — service worker.
//
// Owns the network calls so the popup and content script stay simple: drafting
// a cover letter against the deployed JobPilot API, and caching the profile the
// user fills in for autofill.

const API_BASE = 'https://ai-job-application-agent-pi.vercel.app';

// The extension only knows what you typed into "Your details", so turn that
// into the resume shape the API expects. "About you" is passed as experience,
// not just a summary, so the writer has real material to work with.
function profileToResume(profile) {
  const about = [profile.summary || '', typeof ANSWER_BANK === 'string' && ANSWER_BANK ? `Answer bank (real stories):\n${ANSWER_BANK}` : '']
    .filter(Boolean)
    .join('\n\n');
  return {
    name: profile.name || '',
    email: profile.email || '',
    phone: profile.phone || '',
    skills: (profile.skills || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    experience: about
      ? [{ title: 'Experience (in the candidate\'s own words)', company: profile.company || '', duration: '', description: about.slice(0, 6000) }]
      : [],
    education: [],
    summary: [profile.roles ? `Looking for: ${profile.roles}.` : '', profile.city ? `Based in ${profile.city}.` : '']
      .filter(Boolean)
      .join(' '),
  };
}

function profileToPreferences(profile) {
  return {
    desiredRoles: profile.roles || '',
    locationPreference: profile.locationPreference || profile.city || '',
    languages: profile.languages || '',
  };
}

async function callApi(action, data) {
  const response = await fetch(`${API_BASE}/api/gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, data }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body?.details || body?.error || `JobPilot API returned HTTP ${response.status}`);
  }
  return response.json();
}

async function draftLetter(job, profile, notes) {
  const body = await callApi('generate-cover-letter', {
    resume: profileToResume(profile),
    job,
    notes: notes || '',
    voice: profile.voice || '',
    preferences: profileToPreferences(profile),
  });
  if (!body?.success || !body?.data?.body) {
    return { ok: false, error: body?.error || 'The AI returned no letter.' };
  }
  return {
    ok: true,
    letter: body.data.body,
    subject: body.data.subject || `Application for ${job.title} at ${job.company}`,
    stretches: body.data.stretches || [],
    changes: body.data.changes || [],
  };
}

// AI fit check for the floating launcher. Cached per job so browsing back and
// forth does not spend free-tier requests twice.
async function fitCheck(job, profile) {
  if (!profile.skills && !profile.summary) return { ok: false, needsProfile: true };
  const key = `${job.title}|${job.company}`.toLowerCase();
  const { fitCache = {} } = await chrome.storage.local.get('fitCache');
  const hit = fitCache[key];
  if (hit && Date.now() - hit.at < 7 * 24 * 3600 * 1000) return { ok: true, fit: hit.fit, cached: true };

  const body = await callApi('analyze-job-fit', {
    resume: profileToResume(profile),
    job,
    preferences: profileToPreferences(profile),
  });
  if (!body?.success || !body?.data) return { ok: false, error: body?.error || 'no result' };
  const d = body.data;
  const fit = {
    matchScore: d.matchScore,
    verdict: d.verdict,
    advice: d.advice,
    summary: d.summary,
    strengths: (d.strengths || []).slice(0, 3),
    gaps: (d.gaps || []).slice(0, 3),
    gates: d.gates,
    postingFlags: d.postingFlags || [],
  };
  const entries = Object.entries({ ...fitCache, [key]: { at: Date.now(), fit } })
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 200);
  await chrome.storage.local.set({ fitCache: Object.fromEntries(entries) });
  return { ok: true, fit };
}

async function answerQuestions(questions, job, profile) {
  const response = await fetch(`${API_BASE}/api/gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'answer-questions', data: { profile, questions, job } }),
  });
  if (!response.ok) return { ok: false, error: `JobPilot API returned HTTP ${response.status}` };
  const body = await response.json();
  if (!body?.success) return { ok: false, error: body?.error || 'The AI returned no answers.' };
  return { ok: true, answers: body.data?.answers || [] };
}

// Answers that come straight from your saved details, never from the AI:
// pay, notice period and city. Same rules everywhere (forms and Naukri chat).
function quickAnswer(q, profile) {
  const question = String(q.question || '').toLowerCase();
  const lakhs = (v) => {
    const n = (String(v || '').match(/\d+(\.\d+)?/) || [''])[0];
    if (!n) return '';
    // "in INR / rupees" without "lakh": the form wants the full amount.
    return /\b(inr|rupees|rs)\b|₹/.test(question) && !/lakh|lpa|lac/.test(question) ? String(Math.round(Number(n) * 100000)) : n;
  };
  let answer = '';
  if (/(current|present|last)\s*(ctc|salary|package|compensation)/.test(question)) answer = lakhs(profile.currentCtc);
  else if (/expect(ed|ation)?\s*(ctc|salary|package|compensation)/.test(question)) answer = lakhs(profile.expectedCtc);
  else if (/notice\s*period|how soon can you join|joining (date|time)|when can you (join|start)|earliest start/.test(question) && profile.notice) {
    answer = q.type === 'number' ? (/immediate/i.test(profile.notice) ? '0' : (String(profile.notice).match(/\d+/) || [''])[0]) : profile.notice;
  } else if (/^(current )?(city|location)\b|current (city|location)|where (do you|are you) (live|based|located)/.test(question)) answer = profile.city || '';
  if (!answer) return '';
  const options = q.options || [];
  if (!options.length) return answer;
  // With fixed options, only answer when one clearly matches; otherwise the AI picks.
  const a = answer.toLowerCase();
  const hit = options.find((o) => o.toLowerCase() === a) || options.find((o) => o.toLowerCase().includes(a)) ||
    (/^0$|immediate/.test(a) ? options.find((o) => /immediate|15 days or less|less than 15|0\s*-\s*15/i.test(o)) : null);
  return hit || '';
}

// Screening answers: the server writes them with the stronger model, checks
// them for AI-sounding words and rewrites the flagged ones. Direct Gemini is
// the fallback when the server is unreachable.
async function bestAnswers(questions, job, profile) {
  const quick = questions.map((q) => ({ id: q.id, answer: quickAnswer(q, profile) })).filter((a) => a.answer);
  const rest = questions.filter((q) => !quick.some((a) => a.id === q.id));
  if (!rest.length) return { ok: true, answers: quick };
  const withBank = ANSWER_BANK ? { ...profile, summary: `${profile.summary || ''}\n\nAnswer bank (real stories):\n${ANSWER_BANK}` } : profile;
  let ai = await answerQuestions(rest, job, withBank).catch(() => null);
  if (!ai?.ok) ai = (await geminiAnswers(rest, job, profile).catch(() => null)) || ai || { ok: false, error: 'Could not draft answers.' };
  if (!ai.ok && !quick.length) return ai;
  return { ok: true, answers: [...quick, ...(ai.answers || [])], error: ai.ok ? undefined : ai.error };
}

async function polishAnswer(question, draft, profile) {
  const response = await fetch(`${API_BASE}/api/gemini`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'polish-answer', data: { question, draft, profile } }),
  });
  if (!response.ok) return { ok: false, error: `JobPilot API returned HTTP ${response.status}` };
  const body = await response.json();
  if (!body?.success) return { ok: false, error: body?.error || 'Could not polish.' };
  return { ok: true, ...body.data };
}


// --- Direct Gemini (free key from aistudio.google.com) -----------------------
// Used whenever a Gemini key is saved in "Your details", so JP keeps working
// even if the JobPilot server is down.

const GEMINI_MODEL = 'gemini-flash-latest'; // letters and polishing
const GEMINI_FAST = 'gemini-flash-lite-latest'; // quick screening answers

async function gemini(prompt, model = GEMINI_MODEL) {
  const { geminiKey = '' } = await chrome.storage.local.get('geminiKey');
  if (!geminiKey) return null;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiKey)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.4, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Gemini returned HTTP ${response.status}${/API_KEY_INVALID|API key not valid/.test(detail) ? ' (the API key is not valid)' : ''}`);
  }
  const body = await response.json();
  const raw = body?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim());
}

let ANSWER_BANK = '';
fetch(chrome.runtime.getURL('answer-bank.md')).then((r) => r.text()).then((t) => { ANSWER_BANK = t; }).catch(() => {});

function profileBlock(profile) {
  return [
    `Name: ${profile.name || ''}`,
    `Target roles: ${profile.roles || ''}`,
    `Skills: ${profile.skills || ''}`,
    `City: ${profile.city || ''}`,
    `Current/last company: ${profile.company || ''}`,
    `Current CTC (lakhs): ${profile.currentCtc || ''}`,
    `Expected CTC (lakhs): ${profile.expectedCtc || ''}`,
    `Notice period: ${profile.notice || ''}`,
    `About me (experience, tools, achievements):\n${profile.summary || ''}`,
    ANSWER_BANK ? `\nANSWER BANK (the candidate's real stories; the main source of facts):\n${ANSWER_BANK}` : '',
  ].join('\n');
}

const HONESTY = `Use ONLY facts in the candidate profile. Never invent employers, tools, numbers, degrees or years of experience. If the profile does not cover something, say so honestly in a short, positive way (e.g. "No direct experience yet, but ..."). Write in first person, plain and specific, no filler words like "passionate", "leverage", "excited".`;

async function geminiAnswers(questions, job, profile) {
  const prompt = `You answer screening questions on a job application for the candidate below.
${HONESTY}
Rules:
- "How many years" questions: reply with just a number (decimals allowed), counting only relevant experience from the profile.
- Yes/no questions: start with Yes or No, then at most one short supporting clause.
- For radio/select/checkbox questions, the answer must be exactly one of the given options (for checkbox, options joined with "|").
- "combobox" questions are dropdowns whose options are not listed: answer with the short value a person would pick (e.g. "Yes", "LinkedIn", "Bengaluru").
- Text answers: under 190 characters, one or two sentences, answering exactly what was asked.

Job: ${job?.title || ''} at ${job?.company || ''}
${(job?.description || '').slice(0, 2500)}

Candidate profile:
${profileBlock(profile)}

Questions (JSON): ${JSON.stringify(questions)}

Return JSON: {"answers":[{"id":"<question id>","answer":"<answer>"}]}`;
  let data;
  try {
    data = await gemini(prompt, GEMINI_FAST);
  } catch {
    data = await gemini(prompt); // fall back to the main model if the fast one is unavailable
  }
  return data ? { ok: true, answers: data.answers || [] } : null;
}

async function geminiLetter(job, profile) {
  const prompt = `Write a short cover letter (about 180-220 words) for the candidate below applying to this job.
${HONESTY}
Connect 2-3 of the candidate's real achievements to what the job asks for. No generic opening line.

Job: ${job?.title || ''} at ${job?.company || ''}
${(job?.description || '').slice(0, 3000)}

Candidate profile:
${profileBlock(profile)}

Return JSON: {"subject":"<email subject>","body":"<letter text>"}`;
  const data = await gemini(prompt);
  if (!data) return null;
  return { ok: true, letter: data.body || '', subject: data.subject || `Application for ${job.title} at ${job.company}` };
}

async function geminiPolish(question, draft, profile) {
  const prompt = `The candidate wrote their own answer. Check grammar and suggest only light improvements, keeping their essence, voice and points. Change something only if it is genuinely better. Do not add facts that are not in the draft or the profile.

Question: ${question}
Draft: ${draft}

Candidate profile (for fact-checking only):
${profileBlock(profile)}

Return JSON: {"polished":"<improved answer>","changes":["<each change, short>"],"notes":"<optional one-line tip, or empty>"}`;
  const data = await gemini(prompt);
  return data ? { ok: true, polished: data.polished || draft, changes: data.changes || [], notes: data.notes || '' } : null;
}


// --- Deep check: open each listing, read it, judge the fit --------------------
//
// Opens each job in a background tab, reads the full posting (the card on the
// search page often hides the real experience requirement or pay), closes the
// tab, then asks Gemini for an honest verdict against the candidate's profile.
// It never applies: the candidate opens the good ones and presses Apply.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A page that never finishes loading must not stall the whole deep check.
const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))]);

async function readListing(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    for (let i = 0; i < 30; i++) {
      const t = await chrome.tabs.get(tab.id);
      if (t.status === 'complete') break;
      await sleep(500);
    }
    await sleep(2000); // let the posting render
    const [res] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const main = document.querySelector('main') || document.body;
        return { title: document.title, text: (main.innerText || '').replace(/\s+\n/g, '\n').slice(0, 3500) };
      },
    }), 8000);
    return res?.result || { title: '', text: '' };
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function deepCheck(jobs) {
  const { profile = {} } = await chrome.storage.local.get('profile');
  const list = jobs.slice(0, 20);
  const read = [];
  for (let i = 0; i < list.length; i++) {
    await chrome.storage.local.set({ deepCheck: { status: 'reading', done: i, total: list.length, results: [], at: Date.now() } });
    try {
      const page = await readListing(list[i].url);
      read.push({ i, title: list[i].title, company: list[i].company, url: list[i].url, page: page.text });
    } catch (e) {
      read.push({ i, title: list[i].title, company: list[i].company, url: list[i].url, page: list[i].snippet || '' });
    }
  }
  await chrome.storage.local.set({ deepCheck: { status: 'judging', done: list.length, total: list.length, results: [], at: Date.now() } });

  // The JobPilot server screens them (free key there), so no key is needed here.
  const body = await callApi('screen-jobs', { profile, postings: read });
  const data = body?.data;
  if (!data) throw new Error('The AI could not check these jobs. Try again in a minute.');
  const results = (data.results || []).map((r) => ({ ...r, ...read.find((x) => x.i === r.i), page: undefined }))
    .sort((a, b) => ({ good: 0, maybe: 1, skip: 2 }[a.verdict] - { good: 0, maybe: 1, skip: 2 }[b.verdict]) || (b.score - a.score));
  await chrome.storage.local.set({ deepCheck: { status: 'done', done: list.length, total: list.length, results, at: Date.now() } });
  return results;
}



// --- Search like Claude did: the portals' own filters -------------------------
//
// Builds the same filtered searches a person would set by hand (role, city,
// experience, pay band, posted in the last N days) on Naukri, LinkedIn and
// Indeed, opens each in a background tab of your own Chrome, collects the job
// cards, then hands the best ones to the deep check above.

const NAUKRI_BANDS = [[0, 3], [3, 6], [6, 10], [10, 15], [15, 25], [25, 50]];
const slug = (v) => String(v).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function searchUrls(profile) {
  const roles = String(profile.roles || '').split(',').map((r) => r.trim()).filter(Boolean).slice(0, 3);
  const city = (profile.city || 'Bengaluru').trim();
  const naukriCity = /bengaluru|bangalore/i.test(city) ? 'bangalore' : slug(city);
  const years = Math.max(0, Math.round(Number(profile.expYears) || 1));
  const days = [1, 3, 7, 15, 30].find((d) => d >= (Number(profile.postedDays) || 15)) || 30;
  const minPay = Number(profile.minPay) || 0;
  // Bands whose top is at or above your minimum pay.
  const bands = NAUKRI_BANDS.filter(([, top]) => top >= minPay).map(([a, b]) => `ctcFilter=${a}to${b}`).join('&');
  const linkedinLevel = years < 1 ? '1,2' : years < 3 ? '2,3' : '3,4';
  return roles.flatMap((role) => [
    `https://www.naukri.com/${slug(role)}-jobs-in-${naukriCity}?k=${encodeURIComponent(role)}&l=${naukriCity}&experience=${years}&jobAge=${days}${minPay ? '&' + bands : ''}`,
    `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(role)}&location=${encodeURIComponent(city + ', India')}&f_TPR=r${days * 86400}&f_E=${encodeURIComponent(linkedinLevel)}&sortBy=DD`,
    `https://in.indeed.com/jobs?q=${encodeURIComponent(role)}&l=${encodeURIComponent(city)}&fromage=${Math.min(days, 14)}`,
  ]);
}

async function readSearchPage(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    for (let i = 0; i < 30; i++) {
      if ((await chrome.tabs.get(tab.id)).status === 'complete') break;
      await sleep(500);
    }
    await sleep(3000); // job cards render after load
    const [res] = await withTimeout(chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        // Scroll a little so lazy lists load more cards.
        for (let i = 0; i < 3; i++) {
          window.scrollBy(0, 1500);
          document.querySelector('.jobs-search-results-list, .scaffold-layout__list > div')?.scrollBy(0, 1500);
          await new Promise((r) => setTimeout(r, 700));
        }
        return window.__jobpilotList ? window.__jobpilotList() : [];
      },
    }), 15000);
    return res?.result || [];
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function searchJobs() {
  const { profile = {}, queue = [] } = await chrome.storage.local.get(['profile', 'queue']);
  if (!profile.roles) throw new Error('Add the roles you want under "Your details" first.');
  const urls = searchUrls(profile);
  const seen = new Set(queue.map((q) => `${q.title}|${q.company}`.toLowerCase()));
  const found = [];
  for (let i = 0; i < urls.length; i++) {
    await chrome.storage.local.set({ deepCheck: { status: 'searching', done: i, total: urls.length, results: [], at: Date.now() } });
    const jobs = await readSearchPage(urls[i]).catch(() => []);
    for (const job of jobs) {
      const key = `${job.title}|${job.company}`.toLowerCase();
      if (seen.has(key)) continue; // already found, applied or skipped
      seen.add(key);
      found.push(job);
    }
  }
  if (!found.length) throw new Error('No new jobs found. Check that you are signed in to Naukri, LinkedIn and Indeed, then try again.');
  // Mix the portals so the deep check sees the top of each search, not only the first.
  const byPortal = {};
  found.forEach((j) => (byPortal[new URL(j.url).hostname] ||= []).push(j));
  const mixed = [];
  for (let i = 0; mixed.length < found.length; i++) Object.values(byPortal).forEach((list) => list[i] && mixed.push(list[i]));
  return deepCheck(mixed);
}


// --- Composio: read-only Gmail check for replies to your applications ------------
//
// Free on Composio's Hobby plan (your own Gmail, up to 20,000 calls a month).
// Only this one read-only tool is ever called; the key stays on this laptop.

const COMPOSIO_TOOL = 'GMAIL_FETCH_EMAILS';

async function checkReplies() {
  const { composioKey = '', composioUser = '', queue = [] } = await chrome.storage.local.get(['composioKey', 'composioUser', 'queue']);
  if (!composioKey) throw new Error('Add your Composio API key under "Your details" first.');
  const response = await fetch(`https://backend.composio.dev/api/v3.1/tools/execute/${COMPOSIO_TOOL}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': composioKey },
    body: JSON.stringify({
      user_id: composioUser || 'default',
      arguments: {
        query: 'newer_than:21d -from:me (application OR interview OR shortlisted OR assessment OR "next steps" OR unfortunately OR regret OR "not moving forward" OR "your profile")',
        max_results: 40,
        verbose: false,
      },
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.successful === false) {
    throw new Error(body?.error?.message || body?.error || body?.message || `Composio returned HTTP ${response.status}`);
  }
  const applied = queue.filter((q) => q.status === 'applied' && q.company);
  const replies = (body.data?.messages || []).map((m) => {
    const line = `${m.sender || ''} ${m.subject || ''} ${m.preview?.body || m.messageText || ''}`.toLowerCase();
    const job = applied.find((q) => line.includes(q.company.toLowerCase().split(/[ ,(]/)[0]));
    const kind = /unfortunately|regret|not (be )?moving forward|other candidates|not shortlisted|position (has been )?filled/.test(line) ? 'rejected'
      : /interview|shortlist|assessment|assignment|next (round|steps)|schedule a (call|chat)/.test(line) ? 'interview' : 'update';
    return { from: m.sender || '', subject: m.subject || '', at: m.messageTimestamp || '', kind, job: job ? { title: job.title, company: job.company } : null };
  });
  await chrome.storage.local.set({ replies: { at: Date.now(), list: replies } });
  return { ok: true, replies };
}


// --- Autopilot -----------------------------------------------------------------
//
// JP collects the good jobs into a queue, opens them one by one, and fills every
// application form it sees: your details, resume, screening questions and the
// cover letter. It never presses Apply or Submit (Next between steps only): you do, which keeps the
// job sites from flagging the account as a bot. When a "thanks for applying"
// message appears, JP marks the job applied and moves on.
//
// The queue doubles as the tracker: every item keeps its status
// (queued, open, applied, skipped) and when it changed.

async function getQueue() {
  const { queue = [], queueCurrent = '' } = await chrome.storage.local.get(['queue', 'queueCurrent']);
  return { queue, current: queueCurrent };
}

async function queueAdd(jobs) {
  const { queue } = await getQueue();
  const known = new Set(queue.map((q) => q.url));
  const fresh = jobs
    .filter((j) => j.url && !known.has(j.url) && known.add(j.url))
    .map((j) => ({
      url: j.url,
      title: j.title || '',
      company: j.company || '',
      verdict: j.verdict || '',
      reason: j.reason || '',
      status: 'queued',
      at: Date.now(),
    }));
  await chrome.storage.local.set({ queue: [...queue, ...fresh].slice(-500) });
  return fresh.length;
}

async function queueNext(tabId) {
  const { queue } = await getQueue();
  const next = queue.find((q) => q.status === 'queued');
  if (!next) {
    await chrome.storage.local.set({ queueCurrent: '' });
    return { ok: true, done: true };
  }
  next.status = 'open';
  next.at = Date.now();
  await chrome.storage.local.set({ queue, queueCurrent: next.url });
  if (tabId) await chrome.tabs.update(tabId, { url: next.url });
  else await chrome.tabs.create({ url: next.url });
  const left = queue.filter((q) => q.status === 'queued').length;
  return { ok: true, item: next, left };
}

// Mark the current queue job (or, outside the queue, the page's job) as
// applied or skipped. A job applied to outside the queue is added to the log.
async function queueMark(status, job) {
  const { queue, current } = await getQueue();
  let item = queue.find((q) => q.url === current && q.status === 'open');
  if (!item && job?.url) item = queue.find((q) => q.url === job.url);
  if (!item && job && status === 'applied') {
    item = { url: job.url || '', title: job.title || '', company: job.company || '', verdict: '', reason: '', status, at: Date.now() };
    queue.push(item);
  }
  if (item) {
    item.status = status;
    item.at = Date.now();
  }
  await chrome.storage.local.set({ queue: queue.slice(-500), queueCurrent: item && item.url === current ? '' : current });
  return { ok: true };
}

async function inFrames(tabId, func, args = []) {
  const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func, args });
  return results.map((r) => ({ frameId: r.frameId, result: r.result }));
}

async function autofill(tabId, job) {
  const { profile = {}, resume = null } = await chrome.storage.local.get(['profile', 'resume']);
  if (!profile.name && !profile.email) return { ok: false, error: 'Fill in "Your details" first.' };

  // 1. Contact details and resume, in every frame (company forms often sit in an iframe).
  const filledRes = await inFrames(tabId, (p) => (window.__jobpilotFill ? window.__jobpilotFill(p) : null), [{ ...profile, resume }]);
  const filled = filledRes.reduce((n, r) => n + (r.result?.filled || 0), 0);
  const attached = filledRes.some((r) => r.result?.attached);

  // 2. Screening questions that are still empty.
  const qRes = await inFrames(tabId, () => (window.__jobpilotQuestions ? window.__jobpilotQuestions() : []));
  const todo = qRes.flatMap((r) =>
    (r.result || []).filter((q) => !String(q.current || '').trim()).map((q) => ({ ...q, key: `${r.frameId}:${q.id}`, frameId: r.frameId }))
  );
  let answered = 0;
  const needs = [];
  if (todo.length && (profile.summary || profile.skills)) {
    const questions = todo.map(({ key, question, type, options }) => ({ id: key, question, type, options }));
    const reply = await bestAnswers(questions, job || {}, profile);
    const byFrame = new Map();
    for (const a of reply?.answers || []) {
      const q = todo.find((t) => t.key === String(a.id));
      if (!q) continue;
      if (a.needs_input) needs.push(q.question);
      if (!a.answer) continue;
      if (!byFrame.has(q.frameId)) byFrame.set(q.frameId, []);
      byFrame.get(q.frameId).push({ id: q.id, answer: a.answer });
    }
    for (const [frameId, answers] of byFrame) {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: (list) => (window.__jobpilotAnswer ? window.__jobpilotAnswer(list) : 0),
        args: [answers],
      });
      answered += r?.result || 0;
    }
  }

  // 3. An empty cover-letter box: write the letter and put it in.
  let letter = false;
  const coverRes = await inFrames(tabId, () => (window.__jobpilotNeedsCover ? window.__jobpilotNeedsCover() : false));
  if (coverRes.some((r) => r.result) && job?.title) {
    const draft = await draftLetter(job, profile, '').catch(() => null);
    const body = draft?.ok ? draft.letter : (await geminiLetter(job, profile).catch(() => null))?.letter;
    if (body) {
      const res = await inFrames(tabId, (p) => (window.__jobpilotFill ? window.__jobpilotFill(p) : null), [{ coverLetter: body }]);
      letter = res.some((r) => r.result?.filled);
    }
  }
  const missingRes = await inFrames(tabId, () => (window.__jobpilotMissing ? window.__jobpilotMissing() : []));
  const missing = missingRes.flatMap((r) => r.result || []);
  return { ok: true, filled, attached, answered, letter, needs, missing, left: todo.length - answered };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const reply = (work) => {
    work.then(sendResponse, (error) => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  };
  if (message?.type === 'AUTOFILL') return reply(autofill(_sender.tab?.id ?? message.tabId, message.job));
  if (message?.type === 'QUEUE_ADD') return reply(queueAdd(message.jobs || []).then((added) => ({ ok: true, added })));
  if (message?.type === 'QUEUE_NEXT') return reply(queueNext(message.tabId ?? _sender.tab?.id));
  if (message?.type === 'QUEUE_MARK') return reply(queueMark(message.status, message.job));
  if (message?.type === 'SEARCH_JOBS') {
    searchJobs().catch((error) =>
      chrome.storage.local.set({ deepCheck: { status: 'error', error: error?.message || String(error), results: [] } })
    );
    sendResponse({ ok: true, started: true });
    return true;
  }
  if (message?.type === 'CHECK_REPLIES') return reply(checkReplies());
  if (message?.type === 'QUEUE_STATE') return reply(getQueue().then((q) => ({ ok: true, ...q })));
  if (message?.type === 'FIT_CHECK') {
    (async () => {
      try {
        const { profile = {} } = await chrome.storage.local.get('profile');
        sendResponse(await fitCheck(message.job || {}, profile));
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }
  if (message?.type === 'DEEP_CHECK') {
    deepCheck(message.jobs || []).catch((error) =>
      chrome.storage.local.set({ deepCheck: { status: 'error', error: error?.message || String(error), results: [] } })
    );
    sendResponse({ ok: true, started: true });
    return true;
  }
  if (message?.type === 'POLISH_ANSWER') {
    (async () => {
      try {
        sendResponse((await geminiPolish(message.question || '', message.draft || '', message.profile || {})) || (await polishAnswer(message.question || '', message.draft || '', message.profile || {})));
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }
  if (message?.type === 'ANSWER_QUESTIONS') {
    (async () => {
      try {
        const { profile = {} } = await chrome.storage.local.get('profile');
        sendResponse(await bestAnswers(message.questions || [], message.job || {}, profile));
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }
  if (message?.type === 'DRAFT_LETTER') {
    (async () => {
      try {
        const { profile = {} } = await chrome.storage.local.get('profile');
        // The server drafts, then runs an editor pass, in your voice and around
        // your points. If it is unreachable, fall back to direct Gemini.
        let result = null;
        try {
          result = await draftLetter(message.job || {}, profile, message.notes || '');
        } catch (error) {
          result = { ok: false, error: error?.message || String(error) };
        }
        if (!result?.ok) result = (await geminiLetter(message.job || {}, profile).catch(() => null)) || result;
        sendResponse(result);
      } catch (error) {
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true; // keep the channel open for the async reply
  }
  return false;
});

// Alt+J opens or closes the in-page panel.
chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-panel') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_PANEL' }).catch(() => {});
});
