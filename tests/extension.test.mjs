// Self-check for JobPilot Assist on copies of real application forms.
// Run: npm i --no-save jsdom && node tests/extension.test.mjs
// Nothing here touches a live site: the forms are local copies of the
// structures LinkedIn Easy Apply, Greenhouse (react-select), Workday and
// Naukri use.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const require = createRequire(process.env.JSDOM_FROM || import.meta.url);
const { JSDOM } = require('jsdom');
const ext = new URL('../extension/', import.meta.url);
const read = (f) => readFileSync(new URL(f, ext), 'utf8');

const FORM = `
<form>
  <!-- LinkedIn Easy Apply style -->
  <label for="fn">First name</label><input id="fn" required>
  <label for="em">Email address</label><input id="em" type="email" required>
  <div><label for="yrs">How many years of work experience do you have with Digital Marketing?</label><input id="yrs" type="number" required></div>
  <div><label for="auth">Are you legally authorized to work in India?</label>
    <select id="auth" required><option>Select an option</option><option>Yes</option><option>No</option></select></div>
  <fieldset><legend><span>Are you comfortable commuting to this job's location?</span></legend>
    <input type="radio" id="c1" name="commute" value="Yes" data-zero><label for="c1">Yes</label>
    <input type="radio" id="c2" name="commute" value="No" data-zero><label for="c2">No</label></fieldset>
  <label for="city">Location (city)*</label><input id="city" role="combobox" aria-controls="city-list" aria-required="true">
  <ul id="city-list" role="listbox"></ul>
  <label for="ctc">Expected CTC (in lakhs per annum)</label><input id="ctc" type="text">

  <!-- Greenhouse react-select style -->
  <label id="hear-label">How did you hear about this job?*</label>
  <div class="select__control"><input id="hear" role="combobox" aria-labelledby="hear-label" aria-controls="hear-list" aria-required="true" readonly></div>

  <!-- Workday style: a button that opens a listbox -->
  <div data-automation-id="formField-notice"><label for="notice">Notice period*</label>
    <button type="button" id="notice" aria-haspopup="listbox" aria-required="true">Select One</button></div>

  <!-- Rich text box -->
  <div contenteditable="true" role="textbox" aria-label="Why do you want to work here?" id="why"></div>

  <label><input type="checkbox" id="terms"> I agree to the terms and privacy policy</label>
  <button type="button" id="back">Back</button>
  <button type="button" aria-label="Continue to next step" id="next">Next</button>
</form>`;

function page(html, url = 'https://www.linkedin.com/jobs/view/1/apply') {
  const dom = new JSDOM(`<!doctype html><body>${html}</body>`, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  // jsdom has no layout: everything is visible except data-zero (styled-away inputs).
  w.HTMLElement.prototype.getBoundingClientRect = function () {
    const zero = this.hasAttribute('data-zero') || this.closest('[hidden]');
    return { width: zero ? 0 : 100, height: zero ? 0 : 20, top: 0, left: 0, right: 100, bottom: 20 };
  };
  Object.defineProperty(w.HTMLElement.prototype, 'offsetParent', { get() { return this.parentNode; } });
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  w.CSS = { escape: (s) => String(s).replace(/["\\]/g, '\\$&') };
  w.chrome = {
    runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({}), getURL: (p) => p },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
  };
  w.eval(read('content.js'));
  return w;
}

// Make the dropdowns behave like the real widgets: options appear when opened or typed into.
function wireDropdowns(w) {
  const d = w.document;
  d.getElementById('city').addEventListener('input', (e) => {
    const list = d.getElementById('city-list');
    list.innerHTML = e.target.value.toLowerCase().startsWith('beng')
      ? '<li role="option">Bengaluru, Karnataka, India</li><li role="option">Bengaluru East, India</li>' : '';
    list.querySelectorAll('[role=option]').forEach((o) => o.addEventListener('click', () => { e.target.value = o.textContent; list.innerHTML = ''; }));
  });
  d.getElementById('hear').addEventListener('mousedown', (e) => {
    if (d.getElementById('hear-list')) return;
    d.body.insertAdjacentHTML('beforeend', '<div id="hear-list" role="listbox"><div role="option">LinkedIn</div><div role="option">Naukri</div><div role="option">Referral</div></div>');
    d.querySelectorAll('#hear-list [role=option]').forEach((o) => o.addEventListener('mousedown', () => { e.target.value = o.textContent; d.getElementById('hear-list').remove(); }));
  });
  d.getElementById('notice').addEventListener('click', (e) => {
    if (d.getElementById('notice-list')) return;
    d.body.insertAdjacentHTML('beforeend', '<ul id="notice-list" role="listbox"><li role="option">Immediately</li><li role="option">30 days</li><li role="option">60 days</li></ul>');
    d.querySelectorAll('#notice-list [role=option]').forEach((o) => o.addEventListener('click', () => { e.target.textContent = o.textContent; d.getElementById('notice-list').remove(); }));
  });
}

// 1. Every question is seen, the consent box is not.
const w = page(FORM);
wireDropdowns(w);
const qs = w.__jobpilotQuestions();
const byQ = (re) => qs.find((q) => re.test(q.question));
assert.equal(byQ(/years of work experience/).type, 'number');
assert.deepEqual([...byQ(/legally authorized/).options], ['Yes', 'No']);
assert.deepEqual([...byQ(/commuting/).options], ['Yes', 'No'], 'styled radios with hidden inputs are found');
assert.equal(byQ(/Location/).type, 'combobox');
assert.equal(byQ(/hear about/).type, 'combobox');
assert.equal(byQ(/Notice period/).type, 'combobox');
assert.equal(byQ(/Notice period/).current, '', '"Select One" counts as empty');
assert.equal(byQ(/Why do you want/).type, 'textarea');
assert.ok(!qs.some((q) => /agree to the terms/.test(q.question)), 'consent box is never answered');
assert.ok(!qs.some((q) => /First name|Email/.test(q.question)), 'contact fields are left to the profile fill');

// 2. Contact details from the profile.
const fill = w.__jobpilotFill({ name: 'Kiran Prem', email: 'k@example.com', city: 'Bengaluru' });
assert.equal(w.document.getElementById('fn').value, 'Kiran');
assert.equal(w.document.getElementById('em').value, 'k@example.com');
assert.equal(w.document.getElementById('city').value, '', 'typeahead is left for the pick-an-option pass');
assert.ok(fill.filled >= 2);

// 3. Answers go into every kind of field.
const id = (re) => byQ(re).id;
const filled = await w.__jobpilotAnswer([
  { id: id(/years of work experience/), answer: '1.5 years' },
  { id: id(/legally authorized/), answer: 'Yes' },
  { id: id(/commuting/), answer: 'Yes' },
  { id: id(/Location/), answer: 'Bengaluru' },
  { id: id(/hear about/), answer: 'LinkedIn' },
  { id: id(/Notice period/), answer: 'Immediately' },
  { id: id(/Why do you want/), answer: 'Your AI work matches what I build.' },
]);
const d = w.document;
assert.equal(d.getElementById('yrs').value, '1.5');
assert.equal(d.getElementById('auth').value, 'Yes');
assert.ok(d.getElementById('c1').checked);
assert.equal(d.getElementById('city').value, 'Bengaluru, Karnataka, India');
assert.equal(d.getElementById('hear').value, 'LinkedIn');
assert.equal(d.getElementById('notice').textContent, 'Immediately');
assert.equal(d.getElementById('why').textContent, 'Your AI work matches what I build.');
assert.ok(!d.getElementById('terms').checked, 'terms box untouched');
assert.equal(filled, 7);
assert.deepEqual([...w.__jobpilotMissing()], [], 'nothing required left empty');

// A page-level sort dropdown outside any form is not a question.
const w2 = page('<button aria-haspopup="listbox" aria-label="Sort by">Most relevant</button><form><label for="q">Your age?</label><input id="q"></form>');
assert.ok(!w2.__jobpilotQuestions().some((q) => /Sort/.test(q.question)));
// With a popup form open, the page's own pagination "Next" is ignored.
const w3 = page('<button>Next</button><div role="dialog" aria-modal="true"><label for="e">Email</label><input id="e" type="email"><button>Next</button></div>');
w3.eval(read('launcher.js'));
assert.ok(w3.__jobpilotNextButton()?.closest('[role=dialog]'), 'presses the popup\'s Next');

// 4. The launcher would press Next, never Submit or Apply.
function launcherOn(html, url) {
  const lw = page(html, url);
  lw.eval(read('launcher.js'));
  return lw;
}
let lw = launcherOn(FORM);
assert.equal(lw.__jobpilotNextButton()?.id, 'next');
lw = launcherOn('<input type=email required><button>Submit application</button><button>Back</button>');
assert.equal(lw.__jobpilotNextButton(), null, 'never Submit');
lw = launcherOn('<input type=email><button>Apply now</button><button>Continue</button><button>Next</button>');
assert.equal(lw.__jobpilotNextButton(), null, 'two candidates: leaves it to you');
lw = launcherOn(FORM, 'https://www.naukri.com/job-listings-x');
assert.equal(lw.__jobpilotNextButton(), null, 'never on Naukri');

// 5. Background: quick answers from the profile and the portal searches.
const bg = { chrome: { runtime: { onMessage: { addListener() {} }, getURL: (p) => p }, storage: { local: {} }, commands: undefined }, fetch: async () => ({ text: async () => '' }), setTimeout, URL, console };
vm.createContext(bg);
vm.runInContext(read('background.js'), bg);
const profile = { currentCtc: '5', expectedCtc: '10', notice: 'Immediate', city: 'Bengaluru', roles: "Strategy analyst, Founder's office", minPay: '9', expYears: '1', postedDays: '15' };
const quick = (question, type = 'text', options = []) => bg.quickAnswer({ question, type, options }, profile);
assert.equal(quick('What is your current CTC (in lakhs)?'), '5');
assert.equal(quick('Expected CTC in INR'), '1000000');
assert.equal(quick('Notice period (days)', 'number'), '0');
assert.equal(quick('What is your notice period?', 'select', ['Immediately', '30 days']), 'Immediately');
assert.equal(quick('Current city'), 'Bengaluru');
assert.equal(quick('Why this company?'), '');
const urls = bg.searchUrls(profile);
assert.equal(urls.length, 6);
assert.ok(urls[0].startsWith('https://www.naukri.com/strategy-analyst-jobs-in-bangalore?k=Strategy%20analyst&l=bangalore&experience=1&jobAge=15&ctcFilter=6to10&ctcFilter=10to15'), urls[0]);
assert.ok(urls[1].includes('linkedin.com/jobs/search/?keywords=Strategy%20analyst') && urls[1].includes('f_TPR=r1296000'), urls[1]);
assert.ok(urls[2].startsWith('https://in.indeed.com/jobs?q=Strategy%20analyst&l=Bengaluru&fromage=14'), urls[2]);
assert.ok(urls[3].includes('founder-s-office-jobs-in-bangalore'), urls[3]);

console.log('All JobPilot checks passed.');
process.exit(0); // the launcher's page timers would keep node running
